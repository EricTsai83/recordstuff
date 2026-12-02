# tstack (vendored subset)

A subset of [tstack](https://github.com/t3dotgg/tstack) by Theo Browne, MIT licensed ([LICENSE](LICENSE)), copied on 2026-11-29 at the maintainer's request for delivering plan work by pull request. Source: `t3dotgg/tstack` at commit `11e37a74d0a6868c121cd0910ab2b3bd9873b92a`.

## What is here

Skills, in [`../skills/`](../skills):

| Skill | Use |
| --- | --- |
| `file-pr` | File a short pull request that leads with the problem. |
| `babysit-pr` | Watch a pull request through CI and review, and fix the real findings. |
| `leaving-pr-comments` | The format of comments an agent posts; `file-pr` and `babysit-pr` use it. |

Left out: `full-send` and `full-stop` (they take a change to merge without the agent's own risk judgement and merge gate, or a high-risk one without the maintainer, which this repository does not allow), `sol-loop` (the repository's own [implement-with-review skill](../skills/implement-with-review/SKILL.md) is the review loop), `takeover` and `modernize`.

[AGENTS.md](../../AGENTS.md#plans-skills-and-delivery) and the [plan rules](../../plans/RULES.md) take precedence over anything in these skills; who merges a pull request, and when, is AGENTS.md's Merging rule.

## Local changes

Shortened on 2026-12-02 at the maintainer's request, to T3 Code and to what the work on plan 103 used:

- `council` is removed: its review by several models in parallel through `delegate_task` is now the panel of the [implement-with-review skill](../skills/implement-with-review/SKILL.md), without its scores or its rounds without limit.
- `babysit-pr` waits with T3 Code's `watch_pull_request` only: `scripts/pr-wait` and the rules for review bots this repository does not run (Greptile, Macroscope, CodeRabbit) are removed, and merging follows AGENTS.md instead of the skill's own rule.

## Updating

Copy the same folders again from a newer commit, reapply the local changes above, and update the commit above.
