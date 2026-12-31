# AgentDesk

TypeScript + Electron + React desktop app for Windows, macOS and Linux. `docs/design.md` holds
the architecture, the decisions already made and the phase plan; check it before adding a
feature. See README.md for commands, structure and the design rules, which are binding:

- No native Node addons (use `node:sqlite`, Electron `safeStorage`, etc.).
- Renderer stays sandboxed with `contextIsolation`; all access goes through the typed API in
  `src/shared/api.ts`; validate IPC input in main.
- Secrets are never returned to the renderer.
- Migrations are append-only.

Keep business logic in `src/main/services` free of Electron imports so it stays unit-testable;
`ipc.ts` and `index.ts` do the Electron wiring.

Keep the package CommonJS (no `"type": "module"`): the sandboxed preload must be CJS.
Config files use `.mts` so they still load as ESM.

Before finishing a change: `npm run typecheck` and `npm test`. For UI changes, also run the
app (`npm run dev`) with `AGENTDESK_DATA_DIR` pointing at a throwaway folder.

The interface is in English and Turkish: write UI text in English with `t`/`rich` from
`src/renderer/src/i18n.ts` and add its translation to `tr.ts`. Everything else (code, main-process
messages, prompts, docs) is English only. The user communicates in Turkish.
