# Contributing

[English](CONTRIBUTING.md) | [繁體中文](docs/zh-TW/CONTRIBUTING.md)

You can contribute by reporting bugs, improving documentation and translations, adding tests, or fixing and extending the app.

## Report a bug or propose a change

Report a security problem privately, as the [security policy](SECURITY.md) says, not in an issue. Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

For bugs, include steps to reproduce, expected and actual behavior, the app version or commit, and your OS version and hardware. For recording issues, also include display resolution, quality settings, and the audio output device. Attach relevant logs or a short sample when useful, after removing private information. On macOS, `pnpm log` follows the application log.

For a feature or a substantial design change, open an issue describing the problem and proposed behavior so the scope can be discussed before implementation. The [system design](docs/system-design/README.md) and the [open issues](https://github.com/EricTsai83/recordstuff/issues) provide context for existing behavior and work in progress.

## Set up development

1. Fork the repository if you do not have write access, then clone your fork.
2. Install Node.js and pnpm. The project requires Node ≥22.18, the first Node 22 that runs the TypeScript runners (`pnpm test:scope`, the acceptance rounds) without a flag; use Node 24 if you will run the TypeScript measurement scripts. The website in `website/` requires Node ≥22.23.4, because Astro does.
   Install Rust's stable toolchain with [rustup](https://rustup.rs) as well: on macOS and Windows the build compiles the native capture engine (`native/capture`), which records, and `pnpm check` runs its tests lints it with Clippy (`pnpm lint:native`) and checks its formatting with rustfmt (`pnpm fmt:native:check`; `pnpm fmt:native` formats it, by `native/capture/rustfmt.toml`); a toolchain installed with rustup's minimal profile needs `rustup component add clippy rustfmt`. `git config blame.ignoreRevsFile .git-blame-ignore-revs` makes `git blame` skip formatting-only commits, as GitHub does. On Windows, Rust needs the Visual Studio C++ build tools that rustup offers to install. For work that never records, such as Settings UI, `RECORDSTUFF_SKIP_NATIVE=1` builds without it; a recording then fails to start.
3. Install dependencies and create a branch for your change:

   ```bash
   pnpm install
   git switch -c fix/describe-your-change
   ```

4. Start the development app:

   ```bash
   pnpm dev
   ```

Only macOS has been verified so far. On macOS, `pnpm start` builds and opens the development Electron app and is useful for recording checks. Grant screen/system-audio recording permission when prompted; when using `pnpm dev`, permission may be associated with the launching terminal or editor. Relaunch if a permission change has not taken effect.

For testing a packaged macOS app, `pnpm start:app` builds, self-signs, verifies, and opens a local bundle. This requires a local code-signing identity; see [build and verification tooling](docs/system-design/tooling.md) for setup details. Packaging is not required for ordinary source edits.

## Find the relevant code

| Location | Responsibility |
| --- | --- |
| `src/main/` | `index.ts` wires the app; one folder per module: `recording/`, `display/`, `permission/`, `library/`, `shortcuts/`, `app/`, `settings/`, `menus/`, `actions/`, with shared helpers in `lib/` |
| `src/renderer/` | One folder per page (`settings/`, `countdown/`, `video/`), the shared `player/`, and shadcn/ui primitives in `components/ui/` |
| `src/preload/` | MessagePort handoff |
| `src/shared/` | State, message protocol, recording quality, and translations |
| `scripts/` | Build, signing, and recording verification tools: entry points at the top, shared code in `lib/runner/`, `lib/acceptance/`, `lib/verification/`, `lib/audio/` and `lib/release/` |
| `docs/system-design/` | Architecture and module documentation |
| `website/` | The Astro site, a separate package run through the root `pnpm site:*` scripts |

[Repository layout](docs/system-design/repository.md) covers the rest of the tree — packaging inputs, documentation, generated paths, and the configuration that enforces the structure. Which module folders may import which is set out in [module boundaries](docs/system-design/repository.md#module-boundaries), and `pnpm test` enforces it.

Keep a change focused on the problem it addresses and follow the surrounding code's conventions. Tests live alongside the source as `*.test.ts`. Cross-process tests needing both browser DOM and Node APIs live in `tests/`, checked by `tsconfig.tests.json`. `pnpm typecheck` checks main, renderer and these integration tests separately, preserving the renderer’s Node-free type boundary. Add or update tests when behavior changes; for a bug fix, cover the regression where practical.

The visible renderers use React, Tailwind CSS 4 and the Base UI variant of shadcn/ui. `components.json` defines the `base-mira` registry, aliases and shared `src/renderer/ui.css` tokens. Add primitives with `pnpm dlx shadcn@latest add <component>`; keep generated sources under `src/renderer/components/ui/` and adapt their Base UI data attributes to the installed version. Generated `cn` imports must use `@/lib/utils`; do not add the unrelated `cn` package. `settings-app.tsx` renders the committed view; `settings-controller.ts` owns IPC, async ownership, focus and announcements. `player.tsx` is shared by Settings and the full-screen window. Countdown digits and media overlays remain feature-specific React presentation; native OS menus and the native capture engine use their own platform APIs.

Prefer composing existing shadcn primitives for common UI: Field for labelled settings and validation, InputGroup for an input with a fixed suffix, Empty for empty states, Collapsible for disclosures, ContextMenu for right-click actions, and Tooltip for visual control hints. `ControlTooltip` composes on the existing control without adding a tab stop; keep the control's accessible name. Share the file-action content between DropdownMenu and ContextMenu. Keep draft validation and transient feedback timing in feature hooks (`use-text-setting.ts`, `use-zoom-notice.ts`), with presentation composed from primitives; zoom IPC stays in its hook, while committed settings, file-action ownership and announcements remain in the controller. Zoom, undo and other feedback use shadcn's Toast on Base UI (`components/ui/toast.tsx`, since 2026-11-01). Preserve existing keyboard behavior when adopting a primitive: failure rows retain their cross-day arrow navigation with Collapsible.

`pnpm test:ui` is the background UI and integration suite: Playwright drives hidden, offscreen Electron on the built pages, preloads and production main, with OS effects replaced by recorded adapters, so it takes no window, focus, key or sound from your desktop and you can keep working while it runs. Run it after `pnpm build`, or use `pnpm acceptance:regression`, which includes the build and the suite once. No browser download is needed. It covers page input, DOM focus, geometry, IPC, storage and muted playback; OS window activation, the native frame, real registration, full screen on the display, capture and audio stay with the native runners (`pnpm acceptance:recipe -- native-ui` and the recording rounds). Test cases are retained when primitives change: rewrite selectors and input sequences rather than removing assertions. Pictures, traces and the summary are written to `test-results/ui/`, `test-results/ui-summary.json` and `playwright-report/`; see [the background UI suite](docs/system-design/tooling.md#background-ui-suite).

App messages live in `src/shared/i18n.ts`. When adding or changing a message, update the English and Traditional Chinese entries and keep named placeholders consistent; the compiler checks that every call passes each placeholder's value. When changing documented behavior or commands, update the relevant documentation and its existing translation. Keep document links valid relative to each file.


Implementation plans and research notes are not committed. Most work goes straight to a pull request; only work that needs a maintainer decision or takes several pull requests is tracked in a GitHub issue first. A merged pull request is the record of its change. Translated documentation lives under `docs/zh-TW/`.

## Verify your change

Use the [shared testing policy](docs/testing.md) to select checks by behavior, including what can be omitted. It applies equally to contributors and AI agents.

| Typical change | Starting point |
| --- | --- |
| Documentation only | Check affected links/anchors, commands and translations; `git diff --check`. No app launch or recording |
| Local copy / appearance | Diff and affected-surface inspection; type checks for typed message changes, focused UI cases (`pnpm test:scope -- <scope>`) only when useful. No default full suite or build |
| Isolated app logic / local refactor | Relevant tests and `pnpm typecheck` for TypeScript (`pnpm test:scope -- <test file>` runs both); broader checks only for a concrete risk |
| Shared / broad app behavior | `pnpm check` (TypeScript, Vitest, production build), plus impact-specific checks from the policy |
| Settings / shortcut integration outside the low-risk path | The affected scopes with `pnpm test:scope`; `pnpm acceptance:regression`, which already includes `pnpm check`, for shared components, several tabs, what no scope names, and final runs; inspect affected UI/screenshots |
| Recording behavior | `pnpm check`, then a fresh `pnpm start:app` bundle and the [recording smoke cases](docs/acceptance.md). `pnpm acceptance` automates start/stop/save/verify; observe playback separately |
| Website | `pnpm site:check`; inspect affected pages for visual edits |

Run `git diff --check` for every change. During development, use `pnpm test:scope` ([focused scopes](docs/testing.md#focused-scopes)), `pnpm typecheck`, `pnpm test` (`pnpm test <path>` for one file or module folder, `pnpm test:changed` for the files an uncommitted change reaches) or `pnpm build` separately as useful; do not repeat checks already covered by a successful composite command on the final revision, and do not build identical inputs twice ([select once, validate once](docs/testing.md#select-once-validate-once)). GitHub Actions runs `pnpm check` and `pnpm test:ui` on macOS and Windows runners on every push to main and every pull request that changes more than documentation or the website ([check.yml](.github/workflows/check.yml)); the Windows job also builds the unsigned installer and installs and uninstalls it. It catches a broken type, test or build before a release tag does, and proves nothing about capture. The website is covered by [website.yml](.github/workflows/website.yml): a pull request touching `website/**`, `scripts/lib/release/release-manifest*.mts`, `src/shared/version.ts` or that workflow runs the site's tests, `astro check`, the offline manifest check, the offline build and the offline link check, without secrets. The online manifest verification and external links are checked only by `pnpm site:check` and by Vercel's production build after merging.

The [acceptance guide](docs/acceptance.md) defines shared cases, cleanup and reporting. The [tooling guide](docs/system-design/tooling.md) covers signing, FFmpeg/ffprobe, media analysis and specialized runners. Complete app rounds leave the tested app closed after saving, restoring settings and confirming exit. During development, stopping recordings and quitting/restarting/rebuilding RecordStuff as needed is authorized without additional confirmation.

Report actual checks, scope-based exclusions, and required-but-unverified cases separately. Automated checks do not prove screen/system-audio capture. Raw results under `docs/verification/measurements/` are gitignored and local; the [verification index](docs/verification/README.md) says where conclusions worth keeping go.

## Releasing (maintainers)

Contributors do not need to release. Maintainers verify a pushed commit locally, then push a `vX.Y.Z` tag; the tag is the version. GitHub Actions builds, signs, verifies, publishes, re-verifies the public download and records the release facts back on main. The checklist, version rules and failure handling are in [GitHub release automation](docs/system-design/releases.md).

## Submit a pull request

Commit your changes, push your branch to your fork or the repository, and open a pull request against the default branch. Include:

- The problem being solved and a related issue, if one exists.
- What behavior changes and any design choices a reviewer needs to understand.
- Checks you ran and their results, including relevant manual recording checks and untested cases.
- Screenshots or a short recording when they help demonstrate a visible change.

The template's Skills, Checks, Risk and Not verified sections are for the maintainer and their agents. As an outside contributor (someone without write access to this repository) you can delete them and write in your own words; the PR evidence check then only suggests what would help. The maintainer reviews and merges. If you use an AI agent, it reads [AGENTS.md](AGENTS.md): its rules for changing and testing code apply to your work too, its rules for worktrees, skills and merging are the maintainer's own.

Keep unrelated cleanup in separate changes so reviewers can assess the contribution. If review leads to further edits, rerun the checks affected by those edits and update the PR description with the final behavior and verification results.
