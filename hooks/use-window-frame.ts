// Window geometry, drag/resize gestures, snapping, maximize, and mobile
// visualViewport tracking for the floating terminal.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  clampFrame,
  installDrag,
  installResize,
  loadFrame,
  resetFrame,
  RESIZE_EDGES,
  saveFrame,
  snapFrame,
  type Edge,
  type Frame,
  type SnapTarget,
} from "@/lib/frame";
import { trackVisualViewport } from "@/lib/viewport";

/** Maximized keeps a sliver of app visible, so it still reads as a window. */
const MAX_GUTTER = 16;

export interface UseWindowFrameOptions {
  rootRef: RefObject<HTMLDivElement | null>;
  headerRef: RefObject<HTMLDivElement | null>;
  mounted: boolean;
  open: boolean;
  sheet: boolean;
}

export function useWindowFrame({
  rootRef,
  headerRef,
  mounted,
  open,
  sheet,
}: UseWindowFrameOptions) {
  /** Window mode only. Never persisted: a maximized session is a mood, not a layout. */
  const [maximized, setMaximized] = useState(false);
  const [fitVersion, setFitVersion] = useState(0);

  const edgeRefs = useRef(new Map<Edge, HTMLDivElement>());
  const sheetRef = useRef(sheet);
  sheetRef.current = sheet;
  const maximizedRef = useRef(maximized);
  maximizedRef.current = maximized;

  // Geometry lives in a ref (the drag handlers read and write it every pointer
  // move) and is mirrored onto the element directly — re-rendering React 60
  // times a second to move a window is the wrong tool.
  const frameRef = useRef<Frame>(loadFrame());

  const applyFrame = useCallback(
    (next: Frame) => {
      const node = rootRef.current;
      if (sheetRef.current) {
        // Hand geometry back to the stylesheet. Inline styles outrank a class,
        // so leaving the last desktop frame here would pin the sheet to a
        // 760x460 box in the corner.
        //
        // And do not record the frame while the sheet owns layout. Every window
        // resize runs the stored frame through clampFrame, so at phone width the
        // remembered desktop geometry was being clamped to the phone's width.
        if (node !== null) {
          node.style.removeProperty("left");
          node.style.removeProperty("top");
          node.style.removeProperty("width");
          node.style.removeProperty("height");
        }
        return;
      }
      frameRef.current = next;
      if (node === null) return;
      // Maximized paints its own geometry but must not overwrite the remembered
      // frame — restore has to put the window back exactly where it was.
      const rect = maximizedRef.current
        ? {
            x: MAX_GUTTER,
            y: MAX_GUTTER,
            width: window.innerWidth - 2 * MAX_GUTTER,
            height: window.innerHeight - 2 * MAX_GUTTER,
          }
        : next;
      node.style.left = `${rect.x}px`;
      node.style.top = `${rect.y}px`;
      node.style.width = `${rect.width}px`;
      node.style.height = `${rect.height}px`;
    },
    [rootRef],
  );

  const commitFrame = useCallback(
    (next: Frame) => {
      applyFrame(next);
      saveFrame(next);
      setFitVersion((version) => version + 1);
    },
    [applyFrame],
  );

  useEffect(() => {
    if (sheet) setMaximized(false);
  }, [sheet]);

  // Install pointer-capture drag and edge resize handles in non-maximized desktop mode.
  useEffect(() => {
    const header = headerRef.current;
    if (header === null || sheet || maximized) return;
    const aborter = new AbortController();
    const options = {
      getFrame: () => frameRef.current,
      onChange: applyFrame,
      onCommit: commitFrame,
      onActive: (gesture: "drag" | "resize" | null) => {
        const node = rootRef.current;
        if (node === null) return;
        if (gesture === null) delete node.dataset.gesture;
        else node.dataset.gesture = gesture;
      },
    };
    installDrag(header, options, aborter.signal);
    for (const edge of RESIZE_EDGES) {
      const node = edgeRefs.current.get(edge);
      if (node !== undefined) {
        installResize(node, edge, options, aborter.signal);
      }
    }
    return () => aborter.abort();
  }, [rootRef, headerRef, applyFrame, commitFrame, mounted, sheet, maximized]);

  // Coming back from the sheet, re-read saved desktop geometry rather than
  // trusting a frame computed while narrow.
  useEffect(() => {
    applyFrame(sheet ? frameRef.current : loadFrame());
    setFitVersion((version) => version + 1);
  }, [applyFrame, mounted, sheet, maximized]);

  useEffect(() => {
    if (!open) return;
    applyFrame(clampFrame(frameRef.current));
    setFitVersion((version) => version + 1);
  }, [open, applyFrame]);

  // Coalesce window resize events to one rAF per frame.
  useEffect(() => {
    let raf: number | null = null;
    const onResize = () => {
      if (raf !== null) return;
      raf = window.requestAnimationFrame(() => {
        raf = null;
        applyFrame(clampFrame(frameRef.current));
      });
    };
    window.addEventListener("resize", onResize);
    return () => {
      if (raf !== null) window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", onResize);
    };
  }, [applyFrame]);

  // Only the sheet tracks visualViewport so the prompt stays above the iOS keyboard.
  useEffect(() => {
    const node = rootRef.current;
    if (!sheet || node === null) return;
    return trackVisualViewport(node, () => {
      setFitVersion((version) => version + 1);
    });
  }, [rootRef, sheet, mounted]);

  const toggleMaximize = useCallback(() => {
    setMaximized((value) => !value);
  }, []);

  const onSnap = useCallback(
    (target: SnapTarget) => {
      maximizedRef.current = false;
      setMaximized(false);
      commitFrame(snapFrame(target));
    },
    [commitFrame],
  );

  const onResetPosition = useCallback(() => {
    maximizedRef.current = false;
    setMaximized(false);
    const next = resetFrame();
    applyFrame(next);
    setFitVersion((version) => version + 1);
  }, [applyFrame]);

  const setEdgeRef = useCallback((edge: Edge, node: HTMLDivElement | null) => {
    if (node === null) edgeRefs.current.delete(edge);
    else edgeRefs.current.set(edge, node);
  }, []);

  return {
    maximized,
    toggleMaximize,
    fitVersion,
    onSnap,
    onResetPosition,
    setEdgeRef,
  };
}
