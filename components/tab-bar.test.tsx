// @vitest-environment jsdom
import { act, fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TabBar } from "./tab-bar";
import { ShortcutsPanel } from "./terminal-overlays";
import type { TabState } from "@/lib/tabs";

installTestPluginRuntime();

if (typeof HTMLElement.prototype.scrollIntoView !== "function") {
  HTMLElement.prototype.scrollIntoView = () => {};
}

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

function makeTab(id: string, label: string): TabState {
  return {
    terminalId: id,
    scopeKey: `project:${id}`,
    label,
    hostName: "MacBook",
    cwd: `/Users/dev/${label.toLowerCase()}`,
    status: "live",
    statusDetail: null,
    shellTitle: null,
    customName: null,
    activity: "none",
  };
}

describe("TabBar keyboard and roving tabIndex (P3, P5)", () => {
  it("keeps inactive close buttons out of Tab order and lets Enter/Space activate focused Close button", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const tabs = [makeTab("t1", "Home"), makeTab("t2", "Alpha")];
    const { getByRole } = render(
      <TooltipProvider>
        <TabBar
          tabs={tabs}
          activeId="t1"
          scopes={[]}
          recentScopeKeys={[]}
          here={null}
          showHosts={false}
          maximize={null}
          newMenuOpen={false}
          onNewMenuOpenChange={vi.fn()}
          renamingId={null}
          onSelect={onSelect}
          onClose={onClose}
          onNewTab={vi.fn()}
          onStartRename={vi.fn()}
          onRename={vi.fn()}
          onCancelRename={vi.fn()}
          onMove={vi.fn()}
          onHide={vi.fn()}
          actions={null}
        />
      </TooltipProvider>,
    );

    const closeHome = getByRole("button", { name: "Close Home" });
    const closeAlpha = getByRole("button", { name: "Close Alpha" });
    expect(closeHome.tabIndex).toBe(0);
    expect(closeAlpha.tabIndex).toBe(-1);

    // Pressing Enter/Space on Close button must not be intercepted by TabItem's keydown handler.
    closeHome.focus();
    const enterEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    const spaceEvent = new KeyboardEvent("keydown", {
      key: " ",
      bubbles: true,
      cancelable: true,
    });
    closeHome.dispatchEvent(enterEvent);
    closeHome.dispatchEvent(spaceEvent);
    expect(enterEvent.defaultPrevented).toBe(false);
    expect(spaceEvent.defaultPrevented).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();

    // ArrowRight selects next tab with focusTerminal: false so focus stays in tablist.
    const homeTab = getByRole("tab", { name: "Home" });
    homeTab.focus();
    fireEvent.keyDown(homeTab, { key: "ArrowRight" });
    expect(onSelect).toHaveBeenCalledWith("t2", { focusTerminal: false });
  });
});

describe("ShortcutsPanel focus management (P1, S4)", () => {
  it("keeps Tab on the Close button, closes on Escape, and restores opener focus on unmount", () => {
    const opener = document.createElement("button");
    opener.textContent = "More actions";
    document.body.append(opener);
    opener.focus();

    const onClose = vi.fn();
    const { getByRole, unmount } = render(<ShortcutsPanel onClose={onClose} />);
    const closeBtn = getByRole("button", { name: "Close" });
    closeBtn.focus();

    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    const escEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(escEvent);
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => unmount());
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});
