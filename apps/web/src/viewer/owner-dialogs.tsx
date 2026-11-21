import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api, errorMessage } from "@/lib/api";
import { removeOwnedDoc } from "@/lib/owned";
import { EXPIRY_OPTIONS } from "@/lib/expiry";
import { expiryLabel } from "@/lib/time";
import { settle, withBusy } from "@/lib/utils";
import { LIMITS, type DocMeta } from "@sharedoc/shared";
import { LoaderCircleIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

/** `details` (title, description) is for editors and up; the others need the owner role. */
export type OwnerDialog = "details" | "password" | "expiry" | "delete" | null;
type Meta = Extract<DocMeta, { locked: false }>;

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
        {dialog === "details" && <DetailsForm meta={meta} onMeta={onMeta} onClose={onClose} />}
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
    const res = await withBusy(setBusy, () => settle(fn()));
    if (!res.ok) toast.error(errorMessage(res.error));
  };
  return { busy, run };
}

function DetailsForm({
  meta,
  onMeta,
  onClose,
}: {
  meta: Meta;
  onMeta: (m: Meta) => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(meta.title);
  const [description, setDescription] = useState(meta.description);
  const { busy, run } = useBusy();
  const changed = title.trim() !== meta.title || description.trim() !== meta.description;
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          const m = await api.updateSettings(meta.id, {
            title: title.trim(),
            description: description.trim(),
          });
          if (!m.locked) onMeta(m);
          toast.success("Title and description saved");
          onClose();
        });
      }}
    >
      <DialogHeader>
        <DialogTitle>Title and description</DialogTitle>
        <DialogDescription>
          Shown here, in document lists and to agents reading the document. They stay when a new version is
          uploaded.
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-2">
        <Label htmlFor="doc-title">Title</Label>
        <Input
          id="doc-title"
          autoFocus
          value={title}
          maxLength={LIMITS.maxTitleLength}
          onChange={(e) => setTitle(e.target.value)}
          aria-describedby="doc-title-hint"
          data-testid="details-title"
        />
        <p id="doc-title-hint" className="text-xs text-muted-foreground">
          Leave empty to use the document’s own title or first heading.
        </p>
      </div>
      <div className="grid gap-2">
        <Label htmlFor="doc-description">Description</Label>
        <Textarea
          id="doc-description"
          rows={3}
          value={description}
          maxLength={LIMITS.maxDescriptionLength}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="What this document is about (optional)"
          data-testid="details-description"
        />
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || !changed} data-testid="details-save">
          {busy && <LoaderCircleIcon className="animate-spin" />}
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}

function PasswordForm({
  meta,
  onMeta,
  onClose,
}: {
  meta: Meta;
  onMeta: (m: Meta) => void;
  onClose: () => void;
}) {
  const [password, setPassword] = useState("");
  const { busy, run } = useBusy();
  const valid = password.length >= LIMITS.minPasswordLength;
  const save = (value: string | null) =>
    run(async () => {
      const m = await api.updateSettings(meta.id, { password: value });
      // The new password invalidates earlier access tokens; exchange the edit token for a fresh one
      // right away so this tab's live connection (which cannot send the edit-token header) can rejoin.
      if (value) await settle(api.unlockAsOwner(meta.id));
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
          Viewers, commenters and agents will need the password to open the document, its comments and the
          live room.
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

function ExpiryForm({
  meta,
  onMeta,
  onClose,
}: {
  meta: Meta;
  onMeta: (m: Meta) => void;
  onClose: () => void;
}) {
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
          {expiryLabel(meta.expiresAt)}. When it expires, the document and all comments are deleted
          permanently.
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

function DeleteForm({
  meta,
  onDeleted,
  onClose,
}: {
  meta: Meta;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const { busy, run } = useBusy();
  return (
    <div className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Delete “{meta.title || "Untitled"}”?</DialogTitle>
        <DialogDescription>
          This permanently deletes every version, page and comment. Anyone viewing it right now will be told
          it was deleted. This cannot be undone.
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
