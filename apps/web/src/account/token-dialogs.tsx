import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useCopy } from "@/hooks/use-copy";
import { accountApi, errorMessage } from "@/lib/api";
import { forgetSession } from "@/lib/session";
import { absoluteTime } from "@/lib/time";
import { settle, withBusy } from "@/lib/utils";
import { LIMITS, type AuthTokenInfo, type CreateTokenResponse } from "@sharedoc/shared";
import { CheckIcon, CopyIcon, KeyRoundIcon, LoaderCircleIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

const TOKEN_EXPIRY = [
  { value: "30d", label: "30 days" },
  { value: "90d", label: "90 days" },
  { value: "52w", label: "1 year" },
  { value: "never", label: "No expiry" },
] as const;

/** "New token" → name + expiry → the token, shown exactly once. */
export function CreateTokenDialog({ onCreated }: { onCreated: () => void }) {
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<CreateTokenResponse | null>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) setCreated(null);
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" data-testid="new-token">
          <PlusIcon />
          New token
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        {created ? (
          <TokenCreated created={created} onDone={() => setOpen(false)} />
        ) : (
          <CreateTokenForm
            onCreated={(res) => {
              setCreated(res);
              onCreated();
            }}
            onCancel={() => setOpen(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function CreateTokenForm({
  onCreated,
  onCancel,
}: {
  onCreated: (res: CreateTokenResponse) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [expiresIn, setExpiresIn] = useState<string>("90d");
  const [busy, setBusy] = useState(false);
  const clean = name.trim();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!clean) return;
    const res = await withBusy(setBusy, () => settle(accountApi.createToken({ name: clean, expiresIn })));
    if (res.ok) onCreated(res.value);
    else toast.error("Could not create the token", { description: errorMessage(res.error) });
  };
  return (
    <form onSubmit={submit} className="grid gap-4">
      <DialogHeader>
        <DialogTitle>New API token</DialogTitle>
        <DialogDescription>
          For an agent, a script or CI. It can do everything your account can, so give each use its own token
          and revoke it when it is no longer needed.
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-2">
        <Label htmlFor="token-name">Name</Label>
        <Input
          id="token-name"
          autoFocus
          placeholder="e.g. Claude on my laptop"
          maxLength={LIMITS.maxTokenNameLength}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="token-expiry">Expires after</Label>
        <Select value={expiresIn} onValueChange={setExpiresIn}>
          <SelectTrigger id="token-expiry" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TOKEN_EXPIRY.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={!clean || busy} data-testid="create-token">
          {busy && <LoaderCircleIcon className="animate-spin" />}
          Create token
        </Button>
      </DialogFooter>
    </form>
  );
}

function TokenCreated({ created, onDone }: { created: CreateTokenResponse; onDone: () => void }) {
  const { copied, copy } = useCopy();
  return (
    <div className="grid gap-4" data-testid="token-created">
      <DialogHeader>
        <DialogTitle>Token created</DialogTitle>
        <DialogDescription>
          “{created.info.name}”
          {created.info.expiresAt ? `, valid until ${absoluteTime(created.info.expiresAt)}` : ", no expiry"}.
        </DialogDescription>
      </DialogHeader>
      <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-900 dark:text-amber-200">
          <KeyRoundIcon className="size-3.5" />
          Copy it now — it is shown only once
        </div>
        <div className="mt-2 flex gap-2">
          <Input
            readOnly
            value={created.token}
            aria-label="API token"
            className="bg-background font-mono text-xs"
            onFocus={(e) => e.currentTarget.select()}
            data-testid="token-value"
          />
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="bg-background"
            aria-label="Copy token"
            onClick={() => void copy(created.token, "Token copied")}
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
          </Button>
        </div>
        <p className="mt-2 text-xs text-amber-900/80 dark:text-amber-200/80">
          Use it as <code>SHAREDOC_TOKEN</code> for the CLI, or send <code>Authorization: Bearer …</code>.
        </p>
      </div>
      <DialogFooter>
        <Button type="button" onClick={onDone} data-testid="token-done">
          Done
        </Button>
      </DialogFooter>
    </div>
  );
}

const REVOKE_COPY = {
  session: { action: "Log out", title: "Log out of this browser?", done: "Logged out of that browser" },
  cli: { action: "Revoke", title: "Revoke this CLI login?", done: "CLI login revoked" },
  pat: { action: "Revoke", title: "Revoke this token?", done: "Token revoked" },
  mcp: { action: "Revoke", title: "Revoke this MCP login?", done: "MCP login revoked" },
} as const;

export function RevokeButton({ token, onRevoked }: { token: AuthTokenInfo; onRevoked: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const copy = REVOKE_COPY[token.kind];
  const revoke = async () => {
    const res = await withBusy(setBusy, () => settle(accountApi.revokeToken(token.id)));
    if (!res.ok) return toast.error(errorMessage(res.error));
    setOpen(false);
    if (token.current) {
      // revoking the session of this request logs out here
      location.assign("/");
      return;
    }
    toast.success(copy.done);
    onRevoked();
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="shrink-0 text-muted-foreground"
          data-testid="revoke-token"
        >
          {copy.action}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>
            {token.current
              ? "This is the browser you are using: you will be logged out here."
              : `“${token.name}” stops working immediately.`}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy}
            onClick={() => void revoke()}
            data-testid="confirm-revoke"
          >
            {busy && <LoaderCircleIcon className="animate-spin" />}
            {copy.action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const CONFIRM_WORD = "delete";

export function DeleteAccountDialog() {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const confirmed = typed.trim().toLowerCase() === CONFIRM_WORD;
  const remove = async () => {
    const res = await withBusy(setBusy, () => settle(accountApi.deleteMe()));
    if (!res.ok)
      return toast.error("Could not delete your account", { description: errorMessage(res.error) });
    forgetSession();
    const n = res.value.deletedDocs;
    toast.success("Your account was deleted", {
      description: n
        ? `${n} document${n === 1 ? "" : "s"} only you owned ${n === 1 ? "was" : "were"} deleted too.`
        : undefined,
    });
    setTimeout(() => location.assign("/"), 1200);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) setTyped("");
      }}
    >
      <DialogTrigger asChild>
        <Button variant="destructive" size="sm" data-testid="delete-account">
          <Trash2Icon />
          Delete account
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (confirmed) void remove();
          }}
        >
          <DialogHeader>
            <DialogTitle>Delete your account?</DialogTitle>
            <DialogDescription>
              Documents only you own are deleted with all their comments. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="confirm-delete-account">
              Type <span className="font-mono font-semibold">{CONFIRM_WORD}</span> to confirm
            </Label>
            <Input
              id="confirm-delete-account"
              autoFocus
              autoComplete="off"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="destructive"
              disabled={!confirmed || busy}
              data-testid="confirm-delete-account"
            >
              {busy && <LoaderCircleIcon className="animate-spin" />}
              Delete account
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
