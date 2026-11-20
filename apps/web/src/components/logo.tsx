import { cn } from "@/lib/utils";

/** App mark: same artwork as the favicon (`public/favicon.svg`, master in `design/icon.svg`). */
export function Logo({ className, withText = true }: { className?: string; withText?: boolean }) {
  return (
    <span className={cn("inline-flex items-center gap-2 font-semibold tracking-tight", className)}>
      <img src="/favicon.svg" alt="" className="size-6 shrink-0" draggable={false} />
      {withText && <span>sharedoc</span>}
    </span>
  );
}
