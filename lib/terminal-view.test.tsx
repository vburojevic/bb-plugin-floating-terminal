// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalView } from "../components/terminal-view";
import type { TerminalPump } from "./pump";
import { setPumpModuleLoader } from "./pump-chunk";

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root !== null) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  setPumpModuleLoader(null);
});

describe("TerminalView first load", () => {
  it("starts the pump in the window's mode when the chunk lands after the first render", async () => {
    // A pump starts paused, like the real one, and only connects or polls
    // once something moves it out of paused.
    const modeAtStart: string[] = [];
    class FakePump {
      mode = "paused";
      setMode(mode: string) {
        this.mode = mode;
      }
      focus() {}
      fit() {}
      start() {
        modeAtStart.push(this.mode);
      }
      setFontSize() {}
      refreshTheme() {}
      dispose() {}
    }
    let resolveChunk: (module: typeof import("./pump")) => void = () => {};
    setPumpModuleLoader(
      () =>
        new Promise((resolve) => {
          resolveChunk = resolve;
        }),
    );
    const raf = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        callback(0);
        return 1;
      });

    try {
      // The window opens on this tab: mode is already "active" on the first
      // render, and the mode effect runs before the chunk has loaded.
      await act(async () => {
        root!.render(
          <TerminalView
            rpc={{} as never}
            terminalId="term_1"
            mode="active"
            fontSize={13}
            theme={null}
            fitVersion={0}
            onStatus={() => {}}
            onTitle={() => {}}
            onCtrlArmed={() => {}}
            onFindRequested={() => {}}
            onScrollState={() => {}}
            onSearchResults={() => {}}
            onActivity={() => {}}
            onSelection={() => {}}
            onContextMenu={() => false}
            onRequestRestart={() => {}}
            onToggleRequested={() => {}}
            onNewHereRequested={() => {}}
            copyText={() => {}}
            onPumpReady={() => {}}
            onPumpGone={() => {}}
          />,
        );
      });

      await act(async () => {
        resolveChunk({ TerminalPump: FakePump } as unknown as typeof import("./pump"));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(modeAtStart).toEqual(["active"]);
    } finally {
      raf.mockRestore();
    }
  });
});

describe("TerminalView chunk load retry", () => {
  it("shows an inline Retry button after a transient chunk load failure and recovers without remounting", async () => {
    let loadCount = 0;
    let pumpConstructed = 0;
    let disposed = 0;
    let focused = 0;
    const setMode = vi.fn();
    class FakePump {
      constructor() {
        pumpConstructed += 1;
      }
      setMode = setMode;
      focus() {
        focused += 1;
      }
      fit() {}
      start() {}
      setFontSize() {}
      refreshTheme() {}
      dispose() {
        disposed += 1;
      }
    }

    setPumpModuleLoader(async () => {
      loadCount += 1;
      if (loadCount === 1) throw new Error("chunk fetch failed");
      return { TerminalPump: FakePump } as unknown as typeof import("./pump");
    });

    const onStatus = vi.fn();
    const onPumpReady = vi.fn();
    const onPumpGone = vi.fn();

    await act(async () => {
      root!.render(
        <TerminalView
          rpc={{} as never}
          terminalId="term_1"
          mode="active"
          fontSize={13}
          theme={null}
          fitVersion={0}
          onStatus={onStatus}
          onTitle={() => {}}
          onCtrlArmed={() => {}}
          onFindRequested={() => {}}
          onScrollState={() => {}}
          onSearchResults={() => {}}
          onActivity={() => {}}
          onSelection={() => {}}
          onContextMenu={() => false}
          onRequestRestart={() => {}}
          onToggleRequested={() => {}}
          onNewHereRequested={() => {}}
          copyText={() => {}}
          onPumpReady={onPumpReady as (id: string, pump: TerminalPump) => void}
          onPumpGone={onPumpGone}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const panel = container!.querySelector('[role="tabpanel"]');
    expect(panel?.id).toBe("bb-ft-panel-term_1");
    expect(panel?.getAttribute("aria-hidden")).toBe("false");

    const alert = container!.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("chunk fetch failed");
    expect(onStatus).toHaveBeenCalledWith("term_1", "error", "chunk fetch failed");
    expect(pumpConstructed).toBe(0);

    const retryButton = container!.querySelector("button");
    expect(retryButton?.textContent).toBe("Retry");

    await act(async () => {
      retryButton!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container!.querySelector('[role="alert"]')).toBeNull();
    expect(loadCount).toBe(2);
    expect(pumpConstructed).toBe(1);
    expect(setMode).toHaveBeenCalledWith("active");
    expect(focused).toBe(1);
    expect(onPumpReady).toHaveBeenCalledTimes(1);
    expect(disposed).toBe(0);
  });
});
