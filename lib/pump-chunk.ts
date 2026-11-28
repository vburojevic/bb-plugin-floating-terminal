// Lazy loader for the on-demand terminal pump chunk (xterm + addons).
// Keeps ~550 KB of xterm out of the eager dist/app.js bundle until the user
// actually opens the floating terminal.
import manifest from "../dist/lazy/manifest.json";
import { resolvedPluginId } from "./portal-scope";

type PumpModule = typeof import("./pump");

let pending: Promise<PumpModule> | null = null;
let overrideLoader: (() => Promise<PumpModule>) | null = null;

export function pumpChunkFile(): string {
  return manifest.entries.pump;
}

export function symbolFontHash(): string {
  return manifest.fonts["nerd-symbols.woff2"];
}

export function pumpChunkUrl(pluginId = resolvedPluginId()): string {
  return new URL(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/http/c/${pumpChunkFile()}`,
    import.meta.url,
  ).href;
}

/** Test hook to inject a loader without hitting HTTP. */
export function setPumpModuleLoader(
  loader: (() => Promise<PumpModule>) | null,
): void {
  overrideLoader = loader;
  pending = null;
}

export function loadPumpModule(): Promise<PumpModule> {
  if (pending !== null) return pending;
  const loader =
    overrideLoader ??
    (() =>
      // Computed specifier keeps bb's bundler from inlining the chunk.
      import(/* @vite-ignore */ pumpChunkUrl()) as Promise<PumpModule>);
  const p = loader();
  pending = p;
  p.catch(() => {
    if (pending === p) pending = null;
  });
  return p;
}

/** Kick off the chunk download early (for example when the window first opens). */
export function preloadPumpModule(): void {
  void loadPumpModule().catch(() => {
    // Retried when a terminal tab actually mounts.
  });
}
