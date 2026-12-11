import { cn } from "@/lib/utils";
import type { ReactNode } from "react";

/**
 * The header row of the home page's cards (My docs, Recent, Upload, Quickstart, Uploaded from this
 * browser): an optional icon, the title and whatever follows it (a hint, or with `ml-auto` an action
 * on the right), at one height for all, whether or not a button sits in it.
 */
export function CardHeader({
  icon,
  title,
  titleId,
  children,
  className,
}: {
  icon?: ReactNode;
  title: string;
  titleId?: string;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex min-h-12 items-center gap-2 border-b px-4 py-2", className)}>
      {icon && <span className="flex shrink-0 text-muted-foreground [&_svg]:size-4">{icon}</span>}
      <h2 id={titleId} className="shrink-0 text-sm font-semibold">
        {title}
      </h2>
      {children}
    </div>
  );
}
