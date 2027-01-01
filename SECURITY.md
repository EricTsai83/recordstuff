# Security policy

[English](SECURITY.md) | [繁體中文](SECURITY.zh-TW.md)

RecordStuff records the screen, sound and camera, so a flaw in it can expose private things. Thank you for reporting one carefully.

## Report a vulnerability

Do not put details in a public issue, pull request or discussion. Open the repository's [Security tab](https://github.com/EricTsai83/recordstuff/security) and choose **Report a vulnerability**; the report stays between you, the maintainer and anyone they invite to it. If that button is missing, open an issue that says only that you have a security report and want a private way to send it.

Say what an attacker could do, the steps to reproduce it, the app version and your OS version. Remove private content from recordings, screenshots and logs before attaching them: logs contain file paths.

One person maintains RecordStuff, so there is no promised response time. The fix ships in a new release, and you are credited in its notes if you want to be.

## Supported versions

Only the [latest release](https://github.com/EricTsai83/recordstuff/releases/latest) gets security fixes.

## What is known already

- The macOS app is self-signed and not notarized, and the Windows installer is unsigned, so both systems warn before the first launch. Compare a download with the release's `SHA256SUMS`.
- Recordings and settings are ordinary, unencrypted files in your user account.
