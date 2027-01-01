# Verification index

[English](README.md) | [繁體中文](../zh-TW/verification/README.md)

For what to run now, use the [testing policy](../testing.md) and the [shared acceptance cases](../acceptance.md). This page says where recorded evidence is; each result belongs to one revision and one environment, and is not a claim that the current checkout passes.

- **A change:** its checks, its desktop round and what stayed unverified are in its pull request. A conclusion that outlasts it is in [system design](../system-design/README.md).
- **A release:** `releases/<version>.md`, written by the release workflow and completed by the maintainer, newest [3.5.2](releases/3.5.2.md). The [platform table](../../README.md#platforms) sums up what has been verified on hardware.
- **Raw runs:** `docs/verification/measurements/`, written by the runners, is gitignored and local. Never link to it as shared evidence: a fresh clone does not have it.
- **Work before 2026-12-02** was organised in numbered plans, which comments and documents still name (`plan 076`). Their closing records were removed on 2027-01-01 and stay in Git history:

  ```bash
  git show 4519f4b4:docs/verification/plan-index-archive.md   # every plan, one summary each
  git show 4519f4b4:docs/verification/history-2026-09.md      # also history-2026-10.md and history-2026-12.md
  ```
