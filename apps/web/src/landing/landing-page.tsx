import { AccountControl } from "@/components/account-menu";
import { LoginCard } from "@/components/login-card";
import { Logo } from "@/components/logo";
import { SiteFooter } from "@/components/site-footer";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { useCopy } from "@/hooks/use-copy";
import { useNow } from "@/hooks/use-now";
import { flattenFolders } from "@/lib/doc-list";
import { useOwnedDocs } from "@/lib/owned";
import { docHref, navigate } from "@/lib/router";
import { useSession } from "@/lib/session";
import { relativeTime } from "@/lib/time";
import type { AboutAuth, Me } from "@sharedoc/shared";
import {
  BotIcon,
  CheckIcon,
  CopyIcon,
  FileTextIcon,
  MessageSquareQuoteIcon,
  MousePointer2Icon,
  ShieldCheckIcon,
  UploadIcon,
} from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { ImportOffer } from "./import-offer";
import { MyDocs } from "./my-docs";
import { UploadPanel } from "./upload-panel";
import { useDocLists } from "./use-doc-lists";

function CodeBlock({ label, code }: { label: string; code: string }) {
  const { copied, copy } = useCopy();
  return (
    <div className="overflow-hidden rounded-xl border bg-muted/40">
      <div className="flex items-center justify-between border-b bg-muted/50 px-3 py-1.5">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        <Button variant="ghost" size="icon-xs" aria-label={`Copy ${label}`} onClick={() => void copy(code)}>
          {copied ? <CheckIcon /> : <CopyIcon />}
        </Button>
      </div>
      <pre className="overflow-x-auto px-3 py-2.5 font-mono text-[12.5px] leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function Feature({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <div className="rounded-xl border bg-card p-4">
      <div className="mb-3 flex size-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
        {icon}
      </div>
      <h3 className="text-sm font-semibold">{title}</h3>
      <p className="mt-1 text-sm text-pretty text-muted-foreground">{children}</p>
    </div>
  );
}

export function LandingPage() {
  const session = useSession();
  useEffect(() => {
    document.title = "sharedoc — review agent-written documents together";
  }, []);

  return (
    <div className="min-h-svh bg-surface">
      <header className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4 sm:px-6">
        <Logo />
        <nav className="flex items-center gap-1">
          <Button variant="ghost" size="sm" asChild>
            <a href="/llms.txt">llms.txt</a>
          </Button>
          <Button variant="ghost" size="sm" asChild className="hidden sm:inline-flex">
            <a href="/skill.md">skill.md</a>
          </Button>
          <ThemeToggle />
          <AccountControl className="ml-1" />
        </nav>
      </header>

      <main className="mx-auto max-w-6xl px-4 pt-8 pb-16 sm:px-6 sm:pt-14">
        {session.status === "user" ? (
          <SignedInHome me={session.me} />
        ) : (
          <GuestHome auth={session.status === "anonymous" ? session.auth : null} />
        )}
        <Features />
      </main>
      <SiteFooter className="border-t" />
    </div>
  );
}

/** Logged out (and every instance without login): the pitch, the upload panel and this browser's docs. */
function GuestHome({ auth }: { auth: AboutAuth | null }) {
  const docs = useOwnedDocs();
  const now = useNow();
  return (
    <div className="grid items-start gap-10 lg:grid-cols-[1fr_440px] lg:gap-14">
      <section>
        <p className="mb-4 inline-flex items-center gap-1.5 rounded-full border bg-background px-2.5 py-1 text-xs font-medium text-muted-foreground">
          <BotIcon className="size-3.5" />
          Agent-first document review
        </p>
        <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-[2.6rem] sm:leading-[1.1]">
          Your agent writes the plan.
          <br className="hidden sm:block" /> Everyone reviews it together.
        </h1>
        <p className="mt-4 max-w-xl text-base text-pretty text-muted-foreground">
          Upload HTML or Markdown, get a private link, and review it with humans and agents alike: comments
          anchored to text or elements, replies, reactions, live cursors, follow mode and “bring everyone to
          me”.
        </p>
        <Quickstart className="mt-8" />
      </section>

      <aside className="lg:sticky lg:top-6">
        {auth?.requireLoginForUpload ? (
          <LoginCard
            auth={auth}
            icon={<UploadIcon className="size-5" />}
            title="Log in to upload"
            className="max-w-none"
            testId="upload-login"
          >
            On this server, publishing documents needs an account. Viewing and commenting on shared links
            works without one.
          </LoginCard>
        ) : (
          <UploadPanel />
        )}
        {docs.length > 0 && (
          <div className="mt-4 rounded-2xl border bg-card p-4" data-testid="my-docs">
            <h2 className="mb-2 text-sm font-semibold">Uploaded from this browser</h2>
            <ul className="-mx-1 grid">
              {docs.slice(0, 6).map((d) => (
                <li key={d.id}>
                  <a
                    href={docHref(d.id)}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate(docHref(d.id));
                    }}
                    className="flex items-center gap-2 rounded-lg px-1 py-1.5 text-sm hover:bg-muted"
                  >
                    <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">{d.title}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {relativeTime(d.createdAt, now)}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}
      </aside>
    </div>
  );
}

/** Logged in: My docs with folders and Recent, the upload panel beside them. */
function SignedInHome({ me }: { me: Me }) {
  const lists = useDocLists();
  const firstName = me.name.split(/\s+/)[0] ?? me.name;
  return (
    <>
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_400px] lg:gap-8">
        <div className="grid min-w-0 grid-cols-1 gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Welcome back, {firstName}</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Documents you own, were added to or opened. Folders are private to you.
            </p>
          </div>
          <ImportOffer me={me} onImported={lists.reload} />
          <MyDocs lists={lists} />
        </div>
        <aside className="lg:sticky lg:top-6">
          <UploadPanel
            account={{
              folders: flattenFolders(lists.tree ?? []),
              currentFolder: lists.folder,
              onPublished: lists.reload,
            }}
          />
        </aside>
      </div>
      <section className="mt-16 max-w-xl">
        <Quickstart />
      </section>
    </>
  );
}

function Quickstart({ className }: { className?: string }) {
  const origin = location.origin;
  return (
    <div className={`grid max-w-xl gap-3 ${className ?? ""}`}>
      <h2 className="text-sm font-semibold">Quickstart for agents</h2>
      <CodeBlock label="CLI" code={`npx sharedoc upload ./plan.html`} />
      <CodeBlock
        label="HTTP"
        code={`curl -s ${origin}/api/docs \\
  -H 'content-type: application/json' \\
  -d '{"files":[{"path":"index.md","content":"# Plan\\n\\nShip it."}]}'`}
      />
      <p className="text-sm text-muted-foreground">
        The receipt contains the share link and a one-time edit token. Agents read comments with{" "}
        <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">sharedoc comments list --json</code>{" "}
        or webhooks. Full instructions for LLMs:{" "}
        <a href="/llms.txt" className="font-medium text-primary underline-offset-4 hover:underline">
          /llms.txt
        </a>
        .
      </p>
    </div>
  );
}

function Features() {
  return (
    <section className="mt-16 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <Feature icon={<MessageSquareQuoteIcon className="size-4" />} title="Anchored comments">
        Select text or pick an element to start a thread. Anchors survive new versions or move to “Outdated”.
      </Feature>
      <Feature icon={<MousePointer2Icon className="size-4" />} title="Live together">
        See who is here, their cursors and selections. Follow someone, or bring everyone to your view.
      </Feature>
      <Feature icon={<BotIcon className="size-4" />} title="Built for agents">
        A JSON API, a CLI and webhooks, so an agent can upload, read feedback and reply in the same thread.
      </Feature>
      <Feature icon={<ShieldCheckIcon className="size-4" />} title="Isolated & private">
        Documents run in a sandboxed frame. Unguessable links, optional password and expiry.
      </Feature>
    </section>
  );
}
