import { Logo } from "@/components/logo";
import { AppLink, SiteFooter } from "@/components/site-footer";
import { ThemeToggle } from "@/components/theme-toggle";
import { Skeleton } from "@/components/ui/skeleton";
import { useAbout } from "@/lib/about";
import { useEffect, type ReactNode } from "react";

/** Header, title and footer around the Impressum and the privacy policy. */
export function LegalPage({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
}) {
  useEffect(() => {
    document.title = `${title} · sharedoc`;
  }, [title]);
  return (
    <div className="flex min-h-svh flex-col bg-surface">
      <header className="mx-auto flex h-14 w-full max-w-3xl items-center justify-between px-4 sm:px-6">
        <AppLink href="/" className="rounded-md">
          <Logo />
        </AppLink>
        <ThemeToggle />
      </header>
      <main className="mx-auto w-full max-w-3xl flex-1 px-4 pt-6 pb-10 sm:px-6 sm:pt-10">
        <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-2 text-sm text-muted-foreground">{subtitle}</p>}
        <div className="mt-8 grid gap-10">{children}</div>
      </main>
      <SiteFooter />
    </div>
  );
}

/** A headed block of legal text. */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-3 text-[15px] leading-relaxed text-pretty [&_a]:font-medium [&_a]:text-primary [&_a]:underline-offset-4 hover:[&_a]:underline">
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      {children}
    </section>
  );
}

/** A group of sections in one language, with a label above it. */
export function LanguageBlock({
  label,
  lang,
  children,
}: {
  label: string;
  lang: string;
  children: ReactNode;
}) {
  return (
    <div lang={lang} className="grid gap-8 rounded-2xl border bg-card p-5 sm:p-8">
      <p className="text-xs font-semibold tracking-widest text-muted-foreground uppercase">{label}</p>
      {children}
    </div>
  );
}

export function Bullets({ items }: { items: string[] }) {
  return (
    <ul className="grid list-disc gap-1.5 pl-5 marker:text-muted-foreground">
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}

/** The legal basis of a processing, set apart from the explanation. */
export function Basis({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

export function External({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

/** Wording for when the operator has not set IMPRESS_* (or `/api/about` failed). */
const MISSING = {
  de: "Die Kontaktdaten des Betreibers sind nicht verfügbar.",
  en: "The operator’s contact details are not available.",
} as const;

/** Some of the operator's details (from IMPRESS_* on the server), or a note while loading or missing. */
export function Operator({ show, lang = "en" }: { show: "address" | "email"; lang?: "de" | "en" }) {
  const { imprint } = useAbout();
  if (imprint === undefined) return <Skeleton className="h-12 w-56" />;
  if (imprint === null)
    return (
      <p className="rounded-lg border border-dashed px-3 py-2 text-sm text-muted-foreground">
        {MISSING[lang]}
      </p>
    );
  if (show === "email")
    return (
      <p>
        E-Mail: <a href={`mailto:${imprint.email}`}>{imprint.email}</a>
      </p>
    );
  return (
    <address className="not-italic">
      {[imprint.name, ...imprint.address.split("\n")].map((line, i) => (
        <span key={`${i}:${line}`} className="block">
          {line}
        </span>
      ))}
    </address>
  );
}
