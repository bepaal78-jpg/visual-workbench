# Contributing to Visual Workbench

Thanks for contributing!

## Development Setup

```bash
npm install
npm run build
npm run dev
```

## Checks Before Opening a PR

```bash
npm run build
npm run typecheck
npm test
```

## Architecture

- `packages/core` — shared types, device presets, hotkey parser/matcher, whiteboard ops/parser/layout, IPC/RPC contracts.
- `packages/adapters` — project & framework detection (`web-vite`, `web-nextjs`, `electron`, `tauri`, `flutter`, `expo-react-native`, `native-windows`, `web-generic`) and async `DevServerManager`.
- `packages/mobile-bridge` — simulator profiles and ADB client/UI-tree parsing (no Android Studio required).
- `packages/mcp-server` — MCP stdio server bundled to `dist/workbench-mcp.mjs`.
- `apps/desktop` — Electron main process, preload bridge, RPC server, sync/mirror services, and React renderer UI.

## Guidelines

- Reuse shared design tokens (`apps/desktop/src/renderer/index.css`) and primitives (`apps/desktop/src/renderer/components/ui.tsx`) for new buttons, inputs, modals, and menus.
- Never commit personal paths, tokens, certificates, or private keys.
- Keep unit tests passing for all 5 workspaces (`core`, `adapters`, `mobile-bridge`, `mcp-server`, `desktop`).

## Translations

The UI is written in German in the source and translated at runtime. When you add or change visible text, add the English line to `DE_EN` in `packages/core/src/i18n.ts`. English is the default language.

## Code of conduct

Please follow the [code of conduct](CODE_OF_CONDUCT.md). Security problems go through [SECURITY.md](SECURITY.md), not public issues.
