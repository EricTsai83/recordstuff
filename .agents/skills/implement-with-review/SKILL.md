---
name: implement-with-review
description: Implement a plan step or scoped change, verify it, get a read-only review from another provider's model through T3 Code's delegate_task (a panel of two reviewers in parallel for a high-risk change or when the user says "council"), show every reviewer finding before any review-driven fix, validate and fix the confirmed ones, then report in the user's language. Use for every implementation step, for "implement with review", "cross-model review" and "council". Replaces claude-implement-with-gpt6-1-sol-review, codex-implement-with-opus-5-5-review and council.
---

# Implement with Review

The agent running this skill is the implementer: it owns the implementation, the final technical judgment, the fixes, the verification and the report. Reviewers are read-only delegates and their findings are evidence, not authority.

This skill runs in T3 Code, whose `delegate_task` starts the reviewers. Without `delegate_task`, say so and use the fallback below.

## Reviewers

This table is the one place that names models. Change it here when a model is replaced.

| Implementer | Reviewer | Second reviewer (panel only) |
| --- | --- | --- |
| Claude | Codex `gpt-6.1-sol` | Claude `claude-opus-5-5` |
| Codex | Claude `claude-opus-5-5` | Codex `gpt-6.1-sol` |

| Change | Review |
| --- | --- |
| Documentation only, with no code, check or process rule changed | None. Record `review: skipped — <why>`. |
| Any other change | One reviewer, medium reasoning. |
| High risk under [AGENTS.md](../../../AGENTS.md#plans-skills-and-delivery), or the user or the plan asks for a council | The panel: both reviewers in parallel, high reasoning. |

The panel's second reviewer shares the implementer's provider, so it is an independent read, not a cross-model one; say so in the report.

## Workflow

1. Read the requirements, the repository instructions and the starting `git status`; preserve unrelated changes.
2. Send the briefing below before the first edit.
3. Implement without expanding scope. Commit, push or open a pull request only as the request or the plan step allows.
4. Run the checks the [testing policy](../../../docs/testing.md) selects.
5. Start the review (see Review) and wait for it without editing.
6. Show every returned finding before any review-driven change, marked as not yet validated.
7. Validate each finding against the code. Accept only a concrete correctness, regression, security, requirement or meaningful test-coverage problem; reject style, speculation and false positives, each with its reason.
8. Show the decisions, fix the accepted findings and rerun the checks they affect.
9. If the fixes are material, run one more pass with the same reviewers. Two passes at most; fixes made after the last pass are checked by the implementer, and the report says so.
10. Send the final report.

Keep the change at the size its goal needs. Review tends to grow a change one cheap-looking fix at a time: fix real problems in the intended case, decline the rest with a reason, and list them as follow-ups.

## Language

Reply in the language of the request that started the work, and keep it for the whole workflow: the briefing, updates, finding disclosures, decisions, questions and the final report. Only a new message from the user in another language changes it; tool output, notifications, reviewer output, repository documents and a context summary do not. After a compaction or a resume, re-read that request's language first. Commands, identifiers, paths and model names stay as they are. The templates below are in Traditional Chinese; write their headings in the user's language, keeping the structure. Prompts to reviewers may stay in English.

## Briefing

Before the first edit, send a briefing detailed enough that the user could stop or redirect the work. Build it from the requirements and the code they touch, not from a plan's title. It is not an approval request: continue at once, and ask first only for a decision that is the user's to make.

Use the heading `執行前說明：<plan 或變更名稱>` and these parts:

- **要解決的問題**：現在的行為或缺口、發生條件、影響誰、使用者看到的後果，以及問題來源（plan、audit、bug 回報或維護者要求）。
- **這次要做什麼**：逐項列出要交付的行為，以及完成後使用者或系統有什麼不同。
- **不做什麼**：排除的範圍、刻意保留的限制、留給後續的部分。
- **預計做法與修改位置**：預計修改的模組或檔案及各自的責任；留給實作者的設計選擇與打算採用的選項。
- **驗證計畫**：依測試政策需要的檢查與原生驗收、依範圍省略的昂貴檢查及理由、預期無法驗證的項目。
- **需要留意的風險或疑點**：不確定性、可能回歸的區域、之後需要使用者決定的事。

Scale it to the work: a one-line fix compresses the parts into a few sentences but still states the problem and the intended change. When the implementation later departs from the briefing, say so when it happens and again in the final report.

### Shape before code

When the change touches data shapes, protocol or IPC messages, stored settings or module boundaries, settle the shape before writing code, and put it under 預計做法: trace every system the change touches, sketch two different shapes (types, signatures, module boundaries), and pick the one where each piece of state has one owner, each task has one way to be done and callers need to know least. Redesign instead of patching when workarounds repeat. For a flow with racing events, use the [`statechart`](../statechart/SKILL.md) skill as well.

## Review

Start the review only after the checks pass and every known problem is fixed; do not send work whose defects are already known.

1. Call `orchestrator_capabilities` once per thread and confirm the reviewer's provider and model can run. Options go in `target.options`: `reasoningEffort` for Codex, `effort` for Claude.
2. Take a snapshot of the checkout (see Snapshot) and keep its commit id, with the output of `git rev-parse HEAD` and `git status --porcelain`.
3. Start each reviewer with `delegate_task`: `role: "review"`, `isolation: "shared"` (a worktree would leave uncommitted edits out), and the prompt below as `task`. Start the panel's two in one message.
4. Follow each task's `next`. Do not poll, sleep or write a watcher; the result arrives on its own. Do not edit files in the checkout while a reviewer runs.
5. When a result arrives, compare the checkout with the snapshot, and `HEAD` and `git status --porcelain` with what step 2 recorded (a reviewer that staged or committed leaves the files alike). `delegate_task` cannot enforce read-only, so a difference in any of the three means a reviewer wrote: cancel any reviewer still running with `task_cancel`, restore the files from the snapshot, discard that pass and report it. A moved `HEAD` or a changed index is reported to the user as it is, not repaired by guesswork.
6. If a reviewer reports nothing usable (access, quota, a tool error, malformed output), start it once more only when the cause is clearly correctable; otherwise use the fallback. Cancel a reviewer no longer needed with `task_cancel`.
7. Nothing wakes the thread for a reviewer that hangs, and a running delegate is not polled. At any wake (the panel's other result, a message from the user), a reviewer that started more than 30 minutes ago and has sent no result is cancelled with `task_cancel` and replaced by the fallback. A lone reviewer that hangs is therefore noticed only at the user's next message; say so when it happens.

The reviewer has none of this conversation, so the prompt carries everything:

- the scope in its first line, with the checkout's absolute path, since a delegate does not start in a task worktree (for example "Review the uncommitted changes in /abs/path" or "Review the commits <base>..HEAD in /abs/path"), and the changed files;
- the requirements and what the change is meant to do;
- the checks already run and their results, with the instruction not to run test suites, builds or package-manager commands, since those results are authoritative;
- pre-existing changes to ignore;
- "Read only: do not edit, create or delete any file, and do not commit";
- the output wanted: numbered findings with severity, file and line, failure mode and fix direction, or an explicit statement that there are none; no formatting, naming, subjective style or unrelated improvements.

### Snapshot

A snapshot is a commit object of the whole working tree, untracked files included, made without touching the branch, the index or any file:

```sh
idx=$(mktemp -u); cp "$(git rev-parse --git-path index)" "$idx"
snap=$(GIT_INDEX_FILE="$idx" sh -c 'git add -A && git commit-tree "$(git write-tree)" -p HEAD -m "review snapshot"'); rm -f "$idx"
```

To compare later, take a second snapshot `now` and run `git diff --name-status "$snap" "$now"`: no output means nothing changed. To undo a reviewer's writes, run `git restore --source="$snap" --worktree -- <changed or deleted paths>` and delete the files it added, then compare again.

### Fallback

When the other provider cannot run, use one fresh-context reviewer from the implementer's own provider (the table's second reviewer) with the same prompt, and label it at once and in the report, in the user's language:

```text
Review provider: <fallback model> (fallback — <unavailable reviewer> unavailable: <specific reason>)
```

Say that the review was independent, not cross-model, and never imply the unavailable reviewer approved anything. Without `delegate_task` at all, use the harness's own subagent the same way. If the fallback also fails, report both failures and stop the review.

### Showing findings

After each pass returns, and before editing anything in response, show the user every usable finding. A turn that goes on to tool calls may show earlier text only as a summary, so use `send_to_user` when the harness has it. Use the heading `<reviewer> Review Pass N — 初始 findings（尚未經驗證）`, with each finding's ID, severity, file and line, failure mode, impact and proposed fix direction. With a panel, give each reviewer its own list. When a reviewer finds nothing, say `本 pass 無 findings`.

After validation, show the acceptance or rejection of each finding with its reason, before or while fixing.

### In the pull request

When the work ends in a pull request, its Skills section carries one line for the review: the reviewers, the number of passes, and what was found and fixed (or `no findings`).

## Final Report

Lead with outcomes, not chronology. Use exactly these sections:

```markdown
## 白話總結

**要解決什麼問題**：用一般人看得懂的話說明原本的狀況、為什麼需要處理，以及這次要回答的問題或補上的能力。

**做了什麼**：2–4 點，每點一句，不列檔名或函式名。

**得到什麼結果**：用數字或可觀察的現象說明結果，並和目標或預算對照。說明哪些是實測、哪些是估算或尚未驗證。

**取捨（tradeoff）**：這次的做法換到了什麼、付出了什麼代價或放棄了什麼，以及考慮過但沒採用的做法和原因。

**需要你決定的事**：逐項列出，每項說明不同選擇的後果；沒有就寫「目前不需要你決定任何事」。

## 實作結果

- 第一點說明本次要解決的使用者／系統問題，以及完成後具備的能力。
- 其餘 1–3 點列出使用者可見行為與重要架構結果。
- 若範圍、做法或驗證與執行前說明不同，列出差異與原因；沒有差異時省略。

## 檔案摘要

### `path/to/file.ts` — 新增／修改／刪除／重新命名

- **開發目的**：這個檔案承接哪一項需求、原本的缺口或風險，以及它負責完成什麼能力。
- **具體變更**：變更的元件、函式、型別、設定鍵或測試案例，以及各自改了什麼。
- **設計理由**：為什麼選這個 boundary、資料結構或流程；沒有非顯而易見的判斷時省略。
- **行為與資料流**：重要條件、狀態轉換、錯誤處理或呼叫鏈的前後差異；不適用時省略。
- **驗證重點**：涵蓋的成功、失敗與邊界案例；只由整體檢查涵蓋時指出對應命令。

## Review 結果

- 先說明每個 reviewer 是否完成 review；使用 fallback 時列出完整 provider label。
- 依 pass 逐項呈現每個可用 finding，不論接受、拒絕或已在後續 pass 解決：
  - `[finding ID] severity — path:line`（reviewer 未提供位置時註明）。
  - **Reviewer finding**：failure mode、觸發條件、影響與建議的修正方向。
  - **判定**：接受／拒絕，以及驗證後的具體理由。
  - **處理與驗證**：接受時列出修正與檢查；拒絕時寫「未修改」及證據。
- reviewer 回傳沒有 findings 時，寫「本 pass 無 findings」，不可省略該 pass。

## 驗證

- `command`：結果與重要計數。

## 剩餘風險

### 1. 風險名稱

- **風險內容**：什麼可能出錯、觸發條件、影響範圍與使用者可見後果、可能性；標明是本次引入、既有未變，或刻意排除。
- **目前證據**：哪些已驗證、哪些未驗證，以及為何未驗證。
- **是否需要你現在處理**：`需要`／`不需要`／`需要你決定`，並說明理由。需要時列出具體 action、由誰執行、時機與不處理的後果；不需要時指出由什麼承接。

**現在需要你處理的 action**：逐項列出；沒有則寫「目前不需要你採取任何 action」。
```

- **白話總結** is for a reader who has not followed the work and does not read code: no file paths, function names, plan or decision codes, or unexplained jargon. Keep it to about 15–30 lines, consistent with the sections after it, and always state at least one real tradeoff.
- **檔案摘要** comes from the starting status and the final diff: one subsection per task-owned path, each path once, pre-existing user changes left out. Derive 開發目的 from the requirement, not from symbol names; name the symbols, fields, keys or test scenarios changed; say which changes came from accepted review findings. For a deletion, say where the responsibility went; for a rename, show `old → new`. Avoid summaries such as 「更新邏輯」 or 「補上測試」, and do not paste the diff.
- **Review 結果** keeps every usable finding from every pass. Do not replace them with a count, 「已修正」 or the final approval. Merge exact duplicates only when every original ID is listed.
- **剩餘風險** has one numbered subsection per concrete risk or unfinished step: required checks that did not run, review fixes that had no later pass, defects found but left out of scope, design limits the change relies on, unpublished work, and test artifacts left behind. No generic risks, and no repeat of passing checks. Give every risk an explicit verdict. When there are none, write `沒有剩餘風險` with a one-sentence reason, and still end with the action line.
