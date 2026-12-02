# pstack (vendored subset)

A subset of [pstack](https://github.com/cursor/plugins/tree/main/pstack) by Lauren Tan (poteto), MIT licensed ([LICENSE](LICENSE)), copied on 2026-11-29 at the maintainer's request for planning features before implementation. Source: the Claude Code tree `harness/pstack/claude-code` of `cursor/plugins` at commit `4d5593ed7f5d978ab643800443aad3d8c131d289`.

## What is here

Skills, in [`../skills/`](../skills):

| Skill | Use |
| --- | --- |
| `interrogate` | Adversarial review by models from different providers that keeps only findings proven by a run. |
| `statechart` | Check a TLA+ model and draw it as a Mermaid statechart (`scripts/test` left out). |

Also `poteto-mode`'s [prototype playbook](playbooks/prototype.md), which the plan rules use. This repository's own rules ([AGENTS.md](../../AGENTS.md), [plans](../../plans/README.md), [testing policy](../../docs/testing.md)) take precedence over anything in these skills.

## Local changes

- `statechart` runs TLC on [tla-ts](https://github.com/aidenybai/tla-ts) instead of Java (2026-11-29): `findTlc` and the SANY error run in `scripts/run.ts`, and the Run section of its `SKILL.md`.
- `statechart`'s Lean 4 proof charts are removed (2026-11-29): `scripts/lean/`, its CLI mode, and its sections in `SKILL.md` and `references/render.md`.
- The prototype playbook names this repository's skills and plans (2026-11-29).
- Shortened on 2026-12-02 at the maintainer's request, to what the work on plan 103 used:
  - `interrogate` starts its adversaries with T3 Code's `delegate_task`, each in its own worktree, and no longer borrows `arena`'s phases.
  - `arena` and the Claude Code adapter (`claude-code.md`), which only `arena`, `architect` and `interrogate` read, are removed.
  - `in-your-own-words`, `architect` and `principle-experience-first` are now one line each in the [plan rules](../../plans/RULES.md) and the [implement-with-review](../skills/implement-with-review/SKILL.md) skill; `principle-exhaust-the-design-space` is the prototype playbook's step 4.
  - `sharpen` and `reframe`, never used, are removed.

## Updating

Copy the same folders again from a newer commit of `harness/pstack/claude-code`, reapply the local changes above, and update the commit above.
