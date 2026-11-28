// @vitest-environment jsdom
// The terminal's font stack.
//
// Order is the whole contract here. The bundled symbol font has to come last or
// it overrides glyphs an installed Nerd Font would draw better, and the host's
// own mono token has to survive an unresolved `var()` — xterm applies this
// string as a literal `font-family`, where one bad entry invalidates the whole
// declaration rather than falling through to the next.
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveMonoFont, resolveTerminalTheme, themesEqual } from "./theme";

const original = (globalThis as { getComputedStyle?: unknown }).getComputedStyle;

function stubFontMono(value: string): HTMLElement {
  (globalThis as { getComputedStyle?: unknown }).getComputedStyle = () => ({
    getPropertyValue: (name: string) => (name === "--font-mono" ? value : ""),
  });
  return {} as HTMLElement;
}

afterEach(() => {
  (globalThis as { getComputedStyle?: unknown }).getComputedStyle = original;
});

describe("resolveMonoFont", () => {
  it("puts the bundled symbol font last, behind every installed option", () => {
    const stack = resolveMonoFont(stubFontMono('"Fira Code", monospace'));
    expect(stack.endsWith('"BB FT Nerd Symbols"')).toBe(true);
  });

  it("asks for an installed Nerd Font before anything else", () => {
    const stack = resolveMonoFont(stubFontMono('"Fira Code", monospace'));
    expect(stack.startsWith('"JetBrainsMono Nerd Font Mono"')).toBe(true);
    expect(stack.indexOf("JetBrainsMono Nerd Font Mono")).toBeLessThan(
      stack.indexOf("BB FT Nerd Symbols"),
    );
  });

  it("keeps the host's mono token ahead of the generic fallbacks", () => {
    const stack = resolveMonoFont(stubFontMono('"Fira Code", monospace'));
    expect(stack.indexOf('"Fira Code"')).toBeLessThan(
      stack.indexOf("ui-monospace"),
    );
  });

  it("drops a token that did not resolve rather than poisoning the list", () => {
    // A literal var() reaches xterm as text and invalidates the declaration.
    const stack = resolveMonoFont(stubFontMono("var(--something-else)"));
    expect(stack).not.toContain("var(");
    expect(stack.endsWith('"BB FT Nerd Symbols"')).toBe(true);
  });

  it("still yields a usable stack when the host declares no mono token", () => {
    const stack = resolveMonoFont(stubFontMono(""));
    expect(stack).toContain("ui-monospace");
    expect(stack.endsWith('"BB FT Nerd Symbols"')).toBe(true);
  });
});

describe("resolveTerminalTheme and themesEqual", () => {
  it("reads host CSS tokens with a single getComputedStyle snapshot and caches hex conversions", () => {
    const getImageData = vi.fn(() => ({
      data: new Uint8ClampedArray([0x16, 0x18, 0x1d, 0xff]),
    }));
    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      clearRect: () => {},
      fillStyle: "#000000",
      fillRect: () => {},
      getImageData,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    try {
      const getComputedStyleSpy = vi.fn(() => ({
        getPropertyValue: (name: string) =>
          name === "--card"
            ? "oklch(0.2 0.01 250)"
            : name === "--card-foreground"
              ? "#e6e9ef"
              : "",
      }));
      (globalThis as { getComputedStyle?: unknown }).getComputedStyle =
        getComputedStyleSpy;

      const first = resolveTerminalTheme({} as HTMLElement);
      const readsAfterFirst = getImageData.mock.calls.length;
      const second = resolveTerminalTheme({} as HTMLElement);

      expect(getComputedStyleSpy).toHaveBeenCalledTimes(2);
      expect(readsAfterFirst).toBe(2);
      expect(getImageData.mock.calls.length).toBe(readsAfterFirst);
      expect(first.isDark).toBe(true);
      expect(first.xterm.background).toBe("#16181d");
      expect(themesEqual(first.xterm, second.xterm)).toBe(true);
    } finally {
      HTMLCanvasElement.prototype.getContext = originalGetContext;
    }
  });

  it("compares xterm themes by shallow key-value equality", () => {
    const base = { background: "#111111", foreground: "#eeeeee", cursor: "#5b8cff" };
    expect(themesEqual(null, base)).toBe(false);
    expect(themesEqual({ ...base }, { ...base })).toBe(true);
    expect(themesEqual({ ...base }, { ...base, cursor: "#ff0000" })).toBe(false);
    expect(themesEqual({ ...base }, { ...base, red: "#e06c75" })).toBe(false);
  });
});
