# Agent instructions

## Working on changes

- Use `pnpm` for this repository. For setup, code navigation, and documentation conventions, consult the relevant sections of [CONTRIBUTING.md](CONTRIBUTING.md). Its external contribution steps (forking, opening issues, and submitting PRs) are not prerequisites for user-requested local work.
- Before choosing tests, read the [shared testing policy](docs/testing.md). Classify the diff by affected behavior and dependencies, combine applicable rows, and state required checks plus reasons for omitting expensive checks. Use the same policy for human and AI work; do not infer scope from filenames alone.
- Use the smallest checks that answer a concrete question about the change. Apply the low-risk path in [the shared testing policy](docs/testing.md#select-tests-from-behavior) before selecting broader checks; application edits do not automatically require `pnpm check`, a full UI suite, a build or native acceptance. `pnpm test:scope -- <scope or test file>…` is the focused entry (`--list` names the scopes, `--dry-run` shows what runs); report its pass as that scope's evidence, not a full regression. Use full checks (`pnpm check`, `pnpm acceptance:regression`, the recipes) for broad/shared runtime changes, relevant high-risk boundaries or explicit task requirements. Before running checks, briefly state the task-local recipe and follow [select once, validate once](docs/testing.md#select-once-validate-once); after a later edit, rerun only the checks it affects. Documentation-only work checks affected links/anchors, commands and translations plus `git diff --check`; do not launch the app or record for documentation alone.
- Report checks/results, scope-based exclusions, and required-but-unverified cases separately. Missing tools or permissions mean blocked, not not-applicable; a user waiver remains untested. Stop after required checks pass unless another edit, failure or unresolved concern warrants more testing.
- Follow the testing policy’s shared-machine rules: serialize builds consuming the same `out/`/`dist/`, and give one executor exclusive use of the desktop/audio/global shortcuts for each acceptance round.
- When a task will need a desktop round (Electron fixtures, native acceptance or recording), start `caffeinate -d -i -t 5400` (1.5 hours) in the background before the first edit, and stop it after the final round's cleanup or when the task ends early; report that it ran. It only keeps an unattended session from idling into a lock between rounds: it never unlocks a locked session, and the testing policy's lock rules still apply. Skip it when the maintainer wants the normal auto-lock.
- Automated checks do not prove screen or system-audio capture works. Report which recording behaviors were actually tested and which remain unverified.
- Keep test and preview UI visually aligned with the app: use the production pages, components, CSS, fonts and design tokens. At matching language, theme, window size and zoom, the layout and styles must match; do not maintain a separate test design or inject styles to make a visual check pass. Demonstration data and fixture version text may differ. UI tests assert behaviour, accessibility and design-agnostic invariants only, never design values or pixel baselines, so the design can change freely. Follow the [UI alignment rules](docs/testing.md#keep-test-ui-aligned-with-the-app).

## Worktrees

- The main checkout is the maintainer's. An agent does not switch branches, commit or build there: each task works in its own git worktree from `origin/main`, created beside the main checkout (for example `../recordstuff-<task>`, never in `/tmp`), or the one its harness created.
- Run `pnpm setup:worktree` in a new worktree before anything else (t3.json runs it when T3 Code creates one): it installs from the lockfile and gives the worktree its own native engine Cargo output, a copy-on-write clone of the main checkout's (seconds, no extra disk until it diverges). While `.worktree-setup/running` names a live process, wait for that setup instead of running your own install.
- Stop only processes you started, by the pid you captured; quit RecordStuff normally. Worktrees do not separate the installed app, its settings, permissions or global shortcuts, so desktop rounds stay one at a time.
- After the PR merges or closes, remove its worktree and local branch (`git worktree remove <path>`, `git branch -d <branch>`).

## Operating the app

- RecordStuff runs in the menu bar without a normal main window; do not treat the absence of a window as a launch failure.
- During development, you may stop recordings and quit, restart or rebuild RecordStuff as needed without asking for confirmation. The development app is available for testing; do not treat possible active use as a blocker.
- After each complete app acceptance round, including failures or interruption, restore changed settings, close test UI, quit the tested app normally, and confirm its processes have exited. Leave it closed for the next run or rebuild. Report incomplete cleanup as a failure or blocker; unit checks and intermediate UI-entry commands do not close unrelated apps.
- Before a desktop test takes control, follow the [readiness handoff](docs/testing.md#confirm-desktop-handoff-before-testing): explain the scope, ask the user to reply “好了”, then stop output and wait for that reply before desktop interaction. A fixed delay is not confirmation; this handoff is separate from authorization to change or restart the app.
- For native UI acceptance, choose a project runner or Computer Use for each operation by the [selection rule](docs/testing.md#scripted-runner-or-computer-use), and use the project [native acceptance skill](.agents/skills/native-acceptance/SKILL.md) for agent-run rounds, whichever agent runs them. Build and signing details belong in the [tooling guide](docs/system-design/tooling.md).

## Task-specific references

- When executing or updating a plan, follow [plans/README.md](plans/README.md) for order, status, and completion handling.
- When preparing a release, follow [release automation](docs/system-design/releases.md). Pushing a version tag triggers public publication.
- Do not commit, push, open a PR, or publish unless the user requests it. Executing a plan step is such a request for that step's branch, commits, push and pull request (see below), never for a merge, a tag or a release.

## Plans, skills and delivery

- Write a plan before work that changes what users see, spans several modules, needs a desktop round, or needs the maintainer to decide something; make small fixes, documentation and obvious bug fixes directly. [Plan rules](plans/RULES.md) give the planning workflow and which skill serves each stage.
- Skills copied from [pstack](.agents/pstack/README.md) and [tstack](.agents/tstack/README.md) live in `.agents/skills/` beside the project's own. This file, the [testing policy](docs/testing.md) and the plan rules take precedence over any skill: skip a skill's step that conflicts with them and say so in one line.
- Every plan step, in this order (the maintainer's decision, 2026-11-30):
  1. Before changing data shapes, protocol or IPC messages, or stored settings: [`architect`](.agents/skills/architect/SKILL.md) (add [`statechart`](.agents/skills/statechart/SKILL.md) for a flow with racing events).
  2. Implement with [`claude-implement-with-gpt6-1-sol-review`](.agents/skills/claude-implement-with-gpt6-1-sol-review/SKILL.md).
  3. Deliver with `file-pr`, then `babysit-pr`. The PR body follows [the PR template](.github/pull_request_template.md): every stage's skill `used` or `skipped — <why>`, the checks run on the final revision, whether desktop or live rounds ran after the last review fix, and what was not verified. The PR evidence check fails a PR without them; fix the body, not the check.
  4. Before any desktop round: the “好了” handoff, then [native acceptance](.agents/skills/native-acceptance/SKILL.md).
- From the implementation of plan 103 on (the maintainer's decision, 2026-11-29), plan work is delivered by pull request: a branch from `main` per verifiable step, filed with the [`file-pr`](.agents/skills/file-pr/SKILL.md) skill and watched through CI with [`babysit-pr`](.agents/skills/babysit-pr/SKILL.md). Only the maintainer merges; an agent merges a PR only when told to for that PR. Plan documents and process changes may still be committed on `main` when the maintainer asks.
