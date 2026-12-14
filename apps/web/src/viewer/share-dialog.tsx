import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { UserAvatar } from "@/components/user-avatar";
import { useCopy } from "@/hooks/use-copy";
import { api, errorMessage } from "@/lib/api";
import { useOwnedDocs } from "@/lib/owned";
import { editLinkCopy, ROLE_LABEL, type DocCapabilities } from "@/lib/permissions";
import { editLink } from "@/lib/router";
import { settle, withBusy } from "@/lib/utils";
import type { LinkMode, Me } from "@sharedoc/shared";
import { CheckIcon, CopyIcon, GlobeIcon, KeyRoundIcon, LoaderCircleIcon, UsersIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import type { UnlockedMeta } from "./doc-viewer";
import { PeopleSection } from "./people-section";

/**
 * Share (instances with login): the link and how far it reaches, the edit link when this browser
 * holds it, and for owner accounts the people with access (concept: Sharing).
 */
export function ShareDialog({
  open,
  onOpenChange,
  meta,
  caps,
  me,
  onMeta,
  onAccessChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  meta: UnlockedMeta;
  caps: DocCapabilities;
  me: Me | null;
  onMeta: (meta: UnlockedMeta) => void;
  /** The caller's own grant may have changed: reload the doc's metadata (role, capabilities). */
  onAccessChange: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[calc(100svh-2rem)] gap-0 overflow-y-auto p-0 sm:max-w-lg"
        data-testid="share-dialog"
      >
        <DialogHeader className="border-b px-5 pt-5 pb-4">
          <DialogTitle className="truncate pr-6">Share “{meta.title || "Untitled"}”</DialogTitle>
          <DialogDescription>
            {caps.canManagePeople
              ? "Choose who can open this document and what they may do."
              : `Your role: ${ROLE_LABEL[caps.role]}${caps.role === "viewer" ? " (view and comment)" : caps.role === "editor" ? " (new versions, title, description)" : ""}${meta.viaFolder ? ", through a shared folder it is filed in" : ""}${caps.role === "owner" && !caps.ownOwner ? ". Only the document's own owners can delete it or change its password or expiry" : ""}.`}
          </DialogDescription>
        </DialogHeader>
        {open && (
          <ShareBody meta={meta} caps={caps} me={me} onMeta={onMeta} onAccessChange={onAccessChange} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ShareBody({
  meta,
  caps,
  me,
  onMeta,
  onAccessChange,
}: {
  meta: UnlockedMeta;
  caps: DocCapabilities;
  me: Me | null;
  onMeta: (meta: UnlockedMeta) => void;
  onAccessChange: () => void;
}) {
  const restricted = meta.linkMode === "restricted";
  const owners = meta.owners ?? [];
  return (
    <div className="grid grid-cols-1 gap-5 px-5 pt-4 pb-5">
      <LinkSection meta={meta} caps={caps} onMeta={onMeta} />
      <EditLinkSection meta={meta} owned={caps.owned} restricted={restricted} />
      {caps.canManagePeople ? (
        <PeopleSection
          docId={meta.id}
          me={me!}
          linkMode={meta.linkMode ?? "link"}
          role={caps.role}
          onAccessChange={onAccessChange}
        />
      ) : (
        owners.length > 0 && (
          <div className="grid gap-2">
            <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              Owner{owners.length === 1 ? "" : "s"}
            </h3>
            <ul className="grid gap-1.5">
              {owners.map((o) => (
                <li key={o.id} className="flex items-center gap-2 text-sm">
                  <UserAvatar id={o.id} name={o.name} src={o.avatarUrl} size="sm" signedIn />
                  <span className="truncate">{o.name}</span>
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">
              Only owners can add people or change who can open it.
            </p>
          </div>
        )
      )}
    </div>
  );
}

const LINK_MODE_LABEL: Record<LinkMode, string> = {
  link: "Anyone with the link",
  restricted: "Only people added below",
};
const LINK_MODES = (Object.keys(LINK_MODE_LABEL) as LinkMode[]).map((value) => ({
  value,
  label: LINK_MODE_LABEL[value],
}));

function LinkSection({
  meta,
  caps,
  onMeta,
}: {
  meta: UnlockedMeta;
  caps: DocCapabilities;
  onMeta: (meta: UnlockedMeta) => void;
}) {
  const { copied, copy } = useCopy();
  const [busy, setBusy] = useState(false);
  const mode = meta.linkMode ?? "link";
  const url = `${location.origin}/d/${meta.id}`;
  const reach =
    mode === "restricted"
      ? "Only people added below can open it, after logging in."
      : meta.protected
        ? "Anyone with the link and the password can view and comment."
        : "Anyone with the link can view and comment.";

  const setMode = async (linkMode: LinkMode) => {
    if (linkMode === mode) return;
    const res = await withBusy(setBusy, () => settle(api.updateSettings(meta.id, { linkMode })));
    if (!res.ok)
      return toast.error("Could not change who can open it", { description: errorMessage(res.error) });
    if (!res.value.locked) onMeta(res.value);
    toast.success(
      linkMode === "restricted"
        ? "Only people you added can open it now"
        : "Anyone with the link can open it now",
      linkMode === "restricted" && meta.protected
        ? { description: "The password was removed: it is not needed any more." }
        : undefined,
    );
  };

  return (
    <div className="grid gap-2.5">
      <div className="flex items-center gap-3">
        <span className="hidden size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground sm:flex">
          {mode === "restricted" ? <UsersIcon className="size-4" /> : <GlobeIcon className="size-4" />}
        </span>
        <div className="min-w-0 flex-1">
          {caps.canManagePeople ? (
            <Select value={mode} onValueChange={(v) => void setMode(v as LinkMode)} disabled={busy}>
              <SelectTrigger
                size="sm"
                className="-ml-2 h-7 max-w-full border-transparent px-2 font-medium shadow-none hover:bg-muted"
                aria-label="Who can open the document"
                data-testid="link-mode"
              >
                <SelectValue />
                {busy && <LoaderCircleIcon className="animate-spin" />}
              </SelectTrigger>
              <SelectContent>
                {LINK_MODES.map((m) => (
                  <SelectItem key={m.value} value={m.value}>
                    {m.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <p className="text-sm font-medium">{LINK_MODE_LABEL[mode]}</p>
          )}
          <p className="text-xs text-muted-foreground">{reach}</p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="shrink-0"
          aria-label="Copy link"
          onClick={() => void copy(url, "Link copied")}
          data-testid="share-read"
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
          <span className="hidden sm:inline">Copy link</span>
        </Button>
      </div>
    </div>
  );
}

function EditLinkSection({
  meta,
  owned,
  restricted,
}: {
  meta: UnlockedMeta;
  owned: boolean;
  restricted: boolean;
}) {
  const { copied, copy } = useCopy();
  const editToken = useOwnedDocs().find((d) => d.id === meta.id)?.editToken;
  if (!editToken) return null;
  const text = editLinkCopy(owned, restricted);
  return (
    <div className="flex items-center gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
      <span className="hidden size-9 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-amber-700 sm:flex dark:text-amber-300">
        <KeyRoundIcon className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-amber-950 dark:text-amber-100" data-testid="edit-link-label">
          {owned ? text.label : "Edit link"}
        </p>
        <p className="text-xs text-amber-900/80 dark:text-amber-200/80">{text.description}</p>
      </div>
      <Button
        variant="outline"
        size="sm"
        className="shrink-0 bg-background"
        onClick={() => void copy(editLink(meta.id, editToken), "Edit link copied")}
        data-testid="share-edit"
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
        Copy
      </Button>
    </div>
  );
}
