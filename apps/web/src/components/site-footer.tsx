import { useAbout } from "@/lib/about";
import { navigate } from "@/lib/router";
import { cn } from "@/lib/utils";
import { Fragment, type MouseEvent } from "react";

/** An in-app link: plain clicks navigate without a reload, modified clicks open a new tab as usual. */
export function AppLink({
  href,
  className,
  children,
}: {
  href: string;
  className?: string;
  children: React.ReactNode;
}) {
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(href);
    window.scrollTo(0, 0);
  };
  return (
    <a href={href} onClick={onClick} className={className}>
      {children}
    </a>
  );
}

/** Impressum, privacy policy and source code (AGPL), at the bottom of every page but the viewer. */
export function SiteFooter({ className }: { className?: string }) {
  const { sourceUrl } = useAbout();
  const link = "rounded-sm px-1 py-1 hover:text-foreground hover:underline underline-offset-4";
  const links = [
    <AppLink key="imprint" href="/imprint" className={link}>
      Impressum
    </AppLink>,
    <AppLink key="privacy" href="/privacy" className={link}>
      Privacy
    </AppLink>,
    <a key="source" href={sourceUrl} target="_blank" rel="noopener noreferrer" className={link}>
      Source code
    </a>,
  ];
  return (
    <footer
      className={cn(
        "flex flex-wrap items-center justify-center gap-x-1 px-4 py-6 text-xs text-muted-foreground",
        className,
      )}
    >
      {links.map((l, i) => (
        <Fragment key={l.key}>
          {i > 0 && <span aria-hidden="true">·</span>}
          {l}
        </Fragment>
      ))}
    </footer>
  );
}
