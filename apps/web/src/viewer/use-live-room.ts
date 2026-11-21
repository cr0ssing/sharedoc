import { api, getAccessToken } from "@/lib/api";
import { displayName, useIdentity } from "@/lib/identity";
import { getEditToken } from "@/lib/owned";
import { useMe } from "@/lib/session";
import { useStore } from "@/lib/store";
import { settle, sleep } from "@/lib/utils";
import { LIMITS, type Anchor } from "@sharedoc/shared";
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

  useEffect(() => {
    client.start();
    return () => client.stop();
  }, [client]);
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
export function usePresenceSync(client: RealtimeClient, page: string, selection: Anchor | null) {
  useEffect(() => {
    client.updatePresence({ page, cursor: null, viewport: null });
  }, [client, page]);
  useEffect(() => {
    client.updatePresence({ selection });
  }, [client, selection]);
}

/**
 * The room was closed with 4401 (a password was set or changed, or our access token expired).
 * The owner exchanges the edit token for fresh access; others keep going only if they still have
 * access via an access token. Resolves to what the caller should do.
 */
export async function regainRoomAccess(docId: string): Promise<"rejoin" | "locked"> {
  await sleep(400);
  if (getEditToken(docId)) {
    const res = await settle(api.unlockAsOwner(docId));
    if (res.ok) return "rejoin";
  }
  const meta = await settle(api.getMeta(docId));
  if (!meta.ok || meta.value.locked || !getAccessToken(docId)) return "locked";
  return "rejoin";
}
