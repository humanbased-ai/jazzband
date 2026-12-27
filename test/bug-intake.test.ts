import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { main } from "../src/cli/main.js";
import { loadWorkflow } from "../src/core/workflow.js";

function fixture(t: TestContext, delivery = false) {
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
    "classifier: {runner: claude-cli}", "workspace: {root: ./runs, repo: fixture}",
    delivery ? "delivery: {repo: test/repo, verify: 'pnpm test'}" : "", "---", promptTemplate,
  ].join("\n"));
  writeFileSync(join(root, "git"), '#!/bin/sh\nif [ "$1" = "status" ]; then echo " M Tooltip.tsx"; fi\n', { mode: 0o700 });
  writeFileSync(join(root, "gh"), '#!/bin/sh\nif [ "$2" = "create" ]; then echo "https://github.com/test/repo/pull/1"; fi\n', { mode: 0o700 });
  writeFileSync(join(root, "bash"), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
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
    description: "## Description\nTooltip closes on hover.",
    labels: { nodes: id === "old" ? [{ name: "triage:fixable" }] : [] },
  }));
  const comments: string[] = [];
  const mutations: string[] = [];
  const refresh = { count: 0, change: () => {} };
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  t.mock.method(console, "error", (line: string) => logs.push(line));
  t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
    const { query, variables } = JSON.parse(request.body as string);
    const ok = (data: object) => Response.json({ data });
    if (query.includes("JazzbandLinearPoll")) {
      if (variables.stateNames.includes("Triage") && ++refresh.count === 2) refresh.change();
      return ok({ issues: { nodes: variables.stateNames.includes("Triage") ? nodes : [], pageInfo: { hasNextPage: false } } });
    }
    if (query.includes("projects(filter")) return ok({ projects: { nodes: [{ teams: { nodes: [{ id: "t" }] } }] } });
    if (query.includes("team(id:")) return ok({ team: { labels: { nodes: [{ id: "l", name: "triage:fixable" }] } } });
    if (query.includes("issueAddLabel")) {
      mutations.push(variables.id);
      nodes.find((i) => i.id === variables.id)!.labels.nodes.push({ name: "triage:fixable" });
      return ok({ issueAddLabel: { success: true } });
    }
    if (query.includes("commentCreate")) {
      comments.push(variables.issueId + " " + variables.body);
      return ok({ commentCreate: { success: true } });
    }
    throw new Error("unexpected Linear operation");
  });
  const watch = (...args: string[]) => main(["watch", "--workflow", workflow, "--once", "--limit", "1", ...args]);
  return { root, nodes, logs, comments, mutations, refresh, watch };
}

test("watch dispatches a newly verified portal report once, skipping a stale label on both polls", async (t) => {
  const { root, comments, watch } = fixture(t, true);
  for (let i = 0; i < 2; i++) assert.equal(await watch("--execute"), 0);
  assert.deepEqual(comments.map((s) => s.split(" ")[0]), ["fresh", "fresh"]);
  assert.match(comments[1]!, /opened a PR/);
  const worked = readFileSync(join(root, "worked"), "utf8");
  assert.deepEqual(worked.match(/IN-\w+/g), ["IN-fresh"]);
  assert.match(worked, /Tooltip closes on hover/);
});

test("the example is triage-only and does not claim or launch a repair", async (t) => {
  const { root, comments, watch } = fixture(t);
  assert.equal(await watch("--execute"), 0);
  assert.equal(comments.length, 1);
  assert.doesNotMatch(comments[0]!, /picked up/);
  assert.equal(existsSync(join(root, "worked")), false);
  assert.equal(loadWorkflow("examples/bug-intake.WORKFLOW.md").config.delivery, undefined);
});

test("an opted-in dry run previews the newly verified repair without writing or launching", async (t) => {
  const { root, logs, comments, mutations, watch } = fixture(t, true);
  assert.equal(await watch(), 0);
  assert.deepEqual(logs.filter((l) => l.includes("run would work")), ["run would work IN-fresh (Triage)"]);
  assert.deepEqual(comments, []);
  assert.deepEqual(mutations, []);
  assert.equal(existsSync(join(root, "worked")), false);
});

test("a blocked PR fails visibly with a manual retry and no repeat dispatch", async (t) => {
  const { root, logs, comments, watch } = fixture(t, true);
  writeFileSync(join(root, "bash"), "#!/bin/sh\nexit 1\n");
  assert.equal(await watch("--execute"), 1);
  assert.match(logs.join("\n"), /verify failed/);
  assert.match(logs.join("\n"), /--once --issue IN-fresh --retriage/);
  assert.doesNotMatch(logs.join("\n"), /agent succeeded|retry #/);
  assert.equal(await watch("--execute"), 0);
  assert.equal(comments.length, 1);
  assert.deepEqual(readFileSync(join(root, "worked"), "utf8").match(/IN-\w+/g), ["IN-fresh"]);
});

test("watch cannot continually retriage the whole queue", async (t) => {
  const { comments, watch } = fixture(t);
  assert.equal(await watch("--retriage", "--execute"), 1);
  assert.deepEqual(comments, []);
});

test("watch rechecks active project membership, holds, linked PRs, verdicts and edits before writing", async (t) => {
  const { nodes, comments, mutations, refresh, watch } = fixture(t);
  const ids = ["gone", "paused", "linked", "classified", "edited", "moved"];
  const reports = ids.map((id) => ({ ...structuredClone(nodes[1]!), id, identifier: "IN-" + id }));
  nodes.push(...reports);
  refresh.change = () => {
    nodes.splice(nodes.indexOf(reports[0]!), 1);
    reports[1]!.labels.nodes.push({ name: "hold:manual" });
    Object.assign(reports[2]!, { attachments: { nodes: [{ url: "https://github.com/test/repo/pull/9" }] } });
    reports[3]!.labels.nodes.push({ name: "triage:needs-confirmation" });
    reports[4]!.description = "Report changed during classification";
    reports[5]!.state.name = "Todo";
  };
  assert.equal(await watch("--execute", "--limit", "10"), 0);
  assert.deepEqual(mutations, ["fresh"]);
  assert.deepEqual(comments.map((s) => s.split(" ")[0]), ["fresh"]);
});
