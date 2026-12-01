// The floating terminal window.
//
// All React: one component owns open state (via the external controller) and
// the tab list (via the tabs reducer), delegating window geometry, host theme
// tracking, and scrollback search to dedicated hooks, and rendering the tab
// bar, one TerminalView per open tab, and a teaching empty state.
//
// Nothing renders until the window is first opened; from then on it stays
// mounted even while hidden, which is what keeps every tab's scrollback alive.
// Show/hide is a CSS transition driven by data-state.
//
// The element tree is two boxes on purpose. The outer one is positioned and
// owns the resize handles, which straddle its edge; the inner one is the
// rounded, clipped surface. With the handles inside the clip they sat on top
// of the title bar, and the top-right corner handle swallowed part of the hide
// button.
import {
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { toast } from "sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import { EmptyState } from "@/components/empty-state";
import { FindBar } from "@/components/find-bar";
import { KeyToolbar } from "@/components/key-toolbar";
import { TabBar } from "@/components/tab-bar";
import { TerminalView } from "@/components/terminal-view";
import {
  Pill,
  PillBar,
  ShortcutsPanel,
  TerminalMenu,
} from "@/components/terminal-overlays";
import { WindowMenu } from "@/components/window-menu";
import { useHostTheme } from "@/hooks/use-host-theme";
import { useTerminalFind } from "@/hooks/use-terminal-find";
import { useWindowFrame } from "@/hooks/use-window-frame";
import { quoteForAgent } from "@/lib/commands";
import {
  composerBridge,
  hostContext,
  windowController,
  type HostContext,
  type WindowCommand,
} from "@/lib/controller";
import { RESIZE_EDGES } from "@/lib/frame";
import { copyText } from "@/lib/host";
import { resolvedPluginId } from "@/lib/portal-scope";
import { clampFontSize, loadFontOverride, saveFontOverride } from "@/lib/prefs";
import { preloadPumpModule } from "@/lib/pump-chunk";
import type { TerminalPump } from "@/lib/pump";
import {
  arrowSequence,
  isTabCycleKey,
  tabCycleDirection,
  windowChord,
  type ToolbarKey,
} from "@/lib/keys";
import { createRpcClient } from "@/lib/rpc";
import type { ScopeOption } from "@/lib/scopes";
import { emptyTabs, tabsReducer, type TabStatus } from "@/lib/tabs";
import type { rpcContract } from "../server";

const PLUGIN_ID = resolvedPluginId();

/** Long enough that a per-prompt title setter costs one rename, not dozens. */
const TITLE_RENAME_DEBOUNCE_MS = 500;

/** Geometry for openTab before any pump exists; the first fit corrects it. */
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

/** "Send output to the agent" without a selection: the recent tail, not 10k lines. */
const AGENT_TAIL_LINES = 120;

/**
 * A fresh shell is still drawing its first prompt when its first bytes land;
 * text pasted before the line editor is up would arrive without the bracketed
 * paste mode that keeps a multi-line command from running line by line.
 */
const FIRST_PROMPT_SETTLE_MS = 250;

export function FloatingTerminal() {
  const open = useSyncExternalStore(
    windowController.subscribe,
    windowController.isOpen,
  );
  const context = useSyncExternalStore(hostContext.subscribe, hostContext.get);
  const composerAvailable = useSyncExternalStore(
    composerBridge.subscribe,
    composerBridge.available,
  );

  const rpcRef = useRef(createRpcClient<typeof rpcContract>(PLUGIN_ID));
  const rpc = rpcRef.current;

  /**
   * Below bb's own compact-viewport breakpoint the window becomes a sheet: it
   * fills the viewport minus one inset, styles.css owns the geometry, and drag
   * and resize are never installed. Everything else about it is unchanged.
   */
  const sheet = useIsCompactViewport();
  const sheetRef = useRef(sheet);
  sheetRef.current = sheet;

  const [state, dispatch] = useReducer(tabsReducer, emptyTabs);
  const [scopes, setScopes] = useState<ScopeOption[]>([]);
  const [recentScopeKeys, setRecentScopeKeys] = useState<string[]>([]);
  /** The directory in view — the thread's worktree, or the project. */
  const [here, setHere] = useState<ScopeOption | null>(null);
  const [settingFontSize, setSettingFontSize] = useState(13);
  const [fontOverride, setFontOverride] = useState<number | null>(loadFontOverride);
  const fontSize = fontOverride ?? settingFontSize;
  const [shortcutEnabled, setShortcutEnabled] = useState(true);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  /** Whether the active tab sits at the newest output; drives the pill. */
  const [atBottom, setAtBottom] = useState(true);
  /** Output has landed below the parked view since it was parked. */
  const [newOutput, setNewOutput] = useState(false);
  const [selection, setSelection] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  /** The label of a directory a shell is being started in, while it is. */
  const [starting, setStarting] = useState<string | null>(null);
  /**
   * BB appends the plugin stylesheet to <head> without awaiting its load, so
   * anything rendered before it arrives paints unstyled — a full-width block of
   * raw markup at the end of <body> that snaps away when the CSS lands. Staying
   * out of the DOM until the window is first opened removes that window
   * entirely, and costs nothing for a session where it is never used.
   */
  const [mounted, setMounted] = useState(false);
  /** One frame behind `mounted`, so the first open still animates in. */
  const [armed, setArmed] = useState(false);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const pumps = useRef(new Map<string, TerminalPump>());
  /**
   * Restarts already in flight. The restart button and the Enter-at-a-dead-
   * prompt path can both fire for the same tab, and each extra call creates a
   * PTY that no tab strip will ever show.
   */
  const restarting = useRef(new Set<string>());
  /** Text waiting for a freshly opened shell's first prompt. */
  const pendingPaste = useRef<{ terminalId: string; text: string } | null>(null);
  const liveTabsRef = useRef(new Set<string>());
  const pasteTimersRef = useRef(new Set<number>());
  const revisionRef = useRef(0);
  revisionRef.current = state.revision;

  const {
    maximized,
    toggleMaximize,
    fitVersion,
    onSnap,
    onResetPosition,
    setEdgeRef,
  } = useWindowFrame({ rootRef, headerRef, mounted, open, sheet });

  const xtermTheme = useHostTheme(rootRef, mounted);
  const surface = xtermTheme?.background ?? null;

  // ------------------------------------------------------------- server io

  // Mirrored into a ref so the stable useCallbacks below read the *current*
  // active tab rather than whichever render created them — otherwise a new
  // shell is always seeded at the 80x24 default instead of the window's real
  // size, and briefly mis-wraps until the first resize lands.
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = state.activeId;
  const tabsRef = useRef(state.tabs);
  tabsRef.current = state.tabs;

  const geometry = useCallback(() => {
    const activeId = activeIdRef.current;
    const pump = activeId === null ? null : pumps.current.get(activeId);
    return pump === undefined || pump === null
      ? { cols: DEFAULT_COLS, rows: DEFAULT_ROWS }
      : { cols: pump.cols(), rows: pump.rows() };
  }, []);

  const activePump = useCallback((): TerminalPump | null => {
    const activeId = activeIdRef.current;
    if (activeId === null) return null;
    return pumps.current.get(activeId) ?? null;
  }, []);

  const {
    findOpen,
    findQuery,
    findOptions,
    findResults,
    openFind,
    closeFind,
    onFindQueryChange,
    onFindOptionsChange,
    onFindNext,
    onFindPrevious,
    onSearchResults,
  } = useTerminalFind({ activeId: state.activeId, activePump, pumps });

  /**
   * Pull the server's view of the world. Its tab list is the only thing that
   * evicts a ghost — a tab whose shell died while the window was closed, or
   * that another bb client closed. Ordering is handled by the snapshot's
   * revision, so a slow reply simply loses to a newer one.
   */
  const sync = useCallback(async () => {
    try {
      const result = await rpc.call("init");
      setScopes(result.scopes);
      setRecentScopeKeys(result.recentScopeKeys);
      setSettingFontSize(result.prefs.fontSize);
      setShortcutEnabled(result.prefs.shortcutEnabled);
      dispatch({ type: "synced", snapshot: result.snapshot });
    } catch {
      toast.error("Floating Terminal could not reach its backend.");
    }
  }, [rpc]);

  /** Ask the server what "here" means for a route. Null when it means nothing. */
  const resolveHere = useCallback(
    async (where: HostContext): Promise<ScopeOption | null> => {
      if (where.projectId === null && where.threadId === null) return null;
      try {
        return (await rpc.call("context", where)).here;
      } catch {
        return null;
      }
    },
    [rpc],
  );

  const openTab = useCallback(
    async (scopeKey: string, label?: string): Promise<string | null> => {
      setStarting(label ?? "a new directory");
      try {
        setSuppressTerminalFocus(false);
        const result = await rpc.call("openTab", { scopeKey, ...geometry() });
        dispatch({
          type: "synced",
          snapshot: result.snapshot,
          focusId: result.opened.terminalId,
        });
        return result.opened.terminalId;
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "Could not start a shell",
        );
        void sync();
        return null;
      } finally {
        setStarting(null);
      }
    },
    [rpc, sync, geometry],
  );

  const pickScope = useCallback(
    (scopeKey: string) => {
      const scope =
        scopes.find((entry) => entry.key === scopeKey) ??
        (here?.key === scopeKey ? here : undefined);
      void openTab(scopeKey, scope?.label);
    },
    [scopes, here, openTab],
  );

  /**
   * A shell where the person is. With nothing to go on (a settings page), the
   * picker opens instead of guessing.
   */
  const openHere = useCallback(
    async (where: HostContext): Promise<string | null> => {
      const scope = await resolveHere(where);
      if (scope === null) {
        if (tabsRef.current.length > 0) setNewMenuOpen(true);
        return null;
      }
      setHere(scope);
      return openTab(scope.key, scope.label);
    },
    [resolveHere, openTab],
  );

  const closeTab = useCallback(
    async (terminalId: string) => {
      try {
        const result = await rpc.call("closeTab", { terminalId });
        dispatch({ type: "synced", snapshot: result.snapshot });
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "Could not close the shell",
        );
        void sync();
      }
    },
    [rpc, sync],
  );

  const restartTab = useCallback(
    async (terminalId: string) => {
      if (restarting.current.has(terminalId)) return;
      restarting.current.add(terminalId);
      try {
        setSuppressTerminalFocus(false);
        const result = await rpc.call("restartTab", {
          terminalId,
          ...geometry(),
        });
        dispatch({
          type: "synced",
          snapshot: result.snapshot,
          focusId: result.restarted.terminalId,
        });
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "Could not restart the shell",
        );
        // The tab is unrecoverable if the server no longer knows it; a resync
        // removes it rather than leaving a dead row the user cannot revive.
        void sync();
      } finally {
        restarting.current.delete(terminalId);
      }
    },
    [rpc, sync, geometry],
  );

  const nameTab = useCallback(
    (terminalId: string, name: string | null) => {
      setRenamingId(null);
      const current = tabsRef.current.find((tab) => tab.terminalId === terminalId);
      if (current === undefined || current.customName === name) return;
      dispatch({ type: "named", terminalId, customName: name });
      void rpc
        .call("nameTab", { terminalId, name })
        .then((result) => dispatch({ type: "synced", snapshot: result.snapshot }))
        .catch((error: unknown) => {
          toast.error(error instanceof Error ? error.message : "Could not rename the tab");
          void sync();
        });
      activePump()?.focus();
    },
    [rpc, sync, activePump],
  );

  const moveTab = useCallback(
    (terminalId: string, toIndex: number) => {
      dispatch({ type: "moved", terminalId, toIndex });
      void rpc
        .call("moveTab", { terminalId, toIndex })
        .then((result) => dispatch({ type: "synced", snapshot: result.snapshot }))
        .catch(() => void sync());
    },
    [rpc, sync],
  );

  useEffect(() => {
    setCtrlArmed(false);
  }, [state.activeId]);

  useEffect(() => {
    windowController.setTabCount(state.tabs.length);
  }, [state.tabs.length]);

  const [suppressTerminalFocus, setSuppressTerminalFocus] = useState(false);

  const selectTab = useCallback(
    (terminalId: string, options?: { focusTerminal?: boolean }) => {
      const focusTerminal = options?.focusTerminal ?? true;
      setSuppressTerminalFocus(!focusTerminal);
      dispatch({ type: "activated", terminalId });
      if (focusTerminal && terminalId === activeIdRef.current) {
        pumps.current.get(terminalId)?.focus();
      }
      void rpc.call("setActiveTab", { terminalId }).catch(() => {
        // Persistence only; the client already switched.
      });
    },
    [rpc],
  );

  /**
   * Cmd/Ctrl+Shift+[ and ] step through the strip with wrap-around. Handled on
   * the window rather than in the pump so it also works with a tab, the picker,
   * or the find bar focused; the pump only declines to eat the key.
   */
  const cycleTab = useCallback(
    (delta: 1 | -1) => {
      const tabs = tabsRef.current;
      if (tabs.length < 2) return;
      const index = tabs.findIndex((tab) => tab.terminalId === activeIdRef.current);
      const next = tabs[(index + delta + tabs.length) % tabs.length];
      if (next !== undefined) selectTab(next.terminalId);
    },
    [selectTab],
  );

  const onWindowKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!isTabCycleKey(event)) return;
      event.preventDefault();
      const direction = tabCycleDirection(event);
      if (direction !== null) cycleTab(direction);
    },
    [cycleTab],
  );

  // ----------------------------------------------------------------- init

  useEffect(() => {
    if (open) {
      preloadPumpModule();
      setMounted(true);
    }
  }, [open]);

  // A freshly inserted element has no previous value to transition from, so
  // the entrance is painted in one step unless the closed state renders first.
  useEffect(() => {
    if (!mounted || armed) return;
    const raf = window.requestAnimationFrame(() => setArmed(true));
    return () => window.cancelAnimationFrame(raf);
  }, [mounted, armed]);

  // Every open re-syncs: directories change, and a shell can die while the
  // window is hidden. While open, realtime signals from other clients/devices
  // also trigger a sync when their revision is newer than ours.
  useEffect(() => {
    if (!open) return;
    void sync();
    return windowController.subscribeRemoteTabs((remoteRevision) => {
      if (remoteRevision === null || remoteRevision > revisionRef.current) {
        void sync();
      }
    });
  }, [open, sync]);

  // Drop focus and close transient overlays immediately when hiding the window
  // so no modal trap (e.g. ShortcutsPanel) stays active inside the inert dialog.
  useEffect(() => {
    if (open) return;
    setShortcutsOpen(false);
    setRenamingId(null);
    setMenuAt(null);
    setSuppressTerminalFocus(false);
    const active = document.activeElement as HTMLElement | null;
    if (active !== null && rootRef.current?.contains(active)) {
      active.blur();
    }
  }, [open]);

  // "Here" follows the route while the window is open, and is re-asked on
  // every open: a thread's worktree can be created after the thread is.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void resolveHere(context).then((scope) => {
      if (!cancelled) setHere(scope);
    });
    return () => {
      cancelled = true;
    };
  }, [open, context, resolveHere]);

  const openHereRef = useRef(openHere);
  openHereRef.current = openHere;

  useEffect(() => {
    if (!shortcutEnabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const chord = windowChord(event);
      if (chord === null) return;
      event.preventDefault();
      if (chord === "toggle") {
        windowController.toggle();
      } else {
        windowController.show();
        void openHereRef.current(hostContext.get());
      }
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () =>
      window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [shortcutEnabled]);

  // --------------------------------------------------------------- render

  const scheduleSettledPaste = useCallback((terminalId: string, text: string) => {
    const timer = window.setTimeout(() => {
      pasteTimersRef.current.delete(timer);
      const pump = pumps.current.get(terminalId);
      if (pump !== undefined) pasteInto(pump, text);
    }, FIRST_PROMPT_SETTLE_MS);
    pasteTimersRef.current.add(timer);
  }, []);

  const onStatus = useCallback(
    (terminalId: string, status: TabStatus, detail: string | null) => {
      if (status === "live") liveTabsRef.current.add(terminalId);
      else liveTabsRef.current.delete(terminalId);
      dispatch({ type: "status", terminalId, status, detail });
      const waiting = pendingPaste.current;
      if (status === "live" && waiting?.terminalId === terminalId) {
        pendingPaste.current = null;
        scheduleSettledPaste(terminalId, waiting.text);
      }
    },
    [scheduleSettledPaste],
  );

  const onPumpReady = useCallback((terminalId: string, pump: TerminalPump) => {
    pumps.current.set(terminalId, pump);
  }, []);

  const onPumpGone = useCallback((terminalId: string) => {
    pumps.current.delete(terminalId);
    liveTabsRef.current.delete(terminalId);
  }, []);

  useEffect(
    () => () => {
      for (const timer of pasteTimersRef.current) window.clearTimeout(timer);
      pasteTimersRef.current.clear();
    },
    [],
  );

  const onRequestRestart = useCallback(
    (terminalId: string) => void restartTab(terminalId),
    [restartTab],
  );

  // A shell that sets its title on every prompt would otherwise put a rename
  // round trip behind every command, so coalesce and drop no-ops. Keyed by
  // terminal so two busy tabs cannot cancel each other's pending rename.
  const titleTimers = useRef(new Map<string, number>());
  const lastTitles = useRef(new Map<string, string | null>());

  const onTitle = useCallback(
    (terminalId: string, title: string | null) => {
      if (lastTitles.current.get(terminalId) === title) return;
      lastTitles.current.set(terminalId, title);
      // A tab the user named keeps that name; the server ignores the rename
      // anyway, so do not send it.
      const tab = tabsRef.current.find((entry) => entry.terminalId === terminalId);
      if (tab?.customName != null) return;
      const pending = titleTimers.current.get(terminalId);
      if (pending !== undefined) window.clearTimeout(pending);
      titleTimers.current.set(
        terminalId,
        window.setTimeout(() => {
          titleTimers.current.delete(terminalId);
          void rpc
            .call("renameTab", { terminalId, title })
            .then((result) =>
              dispatch({ type: "synced", snapshot: result.snapshot }),
            )
            .catch(() => {
              // A name is cosmetic; let the next snapshot settle it.
            });
        }, TITLE_RENAME_DEBOUNCE_MS),
      );
    },
    [rpc],
  );

  useEffect(
    () => () => {
      for (const timer of titleTimers.current.values()) {
        window.clearTimeout(timer);
      }
    },
    [],
  );

  const hide = useCallback(() => windowController.hide(), []);

  /**
   * A menu that closes under a pointer leaves focus on nothing at all. Put it
   * back at the prompt — unless something in the window took it on purpose
   * (the find field, a rename, the shortcut sheet), or a keyboard close handed
   * it back to the trigger.
   */
  const refocusSoon = useCallback(() => {
    // On a phone, focusing the terminal raises the software keyboard; closing
    // a menu is not a request to type.
    if (sheetRef.current) return;
    window.setTimeout(() => {
      const focused = document.activeElement;
      const root = rootRef.current;
      if (root !== null && focused !== null && focused !== document.body && root.contains(focused)) {
        return;
      }
      if (windowController.isOpen()) activePump()?.focus();
    }, 0);
  }, [activePump]);

  const onScrollState = useCallback(
    (terminalId: string, tabAtBottom: boolean, tabNewOutput: boolean) => {
      if (terminalId !== activeIdRef.current) return;
      setAtBottom(tabAtBottom);
      setNewOutput(tabNewOutput);
    },
    [],
  );

  const onActivity = useCallback(
    (terminalId: string, activity: "output" | "bell") => {
      // The window being hidden is "not looking" too, for the bell at least.
      if (terminalId === activeIdRef.current && windowController.isOpen()) return;
      dispatch({ type: "activity", terminalId, activity });
    },
    [],
  );

  const onSelection = useCallback((terminalId: string, text: string) => {
    if (terminalId === activeIdRef.current) setSelection(text);
  }, []);

  const onContextMenu = useCallback((terminalId: string, x: number, y: number) => {
    // The sheet has no right-click menu of its own; leave the platform's.
    if (sheetRef.current || terminalId !== activeIdRef.current) return false;
    const body = bodyRef.current;
    if (body === null) return false;
    const rect = body.getBoundingClientRect();
    setMenuAt({ x: x - rect.left, y: y - rect.top });
    return true;
  }, []);

  // Switching tabs: the pill and selection state belong to the new tab, and
  // until its pump reports otherwise the safe assumption is "at the prompt".
  useEffect(() => {
    setAtBottom(true);
    setNewOutput(false);
    setSelection("");
    setMenuAt(null);
  }, [state.activeId]);

  // ------------------------------------------------------- text in and out

  /**
   * Hand text to the agent: into the composer of the thread in view, fenced,
   * with focus there so the question can be typed straight after it.
   */
  const sendToAgent = useCallback((text: string) => {
    const body = text.replace(/\s+$/, "");
    if (body === "") return;
    const composer = composerBridge.pick(hostContext.get().threadId);
    if (composer === null) {
      copyText(body);
      toast("Copied — there is no composer on screen to send it to.");
      return;
    }
    composer.insert(quoteForAgent(body), { at: "end", block: true });
    composer.focus();
    // A sheet covers the composer it just wrote into.
    if (sheetRef.current) windowController.hide();
    toast.success("Added to the composer");
  }, []);

  const sendActiveToAgent = useCallback(() => {
    const pump = activePump();
    if (pump === null) return;
    const picked = pump.getSelection();
    const text =
      picked.trim() !== "" ? picked : pump.tailText(AGENT_TAIL_LINES);
    pump.clearSelection();
    sendToAgent(text);
  }, [activePump, sendToAgent]);

  const copyAll = useCallback(() => {
    const text = activePump()?.allText() ?? "";
    if (text === "") {
      toast("Nothing to copy yet.");
      return;
    }
    copyText(text);
    toast.success("Copied the whole scrollback");
  }, [activePump]);

  const pasteFromClipboard = useCallback(async () => {
    const pump = activePump();
    if (pump === null) return;
    try {
      const text = await navigator.clipboard.readText();
      if (!windowController.isOpen() || activePump() !== pump) return;
      if (text !== "") pump.paste(text);
      pump.focus();
    } catch {
      toast.error("Clipboard is not available here.");
    }
  }, [activePump]);

  const clearActive = useCallback(() => {
    const pump = activePump();
    pump?.clear();
    pump?.focus();
  }, [activePump]);

  const duplicateActiveTab = useCallback(() => {
    const current = tabsRef.current.find(
      (tab) => tab.terminalId === activeIdRef.current,
    );
    if (current === undefined) return;
    void openTab(current.scopeKey, current.label);
  }, [openTab]);

  // -------------------------------------------------------- commands from bb

  const handleCommand = useCallback(
    (command: WindowCommand) => {
      switch (command.kind) {
        case "new-here":
          void openHere(command.context);
          return;
        case "pick":
          // The empty state is already the picker; otherwise open the + menu
          // once the window has painted, so it has an anchor to drop from.
          if (tabsRef.current.length > 0) {
            window.requestAnimationFrame(() => setNewMenuOpen(true));
          }
          return;
        case "paste": {
          const pump = activePump();
          if (pump !== null) {
            pasteInto(pump, command.text);
            return;
          }
          void openHere(command.context).then((terminalId) => {
            if (terminalId === null) {
              copyText(command.text);
              toast("Copied — pick a directory and paste it into the new shell.");
              return;
            }
            // Guard against a fast local WebSocket attaching and reporting
            // "live" before this promise continuation ran.
            if (liveTabsRef.current.has(terminalId)) {
              scheduleSettledPaste(terminalId, command.text);
            } else {
              pendingPaste.current = { terminalId, text: command.text };
            }
          });
          return;
        }
        case "restart":
          if (activeIdRef.current !== null) void restartTab(activeIdRef.current);
          return;
        case "clear":
          clearActive();
          return;
        case "find":
          window.requestAnimationFrame(openFind);
          return;
        case "close":
          if (activeIdRef.current !== null) void closeTab(activeIdRef.current);
          return;
        case "duplicate":
          duplicateActiveTab();
          return;
        case "rename":
          window.requestAnimationFrame(() => {
            if (activeIdRef.current !== null) setRenamingId(activeIdRef.current);
          });
          return;
        case "next-tab":
          cycleTab(1);
          return;
        case "prev-tab":
          cycleTab(-1);
          return;
      }
    },
    [
      openHere,
      activePump,
      scheduleSettledPaste,
      restartTab,
      clearActive,
      openFind,
      closeTab,
      duplicateActiveTab,
      cycleTab,
    ],
  );

  useEffect(() => windowController.setHandler(handleCommand), [handleCommand]);

  // ------------------------------------------------------------ key toolbar

  const onToolbarKey = useCallback(
    (key: ToolbarKey) => {
      const pump = activePump();
      if (pump === null) return;
      switch (key.kind) {
        case "send":
          pump.send(key.send ?? "");
          return;
        case "arrow":
          pump.send(
            arrowSequence(key.direction ?? "up", pump.applicationCursorKeys()),
          );
          return;
        case "modifier":
          pump.setCtrlArmed(!ctrlArmed);
          return;
        case "action":
          if (key.id === "dismiss") {
            pump.blur();
            return;
          }
          if (key.id === "find") {
            openFind();
            return;
          }
          if (key.id === "paste") pasteFromClipboard();
          return;
      }
    },
    [activePump, ctrlArmed, openFind, pasteFromClipboard],
  );

  const onCtrlArmed = useCallback((value: boolean) => setCtrlArmed(value), []);

  const onNewHereRequested = useCallback(() => {
    void openHereRef.current(hostContext.get());
  }, []);

  const onFontSize = useCallback((next: number | null) => {
    const value = next === null ? null : clampFontSize(next);
    setFontOverride(value);
    saveFontOverride(value);
  }, []);

  // A bare ~ means nothing once there is more than one machine.
  const showHosts = new Set(scopes.map((scope) => scope.hostName)).size > 1;
  const activeTab = state.tabs.find((tab) => tab.terminalId === state.activeId) ?? null;
  const hasSelection = selection.trim() !== "";

  if (!mounted) return null;

  return (
    <TooltipProvider delayDuration={400} skipDelayDuration={250}>
      {/* Only the sheet gets a scrim. The desktop window is deliberately
          non-modal — bb stays usable behind it — but at this width the sheet
          covers nearly everything, so a blurred backdrop is what makes it read
          as one layer above the app rather than a panel welded to it. */}
      {sheet ? (
        <div
          className="bb-ft-backdrop"
          data-state={open && armed ? "open" : "closed"}
          aria-hidden="true"
          onPointerDown={hide}
        />
      ) : null}
      <div
        ref={rootRef}
        role="dialog"
        // Non-modal on purpose: the point of this window is that bb stays
        // usable behind it, so it must not read as a focus trap.
        aria-modal="false"
        aria-label="Floating terminal"
        aria-hidden={!open}
        inert={!open}
        data-state={open && armed ? "open" : "closed"}
        data-layout={sheet ? "sheet" : "window"}
        data-maximized={maximized ? "" : undefined}
        onKeyDown={onWindowKeyDown}
        // Stacking lives in styles.css, where the backdrop and window are kept in
        // one place relative to bb's own layers.
        className="bb-ft-window fixed"
      >
        <div className="bb-ft-surface flex size-full flex-col overflow-hidden text-card-foreground">
          <div
            ref={headerRef}
            data-bb-ft-handle=""
            // The title-bar convention from every desktop OS. Interactive
            // children (tabs, buttons, the picker) stop the double-click the
            // same way they stop the drag.
            onDoubleClick={(event) => {
              if (sheet) return;
              const target = event.target as HTMLElement | null;
              if (target?.closest("[data-no-drag]") != null) return;
              toggleMaximize();
            }}
          >
            <TabBar
              tabs={state.tabs}
              activeId={state.activeId}
              scopes={scopes}
              recentScopeKeys={recentScopeKeys}
              here={here}
              showHosts={showHosts}
              maximize={
                sheet
                  ? null
                  : {
                      on: maximized,
                      toggle: toggleMaximize,
                    }
              }
              newMenuOpen={newMenuOpen}
              onNewMenuOpenChange={(next) => {
                setNewMenuOpen(next);
                if (next) void resolveHere(hostContext.get()).then(setHere);
                else refocusSoon();
              }}
              renamingId={renamingId}
              onSelect={selectTab}
              onClose={(terminalId) => void closeTab(terminalId)}
              onNewTab={pickScope}
              onStartRename={(terminalId) => {
                selectTab(terminalId);
                setRenamingId(terminalId);
              }}
              onRename={nameTab}
              onCancelRename={() => {
                setRenamingId(null);
                activePump()?.focus();
              }}
              onMove={moveTab}
              onHide={hide}
              actions={
                <WindowMenu
                  hasTab={activeTab !== null}
                  onRename={() => {
                    if (activeTab !== null) setRenamingId(activeTab.terminalId);
                  }}
                  onDuplicate={duplicateActiveTab}
                  onRestart={() => {
                    if (state.activeId !== null) void restartTab(state.activeId);
                  }}
                  onClear={clearActive}
                  onFind={openFind}
                  onCopyAll={copyAll}
                  onSendToAgent={composerAvailable ? sendActiveToAgent : null}
                  fontSize={fontSize}
                  fontCustomised={fontOverride !== null}
                  onFontSize={onFontSize}
                  layout={
                    sheet
                      ? null
                      : {
                          maximized,
                          onToggleMaximize: toggleMaximize,
                          onSnap,
                          onReset: onResetPosition,
                        }
                  }
                  onShortcuts={() => setShortcutsOpen(true)}
                  onClosed={refocusSoon}
                />
              }
            />
          </div>

          <div
            ref={bodyRef}
            className="bb-ft-body relative min-h-0 flex-1"
            style={surface === null ? undefined : { backgroundColor: surface }}
          >
            {state.tabs.map((tab) => (
              <TerminalView
                key={tab.terminalId}
                rpc={rpc}
                terminalId={tab.terminalId}
                mode={
                  !open
                    ? "paused"
                    : tab.terminalId === state.activeId
                      ? "active"
                      : "background"
                }
                fontSize={fontSize}
                theme={xtermTheme}
                suppressAutoFocus={
                  suppressTerminalFocus ||
                  renamingId !== null ||
                  shortcutsOpen ||
                  findOpen
                }
                fitVersion={fitVersion}
                onStatus={onStatus}
                onTitle={onTitle}
                onCtrlArmed={onCtrlArmed}
                onFindRequested={openFind}
                onPasteRequested={pasteFromClipboard}
                onScrollState={onScrollState}
                onSearchResults={onSearchResults}
                onActivity={onActivity}
                onSelection={onSelection}
                onContextMenu={onContextMenu}
                onRequestRestart={onRequestRestart}
                onToggleRequested={hide}
                onNewHereRequested={onNewHereRequested}
                copyText={copyText}
                onPumpReady={onPumpReady}
                onPumpGone={onPumpGone}
              />
            ))}
            {findOpen && state.tabs.length > 0 ? (
              <FindBar
                query={findQuery}
                options={findOptions}
                results={findResults}
                onQueryChange={onFindQueryChange}
                onOptionsChange={onFindOptionsChange}
                onNext={onFindNext}
                onPrevious={onFindPrevious}
                onClose={closeFind}
              />
            ) : null}

            {state.tabs.length > 0 ? (
              <PillBar>
                {hasSelection ? (
                  <>
                    <Pill
                      icon="Copy"
                      onClick={() => {
                        if (activePump()?.copySelection() === true) toast.success("Copied");
                      }}
                    >
                      Copy
                    </Pill>
                    {composerAvailable ? (
                      <Pill icon="Sent" tone="accent" onClick={sendActiveToAgent}>
                        Ask the agent
                      </Pill>
                    ) : null}
                  </>
                ) : !atBottom ? (
                  // Parked in history while output may still be arriving below.
                  <Pill
                    icon="ChevronsDown"
                    tone={newOutput ? "accent" : undefined}
                    onClick={() => {
                      activePump()?.scrollToBottom();
                      activePump()?.focus();
                    }}
                  >
                    {newOutput ? "New output" : "Latest"}
                  </Pill>
                ) : null}
                {starting !== null ? (
                  <span className="bb-ft-pill bb-ft-pill-quiet" aria-live="polite">
                    <span className="bb-ft-spinner bb-ft-spinner-small" aria-hidden="true" />
                    Starting {starting}…
                  </span>
                ) : null}
              </PillBar>
            ) : null}

            {state.tabs.length === 0 ? (
              <EmptyState
                scopes={scopes}
                recentScopeKeys={recentScopeKeys}
                here={here}
                showHosts={showHosts}
                starting={starting}
                onPick={pickScope}
              />
            ) : null}

            {state.tabs.length > 0 && !sheet ? (
              <TerminalMenu
                at={menuAt}
                hasSelection={hasSelection}
                canSendToAgent={composerAvailable}
                onOpenChange={(next) => {
                  if (!next) {
                    setMenuAt(null);
                    refocusSoon();
                  }
                }}
                onCopy={() => void activePump()?.copySelection()}
                onPaste={pasteFromClipboard}
                onSelectAll={() => activePump()?.selectAll()}
                onSendToAgent={sendActiveToAgent}
                onFind={openFind}
                onClear={clearActive}
              />
            ) : null}

            {shortcutsOpen ? (
              <ShortcutsPanel
                onClose={() => {
                  setShortcutsOpen(false);
                  const pump = activePump();
                  if (pump !== null) {
                    pump.focus();
                  } else {
                    rootRef.current
                      ?.querySelector<HTMLElement>('[aria-label="More actions"]')
                      ?.focus();
                  }
                }}
              />
            ) : null}
          </div>

          {/* Only where the keys are actually missing, and only once there is a
              shell to send them to. */}
          {sheet && state.tabs.length > 0 ? (
            <KeyToolbar ctrlArmed={ctrlArmed} onKey={onToolbarKey} />
          ) : null}
        </div>

        {sheet || maximized
          ? null
          : RESIZE_EDGES.map((edge) => (
              <div
                key={edge}
                ref={(node) => setEdgeRef(edge, node)}
                className="bb-ft-edge"
                data-bb-ft-edge={edge}
                aria-hidden="true"
              />
            ))}
      </div>
    </TooltipProvider>
  );
}

/**
 * Type text in at the prompt. A shell that has not asked for bracketed paste
 * would run a multi-line paste line by line as it lands, so that case goes to
 * the clipboard instead and the person pastes it when they are ready.
 */
function pasteInto(pump: TerminalPump, text: string): void {
  if (text.includes("\n") && !pump.bracketedPaste()) {
    copyText(text);
    toast("Copied instead of pasted", {
      description:
        "This shell would run a multi-line paste line by line. Paste it yourself when you are ready.",
    });
    return;
  }
  pump.paste(text);
  pump.focus();
}
