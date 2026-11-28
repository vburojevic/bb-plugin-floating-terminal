// Deriving an xterm theme from the host's live theme tokens.
//
// bb's palette is authored in oklch, which xterm's own colour parser does not
// understand, so every token is round-tripped through a canvas to get plain
// sRGB hex. That also means custom and plugin-contributed palettes work without
// this file knowing anything about them.
import type { ITheme } from "@xterm/xterm";
import { SYMBOL_FAMILY } from "./symbol-font";

let probeCanvas: CanvasRenderingContext2D | null = null;
/** Bounded cache of resolved CSS color strings -> sRGB hex to avoid canvas readbacks. */
const hexCache = new Map<string, string>();
const HEX_CACHE_MAX = 256;

function toHex(cssColor: string, fallback: string): string {
  const trimmed = cssColor.trim();
  if (trimmed === "") return fallback;
  const cached = hexCache.get(trimmed);
  if (cached !== undefined) return cached;
  if (probeCanvas === null) {
    if (typeof document === "undefined") return fallback;
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    probeCanvas = canvas.getContext("2d", { willReadFrequently: true });
  }
  if (probeCanvas === null) return fallback;
  try {
    probeCanvas.clearRect(0, 0, 1, 1);
    probeCanvas.fillStyle = "#000000";
    probeCanvas.fillStyle = trimmed;
    // An unparseable value leaves fillStyle at the previous colour, so a token
    // we cannot read falls back rather than silently painting black.
    if (probeCanvas.fillStyle === "#000000" && trimmed !== "#000000") {
      return fallback;
    }
    probeCanvas.fillRect(0, 0, 1, 1);
    const [r, g, b] = probeCanvas.getImageData(0, 0, 1, 1).data;
    const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    if (hexCache.size >= HEX_CACHE_MAX) hexCache.clear();
    hexCache.set(trimmed, hex);
    return hex;
  } catch {
    return fallback;
  }
}

function luminance(hex: string): number {
  const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
  const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
  const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * bb publishes the full ANSI 16 as `--ansi-0` … `--ansi-15`, and every built-in
 * theme (nord, dracula, solarized, gruvbox, catppuccin) overrides them — so the
 * host tokens are read first and these pairs are only the fallback for a host
 * that does not define them. Matching bb's own terminal here is the whole point:
 * without it a themed bb shows one red in its terminal panel and another in this
 * window.
 */
const ANSI_TOKEN_NAMES = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const;

type AnsiName = (typeof ANSI_TOKEN_NAMES)[number];
type AnsiPalette = Record<AnsiName, string>;

const DARK_ANSI: AnsiPalette = {
  black: "#3b4048",
  red: "#e06c75",
  green: "#98c379",
  yellow: "#e5c07b",
  blue: "#61afef",
  magenta: "#c678dd",
  cyan: "#56b6c2",
  white: "#abb2bf",
  brightBlack: "#5c6370",
  brightRed: "#ef7a85",
  brightGreen: "#a9d47f",
  brightYellow: "#f0ca8e",
  brightBlue: "#7fbdf5",
  brightMagenta: "#d391e6",
  brightCyan: "#68c4cf",
  brightWhite: "#e6e9ef",
};

const LIGHT_ANSI: AnsiPalette = {
  black: "#3b4252",
  red: "#c9184a",
  green: "#3f7d20",
  yellow: "#9a6700",
  blue: "#1f6feb",
  magenta: "#8250df",
  cyan: "#137a7f",
  white: "#5c6370",
  brightBlack: "#7a828e",
  brightRed: "#e5484d",
  brightGreen: "#4f9a2b",
  brightYellow: "#b8860b",
  brightBlue: "#3b82f6",
  brightMagenta: "#a371f7",
  brightCyan: "#199aa1",
  brightWhite: "#2e3440",
};

/**
 * Read a CSS custom property from a single computed-style snapshot, so
 * resolving a full 23-token theme makes one getComputedStyle call instead of 23.
 */
function token(styles: CSSStyleDeclaration, name: string, fallback: string): string {
  return toHex(styles.getPropertyValue(name), fallback);
}

export interface ResolvedTheme {
  xterm: ITheme;
  isDark: boolean;
}

/** `--ansi-0` … `--ansi-15`, each falling back to this mode's tuned pair. */
function resolveAnsi(
  styles: CSSStyleDeclaration,
  fallback: AnsiPalette,
): AnsiPalette {
  const palette = {} as AnsiPalette;
  ANSI_TOKEN_NAMES.forEach((name, index) => {
    palette[name] = token(styles, `--ansi-${index}`, fallback[name]);
  });
  return palette;
}

export function resolveTerminalTheme(scope: HTMLElement): ResolvedTheme {
  const styles = getComputedStyle(scope);
  const background = token(styles, "--card", "#16181d");
  const foreground = token(styles, "--card-foreground", "#e6e9ef");
  const isDark = luminance(background) < 0.5;
  const ansi = resolveAnsi(styles, isDark ? DARK_ANSI : LIGHT_ANSI);
  const primary = token(styles, "--primary", foreground);
  const selectionPrimary = token(styles, "--primary", "#5b8cff");
  const muted = token(styles, "--muted-foreground", "#7a828e");

  return {
    isDark,
    xterm: {
      background,
      foreground,
      cursor: primary,
      cursorAccent: background,
      // 45% alpha keeps the glyphs readable through the selection in both modes.
      selectionBackground: `${selectionPrimary}73`,
      // xterm 6's visible scrollbar is a VS Code slider painted from these,
      // not from CSS — without them it ships VS Code grey into a bb window.
      scrollbarSliderBackground: `${muted}4d`,
      scrollbarSliderHoverBackground: `${muted}80`,
      scrollbarSliderActiveBackground: `${muted}a6`,
      ...ansi,
    },
  };
}

/** Shallow value equality so unchanged <html> style mutations skip repainting tabs. */
export function themesEqual(a: ITheme | null, b: ITheme): boolean {
  if (a === null) return false;
  const keys = Object.keys(b) as (keyof ITheme)[];
  if (Object.keys(a).length !== keys.length) return false;
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/**
 * The same Nerd Font stack bb's own terminal asks for, so a powerline prompt or
 * a devicon renders here exactly as it does in bb's terminal panel rather than
 * as tofu. These names only match if the fonts are installed; when they are not,
 * the host's `--font-mono` still gets its turn before the generic fallbacks.
 */
export const NERD_FONTS =
  '"JetBrainsMono Nerd Font Mono", "MesloLGS NF", "Symbols Nerd Font Mono"';
const GENERIC_MONO =
  'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';

export function resolveMonoFont(scope: HTMLElement): string {
  const declared = getComputedStyle(scope).getPropertyValue("--font-mono").trim();
  // xterm applies this as a literal font-family, so an unresolved var() would
  // invalidate the whole declaration rather than falling through the list.
  const host = declared === "" || declared.includes("var(") ? null : declared;
  return [NERD_FONTS, host, GENERIC_MONO, SYMBOL_FAMILY]
    .filter((part) => part !== null)
    .join(", ");
}
