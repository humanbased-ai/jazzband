import assert from "node:assert/strict";
import { test } from "node:test";
import { dedup } from "../src/triage/dedup.js";
import { planTriage } from "../src/triage/engine.js";
import type { Classification, Classifier, Verifier } from "../src/triage/types.js";
import type { Issue } from "../src/core/types.js";

function issue(id: string, identifier: string): Issue {
  return {
    id,
    identifier,
    title: identifier,
    description: null,
    priority: null,
    state: "Backlog",
    branchName: null,
    url: null,
    prNumber: null,
    labels: [],
    blockedBy: [],
    createdAt: null,
    updatedAt: null,
  };
}

/** Classifier keyed by issue id returning preset verdicts (mirrors the earlier live dry-run). */
function fakeClassifier(map: Record<string, Partial<Classification>>): Classifier {
  return {
    async classify(i) {
      const preset = map[i.id] ?? {};
      return {
        issueId: i.id,
        verdict: preset.verdict ?? "needs_confirmation",
        fingerprint: preset.fingerprint ?? i.id,
        risk: preset.risk ?? "normal",
        surface: preset.surface ?? "",
        fixArea: preset.fixArea ?? "",
        reason: preset.reason ?? "",
      };
    },
  };
}

test("dedup collapses shared fingerprints to the first (canonical) id", () => {
  const { duplicateOf } = dedup([
    { id: "a", fingerprint: "list-limited" },
    { id: "b", fingerprint: "list-limited" },
    { id: "c", fingerprint: "role-picker" },
  ]);
  assert.equal(duplicateOf.get("b"), "a");
  assert.equal(duplicateOf.has("a"), false);
  assert.equal(duplicateOf.has("c"), false);
});

test("planTriage labels, dedups, and promotes only safe fixable issues", async () => {
  const issues = [
    issue("u", "IN-1975"),
    issue("c", "IN-1976"),
    issue("r", "IN-1977"),
    issue("k", "IN-1981"),
    issue("p", "IN-2007"),
  ];
  const classifier = fakeClassifier({
    u: { verdict: "needs_confirmation", fingerprint: "list-limited", surface: "portal:webapp" },
    c: { verdict: "needs_confirmation", fingerprint: "list-limited", surface: "portal:webapp" },
    r: { verdict: "fixable", fingerprint: "role-picker", surface: "portal:webapp", fixArea: "ProfessionalRoleForm.tsx" },
    k: { verdict: "dangerous", fingerprint: "kyc-provider", surface: "portal:api", risk: "critical" },
    p: { verdict: "unimportant", fingerprint: "praise" },
  });

  const { decisions } = await planTriage(issues, classifier);
  const byId = new Map(decisions.map((d) => [d.issue.id, d]));

  // IN-1976 collapses into IN-1975 (same fingerprint); canonical keeps its own verdict.
  assert.equal(byId.get("c")?.verdict, "duplicate");
  assert.equal(byId.get("c")?.duplicateOf, "IN-1975");
  assert.equal(byId.get("c")?.promote, false);
  assert.equal(byId.get("u")?.verdict, "needs_confirmation");

  // Only the fixable, non-duplicate issue is promoted.
  assert.equal(byId.get("r")?.promote, true);
  assert.deepEqual(byId.get("r")?.labels, ["triage:fixable", "portal:webapp"]);

  // Dangerous is never promoted and carries risk + security labels.
  assert.equal(byId.get("k")?.promote, false);
  assert.deepEqual(byId.get("k")?.labels, ["triage:dangerous", "portal:api", "risk:critical", "security"]);

  // No promotions leak from unimportant.
  assert.equal(byId.get("p")?.promote, false);
  assert.equal(decisions.filter((d) => d.promote).length, 1);
});

test("adversarial verifier demotes a fixable that fails verification", async () => {
  const issues = [issue("r", "IN-1977"), issue("g", "IN-3000")];
  const classifier = fakeClassifier({
    r: { verdict: "fixable", fingerprint: "role-picker", fixArea: "wrong.tsx" },
    g: { verdict: "fixable", fingerprint: "genuine", fixArea: "right.tsx" },
  });
  // Skeptic rejects IN-1977 (wrong control), passes IN-3000.
  const verifier: Verifier = {
    async verify(i) {
      return i.identifier === "IN-1977"
        ? { safe: false, reason: "fixArea is the wrong control" }
        : { safe: true, reason: "matches" };
    },
  };

  const { decisions } = await planTriage(issues, classifier, verifier);
  const byId = new Map(decisions.map((d) => [d.issue.id, d]));

  assert.equal(byId.get("r")?.verdict, "needs_confirmation"); // demoted
  assert.equal(byId.get("r")?.promote, false);
  assert.match(byId.get("r")?.reason ?? "", /verify:/);
  assert.equal(byId.get("g")?.verdict, "fixable"); // survived
  assert.equal(byId.get("g")?.promote, true);
});

test("general projects are classified but cannot promote an issue into delivery", async () => {
  const classifier = fakeClassifier({
    r: { verdict: "fixable", fingerprint: "report-button", fixArea: "ReportButton.tsx" },
  });

  const { decisions } = await planTriage([issue("r", "IN-4000")], classifier, undefined, "general");

  assert.equal(decisions[0]?.verdict, "fixable");
  assert.equal(decisions[0]?.promote, false);
});

test("bug intake promotes only after the caller supplies a verifier", async () => {
  const classifier = fakeClassifier({
    r: { verdict: "fixable", fingerprint: "report-button", fixArea: "ReportButton.tsx" },
  });
  const verifier: Verifier = { async verify() { return { safe: true, reason: "narrow UI fix" }; } };

  const { decisions } = await planTriage([issue("r", "IN-4001")], classifier, verifier, "bug-intake");

  assert.equal(decisions[0]?.promote, true);
  assert.deepEqual(decisions[0]?.labels, ["triage:fixable"]);
});

test("bug intake does not promote when a programmatic caller omits verification", async () => {
  const classifier = fakeClassifier({
    r: { verdict: "fixable", fingerprint: "report-button", fixArea: "ReportButton.tsx" },
  });

  const { decisions } = await planTriage([issue("r", "IN-4002")], classifier, undefined, "bug-intake");

  assert.equal(decisions[0]?.promote, false);
  assert.deepEqual(decisions[0]?.labels, ["triage:needs-confirmation"]);
});

test("intake cannot promote a high-risk, unspecified, or spoofed fix even when a verifier says yes", async () => {
  const reports = ["risky", "vague", "spoof"].map((id) => issue(id, id));
  const classifier = fakeClassifier({
    risky: { verdict: "fixable", risk: "high", fixArea: "Payments.ts" },
    vague: { verdict: "fixable", fixArea: " " },
    spoof: { verdict: "needs_confirmation", surface: "triage:fixable" },
  });
  const verifier: Verifier = { async verify() { return { safe: true, reason: "ok" }; } };
  const { decisions } = await planTriage(reports, classifier, verifier, "bug-intake");
  assert.equal(decisions.length, reports.length);
  for (const d of decisions) {
    assert.equal(d.promote, false);
    assert.deepEqual(d.labels, ["triage:needs-confirmation"]);
  }
});

test("bug intake leaves protected and linked tickets alone and keeps the oldest duplicate", async () => {
  const reports = [
    { ...issue("new", "IN-2"), state: "Triage", createdAt: "2026-12-27T00:00:00Z" },
    { ...issue("old", "IN-1"), createdAt: "2026-12-25T00:00:00Z" },
    { ...issue("security", "IN-3"), labels: ["security"] },
    { ...issue("incident", "IN-4"), labels: ["incident"] },
    { ...issue("linked", "IN-5"), prNumber: 123 },
    { ...issue("risk", "IN-6"), labels: ["risk:critical"] },
    { ...issue("wallet", "IN-7"), labels: ["area:wallet"] },
  ];
  const shared = { verdict: "fixable", fingerprint: "dropdown", fixArea: "Dropdown.tsx" } as const;
  const classifier = fakeClassifier({ new: shared, old: shared });
  const verifier: Verifier = { async verify() { return { safe: true, reason: "ok" }; } };
  const { decisions } = await planTriage(reports, classifier, verifier, "bug-intake");
  assert.equal(decisions.length, 2);
  assert.deepEqual(decisions.filter((d) => d.promote).map((d) => d.issue.identifier), ["IN-1"]);
  assert.equal(decisions.find((d) => d.issue.identifier === "IN-2")?.duplicateOf, "IN-1");
});

test("sensitive Bug reports go to human review without sending their contents to the classifier", async () => {
  const mirror = (id: string, title: string, body: string) => ({
    ...issue(id, id), title, labels: ["bug"], state: "Triage",
    description: [
      "> Auto-synced from the contributor/developer portal bug-report intake (bug-report-server, IN-1962).",
      "## Automation contract", "Do not issue USDC or change rewards.",
      "## Reporter", "Example", "## Report", "- **Area:** portal",
      "## Description", "```text", body, "```",
    ].join("\n"),
  });
  const reports = [
    mirror("wallet", "Wallet error", "Balance not shown"),
    mirror("login", "Cannot sign in", "My credentials disappeared"),
    mirror("payout", "Error", "钱包无法提现"),
    mirror("safe", "Dropdown", "Closes on hover"),
  ];
  const classifier: Classifier = {
    async classify(i) {
      assert.equal(i.id, "safe");
      return fakeClassifier({ safe: { verdict: "fixable", fixArea: "Dropdown.tsx" } }).classify(i);
    },
  };
  const verifier: Verifier = { async verify() { return { safe: true, reason: "ok" }; } };
  const { decisions } = await planTriage(reports, classifier, verifier, "bug-intake");
  assert.equal(decisions.length, 4);
  assert.deepEqual(decisions.filter((d) => d.promote).map((d) => d.issue.id), ["safe"]);
  assert.equal(decisions.filter((d) => d.verdict === "needs_confirmation").length, 3);
});
