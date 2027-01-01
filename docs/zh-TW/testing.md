# 測試指南

[English](../testing.md) | [繁體中文](testing.md)

本頁是人工協作者與 AI 共用的測試選擇規則。[工具指南](system-design/tooling.md)說明指令與門檻；[驗收案例](acceptance.md)定義可觀察結果及回報格式；[驗證紀錄](verification/README.md)保存證據，不作為現行操作指示。

## 依行為選擇測試

先讀 diff 與受影響的呼叫端，再選測試。依行為及依賴分類，不只看檔名、修改行數或作者描述。重構仍可能影響執行；字串可能是 IPC key，不一定是顯示文案。符合多列時取聯集。使用者明確要求的驗收加入基本範圍；使用者豁免的項目保留為未測限制。issue 的驗證清單寫的是需要哪些證據：符合[沿用規則](#縮短錄影回合)的既有證據即可滿足該項，除非 issue 明確要求重新執行。

先選能確認預期結果的最小範圍。符合下列條件時，低風險流程優先於下表的一般 App、顯示文案及設定列；它不豁免受影響的錄影、OS、安全、生命週期、效能或建置邊界檢查。

- **僅顯示文案或翻譯：**檢視 diff 的語意、雙語對應及 placeholder。只有訊息 key、placeholder 或具型別的呼叫端改變時，才跑 `pnpm typecheck`。文字長度或換行可能改變時，檢視受影響介面；不自動跑單元測試、建置、UI 套件或所有語言／主題／尺寸組合。需要新的渲染畫面時，建置一次，檢視該介面或跑其聚焦 UI 案例。
- **僅局部外觀：**只影響單一介面的間距、顏色、字型或裝飾時，在相關尺寸／主題檢視該介面。自動視覺證據有幫助時，只跑相關 UI 案例：`pnpm test:scope -- <scope>`（單一設定分頁就用該分頁的 scope：`recording-settings`、`general`、`library` 或 `failures`）會在 `out/` 過期時建置一次，並以每種語言、外觀與尺寸跑該分頁的案例；`--dry-run` 可先列出它們。不預設跑 `pnpm check` 或完整設定回歸。共用 token／元件、互動、焦點、點擊範圍、原生拖曳區及視窗控制不適用此例外。
- **獨立邏輯或局部重構：**呼叫端與依賴能確認影響只限單一模組，且未改動上述高風險邊界時，跑相關既有測試（例如 `pnpm test src/path/example.test.ts`，或模組資料夾如 `pnpm test src/main/recording`；不要加 `--`，否則 Vitest 會忽略過濾而跑全部檔案），或用 `pnpm test:changed` 選出 import 到未 commit 變更的檔案，只 spawn 或讀取該檔的測試另外指名；TypeScript 修改加 `pnpm typecheck`。`pnpm test:scope -- <測試檔>` 一個指令就做完這兩件事，只有單元測試檔時不啟動 Electron。能捕捉可重現失敗時才補回歸測試，不新增只照抄實作的測試。建置或完整套件須有具體整合／建置風險。沒有有用的既有測試時，採用聚焦行為檢查並回報限制，不以無關測試代替。
- **依 bug 種類證明修正**（2026-12-01，參考 T3 Code 的測試指南）：邏輯、資料、狀態或協定的 bug，在最低一層能顯示它的地方加一個最小的測試，修正前失敗、修正後通過；純視覺的 bug 附修改前後的畫面，不新增 UI 測試；能擴充既有測試就不新增。只照抄實作、或涵蓋這次沒有修正之處的測試不加。

共用執行期改動、跨模組行為、依賴／設定，或聚焦檢查無法解決的具體疑慮，才使用下表較廣的範圍。每項追加檢查都要說明可抓出哪種失敗；不因檔案位於 App 原始碼、組合指令方便，或工作樹有其他無關修改就擴大範圍。完整 CI 與發布閘門維持不變。使用者要求略過測試時，優先於本預設規則，記為未測，不反覆要求批准。

執行前簡述受影響行為、選用檢查與略過高成本檢查的理由。這是範圍說明，不是要求批准。最後修改後，對該版本執行必要檢查；組合指令已包含的檢查不重跑。任何修改都執行 `git diff --check`。

| 修改／影響 | 必要檢查 | 沒有符合其他列時，通常不需要 |
| --- | --- | --- |
| 僅文件、指示或 skill | 檢查受影響的相對連結／錨點、指令名稱與 package scripts、英繁中一致性；skill metadata 改動時驗證格式 | App 建置、單元測試、啟動 App、錄影。不因文件提到指令就執行它 |
| 低風險流程以外的 App 原始碼、執行期資源或重構 | `pnpm check`；有意義時補行為測試，尤其可重現 bug 的回歸測試；更具體分類未涵蓋時，仍須檢視受影響的可見行為 | 未影響 OS 或需觀察的介面行為時，不需封裝／原生驗收 |
| 僅顯示文案或翻譯 | 依上述低風險流程；只檢視受影響文字／介面，具型別的訊息改動時跑型別檢查 | 預設完整 check／build／UI 套件；錄影、原生快捷鍵送達、音訊／矩陣測試 |
| 局部外觀例外以外的設定排版／外觀、控制項、持久化、視窗生命週期或設定 IPC／preload | 以 `pnpm test:scope` 跑受影響的 scope（[聚焦 scope](#聚焦-scope)）：行為可由一個或多個 scope 描述的改動（單一分頁的控制項、播放器、快捷鍵編輯器，持久化與 IPC 則是 `settings-bridge`），跑它們的聯集。改動涉及共用元件或 token、多個分頁、整體視窗生命週期或沒有 scope 描述的內容時，以及作為發布的最終執行、或一項分成多個 pull request 的工作在最後一個合併後於 `main` 上的最終執行，跑 `pnpm acceptance:regression`（check／build 與完整背景套件：在隱藏的離屏視窗以 Playwright 輸入，不需桌面回合）；視覺修改檢視相關的圖（`test-results/ui/`；`pnpm preview:ui` 另可畫出每個分頁、語言、外觀與尺寸的圖庫）；互動改動在背景套件以 Playwright 滑鼠／鍵盤輸入覆蓋。改動依賴 OS 啟用視窗、原生視窗框、跨視窗焦點或在螢幕上全螢幕時，在同一份建置上另跑對應的原生案例：啟用與視窗框用 `pnpm acceptance:settings-native`，錄影播放器或全螢幕影片的全螢幕與焦點交還用 `pnpm acceptance:player`（桌面回合）；`pnpm acceptance:recipe -- native-ui` 以一次建置跑完這些與 `pnpm acceptance:shortcut-native`。修改視窗選項（`settingsWindowOptions`）、`src/shared/window-controls.ts` 或頁面左上角畫的內容時，另需在新的 `pnpm start:app` 產物上執行 `pnpm acceptance:settings-shortcut -- --observe`，這是唯一檢查 macOS 所畫視窗按鈕的項目，並觀察其 `settings-window.png` | 純排版／外觀不需錄影。其他原生檢查只限受影響的 OS 邊界或 fixture 無法呈現的行為 |
| 全域快捷鍵註冊／送達、Tray 操作、焦點、原生入口、應用程式選單或 OS 無障礙 | 設定／快捷鍵整合跑 `pnpm acceptance:regression`（背景，使用註冊 adapter），其他跑 `pnpm check`。在新建置的 App 操作受影響原生行為：Tray 操作與選單用 `pnpm acceptance:tray`，設定入口與應用程式選單的快捷鍵用 `pnpm acceptance:settings-shortcut -- --observe`，Electron 真正的註冊被拒與真實設定視窗狀態（最小化、還原、焦點、關閉鍵）用 `pnpm acceptance:shortcut-native`，外觀則觀察保存的截圖。註冊方式改動另需 `pnpm acceptance:shortcut-native` 與 `pnpm acceptance:shortcut-layout`；`pnpm acceptance:recipe -- shortcut-registration` 以一次建置跑完回歸與這兩者 | 完整原生狀態矩陣；不會開始／停止或干擾擷取的操作不需錄影 |
| 錄影開始／停止、capture host／協定、編碼、檔案寫入、來源／品質選擇、錄影鎖定、權限或錄影中退出 | `pnpm check`，加新 `pnpm start:app` 產物的一輪錄影 smoke：開始、停止、存檔、媒體驗證與播放。追加改動案例，例如輸出資料夾或螢幕選擇；相機泡泡或輸入音量改動時跑 `pnpm acceptance:capture-settings`；設定路徑也改動時加設定回歸 | 所有解析度／品質、長錄影、權限重設及實體拔插，除非影響該行為或需求指定 |
| 剪輯錄影：剪輯畫面、剪輯紀錄、匯出 worker、remux 或算繪匯出、可剪輯錄影的錄製 | `pnpm test:scope -- editing`；可剪輯錄影的錄製、場景或算繪匯出改動時，在新產物上加跑 `pnpm acceptance:editor` | 錄影本身沒改時，不跑錄影列的案例 |
| 結束、重新啟動或登出／關機時的放行、延後結束的回饋，或結束時的失敗紀錄持久化（`quit-coordinator.ts`、`quit-feedback.ts`、`session-end.ts`、`recording-result*.ts`、`index.ts` 的結束接線） | `pnpm check`，加 `pnpm acceptance:lifecycle`：以正式 Recorder、EngineFileWriter、結束協調器與失敗紀錄結束流程跑隔離 Electron fixture，數秒完成，不需桌面回合（[詳見](system-design/tooling.md#錄影生命週期驗收)）。它不載入 `index.ts`，因此那裡的接線另依協調器的契約檢查。改動延後結束通知的文字或送達時，再跑 `pnpm acceptance:quit-dialog`（桌面回合）；真實錄影中結束依錄影列 | 未改動擷取或寫檔路徑時的錄影 smoke；不送通知之邏輯的 quit-dialog 回合 |
| 幀時序、同步、解析度／fps 或音質 | 錄影列，加相關矩陣子集：`pnpm matrix -- quick`、`levels`、`fps` 或 `long`（依影響選案例）；音質使用工具指南中的相關 `pnpm audio:quality` 診斷 | 預設跑完整矩陣；沒有長錄需求時跑十分鐘錄影 |
| 待機或錄影 CPU：新增或改動計時器、輪詢、監看、會持續存在的視窗或 renderer、Tray 工作，或升級 Electron | `pnpm check`（其中的計時器測試會抓出工作階段遺留的計時器），加新 `pnpm start:app` 產物上的 `pnpm measure:cpu`，依 [CPU 預算](system-design/tooling.md#cpu-預算)判定。升級 Electron 時以 `pnpm measure:cpu -- --fps 60 --repeat 3` 重新取 baseline，並更新記錄的 baseline。本來就需要跑矩陣的改動，也要看矩陣的 CPU 數字 | 未影響錄影 CPU 時不需 `--fps 60` 與重複；除非結果接近門檻，不需超過 5 分鐘的待機量測 |
| 儲存通知送達、時序或 Finder 定位 | `pnpm check`；新簽章產物，再跑 `pnpm acceptance:notification -- --install --clicks 2`。偶發／時序修正依失敗情境選五次或 `--full`，記錄缺少橫幅的案例 | 此輪已提供所需錄影證據時，不另錄相同 smoke；未改文案時不預設雙語原生矩陣 |
| 更新邏輯、feed 篩選或更新生命週期 | `pnpm check` 與 `pnpm acceptance:updates`；feed 篩選／逾時改動加 `--full`。只有 diff 限於邏輯，且不影響擷取、生命週期或 OS 整合時可用 `--logic-only`，並揭露省略錄影範圍 | 未影響正常 bundle 行為時不重複一般錄影驗收；插樁結果不能證明原生 Tray／瀏覽器操作 |
| 僅測試、fixture、分析器或開發腳本 | 相關測試；TypeScript 執行 `pnpm typecheck`。背景套件被改動的 spec 在新的建置上執行（`pnpm test:scope -- tests/ui/<檔案>`，`out/` 過期時會建置）；改動其 host、boundary、fixture 或 teardown 時跑完整套件（`pnpm acceptance:regression`）與 `pnpm test:ui:drills`。runner 編排改動需跑該 runner，包含改動的失敗／清理路徑；純分析器使用受控媒體及既有樣本 | 純斷言／解析／報表格式不需 App 錄影。改動送鍵或真實錄影編排時須執行該真實路徑；fixture 讀取 `out/` 時先建置 |
| 建置設定、Electron／執行期依賴、preload 安全、簽章或封裝 | `pnpm check` 與受影響的建置／封裝驗證（`pnpm start:app` 或 `pnpm dist:mac`；Windows 封裝沒有維護者機器能建置或執行，改為 dispatch 一次 [check.yml](../../.github/workflows/check.yml)，其 `windows-installer` job 會在 GitHub Actions runner 上建置安裝檔並執行安裝／解除安裝閘門）；檢視受影響產物／安裝介面。Electron／媒體／執行期／entitlement 改動加錄影 smoke，Electron 改動另需 `pnpm acceptance:shortcut-layout`（`shortcut-registration` 配方把它接在回歸之後，不再建置第二次），並在其 `pnpm start:app` 產物上跑 `pnpm acceptance:settings-shortcut -- --observe`，因為預設選單與其快捷鍵的分派由 Electron 決定；設定 preload／CSP 改動加設定回歸 | 發布、覆蓋使用者安裝、重設權限；純封裝修改不需完整錄影矩陣 |
| 網站原始碼／資源／設定 | `pnpm site:check`（網站測試、診斷、線上 manifest 驗證、建置與產生頁面連結檢查）；視覺修改檢視受影響頁面 | 未改共用 App／發布輸入時，不需 App 測試與原生錄影 |
| 發布工作流程或發布作業 | 相關發布工具測試及[發布指南](system-design/releases.md)要求；實際發布驗收綁定候選 SHA | 用發布來測試；程式／文件任務不代表允許推送 tag |

例如局部設定 CSS 間距修改需檢視該介面（或聚焦 UI 案例），但不需完整回歸或錄影；錄影快捷鍵修改需整合、真正 OS 送鍵及錄影 smoke；輸出資料夾標籤修改只需文案檢查，資料夾持久化修改則需設定回歸及存檔落點檢查。權限說明文字不需重設權限，權限恢復邏輯則需對應原生案例。

原生視窗拖移區改動另需 `pnpm acceptance:window-drag`（[範圍](system-design/tooling.md#視窗拖移驗收)）：在顯示中的正式頁面／視窗 fixture，以 CoreGraphics 真正拖曳並讀取 AX 座標。CSS 宣告與背景 renderer input 不能證明 OS 視窗移動。若其他必要檢查已建置同一份最終 `out/`，對該產物執行 `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/acceptance-window-drag.mts`，避免重複建置。僅 runner 改動時跑正常與取消／清理路徑，不增加無關的錄影或簽章 bundle 檢查。

## 測試 UI 與 App 保持一致

UI 測試不保護設計：排版、間距、尺寸、位置、顏色、陰影、圓角、字體、裝飾、class 名稱、元件 variant 與視覺用的 DOM 結構都可以隨時更改，不需要跟著改測試。Playwright 案例只斷言行為（輸入、狀態、持久化、IPC）、無障礙語意（role、名稱、狀態、焦點與鍵盤操作），以及與設計無關的底線（沒有外層或水平溢出、文字不被截斷、控制項看得到、點得到且沒有被遮住，包括被視窗按鈕遮住，以及 plan 067 的可讀性下限：文字至少 12 px、控制項點擊範圍至少 24 px）。不要加入像素基準或針對設計數值的斷言；視覺修改靠看圖判斷。

UI 測試與預覽畫廊必須載入正式頁面，並共用 App 的元件、CSS、字型與設計 token。在相同語言、主題、視窗尺寸及縮放下，排版、字體、顏色、間距與控制項外觀必須和 App 一致。不要另外設計測試介面、把正式樣式複製到 fixture，或注入覆寫樣式讓視覺斷言通過；設計變更應修改共用的正式實作。

Fixture 可以使用示範錄影、受控狀態與不同的版本文字，這些資料不必與使用者 App 完全相同。離屏繪製與 OS adapter 可以隔離桌面操作，但必須保留頁面設計。畫廊外圍的報告介面與其中呈現的 App 圖片分開處理。樣式變更後，先更新受影響圖片，再將它們作為目前 App 設計展示；OS 繪製的外觀則使用原生證據。

## 選定一次並對每個版本驗證一次

執行任何檢查前，先把選出的列整理成這次任務的驗證配方：必要檢查、涵蓋各項的組合指令、各自需要的產物（`out/`、簽章 bundle、已存的錄影）以及有理由的省略項目。配方寫在任務筆記或報告中，不另建永久檔案，人工與 agent 使用同一套。任何指令都不能降低上表的要求。

| 情境 | 執行規則 |
| --- | --- |
| 編輯或除錯中 | 只以聚焦檢查回答具體問題。檢查通過且最終相關輸入未變時，也滿足選定的最終範圍；不只為標成最終檢查而重跑 |
| 最終版本 | 只跑選定的檢查。整個範圍都必要時，才用 `pnpm acceptance:regression` 等組合指令，不先單獨跑其中的 `check` 或建置；否則用聚焦指令 |
| 多個 runner 需要 `out/` | 最終輸入只建置一次，再依序讓各 runner 使用同一份 `out/`。`pnpm acceptance:regression && pnpm acceptance:shortcut-layout` 會建置兩次；`pnpm acceptance:recipe -- shortcut-registration` 以一次建置跑相同檢查 |
| 原生驗收需要簽章 bundle | 以 `pnpm start:app` 為最終 runtime 輸入建置並簽章一次；`out/` 的證據不能取代簽章 bundle 的證據。之後的回合用 `pnpm open:app` 重開同一個 bundle；建置後 runtime 輸入有變時，它會拒絕開啟 |
| 之後又修改或修正 review | 重新判斷影響範圍；作廢受影響的證據與產物，只重跑適用的檢查，不自動重跑整個桌面矩陣 |
| 檢查失敗或環境改變 | 先解決失敗或不確定因素，再重跑受影響範圍；失敗或 blocked 的結果永遠不能當作通過沿用 |

`pnpm acceptance:recipe -- --list` 列出常見組合的配方：`check`、`settings`（即設定回歸，沒有桌面階段）、`shortcut-registration`、`native-ui`（設定、快捷鍵與播放器的原生案例，屬桌面回合）與 `recording`（check、`pnpm start:app` 與 `pnpm acceptance`，只在 `start:app` 內建置一次）。每個配方跑的 leaf 檢查都與它取代的指令相同，並寫出分段計時報告（[工具指南](system-design/tooling.md#驗證配方與計時)）。自己執行組合指令同樣有效，只要沒有對相同輸入建置兩次。這些是供最終版本或跨範圍改動使用的大範圍組合，不是每次局部修改的預設。

### 聚焦 scope

`pnpm test:scope -- <scope 或測試檔>…` 執行單一工作的選取範圍：`pnpm typecheck`、選到的 Vitest 檔案、只有選到 UI 案例且 `out/` 不是目前原始碼的建置時才建置，接著跑選到的背景案例（[工具指南](system-design/tooling.md#聚焦測試-scope)）。`--list` 列出各 scope 與它負責的行為；`--dry-run` 印出確切的檔案、案例、建置判斷與指令，但不執行任何東西。列出 diff 影響到的每個 scope：共用改動取其使用者的聯集，沒有 scope 描述的改動依上表各列。未知的 scope、不存在的檔案或什麼都沒選到時一律報錯，絕不默默改跑全部。聚焦執行通過時，回報為該 scope 的證據，不當作完整回歸；CI 與發布關卡不變。

沿用證據只限同一個任務內，並受原始碼、依賴與設定的 identity、證據範圍、產物與環境限制。之後又修改時，只有受影響的呼叫端與依賴能證明先前證據不受影響，才可依[證據規則](#證據界線與停止條件)沿用。HEAD 或檔案時間戳無法證明產物對應未提交的工作樹；無法確認新鮮度時就重新建置。`pnpm open:app` 會以建置時記錄的 runtime 輸入摘要比對目前的輸入，替簽章 bundle 確認這一點。不同任務之間沒有可跳過檢查的快取。

一次錄影符合所有必要案例時，可同時提供開始／停止／存檔、媒體驗證與播放證據；媒體分析只在檔案、分析器與選項都相同時沿用。必要檢查通過後就停止：再跑一次需要有新的修改、失敗、未解決的不確定因素或明確的額外要求。還原設定以及各 runner 的清理與結果契約維持不變，速度不能當作省略它們的理由。

## 證據界線與停止條件

- `pnpm check` 涵蓋根目錄 TypeScript／Vitest／build，不含網站、Electron fixture 或真實擷取。設定回歸在隱藏的離屏視窗測正式元件，Tray、註冊、視窗啟用與通知邊界受控：adapter 呼叫只代表正式程式提出的要求，不是 OS 效果。它不涵蓋 OS 快捷鍵送達、視窗啟用、原生視窗框、在螢幕上全螢幕或實體 Tray 點擊。
- 通知有三層證據：前後的生命週期、送達事件（`shown` 或 `failed`）與視覺橫幅。`shown` 事件不是視覺證明，生命週期通過也不代表已送達。macOS 拒絕 `node_modules` 中只有 linker／ad-hoc 簽章的 Electron 通知，因此判讀通知的 runner 都啟動完整簽章產物：`pnpm start:app` 的 bundle，或 `pnpm acceptance:quit-dialog` 每輪簽章的副本（[plan 062](verification/history-2026-10.md#plan-062-結案--2026-10-02)）。
- 短錄影只驗證該設定與環境。媒體驗證不代表主觀聽感、VoiceOver、首次權限、長時間穩定或安裝通過。原生點擊、實體拔插與播放若列為必要，須實際觀察。
- 相同檔案、分析器版本／參數與範圍可復用媒體分析。舊 UI 證據只有在相關實作、產物與環境未變時可復用，須引用來源。程式改動後原生驗收須重建。歷史測試數量不是現行通過門檻。
- 必要檢查通過後停止；只有後續修改、失敗、未解風險、環境改變或明確要求才擴大／重跑。不請使用者反覆重測未受影響且已通過的人工案例。不新增只照抄實作或斷言文件措辭的測試。
- 區分 **not applicable／不適用**（影響範圍外，附理由）、**not run／未執行**（必要但未嘗試）、**blocked／受阻**（必要但缺前置）、**fail／失敗**及 **pass／通過**。缺權限／工具是受阻，不能改稱不必測。豁免保留未執行及使用者理由，不標通過。回報缺口並繼續可獨立完成的檢查。

### 腳本 runner 或 Computer Use

本專案的 **runner** 指 `scripts/` 底下已提交、以 `pnpm` 指令（例如 `pnpm acceptance:player`）啟動、自行完成一輪原生驗收的腳本。它先檢查前置條件（建置是否最新、RecordStuff 是否仍在執行、桌面是否鎖定），缺少時回報受阻；接著啟動 App 或 Electron fixture，以真實輸入操作，逐一判定案例通過或失敗；寫下報告、截圖與 log（通常在 `docs/verification/measurements/`）；確認自己的程序都已結束；最後以 exit 0（通過）、1（失敗或收尾未完成）、2（受阻）或 130／143（中斷）結束。量測與診斷指令（`pnpm matrix`、`measure:*`、`diagnose:*`）也是 runner：它們回報量測結果，遵守相同的啟動環境與收尾規則（[runner 共用程式](system-design/tooling.md#驗收收尾)）。單元測試、背景套件（`pnpm test:ui`）與未提交的一次性腳本都不是 runner。CI runner（GitHub Actions job 執行所在的機器）也不是；本指南指的是它時會明寫。

每個原生案例的操作方式在回合開始前決定。有專案 runner 涵蓋的操作就用 runner；觀察畫面呈現，以及沒有 runner 涵蓋的操作，才用 Computer Use；主觀判斷與需要維護者在場的步驟留給維護者。runner 與觀察回答的是不同問題，彼此不能代替；哪個 runner 涵蓋哪項操作、哪些仍由 Computer Use 或維護者負責，列在[原生案例](acceptance.md#腳本-runner-或-computer-use)。

| 證據 | 意義 | 能證明 | 不能證明 |
| --- | --- | --- | --- |
| 腳本原生輸入 | 已提交的專案 runner 對其目標送出真正的 OS 事件（System Events 按鍵與 press、CGEvent、對它自己開啟的播放器下 AppleScript），並斷言輔助使用狀態、log 與檔案 | OS 已送達輸入；原生選單、視窗、通知橫幅、Finder 或播放器達到預期狀態，App 也有反應 | 像素、可讀性、對齊、外觀、聲音 |
| Computer Use 觀察 | agent 檢視截圖或即時桌面並判讀 | 擷取到的畫面中，一般人會看到什麼 | 畫面沒有呈現的內容；輸入不是它送出時，也不能證明輸入已送達 |
| 人工 | 維護者操作或判斷 | 主觀聽感、可讀性、需要密碼或 Touch ID 的步驟 | 維護者沒有執行的案例 |

每個案例的證據都要標明種類，並在報告中分開呈現；一個案例有多種證據時逐一列出。腳本通過永遠不當作視覺或主觀證據；腳本通過但與畫面所見不符時，是 runner 失敗，不是產品通過。沒有 runner 涵蓋的操作，執行者可以自行透過輔助使用動作或 CoreGraphics 事件操作受測的 RecordStuff bundle，並回應該 bundle 跳出的權限提示（維護者 2026-10-18 決定，[限制](acceptance.md#依影響追加案例)）；報告把它標為執行者輸入，與 runner 的腳本證據分開。IPC 與測試 hook 永遠不得代替操作。agent 如何操作 Computer Use 屬於[驗收 skill](../../.agents/skills/native-acceptance/SKILL.md)。

## 縮短錄影回合

錄影回合是最慢的檢查，而且會佔用整個桌面。開始前先列出每一段錄影要回答的問題；已經由其他項目回答的，就不要錄。

- **沿用基準。**「改動前」的證據可以引用同一個 runner、同一個案例的最近一次執行，條件是從那之後擷取路徑沒有改變（擷取、編碼與品質程式碼、Electron 版本、產物種類），而且機器、螢幕、音訊路徑與測試素材版本都相同。記下那次執行的日期與 commit。只有上述任一項改變，或舊結果缺少比較所需的指標時，才重新錄。這適用於結論不取決於微小差異的情況，例如確認每個指標仍在門檻內。前後比較的結論若取決於比該指標跨回合漂移還小的差異，就不能沿用其他回合的基準：在參考機上，同一份程式碼相隔十分鐘的兩個回合，30 fps 案例相差約 0.25 fps，是同一回合內差異的好幾倍（[plan 042](verification/history-2026-09.md#plan-042-結案--2026-09-26)）。此時改為把基準受影響的案例和改動後的案例接連錄影；若結果仍取決於這個差異，之後再錄一次基準（A、B、A），兩次基準在其差異範圍內一致，比較才成立。
- **只錄在這個環境下有差別的案例。**依改動的維度挑選 matrix 案例，略過在目前環境走同一條路徑的案例：螢幕不大於解析度上限時，上限案例和原尺寸案例錄到的都是同一個未縮放的畫面，只差在畫質等級。只要漂移可能改變，就保留 `long`。
- **先篩選一次，再確認選中的那個。**比較候選方案時，每個設定各跑一次；只有選中的候選，以及和門檻或 go criteria 的差距小於該指標平時跑與跑之間差異的結果，才需要重複。
- **改動後每個量只量一次。**同一個量不要用兩個 runner 確認。`pnpm matrix` 會回報平均幀率與影格間隔 median，所以節奏診斷只用來找出問題所在的層，不用於重跑確認修正。
- **一段錄影服務多個案例。**smoke 錄影同時提供媒體驗證與播放；matrix 的每段錄影提供該案例的所有指標。
- **取決於檔案大小的 I/O 不必錄影量測。**要回答的是某個檔案步驟（發布、複製、sync）如何隨大小變化時，在目標磁碟區用 `pnpm bench:publication` 幾秒內量完，錄影只以一般長度驗證整條流程；不要只為了製造大檔而錄長片。回答時間類問題時，`pnpm measure:finalization` 預設只完整解碼第一段，其餘只解碼最前與最後一秒。Plan 037 的 60 分鐘錄影裡約有 49 分鐘花在 8 段 5 分鐘長片上，這類量測不到一分鐘就能回答（[歷史](verification/history-2026-09.md#更快的收尾量測--2026-09-27)）。
- **有疑慮才重複。**結果接近門檻、失敗可能是環境造成，或可重複性本身就是要回答的問題時，才需要第二次；否則一次就夠。

回報時寫明沿用了哪些證據（runner、案例、日期與 commit），以及略過了哪些原本計畫的錄影、原因為何。

## 環境與共用機器

使用鎖定的 pnpm 版本與 lockfile；TypeScript runner 使用 Node 24。一般單元／型別／建置不需擷取權限、簽章、Chrome 或 FFmpeg。部分音訊整合測試缺 FFmpeg／ffprobe 時會明確略過，應揭露相關 skip。網站驗證需要網路。原生 bundle 見[簽章設定](system-design/signing.md)；不要把建立／匯入憑證當作附帶測試步驟。

真實錄影需要支援的 Mac、螢幕／系統音訊權限、Chrome 與 FFmpeg／ffprobe。System Events runner 另需輔助使用／自動化權限。記錄 OS／架構、來源螢幕、音訊輸出／音量與素材版本。背景套件與原生設定整合需要可執行 Electron 的圖形工作階段（macOS 上為已登入的使用者工作階段；背景套件在螢幕鎖定時也通過，沒有螢幕的機器未測試），都不需要已安裝的簽章 App。背景套件不使用桌面：不需要準備交接，有人在用電腦時也可以執行。缺前置時指出受阻層級。

不同 checkout／worktree 可並行執行獨立純測試。同一 checkout 中，建置與讀取 `out/`、`dist/` 的 runner（包含背景套件）必須依序執行，不在 fixture 執行中重建。即使使用不同 worktree，同一時間也只能有一位執行者使用桌面、系統音訊、全域快捷鍵及替換安裝 App。偏好隔離不等於焦點或擷取裝置隔離。這些是協作規則，不代表每個 runner 都實作跨程序鎖。

桌面驗收前確認執行者、checkout／產物與案例。開發期間已授權按需停止錄影、退出、重啟或重建 RecordStuff，不需另行確認，不因可能有人正在使用而阻擋工作。交接前須保存錄影、還原偏好、關閉本次測試 UI、正常退出受測 App 並確認程序結束。清理失敗會阻擋下一輪／重建，須回報殘留程序或視窗。詳見[驗收案例與格式](acceptance.md)。

每輪只錄案例需要的東西（維護者 2026-10-29 的要求）。開始前，在測試用的設定中關閉案例沒有要測的輸入：相機一律關閉，麥克風除非案例要測聲音也關閉；在 App 結束時寫入 `settings.json`，結束後與其他設定一起還原。被錄的螢幕上不顯示維護者的私人視窗（聊天、郵件、瀏覽器分頁）：錄影時用本回合自己開的視窗，例如另開一個顯示本機頁面的獨立瀏覽器實例，結束時只關閉它。要測相機或麥克風的案例，在交接時說明。

在 macOS 上，每個會錄影畫面，或依賴真實視窗、焦點、通知橫幅、原生對話框的 runner，都會先宣告使用者活動（喚醒因閒置而關閉的螢幕），再於自己的執行期間持有防止螢幕與系統閒置睡眠的 assertion，因為模擬輸入不會重設閒置計時。需要密碼的鎖定畫面永遠不會被繞過：開始時已鎖定或螢幕無法點亮的回合，會在啟動任何東西或送出按鍵前停止；回合中偵測到鎖定或螢幕曾經關閉時，即使案例都通過，結果也記為**受阻**（exit code 2）。請解鎖或開啟螢幕後重跑，不要把這種回合算成通過或失敗。手動鎖定、闔上螢幕、受管理的政策，或其他工作執行的 `pmset displaysleepnow` 仍可能中斷回合：assertion 只能防止閒置睡眠。

### 測試前確認桌面交接

接管共用桌面進行測試前，先告知本輪案例，以及可能移動滑鼠、送出按鍵、切換焦點或錄影畫面／音訊。要求使用者明確回覆已準備好，例如：「請先暫停鍵盤與滑鼠操作，準備好後回覆『好了』，我才會開始。」接著停止輸出並結束本輪回覆，等待使用者回答；收到該回覆前，不啟動桌面測試 runner、不將 App 置前，也不送出輸入。固定等待秒數、沉默、進度通知或一般性的測試授權，都不能代替準備就緒的回覆。這是桌面使用交接，不是重新要求核准已授權的 App 修改。

一次回覆涵蓋已說明且不中斷的驗收回合及其清理。若已將控制權交還使用者，或使用者要求暫停，先停止桌面操作，再次接管前重新取得準備就緒的回覆。清理完成後明確告知可恢復操作，並在驗收證據記錄使用者回覆及測試範圍。不使用桌面的檔案讀取、程式編輯與檢查不需此交接。

## 回報選用範圍

一般修改在最終摘要列出：受影響行為、檢查與結果、省略檢查及範圍理由、必要但未驗項目與阻礙。不為每次文件修改建立永久測試報告。原生／錄影使用[驗收報告範本](acceptance.md#報告範本)，保留 runner 證據。人工與 LLM 使用相同規則，工具專屬操作留在 skill。
