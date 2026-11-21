import { AccountControl, ProviderButtons } from "@/components/account-menu";
import { Logo } from "@/components/logo";
import { SiteFooter } from "@/components/site-footer";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { UserAvatar } from "@/components/user-avatar";
import { accountApi, api, ApiRequestError, errorMessage } from "@/lib/api";
import { navigate } from "@/lib/router";
import { logout, useSession } from "@/lib/session";
import type { DocMeta } from "@sharedoc/shared";
import {
  CheckIcon,
  FileQuestionIcon,
  LoaderCircleIcon,
  LockKeyholeIcon,
  Trash2Icon,
  UserLockIcon,
  WifiOffIcon,
} from "lucide-react";
import { settle, withBusy } from "@/lib/utils";
import { useState, type ReactNode } from "react";

function unlockErrorMessage(err: unknown) {
  return err instanceof ApiRequestError && err.code === "wrong-password"
    ? "That password is not correct."
    : errorMessage(err);
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-svh flex-col bg-surface">
      <header className="flex h-14 items-center justify-between px-4">
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            navigate("/");
          }}
        >
          <Logo />
        </a>
        <div className="flex items-center gap-1.5">
          <AccountControl />
          <ThemeToggle />
        </div>
      </header>
      <main className="flex flex-1 items-center justify-center px-4 pb-8">{children}</main>
      <SiteFooter />
    </div>
  );
}

function Message({
  icon,
  title,
  children,
  action,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex max-w-sm flex-col items-center text-center">
      <div className="mb-5 flex size-12 items-center justify-center rounded-2xl border bg-background text-muted-foreground shadow-xs">
        {icon}
      </div>
      <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
      <p className="mt-2 text-sm text-pretty text-muted-foreground">{children}</p>
      {action && <div className="mt-6">{action}</div>}
    </div>
  );
}

const homeButton = (
  <Button variant="outline" onClick={() => navigate("/")}>
    Go to sharedoc
  </Button>
);

export function NotFound({ expired }: { expired?: boolean }) {
  return (
    <Shell>
      <Message
        icon={<FileQuestionIcon className="size-5" />}
        title={expired ? "This document has expired" : "Document not found"}
        action={homeButton}
      >
        {expired
          ? "Its owner set an expiry date and it has been removed, together with its comments."
          : "The link may be mistyped, or the document was deleted by its owner."}
      </Message>
    </Shell>
  );
}

export function DeletedScreen() {
  return (
    <Shell>
      <Message icon={<Trash2Icon className="size-5" />} title="This document was deleted" action={homeButton}>
        The owner deleted it while you were viewing. Its comments are gone too.
      </Message>
    </Shell>
  );
}

export function ErrorScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Shell>
      <Message
        icon={<WifiOffIcon className="size-5" />}
        title="Could not load this document"
        action={
          <Button variant="outline" onClick={onRetry}>
            Try again
          </Button>
        }
      >
        {message}
      </Message>
    </Shell>
  );
}

export function PasswordScreen({ id, onUnlocked }: { id: string; onUnlocked: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) return;
    setError(null);
    const res = await withBusy(setBusy, () => settle(api.unlock(id, password)));
    if (res.ok) onUnlocked();
    else setError(unlockErrorMessage(res.error));
  };
  return (
    <Shell>
      <form
        onSubmit={submit}
        className="w-full max-w-sm rounded-2xl border bg-background p-6 shadow-sm sm:p-8"
      >
        <div className="mb-5 flex size-11 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <LockKeyholeIcon className="size-5" />
        </div>
        <h1 className="text-lg font-semibold tracking-tight">This document is password protected</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">
          Enter the password you were given to view it and join the review.
        </p>
        <div className="mt-6 grid gap-2">
          <Label htmlFor="doc-password">Password</Label>
          <Input
            id="doc-password"
            type="password"
            autoFocus
            autoComplete="current-password"
            value={password}
            aria-invalid={error ? true : undefined}
            onChange={(e) => {
              setPassword(e.target.value);
              setError(null);
            }}
          />
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <Button type="submit" className="mt-5 w-full" size="lg" disabled={!password || busy}>
          {busy && <LoaderCircleIcon className="animate-spin" />}
          Unlock
        </Button>
      </form>
    </Shell>
  );
}

/**
 * A restricted doc the caller cannot open: anonymous visitors log in, logged-in users without a grant
 * ask the owners for access (once asked, it says so).
 */
export function RestrictedScreen({ meta }: { meta: Extract<DocMeta, { reason: "restricted" }> }) {
  const session = useSession();
  // asked before (server) or just now (here)
  const [requestedNow, setRequested] = useState(false);
  const requested = requestedNow || !!meta.accessRequested;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = async () => {
    const res = await withBusy(setBusy, () => settle(accountApi.requestAccess(meta.id)));
    if (!res.ok) {
      setError(errorMessage(res.error));
      return;
    }
    if (res.value.status === "has-access") location.reload();
    else setRequested(true);
  };
  const card = "w-full max-w-sm rounded-2xl border bg-background p-6 shadow-sm sm:p-8";
  const icon = (
    <div className="mb-5 flex size-11 items-center justify-center rounded-xl bg-primary/10 text-primary">
      <UserLockIcon className="size-5" />
    </div>
  );

  if (session.status === "loading" || session.status === "off")
    return (
      <Shell>
        <Skeleton className="h-64 w-full max-w-sm rounded-2xl" />
      </Shell>
    );

  if (session.status === "anonymous")
    return (
      <Shell>
        <div className={card} data-testid="restricted-login">
          {icon}
          <h1 className="text-lg font-semibold tracking-tight">Log in to open this document</h1>
          <p className="mt-1.5 text-sm text-pretty text-muted-foreground">
            Its owners shared it with specific people only. Log in with the account they added; if you are not
            on the list yet, you can ask them for access.
          </p>
          <div className="mt-6">
            <ProviderButtons auth={session.auth} />
          </div>
        </div>
      </Shell>
    );

  const me = session.me;
  return (
    <Shell>
      <div className={card} data-testid="restricted-request">
        {icon}
        <h1 className="text-lg font-semibold tracking-tight">
          {requested ? "Access requested" : "You need access"}
        </h1>
        <p className="mt-1.5 text-sm text-pretty text-muted-foreground">
          {requested
            ? "The owners see your request when they open the document’s share settings. Come back to this link once they approved it."
            : "This document is shared with specific people only. Ask its owners to add you; they will see your name and email."}
        </p>
        <div className="mt-5 flex items-center gap-2.5 rounded-xl border bg-muted/40 px-3 py-2.5">
          <UserAvatar id={me.id} name={me.name} src={me.avatarUrl} size="sm" />
          <span className="grid min-w-0 text-sm">
            <span className="truncate font-medium">{me.name}</span>
            {me.email && <span className="truncate text-xs text-muted-foreground">{me.email}</span>}
          </span>
        </div>
        {error && <p className="mt-3 text-sm text-destructive">{error}</p>}
        {requested ? (
          <Button
            className="mt-5 w-full"
            size="lg"
            variant="secondary"
            disabled
            data-testid="access-requested"
          >
            <CheckIcon />
            Requested
          </Button>
        ) : (
          <Button
            className="mt-5 w-full"
            size="lg"
            disabled={busy || !meta.canRequestAccess}
            onClick={() => void request()}
            data-testid="request-access"
          >
            {busy && <LoaderCircleIcon className="animate-spin" />}
            Request access
          </Button>
        )}
        <p className="mt-4 text-center text-xs text-muted-foreground">
          Not the right account?{" "}
          <button
            type="button"
            className="font-medium text-primary underline-offset-4 hover:underline"
            onClick={() => void logout()}
          >
            Log out
          </button>
        </p>
      </div>
    </Shell>
  );
}

export function ViewerSkeleton() {
  return (
    <div className="flex h-svh flex-col">
      <div className="flex h-12 items-center gap-3 border-b px-3">
        <Skeleton className="size-6 rounded-md" />
        <Skeleton className="h-4 w-48" />
        <Skeleton className="h-5 w-8 rounded-full" />
        <div className="ml-auto flex gap-2">
          <Skeleton className="size-7 rounded-full" />
          <Skeleton className="size-7 rounded-md" />
          <Skeleton className="size-7 rounded-md" />
        </div>
      </div>
      <div className="flex flex-1 overflow-hidden">
        <div className="flex-1 bg-surface p-6 sm:p-10">
          <DocSkeleton />
        </div>
        <div className="hidden w-[360px] border-l p-4 lg:block">
          <Skeleton className="mb-4 h-8 w-full" />
          <Skeleton className="mb-3 h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      </div>
    </div>
  );
}

export function DocSkeleton() {
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Skeleton className="h-8 w-2/3" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-11/12" />
      <Skeleton className="h-4 w-4/5" />
      <Skeleton className="mt-8 h-40 w-full" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-3/4" />
    </div>
  );
}
