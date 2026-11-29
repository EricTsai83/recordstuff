# tstack (vendored subset)

A subset of [tstack](https://github.com/t3dotgg/tstack) by Theo Browne, MIT licensed ([LICENSE](LICENSE)), copied on 2026-11-29 at the maintainer's request for delivering plan work by pull request. Source: `t3dotgg/tstack` at commit `11e37a74d0a6868c121cd0910ab2b3bd9873b92a`.

## What is here

Skills, in [`../skills/`](../skills):

| Skill | Use |
| --- | --- |
| `file-pr` | File a short pull request that leads with the problem. |
| `babysit-pr` | Watch a pull request through CI and review, and fix the real findings; it merges only when the maintainer asks. |
| `leaving-pr-comments` | The format of comments an agent posts; `file-pr` and `babysit-pr` use it. |
| `council` | Review by models from different providers, for high-risk changes. |

Left out: `full-send` and `full-stop` (they take a change to merge or to merge-ready without the maintainer, which this repository does not allow), `sol-loop` (the repository's own [implement-with-review skill](../skills/claude-implement-with-gpt6-1-sol-review/SKILL.md) is the review loop), `takeover` and `modernize`.

[AGENTS.md](../../AGENTS.md) and the [plan rules](../../plans/RULES.md) take precedence over anything in these skills: in particular, only the maintainer merges.

## Local changes

- `council` runs with two providers when only two are reachable (2026-11-29); this environment has Claude and Codex.

## Updating

Copy the same folders again from a newer commit, reapply the local changes above, and update the commit above.
