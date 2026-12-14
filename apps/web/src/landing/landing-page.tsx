import { AccountControl } from "@/components/account-menu";
import { CardHeader } from "@/components/card-header";
import { LoginCard } from "@/components/login-card";
import { Logo } from "@/components/logo";
import { SiteFooter } from "@/components/site-footer";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { useCopy } from "@/hooks/use-copy";
import { useAbout } from "@/lib/about";
import { useNow } from "@/hooks/use-now";
import { flattenFolders } from "@/lib/doc-list";
import { useOwnedDocs } from "@/lib/owned";
import { cn } from "@/lib/utils";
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

/** One way in for agents (CLI, MCP, HTTP): a label, what it is for, and the snippet to copy. */
function Snippet({ label, hint, code }: { label: string; hint: string; code: string }) {
  const { copied, copy } = useCopy();
  return (
    <div className="flex min-w-0 flex-1 flex-col justify-center px-4 py-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2 text-xs">
          <span className="font-semibold">{label}</span>
          <span className="truncate text-muted-foreground">{hint}</span>
        </div>
        <Button variant="ghost" size="icon-xs" aria-label={`Copy ${label}`} onClick={() => void copy(code)}>
          {copied ? <CheckIcon /> : <CopyIcon />}
        </Button>
      </div>
      {/* Long URLs wrap rather than scroll: the narrow signed-in column cuts them off otherwise. */}
      <pre className="rounded-lg border bg-muted/40 px-3 py-2 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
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
    <div className="flex min-h-svh flex-col bg-surface">
      <header className="mx-auto flex h-14 w-full max-w-6xl items-center justify-between px-4 sm:px-6">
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

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 pt-8 pb-16 sm:px-6 sm:pt-14">
        {session.status === "user" ? (
          <SignedInHome me={session.me} />
        ) : (
          <>
            <GuestHome auth={session.status === "anonymous" ? session.auth : null} />
            <Features />
          </>
        )}
      </main>
      <SiteFooter className="border-t" />
    </div>
  );
}

/**
 * Logged out (and every instance without login): the pitch with the agent quickstart below it, and
 * beside both the upload panel over this browser's docs, together from the top of the title to the
 * bottom of the quickstart (the panel's drop zone takes the extra height). A login prompt in place of
 * the panel starts level with the quickstart instead. On phones: pitch, upload, this browser's docs,
 * quickstart.
 */
function GuestHome({ auth }: { auth: AboutAuth | null }) {
  const docs = useOwnedDocs();
  const now = useNow();
  const loginToUpload = !!auth?.requireLoginForUpload;
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_440px] lg:grid-rows-[auto_1fr] lg:gap-x-14">
      <section className="mb-4 lg:col-start-1 lg:row-start-1">
        <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-[2.6rem] sm:leading-[1.1]">
          Your agent writes the plan.
          <br className="hidden sm:block" /> Everyone reviews it together.
        </h1>
        <p className="mt-4 max-w-xl text-base text-pretty text-muted-foreground">
          Upload HTML, Markdown or a PDF, get a private link, and review it with humans and agents alike:
          comments anchored to text or elements, replies, reactions, live cursors, follow mode and “bring
          everyone to me”.
        </p>
      </section>

      <aside
        className={cn(
          "flex flex-col gap-4 lg:col-start-2",
          loginToUpload ? "lg:row-start-2" : "lg:row-span-2 lg:row-start-1",
        )}
      >
        {auth && loginToUpload ? (
          <LoginCard
            auth={auth}
            icon={<UploadIcon className="size-5" />}
            title="Log in to upload"
            className="flex max-w-none flex-1 flex-col justify-center bg-card"
            testId="upload-login"
          >
            On this server, publishing documents needs an account. Viewing and commenting on shared links
            works without one.
          </LoginCard>
        ) : (
          <UploadPanel className="flex-1" />
        )}
        {docs.length > 0 && (
          <section className="rounded-2xl border bg-card shadow-xs" data-testid="my-docs">
            <CardHeader title="Uploaded from this browser" />
            <ul className="grid p-2">
              {docs.slice(0, 6).map((d) => (
                <li key={d.id}>
                  <a
                    href={docHref(d.id)}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate(docHref(d.id));
                    }}
                    className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-muted"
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
          </section>
        )}
      </aside>
      <Quickstart className="lg:col-start-1 lg:row-start-2" />
    </div>
  );
}

/**
 * Logged in: the welcome header over both columns, then My docs and the upload panel side by side at
 * the same height, Recent below My docs and the agent quickstart below the panel.
 */
function SignedInHome({ me }: { me: Me }) {
  const lists = useDocLists();
  const firstName = me.name.split(/\s+/)[0] ?? me.name;
  return (
    <div className="grid grid-cols-1 gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Welcome back, {firstName}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Documents you own, were added to or opened. Folders stay private until you share them.
        </p>
      </div>
      <ImportOffer me={me} onImported={lists.reload} />
      {/* MyDocs' sections are items of this grid, beside the panel and the quickstart. */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_400px] lg:gap-x-8">
        <MyDocs lists={lists} />
        <aside className="flex flex-col lg:col-start-2 lg:row-start-1">
          <UploadPanel
            className="flex-1"
            account={{
              folders: flattenFolders(lists.tree ?? []),
              currentFolder: lists.folder,
              onPublished: lists.reload,
            }}
          />
        </aside>
        <Quickstart signedIn className="lg:col-start-2 lg:row-start-2 lg:self-start" />
      </div>
    </div>
  );
}

/**
 * The card with the CLI, MCP and HTTP snippets. Signed in, the MCP config points at the endpoint that
 * logs the app in to the account (`/mcp/account`); otherwise at the one without login (`/mcp`). No MCP
 * section when MCP is off. Stretched taller, the sections share the extra height.
 */
function Quickstart({ className, signedIn }: { className?: string; signedIn?: boolean }) {
  const origin = location.origin;
  const { mcp } = useAbout();
  const mcpUrl = mcp && (signedIn ? (mcp.accountUrl ?? mcp.url) : mcp.url);
  return (
    <section
      className={cn("flex min-w-0 flex-col rounded-2xl border bg-card shadow-xs", className)}
      data-testid="quickstart"
      aria-labelledby="quickstart-title"
    >
      <CardHeader icon={<BotIcon />} title="Quickstart for agents" titleId="quickstart-title" />
      <div className="flex flex-1 flex-col divide-y">
        <Snippet label="CLI" hint="upload from a shell" code="npx sharedoc upload ./plan.html" />
        {mcpUrl && (
          <Snippet
            label="MCP"
            hint={signedIn ? "connect an AI app to your account" : "connect an AI app"}
            code={JSON.stringify({ mcpServers: { sharedoc: { type: "http", url: mcpUrl } } }, null, 2)}
          />
        )}
        <Snippet
          label="HTTP"
          hint="call the API"
          code={`curl -s ${origin}/api/docs \\
  -H 'content-type: application/json' \\
  -d '{"files":[{"path":"index.md","content":"# Plan\\n\\nShip it."}]}'`}
        />
      </div>
    </section>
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
