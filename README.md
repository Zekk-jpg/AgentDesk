# AgentDesk

A cross-platform desktop app (Windows, macOS, Linux) where humans and AI agents work on
software projects together.

Built with **TypeScript + Electron + React**, bundled by **electron-vite**, packaged with
**electron-builder**.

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

Installers must be built on their own OS (a `.dmg` needs macOS). To be trusted by Windows
Smart App Control and macOS Gatekeeper, release builds must be code-signed (and notarized
on macOS).

Set `AGENTDESK_DATA_DIR=/some/folder` to run with a throwaway data folder instead of your
real one.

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
    agent/tools.ts     the agent's file and task tools (zod schemas, results the model can act on)
    workspace/         path sandbox + a run's view of the files (changes kept off disk)
    services/          application logic (no Electron imports, unit-tested): workspaces,
                       providers, agents, the agent runner (routing, tool loop, streaming,
                       cancel, agent-to-agent hand-over), change sets (apply / reject /
                       revert, conflicts), the task board, conversation context and
                       summaries, image checks and local model servers
    secrets/           OS-encrypted secret store (Electron safeStorage)
  preload/index.ts     sandboxed bridge: exposes window.agentDesk
  renderer/            React UI (no Node access); data via TanStack Query + events
tests/                 Vitest unit tests (run in plain Node, no Electron)
docs/design.md         architecture, decisions and the phase plan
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
