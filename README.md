# AgentDesk

A cross-platform desktop app (Windows, macOS, Linux) where humans and AI agents work on
software projects together.

Built with **TypeScript + Electron + React**, bundled by **electron-vite**, packaged with
**electron-builder**.

Downloads are on the [releases page](https://github.com/Zekk-jpg/AgentDesk/releases).
[Code signing policy](CODE_SIGNING_POLICY.md): releases are not signed yet.

## Getting started

Requires Node.js 24 or newer.

```bash
npm install
npm run dev          # run with hot reload
```

The first run downloads the Electron binary automatically.

| Command | What it does |
|---|---|
| `npm run dev` | Start the app in development mode (hot reload) |
| `npm start` | Build and run the production bundle |
| `npm run build` | Typecheck and build into `out/` |
| `npm run typecheck` | Typecheck main/preload and renderer |
| `npm test` | Run unit tests (Vitest) |
| `npm run dist:win` / `dist:mac` / `dist:linux` | Build installers into `release/` |
| `npm run dist:store` | Build the Microsoft Store package into `release/store/` |
| `npm run dist:dir` | Build an unpacked app into `release/` (quick check of packaging) |
| `npm run icons` | Render `build/icon.svg` to the PNG icons |

Installers must be built on their own OS (a `.dmg` needs macOS); the release workflow does
that on GitHub's runners.

Set `AGENTDESK_DATA_DIR=/some/folder` to run with a throwaway data folder instead of your
real one.

## Releases

1. Raise `version` in `package.json`, commit, then tag and push: `git tag v0.2.0 && git push
   origin main v0.2.0`.
2. `.github/workflows/release.yml` builds the installers on Windows and Linux (and on macOS
   once the `MAC_CSC_LINK` signing secret exists) and uploads them, with the update files (`latest*.yml`, `.blockmap`), to a **draft** release.
3. Check the draft on GitHub, add release notes and publish it.
   The draft's files can't be replaced afterwards without breaking signatures and checksums, so
   don't re-upload them by hand. Installed copies find it within a few hours (or
   at once with Settings → Updates → Check for updates), download it in the background and
   install it on quit or with **Restart to update**.

| System | Installer | Updates itself |
|---|---|---|
| Windows | `AgentDesk-<version>-setup-x64.exe` (per user, no admin rights) | yes |
| macOS | `.dmg` for Apple silicon and Intel (`.zip` is for the updater) | yes, if signed |
| Linux | `.AppImage` | yes |
| Linux | `.deb` | no: the package manager does it |

**Signing.** Unsigned builds can't be installed on Windows PCs where Smart App Control is on
(the default on new Windows 11 installs): it blocks them outright. Elsewhere SmartScreen warns
before running them. macOS blocks unsigned builds and can't update them.

Releases are not signed yet. The SignPath Foundation's free open-source program declined
AgentDesk in December 2026 because the project isn't widely known yet; it can apply again later.
The release workflow still supports SignPath, but that part is off. It switches on when these
exist in the repository settings (Secrets and variables → Actions):

- Secret `SIGNPATH_API_TOKEN` and variable `SIGNPATH_ORGANIZATION_ID`; optionally the variables
  `SIGNPATH_PROJECT_SLUG` (default `AgentDesk`) and `SIGNPATH_SIGNING_POLICY` (`test-signing` by
  default, `release-signing` for releases). The SignPath project needs the artifact
  configurations `app` and `installer` from [`.signpath/artifact-configurations`](.signpath/artifact-configurations).
- Variable `WIN_PUBLISHER_NAME`, the certificate's subject name, once releases are signed:
  installed copies then accept only updates signed by that publisher.

To try signing without releasing, run the Release workflow by hand (Actions → Release → Run
workflow): it builds and signs but publishes nothing, and keeps the files for a week.

A certificate of your own works too: secrets `WIN_CSC_LINK` (a `.pfx` file, base64) and
`WIN_CSC_KEY_PASSWORD`. macOS is built only with a Developer ID Application certificate:
`MAC_CSC_LINK` (the `.p12`, base64) and `MAC_CSC_KEY_PASSWORD`; for notarizing also
`APPLE_API_KEY_P8` (the `.p8` file's text), `APPLE_API_KEY_ID` and `APPLE_API_ISSUER` (an App
Store Connect API key).

**Microsoft Store.** `npm run dist:store` (on Windows, with the
Windows SDK installed) builds `release/store/AgentDesk-<version>-store-x64.appx`
from [`electron-builder.store.yml`](electron-builder.store.yml). The Store signs it, so it needs no
certificate; without the Store's signature it can't be installed. In the Store the app is called
**AgentDesk Studio**, because "AgentDesk" was taken. For a submission:

1. Upload the package under the product AgentDesk Studio in Partner Center (type MSIX or PWA app).
2. Give [PRIVACY.md](PRIVACY.md) as the privacy policy, say in the description and the submission
   notes that the app shows live AI-generated content, and explain `runFullTrust`: agents work on
   files in folders the user chooses and run commands the user allows.
3. The testers need a way to try the app, such as a test key with a small spending limit.

The Store refuses versions that start with 0, so the package's version has one added to its first
part (0.6.0 is 1.6.0.0). Store copies are updated by the Store and keep their data apart from
installed copies; Windows deletes it when the app is removed. A Store copy without workspaces offers
to bring over an installed copy's data. To try that with any build, set `AGENTDESK_IMPORT_DIR` to a
copy's data folder and `AGENTDESK_DATA_DIR` to a new one.

Releases go to the GitHub repository named under `publish` in `electron-builder.yml`;
change it there if the repository is elsewhere. Updates need that repository (or at least
its releases) to be public.

To test updating locally: build a higher version into a folder, serve the folder over HTTP,
and start an installed or unpacked build with `AGENTDESK_UPDATE_URL=http://127.0.0.1:<port>/`.

## Project structure

```text
src/
  shared/
    api.ts             IPC contract shared by main, preload and renderer
    domain.ts          domain types and the main→renderer event types
    diff.ts            line diff used by the review panel
  main/                main process (Node + Electron APIs)
    index.ts           app lifecycle, window, security settings, event broadcast
    ipc.ts             IPC handlers: zod-validated, rejects untrusted frames
    db/                SQLite (node:sqlite) + migrations
    repositories/      one class per table group, plain SQL
    providers/         model adapters: Anthropic SDK, OpenAI SDK (OpenAI, OpenRouter, local servers)
    agent/tools.ts     the agent's file, command and task tools (zod schemas, results the model can act on)
    workspace/         path sandbox + a run's view of the files (changes kept off disk)
    services/          application logic (no Electron imports, unit-tested): workspaces,
                       departments ("conversations" in the code), providers (general or per
                       workspace), each department's agents, the agent runner (routing, tool loop, streaming,
                       cancel, agent-to-agent hand-over), change sets (apply / reject /
                       revert, conflicts), commands agents ask to run and allowed
                       commands, Git (status, commit, fetch/pull/push), the activity
                       log, the task board, conversation context and summaries, image
                       checks, local model servers and updates
    secrets/           OS-encrypted secret store (Electron safeStorage)
  preload/index.ts     sandboxed bridge: exposes window.agentDesk
  renderer/            React UI (no Node access); data via TanStack Query + events
tests/                 Vitest unit tests (run in plain Node, no Electron)
PRIVACY.md             privacy policy
docs/design.md         architecture, decisions and the phase plan
docs/store-listing.md  texts for the Microsoft Store submission
build/                 icon source, Store logos and installer resources (electron-builder)
resources/icon.png     window icon
scripts/               build helpers (icon rendering, update checksums after signing)
.signpath/             SignPath artifact configurations (not in use; see Signing)
.github/workflows/     CI (typecheck, build, tests on three systems) and releases
```

CI (`.github/workflows/ci.yml`) typechecks, builds and tests on Windows, macOS and Linux for
every push to `main` and every pull request.

## Design rules

- **No native Node addons.** They need rebuilding per platform/Electron version and get
  blocked by Windows Smart App Control. Use Node built-ins (`node:sqlite`) and Electron
  APIs (`safeStorage`) instead.
- **The renderer is untrusted.** `contextIsolation` and `sandbox` stay on; the renderer
  only sees the typed API in `src/shared/api.ts`. Validate every IPC input in the main
  process.
- **Secrets never go back to the renderer.** API keys can be set, checked and removed from
  the UI; only the main process decrypts and uses them.
- **Migrations are append-only.** Never edit a migration that has shipped; add a new one.
