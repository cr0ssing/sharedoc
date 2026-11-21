import { AccountControl } from "@/components/account-menu";
import { Logo } from "@/components/logo";
import { AppLink, SiteFooter } from "@/components/site-footer";
import { ThemeToggle } from "@/components/theme-toggle";
import { cn } from "@/lib/utils";
import { useEffect, type ReactNode } from "react";

/** Header (logo, account, theme), content column and footer for the account pages. */
export function AppShell({
  title,
  children,
  width = "max-w-3xl",
  center,
}: {
  title: string;
  children: ReactNode;
  width?: string;
  /** Center the content vertically (single cards such as login prompts). */
  center?: boolean;
}) {
  useEffect(() => {
    document.title = `${title} · sharedoc`;
  }, [title]);
  return (
    <div className="flex min-h-svh flex-col bg-surface">
      <header
        className={cn("mx-auto flex h-14 w-full items-center justify-between gap-2 px-4 sm:px-6", width)}
      >
        <AppLink href="/" className="rounded-md">
          <Logo />
        </AppLink>
        <div className="flex items-center gap-1.5">
          <AccountControl />
          <ThemeToggle />
        </div>
      </header>
      <main
        className={cn(
          "mx-auto w-full flex-1 px-4 pt-6 pb-10 sm:px-6 sm:pt-10",
          width,
          center && "flex items-center justify-center pt-4 sm:pt-4",
        )}
      >
        {children}
      </main>
      <SiteFooter />
    </div>
  );
}

/** A titled card section of a page (account settings). */
export function SectionCard({
  title,
  description,
  action,
  children,
  className,
  testId,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <section
      className={cn("rounded-2xl border bg-card p-4 shadow-xs sm:p-5", className)}
      data-testid={testId}
    >
      <div className="mb-4 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">{title}</h2>
          {description && <p className="mt-0.5 text-sm text-pretty text-muted-foreground">{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}
