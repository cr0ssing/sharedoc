import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { Maximize2Icon, Minimize2Icon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { BAR_CLASS, ToolButton } from "./annotate-toolbar";
import { useToastClearance } from "./toast-clearance";
import type { BottomDockState } from "./use-fullscreen";

/** Top bar: enter fullscreen (the document fills the window, bars and sidebars hidden). */
export function FullscreenToggle({ onEnter }: { onEnter: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Fullscreen"
          onClick={onEnter}
          data-testid="fullscreen"
          data-fullscreen-trigger
        >
          <Maximize2Icon />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Fullscreen</TooltipContent>
    </Tooltip>
  );
}

/** "Exit fullscreen" in a bottom bar (`tabStop`: its own tab stop, else reached with the arrow keys). */
export function ExitFullscreenButton({ onExit, tabStop }: { onExit: () => void; tabStop?: boolean }) {
  return (
    <ToolButton label="Exit fullscreen" tabStop={tabStop} testId="exit-fullscreen" onClick={onExit}>
      <Minimize2Icon />
    </ToolButton>
  );
}

/** The bottom bar in fullscreen when there is no annotate toolbar (old versions): only "Exit". */
export function FullscreenBar({
  onExit,
  hidden,
  rootRef,
}: {
  onExit: () => void;
  /** Auto-hidden right now (toasts need not keep clear of it). */
  hidden: boolean;
  /** Attach to measure its height (the document area's `bottomInset`). */
  rootRef: (el: HTMLDivElement | null) => void;
}) {
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
  useToastClearance(hidden ? null : rootEl);
  return (
    <div
      ref={(el) => {
        rootRef(el);
        setRootEl(el);
      }}
      className="flex w-full flex-col items-center"
    >
      <div role="toolbar" aria-label="Fullscreen" className={BAR_CLASS}>
        <ExitFullscreenButton onExit={onExit} tabStop />
      </div>
    </div>
  );
}

/** The floating bars at the bottom of the document area, auto-hidden as `dock` says. */
export function BottomDock({ dock, children }: { dock: BottomDockState; children: ReactNode }) {
  const { autoHide, shown } = dock;
  return (
    <>
      {autoHide && (
        <div
          aria-hidden
          className="absolute inset-x-0 bottom-0 z-20 h-3 coarse:h-6"
          onPointerEnter={dock.reveal}
          onPointerDown={dock.reveal}
          onPointerLeave={dock.hideLater}
          data-testid="fullscreen-reveal"
        />
      )}
      <div
        className={cn(
          "pointer-events-none absolute inset-x-0 bottom-[max(12px,env(safe-area-inset-bottom))] z-30 flex flex-col items-center px-2",
          autoHide && "transition duration-200 ease-out motion-reduce:transition-none",
          !shown && "translate-y-[calc(100%+12px)] opacity-0 **:pointer-events-none!",
        )}
        data-dock-hidden={!shown || undefined}
        onPointerEnter={autoHide ? dock.reveal : undefined}
        onPointerLeave={autoHide ? dock.hideLater : undefined}
        onFocus={autoHide ? dock.onFocus : undefined}
        onBlur={autoHide ? dock.onBlur : undefined}
        data-testid="bottom-dock"
      >
        {children}
      </div>
    </>
  );
}
