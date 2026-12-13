// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import { windowController, type WindowCommand } from "./lib/controller";

// Avoid mounting xterm canvas/DOM inside the content-script container test.
// The stub counts renders, so tests can see when the window chunk mounted.
const windowRenders = vi.hoisted(() => ({ count: 0, imported: 0 }));
vi.mock("@/components/floating-terminal", () => {
  windowRenders.imported += 1;
  return {
    FloatingTerminal: () => {
      windowRenders.count += 1;
      return null;
    },
  };
});

afterEach(() => {
  windowController.hide();
  windowController.setShortcutEnabled(true);
  windowRenders.count = 0;
  document.body.innerHTML = "";
});

/** Lets the dynamic import and React's first render settle. */
async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function pressChord(shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: shiftKey ? "~" : "`",
    code: "Backquote",
    ctrlKey: true,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  window.dispatchEvent(event);
  return event;
}

describe("floating-terminal app entry", () => {
  // First, while nothing in this file has imported the window chunk yet.
  it("mounts the window chunk, closed, once startup settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const captured = await loadPluginApp(() => import("./app"));
    const mounted = await mountPluginContentScripts(captured, {
      pluginId: "floating-terminal",
    });
    try {
      vi.advanceTimersByTime(1000);
      expect(windowRenders.imported).toBe(0);
      vi.advanceTimersByTime(1500);
      vi.useRealTimers();
      await settle();
      expect(windowRenders.imported).toBe(1);
      expect(windowRenders.count).toBeGreaterThan(0);
      expect(windowController.isOpen()).toBe(false);
    } finally {
      vi.useRealTimers();
      await mounted.lifecycle.dispose();
    }
  });

  it("registers the floating window content script, footer button, overlays, and message action", async () => {
    const captured = await loadPluginApp(() => import("./app"));

    expect(captured.contentScripts.map((entry) => entry.id)).toEqual(["floating-window"]);
    expect(captured.sidebarFooterActions.map((entry) => entry.id)).toEqual(["toggle"]);
    expect(captured.sidebarFooterActions[0]?.icon).toBe("Terminal");
    expect(captured.appOverlays.map((entry) => entry.id)).toEqual([
      "context",
      "composers",
      "realtime",
    ]);
    expect(captured.messageActions.map((entry) => entry.id)).toEqual([
      "paste-into-terminal",
    ]);
  });

  it("stamps root plugin scope attributes on the content-script container and cleans up on dispose", async () => {
    const captured = await loadPluginApp(() => import("./app"));
    const mounted = await mountPluginContentScripts(captured, {
      pluginId: "floating-terminal",
    });

    const container = document.body.querySelector("[data-bb-plugin-root]");
    expect(container).not.toBeNull();
    expect(container?.getAttribute("data-bb-plugin")).toBe("floating-terminal");
    expect(container?.getAttribute("data-bb-plugin-root")).toBe("");

    await mounted.lifecycle.dispose();
    expect(document.body.querySelector("[data-bb-plugin-root]")).toBeNull();
  });

  it("relays realtime tab revisions and reconnects from RealtimeBridge to windowController", async () => {
    const captured = await loadPluginApp(() => import("./app"));
    const realtimeOverlay = captured.appOverlays.find((entry) => entry.id === "realtime");
    expect(realtimeOverlay).toBeDefined();

    const seen: Array<number | null> = [];
    const unsubscribe = windowController.subscribeRemoteTabs((revision) => {
      seen.push(revision);
    });

    const rendered = renderSlot(realtimeOverlay!, {}, {
      pluginId: "floating-terminal",
      realtimeConnectionState: "connected",
    });
    try {
      await rendered.behavior.emitRealtime("tabs", { revision: 4 });
      await rendered.behavior.setRealtimeConnectionState("reconnecting");
      await rendered.behavior.setRealtimeConnectionState("connected");
      expect(seen).toEqual([4, null]);
    } finally {
      rendered.lifecycle.unmount();
      unsubscribe();
    }
  });

  it("toggles the window from the sidebar footer action and pastes commands from messageAction", async () => {
    const captured = await loadPluginApp(() => import("./app"));
    const received: WindowCommand[] = [];
    const release = windowController.setHandler((command) => received.push(command));
    try {
      expect(windowController.isOpen()).toBe(false);
      await captured.sidebarFooterActions[0]!.run({
        projectId: null,
        threadId: null,
        navigate: {} as never,
      } as never);
      expect(windowController.isOpen()).toBe(true);

      await captured.messageActions[0]!.run({
        threadId: "thr-1",
        message: { text: "Run this:\n```bash\nnpm test\n```" },
      } as never);
      expect(received).toEqual([
        {
          kind: "paste",
          text: "npm test",
          context: { threadId: "thr-1", projectId: null },
        },
      ]);
    } finally {
      release();
    }
  });

  it("keeps the window off the boot path until it is opened", async () => {
    const captured = await loadPluginApp(() => import("./app"));
    const mounted = await mountPluginContentScripts(captured, {
      pluginId: "floating-terminal",
    });
    try {
      await settle();
      expect(windowRenders.count).toBe(0);

      windowController.show();
      await settle();
      expect(windowRenders.count).toBeGreaterThan(0);
    } finally {
      await mounted.lifecycle.dispose();
    }
  });

  it("handles Ctrl+` before the window chunk has loaded, and honors the preference", async () => {
    const captured = await loadPluginApp(() => import("./app"));
    const mounted = await mountPluginContentScripts(captured, {
      pluginId: "floating-terminal",
    });
    const received: WindowCommand[] = [];
    try {
      expect(pressChord().defaultPrevented).toBe(true);
      expect(windowController.isOpen()).toBe(true);
      pressChord();
      expect(windowController.isOpen()).toBe(false);

      const release = windowController.setHandler((command) => received.push(command));
      try {
        pressChord(true);
        expect(windowController.isOpen()).toBe(true);
        expect(received).toEqual([
          { kind: "new-here", context: { projectId: null, threadId: null } },
        ]);
      } finally {
        release();
      }

      windowController.hide();
      windowController.setShortcutEnabled(false);
      expect(pressChord().defaultPrevented).toBe(false);
      expect(windowController.isOpen()).toBe(false);
    } finally {
      await mounted.lifecycle.dispose();
    }
    // Disposed: the listener is gone with the content script.
    windowController.setShortcutEnabled(true);
    pressChord();
    expect(windowController.isOpen()).toBe(false);
  });
});
