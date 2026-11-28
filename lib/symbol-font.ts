// Lazy Nerd Font symbol fallback for devices without an installed Nerd Font.
//
// Registered through the CSS Font Loading API instead of an inlined @font-face
// data URL, keeping dist/app.css small (~150 KB instead of 1.67 MB). Desktop
// hosts that already render Private Use Area glyphs from an installed Nerd Font
// skip loading the fallback WOFF2 completely; devices without one (such as iOS)
// fetch the binary WOFF2 once from server.ts and cache it immutably.

import { resolvedPluginId } from "./portal-scope";

export const SYMBOL_FACE_NAME = "BB FT Nerd Symbols";
export const SYMBOL_FAMILY = `"${SYMBOL_FACE_NAME}"`;
/** A Private Use Area sample (powerline branch), matching the unicode-range. */
export const SYMBOL_SAMPLE = "\ue0a0";
export const SYMBOL_UNICODE_RANGE =
  "U+23FB-23FE, U+2665, U+26A1, U+2600-27BF, U+2B00-2BFF, U+E000-F8FF, U+F0000-FFFFD";

declare const __BB_FT_FONT_HASH__: string | undefined;

const BUNDLED_FONT_HASH =
  typeof __BB_FT_FONT_HASH__ === "string" && __BB_FT_FONT_HASH__ !== ""
    ? __BB_FT_FONT_HASH__
    : null;

let registeredFace: FontFace | null = null;
let installedNerdFont: boolean | null = null;

export function symbolFontUrl(
  pluginId = resolvedPluginId(),
  version: string | null = BUNDLED_FONT_HASH,
): string {
  const base = `/api/v1/plugins/${encodeURIComponent(pluginId)}/http/fonts/nerd-symbols.woff2`;
  return version !== null && version !== ""
    ? `${base}?v=${encodeURIComponent(version)}`
    : base;
}

type MutableFontFaceSet = FontFaceSet & {
  add?: (font: FontFace) => unknown;
};

/**
 * Register the lazy FontFace descriptor on `document.fonts`. Does not fetch the
 * file until a glyph matches its unicode-range or `.load()` is explicitly called.
 */
export function registerSymbolFont(pluginId = resolvedPluginId()): FontFace | null {
  if (registeredFace !== null) return registeredFace;
  if (typeof FontFace === "undefined" || typeof document === "undefined") {
    return null;
  }
  const fonts = document.fonts as MutableFontFaceSet | undefined;
  if (fonts === undefined || typeof fonts.add !== "function") return null;
  try {
    const face = new FontFace(
      SYMBOL_FACE_NAME,
      `url("${symbolFontUrl(pluginId)}") format("woff2")`,
      {
        style: "normal",
        weight: "400",
        display: "block",
        unicodeRange: SYMBOL_UNICODE_RANGE,
      },
    );
    fonts.add(face);
    registeredFace = face;
    return face;
  } catch {
    return null;
  }
}

/**
 * Detect whether a locally installed Nerd Font already draws PUA glyphs by
 * comparing canvas pixels against a plain monospace fallback. Cached per page.
 */
export function hasInstalledNerdFont(nerdFontStack: string): boolean {
  if (installedNerdFont !== null) return installedNerdFont;
  if (typeof document === "undefined") return false;
  try {
    const render = (font: string): Uint8ClampedArray | null => {
      const canvas = document.createElement("canvas");
      canvas.width = 32;
      canvas.height = 32;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (ctx === null) return null;
      ctx.clearRect(0, 0, 32, 32);
      ctx.fillStyle = "#ffffff";
      ctx.font = `24px ${font}`;
      ctx.textBaseline = "middle";
      ctx.fillText(SYMBOL_SAMPLE, 2, 16);
      return ctx.getImageData(0, 0, 32, 32).data;
    };
    const withNerd = render(`${nerdFontStack}, monospace`);
    const baseline = render("monospace");
    if (withNerd === null || baseline === null) {
      installedNerdFont = false;
      return false;
    }
    let differs = false;
    for (let index = 0; index < withNerd.length; index += 1) {
      if (withNerd[index] !== baseline[index]) {
        differs = true;
        break;
      }
    }
    installedNerdFont = differs;
    return differs;
  } catch {
    installedNerdFont = false;
    return false;
  }
}

/**
 * Warm the bundled symbol font only when no local Nerd Font handles PUA glyphs,
 * then invoke `onReady` so xterm drops any tofu baked into its texture atlas.
 */
export function warmSymbolFont({
  pluginId = resolvedPluginId(),
  nerdFontStack,
  fontSize,
  onReady,
}: {
  pluginId?: string;
  nerdFontStack: string;
  fontSize: number;
  onReady: () => void;
}): void {
  const face = registerSymbolFont(pluginId);
  if (face === null) return;
  if (hasInstalledNerdFont(nerdFontStack)) return;
  const fonts = document.fonts as FontFaceSet | undefined;
  if (fonts === undefined) return;
  void fonts
    .load(`${fontSize}px ${SYMBOL_FAMILY}`, SYMBOL_SAMPLE)
    .then(() => fonts.ready)
    .then(() => onReady())
    .catch(() => {
      // No symbol font is a cosmetic loss, not a broken terminal.
    });
}

/** Test-only reset for per-page caches. */
export function _resetSymbolFontCacheForTests(): void {
  registeredFace = null;
  installedNerdFont = null;
}
