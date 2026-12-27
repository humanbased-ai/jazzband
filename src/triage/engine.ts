import type { Issue } from "../core/types.js";
import { dedup } from "./dedup.js";
import type { Classification, Classifier, TriageDecision, TriagePlan, Verdict, Verifier } from "./types.js";
import type { TriageMode } from "../core/types.js";

const VERDICT_LABEL: Record<Verdict, string> = {
  fixable: "triage:fixable",
  duplicate: "triage:duplicate",
  needs_confirmation: "triage:needs-confirmation",
  unimportant: "triage:unimportant",
  dangerous: "triage:dangerous",
};

/** Linear labels are normalized to lowercase. Never send human-only issues to a model. */
export function canScreenBug(issue: Issue): boolean {
  return issue.prNumber === null && !issue.labels.some((label) =>
    /^(?:security|incident|auth|identity|kyc|payments?|billing|infra|risk:critical|risk:high|hold:manual)(?:$|:)/.test(label),
  );
}

function labelsFor(classification: Classification, mode: TriageMode): string[] {
  const labels = [VERDICT_LABEL[classification.verdict]];
  // An untrusted report must not be able to introduce a second verdict as its surface.
  const surface = classification.surface.trim();
  if (surface && (mode !== "bug-intake" || /^portal:[a-z0-9_-]+$/.test(surface))) labels.push(surface);
  // Dangerous issues also carry risk + security labels (see /triage-bugs contract).
  if (classification.verdict === "dangerous") labels.push("risk:critical", "security");
  return labels;
}

/**
 * Plan triage for a batch of bug reports: classify each issue, collapse duplicates by fingerprint,
 * and decide labels + promotion. Only safe, non-duplicate, `fixable` issues are promoted into the
 * delivery loop; dangerous/needs-confirmation/unimportant/duplicate are never promoted.
 *
 * Bug intake orders Linear results by creation time before picking a canonical report.
 */
export async function planTriage(
  issues: Issue[],
  classifier: Classifier,
  verifier?: Verifier,
  mode: TriageMode = "delivery",
): Promise<TriagePlan> {
  if (mode === "bug-intake") {
    const created = (i: Issue) => i.createdAt ? Date.parse(i.createdAt) : Infinity;
    issues = issues.filter(canScreenBug).sort((a, b) => created(a) - created(b) || a.id.localeCompare(b.id));
  }
  const classifications = await Promise.all(issues.map((issue) => classifier.classify(issue)));
  const byId = new Map(classifications.map((c) => [c.issueId, c]));
  const identifierById = new Map(issues.map((issue) => [issue.id, issue.identifier]));

  const { duplicateOf } = dedup(classifications.map((c) => ({ id: c.issueId, fingerprint: c.fingerprint })));

  // Adversarial second opinion: a fixable verdict that fails verification is demoted so it
  // is labeled + left for a human instead of auto-fixed on a shaky call.
  for (const issue of issues) {
    if (duplicateOf.has(issue.id)) continue;
    const c = byId.get(issue.id)!;
    if (c.verdict !== "fixable") continue;
    if (mode === "bug-intake" && (!verifier || c.risk !== "normal" || !c.fixArea.trim())) {
      byId.set(issue.id, { ...c, verdict: "needs_confirmation", reason: "Needs a verified low-risk fix area." });
    } else if (verifier) {
      const { safe, reason } = await verifier.verify(issue, c);
      if (!safe) byId.set(issue.id, { ...c, verdict: "needs_confirmation", reason: `verify: ${reason}` });
    }
  }

  const decisions: TriageDecision[] = issues.map((issue) => {
    const canonicalId = duplicateOf.get(issue.id);
    if (canonicalId !== undefined) {
      return {
        issue,
        verdict: "duplicate",
        labels: [VERDICT_LABEL.duplicate],
        duplicateOf: identifierById.get(canonicalId) ?? canonicalId,
        promote: false,
        reason: `duplicate of ${identifierById.get(canonicalId) ?? canonicalId}`,
      };
    }

    const classification = byId.get(issue.id)!;
    return {
      issue,
      verdict: classification.verdict,
      labels: labelsFor(classification, mode),
      duplicateOf: null,
      // A generic project can be classified, but it must name a delivery
      // workflow before Jazzband gives an agent authority to open a PR.
      // Bug intake has the same narrow promotion but retains the reporter's
      // acceptance and reward decision outside Jazzband.
      promote: classification.verdict === "fixable" && mode !== "general",
      reason: classification.reason,
    };
  });

  return { decisions };
}
