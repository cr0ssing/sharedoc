import { navigate } from "@/lib/router";
import { dispatchByType } from "@/lib/utils";
import { WS_CLOSE } from "@sharedoc/shared";
import { useRef } from "react";
import { toast } from "sonner";
import type { CommentsStore } from "./comments-store";
import type { GoneReason } from "./doc-viewer";
import type { RealtimeClient, RealtimeEvent } from "./realtime";
import type { useFollow } from "./use-follow";
import { regainRoomAccess, useRoomEvents } from "./use-live-room";

/** A new version was published while the workspace is open. */
function announceNewVersion(
  version: number,
  opts: { readOnly: boolean; typing: boolean; reload: () => void; latestHref: string },
) {
  if (opts.readOnly) {
    toast.info(`Version ${version} was published`, {
      action: { label: "View latest", onClick: () => navigate(opts.latestHref) },
    });
  } else if (opts.typing) {
    // don't swap the document under someone who is writing a comment
    toast(`New version v${version}`, {
      id: "doc-updated",
      description: "The document was updated. Reload when you're done typing.",
      duration: Number.POSITIVE_INFINITY,
      action: { label: "Reload", onClick: opts.reload },
    });
  } else {
    opts.reload();
    toast.success(`Updated to version ${version}`, { id: "doc-updated" });
  }
}

/**
 * Keeps the workspace in sync with the live room: comment events, summons, peers leaving,
 * new versions, deletion, and regaining access when the room is closed with 4401.
 */
export function useRoomSync({
  docId,
  client,
  comments,
  follow,
  readOnly,
  displayedVersion,
  isTyping,
  latestHref,
  reloadComments,
  onReloadMeta,
  onGone,
}: {
  docId: string;
  client: RealtimeClient;
  comments: CommentsStore;
  follow: ReturnType<typeof useFollow>;
  readOnly: boolean;
  /** The latest version this workspace knows of (what it shows unless an old version is selected). */
  displayedVersion: number;
  /** Someone is writing a comment: don't reload the document automatically. */
  isTyping: () => boolean;
  latestHref: string;
  reloadComments: () => Promise<void>;
  onReloadMeta: () => void;
  onGone: (why: GoneReason) => void;
}) {
  const lockedRetries = useRef<number[]>([]);

  const onLocked = async () => {
    const now = Date.now();
    lockedRetries.current = [...lockedRetries.current.filter((t) => now - t < 60_000), now];
    const next = await regainRoomAccess(docId);
    if (next === "rejoin" && lockedRetries.current.length <= 3) client.start();
    else onGone("locked");
  };

  useRoomEvents(client, (event: RealtimeEvent) =>
    dispatchByType(event, {
      "comment.created": (e) => comments.upsert(e.comment),
      "comment.updated": (e) => comments.upsert(e.comment),
      "comment.deleted": (e) => comments.remove(e.commentId, e.parentId),
      "peer.left": (e) => follow.peerLeft(e.peer),
      summon: (e) => {
        if (e.by === client.store.get().self?.connId) return;
        follow.start(e.by, e.name, { force: true });
        toast(`${e.name} brought you to their view`, {
          id: "summon",
          description: "You are following them until you scroll or navigate.",
          action: { label: "Stop following", onClick: () => follow.stop(true) },
        });
      },
      "doc.updated": (e) =>
        announceNewVersion(e.version, { readOnly, typing: isTyping(), reload: onReloadMeta, latestHref }),
      // (Re)joined: a version published while we were connecting or offline was never announced.
      joined: (e) => {
        if (e.version > displayedVersion)
          announceNewVersion(e.version, { readOnly, typing: isTyping(), reload: onReloadMeta, latestHref });
      },
      "doc.deleted": () => onGone("deleted"),
      closed: (e) => {
        if (e.code === WS_CLOSE.deleted) onGone("deleted");
        else if (e.code === WS_CLOSE.notFound) onGone("not-found");
        else if (e.code === WS_CLOSE.locked) void onLocked();
        // the grant was removed or the doc became restricted: show what the caller may do now
        else if (e.code === WS_CLOSE.restricted) onGone("restricted");
      },
      reconnected: () => {
        follow.reconnected(client.store.get().peers);
        void reloadComments();
      },
    }),
  );
}
