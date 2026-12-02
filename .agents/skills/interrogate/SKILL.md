---
name: interrogate
description: "Use for \"interrogate\", \"adversarial review\", \"challenge this\", \"stress test this code\", \"find blind spots\", or \"tear this apart\". Adversaries from different providers try to break a change or design, and only findings proven by a run survive."
disable-model-invocation: true
---

# Interrogate

Adversaries try to break a change or a design. A finding survives only when a run proves it. Report the findings. Do not apply fixes.

## Frame

The scope is what the user names. Otherwise it is the branch diff from its merge base with the base branch, through the working tree. Restate the intent in your own words, from the user's message, the commits and the pull request's description. Ask the user when the intent is unclear.

## Fan out

Each adversary works in its own checkout, so it cannot touch yours, and a new worktree leaves uncommitted edits out. Do not commit for this: have each adversary copy the working tree's changes in, as its first step, from the absolute path of your checkout (`<parent>`) and the id `git rev-parse HEAD` prints there:

```sh
git checkout --detach <id>
git -C <parent> diff --binary HEAD | git apply --allow-empty
git -C <parent> ls-files -o --exclude-standard -z | rsync -a --from0 --files-from=- <parent>/ ./
```

In T3 Code, call `orchestrator_capabilities` once per thread, then start one adversary per reachable provider in one message, each with `delegate_task`, `isolation: "worktree"`, high reasoning and that provider's latest flagship model (GPT Sol, Claude Opus), resolved from `orchestrator_capabilities`, not a hardcoded ID. With one provider, run two adversaries on different models and say so. Follow each task's `next`; do not poll. If one returns nothing, go on with the rest and note the dropout.

The adversary has none of this conversation. Give it the scope, the intent and this brief:

> Break this change. Prove each finding with a run against the real code, such as a failing test, a repro script, or command output that shows the wrong behavior. For a design or plan, run a prototype or probe the current tree. Keep repros in your own worktree. Report your worktree's absolute path, and each finding with a title, the exact command, the paths of its repro files, the output it printed, and the output the intent requires. Leave out anything you did not run. That covers style, naming, structure, and risks that need a future change to matter. No findings is a valid result.

## Verify

Rerun each finding's command yourself, in the worktree of the adversary that reported it, where its repro files are. Keep a finding when the output shows the failure and the failure breaks the intent. Drop the rest. Merge findings that share a root cause. Adversaries find different failures, so the verdict keeps every verified finding, not one adversary's list. After the verdict, remove the adversaries' worktrees with `git worktree remove --force` (the repro files left in them make a plain removal refuse), unless the user wants a repro kept. Force only a worktree an adversary of this run reported as its own.

## Output

- **Intent**: the restatement.
- **Findings**: for each verified finding, the command, its output, how it breaks the intent, and the adversaries that found it. Say "no verified findings" when none survive.
- **Dropped**: for each adversary, the count of dropped findings and why.
