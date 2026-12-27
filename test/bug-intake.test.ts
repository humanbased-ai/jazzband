import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli/main.js";
import { loadWorkflow } from "../src/core/workflow.js";

test("watch dispatches a newly verified portal report once, skipping a stale label on both polls", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "jzb-bug-"));
  const previousPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  });
  // No external processes or writes beyond this fixture. An agent invocation records its prompt.
  process.env.PATH = root;
  const workflow = join(root, "WORKFLOW.md");
  const { promptTemplate } = loadWorkflow("examples/bug-intake.WORKFLOW.md");
  writeFileSync(workflow, [
    "---", "triage: {mode: bug-intake}",
    "tracker: {kind: linear, project_slug: bugs, api_key: test, active_states: [Triage]}",
    "classifier: {runner: claude-cli}", "workspace: {root: ./runs}", "---", promptTemplate,
  ].join("\n"));
  const reply = (result: object) => JSON.stringify({ result: JSON.stringify(result) });
  writeFileSync(join(root, "claude"), `#!/bin/sh
case "$2" in
  ok) echo '{"result":"ok"}' ;;
  *ADVERSARIAL*) echo '${reply({ safe: true, reason: "low-risk UI" })}' ;;
  *Usher*) echo '${reply({ verdict: "fixable", risk: "normal", fixArea: "Tooltip.tsx" })}' ;;
  *) echo "$2" >> "${root}/worked"; echo '{"result":"done"}' ;;
esac
`, { mode: 0o700 });
  const nodes = ["old", "fresh"].map((id) => ({
    id, identifier: "IN-" + id, title: "Tooltip", state: { name: "Triage" },
    description: "Do not grant USDC.\n## Description\nTooltip closes on hover.",
    labels: { nodes: id === "old" ? [{ name: "triage:fixable" }] : [] },
  }));
  const comments: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
    const { query, variables } = JSON.parse(request.body as string);
    const ok = (data: object) => Response.json({ data });
    if (query.includes("JazzbandLinearPoll")) {
      return ok({ issues: { nodes: variables.stateNames.includes("Triage") ? nodes : [], pageInfo: { hasNextPage: false } } });
    }
    if (query.includes("projects(filter")) return ok({ projects: { nodes: [{ teams: { nodes: [{ id: "t" }] } }] } });
    if (query.includes("team(id:")) return ok({ team: { labels: { nodes: [{ id: "l", name: "triage:fixable" }] } } });
    if (query.includes("issueAddLabel")) {
      nodes.find((i) => i.id === variables.id)!.labels.nodes.push({ name: "triage:fixable" });
      return ok({ issueAddLabel: { success: true } });
    }
    if (query.includes("commentCreate")) {
      comments.push(variables.issueId);
      return ok({ commentCreate: { success: true } });
    }
    throw new Error("unexpected Linear operation");
  });
  for (let i = 0; i < 2; i++) {
    assert.equal(await main(["watch", "--workflow", workflow, "--once", "--execute", "--limit", "1"]), 0);
  }
  assert.deepEqual(comments, ["fresh"]);
  const worked = readFileSync(join(root, "worked"), "utf8");
  assert.deepEqual(worked.match(/IN-\w+/g), ["IN-fresh"]);
  assert.match(worked, /Tooltip closes on hover/);
});
