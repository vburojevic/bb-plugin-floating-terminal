// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import { windowController, type WindowCommand } from "./lib/controller";

// Avoid mounting xterm canvas/DOM inside the content-script container test.
vi.mock("@/components/floating-terminal", () => ({
  FloatingTerminal: () => null,
}));

afterEach(() => {
  windowController.hide();
  document.body.innerHTML = "";
});

describe("floating-terminal app entry", () => {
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
});
