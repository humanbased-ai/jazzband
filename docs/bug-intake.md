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
```

## Check and run

Portal reports enter Linear in `Triage`. Update existing workflow copies and remove stale `--states` flags, which override the file. Use [the example](../examples/bug-intake.WORKFLOW.md) from the repository root and configure `LINEAR_API_KEY` and authenticated Claude CLI access on the scheduler host. The example runs triage only. Use the workflow file for this project because `--project` alone omits the bug-intake safeguards.

```sh
jzb check --workflow examples/bug-intake.WORKFLOW.md
jzb doctor --workflow examples/bug-intake.WORKFLOW.md
jzb triage --workflow examples/bug-intake.WORKFLOW.md --limit 5
```

The last command classifies up to five eligible reports without writing to Linear. Check the verdicts before enabling a single watcher. The limit applies after skipping previously classified reports, protected tickets and reports with a linked PR. Reports with matching fingerprints in one batch point to the oldest member.

```sh
jzb watch --workflow examples/bug-intake.WORKFLOW.md --limit 5 --execute
```

The watcher rechecks project membership, state, issue content, labels and linked PRs before posting any verdict. It leaves held, sensitive-labeled or linked reports alone. If the text of an otherwise ordinary report suggests a wallet, credentials or another sensitive area, Jazzband requests human review without sending the report to a model.

## Optional repair delivery

To permit repairs on a reviewed checkout, configure `workspace.repo`, `workspace.root`, the intended `workspace.base`, `delivery.repo`, and a `delivery.verify` command tested from the root of a fresh checkout. Ensure the runner can install dependencies, run that check, and open a GitHub PR. Preview with `watch --once` before enabling writes.

Each repair requires a fresh verification from this watcher and an unchanged report. A stored `triage:fixable` label alone cannot launch a repair through `run`. When an attempted repair opens no PR, the watcher exits with an error. If interrupted or blocked, check for an existing PR, resolve the blocker and use `watch --once --issue IN-123 --retriage` with the same workflow to recheck one report. Review the result before adding `--execute`.
