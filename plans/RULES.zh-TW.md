# 計畫執行規則

[English](RULES.md) | [繁體中文](RULES.zh-TW.md)

本規則適用於所有執行或更新本資料夾計畫的 agent 與人員，與[計畫索引](README.zh-TW.md)並用。2026-10-29 依維護者要求新增。

## 回覆與提問要能單獨閱讀

給維護者的每一則回覆、進度更新、提問與決定請求，都必須不讀計畫也能理解：

- 提供足以據以行動的資訊。用白話說明問題是什麼、為什麼重要、每個選項實際上代表什麼、要付出什麼代價。
- 不依賴計畫內部的代號。門檻、決定點、需求與原則的代號（例如 G1、D1、R2、P5）、步驟編號與停止點名稱，只能和白話說明一起出現，不能取代說明。
- 不要請維護者去讀計畫、先前的訊息或某個檔案才能理解問題。如果先前的內容有關，就簡短重述。
- 每個問題或回覆都會被單獨閱讀：假設維護者只看得到這一則，例如在沒有前後對話的提問視窗中。

## 規劃與交付流程

2026-11-29 依維護者要求新增。何時需要寫計畫，依 [AGENTS.md](../AGENTS.md#plans-skills-and-delivery) 的規定。下表是每個階段可用的 skill；它們只是工具，AGENTS.md、[測試政策](../docs/zh-TW/testing.md)與本規則都優先於它們。

| 階段 | Skill |
| --- | --- |
| 理解需求 | [`in-your-own-words`](../.agents/skills/in-your-own-words/SKILL.md)、[`sharpen`](../.agents/skills/sharpen/SKILL.md)、[`reframe`](../.agents/skills/reframe/SKILL.md) |
| 設計有爭議時 | 在儲存庫外做用完即丟的原型（[pstack 的 prototype 流程](../.agents/pstack/playbooks/prototype.md)）、[`principle-exhaust-the-design-space`](../.agents/skills/principle-exhaust-the-design-space/SKILL.md)、[`principle-experience-first`](../.agents/skills/principle-experience-first/SKILL.md) |
| 寫程式前定形 | [`architect`](../.agents/skills/architect/SKILL.md) 定資料結構與介面，[`statechart`](../.agents/skills/statechart/SKILL.md) 檢查狀態多的流程 |
| 撰寫計畫 | 本資料夾的格式；寫明維護者做的決定與日期，代理的提案要標明是提案 |
| 實作與審查 | 儲存庫自己的實作加審查 skill，例如 [`claude-implement-with-gpt6-1-sol-review`](../.agents/skills/claude-implement-with-gpt6-1-sol-review/SKILL.md)；高風險的部分（擷取、協定、檔案生命週期）或計畫有要求時，用 [`interrogate`](../.agents/skills/interrogate/SKILL.md) 或 [`council`](../.agents/skills/council/SKILL.md) |
| 交付 | 從 plan 103 起，每個可驗證的步驟一個 pull request：用 [`file-pr`](../.agents/skills/file-pr/SKILL.md) 發出，再用 [`babysit-pr`](../.agents/skills/babysit-pr/SKILL.md) 盯到 CI 通過；由維護者合併 |

每個步驟的 pull request 都附上自己的證據（跑了哪些檢查；有桌面回合就附上該回合的紀錄）。pull request 還沒合併的步驟不算完成；下一步在合併後從 `main` 開分支，只有需要用到上一步尚未合併的內容時，才從上一步的分支開，並在 pull request 中寫明。
