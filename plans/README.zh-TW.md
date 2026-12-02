# 剩餘工作

[English](README.md) | [繁體中文](README.zh-TW.md)

更新：2026-12-02。本索引只列未完成的計畫、順序與硬性相依。執行計畫時如何撰寫給維護者的回覆與提問，以及計畫如何撰寫與交付（每個階段用的 skill、每個步驟一個 pull request），見[計畫執行規則](RULES.zh-TW.md)；pull request 由誰合併，見 [AGENTS.md 的 Merging 規則](../AGENTS.md#plans-skills-and-delivery)。計畫完成即移除；結案紀錄保留在[驗證紀錄](../docs/zh-TW/verification/README.md)，耐久結論寫入[系統設計](../docs/zh-TW/system-design/README.md)。限制佇列範圍的既定決策，例如不做更新器、macOS 不做解除安裝器、不為體積而原生重寫，以及實機只驗證 macOS、Windows x64 安裝檔只經 CI 檢查即發布，記錄於[設計決策](../docs/zh-TW/system-design/decisions.md)，此處不重複。已結案的 034 移交給 035 N17 的 Windows 系統匣驗收仍未結案：沒有 Windows 機器，已結案的 064 保留它未結案，每份發布紀錄都將它列為未測試。發布依[發布自動化](../docs/zh-TW/system-design/releases.md)：tag 就是版本，CI 會把每次發布回寫到 main。

## 順序與狀態

目前沒有未完成的計畫。

排序規則：一次只做一個計畫。每個計畫都完整做完、寫好結案紀錄後，才開始下一個；不會兩個計畫同時進行，也不會做到一半就換。計畫內的決定點會讓該計畫暫停，等維護者回答後，同一個計畫繼續或結案。局部修改依[測試政策](../docs/zh-TW/testing.md)選最小相關檢查；`pnpm check` 保留作廣泛 App 驗證及 CI／發布基準。

## 已結案計畫

結案紀錄在[驗證紀錄](../docs/zh-TW/verification/README.md)，依月份：[2026-12](../docs/zh-TW/verification/history-2026-12.md)、[2026-10](../docs/zh-TW/verification/history-2026-10.md)、[2026-09](../docs/zh-TW/verification/history-2026-09.md)，以及 [051 的 audit](../docs/zh-TW/verification/audit-051.md)。每份紀錄保留其未測試案例與已接受的限制；本索引不重啟已結案計畫。索引在 2026-12-02 當時的內容（到 103 為止每個已結案計畫的摘要與紀錄連結、083–087 系列的共通要求、學習文章與來源）保存在[計畫索引封存](../docs/zh-TW/verification/plan-index-archive.md)。

所有計畫的語言版本都放在本資料夾：英文 `<name>.md`，繁中 `<name>.zh-TW.md`。

## 完成計畫

本索引只保留未完成工作。永久結論寫入[系統設計](../docs/zh-TW/system-design/README.md)，結案紀錄寫入[驗證紀錄](../docs/zh-TW/verification/README.md)，更新兩種語言的上方狀態，再移除已完成的計畫及其翻譯。已結案的計畫不在這裡寫摘要：它的紀錄就是摘要。保留失敗與歷史證據，執行歷史由 Git 保存。
