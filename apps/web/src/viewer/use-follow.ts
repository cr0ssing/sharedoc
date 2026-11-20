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
 * The follow chain starting at `from` (who `from` follows, who that one follows, …) as advertised in
 * the peers' presence, until it ends, repeats or reaches `self` (then `self` is the last element).
 */
export function followChain(peers: Peer[], from: string, self: string | null): string[] {
  const follows = new Map(peers.map((p) => [p.connId, p.state?.following ?? null]));
  const chain: string[] = [from];
  let cur = follows.get(from) ?? null;
  while (cur && !chain.includes(cur) && chain.length <= peers.length + 1) {
    chain.push(cur);
    if (cur === self) break;
    cur = follows.get(cur) ?? null;
  }
  return chain;
}

/**
 * Follow mode (purely client-side): mirror the followed peer's page and viewport whenever their
 * presence changes in the room. Stops when the peer leaves — decided while handling the leave /
 * reconnect event, not by watching the peer list — and on browser history navigation.
 *
 * Cycles (A follows B follows … A) would swap pages forever: starting to follow someone who
 * (transitively) follows us is refused, and when a cycle forms anyway (two people start at the same
 * time), the member with the lexicographically largest connId stops — every member computes the
 * same answer from the advertised `state.following`.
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

  const stopWithNotice = (message: string) => {
    setFollowing(null);
    toast(message, { id: "follow-stopped" }); // one notice, even if several room updates race
  };

  // Room updates arrive from the WebSocket (an external store): break cycles and mirror in that callback.
  const onRoomChange = useEffectEvent(() => {
    if (!following) return;
    const room = client.store.get();
    const self = room.self?.connId ?? null;
    const chain = followChain(room.peers, following.connId, self);
    if (self && chain[chain.length - 1] === self) {
      const loser = [self, ...chain].reduce((a, b) => (b > a ? b : a));
      if (loser === self) {
        stopWithNotice(`${following.name} is following you — stopped following them to avoid a loop`);
        return;
      }
    }
    mirror(room.peers.find((p) => p.connId === following.connId)?.state);
  });
  useEffect(() => {
    const off = client.store.subscribe(() => onRoomChange());
    return () => {
      off();
    };
  }, [client]);

  // Back / Forward is the user moving on their own: stop following (else the mirror pulls them back).
  const onHistory = useEffectEvent(() => {
    if (following) stopWithNotice(`Stopped following ${followedPeer?.name ?? following.name}`);
  });
  useEffect(() => {
    const listener = () => onHistory();
    window.addEventListener("popstate", listener);
    return () => window.removeEventListener("popstate", listener);
  }, []);

  /**
   * Start following. Refused when `connId` (transitively) follows us — unless `force` (a summon: the
   * summoner has just stopped following anyone, even if that is not advertised yet).
   */
  const start = (connId: string, name?: string, opts: { force?: boolean } = {}) => {
    const peer = peers.find((p) => p.connId === connId);
    const label = name ?? peer?.name ?? "them";
    const self = client.store.get().self?.connId ?? null;
    const chain = followChain(peers, connId, self);
    if (!opts.force && self && chain[chain.length - 1] === self) {
      toast.error(`${label} is following you`, {
        description: "Following each other would bounce you both around forever.",
      });
      return false;
    }
    setFollowing({ connId, name: label });
    lastMirrored.current = null;
    mirror(peer?.state);
    return true;
  };

  const stop = (quiet?: boolean) => {
    if (!following) return;
    setFollowing(null);
    if (!quiet) toast(`Stopped following ${followedPeer?.name ?? following.name}`, { duration: 2000 });
  };

  return {
    followingId,
    followedPeer,
    /** The followed peer's latest presence (e.g. to restore their viewport after a page load). */
    followState: followedPeer?.state ?? null,
    start,
    stop,
    /** From the avatar menu: follow `connId`, or stop following (null). */
    toggle: (connId: string | null) => (connId ? void start(connId) : stop(true)),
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
