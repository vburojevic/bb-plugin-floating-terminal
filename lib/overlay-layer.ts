import type { CSSProperties } from "react";

/**
 * The layer every portaled overlay sits on: above the window (z-55 in
 * styles.css) and under bb's dialogs and toasts at 70.
 *
 * Menus and tooltips carry it inline as well as in their `z-[60]` class. Radix
 * copies the content's computed z-index onto its own wrapper once, in a layout
 * effect, as the content mounts. bb scopes this plugin's CSS to an attribute it
 * stamps on the element only after that, so the class matched nothing yet, the
 * wrapper got `z-index: auto`, and the + menu painted under the window. The
 * wrapper is `position: fixed`, a stacking context of its own, so the
 * content's 60 never got to compete. An inline value is there from the first
 * frame, and that is what the wrapper copies.
 */
export const OVERLAY_Z_INDEX = 60;

/** A Radix popper content's style, with the overlay layer set inline. */
export function overlayLayerStyle(style?: CSSProperties): CSSProperties {
  return { zIndex: OVERLAY_Z_INDEX, ...style };
}
