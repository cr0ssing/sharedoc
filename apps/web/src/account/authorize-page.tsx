import { AppShell } from "@/components/app-shell";
import { LoginCard } from "@/components/login-card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { UserAvatar } from "@/components/user-avatar";
import { useNow } from "@/hooks/use-now";
import { accountApi, ApiRequestError, errorMessage } from "@/lib/api";
import { navigate } from "@/lib/router";
import { useSession } from "@/lib/session";
import { relativeTime } from "@/lib/time";
import { settle, withBusy } from "@/lib/utils";
import { NotFound } from "@/viewer/status-screens";
import { oauthPageErrorSchema, type Me, type OAuthConsentInfo, type OAuthPageError } from "@sharedoc/shared";
import {
  BotIcon,
  CircleXIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  ShieldAlertIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

/**
 * `/authorize?request=<id>`: approve or deny the login of an MCP client (an AI app) that the server's
 * OAuth authorization endpoint sent here. `?error=<code>`: the endpoint could not accept the request
 * and has nowhere safe to send the error.
 */
export function AuthorizePage({ request, error }: { request: string | null; error: string | null }) {
  const session = useSession();
  if (session.status === "off") return <NotFound />;
  return (
    <AppShell title="Connect an AI app" center width="max-w-xl">
      {error || !request ? (
        <ErrorCard error={oauthPageErrorSchema.safeParse(error).data ?? "invalid-request"} />
      ) : session.status === "loading" ? (
        <Skeleton className="h-80 w-full max-w-md rounded-2xl" />
      ) : session.status === "anonymous" ? (
        <LoginCard
          auth={session.auth}
          icon={<BotIcon className="size-5" />}
          title="Log in to connect the app"
          returnTo={`/authorize?request=${encodeURIComponent(request)}`}
          testId="oauth-login"
        >
          An AI app asked to use sharedoc as you. Log in first; you will come back here to see which app it is
          and decide.
        </LoginCard>
      ) : (
        <Consent key={request} id={request} me={session.me} />
      )}
    </AppShell>
  );
}

const ERROR_TEXT: Record<OAuthPageError | "request-invalid", string> = {
  "invalid-client":
    "The app is not registered here, or its client information could not be loaded. Start the connection from the app again.",
  "invalid-redirect-uri":
    "The app asked to send you back to an address it did not register. Nothing was shared. Start the connection from the app again; if it keeps happening, the app is misconfigured.",
  "invalid-request": "The login request is incomplete. Start the connection from the app again.",
  "login-disabled": "Login is not enabled on this server.",
  expired: "This login request expired. Start the connection from the app again.",
  "request-invalid":
    "This login request is unknown, already decided or expired, or it was started in another browser. Start the connection from the app again.",
};

function ErrorCard({ error }: { error: OAuthPageError | "request-invalid" }) {
  return (
    <Card icon={<CircleXIcon className="size-5" />} title="Cannot connect the app" testId="oauth-error">
      <p>{ERROR_TEXT[error]}</p>
    </Card>
  );
}

type Step =
  | { name: "loading" }
  | { name: "error"; message: string; requestInvalid?: boolean }
  | { name: "confirm"; info: OAuthConsentInfo }
  | { name: "redirecting"; decision: "approve" | "deny"; info: OAuthConsentInfo };

function Consent({ id, me }: { id: string; me: Me }) {
  const [step, setStep] = useState<Step>({ name: "loading" });
  useEffect(() => {
    let cancelled = false;
    void settle(accountApi.oauthRequest(id)).then((res) => {
      if (cancelled) return;
      if (res.ok) setStep({ name: "confirm", info: res.value });
      else setStep(failure(res.error));
    });
    return () => {
      cancelled = true;
    };
  }, [id]);

  switch (step.name) {
    case "loading":
      return <Skeleton className="h-80 w-full max-w-md rounded-2xl" />;
    case "error":
      return step.requestInvalid ? (
        <ErrorCard error="request-invalid" />
      ) : (
        <Card icon={<CircleXIcon className="size-5" />} title="Cannot connect the app" testId="oauth-error">
          <p>{step.message}</p>
          <Button variant="outline" className="mt-6 w-full" onClick={() => navigate("/account")}>
            Go to your account
          </Button>
        </Card>
      );
    case "confirm":
      return (
        <Confirm
          info={step.info}
          me={me}
          onDecided={(decision, redirectTo) => {
            setStep({ name: "redirecting", decision, info: step.info });
            // back to the app (its registered redirect URI), with the code or access_denied
            location.assign(redirectTo);
          }}
          onError={(err) => setStep(failure(err))}
        />
      );
    case "redirecting":
      return (
        <Card
          icon={<LoaderCircleIcon className="size-5 animate-spin" />}
          title={step.decision === "approve" ? "Connecting…" : "Denied"}
          testId="oauth-done"
        >
          <p>
            Returning to <strong className="font-medium text-foreground">{step.info.client.name}</strong>
            {step.decision === "approve"
              ? ". It is listed under MCP logins in your account, where you can revoke it."
              : ". It was not connected."}
          </p>
        </Card>
      );
  }
}

function failure(err: unknown): Step {
  if (err instanceof ApiRequestError && (err.code === "oauth-request-invalid" || err.status === 404))
    return { name: "error", message: "", requestInvalid: true };
  return { name: "error", message: errorMessage(err) };
}

function Confirm({
  info,
  me,
  onDecided,
  onError,
}: {
  info: OAuthConsentInfo;
  me: Me;
  onDecided: (decision: "approve" | "deny", redirectTo: string) => void;
  onError: (err: unknown) => void;
}) {
  const now = useNow();
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const decide = async (decision: "approve" | "deny") => {
    const res = await withBusy(
      (b) => setBusy(b ? decision : null),
      () => settle(accountApi.decideOAuth(info.id, decision)),
    );
    if (res.ok) onDecided(decision, res.value.redirectTo);
    else onError(res.error);
  };
  const registered = info.client.kind === "registered";
  return (
    <div
      className="w-full max-w-md rounded-2xl border bg-background p-6 shadow-sm sm:p-8"
      data-testid="oauth-consent"
    >
      <div className="mb-5 flex size-11 items-center justify-center rounded-xl bg-primary/10 text-primary">
        <BotIcon className="size-5" />
      </div>
      <h1 className="text-lg font-semibold tracking-tight text-pretty">
        Connect <span data-testid="oauth-client-name">{info.client.name}</span> to sharedoc?
      </h1>
      <p className="mt-1.5 text-sm text-pretty text-muted-foreground">
        It will act with{" "}
        <strong className="font-medium text-foreground">all the rights of your account</strong>: read, upload,
        comment on, share and delete your documents.
      </p>
      <div className="mt-5 rounded-xl border bg-muted/40 p-4">
        <div className="text-xs text-muted-foreground">You will be sent back to</div>
        <div
          className="mt-1 flex items-center gap-1.5 font-mono text-base font-semibold break-all text-foreground"
          data-testid="oauth-redirect-host"
        >
          <ExternalLinkIcon className="size-4 shrink-0 text-muted-foreground" />
          {info.redirect.host}
        </div>
        {info.redirect.loopback && (
          <p className="mt-1 text-xs text-pretty text-muted-foreground">
            An app on this computer (a local address).
          </p>
        )}
        <dl className="mt-4 grid gap-2.5 border-t pt-3 text-sm">
          <Row label="App">
            <span className="font-medium">{info.client.name}</span>
          </Row>
          <Row label="Identified by">
            {registered ? (
              <span className="text-amber-700 dark:text-amber-300">self-declared name</span>
            ) : (
              <span className="font-mono text-[13px]">{info.client.metadataHost}</span>
            )}
          </Row>
          <Row label="Request expires">{relativeTime(info.expiresAt, now)}</Row>
          <Row label="Account">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <UserAvatar id={me.id} name={me.name} src={me.avatarUrl} size="sm" />
              <span className="truncate">{me.name}</span>
            </span>
          </Row>
        </dl>
      </div>
      {registered && (
        <Note icon={<TriangleAlertIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />}>
          The app named itself; sharedoc cannot check that name. Trust the address above, not the name.
        </Note>
      )}
      <Note icon={<ShieldAlertIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />}>
        Only connect if you just started this from your AI app yourself. It stays connected until you revoke
        it under MCP logins on your account page.
      </Note>
      <div className="mt-6 grid grid-cols-2 gap-2">
        <Button
          variant="outline"
          size="lg"
          disabled={!!busy}
          onClick={() => void decide("deny")}
          data-testid="oauth-deny"
        >
          {busy === "deny" && <LoaderCircleIcon className="animate-spin" />}
          Deny
        </Button>
        <Button
          size="lg"
          disabled={!!busy}
          onClick={() => void decide("approve")}
          data-testid="oauth-approve"
        >
          {busy === "approve" && <LoaderCircleIcon className="animate-spin" />}
          Connect
        </Button>
      </div>
    </div>
  );
}

function Note({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <p className="mt-4 flex gap-2 text-xs text-pretty text-muted-foreground">
      {icon}
      <span>{children}</span>
    </p>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right">{children}</dd>
    </div>
  );
}

function Card({
  icon,
  title,
  children,
  testId,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <div
      className="w-full max-w-sm rounded-2xl border bg-background p-6 shadow-sm sm:p-8"
      data-testid={testId}
    >
      <div className="mb-5 flex size-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
        {icon}
      </div>
      <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
      <div className="mt-1.5 text-sm text-pretty text-muted-foreground">{children}</div>
    </div>
  );
}
