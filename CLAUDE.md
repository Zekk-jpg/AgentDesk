# AgentDesk

TypeScript + Electron + React desktop app for Windows, macOS and Linux. See README.md for
commands, structure and the design rules, which are binding:

- No native Node addons (use `node:sqlite`, Electron `safeStorage`, etc.).
- Renderer stays sandboxed with `contextIsolation`; all access goes through the typed API in
  `src/shared/api.ts`; validate IPC input in main.
- Secrets are never returned to the renderer.
- Migrations are append-only.

Keep the package CommonJS (no `"type": "module"`): the sandboxed preload must be CJS.
Config files use `.mts` so they still load as ESM.

Before finishing a change: `npm run typecheck` and `npm test`. For UI changes, also run the
app (`npm run dev`) with `AGENTDESK_DATA_DIR` pointing at a throwaway folder.

UI text is English; the user communicates in Turkish.
