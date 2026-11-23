import { api, ApiRequestError, getAccessTokenKind } from "@/lib/api";
import { displayName, useIdentity } from "@/lib/identity";
import { getEditToken } from "@/lib/owned";
import { needsEditAccessToken } from "@/lib/permissions";
import { refreshSession, useMe, useSessionEpoch } from "@/lib/session";
import { useStore } from "@/lib/store";
import { settle, sleep } from "@/lib/utils";
import { LIMITS, type DocMeta, type PresenceSelection } from "@sharedoc/shared";
import { useEffect, useEffectEvent, useState } from "react";
import { RealtimeClient, type RealtimeEvent } from "./realtime";

/**
 * The document's live room: one WebSocket for this workspace, renamed when the display name changes.
 * Logged in, the name is the account's (the server ignores the one in `hello` for accounts anyway).
 */
export function useLiveRoom(docId: string) {
  const identity = useIdentity();
  const me = useMe();
  // (`hello` names are capped; the server shows the full account name)
  const myName = me ? me.name.slice(0, LIMITS.maxNameLength) : displayName(identity);
  const [client] = useState(() => new RealtimeClient(docId, { clientId: identity.id, name: myName }));
  const room = useStore(client.store);
  // a login or logout (also in another tab) reconnects under the new identity
  const epoch = useSessionEpoch();

  useEffect(() => {
    client.restart();
    return () => client.stop();
  }, [client, epoch]);
  useEffect(() => {
    client.rename(myName);
  }, [client, myName]);

  return { client, room, myName, selfId: identity.id, me };
}

/** Subscribe to the room's events (comments, summon, peers leaving, document updates, close). */
export function useRoomEvents(client: RealtimeClient, onEvent: (e: RealtimeEvent) => void) {
  const handleEvent = useEffectEvent(onEvent);
  useEffect(() => {
    const off = client.on((e) => handleEvent(e));
    return () => {
      off();
    };
  }, [client]);
}

/** Advertise the page we are on and what we are selecting / about to comment on. */
export function usePresenceSync(client: RealtimeClient, page: string, selection: PresenceSelection | null) {
  useEffect(() => {
    client.updatePresence({ page, cursor: null, viewport: null });
  }, [client, page]);
  useEffect(() => {
    client.updatePresence({ selection });
  }, [client, selection]);
}

type UnlockedMeta = Extract<DocMeta, { locked: false }>;

/**
 * Makes sure the live room's WebSocket (and `/raw` links) can carry this tab's edit token: they cannot
 * send it as a header, so on a protected or restricted doc it is exchanged for an edit access token.
 * A password access token is replaced, since it neither opens a restricted doc nor survives a
 * password change.
 */
export async function ensureSocketAccess(meta: UnlockedMeta): Promise<void> {
  const needed = needsEditAccessToken(meta, {
    storedEditToken: !!getEditToken(meta.id),
    accessTokenKind: getAccessTokenKind(meta.id),
  });
  if (needed) await settle(api.unlockAsOwner(meta.id));
}

/** What to do after the server closed the room with 4401 (locked) or 4403 (restricted). */
export type RoomRecovery =
  | { next: "rejoin"; meta: UnlockedMeta | null }
  | { next: "gone"; why: "locked" | "restricted" | "not-found" };

/**
 * The room was closed because access changed: a password was set or changed (4401, for everyone in
 * the room), our session was revoked (4401), or a grant was removed / the doc became restricted
 * (4403). Decides from fresh metadata, never from what this tab cached: a member or the holder of
 * the edit token rejoins, a link visitor rejoins while the link still opens the doc, and only a doc
 * that now asks for its password (or is restricted to others) leaves the workspace.
 */
export async function recoverRoomAccess(docId: string): Promise<RoomRecovery> {
  await sleep(400);
  // a revoked session shows as a logout (and reconnects the room as whoever is left)
  await refreshSession();
  const res = await settle(api.getMeta(docId));
  if (!res.ok) {
    const err = res.error;
    if (err instanceof ApiRequestError && (err.status === 404 || err.status === 410))
      return { next: "gone", why: "not-found" };
    if (err instanceof ApiRequestError && err.code === "restricted")
      return { next: "gone", why: "restricted" };
    if (err instanceof ApiRequestError && err.code === "locked") return { next: "gone", why: "locked" };
    // offline or a server error: try the room again (the retry limit of the caller applies)
    return { next: "rejoin", meta: null };
  }
  const meta = res.value;
  if (meta.locked) return { next: "gone", why: meta.reason === "restricted" ? "restricted" : "locked" };
  await ensureSocketAccess(meta);
  return { next: "rejoin", meta };
}
