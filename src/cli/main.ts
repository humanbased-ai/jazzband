#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig, validateDispatchPreflight } from "../core/config.js";
import { JazzbandError } from "../core/errors.js";
import { createWorkflowPlan } from "../core/planner.js";
import { loadWorkflow } from "../core/workflow.js";
import { removeWorkspace, workspacePathFor } from "../core/workspace.js";
import type { Issue, RawConfig, ServiceConfig } from "../core/types.js";
import type { RuntimeSource } from "../runtime/runtime.js";
import { LinearClient } from "../linear/client.js";
import { LinearWriteClient } from "../linear/writes.js";
import { ClaudeAgentClient } from "../agent/claudeClient.js";
import { runLoop } from "../runtime/loop.js";
import { makeAgentDispatcher } from "../runtime/dispatcher.js";
import { Runtime, run as runDelivery } from "../runtime/runtime.js";
import { StatusStore, serveStatus } from "../runtime/status.js";
import { chooseClassifier, fetchWithAutoStates, probeClaudeLoggedIn } from "../runtime/diagnostics.js";
import { CostMeter } from "../runtime/cost.js";
import { summarizeDelivery, type PrRow } from "../runtime/feedback.js";
import { defaultExec } from "../runtime/delivery.js";
import { ClaudeCliVerifier } from "../triage/claudeCliVerifier.js";
import { canScreenBug, planTriage } from "../triage/engine.js";
import { applyTriage } from "../triage/executor.js";
import type { Classifier } from "../triage/types.js";

const USAGE = `Jazzband — TypeScript orchestration for ticket-driven agent workflows

Usage:
  jzb go     --project <slug> [--execute]     # smart one-liner: auto auth + states + triage
  jzb doctor --project <slug>                 # check auth / linear / gh / candidates
  jzb watch  --project <slug> [--interval 30s] [--limit N] [--status-port 7337] [--execute]
  jzb triage (--project <slug> | --workflow <path>) [--limit N] [--retriage] [--execute]
  jzb run    (--project <slug> | --workflow <path>) [--once] [--limit N] [--execute]
  jzb labels   (--project <slug> | --workflow <path>)
  jzb feedback (--repo <owner/repo> | --workflow <path>)   # PR merged/closed acceptance rate
  jzb check | poll [--project <slug> | --workflow <path>]
  jzb --help   [--log-json for structured logs]

Config comes from --workflow <path> OR --project <slug> (uses $LINEAR_API_KEY +
the claude-cli classifier by default). Flags override the workflow.
Use --states "Backlog,Todo,In Progress" to set which issue states to watch.
Use --budget 2.5 (USD) to cap spend; jazzband stops launching agents once reached.

Commands:
  go       Zero-config: auto-detect auth (claude login → API key → token), auto-widen states,
           then triage. --execute writes. The "just do the right thing" command.
  doctor   Health check: config, Linear reachability + candidate count, Claude auth backend, gh.
  watch    Continuously monitor a project: triage → work fixable, every --interval. The one-liner.
  triage   Classify + dedup + label bug reports; skips already-triaged (--retriage forces).
           --strict adds an adversarial second opinion on each fixable (demotes shaky ones).
           --execute writes labels/comments (else dry-run).
  run      Work triage:fixable issues with a Claude coding agent; --execute launches agents.
  labels   Ensure the triage:* labels exist on the team.
  feedback Report how jazzband's PRs fared: merged vs closed vs open + acceptance %.
  check    Resolve config + run dispatch preflight. poll: show one tick's dispatch decision.
`;

interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command = "help", ...rest] = argv;
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = rest[i + 1];
    if (!next || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i++;
    }
  }

  return { command, flags };
}

function stringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" ? value : undefined;
}

function parseInterval(value: string | undefined, fallbackMs: number): number {
  if (!value) return fallbackMs;
  const match = /^(\d+)(ms|s|m|h)?$/.exec(value.trim());
  if (!match) return fallbackMs;
  const n = Number(match[1]);
  const unit = match[2] ?? "s";
  return unit === "ms" ? n : unit === "s" ? n * 1000 : unit === "m" ? n * 60000 : n * 3600000;
}

const DEFAULT_PROMPT =
  "Fix {{ issue.identifier }}: {{ issue.title }}.\n\n{{ issue.description }}\n\n" +
  "Steps:\n" +
  "1. Locate the EXACT control/behavior the user reported — match their wording (e.g. a 'watch' button is the Watch/Follow control, NOT a nearby Enroll/Join button). Confirm the component you found is the reported one before editing; if you can't confirm it, stop and explain rather than guess.\n" +
  "2. Reproduce the bug (a failing test that captures the reported symptom).\n" +
  "3. Fix it surgically; make the failing test pass; run the touched package's tests.\n" +
  "4. Do NOT touch git — jazzband opens the PR.\n\n" +
  "End your final message with a concise PR body in markdown (it becomes the PR description):\n" +
  "## What was wrong\n<root cause, citing the exact control/file>\n## Fix\n<the change>\n## Verification\n<the test added + result>";

/** Build config from either --workflow <path> or --project <slug>, applying flag overrides. */
function loadCliConfig(flags: Record<string, string | boolean>): { config: ServiceConfig; promptTemplate: string } {
  const project = stringFlag(flags, "project");
  const workflowFlag = stringFlag(flags, "workflow");

  let raw: RawConfig;
  let promptTemplate: string;
  let workflowDir: string;
  if (workflowFlag) {
    const loaded = loadWorkflow(resolve(workflowFlag));
    raw = loaded.config;
    promptTemplate = loaded.promptTemplate;
    workflowDir = dirname(resolve(workflowFlag));
  } else if (project) {
    raw = { tracker: { kind: "linear", api_key: "$LINEAR_API_KEY", project_slug: project }, classifier: { runner: "claude-cli" } };
    promptTemplate = DEFAULT_PROMPT;
    workflowDir = process.cwd();
  } else {
    throw new JazzbandError("config_validation_error", "provide --workflow <path> or --project <slug>");
  }

  const config = resolveConfig(raw, { workflowDir });
  if (project) config.tracker.projectSlug = project;
  if (config.tracker.projectSlug?.trim().toLowerCase() === "5cbb086a2964" && config.triage.mode !== "bug-intake") {
    throw new JazzbandError("config_validation_error", "Online Bug Reports requires --workflow examples/bug-intake.WORKFLOW.md with triage.mode: bug-intake.");
  }
  if (config.triage.mode === "bug-intake" && flags.retriage && (!flags.once || !stringFlag(flags, "issue"))) {
    throw new JazzbandError("config_validation_error", "Retry one report at a time with --once --issue <id> --retriage.");
  }
  const interval = stringFlag(flags, "interval");
  if (interval) config.polling.intervalMs = parseInterval(interval, config.polling.intervalMs);
  const states = stringFlag(flags, "states");
  if (states) config.tracker.activeStates = states.split(",").map((s) => s.trim()).filter(Boolean);
  const budget = Number(stringFlag(flags, "budget"));
  if (Number.isFinite(budget) && budget > 0) config.budgetUsd = budget;
  return { config, promptTemplate };
}

/** Wrap a LinearClient as a RuntimeSource, optionally capping candidates per --limit. */
function toSource(client: LinearClient, flags: Record<string, string | boolean>, intake = false): RuntimeSource {
  const raw = Number(stringFlag(flags, "limit"));
  const limit = Number.isInteger(raw) && raw > 0 ? raw : undefined;
  const only = stringFlag(flags, "issue")?.toLowerCase();
  return {
    fetchCandidateIssues: async () => {
      let issues = await client.fetchCandidateIssues();
      if (only) issues = issues.filter((i) => i.identifier.toLowerCase() === only);
      // A labeled or protected issue at the top of the page must not starve a bounded poll.
      if (intake) {
        issues = issues.filter((i) => canScreenBug(i) && (flags.retriage || !hasVerdict(i)));
      }
      return limit ? issues.slice(0, limit) : issues;
    },
    fetchIssueStatesByIds: (ids) => client.fetchIssueStatesByIds(ids),
  };
}

const TRIAGE_LABELS = [
  "triage:fixable",
  "triage:duplicate",
  "triage:needs-confirmation",
  "triage:unimportant",
  "triage:dangerous",
];

/** Remove workspaces for issues already in terminal states (SPEC §8.6). Best-effort. */
async function startupCleanup(config: ServiceConfig, client: LinearClient): Promise<number> {
  let removed = 0;
  try {
    const terminal = await client.fetchIssuesByStates(config.tracker.terminalStates);
    for (const issue of terminal) {
      const path = workspacePathFor(config.workspace.root, issue.identifier);
      await removeWorkspace({ root: config.workspace.root, path, hookTimeoutMs: config.hooks.timeoutMs });
      removed += 1;
    }
  } catch {
    // best-effort per SPEC §8.6 — a failed cleanup must not block startup
  }
  return removed;
}

/** Auto-pick the classifier backend (probe claude login, then degrade through env creds). */
async function smartClassifier(config: ServiceConfig): Promise<Classifier> {
  costMeter = new CostMeter(config.budgetUsd);
  const needsProbe =
    config.classifier.runner === "claude-cli" && !config.classifier.apiKey && !config.classifier.authToken;
  const claudeLoggedIn = needsProbe ? await probeClaudeLoggedIn(config.classifier.command) : false;
  const { classifier, backend } = chooseClassifier(config, { claudeLoggedIn, env: process.env, onCost });
  report(`auth: ${backend}`);
  return classifier;
}

/** Sink for user-facing progress lines; the status server swaps this to also record events. */
let report: (text: string) => void = (text) => console.log(text);

/** Shared USD meter for the current command; onCost feeds every Claude call into it. */
let costMeter = new CostMeter();
const onCost = (usd: number | undefined): void => costMeter.add(usd);
const hasVerdict = (issue: Issue): boolean => issue.labels.some((l) => l.startsWith("triage:"));
const triageOnly = (config: ServiceConfig): boolean =>
  config.triage.mode === "bug-intake" && !config.delivery.repo;

function unchangedReport(before: Issue, current?: Issue): boolean {
  return !!current && canScreenBug(current) && current.identifier === before.identifier &&
    current.title === before.title && current.description === before.description &&
    current.state === before.state && current.updatedAt === before.updatedAt &&
    current.labels.length === before.labels.length && before.labels.every((l) => current.labels.includes(l));
}

/** Classify + (optionally) label the project's candidates. */
async function doTriage(
  config: ServiceConfig,
  source: RuntimeSource,
  classifier: Classifier,
  execute: boolean,
  retriage = false,
  strict = false,
  verifiedIntake?: Map<string, Issue>,
): Promise<void> {
  const all = await source.fetchCandidateIssues();
  // Skip re-classifying issues that already carry a triage:* verdict — saves the LLM call.
  // New/unlabeled issues are always classified; --retriage forces a full re-run.
  const issues = retriage ? all : all.filter((i) => !hasVerdict(i));
  const skipped = all.length - issues.length;
  if (skipped > 0) report(`triage: skipped ${skipped} already-triaged (use --retriage to re-run)`);
  if (issues.length === 0) {
    report("triage: nothing new to classify");
    return;
  }
  // Bug intake always gets the adversarial second opinion: reports are
  // untrusted external input, and only a verified low-risk fix can enter the
  // delivery loop.  `--strict` retains the same safeguard for delivery queues.
  const verifier = strict || config.triage.mode === "bug-intake"
    ? new ClaudeCliVerifier({ command: config.classifier.command, model: config.classifier.model, onCost })
    : undefined;
  const plan = await planTriage(issues, classifier, verifier, config.triage.mode);
  for (const d of plan.decisions) {
    if (config.triage.mode === "bug-intake" && (triageOnly(config) || !verifiedIntake)) d.promote = false;
    const dup = d.duplicateOf ? ` → dup of ${d.duplicateOf}` : "";
    report(`triage ${d.issue.identifier} ${d.verdict}${dup} :: ${d.labels.join(", ")}`);
  }
  report(`triage: cost ${costMeter.summary()}`);
  if (execute) {
    const writer = new LinearWriteClient(config.tracker);
    if (config.triage.mode === "bug-intake") {
      const reader = new LinearClient(config.tracker);
      const applied = new Set<string>();
      for (const decision of plan.decisions) {
        const { issue, duplicateOf, promote } = decision;
        verifiedIntake?.delete(issue.id);
        // Read the project and states again without --limit. A lookup by issue ID alone
        // would still return a report that someone moved to another project.
        const current = (await reader.fetchCandidateIssues()).find((i) => i.id === issue.id);
        if (!unchangedReport(issue, current) || (duplicateOf && !applied.has(duplicateOf))) {
          report(`triage: skipped stale report or duplicate target for ${issue.identifier}`);
          continue;
        }
        await applyTriage({ decisions: [decision] }, writer);
        applied.add(issue.identifier);
        if (promote) verifiedIntake?.set(issue.id, issue);
      }
      report(`triage applied: labeled ${applied.size}`);
    } else {
      const result = await applyTriage(plan, writer);
      report(`triage applied: labeled ${result.labeled}; promoted ${result.promoted}`);
    }
  } else {
    if (verifiedIntake && config.triage.mode === "bug-intake") {
      for (const { issue, promote } of plan.decisions) {
        if (promote) verifiedIntake.set(issue.id, issue);
      }
    }
    report(`triage dry-run — ${plan.decisions.length} classified. Add --execute to write labels.`);
  }
}

/** Work the triage:fixable candidates with a Claude coding agent (execute) or list them (dry). */
async function doRun(
  config: ServiceConfig,
  promptTemplate: string,
  source: RuntimeSource,
  execute: boolean,
  once: boolean,
  verifiedIntake?: Map<string, Issue>,
): Promise<void> {
  if (!execute) {
    const runtime = new Runtime({ config, source, verifiedIntake, worker: async () => ({ ok: true }), now: () => Date.now() });
    let candidates = await source.fetchCandidateIssues();
    if (config.triage.mode === "bug-intake") {
      // Project the missing label only for this preview. Do not persist approvals or labels.
      candidates = candidates.flatMap((i) => {
        const approval = verifiedIntake?.get(i.id);
        return approval && unchangedReport(approval, i) ? [{ ...i, labels: [...i.labels, "triage:fixable"] }] : [];
      });
    }
    const dispatch = runtime.planDispatch(candidates);
    for (const issue of dispatch) report(`run would work ${issue.identifier} (${issue.state})`);
    report(`run dry-run — ${dispatch.length} triage:fixable issue(s). Add --execute to launch Claude agents.`);
    return;
  }
  const intake = config.triage.mode === "bug-intake";
  const blocked = new Set<string>();
  const worker = async (issue: Issue) => {
    if (intake) blocked.add(issue.identifier);
    if (costMeter.overBudget()) {
      report(`run ${issue.identifier}: skipped — budget reached (${costMeter.summary()})`);
      return { ok: false };
    }
    let ok = false;
    await makeAgentDispatcher({
      config,
      promptTemplate,
      makeClient: () => new ClaudeAgentClient({ turnTimeoutMs: config.codex.turnTimeoutMs, onCost }),
      onOutcome: (i, outcome) => {
        ok = outcome.ok && !intake;
        report(`run ${i.identifier}: agent ${outcome.ok ? "finished" : "failed"} (${outcome.turns} turn(s))`);
      },
      onPr: async (i, result) => {
        if (!result.opened) {
          report(`run ${i.identifier}: no PR (${result.reason})`);
          return;
        }
        ok = true;
        blocked.delete(i.identifier);
        report(`run ${i.identifier}: PR opened → ${result.prUrl}`);
        // Close the loop: comment the PR link on the Linear issue (no state change).
        try {
          await new LinearWriteClient(config.tracker).createComment(
            i.id,
            `🔧 Jazzband opened a PR for this bug: ${result.prUrl}\n\nReview and merge when ready — Jazzband never merges.`,
          );
        } catch (error) {
          console.error(`run ${i.identifier}: PR opened but Linear comment failed: ${(error as Error).message}`);
        }
      },
    })(issue);
    return { ok };
  };
  await runDelivery({ config, source, worker, verifiedIntake, now: () => Date.now(), log: (m) => console.error(m) }, { once });
  report(`run: cost ${costMeter.summary()}`);
  if (blocked.size) {
    const retries = [...blocked].map((id) => `watch --once --issue ${id} --retriage`).join(", ");
    throw new Error(`Repair blocked. Check for an existing PR, fix the blocker and retry with the same workflow: ${retries}. Review before adding --execute.`);
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { command, flags } = parseArgs(argv);

  if (command === "help" || command === "--help" || command === "-h") {
    console.log(USAGE);
    return 0;
  }

  // Structured logs for machine consumption / log pipelines.
  if (flags["log-json"]) {
    report = (text) => console.log(JSON.stringify({ ts: new Date().toISOString(), msg: text }));
  }

  if (command === "feedback") {
    try {
      const repo = stringFlag(flags, "repo") ?? loadCliConfig(flags).config.delivery.repo;
      if (!repo) throw new JazzbandError("config_validation_error", "pass --repo <owner/repo> (or set delivery.repo in a --workflow)");
      const r = await defaultExec(
        "gh",
        ["pr", "list", "--repo", repo, "--state", "all", "--limit", "200", "--json", "state,headRefName,title,url"],
        { cwd: process.cwd(), timeoutMs: 30000 },
      );
      if (r.code !== 0) throw new Error(`gh pr list failed: ${r.stderr.trim().slice(0, 200)}`);
      const summary = summarizeDelivery(JSON.parse(r.stdout) as PrRow[]);
      console.log(
        `Jazzband delivery: ${summary.merged} merged / ${summary.closed} closed / ${summary.open} open` +
          (summary.acceptancePct != null ? ` — ${summary.acceptancePct}% accepted` : " — none resolved yet"),
      );
      for (const row of summary.rows) console.log(`  ${row.state.padEnd(6)} ${row.url ?? row.headRefName} ${row.title ?? ""}`);
      return 0;
    } catch (error) {
      const code = error instanceof JazzbandError ? error.code : "error";
      console.error(JSON.stringify({ ok: false, code, message: (error as Error).message }, null, 2));
      return 1;
    }
  }

  if (command === "check") {
    const workflowPath = resolve(stringFlag(flags, "workflow") ?? "WORKFLOW.md");
    try {
      const workflow = loadWorkflow(workflowPath);
      const config = resolveConfig(workflow.config, { workflowDir: dirname(workflowPath) });
      validateDispatchPreflight(config);
      console.log(
        JSON.stringify(
          {
            ok: true,
            workflow: workflowPath,
            tracker: {
              kind: config.tracker.kind,
              projectSlug: config.tracker.projectSlug,
              endpoint: config.tracker.endpoint,
            },
            pollIntervalMs: config.polling.intervalMs,
            workspaceRoot: config.workspace.root,
            maxConcurrentAgents: config.agent.maxConcurrentAgents,
          },
          null,
          2,
        ),
      );
      return 0;
    } catch (error) {
      const code = error instanceof JazzbandError ? error.code : "error";
      console.error(JSON.stringify({ ok: false, code, message: (error as Error).message }, null, 2));
      return 1;
    }
  }

  if (command === "poll") {
    const workflowPath = resolve(stringFlag(flags, "workflow") ?? "WORKFLOW.md");
    try {
      const workflow = loadWorkflow(workflowPath);
      const config = resolveConfig(workflow.config, { workflowDir: dirname(workflowPath) });
      const client = new LinearClient(config.tracker);
      await runLoop(
        {
          config,
          source: client,
          dispatch: (issue) => console.log(`dispatch ${issue.identifier} (${issue.state})`),
          log: (message) => console.error(message),
        },
        { once: Boolean(flags.once) },
      );
      return 0;
    } catch (error) {
      const code = error instanceof JazzbandError ? error.code : "error";
      console.error(JSON.stringify({ ok: false, code, message: (error as Error).message }, null, 2));
      return 1;
    }
  }

  if (command === "triage") {
    try {
      const { config } = loadCliConfig(flags);
      const source = toSource(new LinearClient(config.tracker), flags, config.triage.mode === "bug-intake");
      const classifier = await smartClassifier(config);
      await doTriage(config, source, classifier, Boolean(flags.execute), Boolean(flags.retriage), Boolean(flags.strict));
      return 0;
    } catch (error) {
      const code = error instanceof JazzbandError ? error.code : "error";
      console.error(JSON.stringify({ ok: false, code, message: (error as Error).message }, null, 2));
      return 1;
    }
  }

  if (command === "run") {
    try {
      const { config, promptTemplate } = loadCliConfig(flags);
      if (config.triage.mode === "bug-intake") {
        throw new JazzbandError("config_validation_error", "Bug intake needs fresh verification. Use watch --once with your workflow.");
      }
      costMeter = new CostMeter(config.budgetUsd);
      const client = new LinearClient(config.tracker);
      if (flags.execute) await startupCleanup(config, client);
      await doRun(config, promptTemplate, toSource(client, flags), Boolean(flags.execute), Boolean(flags.once));
      return 0;
    } catch (error) {
      const code = error instanceof JazzbandError ? error.code : "error";
      console.error(JSON.stringify({ ok: false, code, message: (error as Error).message }, null, 2));
      return 1;
    }
  }

  if (command === "watch") {
    try {
      let { config, promptTemplate } = loadCliConfig(flags);
      const execute = Boolean(flags.execute);
      if (execute && !triageOnly(config)) await startupCleanup(config, new LinearClient(config.tracker));

      const statusPort = Number(stringFlag(flags, "status-port"));
      let store: StatusStore | undefined;
      if (Number.isInteger(statusPort) && statusPort > 0) {
        store = new StatusStore({
          startedAt: new Date().toISOString(),
          project: config.tracker.projectSlug ?? "?",
          mode: execute ? "execute" : "dry-run",
        });
        serveStatus(store, statusPort);
        report = (text) => {
          console.log(text);
          store!.event(new Date().toISOString(), text);
        };
        console.error(`status: http://127.0.0.1:${statusPort}`);
      }
      const classifier = await smartClassifier(config);
      // Graceful shutdown: finish the current tick, then stop cleanly (SIGINT/SIGTERM).
      let stopping = false;
      const onSignal = () => {
        stopping = true;
        console.error("watch: shutdown signal received — finishing current tick, then stopping");
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      console.error(`watch: ${config.tracker.projectSlug} every ${config.polling.intervalMs}ms${execute ? " (EXECUTE)" : " (dry-run)"}`);

      const verifiedIntake = new Map<string, Issue>();
      for (;;) {
        store?.tick(new Date().toISOString());
        const client = new LinearClient(config.tracker);
        const intake = config.triage.mode === "bug-intake";
        if (!execute) verifiedIntake.clear();
        const source = toSource(client, flags, intake);
        await doTriage(config, source, classifier, execute, Boolean(flags.retriage), Boolean(flags.strict), verifiedIntake);
        if (triageOnly(config)) {
          report("watch: triage only, repair delivery is disabled");
        } else {
          // Re-read the actual label and unchanged report immediately before dispatch.
          const delivery = intake ? toSource(client, { ...flags, limit: false }) : source;
          await doRun(config, promptTemplate, delivery, execute, true, verifiedIntake);
        }
        if (flags.once || stopping) return 0;
        await sleep(config.polling.intervalMs);
        if (stopping) return 0;
        // Hot-reload config for the next tick (SPEC §6.2); keep last-good on a bad read.
        try {
          ({ config, promptTemplate } = loadCliConfig(flags));
        } catch (error) {
          console.error(`config reload failed, keeping last-good: ${(error as Error).message}`);
        }
      }
    } catch (error) {
      const code = error instanceof JazzbandError ? error.code : "error";
      console.error(JSON.stringify({ ok: false, code, message: (error as Error).message }, null, 2));
      return 1;
    }
  }

  if (command === "labels") {
    try {
      const { config } = loadCliConfig(flags);
      const writer = new LinearWriteClient(config.tracker);
      for (const name of TRIAGE_LABELS) {
        const id = await writer.ensureLabelId(name);
        console.log(`${name} → ${id}`);
      }
      return 0;
    } catch (error) {
      const code = error instanceof JazzbandError ? error.code : "error";
      console.error(JSON.stringify({ ok: false, code, message: (error as Error).message }, null, 2));
      return 1;
    }
  }

  if (command === "doctor") {
    const line = (ok: boolean, name: string, detail: string) => console.log(`${ok ? "✅" : "❌"} ${name}: ${detail}`);
    let allOk = true;
    let config: ServiceConfig;
    try {
      config = loadCliConfig(flags).config;
      line(true, "config", `project ${config.tracker.projectSlug}`);
    } catch (error) {
      line(false, "config", (error as Error).message);
      return 1;
    }
    // Linear reachability + candidate count (auto-widening states).
    try {
      const client = new LinearClient(config.tracker);
      const found = await fetchWithAutoStates(
        (states) => new LinearClient({ ...config.tracker, activeStates: states }).fetchCandidateIssues(),
        config.tracker.activeStates,
      );
      void client;
      line(true, "linear", `reachable; ${found.issues.length} candidate(s) in [${found.states.join(", ")}]${found.widened ? " (auto-widened)" : ""}`);
      if (found.issues.length === 0) allOk = false;
    } catch (error) {
      allOk = false;
      line(false, "linear", (error as Error).message);
    }
    // Claude auth backend (graceful).
    try {
      const loggedIn = config.classifier.runner === "claude-cli" && !config.classifier.apiKey && !config.classifier.authToken
        ? await probeClaudeLoggedIn(config.classifier.command)
        : false;
      const { backend } = chooseClassifier(config, { claudeLoggedIn: loggedIn, env: process.env });
      line(true, "auth", backend);
    } catch (error) {
      allOk = false;
      line(false, "auth", (error as Error).message);
    }
    if (triageOnly(config)) {
      console.log(allOk ? "Triage ready. Preview watch --once with this workflow." : "Some checks failed.");
      return allOk ? 0 : 1;
    }
    // gh (needed for run --execute to open PRs).
    try {
      const { defaultExec } = await import("../runtime/delivery.js");
      const gh = await defaultExec("gh", ["auth", "status"], { cwd: process.cwd(), timeoutMs: 15000 });
      line(gh.code === 0, "gh", gh.code === 0 ? "authenticated (PRs OK)" : "not authenticated — `gh auth login` needed for run --execute");
    } catch {
      line(false, "gh", "gh CLI not found — needed for run --execute");
    }
    console.log(allOk ? "\nReady. Try: jzb go --project " + config.tracker.projectSlug : "\nSome checks failed — fix the ❌ above.");
    return allOk ? 0 : 1;
  }

  if (command === "go") {
    try {
      const { config } = loadCliConfig(flags);
      const classifier = await smartClassifier(config);
      const widened = await fetchWithAutoStates(
        (states) => new LinearClient({ ...config.tracker, activeStates: states }).fetchCandidateIssues(),
        config.tracker.activeStates,
      );
      if (widened.widened) report(`go: no issues in configured states — widened to [${widened.states.join(", ")}]`);
      const source: RuntimeSource = {
        fetchCandidateIssues: async () => widened.issues,
        fetchIssueStatesByIds: (ids) => new LinearClient(config.tracker).fetchIssueStatesByIds(ids),
      };
      await doTriage(config, source, classifier, Boolean(flags.execute), Boolean(flags.retriage), Boolean(flags.strict));
      if (!flags.execute) report("go: dry-run. Add --execute to write labels, then `jzb run --execute` to auto-fix.");
      return 0;
    } catch (error) {
      const code = error instanceof JazzbandError ? error.code : "error";
      console.error(JSON.stringify({ ok: false, code, message: (error as Error).message }, null, 2));
      return 1;
    }
  }

  if (command === "plan") {
    const plan = createWorkflowPlan(
      {
        ticket: stringFlag(flags, "ticket"),
        repo: stringFlag(flags, "repo"),
      },
      !flags.execute,
    );
    console.log(JSON.stringify(plan, null, 2));
    return 0;
  }

  if (command === "status") {
    console.log(
      JSON.stringify(
        {
          pr: stringFlag(flags, "pr"),
          state: "not_connected",
          next: "Wire GitHub PR reads, Crosscheck markers, and VerifyFlow markers.",
        },
        null,
        2,
      ),
    );
    return 0;
  }

  console.error(`Unknown command: ${command}\n`);
  console.log(USAGE);
  return 2;
}

function invokedAsScript(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  // Resolve symlinks so an installed bin (e.g. /opt/homebrew/bin/jzb → dist/cli/main.js) matches.
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedAsScript()) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.stack : String(error));
      process.exit(1);
    },
  );
}
