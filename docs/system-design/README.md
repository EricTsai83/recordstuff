# recordstuff System Design

[English](README.md) | [繁體中文](../zh-TW/system-design/README.md)

Updated: 2026-09-21. These documents describe the current implementation and replace completed execution plans. recordstuff is a local desktop recorder, with no backend service.

## Reading order

| Document | What it answers |
| --- | --- |
| [Product overview](overview.md) | Product goals, features, platform scope, and delivery expectations |
| [Design overview](design-overview.md) | The design spine, layer direction, one recording end to end, and cross-cutting invariants |
| [Architecture](architecture.md) | Process boundaries, ownership, IPC, and persistent data |
| [Repository layout](repository.md) | What each directory holds, the naming and translation conventions, and what enforces the structure |
| [Why recording left Chromium's WebRTC capture](webrtc.md) | Design record: what the Chromium path recorded with, its measured limits, and why the native engine replaced it |
| [Recording pipeline](recording.md) | Start, capture, encoding, chunks, stop, failure, and file durability |
| [Cutting a recording](editing.md) | The edit view, edit records, the export worker, the smart cut of pictures and sound, publication and admission |
| [Desktop features](desktop.md) | Tray, notifications, permissions, settings, and logging |
| [Recordings tab performance](library-performance.md) | Design record: how the Recordings tab stays responsive with many recordings, what it deliberately does not do (virtualization), and when to revisit |
| [Function reference](functions.md) | Named functions and methods, contracts, side effects, and collaborators |
| [Website, App, and update-feed delivery](delivery.md) | Flow diagrams, deployment ownership, token requirements, and release boundaries |
| [GitHub release automation](releases.md) | Tag-triggered build, signing secrets, gates, publishing and failure handling |
| [macOS signing identities and self-signing](signing.md) | Identity design, certificate creation/backup, local signing, and planned CI provisioning |
| [Build, packaging, and verification](tooling.md) | Developer workflows, signing, measurement tools, and delivery |
| [Audio quality testing](audio-quality.md) | Why each audio metric matters, fixture design, frequency fitting, failure interpretation, and evidence |
| [Design decisions](decisions.md) | Rationale, accepted tradeoffs, and conditions for architectural changes |
| [Testing policy and acceptance](../testing.md) | Select required checks, exclusions, shared cases and reporting |
| [Verification record](../verification/README.md) | Evidence, accepted limitations, and original measurements |

Source code defines implemented behavior. Update the corresponding design document whenever behavior changes. The function reference covers production code and developer tools; anonymous event callbacks are documented with their owning flow. Test cases remain in adjacent `*.test.ts` files.

Unfinished work is tracked in [GitHub issues](https://github.com/EricTsai83/recordstuff/issues), not in this repository. Windows/Linux hardware verification and Apple-certified distribution are outside the current delivery scope; the Windows x64 installer is published checked by CI only ([decisions](decisions.md)). Git history retains the execution plans written up to plan 103.
