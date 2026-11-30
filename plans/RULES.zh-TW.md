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

| 階段 | Skill | 時機 |
| --- | --- | --- |
| 理解需求 | [`in-your-own-words`](../.agents/skills/in-your-own-words/SKILL.md) | 每個計畫都**必做**；維護者確認後才開始設計。 |
|  | [`sharpen`](../.agents/skills/sharpen/SKILL.md) | 需求太廣或太模糊。 |
|  | [`reframe`](../.agents/skills/reframe/SKILL.md) | 該領域已有現成的術語或解法。 |
| 設計有爭議時 | [`principle-exhaust-the-design-space`](../.agents/skills/principle-exhaust-the-design-space/SKILL.md)、[prototype 流程](../.agents/pstack/playbooks/prototype.md) | 有兩個以上合理選項會改變使用者看到的東西而 App 沒有前例，或維護者與代理意見不同：在儲存庫外做 2–3 個用完即丟的原型給維護者比較。 |
|  | [`principle-experience-first`](../.agents/skills/principle-experience-first/SKILL.md) | 任何範圍取捨。 |
| 寫程式前定形 | [`architect`](../.agents/skills/architect/SKILL.md) | 步驟會改變資料結構、協定或 IPC 訊息、儲存的設定或模組邊界時，實作前**必做**。需要時它會自己呼叫 `arena`。 |
|  | [`statechart`](../.agents/skills/statechart/SKILL.md) | 流程約有四個以上狀態或會互相搶先的事件（錄影生命週期、倒數、視窗被關）。找到的每條錯誤路徑都寫成測試。 |
| 撰寫計畫 | 本資料夾的格式 | 寫明維護者的決定與日期；代理的提案標明是提案。 |
| 實作與審查 | 實作加審查 skill，例如 [`claude-implement-with-gpt6-1-sol-review`](../.agents/skills/claude-implement-with-gpt6-1-sol-review/SKILL.md) | 每個實作步驟。 |
|  | [`interrogate`](../.agents/skills/interrogate/SKILL.md) | 碰到高風險的部分（擷取、協定、檔案生命週期）時由代理判斷執行。 |
|  | [`council`](../.agents/skills/council/SKILL.md) | 只在維護者或計畫要求時使用；代理可以提議。 |
| 交付 | [`file-pr`](../.agents/skills/file-pr/SKILL.md)，再 [`babysit-pr`](../.agents/skills/babysit-pr/SKILL.md) | 從 plan 103 起，每個可驗證的步驟一個 pull request，盯到 CI 通過；中低風險的 PR 由 agent 自行合併，高風險的先請維護者同意；一次只合併一個、只合併到 CI 通過的 `main` 上，合併後盯到 `main` 那次 CI 跑完（[AGENTS.md](../AGENTS.md#plans-skills-and-delivery)，2026-12-01）。 |

沒標「必做」的 skill 只在條件成立時使用；計畫可以要求更多。使用方式是讀該 skill 的 `SKILL.md` 並照做：代理不會自動載入這些 skill，何時使用由本表決定。儲存庫自己的 skill（例如 [`native-acceptance`](../.agents/skills/native-acceptance/SKILL.md)）維持各自的觸發條件。

每個步驟的 pull request 都附上自己的證據（跑了哪些檢查；有桌面回合就附上該回合的紀錄），寫在 [PR 範本](../.github/pull_request_template.md)的各段中；PR evidence workflow 會在每個 pull request 上檢查（維護者 2026-12-01 的決定）：上表每個階段寫 `used` 或 `skipped — <理由>`、最終版本上跑過的檢查、決定由誰合併的風險（低、中或高，附理由）、桌面或實機回合是否在最後一個審查修正之後才跑，以及哪些沒有驗證。pull request 還沒合併的步驟不算完成；下一步在合併後從 `main` 開分支，只有需要用到上一步尚未合併的內容時，才從上一步的分支開，並在 pull request 中寫明。
