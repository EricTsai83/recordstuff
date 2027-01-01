# 驗證索引

[English](../../verification/README.md) | [繁體中文](README.md)

現在該跑什麼，依[測試規則](../testing.md)及[共用驗收案例](../acceptance.md)。本頁說明已記錄的證據在哪裡；每項結果只屬於一個 revision 與一個環境，不代表目前的 checkout 通過。

- **一次修改：** 檢查、桌面回合與未驗證的項目寫在它的 pull request。長期有效的結論寫在[系統設計](../system-design/README.md)。
- **一次發布：** `releases/<version>.md`，由發布流程產生、維護者補齊，最新的是 [3.5.2](releases/3.5.2.md)。實機驗證過哪些平台，見[平台表](../../../README.zh-TW.md#平台)。
- **原始執行結果：** runner 寫入的 `docs/verification/measurements/` 已 gitignore，只在本機。不要當成共享證據連結，新 clone 不會有它。
- **2026-12-02 以前的工作**以編號計畫進行，註解與文件仍會提到編號（例如 `plan 076`）。它們的結案紀錄已於 2027-01-01 移除，保留在 Git 歷史：

  ```bash
  git show 4519f4b4:docs/zh-TW/verification/plan-index-archive.md   # 所有計畫，各一段摘要
  git show 4519f4b4:docs/zh-TW/verification/history-2026-09.md      # 另有 history-2026-10.md 與 history-2026-12.md
  ```
