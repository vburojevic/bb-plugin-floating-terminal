// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, mountPluginContentScripts } from "@get-bb/plugin-sdk/testing/app";
import { windowController, type WindowCommand } from "./lib/controller";

// The window chunk fails on its first import, as a dropped connection would.
const chunk = vi.hoisted(() => ({ fail: true, seen: [] as WindowCommand[] }));
vi.mock("@/components/floating-terminal", async () => {
  if (chunk.fail) throw new Error("chunk failed to load");
  const { useEffect } = await import("react");
  const { windowController } = await import("./lib/controller");
  return {
    FloatingTerminal: () => {
      useEffect(() => windowController.setHandler((command) => chunk.seen.push(command)), []);
      return null;
    },
  };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

afterEach(() => {
  windowController.hide();
  document.body.innerHTML = "";
});

describe("window chunk load failure", () => {
  it("drops the command that opened it, so a later open does not replay it", async () => {
    const captured = await loadPluginApp(() => import("./app"));
    const mounted = await mountPluginContentScripts(captured, { pluginId: "floating-terminal" });
    try {
      await captured.messageActions[0]!.run({
        threadId: "thr-1",
        message: { text: "```bash\nrm -rf build\n```" },
      } as never);
      await settle();
      expect(windowController.isOpen()).toBe(false);

      chunk.fail = false;
      windowController.toggle();
      await settle();
      expect(windowController.isOpen()).toBe(true);
      expect(chunk.seen).toEqual([]);
    } finally {
      await mounted.lifecycle.dispose();
    }
  });
});
