# 函式與方法設計索引

[English](../../system-design/functions.md) | [繁體中文](functions.md)

以下按原始碼檔案說明具名函式及方法的契約。型別、參數的完整 TypeScript 宣告由各檔案連結查閱；這裡記錄輸入如何變成結果、狀態及副作用。constructor、getter 與流程內具名 helper 也列出；匿名 callback 的順序見 [錄影管線](recording.md) 與 [桌面功能](desktop.md)。

## App 組裝 — main/index.ts

[原始碼](../../../src/main/index.ts)。`main()` 裡的閉包建立各協作者並交給 [action handler](#action-handler--mainactionsactionsts)；它們不是可由 renderer 任意呼叫的 API。

| 函式 | 輸入 → 結果與設計 |
| --- | --- |
| `defaultOutputDir()` | Electron videos 路徑 → 加上 RecordStuff；不在此建立資料夾 |
| `osSupported()` | process.platform／Darwin release → boolean；macOS major ≥22，其他平台目前直接 true |
| `isFirstRun(userDataDir)` | 以 wx 建 marker；首次成功為 true，已存在或 I/O 失敗為 false；只用於 Windows 提示 |
| `renderUi(state)` / `refreshUi()` | 狀態改變或 context 改變時，Tray 與設定面板一起更新 |
| `resourcesDir()` | packaged → resourcesPath；開發版 → appPath/resources |
| `displays()` | 將 Electron 已連接螢幕轉成共用模型，不列舉擷取來源 |
| `displayChanged()` | 把目前連線的螢幕 id 交給 DisplayMedia；使用中的螢幕移除時讓錄影失敗，並刷新 UI |
| `main()` | 等 ready、組裝依賴、建立 Tray／watcher、註冊動作與退出；錯誤事件寫 log |
| `handleAction(action)` | 宣告提升（hoisted），讓比 handler 先建立的視窗與 tray 能持有它；每個 action 都轉交 `createActionHandler` 建立的 handler |
| `savePreference(what, save)` | 單一偏好寫入：`locked` 的偏好需要 recorder 已 settle；等待寫入，失敗留 log 並在 tray 有對應通知時通知；之後兩個投影一起 refresh |
| `focusApp()` | 對話框或視窗出現前先讓選單列 App 取得前景（macOS），避免開在最前面的 App 後方 |
| `showSavedRecording(path)` | 存檔通知的點擊：重新列出資料夾並開啟「錄影檔」、帶出那段錄影；若之後被移動或刪除，則顯示資料夾目前的內容 |
| `revealLog()` | 有 log 選檔，沒有則開 logs 目錄；開啟失敗留 log |
| `changeOutputDir()` | `FolderUpkeep.chooseFolder` → 保存使用者選擇，失敗通知；成功清位置錯誤並 refresh |
| `openOutputDir()` | 設定中儲存位置的「在 Finder 中顯示」：以 `shell.openPath`、原生警告、App focus 與經 settled 檢查的 `changeOutputDir` 組成 `createOutputFolderOpener` |

[main/library/output-folder.ts](../../../src/main/library/output-folder.ts)：`createOutputFolderOpener` 回傳同時只進行一次的開啟動作。先 stat 資料夾：是資料夾就開啟；不存在的已知預設資料夾，只在上層資料夾存在時以非遞迴 `mkdir` 建立；不存在的自訂資料夾、檔案、建立被拒、無法讀取的路徑或 Finder 失敗，都變成一則附路徑、詳細資訊與「更改儲存位置／取消」的在地化警告；錄影工作仍在進行時，改為記入 log 並由 `CaptureNotices` 保留成通知告知，因為模態警告會卡住那些工作。存取被拒時仍先請 Finder 開啟。永遠不寫入設定；重複點擊會併入進行中的那次，警告開著時把它帶到前景。`nodeOutputFolderFs` 是真正的 stat／mkdir 邊界。

事件：uncaughtException 留 log，第一次另顯示對話框；unhandledRejection 留 log；`main()` 失敗時留 log、顯示對話框並結束程序。Recorder state／saved／captureStarted／failed／permissionRequested 分別更新 Tray、發通知、處理降級與失效授權。tray 左鍵與全域快捷鍵共用同一個 `toggle` closure。Recorder 取得 `fs.statfs` 可用空間與 `userData/recording-sessions` sentinel；啟動時經由歷史還原回報遺留 sentinel，`powerMonitor` 的 suspend／resume 連同進行中 session 寫入 log。before-quit 以結束協調器執行 `QuitSteps`，忙碌時等待；will-quit 釋放快捷鍵與其他資源。

App 的這些部分擁有自己的狀態，`index.ts` 只負責接線：

| 類別 | 契約與副作用 |
| --- | --- |
| [`QuitSteps`](../../../src/main/app/quit-steps.ts) | 協調器的各步驟：先結束分享、剪輯與錄影工作，再於 5 秒內寫完設定、視窗大小、垃圾桶、剪輯與 log，最後是失敗歷史；延後結束時說明在等什麼。`withoutWaiting`：除了存檔還有其他工作時拒絕；否則從此不再開始任何新工作（`QuitStatus.inProgress`），各項寫入與失敗歷史共用一個 5 秒上限，接著寫 log，不論是否全部完成都會結束 |
| [`HandOver`](../../../src/main/sharing/hand-over.ts) | `drag` 給出影片，按住 ⌥ 則給原始檔；`share` 開啟、拖曳、拷貝或儲存所選版本。拖曳需要每個檔案都已備妥，否則一個也不開始；各自回覆未能進行的原因 |
| [`VersionPacing`](../../../src/main/sharing/version-pacing.ts) | 把 main 得知的事交給 governor：擷取狀態、錄影健康狀況、過熱；準備版本期間立即並每 30 秒讀取低耗電模式，閒置時不讀 |
| [`FolderUpkeep`](../../../src/main/sharing/folder-upkeep.ts) | 追蹤輸出資料夾，在變動或列出之後執行整理檢查；`chooseFolder` 詢問舊資料夾的剪輯如何處理，`folderChanged` 照答案執行 |
| [`NextRecording`](../../../src/main/settings/next-recording.ts) | 下一個 session 使用的內容，在開始時讀取：使用者的設定，或開發用無人值守錄影自己的設定。依設定錄影時，系統拒絕的麥克風或相機會略過，最近一次列出時沒有相機也會略過；無人值守錄影不論權限都會要求麥克風，相機則要已允許才使用 |
| [`StudioPreview`](../../../src/main/settings/studio-preview.ts) | `start` 開始所選來源的即時預覽，視窗要先找到；`follow` 在工作室開著時，若預覽所依據的設定已變更就重新準備；`reported` 記住無法開始的原因；`showPicture` 隱藏某一段錄影的畫面 |
| [`RecordedArea`](../../../src/main/display/recorded-area.ts) | `start`：螢幕上不錄的系統部分與去掉其保留條後的裁切範圍，並保留尺寸供工作室使用；`strips`：哪些變動會改變該裁切；`centre`：Windows 用來找到螢幕的實體座標點 |

[資料重設與清除](../../../src/main/app/data-cleanup.ts)：`SettingsStore.resetOlderFormat()` 在啟動時將舊設定重設為目前預設值並保留原檔；較新版本拒絕覆寫。`DataCleanupRequest.request()` 管理原生確認與前後的 settle 檢查；`prepareDataCleanup()` 在退出已允許時提交一次性清除程序，等父程序退出才刪除 App 資料並保護錄影。`waitForDataCleanup()` 防止重新啟動與清除同時寫入。

## Action handler — main/actions/actions.ts

[原始碼](../../../src/main/actions/actions.ts)。Tray、設定面板、應用程式選單、通知與設定快捷鍵發出的每個 `AppAction` 都在這裡決定。協作者由 `index.ts` 傳入；本模組不建立任何協作者。

| 函式 | 輸入 → 結果與設計 |
| --- | --- |
| `createActionHandler(deps)` | 綁定協作者一次，回傳 handler |
| handler：結束閘門 | 結束進行中時，除了 quit 以外的每個 action 都回 false，且不觸碰任何東西 |
| handler：偏好設定 | 每個 `set…` action 都經 `savePreference` 並帶著自己的鎖：螢幕、隱藏選單列、Dock 或桌面（各一個 action，plan 099；僅 macOS）、更新檢查、通知、檔名、倒數、倒數音效與品質需要 recorder 已 settle；tray 點擊、錄影檔版面、外觀與語言不需要；快捷鍵經 `AppShortcuts.set` |
| handler：指令 | 開啟設定分頁、連結、輸出資料夾、log 或系統設定；開始、停止或取消；結束或重新啟動；清除 App 資料。每個都回傳設定列要讀的結果；錄影中搶先按下的更新連結回 true 且不開啟任何東西 |

## 螢幕選擇

[main/display/display-source.ts](../../../src/main/display/display-source.ts)：`resolveDisplayPreference` 解析保存的主螢幕或指定目標；`selectScreenSource` 要求恰好一個來源的 display id 與解析出的主螢幕或指定螢幕相符，不做回退。`DisplayRequest.run` 在來源列舉前後檢查配置，兩種偏好在來源缺失或配置變更時都最多嘗試三次，callback 只結算一次，途中拋出例外時也一樣（經可選的 `failed` 依賴回報）。`cancel` 結算等待中的 callback 並清除重試延遲。`displayResolution` 讓 tray 與設定共用可用性判定。

[main/display/display-media.ts](../../../src/main/display/display-media.ts)：`DisplayMedia` 保存跨錄影嘗試的 display-media 狀態。`begin(sessionId)` 取消前一個請求並快照保存的螢幕偏好；`answer(owns, callback)` 只替本次嘗試擁有的 frame 執行 `DisplayRequest`，否則不給來源；`explain(code)` 以 main 的拒絕原因取代一個可解釋的 host 錯誤；`settle()` 取消未完成的工作並停止監看使用中的螢幕；`topologyChanged(connectedIds)` 推進配置世代，並回報錄影中的螢幕是否已中斷連線。`failure` 是 tray 與設定顯示的螢幕診斷。

## 狀態機 — main/recording/recorder.ts

[原始碼](../../../src/main/recording/recorder.ts)。所有依賴（host、writer 工廠、資料夾檢查、可用空間、sentinel、時鐘、期限、`RECORDING_HEALTH` 覆寫）都可注入，便於不用 Electron 測 session 競態、I/O 與計時。這些依賴的型別，以及 recorder 發出的事件，都在 [recorder-contract.ts](../../../src/main/recording/recorder-contract.ts)，該檔沒有執行期程式碼；預設檔名與檔名結尾在 [recording-name.ts](../../../src/main/recording/recording-name.ts)。

| 函式／方法 | 契約與副作用 |
| --- | --- |
| `formatTimestamp(date)`（recording-name.ts） | Date → 本地時間安全檔名，不使用 UTC |
| `Recorder.constructor(deps)` | 補 clock、id、期限（start 8 秒、擷取請求 120 秒、stop 10 秒、退出為 stop＋3 秒）、log 預設，並訂閱 host 訊息／故障 |
| `state` getter | 回目前權威狀態；不得由 Tray 另外維護一份業務狀態 |
| `sessionId` getter | 進行中的 session id，供睡眠／喚醒 log 等診斷使用 |
| `mediaPending` / `saving` / `waitingOnlyForSaves` | 仍有 session 或錄影工作（失敗清理、取消、存檔）進行中／擷取已停止、仍在存檔的錄影，舊的在前／退出只在等存檔 |
| `whenMediaSettled()` | `mediaPending` 為 false 時 resolve；所有呼叫者共用同一個 promise |
| `subscribe(listener)` | 加入事件集合 → unsubscribe 函式 |
| `startIfIdle()` | Tray 的「開始錄影」：只在 idle 時呼叫 `toggle`（plan 048） |
| `toggle()` | idle 開始、recording 停止、倒數中取消、needsPermission 發引導事件、已啟動至少 1 秒（`START_CANCEL_GRACE_MS`）的開始會被取消，其餘忽略 |
| `cancelCountdown(reason)` | `record` 前取消這次嘗試；之後改為擷取開始後停止；錄影中才到達的選單「取消錄影」會停止錄影；其餘忽略 |
| `stop()` | 僅 matching recording session → stopping（記下要求停止時間），設停止期限（`stop_timeout`），送 stop，再發布 stopping |
| `systemWillSleep()` | Mac 即將睡眠（plan 050）：錄影中以 `stoppedEarly: "sleep"` 停止，倒數中或準備中的嘗試以 `sleep` 取消，arming 中的嘗試在擷取開始後停止；stopping 或沒有 session 時不動作 |
| `shutdown()` / `resumeAdmission()` | 立即取消開檔、準備中或倒數中的嘗試（plan 065）、`record` 後保留停止意圖、停止 recording，等到沒有待處理的媒體工作，並與退出期限競速／退出被拒後重新接受錄影 |
| `setPermission(status)` | 一律保存最新狀態；idle／needsPermission 時狀態有變才重新落定，不覆蓋忙碌 session 狀態 |
| `outputDirChanged()` | 清掉記住的 outputDirUnavailable（needsPermission 時也清）；只有 idle 才更新狀態 |
| `start()` | preflight（拒絕時送出標記 `preflight`、不指名 session 的 failed 事件）、建立品質與倒數快照與 session、在 start 期限內驗資料夾（超過期限仍未回應的檢查會被記住，之後同資料夾的嘗試等它）、開唯一 writer、準備 overlay，並在擷取請求期限內以暫存路徑呼叫 `host.start`；每階段處理 late 結果 |
| `openUniqueWriter(session, stamp)` | 每個暫存檔名在建立前先記入 session sentinel，再嘗試暫存／最終檔名 pair；暫存 EEXIST 最多 10 次，其他錯誤直接拋出 |
| `handleHostMessage(message)` | 過濾 session；`prepared` → 倒數或 record；`started` → recording、首次媒體期限、磁碟監看；`progress` → mediaArrived；`writeError` → fail；stopping 時的 `stopped` → detach、idle 並在背景存檔，其他情況為 capture_failed；`error` → fail，擷取前的 capture_failed 改為註明階段的 capture_start_failed；過期的 `prepared`／`started`／`progress` → 對該 session 送 stop |
| `record(session)` | 進入 arming、設 `record → started` 期限並送 `record`；被拒即啟動失敗 |
| `detach(session)` / `requestHostStop(id)` | 移除 session、清 timer 與 overlay 並要求 host 停止／所有 stop 請求都經過這裡，拋出時只記 log、不往外傳 |
| `cancel(session, reason)` | detach、把 `RecordingOutcomes.cancelled` 列為進行中的工作並啟動（退出會等它），再回到嘗試前的 idle |
| `mediaArrived(session, bytes, source)` | 引擎回報非空的 `progress`：清首次媒體期限，started 後重設停滯保護 |
| `displayRemoved()` | 以 capture_failed（`record` 前為 capture_start_failed）失敗並發螢幕診斷；stop 已送出後則保存已錄的內容 |
| `handleHostFailure(code, detail)` | 有 session 且不在存檔中才進 fail；`record` 前改為註明階段的 capture_start_failed |
| `cancelMarked(session, cause, detail)` | 已在 `prepared` 前被睡眠或退出標記的嘗試，遇到 host 錯誤或遺失、螢幕移除、請求逾時或被拒時，以該原因取消而非失敗 |
| `fail(id, code, detail, flags)` / `failOwned` | detach、立即 idle，再交給 `RecordingOutcomes.failed`；資料夾在開檔期限後才回應時清除 unavailable 旗標 |
| `clearTimer` | 取消並清除 session deadline |
| `settle(idle)` / `setState(state)` / `emit(event)` | 依最新權限回到 idle 或 needsPermission／替換狀態並發事件／依序呼叫 listeners；某個 listener 拋出時只記 log，其他 listener 與 recorder 自身的清理照常執行 |

[recording-health.ts](../../../src/main/recording/recording-health.ts)：`RECORDING_HEALTH` 是 main 端所有門檻的唯一位置：每 5 秒查詢可用空間，低於 1 GiB 警告、低於 200 MiB 正常停止；媒體開始後 10 秒沒有 `progress` 警告、30 秒失敗；存檔超過 30 秒仍在進行即視為過慢。引擎自己的上限（64 MiB 寫入積壓、完成檔案 120 秒）定義在 crate 中。

Session 有三個部分各自擁有自己的狀態，每個 session 各一個物件，並以 callback 告訴 recorder 發生了什麼；只有 recorder 能改變階段。

| 類別／方法 | 契約與副作用 |
| --- | --- |
| [`RecordingCountdown`](../../../src/main/recording/recording-countdown.ts)`.prepare` / `begin` | 提前建立 overlay／顯示第一個數字，並從同一個單調時間起點排好每個 tick、dismissal 與 N 秒 |
| `RecordingCountdown`：overlay 與 `end` | 在上限內等 overlay 確認離開，記錄結果後關閉 overlay，N 秒已過且 overlay 已消失才呼叫 `onDone`；presenter 拋出的錯誤只記 log；`end` 清除 timer 並只關閉 overlay 一次 |
| [`RecordingWatch`](../../../src/main/recording/recording-watch.ts)`.mediaArrived` | 媒體開始後兩次 progress 之間的 timer：警告門檻記錄一次，第二門檻呼叫 `onStalled`，session 以 capture_failed 失敗 |
| `RecordingWatch.watchDisk` | 錄影中以單一不重疊 timer 查詢可用空間；低於警告門檻記錄一次，低於停止門檻呼叫 `onDiskLow`，只要求一次正常停止（`stoppedEarly: "lowDisk"`）；查詢失敗記錄一次 |
| `RecordingWatch.stopWatchingDisk` / `end` | 取消可用空間查詢／取消查詢與停滯 timer |
| [`RecordedMicrophone`](../../../src/main/recording/recorded-microphone.ts) | session 錄製的麥克風、依序錄過的裝置名稱，以及切換：一次只送一個，之後最新的選擇等它的回覆 |

Session 離開 recorder 之後，由所有 session 共用的一個物件在背景替它收尾。它不碰錄影狀態，因為那時狀態可能已屬於下一段錄影；它讀取的 session 內容定義在 [recording-session.ts](../../../src/main/recording/recording-session.ts)，該檔放 session 的型別。

| [`RecordingOutcomes`](../../../src/main/recording/recording-outcomes.ts) 方法 | 契約與副作用 |
| --- | --- |
| `save(session)` | 把停止的錄影列入 `saving`，超過 `saveSlowMs` 標為過慢（絕不放棄）；`writer.finish` 等引擎結果並發布；之後 checkpoint sentinel、發 `saved`（附提前停止原因與 session trace）並清 sentinel；出錯時經由 `failed` 回報；在第一格之前就結束的已取消開始視為取消 |
| `failed(session, code, detail, occurredAt)` | 把失敗的 id 記到 sentinel、發布 pending 失敗、abandon writer（非空的部分檔案保留；無法確認保留時為 `unknown`）、發布結果、發 failed（帶 session trace 與可選 partialPath）、移除 sentinel；回傳開檔最後是否完成 |
| `cancelled(session, reason)` | 等開檔結束、abandon writer（移除空檔）、發 `cancelled`、移除 sentinel |
| `errorCodeOf(cause, fallback)` | 已知 cause.code → ErrorCode；其他回 fallback |
| `refused(code)` | preflight 拒絕的開始：先發布 pending、再發布結果為 empty 的失敗，並送出標記 `preflight`、不指名 session 的 failed |
| `trace(session)` | saved、failed、cancelled 帶的 session id、暫存路徑與錄影／要求停止時間 |

## Host 監督器 — main/recording/native-capture-host.ts

[原始碼](../../../src/main/recording/native-capture-host.ts)：`NativeCaptureHost` 以每次嘗試一個 `utilityProcess` 實作 recorder 的 `RecorderHost`。

| 方法 | 契約與副作用 |
| --- | --- |
| `constructor(options)` | 入口與 addon 路徑、`resolveDisplay`、`ownPids`、`systemUi`（依顯示器：所選部分與裁切範圍，plan 099）、可選的 `displayPoint` 與 `excludeOwnWindows`（Windows）、log、可注入的 `fork`；預設 ping 5 秒、ready 8 秒 |
| `onMessage(listener)` / `onFailure(listener)` | 登錄有效訊息／host 故障（`capture_host_crashed`、`capture_host_unresponsive`）callback |
| `start(id, quality, recordingPath)` | 先 teardown 既有程序；要求暫存路徑並登記其檔案結果；fork 與選擇螢幕同時進行；ready 後啟動心跳；記錄兩者耗時；螢幕缺少或不是數字時改發 `error`（`capture_start_failed`），否則排除自身視窗（Windows）並送帶 `native` 的 `start`；啟動或 ready 失敗時清掉新程序並 reject |
| `record(id)` | 對被監看的 session 送 record；沒有程序接收時拋錯 |
| `stop(id)` | 有程序才送 stop |
| `fileOutcome(recordingPath)` | 每個暫存路徑取一次：引擎的 `EngineFileReport`，或以 `FileWriteError` 形式的寫入錯誤、或程序未完成檔案就結束的原因 reject |
| `destroy()` | 嘗試結束與 App 退出時 teardown |
| `create()` / `launch()` | fork（`serviceName` 為 "RecordStuff Capture"，stdio 以 pipe 導出、每行記為 `capture host: …`）並讓 `ready` 與期限競速；exit 時 reject ready、結算完成中的檔案，目前程序在 session 期間結束則發 `capture_host_crashed`；message 時把完成中程序的 `finished`／`writeError` 交給其檔案、丟棄並依 type 記錄格式錯誤的訊息、重設未回覆的 pong，收到 `stopped` 時在 recorder 得知前先把程序列為完成中 |
| `keepFinishing` / `fileEnded` | 保留已停止的程序最多 `FINISH_BOUND_MS`（150 秒）／結算檔案結果、記錄，並在沒有嘗試擁有該程序時結束它 |
| `emit` / `stopHeartbeat()` | 被監看的 session 回報 stopped、error 或 writeError 時停止心跳，再通知 listeners／清除 ping timer 與被監看的 session |
| `ping()` | 先查兩次未回覆，逾限 teardown 並發 `capture_host_unresponsive`；否則累計 missedPongs 並送 ping |
| `post(message)` / `emitFailure(code, detail)` | 送出 MainMessage／通知故障 listeners |
| `teardown()` | 使進行中的 start 失效、停心跳、除非程序正在完成檔案否則 reject 未結算的檔案結果、釋放自身視窗、除非程序正在完成檔案否則結束它 |
| `releaseWindows(child)` | 程序結束後，或 `RELEASE_BOUND_MS`（5 秒）後讓視窗回到擷取範圍，除非之後的嘗試又排除了它們 |

[capture-exclusion.ts](../../../src/main/recording/capture-exclusion.ts)：`captureExclusion({ windows, onCreated })` 回傳一個開關：開啟時以 `setContentProtection(true)` 標記所有視窗及之後新建的每個視窗，關閉時停止監聽並取消它標記過的視窗。只在 Windows 上接線。

## 擷取 host 程序 — main/recording/native-host-process.ts

[原始碼](../../../src/main/recording/native-host-process.ts)是 `utilityProcess` 的入口。載入時若有 `parentPort`，就 `require` 第一個參數指名的 addon 並建立 `NativeHost`；載入失敗時把原因寫到 stderr 並以代碼 3 結束，main 因此收不到 `ready`。

| 函式／方法 | 契約與副作用 |
| --- | --- |
| `NativeHost.constructor(port, engine, log, now, development)` | 以事件 callback 建立引擎、訂閱 port、送 `ready` |
| `handle(data)` | 非 MainMessage 一律忽略；ping→pong；start（沒有 `native` 時拒絕）、record、stop |
| `start(id, quality, native)` | 拒絕重疊；探測來源，以 `fitWithinCap` 決定輸出尺寸、`videoBitsPerSecond` 決定位元率，以 `AUDIO_BITS_PER_SECOND` 對指定路徑 `prepare`，記錄 probe／prepare 耗時，送出 `prepared`，其 CaptureReport 的 warnings 記載來源尺寸、AAC priming、排除的 App 數與隱藏的系統視窗數；prepare 期間收到 stop 則取消並回 `stopped`；失敗時把引擎代碼對應到 host 代碼 |
| `record(id)` | 重複的 record 忽略；不是已準備好的這個 session 就拒絕；呼叫引擎的 `record` 並送 `started` |
| `stop(id)` | 準備中的 session 標為取消；已準備的取消並回 `stopped`；錄影中則等 `stop`、記錄其報告（drain、補靜音、畫格提前量、過晚的聲音、擷取的畫面數與最大間隔），送 `stopped`，再等 `finish` 並送 `finished` 或 `writeError` |
| `event(event)` | 有 session 時：`progress` → `progress`；代碼已知的 `writeError` → `writeError`；`microphoneLost`／`microphoneResumed` → 同名的 host 訊息（plan 074）；`captureError` → `error`（未知代碼為 capture_failed） |
| `fail` / `send` | 送 `error`／發 HostMessage |
| `engineFailure(cause)` | 拆開引擎 `code\|detail` 形式的 reject；其他形式為帶原訊息的 capture_start_failed |
| `developmentCapture(env)` | 讀 `RECORDSTUFF_CAPTURE_SOURCE`（`window:<id>`、`area:x,y,w,h`、`apps:<pid>,…`）與 `RECORDSTUFF_CAPTURE_AUDIO`（`off`、`apps:<pid>,…`）；其他值都錄整個螢幕與全部系統聲音 |

## 原生引擎 — native/capture

[native/capture](../../../native/capture) 是建置出 `recordstuff-capture.node` 的 Rust crate（`cdylib` 與 `rlib`，napi-rs、N-API 8）。每個失敗都帶協定代碼；跨過 N-API 時 reject 的訊息是 `code|detail`。

| 項目 | 契約與副作用 |
| --- | --- |
| [lib.rs](../../../native/capture/src/lib.rs) `NativeCapture` | JavaScript 類別。`new(onEvent)` 建立 thread-safe 事件 callback（`progress`、`writeError`、`captureError`、`microphoneLost`、`microphoneResumed`）。`probe(displayId, displayPoint?, source?)` → 來源尺寸；`prepare(options)` → `PreparedInfo`；`record()` 同步；`stop()` 在擷取結束後 → `StopReport`；`finish()` 在檔案成為一般 MP4 或確定原因後 → `FinishReport`，以 `disk_full` 或 `output_write_failed` reject；`cancel()` 釋放已準備的 session；`microphones()` 列出輸入裝置。除 `record` 外都以 `AsyncTask` 在 Node 的 worker pool 執行。其他平台以 capture_start_failed reject |
| [core/mod.rs](../../../native/capture/src/core/mod.rs) `Core` | session 中與平台無關的一半：`new` 接收 events、影格率、音訊位元率、輸入數與已開啟的檔案；`make_encoders` 在 `recordstuff-encoders` 執行緒建立編碼器；`first_frame` 等待擷取的第一張畫面；`record` 取得 `t0`、建立混音器、啟動 writer 與 `recordstuff-refresh` 執行緒；`drain` 在停止點結束兩條軌道，最多等 250 ms 取得到該時刻為止的聲音，其餘補靜音；`halt`／`halted` 包住平台停止擷取的動作；`end` flush 編碼器並要求 writer 完成檔案（`Finishing`，最多等 120 秒）；`release` 釋放從未錄影的 session 的編碼器 |
| `Shared::frame` / `frame_unchanged` / `frame_without_picture` | 某個主機時間的完整畫格，保留為最新一格，由 `Pacer` 接納時編碼／畫面未變的刷新：在 pacer 的格位重新編碼最新畫面／沒有畫面的送達，只計數 |
| `Shared::sound` / `wants_sound` / `fail` | 把某個輸入在某個主機時間的樣本放入混音器，在音訊鎖內混音、編碼並送出 AAC 封包，於停止點截斷／目前是否收聲音／只回報第一次擷取或編碼失敗（錄影中或收尾到停止點時為 capture_failed，之前為 capture_start_failed；麥克風的聲音先碰到的編碼失敗也一樣），收尾結束後不再回報 |
| `refresh` | refresh 執行緒：在 `t0` 以關鍵影格編碼第一格、在格位編碼 pacer 暫留的畫格、靜止畫面每秒重複最後一格，並推進混音器的時鐘 |
| `Events`、`VideoSink`、`VideoEncode`、`AudioEncode`、`Platform` | 平台實作的 trait：session 的回報、編碼後影像的去處、H.264 與 AAC 編碼器（含 priming 與 AudioSpecificConfig），以及畫格型別、編碼器與主機時鐘 |
| [core/mixer.rs](../../../native/capture/src/core/mixer.rs) `Mixer` | 把多個輸入以單位增益混成一條立體聲音軌，只在兩個以上有非零樣本的輸入相加超過 −1 dBFS 時做軟性限幅（`limit`，tanh）：每個輸入由 `AudioAligner` 對齊；音軌推進到所有輸入都已送達之處，或隨時鐘落後 24 000 frames（0.5 秒）推進，輸入沒送到的部分視為靜音，之後才到的計為過晚 |
| [timing.rs](../../../native/capture/src/timing.rs) `AudioAligner` / `PacketTimes` / `ticks` | 以計算樣本數放置 buffer：時間戳在容差（480 frames）內就接續上一段，超出容差 2 ms 以內時每個 buffer 修正 1 個 frame，更大的空隙補靜音、更大的重疊丟棄，並計算補上與丟棄的 frame 數／Windows 麥克風封包的時間：裝置第一個位置與到達時間相差超過 500 ms，或封包帶時間戳錯誤旗標時，改用到達時間／奈秒換算為 timescale |
| [pacing.rs](../../../native/capture/src/pacing.rs) `Pacer` | 以錄影開始為起點的影格率格線：`admit` 保留最接近每個格位的畫格，`due` 指出畫格仍待編碼的格位，`capture_interval_ns` 以四倍影格率向擷取請求 |
| [writer.rs](../../../native/capture/src/writer.rs) `spawn` / `MediaSender` | 持有檔案與 muxer 的 `recordstuff-writer` 執行緒：每 5 秒 sync，媒體到達期間每秒回報位元組數，分類第一個寫入錯誤（`classify`：兩個平台的磁碟已滿 → disk_full，其他 → output_write_failed）；`send` 在超過 `BACKLOG_LIMIT_BYTES`（64 MiB）時以 output_write_failed 拒絕媒體；`finish` 經 channel 回覆 |
| [mux/session.rs](../../../native/capture/src/mux/session.rs) `SessionMuxer` | 輸入編碼後樣本、輸出片段：每個影像樣本保留到下一個樣本給出其長度，影像片段在一秒後的第一個關鍵影格關閉、音訊片段每秒關閉，每個片段一條軌道；`finish` 讓影像止於停止點（在其之後的樣本不收），音訊在 priming 之後呈現 `audio_frames` |
| [mux/mp4.rs](../../../native/capture/src/mux/mp4.rs) `HybridMp4` | `create` 寫入 `ftyp` 與含 `mvex` 的 `moov`；`write_fragment` 附加一組 `moof`＋`mdat`；`finish` 附加就地索引所有樣本的一般 `moov`，sync 後把舊 `moov` 開頭改寫為 64 位元 `mdat` 標頭，或保留分段檔案並說明原因 |
| [mux/boxes.rs](../../../native/capture/src/mux/boxes.rs)、[avc.rs](../../../native/capture/src/avc.rs)、[aac.rs](../../../native/capture/src/aac.rs)、[nv12.rs](../../../native/capture/src/nv12.rs) | ISO BMFF box 建構與 `mdat_header_64`；Annex B H.264 轉為長度前綴樣本與 `avcC`；AAC-LC 的 AudioSpecificConfig；沒有視訊處理器的 Windows 裝置在 CPU 上做 BGRA → NV12。`mux/parse.rs` 是只給測試用的讀取器 |
| [mac/session.rs](../../../native/capture/src/mac/session.rs) `Session` | `probe`、`prepare`（shareable content、content filter、一個同時擷取畫面與聲音的 `SCStream`，或另加一個只收聲音的 stream、VideoToolbox 與 AudioToolbox 編碼器、可選的麥克風）、`record`、`stop`（drain、停止 stream 與麥克風、end）、`cancel`；[content.rs](../../../native/capture/src/mac/content.rs) 建立排除 RecordStuff 視窗與聲音的 filter，開啟系統介面開關時也排除選單列、Dock、桌面圖示與小工具 |
| [mac/microphone.rs](../../../native/capture/src/mac/microphone.rs) `MicrophoneCapture` / `list` | 以選定或預設輸入建立的 `AVCaptureSession`，轉為 48 kHz 單聲道 float（在音軌的兩個聲道都聽得到）並以主機時鐘標記；斷線的裝置不會重新開啟（由核心的 2 秒沒有聲音判定中斷）／輸入裝置清單 |
| [win/session.rs](../../../native/capture/src/win/session.rs) `Session` | 依螢幕的實體像素點 `probe` 與 `prepare`（`capture.rs`：Windows.Graphics.Capture，GPU 或 CPU 轉 NV12）、WASAPI `SoundCapture` stream（排除 RecordStuff 程序樹的 process loopback、指定的程序樹或麥克風）、Media Foundation H.264（`video.rs`）與 AAC（`aac.rs`，96–192 kbps）；只顯示指定 App 視窗的來源會被拒絕 |

Rust 測試放在程式碼旁（`core/tests.rs`、`#[cfg(test)]` 模組、`pipeline_test.rs`）；`live_test.rs` 會實際擷取，標為 `#[ignore]`，在 CI 的 Windows runner 與本機 macOS 上明確指定執行。

## 影片儲存 — main/recording/engine-file-writer.ts

[原始碼](../../../src/main/recording/engine-file-writer.ts)是 Recorder 的 writer；[main/recording/file-writer.ts](../../../src/main/recording/file-writer.ts) 保存它與資料夾檢查共用的部分：發布、錯誤分類與 `nodeFs`（將 open／link／排他複製／unlink／mkdir／writeFile 適配成可替換 I/O）。

| 函式／方法 | 契約與副作用 |
| --- | --- |
| `EngineFileWriter.open(recordingPath, finalPath, options)` | 以 `wx` 建立空的暫存檔；任何失敗（包括檔名衝突）都以 `classifyOpenError` 的代碼拋出 `FileWriteError` |
| `EngineFileWriter.finish()` | 只做一次：等待引擎對這個路徑的結果（寫入錯誤原樣傳出，其他錯誤轉為 output_write_failed）、讀取大小，0 位元組時刪檔並以 `NO_MEDIA_DETAIL` 拋出 capture_start_failed，否則 `publishRecording` 並記錄 `finishTimings`（引擎的 `finalizeMs` 與仍為分段格式的原因、大小檢查、發布） |
| `EngineFileWriter.abandon()` | 不拋出、可重複呼叫：非空檔以暫存檔名保留並回傳路徑；空檔刪除；讀不到大小時設 `preservationUncertain` |
| `FileWriteError.constructor(code, filePath, cause)` | 附 code／路徑／原始 cause 的 Error |
| `errnoCode(cause)` / `messageOf(cause)`（[main/lib/errors.ts](../../../src/main/lib/errors.ts)） | 取得 errno／文字，未知 errno 為 undefined；main 所有讀 Node 錯誤的模組共用 |
| `classifyWriteError(cause)` | ENOSPC → disk_full，其他 → output_write_failed |
| `classifyOpenError(cause)` | ENOSPC → disk_full，其他 → output_open_failed（資料夾 probe 與獨占開檔） |
| `ensureWritableDir(dir, io, create)` | mkdir（只針對 RecordStuff 自己的資料夾）＋寫 probe；失敗依 `classifyOpenError` 拋出錯誤碼；probe 刪除 best effort |
| `publishRecording(io, recordingPath, finalPath)` | 排他硬連結並以尾碼避撞名，最多 `MAX_PUBLISH_ATTEMPTS`（100）個名稱（連結因 EEXIST 以外的原因被拒後改用排他複製）、盡力刪除暫存名稱 → 實際最終路徑與計時 |

## 錄影檔資料庫 — main/library/recordings-library.ts

[原始碼](../../../src/main/library/recordings-library.ts) 為「錄影檔」分頁列出儲存位置，也是沙箱頁面取得錄影內容的唯一途徑；片長由 [main/library/mp4-duration.ts](../../../src/main/library/mp4-duration.ts) 讀取。見[桌面設計](desktop.md#錄影檔)。

| 函式／方法 | 契約與副作用 |
| --- | --- |
| `isListedName(name)` | 分頁會列出的影片：`.mp4`、`.m4v` 或 `.mov`，非隱藏檔，也不是仍在寫入的 `.recording.mp4` |
| `isFolderName(name)` / `listsAgain(name)` | 分頁可提供的子資料夾：非隱藏、不以副檔名結尾（套件）；recursive 監看事件的相對路徑是否可能改變清單（資料夾本身或直接子資料夾裡列出的名稱，或可能是子資料夾的名稱）；`relists(dir, name, folders)` 決定一個事件：可能是子資料夾的名稱只有在已列出或現在確實是資料夾時才重新列出，因此 FSEvents 以各版 macOS 不同類型回報的資料夾自身名稱不會觸發 |
| `stampedTime(name)` | App 自己的 `YYYY-MM-DD HH-MM-SS[-n].mp4` 檔名所記的本地時間；其他檔名為 undefined |
| `fileId(path)` | 路徑的穩定 id（截短的 SHA-256），頁面只拿 id、不拿路徑，重新列出時卡片得以保留 |
| `parseRange(header, size)` | size 內的單一 `bytes=` 範圍；沒有 header 為 undefined，無法提供的範圍為 null（416） |
| `RecordingsLibrary.refresh()` | 由新到舊列出資料夾及其提供的子資料夾（一層，plan 071）並發布；同時只列一次，期間的請求共用其後的一次列出；未知片長之後再讀（`lengths`）並一起發布；已不在清單的檔案，其片長與縮圖從記憶體移除；無法讀取的資料夾會說明，而不是顯示為空 |
| `RecordingsLibrary.move(id, folder)` / `rename(id, name)` | 把已列出的 id 移到已列出的資料夾（`null` 為儲存位置本身），或就地改名，兩者共用絕不覆蓋的 `relocate`（先連結再刪除，沒有 hard link 時先獨占保留）；片長與縮圖一併帶過去；回傳新 id 或原因 |
| `RecordingsLibrary.createFolder` / `renameFolder` / `removeFolder` | 建立資料夾（`folderNameProblem`、獨占 `mkdir`）；為已列出的資料夾改名且絕不取代其他項目，並帶走其中檔案的快取與等待中的垃圾桶項目；把沒有可見檔案的已列出資料夾在其等待中的項目之後移到垃圾桶；各自回傳資料夾或 `FolderProblem` |
| `RecordingsLibrary.act(id, action)` | 對已列出的 id 執行「顯示」、「開啟」或「丟到垃圾桶」；任何失敗都先重新列出資料夾再回傳 false，讓已離開的檔案不出現在回覆中 |
| `RecordingsLibrary.thumbnail(file)` | 已列出檔案的 JPEG 縮圖；在最近顯示的 `THUMBNAILS_KEPT`（64）張之內時，同一版本只產生一次 |
| `RecordingsLibrary.watch()` / `unwatch()` | 視窗開著時監看資料夾（不輪詢），對已列名稱的一串事件結束 `WATCH_SETTLE_MS`（250 毫秒）後重新讀取；儲存位置改變時跟著換；視窗關閉時 `unwatch`，不留下監看或計時器；無法監看的資料夾只記一次 log |
| `RecordingsLibrary.handle(request)` | `recordstuff-media:` 的 handler：只為已列出的 id 提供可依 byte range 讀取的 `video/<id>` 與 `thumb/<id>`，其餘一律 404 |
| `mp4Duration(path)` | 只讀 box 算出秒數：分段檔取最後一個 `tfdt` 加上其 sample 時長，否則用 `mvhd`；box 沒有資訊時為 undefined；不拋出 |

## 剪輯錄影 — main/editing

[main/editing](../../../src/main/editing) 負責剪輯畫面、剪輯紀錄與匯出（plan 085，[設計](editing.md)）；[native/capture/src/edit](../../../native/capture/src/edit) 負責剪輯。

| 函式／方法 | 契約 |
| --- | --- |
| sourceIdentity / sameSource | 透過唯讀 handle 讀取錄影的路徑、大小、修改時間，以及前後各 1 MiB 的 SHA-256；四者皆相等才算相同 |
| parseRecord | 逐欄檢查 version 1 剪輯紀錄，範圍須已排序且不重疊；其他情況回傳原因，從不猜測 |
| EditStore.load / save / discard / moved | 依身分判斷某路徑的剪輯（`none`、`ok`、`stale` 或 `unreadable`，原樣保留）；依序、原子且 sync 資料夾的儲存；只移除紀錄；把紀錄帶到仍是同一檔案、已改名或搬移的錄影 |
| Editing.choose | 對列出錄影的一個剪輯畫面動作：open（身分、紀錄、引擎的規劃）、close、save（由引擎對齊，並比對顯示中的 revision）、export、cancel、discard、reveal |
| Editing.view | 在地化的剪輯畫面，含匯出無法使用的原因、退回與捨去片段的說明，以及匯出的階段 |
| Editing.yieldToCapture / shutdown | 錄影或即時預覽開始時取消進行中的匯出；結束 App 時取消並等它結束，再結束 worker |
| publish | 以絕不取代的 hard link，或不支援 hard link 時以獨佔佔位檔再 rename，把完成的暫存匯出發布為旁邊第一個空著的 `<name> (edited…).mp4` |
| removeLeftovers | 啟動時移除 journal 中名稱屬於匯出的暫存檔，然後清空 journal |
| ExportHost.inspect / export / cancel / closeIdle / close | 送給匯出 worker 的請求，首次使用時 fork；cancel 先要求，`CANCEL_BOUND_MS`（1 秒）後結束 worker；當機或漏回兩次 pong 會讓進行中的工作失敗 |
| ExportWorker | worker 端：一次一個請求、只回報進行中匯出的進度、以引擎的 `code\|detail` 作為失敗原因、benchmark 的複製只在開關打開時提供 |
| source::read | 引擎寫出的 MP4 索引（plain 或 fragmented），每個大小使用前都檢查；其他檔案回傳有代碼的原因（`unsupported`、`malformed`、`read_failed`） |
| plan::plan | 移除範圍對齊到影格；保留的片段各自複製、重新編碼到下一個 key frame，或從 key frame 接續；聲音的 skip、視窗，以及各片段移到來源 packet 格線上的位移 |
| remux::prepare / export / inspect | 由重新編碼的參數集決定接點規則（從第一個接點的 run 學得並由匯出沿用，或為畫面從一張畫面學一次）；匯出到必須不存在的檔案；不寫入的規劃 |
| remux::remux | 依規劃複製與重新編碼，把聲音交錯寫到每個 fragment 的時間，最後讓檔案成為 plain；在 fragment 之間可取消 |

## 設定、品質與協定

[SettingsStore](../../../src/main/settings/settings.ts)：

| 函式／方法 | 契約與副作用 |
| --- | --- |
| `parseSettings(text)` | 只讀目前格式 JSON → settings＋warnings；整體不合法回 undefined；目前格式內壞 quality／hotkey 保留 outputDir |
| `constructor(options)` / `load(defaultDir)` | 同步讀檔；較舊版本採完整預設值，較新版本拒絕覆寫 |
| `resetOlderFormat()` | 啟動時備份舊設定，原子寫入目前預設值一次；寫入失敗可重試 |
| `outputDir` / `quality` / `language` / `hotkey` getters | 讀目前已成功提交的設定 |
| `defaultOutputDir` | 建構時給定的 fallback 資料夾；開啟儲存位置時唯一可能建立的資料夾 |
| `setHotkey(hotkey)` | 驗 enabled 布林與自訂組合鍵，正規化後排隊保存 |
| `setLanguage(language)` | 驗 en／zh-TW，排入保存佇列，保留品質與位置 |
| `countdown` / `setCountdown(value)` | 讀已提交的倒數／驗 0、3、5、10 後排入保存佇列 |
| `countdownSound` / `setCountdownSound(enabled)` | 讀已提交的開關（缺少欄位時為開啟）／驗布林值後排入保存佇列（plan 046） |
| `setOutputDir(dir)` | 驗絕對路徑 → save 更新 |
| `setQuality(patch)` | 驗合併值合法 → save；實際入列後再合併最新 committed 值 |
| `save(update)` | 序列化寫入；write 成功才換記憶體；失敗不阻斷後續 queue |
| `write(settings)` | `writeFileAtomic`：mkdir、寫入並 fsync JSON.tmp，再 rename；不負責通知 |

[main/lib/atomic-file.ts](../../../src/main/lib/atomic-file.ts)：`writeFileAtomic`／`writeFileAtomicSync` 建立父目錄、寫入 `<file>.tmp` 並 fsync，再 rename 覆蓋目標（剪輯紀錄另以 `retryHeldOpen` 重試 Windows 因檔案被占用而拒絕的 rename）；失敗時移除暫存檔並保留原內容。設定、設定視窗尺寸與失敗歷史使用 `writeFileAtomic`；`writeFileAtomicSync` 只供驗證腳本使用。

[shared/hotkey.ts](../../../src/shared/hotkey.ts)：`DEFAULT_HOTKEY` 啟用 ⇧⌘1；舊版曾提供的組合仍然有效，由 `hotkey.test.ts` 檢查。`validateAccelerator` 驗證支援的自訂組合，要求 Command 或 Control 並排除保留鍵；`canonicalizeAccelerator` 正規化修飾鍵順序與 Shift 符號。`canonicalHotkeySettings` 以相同規則驗證保存的快捷鍵，不限於選單提供的選項，並以正規化順序回傳；`describeAccelerator(accelerator, platform)` 在 darwin 顯示 `⌥⇧⌘R`、其他平台 `Ctrl+Alt+Shift+R`，供選單、通知與 log 使用。

[main/shortcuts/hotkey.ts](../../../src/main/shortcuts/hotkey.ts)：

| 函式／方法 | 契約與副作用 |
| --- | --- |
| `RecordingHotkey.constructor(options)` | 注入 `globalShortcut` 子集（register／unregister）、tray 的 toggle 動作與 logger |
| `status` | `disabled`、帶組合鍵的 `registered`，或帶組合鍵與原因的 `failed` |
| `apply(settings)` | 丟棄 pending 請求、釋放現有註冊，啟用時再註冊；回傳新狀態；被拒絕或 register 擲出時記 log 並回 `failed` |
| `request(settings, settled)` | recorder 在 idle／needsPermission 時直接 `apply`；否則暫存請求、記 log 並回 `deferred` |
| `flush(settled)` | settled 時套用暫存請求；沒有 pending 時回 undefined |
| `dispose()` | 釋放並重設為 disabled；可重複呼叫 |
| `pressed(accelerator)` | 記 `hotkey: <accelerator> pressed` 後呼叫 toggle |
| `release()` | 只對 `registered` 狀態 unregister；失敗留 log |

[shared/quality.ts](../../../src/shared/quality.ts)：

| 函式 | 契約 |
| --- | --- |
| `isQualitySettings(value)` | 驗三個列舉欄位，額外欄位不影響 |
| `isFrameRateAvailable(fps, platform)` | 30 可用；60 只有 darwin 可用 |
| `effectiveQuality(settings, platform)` | 必要時回 fps=30 的副本，不改原設定 |
| `even(value)` | 四捨五入後往下調至偶數，供縮小尺寸 |
| `fitWithinCap(source, cap)` | 保比例、不放大；縮小時按橫直方向限制與偶數化 |
| `videoBitsPerSecond(size, fps, quality)` | pixels×fps×係數，100 kbps 取整，套最小／最大值 |
| `isOptionalFiniteNumber(value)` | 只接受 undefined 或有限 number |
| `isCaptureReport(value)` | optional 數值與 required bitrate／warnings 形狀檢查；不是完整合理值範圍檢查 |
| `unknown(value, unit)` / `describeCapture(requested, report)` | 格式化未知欄位／本次要求、track、目標與 warnings 日誌 |

[shared/protocol.ts](../../../src/shared/protocol.ts)：main 與擷取 host 之間的 parent port 契約。`OUTPUT_MIME_TYPE` 是 H.264＋AAC MP4；`HOST_ERROR_CODES` 與 `ENGINE_WRITE_ERROR_CODES` 是 host 在 `error` 與 `writeError` 中唯一可送的代碼。`isMainMessage()` 接受 `start`（非空 session id、`isQualitySettings`、可選的 `native`，由 `isNativeStart` 檢查：整數螢幕 id、可選的整數座標點、非空錄影路徑、整數 PID、布林系統介面開關）、`record`、`stop` 與 `ping`。`isHostMessage()` 接受 `ready`／`pong`；帶 mime type 與 CaptureReport 的 `prepared`；`started`；可選有限 `tracksStoppedAt` 的 `stopped`；帶 `EngineFileReport`（有限的 bytes 與 finalizeMs、可選的分段原因）的 `finished`；有限非負位元組數的 `progress`；只帶列出代碼與字串 detail 的 `writeError` 與 `error`，`error` 可另帶 `displayFailure: "track_ended"`。`isRecord()`、`isNonEmptyString()`、`isPoint()` 與 `isEngineFileReport()` 是它的 helper；額外欄位會被容許。

[shared/countdown.ts](../../../src/shared/countdown.ts)：`COUNTDOWN_CHOICES`（0、3、5、10）、`DEFAULT_COUNTDOWN`（3）與 `isCountdownSeconds`；`COUNTDOWN_TIMING`（tick、overlay 提前量、dismissal 上限、淡化、穩定間隔）與 `COUNTDOWN_OVERLAY`（字級占螢幕短邊的比例與 56–216 pt 上下限、視窗與字級的比例、邊距、字型、數字、以 56 pt 為基準的外框與陰影、減少透明度的數值），提示音數值 `COUNTDOWN_TICK`（523 Hz 正弦波、最後一個數字 ×1.5、小聲的四倍泛音、attack 4 ms、140 ms、−20 dBFS）、`DEFAULT_COUNTDOWN_SOUND`（開啟）、`tickFrequencyHz(digit)` 與頁面的 `COUNTDOWN_SOUND_QUERY`（plan 046），是所有時間、外觀與聲音數值唯一的定義處；`overlayFontPt(displayBounds)` 算出某個螢幕上的字級，`overlayBounds(displayBounds, workArea)` 以整數 pt 算出位於工作區右上角的正方形視窗；另定義 overlay preload 的數值 channel 與 bridge 型別。

[main/recording/countdown-overlay.ts](../../../src/main/recording/countdown-overlay.ts)：

| 函式／方法 | 契約與副作用 |
| --- | --- |
| `overlayWindowOptions(bounds, preload, platform)` | 透明、無邊框、無陰影、固定、不可聚焦、sandbox 並設定 `autoplayPolicy: "no-user-gesture-required"` 的視窗選項；macOS 為 non-activating panel |
| `prepare(presentation)` | 在主螢幕只建立一次隱藏視窗，位於 `screen-saver` 層級、出現在每個 Space、點擊穿透；載入頁面，session 有提示音時帶 `?sound=1`（旗標不同就重建頁面）；當機或載入失敗即關閉 |
| `show(n, presentation)` / `update(n)` | 放到被錄影的螢幕（不知道時用主螢幕並寫 log）、連同螢幕範圍記錄位置、傳送數字，頁面載入後不啟動 App 地顯示／傳送下一個數字 |
| `dismiss()` | 傳 `null` 讓數字淡出，淡出與穩定間隔後銷毀視窗再 resolve；尚未畫出任何內容時立即銷毀 |
| `close()` / `destroy()` | 立即銷毀並讓等待中的 dismissal resolve；`destroy` 是 App 在穩定狀態與退出時的保險 |

[renderer/countdown/countdown.ts](../../../src/renderer/countdown/countdown.ts)：`overlayStyle()` 把共用外觀數值轉成 CSS custom properties；`createCountdownView(stage, onDigit?)` 在兩個疊放的面之間交叉淡化，收到 `null` 時整體淡出，每個新數字呼叫一次選填的 `onDigit`；`playTick` 依 `COUNTDOWN_TICK` 以 Web Audio 合成一聲提示音；`soundRequested` 讀取頁面的 query（plan 046）。[preload/countdown.ts](../../../src/preload/countdown.ts) 只提供 `countdown.onValue`，只轉交正整數或 `null`。[shared/state.ts](../../../src/shared/state.ts) 的 `isErrorCode()` 以 ERROR_CODES 白名單檢查字串。

[shared/i18n.ts](../../../src/shared/i18n.ts)：`isLanguage(value)` 驗 en／zh-TW；`documentLanguage(language)` 是設定頁與全螢幕頁設定的 `<html lang>`（`zh-Hant` 或 `en`）；`translate(key, language, values)` 預設英文，依 ZH_TW 取得中文模板並代入所有具名 placeholder；編譯器要求 key 的每個 placeholder 都有值，標籤表使用 `PlainMessageKey`（沒有 placeholder 的文案）。`notice(body)` 包裝通知標題與內文；trayModel 的 `text`／`model` helper 產生翻譯與呈現模型。通知函式接受 optional language，預設英文。

[shared/video-player.ts](../../../src/shared/video-player.ts)：`formatDuration(seconds)` 把長度或播放位置寫成 `1:23`，滿一小時為 `1:02:03`，整秒無條件捨去，讓錄影卡片上的長度與播放器的總長一致；未知長度為 `0:00`。

## 權限 — main/permission/permission.ts

[原始碼](../../../src/main/permission/permission.ts)。

| 函式／方法 | 契約與副作用 |
| --- | --- |
| `screenCaptureGranted()` | Electron screen status 是否等於 granted |
| `openScreenCaptureSettings()` | shell.openExternal 固定設定 URL → Promise |
| `countCapturableScreens()` | getSources screens、無縮圖 → 數量，OS 拒絕則 reject |
| `constructor(onChange, options)` | 保存注入 API，預設 interval=5 秒、validateTimeout=4 秒、退避上限 60 秒 |
| `start()` / `stop()` | 立即 check、設 interval 與 activate listener；stop 開新世代並移除 interval、listener、deadline 與 retry，未完成的呼叫仍保留 |
| `markRelaunchRequired()` | 執行中且 OS 尚 granted 才開新世代、清驗證快取並 check |
| `check()` | 未授權時重設（新世代、清 deadline／retry／退避）＋promptOnce；已驗證直接 emit；其餘 validate |
| `promptOnce()` | 每程序至多一次 getSources 註冊／提示呼叫，且只在列舉名額空出時送出 |
| `validate()` | retry 等待中則略過；設指引 deadline；沒有未完成呼叫才列舉 |
| `overdue()` | deadline 到：emit needsRelaunch 指引，不釋放 in-flight 名額 |
| `enumerate()` / `settle()` | 持有唯一呼叫直到它結束；只釋放自己的名額；忽略舊世代；成功快取或排入倍增退避 |
| `emit(status)` | 相同 granted／needsRelaunch 不重送 |

## 共用 UI 語彙 — main/app/ui-model.ts

[原始碼](../../../src/main/app/ui-model.ts)。Tray 與設定面板共同的基礎；兩個投影互不衍生。

| 函式／型別 | 契約 |
| --- | --- |
| `AppAction` / `AppContext` / `AppHotkey` | 所有介面能發出的 action union，以及兩者共同投影的唯讀 context 快照 |
| `preferencesUnlocked(state)`（[main/recording/recording-lock.ts](../../../src/main/recording/recording-lock.ts)） | 設定能否更改的唯一規則：只有 idle 與 needsPermission |
| `abbreviateHome(path, home)` | 只縮寫相同 home 或完整路徑前綴，避免誤縮其他同名字首資料夾 |

## 設定面板模型 — main/settings/settings-model.ts

[原始碼](../../../src/main/settings/settings-model.ts)。每項偏好設定只宣告一次，並配穩定 id。

| 函式 | 契約 |
| --- | --- |
| `qualityGroups(ctx, enabled)` | 影像品質、解析度上限、幀率；此平台未驗證的幀率仍列出但不可選 |
| `hotkeyGroup(ctx, enabled)` | 建議的預設鍵、不同於預設的已存自訂值與「關閉」；renderer 加上「自訂快捷鍵…」；註冊失敗顯示診斷，設定快捷鍵（⌥⌘,）註冊失敗或被錄影快捷鍵佔用時也會顯示；關閉保留記住的組合鍵 |
| `updateChecksGroup(ctx, enabled)` | 啟動檢查的開／關 |
| `languageGroup(language)` | 英文與繁體中文；永不鎖定，因為語言不影響擷取 |
| `settingsView(state, ctx)` | 面板完整 view：標題、說明、失敗文案、四個分頁（失敗紀錄分頁計算未確認筆數）、附媒體 URL 的錄影檔清單，以及移除 action 後的群組；失敗列帶日期、短時間、檔名與完整路徑 |
| `dayHeading` / `shortTime` | 失敗列與錄影檔共用的日期標題（今天、昨天、日期，不是今年才加年份），以及失敗列或 App 命名錄影的短時間，以 `ctx.now` 為基準（plan 047） |
| `settingsAction(state, ctx, group, choice)` | 當下有提供且可用的 group/choice 才回傳對應 action，否則 undefined |
| `settingsChecked(state, ctx, group, choice)` | 該選項是否為實際提交值；main 用它回報保存是否生效 |

## 設定視窗 — main/settings/settings-window.ts、renderer/settings/settings.ts

頁面外框是 `settings-app.tsx`；分頁是 `tabs/library.tsx`（卡片、類別選擇器、標題列與對話框在 `tabs/library/`）、`tabs/preferences.tsx`（含 `tabs/shortcut-editor.tsx`，以及它的列與 Studio 共用、位於 `tabs/row-parts/` 的零件）與 `tabs/failures.tsx`。`settings-controller.ts` 是頁面讀取的唯一介面，內容依職責放在 `controller/`：投影與請求（`core.ts`）、快捷鍵編輯器、失敗紀錄列、錄影檔分頁、內嵌播放器、說明 popover 與提示。

| 函式／方法 | 契約與副作用 |
| --- | --- |
| `SettingsWindow.constructor(options)` | 註冊三個 IPC handler（`settings:capture`、`settings:read`、`settings:choose`），非設定視窗 main frame 的來源一律拒絕；`capture` 在快捷鍵編輯器擷取新組合時暫停全域快捷鍵 |
| `show()` | 先讓選單列 App 取得前景，已有視窗就聚焦，否則建 sandbox 視窗並帶當前語言載入頁面 |
| `refresh()` | 推送目前 view 並更新標題；視窗關閉時不做事；與頁面已持有的 view（經推送或 invoke 回覆，由 `deliver` 記錄）相同時不再推送 |
| `destroy()` | 退出時移除 handler 與視窗 |
| `apply(group, choice)` | 解析 id、呼叫共用 action handler，回傳新 view 與是否真的提交 |
| `settings:choose` 佇列 | 依請求順序序列化保存，第二個請求是等待而不是失敗 |
| `SettingsApp` / `controller.render()` | 透過 React／shadcn primitive 畫出已提交 view，保留 keyed 控制項與有焦點草稿；明確入口切到指定分頁，排版完成後還原各分頁捲動位置 |
| `FailureRow` / `controller.toggleResult()` | 依 ID 保留、依日期分組、各自獨立展開的 Collapsible；上下鍵、Home、End 在標題間移動，入口目標展開並聚焦，移除後焦點移到相鄰列或分頁 |
| 面板 `choose()` | 送出 id；保存期間正在操作的控制項保持可用、其餘暫時停用；未提交時顯示失敗文案 |

## Tray 模型與原生呈現

[tray-model.ts](../../../src/main/menus/tray-model.ts)：扁平指令選單，不含任何偏好設定。

| 函式 | 契約 |
| --- | --- |
| `disabled(label)` / `item(label, action, tooltip?)` | 建灰色／可點模型項目 |
| `windowsGroup(ctx)` / `appGroup(language)` | 「開啟 RecordStuff」（開啟它的快捷鍵已註冊時附上，無法使用時下方附說明）／「結束 RecordStuff」，所有狀態皆可用 |
| `outputDirItems(ctx, enabled)` | 產生位置與更改位置項目，按狀態鎖定 |
| `shortcutHint(ctx, key)` | 「開始／停止」或「取消錄影」的 tooltip 提示已註冊組合鍵；關閉或未註冊時為 undefined |
| `permissionActions(needsRelaunch, language)` | 已判斷需重啟只給重啟；否則給設定與「已經允許了？」重啟 |
| `trayModel(state, ctx)` | 狀態 → 完整圖示／標題／tooltip／menu；每個狀態一個圖示（圓環、沙漏、碼錶、實心圓點；警示標記只取代 idle 圓環），只有錄影中有標題；tooltip 含狀態與右鍵提示 |
| `savedNotification(path)` | filename → 存檔文案 |
| `permissionNotification(needsRelaunch)` | 設定／重啟的提示文案 |
| `settingsWriteFailedNotification(dir, home)` | 說明位置設定未保存、仍使用原值 |
| `qualityWriteFailedNotification()` / `languageWriteFailedNotification()` / `hotkeyWriteFailedNotification()` | 說明品質／語言／快捷鍵設定未保存 |
| `hotkeyRegistrationFailedNotification(accelerator, platform)` | 本地化的佔用提示，含平台顯示形式的組合鍵，並指向設定視窗 |
| `trayHintNotification(platform)` | 首次啟動時指向 macOS 選單列或其他平台系統匣的提示；在 macOS 上也藉此觸發唯一一次通知授權詢問 |

[recording-result.ts](../../../src/main/recording/recording-result.ts)：

| 函式／方法 | 契約與副作用 |
| --- | --- |
| `RecordingResults.receive / act` | 確認部分檔案、拒絕過期結果與操作、保留未讀狀態並提供復原操作；每次確認、移除與重試在完成時寫一行含 ID 與結果（saved、附儲存錯誤類別的 failed，或附原因的 refused）的 log |
| `RecordingResults.restore` | 納入尚未在歷史中的啟動時中斷紀錄，與保存路徑一起限時重新檢查；恢復已讀狀態，不發通知、不覆蓋新狀態；回傳這次嘗試是否保存了歷史 |
| `RecordingResults.saved` | 所有指定 ID 都曾寫入已保存的檔案後 resolve（包含之後的自動重試）；本身不觸發保存 |
| `isOutputFolderFailure` / `isPermissionFailure` | 共用的復原分類：輸出資料夾類失敗提供變更資料夾；權限類失敗（含 no_audio_track）在 macOS 提供系統設定與重新啟動 |

[session-sentinel.ts](../../../src/main/recording/session-sentinel.ts)：`SessionSentinels.write` 在暫存檔存在前以原子寫入記下它；`remove` 刪除且不拋出；`leftovers` 列出先前程序留下的 sentinel，略過本程序的 session，捨棄中斷寫入與無效內容，暫時無法讀取的則保留。`interruptionFailure` 將其轉為 ID 由 session 推導的 `app_terminated` 紀錄；`reportInterruptions` 在啟動時交給 `RecordingResults.restore`，待 `RecordingResults.saved` 確認紀錄已保存後才移除 sentinel。

[keep-awake.ts](../../../src/main/recording/keep-awake.ts)：`KeepAwake.update` 從 `starting` 到狀態回到穩定前持有一個 `prevent-display-sleep` 電源 blocker，並記錄每次開始與停止；blocker 丟出錯誤時只記錄；`dispose` 在結束時釋放（plan 050）。

[recording-result-store.ts](../../../src/main/recording/recording-result-store.ts)：驗證並原子替換版本化失敗歷史，升級舊單筆資料但不覆寫舊檔。精確 ID 的重試不改未讀狀態，移除僅刪已確認資訊。

[tray.ts](../../../src/main/menus/tray.ts)：

| 函式／方法 | 契約與副作用 |
| --- | --- |
| `AppTray.constructor(options)` | loadIcons、建 Tray、忽略 double-click event、註冊左右鍵 |
| `render(state)` / `refresh()` | 保存呈現用 lastState，圖示／title／tooltip 各自只在改變時更新；refresh 用同狀態重讀 context |
| `destroy()` | 只銷毀一次原生 Tray，並丟棄保留中的通知；之後的 render、refresh、右鍵與通知都不動作 |
| `systemWillSleep()` / `systemDidWake()` / `userDidUnlock()` | 從 `suspend` 起保留通知；`resume` 後每秒檢查，閒置時間在 2 秒內或顯示喚醒後已有輸入時依序顯示；解鎖時立刻顯示（plan 050） |
| `notifySaved(path)` | show 存檔通知，點擊 reveal |
| `notifyRecordingFailure(code)` | 開啟設定失敗歷史並定位最新未確認紀錄，不自動標成已讀 |
| `revealFromNotification(path)` / `reveal()` | macOS setImmediate 後 showItemInFolder，記 requested／failed |
| `notifyPermission(needsRelaunch)` | 文案＋開設定／重啟 callback |
| `notifySettingsWriteFailed(dir)` / `notifyQualityWriteFailed()` / `notifyLanguageWriteFailed()` / `notifyHotkeyWriteFailed()` | 保存失敗通知，無設定 mutation |
| `notifyHotkeyRegistrationFailed(accelerator)` | 目前語言的快捷鍵佔用通知 |
| `notifyFrameRateDowngrade(requested, actual)` / `notifyTrayHint()` | 對應純文案的原生通知 |
| `show(text, onClick?)` | 睡眠中先保留；之後檢查開關與支援、建立 silent Notification、掛 click／failed、show |
| `log(message)` | 呼叫注入 logger（若有） |
| `popUpMenu()` | 依現在 state/context 重建 menu 後彈出 |
| `toTemplate(entry)` | 分隔線或指令項目 → Electron MenuItemConstructorOptions，click 分派 action |
| `TRAY_ICON_FILES` / `loadIcons(dir, log)` | 每個狀態的素材／每個狀態載入 Windows ICO；其他走 template PNG，macOS 配合 @2x 素材；載入成空圖時留 log，因為圖示會看不見 |

## Log 與自動錄影

[log.ts](../../../src/main/lib/log.ts)：`rotatedPath(path, index)` 組 archive 檔名；`rotateLog(path, keep)` 刪最舊再逆序搬移；`formatLine(message, now)` 加 ISO 前綴；`createFileLogger(options)` 回傳帶 `flush()` 的 logger：每行立即寫 stdout，並加入一條序列化、上限 1 MiB 的非同步檔案佇列（超過上限的行只從檔案捨棄，並回報一次）。第一次寫入建立目錄並在每個程序只查一次長度；之後累計寫入位元組、超過 `maxBytes` 時先輪替；磁碟已滿或 logs 資料夾被刪除時只略過這些行，之後寫入成功時記下檔案漏掉幾行，其他檔案錯誤則停用檔案輸出。`flushBeforeExit(log, timeoutMs)` 有上限地等待佇列寫完，讓啟動失敗或第二個實例結束前，原因已寫進檔案。

[session-log.ts](../../../src/main/recording/session-log.ts)：`createRunId(launchedAt, pid)` 由啟動時間與 pid 組成每次啟動的 run id；`logSessionEvent(log, run, event)` 對 captureStarted、saved、failed 與 preflight 拒絕先寫人類可讀的 `saved`／`failed:` 行，再寫有版本的 session record；取消的倒數只寫一行記下暫存檔的 `cancelled:`，不寫 record；其他事件忽略。[shared/session-record.ts](../../../src/shared/session-record.ts) 定義 record schema、前綴與版本並格式化一筆 record；只有 type import，scripts 可直接載入。

[autorecord.ts](../../../src/main/recording/autorecord.ts)：`parseAutoRecord(value, isPackaged)` 在打包版／空值回 undefined；其餘解析 seconds∈(0,3600]、合法 quality patch 與選填的 countdown（未指定為 0），不論輸入為何都設 `countdownSound: false`（plan 046），合併預設而非使用者設定。`runAutoRecord(config, deps)` 等預設 1.5 秒後由公開 toggle 開始，進 recording 才排計時停止，saved／failed／cancelled，或按下開始前的 needsPermission 後，由內部 `finish(message)` 一次性 log＋quit。絕對路徑的 `outputDir` 只在這次執行取代已存的資料夾，不寫入設定。用於開發量測，不在正式版提供遠端控制。

## 簽章與圖示工具

[start-app.mjs](../../../scripts/start-app.mjs)：

| 函式 | 契約與副作用 |
| --- | --- |
| `run(command, args, capture)` | 以過濾過的 env 在 repo spawnSync；非零／spawn 失敗即拋錯 |
| `fingerprint(cert)` | 公開憑證 SHA-1 去冒號、轉大寫 |
| `checkCertificate(cert)` | 驗有效期、subject=issuer、自簽驗證；不符即停止 |
| `resolveIdentity()` | 精確名稱／SHA-1 找唯一有效身分與公開憑證；拒絕同名衝突 → hash／name／expires |
| `assertNotRunning()` / `escapeRegex(value)` | escape 路徑後 pgrep RecordStuff 或本專案 Electron；偵測到執行中就拒絕重建 |
| `verifyBundle(appPath, identity)` / `walk(dir)` | 深度 codesign 驗證，walk 巢狀 bundle 不追 symlink；核對每個簽署憑證、identifier／runtime 與最外層 designated requirement |

頂層 CLI 驗平台與 --open／--dmg，清除 Apple／CSC 環境、禁止自動尋找憑證與發布，先 build app 再 verify，之後開啟或封 DMG；暫存抽出的公開憑證最後刪除。

[make-icons.mjs](../../../scripts/make-icons.mjs)：`coverage(shape, px, py)` 做超取樣覆蓋；`circle()`／`ring()`／`roundedSquare()` 建幾何遮罩；`rasterize(size, layers)` 合成 RGBA；`chunk(type, data)` 建 PNG chunk（含 CRC）；`png(size, rgba)` 封 PNG；`ico(entries)` 封多尺寸 ICO；`box()` 建比例矩形；`idleShape()`／`busyShape()`（沙漏）／`countdownShape()`（碼錶）／`recordingShape()`／`warningShape()` 建 tray 圖樣；`appIcon(size)` 建 App 圖樣。Windows 系統匣圖示（plan 034）依 `WINDOWS_TRAY` 逐一繪製每個 ICO 尺寸，這張表記錄 16、20、24、32、48 px 的像素幾何：`rect()`／`union()`／`offset()` 組合像素遮罩；`exclamation()`／`hourglass()`／`stopwatch()` 繪製警示記號、busy 與倒數符號；`windowsTrayLayers(state, size)` 把帶灰色邊緣的深色底座與該狀態的符號疊在一起。頂層輸出資產，macOS 使用 iconutil 生成 ICNS，其他平台保留現有 ICNS。

## 錄影驗收工具

工具資料流及門檻見 [tooling](tooling.md)。工具是開發端程式，不在 runtime bundle。

| 原始碼／函式 | 輸入 → 結果與副作用 |
| --- | --- |
| [tests/ui/fixtures.ts](../../../tests/ui/fixtures.ts) `launchApp` / `launchView` / `launchCountdown` / `tearDown` | 在全新的暫存資料夾與清理過的環境啟動隱藏、離屏的 Electron host；每個測試後稽核邊界與視窗伺服器探測、正常結束、確認擁有的每個程序都已結束（後代與命令列帶有這次啟動資料夾的程序），只對這次啟動自己的程序樹強制結束；有任何違規、強制或無法確認的清理，或非預期的頁面錯誤時使測試失敗 |
| [tests/ui/hosts/boundary.ts](../../../tests/ui/hosts/boundary.ts) `createBoundary` | 背景 host 中正式程式拿到的 Electron 模組：視窗隱藏、離屏、靜音，顯示／聚焦／最小化／還原／全螢幕都記錄並由虛擬狀態回答；Tray、通知、快捷鍵、對話框、shell、Dock、擷取與電源 adapter 記錄每個要求；防護會回報到達真正 OS API 的呼叫 |
| [acceptance-settings-native.mts](../../../scripts/acceptance-settings-native.mts) 頂層 | 要求已有建置產物與本機 Electron；持有桌面回合；以 60 秒上限在全新證據目錄執行原生設定 fixture；印出每個案例；寫 report.md；blocked（缺前置、鎖定、啟用類案例的視窗未啟用）以 2 退出，任一失敗或收尾未完成以 1 退出 |
| [fixtures/settings-native.ts](../../../scripts/fixtures/settings-native.ts) | 在 App 自己、已顯示的視窗：判定視窗框、另一個視窗在前時的焦點框與跨日，沿用 plan 057 的啟用判定；寫出 results.json、中途停止時的 failure.json 與圖 |
| [acceptance-hotkey.mts](../../../scripts/acceptance-hotkey.mts) 頂層 | 要求 ffmpeg／ffprobe 可用，且 RecordStuff 執行中、idle、有 run id 且有 `hotkey: registered`；開 kiosk 素材；以 System Events 送組合鍵；從 rotation-aware cursor 各 30 秒內等 `pressed`、`state → recording`、本次的 capture record、第二個 `pressed` 與該 session 的終止 record；以 `testMaterial` 並要求聲道能量驗完整性層級，並要求檔案 metadata 配到該 session；寫 report.md／verify.json／app-session.log；缺 ffmpeg／ffprobe 時在送鍵前以 2 退出，任一檢查 fail、blocked 或 incomplete 以 1 退出 |
| [lib/acceptance/acceptance.mts](../../../scripts/lib/acceptance/acceptance.mts) `acceleratorToKeystroke` / `keystrokeScript` | Electron accelerator → System Events `keystroke … using {…}`；無法輸入的鍵回 undefined |
| 同檔 `lastStartIndex` / `registeredAccelerator` / `currentState` / `currentRunId` | 只讀目前程序的 log（略過被 lock 拒絕的第二次啟動的 `start:` 行）與其 run id |
| [lib/runner/log-reader.mts](../../../scripts/lib/runner/log-reader.mts) `LogReader.end` / `since` / `all`、`readRetainedLog`、`evidenceSince`、`lineTime` | 最後一個完整行之後的 rotation-aware cursor（檔案身分＋byte offset）；跨保留 archive 讀 cursor 之後的完整行、每行一次，retention 或截斷移除歷史時丟 `LogGapError`（cursor 的 64 bytes 標記也能抓到截斷後又長回的檔案）；由舊到新的所有保留行；以標記取代遺失歷史的證據行；log 行的寫入時間 |
| [lib/runner/session-records.mts](../../../scripts/lib/runner/session-records.mts) `parseSessionRecord` / `startLineRun` / `logMessage` | 驗證已知版本的 session record（格式錯誤或未來版本忽略）；`start:` 行的 run id；去掉時間戳 |
| [lib/acceptance/acceptance-runtime.mts](../../../scripts/lib/acceptance/acceptance-runtime.mts) `waitForLog` / `waitForRecord` / `recordingOutcome` / `finishRecording` / `settleRecording` | 從 cursor 起算的有時限等待，遇 evidence gap 立即 reject；App 有寫 record 時由 record、否則由人類可讀行判斷本次錄影結果，可限定單一 session；不重複切換的中斷錄影收尾；runner 對從未離開 idle 的 App 的退路 |
| [probe-recording.mjs](../../../scripts/probe-recording.mjs) `probe(file)` | ffprobe JSON → stream／container 數據；CLI 逐檔列出 |
| 同檔 `ratio(text)`、`kbps(bps)`、`fixed(n, digits)` | 解析比例／格式化量測，未知以文字表示 |
| [verify-recording.mts](../../../scripts/verify-recording.mts) `usage()` | 列參數格式並 exit 2；頂層解析 CLI，要求能量證據（帶 `--sync` 時也要求標記），逐檔驗證、輸出，依 `verdictExitCode` 退出：fail、incomplete 或無法讀取為 1，blocked 為 2 |
| [lib/verification/media-tools.mts](../../../scripts/lib/verification/media-tools.mts) `ToolMissingError.constructor(tool)`、`MeasurementError.constructor(message)` | 缺工具的明確 Error；工具有執行但沒有產出有效量測 |
| 同檔 `completed(what, result)`、`stderrTail(stderr)` | 只有 exit 0 才算量測；非 0 或被 signal 結束時丟 MeasurementError，附 stderr 最後幾行 |
| 同檔 `run(tool, args)`、`hasTool(tool)` | spawnSync 包装／可啟動性檢查；有 maxBuffer，不載入影片到 App |
| 同檔 `probe(file)` | ffprobe count_frames／streams／format，返回 JSON 與 decodeErrors；JSON 格式錯誤為 MeasurementError |
| 同檔 `frameTimes(file, duration, edgeSeconds)`、`read(interval?)` | 影格 PTS；長片分別讀頭尾區間，不把中間空隙算掉幀 |
| 同檔 `channelRms(file, channels)` | ffmpeg astats → 每聲道 dBFS；須回報串流的每個聲道才算完整 |
| 同檔 `syncMarkers(file, duration)` | 解碼測試頁閃光／短音，回 flashes／beeps 時間點；偵測器須 exit 0 |
| [lib/verification/verify-recording.mts](../../../scripts/lib/verification/verify-recording.mts) `readLogText(path)` | 所有保留檔案，由舊到新 |
| 同檔 `readLogPairs(path?)` | 有 log 則依身分配對，無 log 返回空的 LogPairs |
| 同檔 `attempt(measurement)`、`verifyRecording(file, pairs, options)` | 查檔案的配對，再 probe／frame；能量（僅有音軌時）與 optional sync 轉為 Evidence（缺 ffmpeg 為 `unavailable`，其他失敗為 `error`）→measure→依呼叫端的必要證據 judge→帶配對狀態的 VerifyResult |
| 同檔 `parseDimensions(text)` | WxH 字串 → dimensions 或 undefined |
| 同檔 `tryExec(cmd, args)`、`environmentSummary()` | best effort 環境查詢；機器／OS／Electron／display／工具版本描述 |
| 同檔 `localDate(date)`、`measurementsPath(date)` | 本地日期 → docs/verification/measurements 日期檔名 |
| 同檔 `appendMeasurements(path, results, context)` | 新檔寫環境、附加 Markdown；同名 JSON 保存結構化數據 |
| [run-matrix.mts](../../../scripts/run-matrix.mts) `shorten(entries, seconds)`、`usage()` | 調矩陣時長／參數說明後退出 |
| 同檔 `mainDisplaySize()`、`outputDir()` | macOS 主螢幕／使用者設定或預設位置 |
| 同檔 `sleep(ms)`、`electronPids()`、`electronMainPid()` | 回歸間隔；本 checkout 的 Electron.app 所有程序，以及它的主程序（CPU 取樣程式追蹤的根） |
| 同檔 `logSince(start)` | 從本案例的 cursor 跨輪替讀 log；遺失歷史視為案例失敗 |
| 同檔 `recordOnce(entry, key)` | 用環境變數啟動開發 App，以共用 CPU 取樣程式追蹤它的程序樹，等待結果，回 outcome；CPU 以錄影第 3 秒之後判定（lib/verification/matrix.mts 的 `cpuWindow`），並附第 95 百分位、VTEncoderXPCService 與本機 baseline（有記錄時；原生引擎尚無） |
| 同檔 `main()` | 驗工具（先 ffmpeg／ffprobe，再檢查 CPU 取樣程式需要的 clang，缺少即在任何動作前 blocked exit 2）／平台、開素材頁、以能量與同步為必要證據依序 recordOnce＋verify、寫結果、cleanup，依 `verdictExitCode` 退出 |
| 同檔 `unmetChecks(result)` | 案例判定與每個讓它未通過的檢查及原因 |
| [lib/verification/cpu-sampler.mts](../../../scripts/lib/verification/cpu-sampler.mts) `compileSampler(dir)`、`CpuSampler` | 以 clang 編譯 [cpu-sampler.c](../../../scripts/lib/verification/cpu-sampler.c)（沒有 Command Line Tools 時丟出 `SamplerBlockedError`）；持續讀取它每秒輸出的 `proc_pid_rusage` 計數，範圍是根程序、其子孫程序與追蹤的系統 helper（例如 VTEncoderXPCService），直到停止 |
| 同檔 `parseSample`、`intervals`、`summarize`、`percentile` | 解析 helper 的一行；逐程序的每秒 CPU、喚醒與能耗，並標出 App 程序組合的變化；計算一段範圍的平均、nearest-rank 第 95 百分位與最大值，除非預期有變化，否則捨棄有變化的區間 |
| 同檔 `CPU_BUDGET`、`judgeIdle`、`judgeSettingsOpen`、`judgeRecording`、`judgeCoverage`、`cpuBaseline`、`machineModel` | plan 049 的預算與判定（錄影門檻、編碼器回報、25% baseline 警告與 80% 取樣覆蓋）；從 cpu-baselines.json 讀本機記錄的 baseline |
| 同檔 `processRole`、`rolesFromPs`、`readRoles`、`IDLE_ROLES`、`judgeRoles`、`judgeSteadyState` | 從命令列判斷 Chromium 程序的角色；App 程序樹的角色；原生引擎各情境的待機契約；每次錄影後角色相同 |
| [measure-cpu.mts](../../../scripts/measure-cpu.mts) `launch()`、`seed()`／`restoreSettings()`、`main()` | 啟動已結束的打包 App，等啟動工作結束；只在 App 結束時寫入倒數、錄影螢幕與品質，並在沒有程序後只把這三個鍵設回原值；執行 A、R、B、C 情境，寫出 report.md／report.json，結束 App 並確認退出，以 0／1／2／130／143 結束 |

### 純量測邏輯 — scripts/lib/verification/verify.mts

[原始碼](../../../scripts/lib/verification/verify.mts)。所有數學／解析與判定集中於此，不直接 spawn 程式。

| 函式 | 契約 |
| --- | --- |
| `numberOrUndefined(text)`、`parseRatio(text)` | 字串／分數 → 有效數值，無效回 undefined |
| `pairRecordingsWithLog(text)`、`LogPairs.lookup(file)`、`normalizeRecordingPath(path)` | session record 依 run 與 session id 配對；以正規化完整路徑查檔，只有單一 session 指名同名檔時才用檔名；回報 matched／ambiguous／conflict／unknown |
| `parseAutorecordOutcome(text)` | autorecord log → saved 或 failed |
| `parseFrameTimes(csv)`、`frameStats(intervals, fps)` | PTS 解析，分區計算間隔／掉幀，不跨區間假算缺片 |
| `dropEofClosures(times, duration)` | 移除太靠近 EOF 的偵測器收尾假標記 |
| `parseBlackdetect(stderr, duration)`、`parseSilencedetect(stderr, duration)` | 解析閃光／音訊邊界並排除 EOF 假標記 |
| `parseChannelRms(stderr)` | 每聲道 RMS 字串 → dB 值 |
| `median(values)`、`syncStats(flashes, beeps, options)` | 配對標記；一律回報整體與各端點窗口的閃光／短音／配對數，至少 MIN_SYNC_PAIRS 組配對才估偏移與頭尾漂移；不能只用單點巧合當同步 |
| `measure(file, bytes, probe, intervals, extras)` | 組合長度／尺寸／fps／碼率／音訊／decode／CPU／sync 成 Measurement；能量與 sync 為會說明缺席原因的 Evidence；CPU（`CpuFigures`）來自 matrix runner |
| `fmt()`、`mbps()`、`kbps()`、`ms()` | 數值格式化，未知顯示破折號 |
| `pass(ok)`、`offsetWithinLimits(offsetMs)`、`aspectMatches(a, b)` | 判定 helper：boolean verdict、非對稱偏移範圍、長寬比容差 |
| `judge(measurement, entry, options)`、`unmeasured()`、`markerShortage()`、`energyProblems()`、`dbText()` | 對門檻逐列產出 Check；依證據狀態、呼叫端的必要證據、標記覆蓋與各聲道數值判 pass／fail／blocked／incomplete／n/a 並附原因，不臆測 pass |
| `overallVerdict(checks)`、`blocksSuccess(verdict)`、`verdictExitCode(verdicts)` | fail > blocked > incomplete > pass > n/a；會阻止執行成功的判定；程序 exit 1／2／0 |
| `describeRequested(entry, pairing)`、`formatText(file, entry, checks, pairing)` | 人可讀設定（或 metadata 缺少的原因）與終端表格 |
| `cell(text)`、`formatMarkdown(title, file, entry, checks, context)`、`resultLine(checks)` | escape 表格分隔並產 Markdown；供追加證據；結果列寫出判定名稱 |

`test-material.html` 的頁面事件、動畫迴圈與 Web Audio callback 提供持續動態畫面、閃光和短音；它不是產品視窗或正式版功能。


### 音質診斷 v2

[設計教學](audio-quality.md)說明數學、門檻與限制。

| 模組／函式 | 契約 |
| --- | --- |
| [audio-quality.mts](../../../scripts/lib/audio/audio-quality.mts): fixture, wav | 產生 v2 已知雙聲道素材並序列化 PCM16 WAV |
| 同上：fit, estimateFrequency | 含 DC 的最小平方正弦模型，以及有範圍限制的頻率搜尋；不呼叫外部程序 |
| 同上：markerOnset, energy, analyze | 辨識標記、量功率、判定格式／頻率／聲道／連續性；回傳 pass、fail 或 invalid |
| [audio-quality-tools.mts](../../../scripts/lib/audio/audio-quality-tools.mts): inspectAudio | 先檢查格式，限時解碼前 60 秒，不重取樣、不混音 |
| 同上：recordAudio | 建置並驅動開發版程式，擷取開始後播放素材，驗證完成並只清理自有子程序 |
| [audio-quality-summary.mts](../../../scripts/lib/audio/audio-quality-summary.mts): summarize | 預期／完成 run 數、結果計數、min／median／max 與缺少值數；未完成為 incomplete |
| [CLI](../../../scripts/audio-quality.mts): inspect, context, read, exitCode | 報告來源、環境快照、有限外部讀取與結束碼；頂層負責新目錄及 1–10 次重跑 |

## 簽署身分建立

[create-signing-identity.mts](../../../scripts/create-signing-identity.mts) 將身分檔建立與鑰匙圈配置分開。`createIdentity(name, output, password, days)` 驗參數與輸出位置、排他建立私人目錄、產生並核對自簽 Code Signing 身分、匯出加密 PKCS#12，回傳公開 metadata；成功移除中間檔，失敗清理新目錄。`openssl(args, password)` 以子程序環境傳密碼並隱藏敏感診斷。`main()` 解析 CLI、保留既有符合名稱的憑證，要求明確新建參數；不修改鑰匙圈。

## 發布驗證工具

[release.mts](../../../scripts/release.mts) 的 `validateTag`（等於 tag 的穩定或 pre-release 版本）、`isPrerelease` 與 `assertUnreleased` 定義發布閘門；`latestFlag` 只在沒有更新的正式版已公開時，才把正式版標為 latest。`verifyDmg` 唯讀掛載、核對封裝與簽章，`assertDmgContents` 要求可見根目錄恰為 `Applications` 與 `RecordStuff.app`，並拒絕允許的 Finder 版面檔以外的隱藏項目，以 `lstat` 確認每個都是一般檔案而非目錄或符號連結，`verifyCandidate` 比對最終 checksum／metadata；`context` 取得來源／版本／repository，`notes` 產生英文發行說明。`assertPublishedAssets` 要求 release 非 draft 且 assets 的名稱、大小與 digest 與已驗證檔案相符。`compareVersions`、`setPackageVersion`、`replaceMarked`、`renderDownloadSection` 與 `renderVerificationRecord` 是 record 步驟的純函式。CLI `main` 分派 preflight、version、candidate、verify、publish、published 與 record；只有 publish 寫入 GitHub，只有 record 寫入 repo 檔案，在重驗候選版與 tag 的 commit 後建立公開 release（latest、歷史版本或 pre-release）。`start-app.mjs --verify-app` 共用 `verifyBundle`，不需要 Keychain 私鑰。

`cleanup-release-keychain.py` 僅在 disposable GitHub-hosted runner 清理該次憑證信任與 keychain，每項命令最多等待 15 秒，逾時終止該程序群組並警告（以 root 執行的信任移除透過 `sudo -n` 終止），最後移除加密封裝暫存檔；公開憑證在其信任移除成功後才刪除，失敗時保留，讓 workflow 的第二次清理重試。
