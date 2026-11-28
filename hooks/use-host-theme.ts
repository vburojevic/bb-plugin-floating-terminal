// Resolve bb's live theme tokens once per actual palette change, coalesced via
// rAF, so unrelated <html> style edits (such as modal scroll locks) never
// repaint mounted terminals.
import { useEffect, useState, type RefObject } from "react";
import type { ITheme } from "@xterm/xterm";
import { resolveTerminalTheme, themesEqual } from "@/lib/theme";

export function useHostTheme(
  rootRef: RefObject<HTMLDivElement | null>,
  mounted: boolean,
): ITheme | null {
  const [xtermTheme, setXtermTheme] = useState<ITheme | null>(null);

  useEffect(() => {
    const node = rootRef.current;
    if (!mounted || node === null) return;
    const refresh = () => {
      const next = resolveTerminalTheme(node).xterm;
      setXtermTheme((prev) => (themesEqual(prev, next) ? prev : next));
    };
    refresh();
    let raf: number | null = null;
    const observer = new MutationObserver(() => {
      if (raf !== null) return;
      raf = window.requestAnimationFrame(() => {
        raf = null;
        refresh();
      });
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    return () => {
      if (raf !== null) window.cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [rootRef, mounted]);

  return xtermTheme;
}
