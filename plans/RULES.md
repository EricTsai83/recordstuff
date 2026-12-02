# Rules for working on plans

[English](RULES.md) | [繁體中文](RULES.zh-TW.md)

These rules apply to every agent and person executing or updating a plan in this folder, alongside the [plan index](README.md). Added on 2026-10-29 at the maintainer's request.

## Replies and questions stand on their own

Every reply, progress update, question and decision request to the maintainer must be understandable without reading the plan:

- Give enough information to act on. Say what the question is about, why it matters, what each option means in practice and what it costs, in plain words.
- Do not lean on the plan's internal labels. Gate, decision, requirement and principle codes (for example G1, D1, R2, P5), step numbers and stop-rule names may appear only next to a plain explanation of what they are, never in their place.
- Do not refer the maintainer to the plan, an earlier message or a file to understand what is being asked. If something earlier matters, restate it briefly.
- Each question or reply is read on its own: assume the maintainer sees only it, for instance in a question dialog without the conversation behind it.

## Planning and delivery workflow

Added on 2026-11-29 at the maintainer's request; shortened on 2026-12-02, also at the maintainer's request, to the skills the work on plan 103 used. A plan is written when [AGENTS.md](../AGENTS.md#plans-skills-and-delivery) says one is needed. The skills below are tools: AGENTS.md, the [testing policy](../docs/testing.md) and these rules take precedence over them.

| Stage | How | When |
| --- | --- | --- |
| Understand the request | Restate in your own words the maintainer's goal and the problem being solved. | **Required** for every plan; the maintainer confirms before design starts. |
| Settle a contested design | The [prototype playbook](../.agents/pstack/playbooks/prototype.md): 2–3 throwaway prototypes outside the repository for the maintainer to compare. | Two or more reasonable options change what users see and the app has no precedent, or the maintainer and agent disagree. In a scope trade-off, choose the user's experience over implementation convenience: fewer features, each finished. |
| Shape before code | [Shape before code](../.agents/skills/implement-with-review/SKILL.md#shape-before-code) in `implement-with-review`'s briefing. | **Required** before a step that changes data shapes, protocol or IPC messages, stored settings or module boundaries. |
|  | [`statechart`](../.agents/skills/statechart/SKILL.md) | A flow with about four or more states or racing events (recording lifecycle, countdown, a window closing). Turn each bug path it finds into a test. |
| Write the plan | This folder's format. | Maintainer decisions with dates; agent proposals marked as such. |
| Implement and review | [`implement-with-review`](../.agents/skills/implement-with-review/SKILL.md) | Every implementation step: one reviewer from another provider, and its panel of two for a high-risk step or when the maintainer or the plan asks for a council. |
|  | [`interrogate`](../.agents/skills/interrogate/SKILL.md) | At the agent's judgment for a high-risk boundary (capture, the protocol, the file lifecycle). |
| Deliver | [`file-pr`](../.agents/skills/file-pr/SKILL.md), then [`babysit-pr`](../.agents/skills/babysit-pr/SKILL.md) | One pull request per verifiable step, watched until CI passes. Who merges, and when, is [AGENTS.md's Merging rule](../AGENTS.md#plans-skills-and-delivery), the one place that says it. |

A row not marked required applies only when its condition holds; a plan may require more. Use a skill by reading its `SKILL.md` and following it: `statechart` and `interrogate` are not loaded automatically, so this table decides when they apply. The repository's own skills, such as [`native-acceptance`](../.agents/skills/native-acceptance/SKILL.md), keep their own triggers.

Each step's pull request carries its own evidence (the checks it ran, and for a desktop round the record of that round), in the sections of [the PR template](../.github/pull_request_template.md), which the PR evidence workflow checks on every pull request (the maintainer's decisions, 2026-12-01): the skills used and what the review found, with a reason for a skill above whose condition held and was left out; the checks run on the final revision, where a desktop or live round counts only after the last review fix; the risk (low, medium or high, with why) that decides who merges; and what was not verified. A step whose pull request is not merged is not done; the next step branches from `main` after the merge, or from the previous step's branch only when it needs that unmerged work, which the pull request says.
