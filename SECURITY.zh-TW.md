# 安全政策

[English](SECURITY.md) | [繁體中文](SECURITY.zh-TW.md)

RecordStuff 會錄下螢幕、聲音與相機，所以一個漏洞就可能讓私人內容外流。謝謝你謹慎回報。

## 回報漏洞

不要把細節寫在公開的 issue、pull request 或 discussion。請打開 repository 的 [Security 分頁](https://github.com/EricTsai83/recordstuff/security)，選 **Report a vulnerability**；只有你、維護者和維護者邀請的人看得到這份回報。如果沒有那個按鈕，請開一個 issue，只說你有安全問題要回報、需要私下聯絡的方式。

請說明攻擊者能做到什麼、重現步驟、App 版本與作業系統版本。附上錄影、截圖和 log 前，先移除私人內容：log 裡有檔案路徑。

RecordStuff 只有一個人維護，所以不保證回覆時間。修正會隨新版本發布；你願意的話，發布說明會寫上你的名字。

## 支援的版本

只有[最新版本](https://github.com/EricTsai83/recordstuff/releases/latest)會收到安全修正。

## 已知的事

- macOS 版是自簽、沒有經過 Apple 公證，Windows 安裝程式沒有簽署，所以兩個系統第一次開啟前都會警告。請用該版本的 `SHA256SUMS` 核對下載的檔案。
- 錄影檔和設定是你使用者帳號裡的一般檔案，沒有加密。
