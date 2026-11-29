# pstack (vendored subset)

A subset of [pstack](https://github.com/cursor/plugins/tree/main/pstack) by Lauren Tan (poteto), MIT licensed ([LICENSE](LICENSE)), copied on 2026-11-29 at the maintainer's request for planning features before implementation. Source: the Claude Code tree `harness/pstack/claude-code` of `cursor/plugins` at commit `4d5593ed7f5d978ab643800443aad3d8c131d289`.

## What is here

Skills, in [`../skills/`](../skills):

| Skill | Use |
| --- | --- |
| `in-your-own-words` | Restate the goal and the problem before designing. |
| `sharpen` | Make a task deeper, not bigger, and rewrite the request. |
| `reframe` | Name what is being built in the field's own words. |
| `architect` | Sketch types, signatures and module structure before code. |
| `arena` | Parallel candidates for one artifact, then graft the best parts; `architect` and `interrogate` call it. |
| `interrogate` | Adversarial multi-model review that keeps only findings proven by a run. |
| `statechart` | Check a TLA+ model and draw it as a Mermaid statechart (`scripts/test` left out). |
| `principle-exhaust-the-design-space` | Build 2–3 competing prototypes for a novel interaction. |
| `principle-experience-first` | Choose user experience over implementation convenience in scope trade-offs. |

Also: [the Claude Code adapter](claude-code.md), which `architect`, `arena` and `interrogate` read first (their links were changed from `../../docs/harness/claude-code.md` to this copy), and two `poteto-mode` playbooks kept for reference, [prototype](playbooks/prototype.md) and [multi-phase plan](playbooks/multi-phase-plan.md). `poteto-mode` itself and the skills only it routes to are not copied.

The model choices that `setup-pstack` would write to `~/.claude/rules/pstack-models.md` are absent, so each skill uses its default (see the adapter's Models table). This repository's own rules ([AGENTS.md](../../AGENTS.md), [plans](../../plans/README.md), [testing policy](../../docs/testing.md)) take precedence over anything in these skills.

## Updating

Copy the same folders again from a newer commit of `harness/pstack/claude-code`, reapply the adapter link change, and update the commit above.
