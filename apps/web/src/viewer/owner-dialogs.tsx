import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api, errorMessage } from "@/lib/api";
import { removeOwnedDoc } from "@/lib/owned";
import { expiryLabel } from "@/lib/time";
import { settle } from "@/lib/utils";
import { LIMITS, type DocMeta } from "@sharedoc/shared";
import { LoaderCircleIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

export type OwnerDialog = "password" | "expiry" | "delete" | null;
type Meta = Extract<DocMeta, { locked: false }>;

export const EXPIRY_OPTIONS = [
  { value: "never", label: "Never" },
  { value: "1h", label: "1 hour" },
  { value: "1d", label: "1 day" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
] as const;

export function OwnerDialogs({
  dialog,
  onClose,
  meta,
  onMeta,
  onDeleted,
}: {
  dialog: OwnerDialog;
  onClose: () => void;
  meta: Meta;
  onMeta: (m: Meta) => void;
  onDeleted: () => void;
}) {
  return (
    <Dialog open={dialog !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        {dialog === "password" && <PasswordForm meta={meta} onMeta={onMeta} onClose={onClose} />}
        {dialog === "expiry" && <ExpiryForm meta={meta} onMeta={onMeta} onClose={onClose} />}
        {dialog === "delete" && <DeleteForm meta={meta} onDeleted={onDeleted} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

function useBusy() {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    const res = await settle(fn());
    if (!res.ok) toast.error(errorMessage(res.error));
    setBusy(false);
  };
  return { busy, run };
}

function PasswordForm({ meta, onMeta, onClose }: { meta: Meta; onMeta: (m: Meta) => void; onClose: () => void }) {
  const [password, setPassword] = useState("");
  const { busy, run } = useBusy();
  const valid = password.length >= LIMITS.minPasswordLength;
  const save = (value: string | null) =>
    run(async () => {
      const m = await api.updateSettings(meta.id, { password: value });
      // The WebSocket cannot carry the edit-token header: get an access token for this tab too.
      if (value) await api.unlock(meta.id, value).catch(() => null);
      if (!m.locked) onMeta(m);
      toast.success(value ? "Password set — viewers now need it to open the document" : "Password removed");
      onClose();
    });
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) void save(password);
      }}
    >
      <DialogHeader>
        <DialogTitle>{meta.protected ? "Change password" : "Protect with a password"}</DialogTitle>
        <DialogDescription>
          Viewers, commenters and agents will need the password to open the document, its comments and the live room.
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-2">
        <Label htmlFor="new-password">New password</Label>
        <Input
          id="new-password"
          type="password"
          autoComplete="new-password"
          autoFocus
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder={`At least ${LIMITS.minPasswordLength} characters`}
        />
      </div>
      <DialogFooter className="gap-2 sm:justify-between">
        {meta.protected ? (
          <Button type="button" variant="destructive" disabled={busy} onClick={() => void save(null)}>
            Remove password
          </Button>
        ) : (
          <span />
        )}
        <Button type="submit" disabled={!valid || busy}>
          {busy && <LoaderCircleIcon className="animate-spin" />}
          Save password
        </Button>
      </DialogFooter>
    </form>
  );
}

function ExpiryForm({ meta, onMeta, onClose }: { meta: Meta; onMeta: (m: Meta) => void; onClose: () => void }) {
  const [value, setValue] = useState<string>("7d");
  const { busy, run } = useBusy();
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          const m = await api.updateSettings(meta.id, { expiresIn: value });
          if (!m.locked) onMeta(m);
          toast.success(value === "never" ? "The document no longer expires" : "Expiry updated");
          onClose();
        });
      }}
    >
      <DialogHeader>
        <DialogTitle>Set expiry</DialogTitle>
        <DialogDescription>
          {expiryLabel(meta.expiresAt)}. When it expires, the document and all comments are deleted permanently.
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-2">
        <Label>Expires in</Label>
        <Select value={value} onValueChange={setValue}>
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {EXPIRY_OPTIONS.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy}>
          {busy && <LoaderCircleIcon className="animate-spin" />}
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}

function DeleteForm({ meta, onDeleted, onClose }: { meta: Meta; onDeleted: () => void; onClose: () => void }) {
  const { busy, run } = useBusy();
  return (
    <div className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Delete “{meta.title || "Untitled"}”?</DialogTitle>
        <DialogDescription>
          This permanently deletes every version, page and comment. Anyone viewing it right now will be told it was deleted. This cannot be undone.
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="destructive"
          disabled={busy}
          data-testid="confirm-delete"
          onClick={() =>
            void run(async () => {
              await api.deleteDoc(meta.id);
              removeOwnedDoc(meta.id);
              onClose();
              onDeleted();
            })
          }
        >
          {busy && <LoaderCircleIcon className="animate-spin" />}
          Delete document
        </Button>
      </DialogFooter>
    </div>
  );
}
