// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetSymbolFontCacheForTests,
  registerSymbolFont,
  SYMBOL_FACE_NAME,
  SYMBOL_UNICODE_RANGE,
  symbolFontUrl,
  warmSymbolFont,
} from "./symbol-font";

const originalFontFace = globalThis.FontFace;
const originalFontsDescriptor = Object.getOwnPropertyDescriptor(document, "fonts");
const originalGetContext = HTMLCanvasElement.prototype.getContext;

function installFakeFontFace(loadMock = vi.fn(async () => [])) {
  const added: unknown[] = [];
  class FakeFontFace {
    constructor(
      public readonly family: string,
      public readonly source: string,
      public readonly descriptors: Record<string, unknown>,
    ) {}
  }
  (globalThis as { FontFace: unknown }).FontFace = FakeFontFace;
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: {
      add: (face: unknown) => {
        added.push(face);
      },
      load: loadMock,
      ready: Promise.resolve(),
    },
  });
  return { added, loadMock };
}

beforeEach(() => {
  _resetSymbolFontCacheForTests();
});

afterEach(() => {
  (globalThis as { FontFace: unknown }).FontFace = originalFontFace;
  if (originalFontsDescriptor === undefined) {
    delete (document as { fonts?: unknown }).fonts;
  } else {
    Object.defineProperty(document, "fonts", originalFontsDescriptor);
  }
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

describe("symbol-font", () => {
  it("encodes the plugin id and optional version hash into the HTTP font route URL", () => {
    expect(symbolFontUrl("floating-terminal")).toBe(
      "/api/v1/plugins/floating-terminal/http/fonts/nerd-symbols.woff2",
    );
    expect(symbolFontUrl("my plugin/v1")).toBe(
      "/api/v1/plugins/my%20plugin%2Fv1/http/fonts/nerd-symbols.woff2",
    );
    expect(symbolFontUrl("floating-terminal", "abcd1234")).toBe(
      "/api/v1/plugins/floating-terminal/http/fonts/nerd-symbols.woff2?v=abcd1234",
    );
  });

  it("registers the lazy FontFace descriptor once per page", () => {
    const { added } = installFakeFontFace();
    const first = registerSymbolFont("floating-terminal");
    const second = registerSymbolFont("floating-terminal");

    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(added).toHaveLength(1);
    expect(first).toMatchObject({
      family: SYMBOL_FACE_NAME,
      source:
        'url("/api/v1/plugins/floating-terminal/http/fonts/nerd-symbols.woff2") format("woff2")',
      descriptors: {
        style: "normal",
        weight: "400",
        display: "block",
        unicodeRange: SYMBOL_UNICODE_RANGE,
      },
    });
  });

  it("skips loading the fallback WOFF2 when a local Nerd Font renders PUA glyphs", () => {
    const { loadMock } = installFakeFontFace();
    HTMLCanvasElement.prototype.getContext = vi.fn(() => {
      let currentFont = "";
      return {
        clearRect: () => {},
        fillStyle: "",
        set font(value: string) {
          currentFont = value;
        },
        textBaseline: "",
        fillText: () => {},
        getImageData: () => ({
          data: new Uint8ClampedArray(
            currentFont.includes("Nerd") ? [255, 255, 255, 255] : [0, 0, 0, 255],
          ),
        }),
      } as unknown as CanvasRenderingContext2D;
    }) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    const onReady = vi.fn();
    warmSymbolFont({
      nerdFontStack: '"JetBrainsMono Nerd Font Mono"',
      fontSize: 13,
      onReady,
    });

    expect(loadMock).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalled();
  });

  it("loads the fallback WOFF2 and fires onReady when no local Nerd Font is installed", async () => {
    const { loadMock } = installFakeFontFace();
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      clearRect: () => {},
      fillStyle: "",
      font: "",
      textBaseline: "",
      fillText: () => {},
      getImageData: () => ({
        data: new Uint8ClampedArray([0, 0, 0, 255]),
      }),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    const onReady = vi.fn();
    warmSymbolFont({
      nerdFontStack: '"JetBrainsMono Nerd Font Mono"',
      fontSize: 14,
      onReady,
    });

    expect(loadMock).toHaveBeenCalledWith('14px "BB FT Nerd Symbols"', "\ue0a0");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onReady).toHaveBeenCalledTimes(1);
  });
});
