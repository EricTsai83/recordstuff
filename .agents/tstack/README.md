# tstack (vendored subset)

A subset of [tstack](https://github.com/t3dotgg/tstack) by Theo Browne, MIT licensed ([LICENSE](LICENSE)), copied on 2026-11-29 at the maintainer's request for delivering plan work by pull request. Source: `t3dotgg/tstack` at commit `11e37a74d0a6868c121cd0910ab2b3bd9873b92a`.

## What is here

Skills, in [`../skills/`](../skills):

| Skill | Use |
| --- | --- |
| `file-pr` | File a short pull request that leads with the problem. |
| `babysit-pr` | Watch a pull request through CI and review, and fix the real findings. |
| `sol-loop` | GPT Sol reviews a change in rounds before it is pushed, when the maintainer says “sol loop”. |
| `council` | Models from different providers (here Claude Opus and GPT Sol) each judge the same question or change and score it, when the maintainer says “council”. |
| `leaving-pr-comments` | The format of comments an agent posts; `file-pr` and `babysit-pr` use it. |

Left out: `full-send` and `full-stop` (they take a change to merge without the agent's own risk judgement and merge gate, or a high-risk one without the maintainer, which this repository does not allow), `takeover` and `modernize`.

[AGENTS.md](../../AGENTS.md#issues-skills-and-delivery) takes precedence over anything in these skills; who merges a pull request, and when, is AGENTS.md's Merging rule.

## Local changes

Shortened on 2026-12-02 at the maintainer's request, to T3 Code and to what the work on plan 103 used, then adjusted:

- `council` runs with two providers when only two are reachable (2026-11-29): this environment reaches Claude and Codex only. It was removed on 2026-12-02 and restored with that change on 2026-12-03, when the maintainer decided that `sol-loop` and `council` run only when asked, as upstream, instead of `sol-loop` on every change. Who sits on it and the passing score are in AGENTS.md and the maintainer's request.
- `babysit-pr` waits with T3 Code's `watch_pull_request` only: `scripts/pr-wait` and the rules for review bots this repository does not run (Greptile, Macroscope, CodeRabbit) are removed, and merging follows AGENTS.md instead of the skill's own rule.

## Updating

Copy the same folders again from a newer commit, reapply the local changes above, and update the commit above.
