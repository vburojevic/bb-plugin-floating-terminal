// @vitest-environment jsdom
// Everything the window portals has to stack above the window.
//
// Menus, the phone drawer, dialogs and tooltips render at the end of <body>,
// outside the window, so their z-index competes with the window's own. When
// the window went to z-55 and they stayed at bb's default z-50, the + menu
// opened invisibly behind it (#1). A browser cannot catch that by hit-testing:
// a modal menu turns pointer events off on the rest of the page, so
// elementFromPoint looks straight through the window. The numbers can.
//
// This reads the sources rather than a rendered page, so a component added
// later from bb's registry, which arrives at z-50, fails here first.
//
// The class alone was not enough. Radix positions menus and tooltips in
// a position: fixed wrapper of its own, a stacking context, and gives it the
// z-index it reads off the content as the content mounts. bb's scoped plugin
// CSS reaches the content only after that, so the wrapper got z-index: auto and
// the + menu painted under the window anyway. jsdom applies no CSS at all,
// which is exactly the moment Radix measures in: the rendered checks below see
// only what is set inline.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

installTestPluginRuntime();

if (typeof window.matchMedia !== "function") {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}
if (typeof globalThis.ResizeObserver !== "function") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

const root = join(import.meta.dirname, "..");
const css = readFileSync(join(root, "styles.css"), "utf8");

/** The z-index declared in a rule's own block, e.g. `.bb-ft-window { ... }`. */
function ruleZ(selector: string): number {
  const block = css.match(new RegExp(`^${selector.replace(".", "\\.")} \\{([^}]*)\\}`, "m"));
  const z = block?.[1].match(/z-index:\s*(\d+)/);
  if (!z) throw new Error(`no z-index on ${selector}`);
  return Number(z[1]);
}

/** Vendored components that portal out of the window. */
const portaled = readdirSync(join(root, "components/ui"))
  .filter((name) => name.endsWith(".tsx"))
  .map((name) => ({ name, source: readFileSync(join(root, "components/ui", name), "utf8") }))
  .filter(({ source }) => source.includes("usePortalScopeProps"));

/** Every z-index utility in a source file: `z-50`, `z-[60]`. */
function zUtilities(source: string): number[] {
  return [...source.matchAll(/(?<![\w-])z-(?:(\d+)|\[(\d+)\])(?![\w-])/g)].map((m) =>
    Number(m[1] ?? m[2]),
  );
}

// bb keeps its dialogs and toasts at 70; nothing of ours may climb over them.
const BB_TOP_LAYER = 70;

describe("overlay stacking", () => {
  const windowZ = ruleZ(".bb-ft-window");

  it("finds the portaled overlays to check", () => {
    expect(portaled.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["drawer.tsx", "dropdown-menu.tsx", "tooltip.tsx"]),
    );
  });

  for (const { name, source } of portaled) {
    it(`stacks ${name} above the window and under bb's top layer`, () => {
      const layers = zUtilities(source);
      expect(layers.length, `${name} sets no z-index`).toBeGreaterThan(0);
      for (const z of layers) {
        expect(z, `${name} has z-${z}, at or under the window's ${windowZ}`).toBeGreaterThan(windowZ);
        expect(z).toBeLessThan(BB_TOP_LAYER);
      }
    });
  }
});

/** The z-index Radix gave each positioning wrapper on the page. */
function wrapperLayers(): number[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>("[data-radix-popper-content-wrapper]"),
    (wrapper) => Number.parseInt(wrapper.style.zIndex, 10),
  );
}

describe("overlay wrapper stacking", () => {
  const windowZ = ruleZ(".bb-ft-window");
  afterEach(cleanup);

  function expectAboveWindow(layers: number[], count: number) {
    expect(layers).toHaveLength(count);
    for (const z of layers) {
      expect(z, `a positioning wrapper has z-index ${z}, not above the window's ${windowZ}`).toBeGreaterThan(windowZ);
      expect(z).toBeLessThan(BB_TOP_LAYER);
    }
  }

  it("lifts the menu and its sub menu wrappers above the window", () => {
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger>New shell</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Home</DropdownMenuItem>
          <DropdownMenuSub open>
            <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Elsewhere</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    expectAboveWindow(wrapperLayers(), 2);
  });

  it("lifts the tooltip wrapper above the window", () => {
    render(
      <TooltipProvider>
        <Tooltip open>
          <TooltipTrigger>Home</TooltipTrigger>
          <TooltipContent>~/projects</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    expectAboveWindow(wrapperLayers(), 1);
  });
});
