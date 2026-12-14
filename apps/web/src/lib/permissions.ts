import {
  DOC_ROLE_RANK,
  type AccountRef,
  type Comment,
  type DocMeta,
  type DocRole,
  type Reaction,
} from "@sharedoc/shared";

type UnlockedMeta = Extract<DocMeta, { locked: false }>;

/**
 * What the viewer may offer, from the caller's role (docs/concept-accounts.md, permission matrix).
 * Servers without accounts send no `role`: there `owner` (edit token) means everything, else viewer.
 */
export interface DocCapabilities {
  role: DocRole;
  /** The doc has at least one owner account (the edit token then only carries editor rights). */
  owned: boolean;
  /** The logged-in user is one of the owner accounts. */
  accountOwner: boolean;
  /** New versions, title and description. */
  canEdit: boolean;
  /**
   * The owner role is the caller's own (an owner account, or the edit token on an ownerless doc), not
   * only through a workspace folder. Password, expiry and delete need it.
   */
  ownOwner: boolean;
  /** Password (link mode only: restricted docs have none). */
  canSetPassword: boolean;
  canSetExpiry: boolean;
  canDelete: boolean;
  /** Edit or delete other people's comments. */
  canModerate: boolean;
  /** People, link mode, transfer: owner accounts only, never the edit token. */
  canManagePeople: boolean;
  /** Any of password, expiry, delete: the viewer shows its "Owner" menu section. */
  ownerMenu: boolean;
}

export function roleOf(meta: Pick<UnlockedMeta, "role" | "owner">): DocRole {
  return meta.role ?? (meta.owner ? "owner" : "viewer");
}

export function capabilitiesOf(
  meta: Pick<UnlockedMeta, "role" | "owner" | "owners" | "linkMode" | "viaFolder">,
  meId: string | null,
): DocCapabilities {
  const role = roleOf(meta);
  const owners = meta.owners ?? [];
  const owned = owners.length > 0;
  const accountOwner = !!meId && owners.some((o) => o.id === meId);
  const isOwner = role === "owner";
  // `viaFolder`: the role comes from a workspace folder and is higher than the caller's own.
  const ownOwner = isOwner && !meta.viaFolder;
  return {
    role,
    owned,
    accountOwner,
    ownOwner,
    canEdit: DOC_ROLE_RANK[role] >= DOC_ROLE_RANK.editor,
    canSetPassword: ownOwner && meta.linkMode !== "restricted",
    canSetExpiry: ownOwner,
    canDelete: ownOwner,
    canModerate: isOwner,
    canManagePeople: isOwner && accountOwner,
    ownerMenu: ownOwner,
  };
}

/** How the share dialog / menu describes the edit link (its rights depend on whether the doc has owners). */
export function editLinkCopy(owned: boolean, restricted: boolean): { label: string; description: string } {
  if (!owned)
    return {
      label: "Copy edit link",
      description: "Owner rights: new versions from the CLI, settings, delete",
    };
  if (restricted)
    return {
      label: "Edit link (editor rights, also opens this restricted doc)",
      description:
        "New versions, title and description. Anyone holding it can open this doc without being added.",
    };
  return { label: "Edit link (editor rights)", description: "New versions, title and description" };
}

export const ROLE_LABEL: Record<DocRole, string> = { owner: "Owner", editor: "Editor", viewer: "Viewer" };

/**
 * "Own comment" (edit, delete): decided by the account when the comment has one, by this browser's
 * client id otherwise (comments made before logging in stay tied to the browser).
 */
export function isOwnComment(comment: Pick<Comment, "author">, selfId: string, meId: string | null): boolean {
  if (comment.author.account) return !!meId && comment.author.account.id === meId;
  return comment.author.id === selfId;
}

/** Whether one of a reaction's authors is the current user (same rule as comments). */
export function isOwnReactionAuthor(
  author: Reaction["authors"][number],
  selfId: string,
  meId: string | null,
): boolean {
  if (author.account) return !!meId && author.account.id === meId;
  return author.id === selfId;
}

/** "Claude · for Robin Lamberti" for an agent acting for an account; null for everyone else. */
export function actingFor(author: { kind: string; account?: AccountRef }): AccountRef | null {
  return author.kind === "agent" && author.account ? author.account : null;
}

/**
 * Whether the server accepted the edit token a request carried. Servers with accounts say so in
 * `editToken`; `owner` alone is not proof there (an owner account is `owner` with any token). Servers
 * without accounts only send `owner`, which then means exactly "valid edit token".
 */
export function editTokenAccepted(meta: Pick<UnlockedMeta, "editToken" | "owner">): boolean {
  return meta.editToken ?? meta.owner;
}

/**
 * Whether this tab should exchange its stored edit token for an edit access token (POST /unlock): the
 * WebSocket and `/raw` links cannot send the edit token, so on a protected or restricted doc they need
 * an access token, and only one obtained with the edit token opens a restricted doc and survives a
 * password change. A password access token is replaced; an edit one is kept.
 */
export function needsEditAccessToken(
  meta: Pick<UnlockedMeta, "editToken" | "owner" | "protected" | "linkMode">,
  opts: { storedEditToken: boolean; accessTokenKind: "password" | "edit" | null },
): boolean {
  if (!opts.storedEditToken || !editTokenAccepted(meta)) return false;
  if (!meta.protected && meta.linkMode !== "restricted") return false;
  return opts.accessTokenKind !== "edit";
}
