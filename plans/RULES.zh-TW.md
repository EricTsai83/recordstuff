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

2026-11-29 依維護者要求新增；2026-12-02 同樣依維護者要求精簡，只留 plan 103 實際用到的 skill。何時需要寫計畫，依 [AGENTS.md](../AGENTS.md#plans-skills-and-delivery) 的規定。下表的 skill 只是工具：AGENTS.md、[測試政策](../docs/zh-TW/testing.md)與本規則都優先於它們。

| 階段 | 做法 | 時機 |
| --- | --- | --- |
| 理解需求 | 用自己的話重述維護者的目標與要解決的問題。 | 每個計畫都**必做**；維護者確認後才開始設計。 |
| 設計有爭議時 | [prototype 流程](../.agents/pstack/playbooks/prototype.md)：在儲存庫外做 2–3 個用完即丟的原型，讓維護者比較。 | 有兩個以上合理的選項會改變使用者看到的東西，而 App 沒有先例，或維護者與代理意見不同。範圍取捨時，選使用者體驗而不是實作方便：功能少一點，每個都做完整。 |
| 寫程式前定形 | `implement-with-review` 執行前說明中的 [Shape before code](../.agents/skills/implement-with-review/SKILL.md#shape-before-code)。 | 步驟會改變資料結構、協定或 IPC 訊息、儲存的設定或模組邊界時，實作前**必做**。 |
|  | [`statechart`](../.agents/skills/statechart/SKILL.md) | 流程約有四個以上狀態或會互相搶先的事件（錄影生命週期、倒數、視窗被關）。找到的每條錯誤路徑都寫成測試。 |
| 撰寫計畫 | 本資料夾的格式。 | 寫明維護者的決定與日期；代理的提案標明是提案。 |
| 實作與審查 | [`implement-with-review`](../.agents/skills/implement-with-review/SKILL.md) | 每個實作步驟：一個其他供應商的 reviewer；步驟屬高風險，或維護者或計畫要求 council 時，用它的兩人 panel。 |
|  | [`interrogate`](../.agents/skills/interrogate/SKILL.md) | 碰到高風險的部分（擷取、協定、檔案生命週期）時由代理判斷執行。 |
| 交付 | [`file-pr`](../.agents/skills/file-pr/SKILL.md)，再 [`babysit-pr`](../.agents/skills/babysit-pr/SKILL.md) | 每個可驗證的步驟一個 pull request，盯到 CI 通過。由誰合併、何時合併，只寫在 [AGENTS.md 的 Merging 規則](../AGENTS.md#plans-skills-and-delivery)。 |

沒標「必做」的列只在條件成立時適用；計畫可以要求更多。使用方式是讀該 skill 的 `SKILL.md` 並照做：`statechart` 與 `interrogate` 不會自動載入，何時使用由本表決定。儲存庫自己的 skill（例如 [`native-acceptance`](../.agents/skills/native-acceptance/SKILL.md)）維持各自的觸發條件。

### 依桌面回合安排步驟順序

2026-12-02 依維護者要求新增，來自 plan 103 的經驗：它的桌面回合排在最後，所以有五個步驟只因為那個回合還沒跑就算高風險，維護者每次批准時都沒有結果可以判斷，而回合跑完後又多了三個 pull request。

- **入口關著的時候先把東西做好。** 會改變使用者可見的錄影或擷取行為的步驟，在沒有任何選單項目、快捷鍵、設定或頁面能讓使用者碰到它的時候合併。使用者看到的東西還沒變，所以這種步驟不會只因為桌面回合沒跑就算高風險，agent 依 [AGENTS.md 的 Merging 規則](../AGENTS.md#plans-skills-and-delivery)照一般情況合併；其他高風險條件仍然適用。
- **打開入口的步驟帶著回合。** 讓使用者碰得到這個改變的那個步驟，合併前先在自己的分支、最終版本上跑桌面回合。它的 pull request 附上回合紀錄，所以合併的人有結果可以判斷。
- **一次開一個部分。** 計畫有好幾個使用者可見的部分時，一個一個開放，各自跑一個短回合，不要全部留到最後跑一個長回合：問題在只有那個部分變動時就被發現。

每個步驟的 pull request 都附上自己的證據（跑了哪些檢查；有桌面回合就附上該回合的紀錄），寫在 [PR 範本](../.github/pull_request_template.md)的各段中；PR evidence workflow 會在每個 pull request 上檢查（維護者 2026-12-01 的決定）：用了哪些 skill、審查找到什麼，上表條件成立卻沒用的 skill 寫一句理由；最終版本上跑過的檢查，桌面或實機回合要在最後一個審查修正之後跑才算數；決定由誰合併的風險（低、中或高，附理由）；以及哪些沒有驗證。pull request 還沒合併的步驟不算完成；下一步在合併後從 `main` 開分支，只有需要用到上一步尚未合併的內容時，才從上一步的分支開，並在 pull request 中寫明。
