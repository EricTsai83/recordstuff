# Verification History — December 2026

[English](history-2026-12.md) | [繁體中文](../zh-TW/verification/history-2026-12.md)

[Back to the verification index](README.md). These are historical results; use the [testing guide](../testing.md) for current policy. Raw measurements links are local only and absent from a fresh clone.

## Plan 103 closure — 2026-12-02

Plan 103 (recording one window, at the maintainer's request on 2026-11-29) closed on 2026-12-02. It was the first plan delivered by pull request: a branch from `main` for each verifiable step, implemented by Claude with a read-only Codex GPT-6.1 Sol review (at most two passes), filed and watched through CI, merged by the agent when low or medium risk and with the maintainer's approval when high. The durable design is in [window recording](../system-design/recording.md#window-recording), the [Recording Studio](../system-design/desktop.md#recording-studio) and the [design decisions](../system-design/decisions.md); this record keeps the decisions, the steps, the evidence and what stayed unverified.

- **Decisions.**
  - D1: one window on macOS and Windows; tab recording, web-content cropping and a browser extension rejected.
  - D2: no window list in the tray. The idle menu has `Start recording: <source>`, `Record another window…` and `Record screen ▸`.
  - D3: picking by click over a transparent overlay per display, with the browser hint and Esc to cancel. Amended on 2026-12-01 after the step 8 round, from rendered options: the window under the pointer has a rounded, glowing outline (the glow taken off on 2026-12-02) and a card at its centre, as macOS's own picker has; only its `Record this window` button picks. Amended again on 2026-12-02, after the maintainer's own test: a click anywhere on the window picks it, the card included; the card says `Click to record` and has no button.
  - D4: the Studio's grid with search, covered windows included. Amended on 2026-12-02: three cards across in a menu 36rem wide (two, then one, in a narrower window); a list and two large columns were rejected.
  - D5: a remembered window is matched by app and title. One match is used; none or several opens picking.
  - D6: the countdown brings the window forward and puts the digit at its top-right.
  - D7: no outline of our own while recording, and no setting for one.
  - D8: Windows keeps the system's yellow border.
  - D9: while recording, the tray's first line names the window and the time.
  - D10: clicking that line activates the app on macOS (no Accessibility permission); on Windows the session restores and raises the window.
  - D11: a minimized window keeps recording a frozen frame, with no notification.
  - D12: a closed window stops, saves and notifies.
  - D13: a resized window is scaled and letterboxed into a fixed output size.
  - D14: all system sound by default, `Record only this app's sound` as an option.
  - D15: Hide menu bar, Dock and desktop do not apply to windows.
  - D16: window recordings keep one camera position of their own, under the key `window`.
  - D17: the file name is the template's name, a space and the app's name.
  - D18: only windows on screen are offered; a window minimized to the Dock is not listed.
  - D19: a remembered window that is minimized counts as not found.
  - D20: a window minimized or closed before the first picture cancels the start, with the notification `Window minimized or closed — recording not started` and nothing in failures. Amended on 2026-12-01: during the countdown, the start ends as soon as the window is minimized, hidden or closed.
- **Step 0 (2026-11-30, M1 Pro, macOS 26.6.2).** ScreenCaptureKit lists about 350 windows in 80 ms, mostly helpers, so the list is filtered by layer, size, title and owner. The front-to-back order comes from `CGWindowListCopyWindowInfo`. A thumbnail takes about 0.3 s a window. A minimized or closed window both give one `suspended` frame. A resized window is placed at the top-left, so the engine centres it. An app can be brought forward only by main, right after the person's click. The architect pass chose one `source` setting with a migration. A TLA+ statechart found two broken rules, which D18–D20 answer.
- **Steps and pull requests.**
  - 1, the engine's closed-window stop and `window_unavailable`: [#20](https://github.com/EricTsai83/recordstuff/pull/20) (`274eedef`).
  - 2, the source in settings and matching a remembered window: [#21](https://github.com/EricTsai83/recordstuff/pull/21) (`0438656b`).
  - 3, the engine's window list ([#24](https://github.com/EricTsai83/recordstuff/pull/24), `f9052023`) and the picking overlay ([#26](https://github.com/EricTsai83/recordstuff/pull/26), `0810b86e`).
  - 4a, the tray and the single start path: [#27](https://github.com/EricTsai83/recordstuff/pull/27) (`9b1c3415`).
  - 4b, the engine's thumbnails ([#28](https://github.com/EricTsai83/recordstuff/pull/28), `e4f72222`) and the Studio's Window grid with search, the sound switch and a window's Live preview ([#29](https://github.com/EricTsai83/recordstuff/pull/29), `4775f0b9`).
  - 4c, Recording settings naming the window: [#30](https://github.com/EricTsai83/recordstuff/pull/30) (`3eb51a35`).
  - 5, bringing the window forward and the digit at its corner ([#31](https://github.com/EricTsai83/recordstuff/pull/31), `1f636d19`); the file name, the closed and not-started notifications ([#32](https://github.com/EricTsai83/recordstuff/pull/32), `a2b70d08`); the camera's window position ([#33](https://github.com/EricTsai83/recordstuff/pull/33), `dc42bf5e`).
  - 6, the interrogate pass's fixes in main ([#35](https://github.com/EricTsai83/recordstuff/pull/35), `e30fd51b`) and in the engine ([#36](https://github.com/EricTsai83/recordstuff/pull/36), `8e20824a`).
  - 7, documentation in both languages: [#34](https://github.com/EricTsai83/recordstuff/pull/34) (`5a22f5ab`).
  - After the step 8 round: the countdown ending at once and `setup:worktree` fetching Electron ([#37](https://github.com/EricTsai83/recordstuff/pull/37), `2846490f`); the picker's card ([#38](https://github.com/EricTsai83/recordstuff/pull/38), `ba2a462f`); the grid's three columns ([#39](https://github.com/EricTsai83/recordstuff/pull/39), `bea69d5a`).
  - #27, #29, #31, #32, #33 and #36 were high risk and merged after the maintainer's approval; the rest were merged by the agent. After each merge, `main`'s push run was followed to the end.
- **Desktop rounds.** All on the M1 Pro (macOS 26.6.2, a 1920×1080 main display and a portrait second display), each after the maintainer's 「好了」, with settings restored byte for byte and the installed app relaunched afterwards.
  - **4a (2026-12-01):** `pnpm acceptance:tray` passed 10 cases; one was not run (stale start, which macOS usually serves first). Passed:
    - picking a window from `Record another window…`, an 800×600 track holding only that window;
    - the first line `錄影中：文字編輯 — 未命名3 · 00:17` bringing TextEdit in front of Finder;
    - the shortcut recording the remembered window without picking.
    The first listing of a newly signed build raised macOS's private window picker prompt, and picking showed nothing until it was answered.
  - **Step 8 (2026-12-01):** Passed:
    - real thumbnails in the Studio, a covered TextEdit window pictured whole;
    - the window brought forward and the digit at its top-right;
    - a covered window recorded whole, odd sizes filling the frame, no digit, overlay or other window in the frames;
    - minimize and restore while recording with no warning;
    - a remembered window missing opening picking;
    - the tray's first line.
    Found: the countdown left the digit until it ran out when the window was minimized (D20 amended, #37); the grid was one card wide (#39); a fresh worktree lacked Electron (#37). TextEdit only orders a closed document's window out, so its close is told about 35–40 s later, recording the last picture meanwhile. This is documented as a known limit, since telling it from a minimized window needs the Accessibility permission the plan declined.
  - **#38 (2026-12-02):** the card's outline, title, app, button and Esc hint all passed. A click on the card away from the button picked nothing, and the button picked. Minimizing during the countdown cancelled about 0.3 s in, with the notification and no file. A full recording held no overlay, and Esc cancelled.
  - **Final round (2026-12-02):** Passed:
    - the card on the portrait display;
    - moving across displays (the card and outline follow, the old ones go);
    - the tab hint over Chrome;
    - the Studio's grid with real thumbnails three across (171px cards, 11 windows);
    - `沒有符合的視窗。` for a search with no match.
  - **App sound and camera (2026-12-02):**
    - `Record only this app's sound`, with QuickTime Player's window playing 440 Hz while `afplay` played 1000 Hz: the recording held only the 440 Hz tone. Its level equalled the tone file's (−39.1 dBFS), with 1000 Hz about 117 dB below it and the other apps' sound absent. With the switch off, both tones were within 0.5 dB of each other.
    - The camera with Continuity Camera, the displays' positions set to the bottom-left for the test: a window recording's description (`udta/rsed`) placed the bubble at the default top-right (0.97, 0.05). After Shift+arrow keys in the Studio's preview, settings gained `window` at (1, 1), the displays' positions unchanged, and the next recording placed the bubble at (1, 1).
- **Checks.**
  - Each pull request listed its checks on its final revision: focused `pnpm test:scope` scopes, the whole unit suite where shared code changed, `pnpm check` for steps 2 and 3, the native tests and clippy for both targets where the engine changed, and `git diff --check`.
  - CI passed on every pull request's last head and on each merge's push run.
  - Windows was checked by CI only, including the live window recording.
- **Review.**
  - Codex GPT-6.1 Sol reviewed every implementation step, read only, in one or two passes, and each finding was fixed or answered in its pull request.
  - Step 6's interrogate pass ran three adversaries (Fable, Opus and the session's model). Each finding was re-run to confirm it; 11 held after removing duplicates and were fixed in #35 and #36. They included listings ending each other, a window gone during the countdown, a close right after the start, and odd sizes shrunk by a pixel.
- **Observations from the final rounds, left for the maintainer.**
  - The Studio's grid is listed as the Studio comes into sight, by Search again and after a recording, as designed, not when its menu reopens. A window closed meanwhile stays listed, and a new one is missing until Search again.
  - In a Studio window 684px tall, after a wide window (600×135) was chosen, the preview shrank and the Window menu opened above the source row, clipped at the window's top, with Search again and `Record only this app's sound` reachable only by scrolling. The maintainer saw it too; fixed on 2026-12-02.
- **Not verified.**
  - On Windows hardware: the picker, the tray, the yellow border, raising a window, and a window's camera and sound.
  - macOS 13's thumbnails (`CGWindowListCreateImage`).
  - On hardware: resizing during a recording (letterbox), two windows matching a remembered one, a display unplugged while a window records, and a Space switch or full screen during a countdown, which also suspends the stream and would now cancel.
  - Whether the private window picker prompt returns after every new signature.
