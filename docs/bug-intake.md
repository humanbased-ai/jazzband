# Bug intake workflow

Use `triage.mode: bug-intake` only for the Linear project that receives portal bug reports. Jazzband may classify, deduplicate, label and, after its adversarial verifier approves a concrete low-risk fix, open a pull request.

It does not accept or reject a report, grant reputation or USDC, change a reporter-visible decision, merge a pull request, or alter an incident/security ticket. Those are human-owned decisions in Humanbased's bug-report service and operator console.

Other Linear projects start in `triage.mode: general`: Jazzband can label a ticket but cannot promote it to an agent. A project that has explicitly adopted normal autonomous delivery uses `triage.mode: delivery`; use `--strict` there when it needs the same adversarial verification.

```yaml
triage:
  mode: bug-intake
tracker:
  kind: linear
  api_key: $LINEAR_API_KEY
  project_slug: 5cbb086a2964
  active_states: [Triage, Backlog, Todo]
classifier:
  runner: claude-cli
delivery:
  repo: humanbased-ai/monorepo
  verify: pnpm typecheck
  forbidden_paths:
    - /migrations/
    - /infra/
    - .env
```

## Check and run

Portal reports enter Linear in `Triage`. Update existing workflow copies and remove stale `--states` flags, which override the file. Use [the example](../examples/bug-intake.WORKFLOW.md) from the repository root and configure `LINEAR_API_KEY`, `JAZZBAND_WORKSPACE_ROOT`, and authenticated Claude CLI access on the scheduler host. Repair runs also need GitHub access and the repository's verification tools.

```sh
jzb check --workflow examples/bug-intake.WORKFLOW.md
jzb doctor --workflow examples/bug-intake.WORKFLOW.md
jzb triage --workflow examples/bug-intake.WORKFLOW.md --limit 5
```

The last command classifies up to five eligible reports without writing to Linear. Check the verdicts before enabling a single watcher. The limit applies after skipping previously classified reports, protected tickets and reports with a linked PR. Reports with matching fingerprints in one batch point to the oldest member.

```sh
jzb watch --workflow examples/bug-intake.WORKFLOW.md --limit 5 --execute
```

The watcher can post labels and comments and open a verified repair PR. Each dispatch requires a fresh verification from this watcher and an unchanged report. A stored `triage:fixable` label alone cannot launch a repair through `run`. If the watcher stopped after labeling a verified report but before dispatch, check for an existing PR and use `watch --once --issue IN-123 --retriage` with the same workflow to recheck one report. Review the result before adding `--execute`.
