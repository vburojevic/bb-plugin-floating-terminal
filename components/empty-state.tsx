// The floating window's empty state when no shells are open.
//
// Its job is to get you into a shell in one click and to answer the one
// question that changes how you use it: whether closing the window kills your
// work. Everything else stays quiet.
import { Icon } from "@/components/ui/icon";
import { ShellPicker } from "@/components/shell-picker";
import { MOD } from "@/components/window-menu";
import type { ScopeOption } from "@/lib/scopes";

export interface EmptyStateProps {
  scopes: ScopeOption[];
  recentScopeKeys: string[];
  here: ScopeOption | null;
  showHosts: boolean;
  starting: string | null;
  onPick: (scopeKey: string) => void;
}

export function EmptyState({
  scopes,
  recentScopeKeys,
  here,
  showHosts,
  starting,
  onPick,
}: EmptyStateProps) {
  if (starting !== null) {
    return (
      <div className="flex size-full flex-col items-center justify-center gap-3 p-4 text-center">
        <span className="bb-ft-spinner" aria-hidden="true" />
        <p className="text-xs text-muted-foreground" aria-live="polite">
          Starting a shell in <span className="text-foreground">{starting}</span>…
        </p>
      </div>
    );
  }

  return (
    // A column, not a row: `items-center` on a row container sizes the child
    // from its content, so a long directory list grew past the window and got
    // centre-clipped — the heading scrolled off the top edge and the list could
    // not scroll. As a column with `min-h-0` the child shrinks to the available
    // height instead, and the list inside it scrolls.
    <div className="flex size-full min-h-0 flex-col items-center justify-center overflow-hidden p-4">
      {/* Centred while it fits, filling and scrolling once it does not. */}
      <div className="flex min-h-0 w-full min-w-0 max-w-md flex-col gap-3">
        <div className="flex shrink-0 items-start gap-3 px-1">
          <span className="bb-ft-empty-mark" aria-hidden="true">
            <Icon name="Terminal" className="size-4" />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="text-sm font-medium text-foreground">Start a shell</h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Pick where it runs. Shells keep going while this window is hidden.
            </p>
          </div>
        </div>
        <ShellPicker
          scopes={scopes}
          recentScopeKeys={recentScopeKeys}
          here={here}
          showHosts={showHosts}
          onPick={onPick}
          fill
          className="bb-ft-empty-picker min-h-0 flex-1"
        />
        <p className="bb-ft-hints shrink-0" aria-hidden="true">
          <span>
            <kbd className="bb-ft-kbd">Ctrl+`</kbd> show/hide
          </span>
          <span>
            <kbd className="bb-ft-kbd">Ctrl+Shift+`</kbd> shell here
          </span>
          <span>
            <kbd className="bb-ft-kbd">{MOD}F</kbd> find
          </span>
        </p>
      </div>
    </div>
  );
}
