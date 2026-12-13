// bb-plugin-floating-terminal — frontend entry.
//
// The window itself is a content script that mounts its React root into
// document.body, outside bb's component tree. Around it:
//
// - a host-rendered button in the sidebar footer next to Settings;
// - three invisible app overlays that *can* read bb's React context, and report
//   what the window cannot see on its own: which thread is in view (so "a
//   shell here" means its worktree), which composers are on screen (so
//   terminal output can be handed to the agent), and realtime tab signals (so
//   open windows across devices stay in sync);
// - palette commands, listed under Plugins and rebindable in Settings ->
//   Keyboard;
// - "Paste into terminal" on chat messages and selections.
//
// All of it drives the same external controller, so nothing depends on mount
// order.
//
// The window itself (React UI, menus, the picker) is a separate chunk, fetched
// once bb's startup has settled and rendered on the first open. bb's boot only
// pays for this file: the bridges, the commands, and the Ctrl+` listener.
import { createElement, useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  definePluginApp,
  useBbContext,
  useComposers,
  useRealtime,
  useRealtimeConnectionState,
  type PluginCommandContext,
  type PluginCommandRegistration,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { commandFromSelection, extractCommand } from "@/lib/commands";
import {
  composerBridge,
  hostContext,
  windowController,
  type ComposerHandle,
  type HostContext,
} from "@/lib/controller";
import { windowChord } from "@/lib/keys";
import { rootScopeAttributes } from "@/lib/portal-scope";
import { preloadPumpModule } from "@/lib/pump-chunk";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";

/** Reports the route, so "here" can mean the thread's own worktree. */
function ContextBridge() {
  const context = useBbContext() as Partial<HostContext> | undefined;
  const projectId = context?.projectId ?? null;
  const threadId = context?.threadId ?? null;
  useEffect(() => {
    hostContext.set({ projectId, threadId });
  }, [projectId, threadId]);
  return null;
}

/** Reports the composers on screen, so output can be handed to the agent. */
function ComposerBridge() {
  const composers: readonly ComposerHandle[] = useComposers();
  useEffect(() => {
    composerBridge.set(composers);
  }, [composers]);
  useEffect(() => () => composerBridge.set([]), []);
  return null;
}

/** Relays live tab changes and realtime reconnects into the floating window. */
function RealtimeBridge() {
  const connectionState = useRealtimeConnectionState();
  const sawConnected = useRef(false);
  useRealtime("tabs", (payload) => {
    const revision =
      typeof payload === "object" &&
      payload !== null &&
      typeof (payload as { revision?: unknown }).revision === "number"
        ? (payload as { revision: number }).revision
        : null;
    windowController.notifyRemoteTabs(revision);
  });
  useEffect(() => {
    if (connectionState === "connected") {
      if (sawConnected.current) windowController.notifyRemoteTabs(null);
      sawConnected.current = true;
    }
  }, [connectionState]);
  return null;
}

type WindowModule = typeof import("@/components/floating-terminal");

let windowModule: Promise<WindowModule> | null = null;

/** The window chunk, imported once; a failed import is retried next time. */
function loadWindowModule(): Promise<WindowModule> {
  if (windowModule !== null) return windowModule;
  const pending = import("@/components/floating-terminal");
  windowModule = pending;
  pending.catch(() => {
    if (windowModule === pending) windowModule = null;
  });
  return pending;
}

/** After bb's own boot work, then in an idle slot. Returns a cancel. */
const PREFETCH_DELAY_MS = 2000;
const PREFETCH_IDLE_TIMEOUT_MS = 3000;

function whenStartupSettles(run: () => void): () => void {
  let idle: number | null = null;
  const timer = window.setTimeout(() => {
    if (typeof window.requestIdleCallback === "function") {
      idle = window.requestIdleCallback(run, { timeout: PREFETCH_IDLE_TIMEOUT_MS });
    } else {
      run();
    }
  }, PREFETCH_DELAY_MS);
  return () => {
    window.clearTimeout(timer);
    if (idle !== null) window.cancelIdleCallback(idle);
  };
}

function contextOf(command: PluginCommandContext): HostContext {
  return { projectId: command.projectId ?? null, threadId: command.threadId ?? null };
}

export default definePluginApp((app) => {
  app.contentScripts.register({
    id: "floating-window",
    mount({ signal }) {
      const container = document.createElement("div");
      const scope = rootScopeAttributes();
      container.setAttribute("data-bb-plugin-root", scope["data-bb-plugin-root"]);
      container.setAttribute("data-bb-plugin", scope["data-bb-plugin"]);
      document.body.append(container);

      // The window chunk is fetched once bb's startup has settled, the way bb
      // loads its own lazy surfaces, so it never competes with bb's boot and
      // is already in memory by the first open. Opening before then loads it
      // on the spot, alongside the xterm chunk rather than after it. Commands
      // that arrive first wait in the controller's queue until the window
      // registers its handler.
      let root: Root | null = null;
      let rendering = false;
      const render = () => {
        if (rendering || signal.aborted) return;
        rendering = true;
        preloadPumpModule();
        loadWindowModule().then(
          ({ FloatingTerminal }) => {
            if (signal.aborted) return;
            stopWatching();
            root = createRoot(container);
            root.render(createElement(FloatingTerminal));
          },
          () => {
            // Leave it closed and let the next open try again.
            rendering = false;
            windowController.hide();
            toast.error("Floating Terminal could not load. Try opening it again.");
          },
        );
      };
      const stopWatching = windowController.subscribe(() => {
        if (windowController.isOpen()) render();
      });
      if (windowController.isOpen()) render();
      const cancelPrefetch = whenStartupSettles(() => {
        void loadWindowModule().catch(() => {
          // The first open tries again, and says so if that fails too.
        });
      });

      // Here rather than in the window, so the chord works before its chunk
      // has loaded. The window reports the server's on/off preference.
      window.addEventListener(
        "keydown",
        (event) => {
          if (!windowController.shortcutEnabled()) return;
          const chord = windowChord(event);
          if (chord === null) return;
          event.preventDefault();
          if (chord === "toggle") windowController.toggle();
          else windowController.dispatch({ kind: "new-here", context: hostContext.get() });
        },
        { capture: true, signal },
      );

      signal.addEventListener(
        "abort",
        () => {
          stopWatching();
          cancelPrefetch();
          // Unmount off the current task: React refuses to unmount a root
          // while it is rendering, which is exactly when a reload can land.
          const mounted = root;
          if (mounted !== null) queueMicrotask(() => mounted.unmount());
          container.remove();
        },
        { once: true },
      );
    },
  });

  app.slots.sidebarFooterAction({
    id: "toggle",
    title: "Terminal (Ctrl+`)",
    icon: "Terminal",
    run() {
      windowController.toggle();
    },
  });

  // Separate overlays, so a host change that breaks one hook cannot take the
  // others down with it: bb contains a crash to the overlay that threw.
  app.slots.experimental_appOverlay({ id: "context", component: ContextBridge });
  app.slots.experimental_appOverlay({ id: "composers", component: ComposerBridge });
  app.slots.experimental_appOverlay({ id: "realtime", component: RealtimeBridge });

  const commands: PluginCommandRegistration[] = [
    {
      id: "toggle",
      title: "Floating Terminal: Show or hide",
      run: () => windowController.toggle(),
    },
    {
      id: "new-here",
      title: "Floating Terminal: New shell here (this thread's worktree)",
      run: (context) =>
        windowController.dispatch({ kind: "new-here", context: contextOf(context) }),
    },
    {
      id: "new",
      title: "Floating Terminal: New shell in…",
      run: () => windowController.dispatch({ kind: "pick" }),
    },
    {
      id: "duplicate",
      title: "Floating Terminal: Duplicate tab",
      isAvailable: () => windowController.hasTabs(),
      run: () => windowController.dispatch({ kind: "duplicate" }),
    },
    {
      id: "close",
      title: "Floating Terminal: Close active tab",
      isAvailable: () => windowController.hasTabs(),
      run: () => windowController.dispatch({ kind: "close" }),
    },
    {
      id: "rename",
      title: "Floating Terminal: Rename tab",
      isAvailable: () => windowController.hasTabs(),
      run: () => windowController.dispatch({ kind: "rename" }),
    },
    {
      id: "next-tab",
      title: "Floating Terminal: Next tab",
      isAvailable: () => windowController.hasMultipleTabs(),
      run: () => windowController.dispatch({ kind: "next-tab" }),
    },
    {
      id: "prev-tab",
      title: "Floating Terminal: Previous tab",
      isAvailable: () => windowController.hasMultipleTabs(),
      run: () => windowController.dispatch({ kind: "prev-tab" }),
    },
    {
      id: "find",
      title: "Floating Terminal: Find in scrollback",
      isAvailable: () => windowController.hasTabs(),
      run: () => windowController.dispatch({ kind: "find" }),
    },
    {
      id: "clear",
      title: "Floating Terminal: Clear scrollback",
      isAvailable: () => windowController.hasTabs(),
      run: () => windowController.dispatch({ kind: "clear" }),
    },
    {
      id: "restart",
      title: "Floating Terminal: Restart shell",
      isAvailable: () => windowController.hasTabs(),
      run: () => windowController.dispatch({ kind: "restart" }),
    },
  ];
  for (const command of commands) app.commands.register(command);

  // The command lands at the prompt and waits for Enter: an agent's
  // suggestion is something to read before it runs, not to run for you.
  app.slots.messageAction({
    id: "paste-into-terminal",
    title: "Paste into terminal",
    icon: "Terminal",
    run({ threadId, message, selectedText }) {
      const text =
        selectedText !== undefined
          ? commandFromSelection(selectedText)
          : extractCommand(message.text);
      if (text === null) {
        toast("No command to paste", {
          description: "Select one, or use this on a message with a shell code block.",
        });
        return;
      }
      windowController.dispatch({
        kind: "paste",
        text,
        context: { threadId, projectId: hostContext.get().projectId },
      });
    },
  });
});
