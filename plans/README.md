# Remaining Work

[English](README.md) | [繁體中文](README.zh-TW.md)

Updated: 2026-12-02. This index lists unfinished plans, their order and their hard dependencies. How replies and questions to the maintainer are written while a plan runs, and how a plan is written and delivered (the skills for each stage, a pull request per step), are in the [plan rules](RULES.md); who merges a pull request is [AGENTS.md's Merging rule](../AGENTS.md#plans-skills-and-delivery). A completed plan is removed; its closure record stays in [verification](../docs/verification/README.md) and its durable conclusions in [system design](../docs/system-design/README.md). Adopted decisions that bound the queue, such as no updater, no uninstaller on macOS, no native rewrite for size alone, and hardware verification on macOS only while the Windows x64 installer is published checked by CI alone, are recorded in [design decisions](../docs/system-design/decisions.md) rather than repeated here. The Windows tray acceptance that the closed 034 carried into 035's N17 stays open: without a Windows machine, the closed 064 left it open, and every release record lists it as untested. Releases follow [release automation](../docs/system-design/releases.md): the tag is the version and CI records each release back on main.

## Order and status

No plan is open.

Ordering rule: one plan at a time. Each plan runs to completion, including its closure record, before the next starts; no plan runs alongside another or is left half done. A decision point inside a plan pauses that plan until the maintainer answers, then the same plan continues or closes. Select the smallest relevant local checks under [the testing policy](../docs/testing.md); keep `pnpm check` for broad app verification and CI/release baselines.

## Closed plans

Closure records are in [verification](../docs/verification/README.md), by month: [2026-12](../docs/verification/history-2026-12.md), [2026-10](../docs/verification/history-2026-10.md) and [2026-09](../docs/verification/history-2026-09.md), with [051's audit](../docs/verification/audit-051.md). Each record preserves its untested cases and accepted limitations; this index does not reopen a closed plan. The index as it stood on 2026-12-02 (a summary and record link for every closed plan up to 103, the 083–087 series' shared requirements, the learning articles and the sources) is kept in the [plan index archive](../docs/verification/plan-index-archive.md).

All plan language versions live in this directory: English `<name>.md`, Traditional Chinese `<name>.zh-TW.md`.

## Completing a plan

Keep this index to unfinished work. Capture durable conclusions in [system design](../docs/system-design/README.md), write the closure record in [verification](../docs/verification/README.md), set the status above in both languages, then remove the completed plan and its translation. A closed plan gets no summary here: its record is the summary. Preserve failures and historical evidence; Git retains execution history.
