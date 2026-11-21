import { AppShell } from "@/components/app-shell";
import { LoginCard } from "@/components/login-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { UserAvatar } from "@/components/user-avatar";
import { useNow } from "@/hooks/use-now";
import { accountApi, ApiRequestError, errorMessage } from "@/lib/api";
import { navigate } from "@/lib/router";
import { useSession } from "@/lib/session";
import { relativeTime } from "@/lib/time";
import { settle, withBusy } from "@/lib/utils";
import { NotFound } from "@/viewer/status-screens";
import { normalizeUserCode, type DeviceApprovalInfo, type Me } from "@sharedoc/shared";
import {
  CircleCheckIcon,
  CircleXIcon,
  GlobeIcon,
  LaptopIcon,
  LoaderCircleIcon,
  ShieldAlertIcon,
  TerminalIcon,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

/** `/activate[?code=WDJB-MJHT]`: approve or deny a `sharedoc login` started in a terminal. */
export function ActivatePage({ code }: { code: string | null }) {
  const session = useSession();
  if (session.status === "off") return <NotFound />;
  return (
    <AppShell title="Approve a device" center width="max-w-xl">
      {session.status === "loading" ? (
        <Skeleton className="h-72 w-full max-w-sm rounded-2xl" />
      ) : session.status === "anonymous" ? (
        <LoginCard
          auth={session.auth}
          icon={<TerminalIcon className="size-5" />}
          title="Log in to approve the CLI"
          returnTo={code ? `/activate?code=${encodeURIComponent(code)}` : "/activate"}
          testId="activate-login"
        >
          A terminal asked to log in to sharedoc as you. Log in first; you will come back here to check the
          code and approve it.
        </LoginCard>
      ) : (
        <Activate key={code ?? ""} initialCode={code} me={session.me} />
      )}
    </AppShell>
  );
}

type Step =
  | { name: "enter"; error: string | null; code?: string }
  | { name: "loading"; code: string }
  | { name: "confirm"; info: DeviceApprovalInfo }
  | { name: "done"; decision: "approve" | "deny"; info: DeviceApprovalInfo };

function Activate({ initialCode, me }: { initialCode: string | null; me: Me }) {
  const normalized = initialCode ? normalizeUserCode(initialCode) : null;
  const [step, setStep] = useState<Step>(() =>
    normalized
      ? { name: "loading", code: normalized }
      : { name: "enter", error: initialCode ? "This is not a valid code." : null },
  );

  const lookup = async (code: string) => {
    setStep({ name: "loading", code });
    const res = await settle(accountApi.device(code));
    if (res.ok) setStep({ name: "confirm", info: res.value });
    else setStep({ name: "enter", error: deviceError(res.error), code });
  };
  // the code from ?code= is looked up right away; later ones come from the form
  useEffect(() => {
    if (!normalized) return;
    let cancelled = false;
    void settle(accountApi.device(normalized)).then((res) => {
      if (cancelled) return;
      if (res.ok) setStep({ name: "confirm", info: res.value });
      else setStep({ name: "enter", error: deviceError(res.error) });
    });
    return () => {
      cancelled = true;
    };
  }, [normalized]);

  switch (step.name) {
    case "enter":
      return <CodeForm error={step.error} initial={step.code} onSubmit={(c) => void lookup(c)} />;
    case "loading":
      return (
        <Card icon={<LoaderCircleIcon className="size-5 animate-spin" />} title="Checking the code…">
          <p className="font-mono text-sm tracking-widest">{step.code}</p>
        </Card>
      );
    case "confirm":
      return (
        <Confirm
          info={step.info}
          me={me}
          onDecided={(decision) => setStep({ name: "done", decision, info: step.info })}
          onError={(error) => setStep({ name: "enter", error })}
        />
      );
    case "done":
      return step.decision === "approve" ? (
        <Card
          icon={<CircleCheckIcon className="size-5" />}
          tone="success"
          title="Device approved"
          testId="activate-done"
        >
          <p>
            <strong className="font-medium text-foreground">{step.info.deviceName}</strong> is now logged in
            as {me.name}. You can close this tab and go back to the terminal.
          </p>
          <p className="mt-2">It is listed under CLI logins in your account, where you can revoke it.</p>
          <Button variant="outline" className="mt-6 w-full" onClick={() => navigate("/account")}>
            Go to your account
          </Button>
        </Card>
      ) : (
        <Card icon={<CircleXIcon className="size-5" />} title="Request denied" testId="activate-done">
          <p>The terminal was not logged in. If you did not start this, nothing else needs to be done.</p>
        </Card>
      );
  }
}

function deviceError(err: unknown) {
  if (err instanceof ApiRequestError && (err.code === "device-code-invalid" || err.status === 404))
    return "This code is unknown, already used or expired. Run sharedoc login again for a new one.";
  return errorMessage(err);
}

function CodeForm({
  error,
  initial = "",
  onSubmit,
}: {
  error: string | null;
  initial?: string;
  onSubmit: (code: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const [touched, setTouched] = useState(false);
  const code = normalizeUserCode(value);
  const shownError = touched && value && !code ? "Codes look like WDJB-MJHT: eight letters." : error;
  return (
    <form
      className="w-full max-w-sm rounded-2xl border bg-background p-6 shadow-sm sm:p-8"
      onSubmit={(e) => {
        e.preventDefault();
        setTouched(true);
        if (code) onSubmit(code);
      }}
      data-testid="activate-form"
    >
      <div className="mb-5 flex size-11 items-center justify-center rounded-xl bg-primary/10 text-primary">
        <TerminalIcon className="size-5" />
      </div>
      <h1 className="text-lg font-semibold tracking-tight">Approve a CLI login</h1>
      <p className="mt-1.5 text-sm text-muted-foreground">
        Enter the code that <code className="font-mono text-xs">sharedoc login</code> printed in your
        terminal.
      </p>
      <div className="mt-6 grid gap-2">
        <Label htmlFor="user-code">Code</Label>
        <Input
          id="user-code"
          autoFocus
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          placeholder="WDJB-MJHT"
          className="h-11 text-center font-mono text-lg tracking-[0.3em] uppercase"
          value={value}
          aria-invalid={shownError ? true : undefined}
          onChange={(e) => setValue(e.target.value)}
          onBlur={() => setTouched(true)}
        />
        {shownError && <p className="text-sm text-destructive">{shownError}</p>}
      </div>
      <Button type="submit" size="lg" className="mt-5 w-full" disabled={!code}>
        Continue
      </Button>
    </form>
  );
}

function Confirm({
  info,
  me,
  onDecided,
  onError,
}: {
  info: DeviceApprovalInfo;
  me: Me;
  onDecided: (decision: "approve" | "deny") => void;
  onError: (message: string) => void;
}) {
  const now = useNow();
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const decide = async (decision: "approve" | "deny") => {
    const res = await withBusy(
      (b) => setBusy(b ? decision : null),
      () => settle(accountApi.decideDevice(info.userCode, decision)),
    );
    if (res.ok) onDecided(decision);
    else onError(deviceError(res.error));
  };
  return (
    <div
      className="w-full max-w-md rounded-2xl border bg-background p-6 shadow-sm sm:p-8"
      data-testid="activate-confirm"
    >
      <div className="mb-5 flex size-11 items-center justify-center rounded-xl bg-primary/10 text-primary">
        <LaptopIcon className="size-5" />
      </div>
      <h1 className="text-lg font-semibold tracking-tight">Log in this device?</h1>
      <p className="mt-1.5 text-sm text-muted-foreground">
        It will be able to upload, comment and manage documents as you.
      </p>
      <dl className="mt-5 grid gap-3 rounded-xl border bg-muted/40 p-4 text-sm">
        <Row label="Device">
          <span className="font-medium" data-testid="device-name">
            {info.deviceName}
          </span>
        </Row>
        <Row label="Requested from">
          <span className="inline-flex items-center gap-1.5 font-mono text-[13px]" data-testid="device-ip">
            <GlobeIcon className="size-3.5 text-muted-foreground" />
            {info.clientIp}
          </span>
        </Row>
        <Row label="Code">
          <span className="font-mono tracking-widest">{info.userCode}</span>
        </Row>
        <Row label="Requested">
          {relativeTime(info.createdAt, now)} · expires {relativeTime(info.expiresAt, now)}
        </Row>
        <Row label="Account">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <UserAvatar id={me.id} name={me.name} src={me.avatarUrl} size="sm" />
            <span className="truncate">{me.name}</span>
          </span>
        </Row>
      </dl>
      <p className="mt-4 flex gap-2 text-xs text-pretty text-muted-foreground">
        <ShieldAlertIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <span>
          Only approve if you just ran <code className="font-mono">sharedoc login</code> yourself and the code
          matches your terminal. Someone who sent you this link could otherwise act as you.
        </span>
      </p>
      <div className="mt-6 grid grid-cols-2 gap-2">
        <Button
          variant="outline"
          size="lg"
          disabled={!!busy}
          onClick={() => void decide("deny")}
          data-testid="device-deny"
        >
          {busy === "deny" && <LoaderCircleIcon className="animate-spin" />}
          Deny
        </Button>
        <Button
          size="lg"
          disabled={!!busy}
          onClick={() => void decide("approve")}
          data-testid="device-approve"
        >
          {busy === "approve" && <LoaderCircleIcon className="animate-spin" />}
          Approve
        </Button>
      </div>
    </div>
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
  tone,
  testId,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
  tone?: "success";
  testId?: string;
}) {
  return (
    <div
      className="w-full max-w-sm rounded-2xl border bg-background p-6 shadow-sm sm:p-8"
      data-testid={testId}
    >
      <div
        className={
          tone === "success"
            ? "mb-5 flex size-11 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
            : "mb-5 flex size-11 items-center justify-center rounded-xl bg-muted text-muted-foreground"
        }
      >
        {icon}
      </div>
      <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
      <div className="mt-1.5 text-sm text-pretty text-muted-foreground">{children}</div>
    </div>
  );
}
