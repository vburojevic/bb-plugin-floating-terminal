# Floating Terminal (bb plugin)

Draggable, always-available tabbed terminal window for bb (`bb-plugin-floating-terminal`).

## Architecture

- `server.ts`: plugin RPC (`bb.rpc`), lazy binary Nerd Font route (`bb.http`), multi-host scope discovery, kv-persisted tab list behind `serialize` mutex + monotonic revisions, and `bb.realtime` tab change broadcasts.
- `app.tsx`: the small eager entry: content script that loads the `FloatingTerminal` chunk (dynamic import, `dist/chunks/`) and mounts it, closed, into a plugin-scoped root (`data-bb-plugin="floating-terminal"`) once bb's startup settles or on an earlier first open, the global Ctrl+` listener, sidebar footer button, command palette registrations, message action, and `experimental_appOverlay` bridges (`useBbContext`, `useComposers`, `useRealtime`). Keep window-only code out of it; anything it imports statically lands on bb's boot path.
- `lib/`: pure testable modules (`pump.ts`, `touch-scroll.ts`, `socket.ts`, `symbol-font.ts`, `tabs.ts`, `scopes.ts`, `frame.ts`, `keys.ts`, `theme.ts`, `commands.ts`, `scroll.ts`, `viewport.ts`, `terminal-io.ts`, `late-ime-input.ts`, `controller.ts`, `rpc.ts`, `host.ts`, `prefs.ts`).
- `hooks/`: React hooks extracted from the floating window (`use-window-frame.ts`, `use-host-theme.ts`, `use-terminal-find.ts`).
- `components/`: React window UI (`floating-terminal.tsx`, `empty-state.tsx`, `tab-bar.tsx`, `shell-picker.tsx`, `window-menu.tsx`, `terminal-overlays.tsx`, `find-bar.tsx`, `key-toolbar.tsx`, `terminal-view.tsx`) and vendored bb shadcn primitives in `components/ui/`.
- `docs/media/hero.png`: intentionally kept alongside `docs/media/{light,dark}/` because `vburojevic/bb-plugins` links directly to it.

## Rules

- Keep runtime-shimmed bb packages (`@radix-ui/*`, `sonner`, `vaul`, `clsx`, `tailwind-merge`, `class-variance-authority`) in `devDependencies`, never `dependencies`, and keep `bb plugin types --check` clean.
- Portaled overlays under `components/ui/` must stay above `.bb-ft-window` (z-55) and below bb's top layer (z-70); `lib/stacking.test.ts` guards this.
- Copy is US English with no em dashes or exclamation marks.
- Never drive the owner's live bb (`127.0.0.1:38886`) for demos, proofs, or Playwright tests; spin up an isolated dev bb instance instead.

## vstack policy

- **Landing:** PR to `main` after `second-look` review; stop at ready for merge and release approval.
- **Release authority:** Owner approves merges and semver tags (`vX.Y.Z` GitHub release + updated `dist/` artifacts).
- **Platforms:** bb desktop (macOS/web) and compact/mobile web (iOS WebKit + Android Chromium).
- **Verify recipe:** `npm run typecheck && npm test && bb plugin types --check && bb plugin build`, plus Playwright desktop/mobile proof against an isolated dev bb (`npm run test:mobile` with `BB_APP_URL`).
- **Release command:** Bump `package.json`, run `bb plugin build`, verify `npm run typecheck && npm test`, commit, tag `vX.Y.Z`, push, and create GitHub release.
