// Touch scrolling with momentum fling for xterm 6.
//
// xterm 6 replaced its overflow-scrolled viewport with VS Code's
// SmoothScrollableElement, which listens for wheel events only. On touch
// screens this controller translates single-finger vertical drags into whole
// line deltas via `consumeScrollPixels`, carrying sub-line residuals and an
// optional rAF momentum glide on release (disabled under prefers-reduced-motion).
import { consumeScrollPixels } from "./scroll";

/** Under this distance a touch is treated as a tap, not a scroll. */
const TOUCH_SLOP_PX = 3;
/** Per-frame decay of a fling. 0.94 glides for about half a second. */
const FLING_DECAY = 0.94;
/** Stop the fling once it is barely moving. */
const FLING_MIN_PX = 0.35;
/** Cap fling speed so a fast flick does not overshoot the whole scrollback. */
const FLING_MAX_PX_PER_FRAME = 90;

export interface TouchScrollOptions {
  container: HTMLElement;
  getCellHeight: () => number;
  onScrollLines: (lines: number) => void;
}

export class TouchScrollController {
  private readonly container: HTMLElement;
  private readonly getCellHeight: () => number;
  private readonly onScrollLines: (lines: number) => void;
  private disposed = false;
  private flingFrame: number | null = null;
  private touch = {
    active: false,
    id: -1,
    lastY: 0,
    residual: 0,
    velocity: 0,
    movedPx: 0,
  };

  constructor(options: TouchScrollOptions) {
    this.container = options.container;
    this.getCellHeight = options.getCellHeight;
    this.onScrollLines = options.onScrollLines;
    const listenerOptions = { passive: false } as const;
    this.container.addEventListener("touchstart", this.onTouchStart, listenerOptions);
    this.container.addEventListener("touchmove", this.onTouchMove, listenerOptions);
    this.container.addEventListener("touchend", this.onTouchEnd, listenerOptions);
    this.container.addEventListener("touchcancel", this.onTouchEnd, listenerOptions);
  }

  private consumePixels(dy: number): void {
    const step = consumeScrollPixels(
      this.touch.residual,
      dy,
      this.getCellHeight(),
    );
    this.touch.residual = step.residual;
    if (step.lines !== 0) this.onScrollLines(step.lines);
  }

  private readonly onTouchStart = (event: TouchEvent): void => {
    this.stopFling();
    // Two fingers is a pinch or a system gesture; leave it alone.
    if (event.touches.length !== 1) {
      this.touch.active = false;
      return;
    }
    const point = event.touches[0]!;
    this.touch = {
      active: true,
      id: point.identifier,
      lastY: point.clientY,
      residual: 0,
      velocity: 0,
      movedPx: 0,
    };
  };

  private readonly onTouchMove = (event: TouchEvent): void => {
    if (!this.touch.active || this.disposed) return;
    const point = Array.from(event.touches).find(
      (candidate) => candidate.identifier === this.touch.id,
    );
    if (point === undefined) return;

    // Dragging the content down walks back through history, so a downward
    // finger produces a negative line delta.
    const dy = this.touch.lastY - point.clientY;
    this.touch.lastY = point.clientY;
    this.touch.movedPx += Math.abs(dy);
    if (this.touch.movedPx < TOUCH_SLOP_PX) return;

    event.preventDefault();
    this.touch.velocity = dy;
    this.consumePixels(dy);
  };

  private readonly onTouchEnd = (): void => {
    if (!this.touch.active) return;
    this.touch.active = false;
    if (this.touch.movedPx < TOUCH_SLOP_PX) return;
    const velocity = Math.max(
      -FLING_MAX_PX_PER_FRAME,
      Math.min(FLING_MAX_PX_PER_FRAME, this.touch.velocity),
    );
    if (Math.abs(velocity) < FLING_MIN_PX) return;
    this.startFling(velocity);
  };

  private startFling(initial: number): void {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    let velocity = initial;
    const step = (): void => {
      if (this.disposed) return;
      this.consumePixels(velocity);
      velocity *= FLING_DECAY;
      if (Math.abs(velocity) < FLING_MIN_PX) {
        this.flingFrame = null;
        return;
      }
      this.flingFrame = window.requestAnimationFrame(step);
    };
    this.flingFrame = window.requestAnimationFrame(step);
  }

  private stopFling(): void {
    if (this.flingFrame === null) return;
    window.cancelAnimationFrame(this.flingFrame);
    this.flingFrame = null;
  }

  dispose(): void {
    this.disposed = true;
    this.stopFling();
    this.container.removeEventListener("touchstart", this.onTouchStart);
    this.container.removeEventListener("touchmove", this.onTouchMove);
    this.container.removeEventListener("touchend", this.onTouchEnd);
    this.container.removeEventListener("touchcancel", this.onTouchEnd);
  }
}
