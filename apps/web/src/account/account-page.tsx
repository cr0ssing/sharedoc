import { AppShell, SectionCard } from "@/components/app-shell";
import { LoginCard } from "@/components/login-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { UserAvatar } from "@/components/user-avatar";
import { useNow } from "@/hooks/use-now";
import { useAbout } from "@/lib/about";
import { accountApi, errorMessage } from "@/lib/api";
import { useSession } from "@/lib/session";
import { absoluteTime, relativeTime } from "@/lib/time";
import { settle } from "@/lib/utils";
import { NotFound } from "@/viewer/status-screens";
import type { AboutAuth, AuthTokenInfo, Me, TokenKind } from "@sharedoc/shared";
import {
  BadgeCheckIcon,
  BotIcon,
  KeyRoundIcon,
  MonitorIcon,
  TerminalIcon,
  TriangleAlertIcon,
  UserCogIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ConnectAgent } from "./connect-agent";
import { CreateTokenDialog, DeleteAccountDialog, RevokeButton } from "./token-dialogs";

export function AccountPage() {
  const session = useSession();
  if (session.status === "off") return <NotFound />;
  if (session.status === "loading")
    return (
      <AppShell title="Account">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="mt-8 h-32 w-full rounded-2xl" />
        <Skeleton className="mt-4 h-48 w-full rounded-2xl" />
      </AppShell>
    );
  if (session.status === "anonymous")
    return (
      <AppShell title="Account" center>
        <LoginCard
          auth={session.auth}
          icon={<UserCogIcon className="size-5" />}
          title="Log in to see your account"
          returnTo="/account"
          testId="account-login"
        >
          Your profile, browser sessions, CLI and MCP logins and API tokens are listed here once you are
          logged in.
        </LoginCard>
      </AppShell>
    );
  return <AccountSettings me={session.me} auth={session.auth} />;
}

function AccountSettings({ me, auth }: { me: Me; auth: AboutAuth }) {
  const tokens = useTokens();
  const { mcp } = useAbout();
  return (
    <AppShell title="Account">
      <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Account</h1>
      <p className="mt-1.5 text-sm text-muted-foreground">
        Your sign-in with sharedoc, and everything that can act as you.
      </p>
      <div className="mt-8 grid grid-cols-1 gap-4">
        <Profile me={me} auth={auth} />
        <TokenGroup
          kind="session"
          title="Browser sessions"
          description="Browsers where you are logged in. Logging out of one ends it there."
          icon={<MonitorIcon />}
          tokens={tokens}
        />
        <TokenGroup
          kind="cli"
          title="CLI logins"
          description={
            <>
              Created by <code className="font-mono text-xs">sharedoc login</code> after you approved the
              device.
            </>
          }
          icon={<TerminalIcon />}
          tokens={tokens}
        />
        {(mcp || tokens.list?.some((t) => t.kind === "mcp")) && (
          <TokenGroup
            kind="mcp"
            title="MCP logins"
            description="AI apps you connected to sharedoc over MCP. Each acts with your account until you revoke it."
            icon={<BotIcon />}
            tokens={tokens}
          />
        )}
        <TokenGroup
          kind="pat"
          title="API tokens"
          description="For agents and CI. Send as Authorization: Bearer …; a token has all the rights of your account."
          icon={<KeyRoundIcon />}
          tokens={tokens}
          action={<CreateTokenDialog onCreated={tokens.reload} />}
        />
        {mcp && <ConnectAgent mcp={mcp} />}
        <DangerZone />
      </div>
    </AppShell>
  );
}

function Profile({ me, auth }: { me: Me; auth: AboutAuth }) {
  const now = useNow();
  const providerLabel = (name: string) => auth.providers.find((p) => p.name === name)?.label ?? name;
  return (
    <SectionCard
      title="Profile"
      description="Name, picture and email come from your login provider and are refreshed at every login."
      testId="account-profile"
    >
      <div className="flex items-center gap-4">
        <UserAvatar id={me.id} name={me.name} src={me.avatarUrl} size="xl" />
        <div className="grid min-w-0 gap-0.5">
          <span className="truncate text-base font-semibold">{me.name}</span>
          <span className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
            <span className="truncate">{me.email ?? "No email from your provider"}</span>
            {me.email &&
              (me.emailVerified ? (
                <Badge variant="secondary" className="h-5 gap-1 text-[11px]">
                  <BadgeCheckIcon className="size-3" />
                  verified
                </Badge>
              ) : (
                <Badge variant="outline" className="h-5 text-[11px] text-amber-700 dark:text-amber-300">
                  unverified
                </Badge>
              ))}
          </span>
        </div>
      </div>
      {!me.emailVerified && (
        <p className="mt-4 flex gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-200">
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
          <span>
            Your provider did not confirm this email address. Owners can only add you to their documents by
            approving an access request, not by email, and logins with other providers are not merged into
            this account.
          </span>
        </p>
      )}
      <dl className="mt-5 grid gap-x-6 gap-y-3 text-sm sm:grid-cols-3">
        <div>
          <dt className="text-xs text-muted-foreground">Logs in with</dt>
          <dd className="mt-0.5">{me.identities.map((i) => providerLabel(i.provider)).join(", ") || "—"}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Member since</dt>
          <dd className="mt-0.5" title={absoluteTime(me.createdAt)}>
            {absoluteTime(me.createdAt).split(",")[0]}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Last login</dt>
          <dd className="mt-0.5">{me.lastLoginAt ? relativeTime(me.lastLoginAt, now) : "—"}</dd>
        </div>
      </dl>
    </SectionCard>
  );
}

interface TokensState {
  list: AuthTokenInfo[] | null;
  reload: () => void;
}

function useTokens(): TokensState {
  const [list, setList] = useState<AuthTokenInfo[] | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void settle(accountApi.tokens()).then((res) => {
      if (cancelled) return;
      if (res.ok) setList(res.value.tokens);
      else toast.error("Could not load your tokens", { description: errorMessage(res.error) });
    });
    return () => {
      cancelled = true;
    };
  }, [version]);
  return { list, reload: () => setVersion((v) => v + 1) };
}

const EMPTY: Record<TokenKind, string> = {
  session: "No browser sessions.",
  cli: "No CLI logins yet. Run sharedoc login in a terminal to add one.",
  pat: "No API tokens yet.",
  mcp: "No MCP logins yet. Connect an AI app with the URL below.",
};

function TokenGroup({
  kind,
  title,
  description,
  icon,
  tokens,
  action,
}: {
  kind: TokenKind;
  title: string;
  description: React.ReactNode;
  icon: React.ReactNode;
  tokens: TokensState;
  action?: React.ReactNode;
}) {
  const items = tokens.list?.filter((t) => t.kind === kind) ?? null;
  const others = items?.filter((t) => !t.current).length ?? 0;
  const revokeOthers = async () => {
    const res = await settle(accountApi.revokeTokens("session"));
    if (!res.ok) return toast.error(errorMessage(res.error));
    toast.success(
      res.value.revoked === 1
        ? "Logged out of 1 other browser"
        : `Logged out of ${res.value.revoked} other browsers`,
    );
    tokens.reload();
  };
  return (
    <SectionCard
      title={title}
      description={description}
      testId={`tokens-${kind}`}
      action={
        action ??
        (kind === "session" && others > 0 ? (
          <Button variant="outline" size="sm" onClick={() => void revokeOthers()}>
            Log out other browsers
          </Button>
        ) : undefined)
      }
    >
      {items === null ? (
        <Skeleton className="h-14 w-full rounded-xl" />
      ) : items.length === 0 ? (
        <p className="rounded-xl border border-dashed px-3 py-4 text-center text-sm text-muted-foreground">
          {EMPTY[kind]}
        </p>
      ) : (
        <ul className="divide-y rounded-xl border">
          {items.map((t) => (
            <TokenRow key={t.id} token={t} icon={icon} onRevoked={tokens.reload} />
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function TokenRow({
  token,
  icon,
  onRevoked,
}: {
  token: AuthTokenInfo;
  icon: React.ReactNode;
  onRevoked: () => void;
}) {
  const now = useNow();
  const expired = !!token.expiresAt && Date.parse(token.expiresAt) < now;
  const meta = [
    `created ${relativeTime(token.createdAt, now)}`,
    token.lastUsedAt ? `last used ${relativeTime(token.lastUsedAt, now)}` : "never used",
    token.expiresAt
      ? expired
        ? "expired"
        : `expires ${relativeTime(token.expiresAt, now)}`
      : token.kind === "pat"
        ? "no expiry"
        : null,
  ].filter(Boolean);
  return (
    <li className="flex items-center gap-3 px-3 py-2.5" data-testid="token-row">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground [&_svg]:size-4">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium">{token.name}</span>
          {token.current && (
            <Badge variant="secondary" className="h-5 shrink-0 text-[11px]">
              this browser
            </Badge>
          )}
        </div>
        <p className="text-xs text-pretty text-muted-foreground">{meta.join(" · ")}</p>
      </div>
      <RevokeButton token={token} onRevoked={onRevoked} />
    </li>
  );
}

function DangerZone() {
  return (
    <SectionCard
      title="Delete account"
      description="Deletes your account, its sessions, tokens and folders. Documents only you own are deleted; documents with other owners stay with them. Your comments keep your name but lose the link to your account."
      className="border-destructive/30"
      testId="account-delete"
      action={<DeleteAccountDialog />}
    >
      <p className="text-xs text-muted-foreground">
        Your login at the provider is not affected. Logging in again later creates a new, empty account.
      </p>
    </SectionCard>
  );
}
