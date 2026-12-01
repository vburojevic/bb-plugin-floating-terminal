// One tab's terminal: a ref'd div that a TerminalPump owns.
//
// Every open tab stays mounted so its xterm buffer and scroll position survive
// tab switches; inactive tabs are display:none and poll slowly (or not at all
// while the window is hidden), so a tab you are not looking at costs little.
//
// The pump itself (xterm + its addons) is loaded on demand from dist/lazy/
// when the window opens, so bb pages that never open a terminal pay none of
// xterm's bundle cost.
import { useEffect, useRef, useState } from "react";
import type { ITheme } from "@xterm/xterm";
import type { PluginRpcClient } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import type { PumpMode, TerminalPump } from "@/lib/pump";
import { loadPumpModule } from "@/lib/pump-chunk";
import type { TabStatus } from "@/lib/tabs";
import type { rpcContract } from "../server";
import { cn } from "@/lib/utils";

export interface TerminalViewProps {
  rpc: PluginRpcClient<typeof rpcContract>;
  terminalId: string;
  /**
   * `active`: window open and this tab selected — fast polling, sizing, focus.
   * `background`: window open, another tab selected. `paused`: window hidden.
   */
  mode: PumpMode;
  fontSize: number;
  /** Shared xterm palette resolved once by the parent window. */
  theme: ITheme | null;
  /** Skip focusing xterm on activation while an overlay or tablist navigation owns focus. */
  suppressAutoFocus?: boolean;
  /** Bumped on window drag/resize commits; the visible pump refits. */
  fitVersion: number;
  onStatus: (terminalId: string, status: TabStatus, detail: string | null) => void;
  /** A normalised OSC title from the shell, or null when it has none. */
  onTitle: (terminalId: string, title: string | null) => void;
  /** The on-screen bar's Ctrl latch changed inside this tab's terminal. */
  onCtrlArmed: (armed: boolean) => void;
  /** Cmd/Ctrl+F landed inside this terminal. */
  onFindRequested: () => void;
  onPasteRequested: () => void;
  /** This tab's viewport reached, or left, the newest output. */
  onScrollState: (terminalId: string, atBottom: boolean, newOutput: boolean) => void;
  /** Live match counts for a search in this tab; null once cleared. */
  onSearchResults: (
    terminalId: string,
    results: { index: number; count: number } | null,
  ) => void;
  onActivity: (terminalId: string, activity: "output" | "bell") => void;
  onSelection: (terminalId: string, text: string) => void;
  onContextMenu: (terminalId: string, x: number, y: number) => boolean;
  onRequestRestart: (terminalId: string) => void;
  onToggleRequested: () => void;
  onNewHereRequested: () => void;
  copyText: (text: string) => void;
  onPumpReady: (terminalId: string, pump: TerminalPump) => void;
  onPumpGone: (terminalId: string) => void;
}

export function TerminalView({
  rpc,
  terminalId,
  mode,
  fontSize,
  theme,
  suppressAutoFocus = false,
  fitVersion,
  onPumpReady,
  onPumpGone,
  ...handlers
}: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pumpRef = useRef<TerminalPump | null>(null);
  const suppressAutoFocusRef = useRef(suppressAutoFocus);
  suppressAutoFocusRef.current = suppressAutoFocus;
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // Callbacks and live props live in refs so the pump effect depends only on
  // terminalId and retry attempt, applying the latest state once the chunk resolves.
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const latestRef = useRef({ mode, fontSize, theme });
  latestRef.current = { mode, fontSize, theme };

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const h = () => handlersRef.current;
    let cancelled = false;
    let raf: number | null = null;
    let pump: TerminalPump | null = null;
    setLoadError(null);

    void loadPumpModule()
      .then(({ TerminalPump: Pump }) => {
        if (cancelled) return;
        const latest = latestRef.current;
        const created = new Pump({
          container,
          rpc,
          terminalId,
          fontSize: latest.fontSize,
          initialMode: latest.mode,
          theme: latest.theme ?? undefined,
          onStatus: (status, detail) => h().onStatus(terminalId, status, detail),
          onTitle: (title) => h().onTitle(terminalId, title),
          onCtrlArmed: (armed) => h().onCtrlArmed(armed),
          onFindRequested: () => h().onFindRequested(),
          onPasteRequested: () => h().onPasteRequested(),
          onScrollState: (bottom, newOutput) =>
            h().onScrollState(terminalId, bottom, newOutput),
          onSearchResults: (results) => h().onSearchResults(terminalId, results),
          onActivity: (activity) => h().onActivity(terminalId, activity),
          onSelection: (text) => h().onSelection(terminalId, text),
          onContextMenu: (x, y) => h().onContextMenu(terminalId, x, y),
          onRequestRestart: () => h().onRequestRestart(terminalId),
          onToggleRequested: () => h().onToggleRequested(),
          onNewHereRequested: () => h().onNewHereRequested(),
          copyText: (text) => h().copyText(text),
        });
        pump = created;
        pumpRef.current = created;
        // The mode effect can run before the lazy pump exists.
        created.setMode(latest.mode);
        onPumpReady(terminalId, created);
        if (latest.mode === "active" && !suppressAutoFocusRef.current) {
          created.focus();
        }

        // Let layout settle before the first fit so cols/rows are real, then
        // replay scrollback and start polling.
        raf = window.requestAnimationFrame(() => {
          raf = null;
          if (cancelled) return;
          created.fit();
          created.start();
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message =
          error instanceof Error ? error.message : "Could not load terminal renderer";
        setLoadError(message);
        h().onStatus(terminalId, "error", message);
      });

    return () => {
      cancelled = true;
      if (raf !== null) window.cancelAnimationFrame(raf);
      if (pump !== null) {
        onPumpGone(terminalId);
        pumpRef.current = null;
        pump.dispose();
      }
    };
    // rpc and initial mode/theme/fontSize are read via refs; updates apply below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalId, attempt]);

  useEffect(() => {
    pumpRef.current?.setMode(mode);
    if (mode === "active" && !suppressAutoFocusRef.current) {
      pumpRef.current?.focus();
    }
  }, [mode]);

  useEffect(() => {
    pumpRef.current?.setFontSize(fontSize);
  }, [fontSize]);

  useEffect(() => {
    if (theme !== null) pumpRef.current?.refreshTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (mode === "active") pumpRef.current?.fit();
  }, [fitVersion, mode]);

  return (
    <div
      role="tabpanel"
      id={`bb-ft-panel-${terminalId}`}
      aria-labelledby={`bb-ft-tab-${terminalId}`}
      aria-hidden={mode !== "active"}
      className={cn("relative size-full", mode === "active" ? "block" : "hidden")}
    >
      <div ref={containerRef} className="size-full" />
      {loadError !== null ? (
        <div
          role="alert"
          className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background/95 p-4 text-center text-xs text-muted-foreground"
        >
          <p>Could not load terminal renderer: {loadError}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setAttempt((n) => n + 1)}
          >
            Retry
          </Button>
        </div>
      ) : null}
    </div>
  );
}
