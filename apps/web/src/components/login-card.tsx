import { ProviderButtons } from "@/components/account-menu";
import { cn } from "@/lib/utils";
import type { AboutAuth } from "@sharedoc/shared";
import type { ReactNode } from "react";

/** A card asking to log in, with one button per provider (restricted docs, account pages, uploads). */
export function LoginCard({
  auth,
  icon,
  title,
  children,
  returnTo,
  className,
  testId,
  footer,
}: {
  auth: AboutAuth;
  icon: ReactNode;
  title: string;
  children: ReactNode;
  returnTo?: string;
  className?: string;
  testId?: string;
  footer?: ReactNode;
}) {
  return (
    <div
      className={cn("w-full max-w-sm rounded-2xl border bg-background p-6 shadow-sm sm:p-8", className)}
      data-testid={testId}
    >
      <div className="mb-5 flex size-11 items-center justify-center rounded-xl bg-primary/10 text-primary">
        {icon}
      </div>
      <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
      <div className="mt-1.5 text-sm text-pretty text-muted-foreground">{children}</div>
      <div className="mt-6">
        <ProviderButtons auth={auth} returnTo={returnTo} />
      </div>
      {footer && <div className="mt-4 text-center text-xs text-muted-foreground">{footer}</div>}
    </div>
  );
}
