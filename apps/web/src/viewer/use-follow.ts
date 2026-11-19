import type { Peer, PresenceState } from "@sharedoc/shared";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { toast } from "sonner";
import type { RealtimeClient } from "./realtime";

interface Following {
  connId: string;
  /** Name when following started — used for messages once the peer is gone. */
  name: string;
}

/**
 * Follow mode (purely client-side): mirror the followed peer's page and viewport whenever their
 * presence changes in the room. Stops when the peer leaves — decided while handling the leave /
 * reconnect event, not by watching the peer list.
 */
export function useFollow({
  client,
  peers,
  onMirror,
}: {
  client: RealtimeClient;
  peers: Peer[];
  /** Apply the followed peer's state (navigate to their page or scroll to their viewport). */
  onMirror: (state: PresenceState) => void;
}) {
  const [following, setFollowing] = useState<Following | null>(null);
  const followedPeer = following ? (peers.find((p) => p.connId === following.connId) ?? null) : null;
  const followingId = following?.connId ?? null;
  const lastMirrored = useRef<PresenceState | null>(null);

  useEffect(() => {
    client.updatePresence({ following: followingId });
  }, [client, followingId]);

  const mirror = (state: PresenceState | null | undefined) => {
    if (!state || state === lastMirrored.current) return;
    lastMirrored.current = state;
    onMirror(state);
  };
  // Room updates arrive from the WebSocket (an external store): mirror in that callback.
  const onRoomChange = useEffectEvent(() => {
    if (following) mirror(client.store.get().peers.find((p) => p.connId === following.connId)?.state);
  });
  useEffect(() => {
    const off = client.store.subscribe(() => onRoomChange());
    return () => {
      off();
    };
  }, [client]);

  const stopWithNotice = (message: string) => {
    setFollowing(null);
    toast(message);
  };

  return {
    followingId,
    followedPeer,
    /** The followed peer's latest presence (e.g. to restore their viewport after a page load). */
    followState: followedPeer?.state ?? null,
    start(connId: string, name?: string) {
      const peer = peers.find((p) => p.connId === connId);
      setFollowing({ connId, name: name ?? peer?.name ?? "them" });
      lastMirrored.current = null;
      mirror(peer?.state);
    },
    stop(quiet?: boolean) {
      if (!following) return;
      setFollowing(null);
      if (!quiet) toast(`Stopped following ${followedPeer?.name ?? following.name}`, { duration: 2000 });
    },
    /** A peer left the room (called before it is removed from the peer list). */
    peerLeft(peer: Peer) {
      if (following?.connId === peer.connId) stopWithNotice(`${peer.name} left — stopped following`);
    },
    /** Our connection came back with a fresh peer list; the followed peer may be gone. */
    reconnected(current: Peer[]) {
      if (following && !current.some((p) => p.connId === following.connId)) {
        stopWithNotice(`${following.name} left — stopped following`);
      }
    },
  };
}
