/** Sharing helpers used by the document and folder people lists. */
import { ApiRequestError, errorMessage } from "@/lib/api";
import { settle } from "@/lib/utils";
import type { DocRole } from "@sharedoc/shared";
import { toast } from "sonner";

export const ROLES: { value: DocRole; hint: string }[] = [
  { value: "viewer", hint: "View and comment" },
  { value: "editor", hint: "Plus new versions, title, description" },
  { value: "owner", hint: "Plus sharing, password, expiry, delete" },
];

export const isForbidden = (err: unknown) => err instanceof ApiRequestError && err.status === 403;

const DOC_LAST_OWNER = "A document with owners always keeps at least one. Make someone else owner first.";

/** Runs a sharing call; reports errors (last owner, …) and reloads the list (and with it the caller's role). */
export async function run(
  promise: Promise<unknown>,
  reload: () => void,
  success?: string,
  lastOwnerMessage = DOC_LAST_OWNER,
) {
  const res = await settle(promise);
  if (!res.ok) {
    const err = res.error;
    toast.error(
      err instanceof ApiRequestError && err.code === "last-owner" ? lastOwnerMessage : errorMessage(err),
    );
    // 403: someone else took the owner role away meanwhile; the reload shows what is left
    if (isForbidden(err)) reload();
    return false;
  }
  if (success) toast.success(success);
  reload();
  return true;
}

/** What a grant by email answers (documents and folders alike). */
export type GrantResult =
  | { status: "granted"; member: { user: { name: string } } }
  | { status: "invited"; invite: { email: string } };
