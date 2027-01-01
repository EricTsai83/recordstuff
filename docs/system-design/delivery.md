# Website, App, and update-feed delivery

[English](delivery.md) | [繁體中文](../zh-TW/system-design/delivery.md)

Updated: 2026-10-03. These diagrams describe the implemented CI/CD design, not proof that every hosted path has passed acceptance. See [release automation](releases.md) for operations and the [verification index](../verification/README.md) for where evidence is kept.

## Two entry points, one website deployment

Website changes pushed to main deploy without a version bump. Only a version tag publishes the App; a website deployment cannot distribute unreleased App changes from main. There is no scheduled release.

```mermaid
flowchart TD
    W["Website, shared manifest module or website.yml changes pushed to main"] --> D["website.yml: shared website deployment"]
    M["Manual Website deployment retry on main"] --> D
    T["Push a new version tag"] --> A["release.yml: check and build the signed macOS App and, after 1.1.1, the unsigned Windows installer"]
    A --> P["Verify both candidates and publish one GitHub Release"]
    P --> V["Download public assets on macOS and Windows runners; verify signatures, hashes, attestation and install"]
    V --> S{"Stable version?"}
    S -->|Yes| R["record: release facts on main; manifest only for a newer stable version"]
    R -->|Explicit reusable workflow call| D
    S -->|No| Q["Record prerelease; do not deploy website"]
    D --> L["Acquire website deployment lock; check out current main"]
    L --> H["Vercel CLI submits source archive"]
    H --> C["Vercel: tests, types, online manifest verification, build"]
    C --> F["Compare generated feed; check built links"]
    F --> O["Website and release.json go live"]
```

A Windows failure at any step before publication fails the whole tag, as a macOS failure does; the Windows gates run on GitHub's runners only and prove nothing about capture ([design decisions](decisions.md)).

The standalone website trigger watches main pushes affecting `website/**`, the shared release manifest modules `scripts/lib/release/release-manifest*.mts` (the website build imports them), the version grammar they import, `src/shared/version.ts`, or `.github/workflows/website.yml`. Other documentation or App-only commits do not trigger it. The release record job pushes with `GITHUB_TOKEN`, which does not trigger another push workflow, so the release explicitly calls the reusable website workflow.

All website entry points share a deployment lock without cancelling active deployments. Each checks out main after acquiring the lock so an older queued trigger cannot deploy an older checkout. Deployment first checks the secrets; missing configuration skips with a notice. Failed website checks prevent deployment and leave the previous site serving. An App already published is not withdrawn if subsequent website delivery fails.

## The same push can have different deployment owners

```mermaid
flowchart LR
    P["Push to main"] --> G["Current: GitHub Actions"]
    G --> K["Vercel CLI + VERCEL_TOKEN submits source"]
    K --> C["Vercel verifies and builds"]
    C --> V["Vercel hosts the website"]
    P -. "Alternative, currently disabled" .-> I["Native Vercel GitHub integration"]
    I -.-> B["Vercel builds and deploys"]
    B -.-> V
```

A push is an event, not the deployment owner. Actions currently owns deployment and requires repository Actions secrets `VERCEL_TOKEN`, `VERCEL_ORG_ID`, and `VERCEL_PROJECT_ID`. The token authorizes Vercel access; the IDs select the team and project. Local CLI login is not transferred to the GitHub runner.

Actions provides shared verification, explicit ordering after public App verification, and a shared remote build that verifies its output before publishing. The cost is maintaining the workflow and token. Native Vercel Git integration is a viable alternative without a deployment token stored in GitHub, but migration must preserve all remote build checks, verify bot manifest updates trigger delivery, and remove duplicate deployment entry points. Only one mechanism should own production website deployment.

The website counts page views with Vercel Web Analytics (2026-12-18): `@vercel/analytics` in the shared layout loads `/_vercel/insights/script.js`, which only a Vercel deployment serves, so local builds send nothing. It is cookieless and keeps no identifier in the browser, so the Support page's privacy list says the site counts visits but still sets no cookies. Collection also needs Web Analytics enabled for the Vercel project; the package alone records nothing. The App's own no-telemetry promise is unaffected.

## The feed describes published versions only

```mermaid
flowchart LR
    A["Published GitHub App assets"] -->|Generate after verification| M["website/release-manifest.json"]
    M -->|Reverify online during build| F["Website release.json"]
    U["macOS App with update-check support"] -->|HTTPS check| F
    U -->|Fallback when feed fails| G["GitHub latest release API"]
    W["Windows App"] -->|Only source: looks for the Windows installer asset| G
    W -->|User clicks after a newer version is found| D
    U -->|User clicks after a newer version is found| D["Browser opens download page"]
    D --> I["User downloads and replaces App manually"]
```

The feed and the `release.json` asset keep the darwin-arm64 shape installed macOS apps parse, so they describe only the DMG; the website manifest's optional `windows` block feeds the download page, not the app. A Windows app therefore reads GitHub's latest release alone and accepts it only when it carries `RecordStuff-<version>-x64-unsigned-setup.exe`.

For example, main can contain unreleased update-check functionality while the public release remains 0.1.2. A website-only deployment still advertises 0.1.2. The website advertises a new version only after a new stable App release, public asset verification, and manifest update. Website changes cannot add functionality to the already-published 0.1.2 App.

## Maintenance and verification boundaries

- Website deployment failure: fix configuration or source and push; for configuration-only fixes, retry Website deployment on main without an App tag.
- App release: complete local acceptance before pushing a new version tag; never overwrite published artifacts.
- Deployment token: authorize the correct team and manage expiry. Investigate permissions and configuration after a 403; a retry alone does not establish a fix.
- Local website checks do not prove hosted delivery. Verify public feed content, caching, and actual App transport. CI does not prove screen or system-audio capture.

Implementation: [website workflow](../../.github/workflows/website.yml), [App release workflow](../../.github/workflows/release.yml), [Vercel configuration](../../website/vercel.json), [feed endpoint](../../website/src/pages/release.json.ts).
