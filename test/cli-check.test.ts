import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli/main.js";

function workflowFile(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "jz-cli-"));
  const path = join(dir, "WORKFLOW.md");
  writeFileSync(path, body);
  return path;
}

test("check returns 0 for a valid linear workflow", async () => {
  const path = workflowFile(
    ["---", "tracker:", "  kind: linear", "  api_key: lin_api_1", "  project_slug: bugs", "---", "Do it."].join(
      "\n",
    ),
  );
  const code = await main(["check", "--workflow", path]);
  assert.equal(code, 0);
});

test("check returns 1 when preflight fails (missing project slug)", async () => {
  const path = workflowFile(
    ["---", "tracker:", "  kind: linear", "  api_key: lin_api_1", "---", "Do it."].join("\n"),
  );
  const code = await main(["check", "--workflow", path]);
  assert.equal(code, 1);
});

test("check returns 1 for a missing workflow file", async () => {
  const code = await main(["check", "--workflow", "/no/such/WORKFLOW.md"]);
  assert.equal(code, 1);
});

test("the portal project cannot bypass bug intake with a project-only or overridden delivery command", async (t) => {
  const messages: string[] = [];
  t.mock.method(console, "error", (message: string) => messages.push(message));
  t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected network access"); });
  const path = workflowFile("---\ntriage: {mode: delivery}\ntracker: {kind: linear, api_key: test}\n---\n");
  for (const extra of [[], ["--workflow", path]]) {
    assert.equal(await main(["run", "--project", "5cbb086a2964", "--states", "Triage", "--once", ...extra]), 1);
    assert.match(messages.at(-1)!, /bug-intake/);
  }
});
