/**
 * The copy several pages share. Sentences that belong to one section live in its
 * component (HowItWorks, InstallFlow, SpecsBand, pages/*, HelpContent, …), so a
 * changed product fact (a shortcut, a menu name) is searched for across
 * src/components/ as well. Facts are limited to what README.md,
 * resources/INSTALL.md, docs/system-design/desktop.md and the verification
 * record already state; nothing promises notarization, warning-free launch,
 * automatic updates or platforms that were never verified. Windows is offered
 * only together with the statement that it was never verified on hardware.
 */

import { LAST_MACOS_ONLY_VERSION } from "../../../scripts/lib/release/release-manifest.mts";

export const SITE_NAME = "RecordStuff";

export const meta = {
  title: "RecordStuff — Record it. Trim it. Share it.",
  description:
    "A free, open-source macOS menu bar app that records your screen and its sound, with your microphone and camera if you want them, to a plain MP4. Cut out what you don't need without touching the original. No account; files stay on your Mac.",
  ogImageAlt: "A low-poly Mac desktop with a campsite at night; in the menu bar the RecordStuff icon is a filled dot with REC beside it, meaning a recording is in progress.",
} as const;

export const hero = {
  title: "Record it. Trim it. Share it.",
  /** Under the headline: what the app is, for a visitor who has never heard of it, on one line on a desktop: free, open
      source, records and trims, on either platform (the maintainer's wording brief, 2026-12-05). */
  lede: "A free, open-source screen recorder with trimming built in.",
  /** The lede for a Windows visitor, shown with the Windows button (the same words since the lede names no platform). */
  ledeWindows: "A free, open-source screen recorder with trimming built in.",
  primaryCta: "Download for macOS",
  /** Replaces the macOS button for Windows visitors, only while the release carries the installer. */
  windowsCta: "Download for Windows",
  windowsNote: "not verified on Windows hardware",
  /** Under the version line: the other platform, for a wrong guess or another computer. */
  otherWindows: "Also available for Windows",
  otherMac: "Also available for macOS",
  secondaryCta: "View source on GitHub",
  /** The demo loops for as long as the page is open; this control stops it (WCAG 2.2.2). */
  pauseScene: "Pause animation",
  playScene: "Play animation",
} as const;

export const notFound = {
  title: "Page not found",
  description: "This page doesn't exist or has moved.",
  links: [
    { href: "/", label: "Home" },
    { href: "/download", label: "Download RecordStuff" },
    { href: "/help", label: "Help" },
  ],
} as const;

export interface Feature {
  title: string;
  body: string;
}

export const features: Feature[] = [
  { title: "Your files stay yours", body: "Plain MP4s in Movies → RecordStuff, or any folder you pick." },
  // Says what the safeguards are without promising more (docs/system-design/recording.md): after a crash the complete
  // fragments written so far can be recovered (the last seconds, or a take that crashed before its first fragment, can
  // be lost), and a camera or microphone that drops out lets the recording go on. Not "any problem" and not "nothing is
  // lost" (review, 2026-12-05).
  { title: "Safe when things go wrong", body: "Recover what was saved after a crash. A lost mic or camera won't stop it." },
  { title: "English and 繁體中文", body: "Switch any time, even while recording." },
];

export interface Step {
  title: string;
  body: string;
}

export const installSteps: Step[] = [
  { title: "Open the DMG and drag RecordStuff onto Applications", body: "Then eject the DMG." },
  {
    title: "Open RecordStuff from Applications",
    body: "If macOS blocks it, see ‘App blocked by macOS?’ above.",
  },
  {
    title: "Allow Screen & System Audio Recording",
    body: "Follow the app's prompt to System Settings → Privacy & Security, allow RecordStuff, then choose Quit & Reopen. Allow the system audio prompt too if one appears.",
  },
  {
    title: "Record from the menu bar",
    body: "Click the icon and choose Start recording, or press ⇧⌘1. Stop the same way.",
  },
];

export const updateSteps: Step[] = [
  { title: "Quit RecordStuff from its menu bar icon", body: "" },
  {
    title: "Download the new DMG",
    body: "Optionally check it with `shasum -a 256` against the release's SHA256SUMS.",
  },
  {
    title: "Drag RecordStuff onto Applications and choose Replace",
    body: "Settings are kept, and macOS normally keeps the recording permission. If it asks again, allow it and relaunch.",
  },
  { title: "Open the updated app", body: "If macOS blocks it, see ‘App blocked by macOS?’ above." },
];

export const removeSteps: Step[] = [
  { title: "Quit RecordStuff from its menu bar icon", body: "" },
  {
    title: "Drag RecordStuff from Applications to the Trash",
    body: "There is no uninstaller or background service. Your data stays where it is, unless you first choose Troubleshooting → Diagnostics and cleanup → Clear and quit… in RecordStuff, which removes everything but recordings:",
  },
];

export const retainedData = [
  { data: "Recordings", location: "Movies → RecordStuff, or the folder you chose" },
  { data: "Settings", location: "~/Library/Application Support/recordstuff" },
  { data: "Logs", location: "~/Library/Logs/recordstuff" },
] as const;

/** CI-checked, never run on Windows hardware: shown wherever the Windows installer is offered. */
export const windowsBoundary =
  "CI checks that the installer installs and uninstalls; screen capture, system audio, notifications and the tray have not been tested on Windows hardware.";

/** Shown while the published release predates Windows. */
export const windowsUpcoming = `Windows x64 installers are published on GitHub Releases starting with the first release after ${LAST_MACOS_ONLY_VERSION}.`;

export const windowsSmartScreen =
  "The installer is unsigned, so SmartScreen may warn: choose More info → Run anyway.";

export const windowsInstallSteps: Step[] = [
  {
    title: "Run the installer",
    body: "It installs for your account only, with no administrator prompt, and adds a Start-menu shortcut.",
  },
  {
    title: "If SmartScreen appears, choose More info → Run anyway",
    body: "Only for an installer from the RecordStuff release. Managed PCs may block this.",
  },
  {
    title: "Record from the system tray",
    body: "Click the icon and choose Start recording, or press Ctrl+Shift+1. Recordings go to Videos → RecordStuff.",
  },
];

export const windowsUpdateSteps: Step[] = [
  { title: "Quit RecordStuff from its tray icon", body: "" },
  {
    title: "Run the new installer",
    body: "Optionally check it with `Get-FileHash` against the release's SHA256SUMS. Settings and recordings are kept.",
  },
];

export const windowsRemoveSteps: Step[] = [
  { title: "Quit RecordStuff from its tray icon", body: "" },
  {
    title: "Uninstall it in Settings → Apps → Installed apps",
    body: "Your data stays where it is:",
  },
];

/** Where the Windows build keeps its data: Electron's standard locations for this app. */
export const windowsRetainedData = [
  { data: "Recordings", location: "Videos\\RecordStuff, or the folder you chose" },
  { data: "Settings", location: "%APPDATA%\\recordstuff" },
  { data: "Logs", location: "%APPDATA%\\recordstuff\\logs" },
] as const;

/** RecordStuff's Recording and General tabs, in the app's order (src/main/settings/settings-model.ts). */
export const settings = [
  { tab: "Recording", setting: "Screen", options: "Primary or a connected display, or a window chosen by click or in the Recording Studio", fallback: "Primary" },
  { tab: "Recording", setting: "Hide menu bar", options: "On / Off; leaves the menu bar and its icons out of recordings, and the strip it keeps at the top", fallback: "Off" },
  { tab: "Recording", setting: "Hide Dock", options: "On / Off; leaves the Dock out of recordings, and its strip when it stays on screen", fallback: "Off" },
  { tab: "Recording", setting: "Hide desktop icons and widgets", options: "On / Off; leaves desktop icons and widgets out of recordings", fallback: "Off" },
  { tab: "Recording", setting: "Output folder", options: "Any folder", fallback: "Movies → RecordStuff" },
  { tab: "Recording", setting: "File name format", options: "A pattern of {date}, {time} and other placeholders", fallback: "{date} {time}" },
  { tab: "Recording", setting: "Editable recordings", options: "On / Off; keeps the camera and each sound apart, so Edit… can still change them. Files are about twice as large", fallback: "Off" },
  { tab: "Recording", setting: "Countdown", options: "Off / 3 / 5 / 10 s, with an optional tick", fallback: "3 s, tick on" },
  { tab: "Recording", setting: "System audio", options: "On / Off, also in the menu bar menu and the Recording Studio; off records none of the computer's sound", fallback: "On" },
  { tab: "Recording", setting: "Microphone", options: "On / Off, also in the menu bar menu; mixed with system audio (use headphones to avoid speaker echo)", fallback: "On" },
  { tab: "Recording", setting: "Input device", options: "System default or a connected microphone", fallback: "System default" },
  { tab: "Recording", setting: "Camera", options: "On / Off, also in the menu bar menu; arranged in the Recording Studio", fallback: "On" },
  { tab: "Recording", setting: "Camera device", options: "System default or a connected camera", fallback: "System default" },
  { tab: "Recording", setting: "Video quality", options: "Economy / Standard / High", fallback: "Standard" },
  { tab: "Recording", setting: "Resolution cap", options: "1080p / 1440p / 4K / Source", fallback: "Source" },
  { tab: "Recording", setting: "Frame rate", options: "30 / 60 fps", fallback: "30 fps" },
  { tab: "General", setting: "Open at login", options: "On / Off; the installed app only", fallback: "On" },
  { tab: "General", setting: "Icon click", options: "Open the menu / Start or stop", fallback: "Open the menu" },
  { tab: "General", setting: "Shortcut", options: "⇧⌘1 / custom / off", fallback: "⇧⌘1" },
  { tab: "General", setting: "Notifications", options: "On / Off", fallback: "On" },
  { tab: "General", setting: "Language", options: "English / 繁體中文", fallback: "English" },
  { tab: "General", setting: "Appearance", options: "System / Light / Dark", fallback: "System" },
  { tab: "General", setting: "Check for updates on launch", options: "On / Off", fallback: "On" },
] as const;

export const permissionsTroubleshooting =
  "Opening the app and recording the screen are separate permissions; both are needed. If prompts keep coming back, open RecordStuff from Applications and relaunch it. Microphone asks for its own access; while it is refused, a recording with Microphone on does not start: allow RecordStuff in System Settings → Privacy & Security → Microphone, or turn Microphone off.";

export const platformBoundary = {
  verified: "Verified on an Apple M1 Pro with macOS 26. The macOS build is Apple silicon only.",
  windows: `A Windows x64 build is published but not verified: ${windowsBoundary}`,
  unverified:
    "No builds for Intel Macs, Windows on Arm or Linux. Apple notarization and Windows code signing are not planned.",
} as const;

export const privacy = [
  "Recordings, settings and logs stay on your computer.",
  "No account, uploads, telemetry or crash reporting.",
  "Update checks send nothing that identifies you. The check at launch can be turned off in Settings → General.",
  "This website sets no cookies; it only remembers your macOS or Windows choice in your browser. It counts page visits with Vercel Web Analytics, which is anonymous and stores nothing in your browser. Downloads come from GitHub Releases.",
] as const;

export const footer = {
  license: "MIT licensed",
  author: "Eric Tsai",
} as const;
