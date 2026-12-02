# 103 — Recording one window

[English](103-window-recording.md) | [繁體中文](103-window-recording.zh-TW.md)

Status: in progress. Steps 0–3 done (step 3 merged on 2026-12-01); step 4a (the menu bar and the start path) merged on 2026-12-01; step 4b-1 (the engine's window thumbnails) merged on 2026-12-01; step 4b-2 (the Studio's window grid) merged on 2026-12-01; step 4c (Recording settings) merged on 2026-12-01; step 5a (bringing the window forward and the digit at its top-right) merged on 2026-12-01; steps 4 and 5 merged on 2026-12-01; step 6 (interrogate) under way; step 7 (documentation) in its pull request. Step 8, the desktop round, waits for the maintainer at the Mac. Decisions D1–D17 were made with the maintainer on 2026-11-29, D18–D20 on 2026-11-30 (D4 amended). Created: 2026-11-29 at the maintainer's request, from the question of how a person could record one window instead of the whole screen. The design was settled on a throwaway clickable prototype (not kept in the repository). Hard dependencies: none open. It builds on the closed 076 (the native engine and its window source), 040 and 045 (the countdown digit), 074, 075 and 101 (the inputs and the Recording Studio), 089 (display requests) and 099 (system UI and the cropped display). Execute in order under the [plan index](README.md). Step 0's findings, the data shapes and the recording flow below were settled on 2026-11-30.

## The problem today

RecordStuff records a whole display: the primary one or one chosen in Recording settings or the Studio. A person who wants only one app on screen (a browser walkthrough, an editor, a design tool) records everything else too: notifications, other windows, the desktop. The only way out today is cropping afterwards.

The goal: pick a window, record only that window, wherever it moves and even while other windows cover it.

## What the engine already does

- `core::Source::Window(u64)` exists on both platforms ([core](../native/capture/src/core/mod.rs)): on macOS a ScreenCaptureKit `SCContentFilter` with `initWithDesktopIndependentWindow` ([content.rs](../native/capture/src/mac/content.rs)), on Windows `CreateForWindow` on the HWND ([capture.rs](../native/capture/src/win/capture.rs)). Each platform's live test records a window, and Windows CI runs it.
- The engine's comment says the pickers were left to a later plan; main reaches the source only through the development switch `RECORDSTUFF_CAPTURE_SOURCE=window:<id>` ([native-host-process.ts](../src/main/recording/native-host-process.ts)).
- `SystemAudio::Apps(pids)` records only chosen processes' sound (with their children on Windows), also unused by main.
- On Windows, a closed capture item already ends the session, but as a **failure** (`what was being captured went away`); `SetIsBorderRequired(false)` turns off the system's yellow border for every source.

Missing: listing windows, choosing one, remembering the choice, the countdown and tray around it, and the window's life during a recording (closed, minimized, resized).

## What the industry does

Checked on 2026-11-29 against the products' own documentation and forums:

- **Desktop recorders** (Screen Studio, CleanShot X, QuickTime, OBS) record a window at most; a browser tab is a window only once dragged out. Screen Studio and CleanShot X pick a window by clicking it.
- **Tab recording** exists only in browser-extension products (Loom's Chrome extension, Screencastify, Vidyard), through Chrome's own tab capture, with limits: Chromium only, no dropdowns or context menus (Loom), 1080p at most (Vidyard). Loom ships it beside a separate desktop app.
- **Indicators.** OBS draws nothing on the captured window; its own preview shows what is recorded, and it asks Windows to drop the yellow border (`IsBorderRequired`). macOS 15.1 and later show a purple screen-recording indicator in the menu bar, without naming the window.
- **Minimized windows.** ScreenCaptureKit pauses a window's stream while it is minimized and resumes on restore (WWDC22, *Meet ScreenCaptureKit*); OBS keeps recording through it. No product found stops recording on minimize.

## Design

**Choosing**

- **The tray lists no windows.** Idle, it shows `Start recording: <source>` (the source named: `Chrome — Product spec` or the display's name), `Record another window…` (opens picking), and `Record screen ▸` (the displays). A chosen window that cannot be found makes `Start recording` open picking instead of recording something else.
- **Picking by click.** A transparent overlay on every display: the window under the pointer gets a red outline and a label (app, title, `Click to start`); a click starts the countdown, Esc cancels. Over a browser the label adds `To record one tab, drag it out into its own window`. RecordStuff's own windows are never offered.
- **The Recording Studio** keeps its Screen picker and adds Window: a grid of thumbnails with search, including covered windows but not windows minimized to the Dock (D18), and the `Record only this app's sound` switch. It is the way to choose a window that cannot be clicked because it is covered.
- **Remembering.** The choice is saved as the app (bundle ID on macOS, executable path on Windows) and the window's title. At the next start, the window from this run is used if it still exists; otherwise one window matching app and title is used; none or several opens picking. A remembered window that is minimized counts as not found (D19).

**Recording**

- **Countdown.** The window is brought to the front first, then the digit appears at the window's top-right, digit only, as on a display (040), kept inside the display's work area.
- **No outline of our own** at any time. macOS shows its purple indicator; on Windows the system's yellow border is **kept** for window recordings (`IsBorderRequired` left on); display recordings keep today's behavior.
- **Tray while recording.** The first line reads `Recording: Chrome — Product spec · 03:12` (the time when the menu opened). Clicking it brings the recorded window to the front: on macOS by activating its app (no new permission; usually that window, not always, and a minimized window is not restored), on Windows by restoring and raising the HWND.
- **Minimized.** Recording continues: the last frame repeats, sound continues, no notification; the picture moves again on restore. The recording's health must not count those seconds as dropped frames.
- **Closed.** The recording stops and is saved as a normal stop, not a failure, with the notification `Window closed — recording saved`.
- **Resized.** The output keeps the size at the start; the content is scaled to fit and letterboxed.
- **Sound.** All system sound by default (as today); `Record only this app's sound` uses `SystemAudio::Apps` with the window's process.
- **What does not apply.** Hide menu bar, Hide Dock and Hide desktop icons and widgets (099) apply to displays only and are shown as not applying. The camera bubble keeps one position for window recordings, separate from the displays' positions.

## Rejected alternatives

- **A window list in the tray** (grouped by app or flat). Native menus have no thumbnails and no hover highlight, so windows with the same title cannot be told apart; the maintainer chose the click picker.
- **Recording a browser tab** through a browser extension: a second product per browser (Chromium only, store review), with the limits above. Revisit as its own plan only if switching tabs during a recording becomes a main use.
- **Recording only a browser's web content** (cutting the toolbar and tabs): needs macOS's Accessibility permission to find the content area, follows the active tab anyway, and no desktop recorder found does it.
- **An outline around the recorded window** during the recording, or a setting for one: it gets in the way, and the system's own indicators cover it.
- **Accessibility permission to raise the exact window** from the tray: one more permission for a rare case.
- **Stopping on minimize**, or a notification for it: minimizing is the person's own act.

## Decisions

Made with the maintainer on 2026-11-29 (D1–D17; D17 proposed by the agent and accepted the same day):

- **D1 — scope:** one window, macOS and Windows. No tab recording, no web-content cropping, no browser extension.
- **D2 — tray:** no window list; `Start recording: <source>`, `Record another window…`, `Record screen ▸`.
- **D3 (amended 2026-12-01, after the step 8 round):** the label became a card at the window's centre with a `Record this window` button, as macOS's own picker does, and the outline rounded with a glow; only the button picks. The maintainer chose it from rendered options, after looking at Google Meet's and macOS's pickers.
- **D3 — picking:** outline and label (the agent's recommendation over dimming the rest or a toolbar), the browser hint, Esc to cancel.
- **D4 — the Studio's window grid** with search, covered windows included. Minimized windows were included on 2026-11-29 and left out on 2026-11-30 (D18).
- **D4 (amended 2026-12-02, after the step 8 round):** the grid is three cards across in a menu 36rem wide (two, then one, in a narrower window), so six windows, Search again and `Record only this app's sound` show at once in the default window; the menu had been one card wide, as the popover's own width outweighed the grid's. The maintainer chose it from rendered options over two large cards across (macOS's style, which pushed the switch below the scroll) and a list.
- **D5 — remembering:** app and title; one match is used, none or several opens picking.
- **D6 — countdown:** window brought forward, digit at its top-right, no outline.
- **D7 — no outline of our own** during a recording, and no setting for one.
- **D8 — Windows keeps the system's yellow border** for window recordings.
- **D9 — the tray's first line while recording** names the window and the time.
- **D10 — clicking it activates the app** on macOS (no Accessibility permission); on Windows the window itself is restored and raised.
- **D11 — minimized:** keep recording, frozen frame, no notification.
- **D12 — closed:** stop, save, notify.
- **D13 — resized:** fixed output size, scaled and letterboxed.
- **D14 — sound:** all by default; `Record only this app's sound` as an option.
- **D15 — Hide menu bar, Dock and desktop** do not apply to windows.
- **D16 — one camera position** for window recordings.
- **D17 — file name:** a window recording's name is the name the file name template gives (Recording settings; `{date} {time}` by default), followed by a space and the app's name, for example `2026-11-29 15-42-11 Chrome.mp4`, so it can be told apart later. Characters a file name cannot hold are dropped from the app's name, and the name is cut to stay within the template's length limits. Display recordings are named as today. Rejected: window recordings named exactly as display recordings.

Made with the maintainer on 2026-11-30, from step 0 and the statechart below:

- **D18 — only windows on screen are offered**, by the click picker and the Studio's grid alike; a window minimized to the Dock is not listed. macOS gives a minimized window no picture and cannot restore it without the Accessibility permission, so it could not be recorded; Cap lists only windows on screen too. Rejected: listing it and asking to restore it at the start, recording black until it is restored, and asking for the Accessibility permission.
- **D19 — a remembered window that is minimized counts as not found**: `Start recording` opens picking, as when it is missing. No notice of its own.
- **D20 (amended 2026-12-01, after the step 8 round):** during the countdown the start ends at once when the window is minimized, hidden or closed, rather than when the countdown runs out with the digit left where the window was; the maintainer's choice.
- **D20 — a window minimized or closed before the recording has its first picture** (during the countdown or while the engine starts) cancels the start with the notification `Window minimized or closed — recording not started`; no file, nothing in failures. Rejected: telling it as a failure, which the code did before.

## Step 0 findings

On the M1 Pro, macOS 26.6.2, 2026-11-30 (the spike outside the repository; the maintainer's 「好了」 for each desktop round):

- **Listing.** ScreenCaptureKit lists about 350 windows in 80 ms, most of them helpers (64×64 text input windows, hidden 500×500 ones), so the picker filters by layer, size, title and owner; the front-to-back order comes from `CGWindowListCopyWindowInfo` (40 ms). A minimized window is listed off screen; `kCGWindowListOptionIncludingWindow` leaves it out, `CGWindowListCreateDescriptionFromArray` keeps it.
- **Thumbnails.** `SCScreenshotManager` (macOS 14+) takes about 0.3 s a window and is no faster concurrently (a dozen in 3.5–5 s), so the grid fills in one at a time. One frame of a stream (the macOS 13 way) takes 70 ms for a window on screen and gets nothing for one off screen. Unverified on macOS 13 hardware.
- **A window's stream.** Covered: recorded. Moved to another display or retitled: recorded. Minimized, its app hidden, or entering and leaving full screen: one `suspended` frame, then nothing until it is back, while its sound goes on. Closed: one `suspended` frame and no error, the stream staying alive, exactly as minimized; a window whose app quits ends the stream with `SCStreamErrorNoCaptureSource` (-3815). Resized: the picture is scaled in proportion into the configured size but placed at its top-left, with or without `scalesToFit` and `preservesAspectRatio`.
- **A process listing windows** needs a window server connection first (the engine's `CGMainDisplayID` call), or CoreGraphics aborts it.
- **Bringing an app forward.** From a background process, `NSRunningApplication.activate` returns true and does nothing (macOS 14's cooperative activation). From a menu bar app right after the person's click on its menu, all four ways tried worked (`activate`, `activate(options:)`, `NSWorkspace.openApplication`, `yieldActivation` then `activate`), so D10 is done by main on the tray's click, not by the capture process.

## Data shapes (architect)

Two shapes were sketched on 2026-11-30; the first was chosen, since each piece of state has one owner and every start goes one way:

- **Chosen.** Settings hold one source, `{ kind: "primary" } | { kind: "display", id, label } | { kind: "window", app: { id, name }, title }`, replacing `display` in a settings version that migrates it. The window of this run (its id) is held only in memory by main's source resolver, which turns the setting into a display, a window, or "pick one" for every start (tray, shortcut, Studio). The engine lists windows (`id, pid, app id, name and path, title, frame, front-to-back order`, on-screen only) for main to hit-test and match; `NativeStart` carries `window: { id, pid }` and `systemAudio: false | "app"`; the engine tells `sourceClosed` while recording and `window_unavailable` before.
- **Rejected.** A separate `window` setting beside `display`, matched by app and title inside the engine at its start: two settings with a rule between them, matching written twice (the Studio needs the list anyway), and "none or several" known only after the countdown.

## Recording flow (statechart)

A TLA+ model of the start and the window's life (the statechart skill, 2026-11-30) found two broken rules in the design as planned: a window closed during the countdown or the engine's start showed as a failure (D20 answers it), and a window minimized before the recording's first picture left a file with no picture, which the stall guard failed after 30 seconds (D18, D19, and the engine's start waiting for the first picture with `window_unavailable` answer it). With them every rule holds: a closed window never fails, minimized seconds never fail, the picker and digit are never recorded, every end has its reason. Each path is a test in the step that implements it (the engine's in step 1, main's in steps 2 and 5).

## Steps

0. **Confirm the engine on macOS** before any UI, with the development switch and a spike where needed; stop and report anything that fails:
   - what ScreenCaptureKit delivers when the window is minimized, restored, resized, moved to another display, entered into full screen, and closed (which callback, which error);
   - output size and letterboxing on resize (`SCStreamConfiguration`'s scaling and aspect options available on macOS 13);
   - the window list for the picker: frames in global coordinates, front-to-back order, layer, owning app and process, minimized state, and RecordStuff's own windows filtered;
   - thumbnails on macOS 13 and 14+ (`SCScreenshotManager` from 14, one frame of a stream on 13) and their cost for a dozen windows;
   - activating an app from the process that can do it.
   Before code, use the [`architect`](../.agents/skills/architect/SKILL.md) skill for the data shapes (the source in settings, the engine's window list, the start message) and the [`statechart`](../.agents/skills/statechart/SKILL.md) skill for the recording states with the window's events (picking, countdown, minimized, closed, cancelled, quit, sleep).
1. **Engine:** a closed window ends the session as a stop on both platforms (`sourceClosed`); a window closed or showing no picture at the start is `window_unavailable`; minimized gaps not counted as lost; resize scaled into the fixed output, centered (the macOS destination rectangle, the Windows video processor's target rectangle); the yellow border kept for windows on Windows. Unit and live tests on both platforms. Listing windows and thumbnails moved to step 3, with the picker that is their first user; bringing a window or app forward moved to step 4, since main does it (step 0).
2. **Settings and protocol:** the source in settings (display or window, the app and title), a settings version with the migration from today's display choice; `NativeStart` carries the window and the sound choice; matching a remembered window; listings never while a session runs, as device listings ([device-lists.ts](../src/main/app/device-lists.ts)).
3. **Picking overlay**, in two pull requests (2026-12-01): first the engine's window list (napi, both platforms; the windows on screen, front to back, without helpers) through the capture host to main, never while recording; then one transparent window per display, hit-testing on the listed windows, the outline and label, the browser hint, Esc and focus handling, never captured, with the source resolver wired to the list. Thumbnails move to step 4 with the Studio's grid, the first thing to show them, as listing windows moved here in step 1.
4. **Tray, Studio and Recording settings**, in three pull requests (the maintainer's choice, 2026-12-01), each with its strings in English and Traditional Chinese:
   - **4a, the menu bar and the start path:** every start from idle (the shortcut, the left click, the menu, the Studio's Start) asks the source resolver through one start path, which records a display at once, the window found, or opens picking (the shortcut cancels picking, as it cancels a countdown); the idle items (D2) and, while a window records, the first line (D9) that brings its app forward on macOS (D10). On Windows that line names the window but cannot be chosen yet: raising a window needs the engine, which step 5's countdown needs too, so both move there.
   - **4b, the Studio**, in two pull requests (2026-12-01), as step 3 was:
     - **4b-1, the engine's window thumbnails** (napi, both platforms) through a process of their own to main, one at a time and never while recording. macOS 14 and later uses ScreenCaptureKit's screenshot, so a covered window is pictured; macOS 13 uses the window server's picture (`CGWindowListCreateImage`), where a covered window shows what covers it. Windows uses `PrintWindow` with `PW_RENDERFULLCONTENT`.
     - **4b-2, the Window grid** with those thumbnails, search and the sound switch, and the Live preview prepared for a window. The Studio gains a Window picker beside Screen; exactly one of them reads On. The grid is listed as the Studio comes into sight, by Search again, and after a recording while the Studio is in sight. A Live preview of a window starts once the source resolver finds it on screen, and Start takes it only for the same window.
   - **4c, Recording settings:** the system UI switches shown as not applying to a window (kept as stored, disabled with why, in Recording settings and under the Studio's Screen picker), and the Screen row naming the window recorded, no display checked, any display chosen switching back.
5. **Countdown and the window's life**, in three pull requests (2026-12-01): **5a** brings the window forward once the start is prepared (macOS activating its app, Windows restoring and raising the window through the session's process, which the menu bar's first line then uses too: D10) and puts the digit at the window's top-right, sized for its display and kept inside its work area; **5b** the closed-window stop told by the saved notification (`Window closed — recording saved as <file>`, D12), the start cancelled for a window minimized or closed told by a notification (D20), and the file name with the app's name (D17); **5c** the camera position for windows (D16): one place under the key `window` in the camera layout's positions, the default until the Studio's preview sets it while a window is the source, never a display's. Minimized and resize behavior is the engine's, done in step 1.
6. **Review:** an [`interrogate`](../.agents/skills/interrogate/SKILL.md) pass over the change before the desktop round; fix what it proves.
7. **Documentation:** README (both languages), the website, [recording](../docs/system-design/recording.md), [desktop](../docs/system-design/desktop.md) and [decisions](../docs/system-design/decisions.md), in both languages.
8. **Desktop round** after the maintainer's “好了”, on the M1 Pro: picking by click (outline, label, browser hint, Esc); the Studio's grid with a covered window and no minimized one; countdown placement; a recording of a covered window; minimize and restore mid-recording (frozen frame, no notification, no dropped-frame health warning); resize (letterbox); close (saved, notified, not in failures); the tray's first line bringing the app forward; `Record only this app's sound` (a tone from another app absent); a remembered window found, missing and duplicated; the overlay and digit absent from the frames.
9. **Closure** under the plan index.

## Verification

Focused scopes for recording, tray, Studio, recording settings and countdown ([testing policy](../docs/testing.md#select-tests-from-behavior)); `pnpm check`, since capture, the protocol and the file lifecycle change; the native tests of both platforms; the desktop round of step 8. Windows: CI only (build, tests and the live window recording); the picker, the tray and the yellow border on Windows remain unverified on hardware.

## Execution and closure contract

Follow the [plan index](README.md) for order, decision points, desktop handoff and closure. A failure in step 0 pauses the plan for the maintainer. Each step from step 1 on is delivered as its own pull request from `main` under the [plan rules](RULES.md#planning-and-delivery-workflow), merged by the agent when low or medium risk and by the maintainer's approval when high ([AGENTS.md](../AGENTS.md#plans-skills-and-delivery), 2026-12-01); step 0's findings go into the first one. No release is part of this plan unless requested.
