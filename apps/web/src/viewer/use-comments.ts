import { api, ApiRequestError, errorMessage } from "@/lib/api";
import type { CreateCommentRequest } from "@sharedoc/shared";
import { authorOf, displayName, ensureName, identityStore } from "@/lib/identity";
import { useStore } from "@/lib/store";
import { settle, type Settled } from "@/lib/utils";
import { useEffect, useEffectEvent, useState } from "react";
import { toast } from "sonner";
import { CommentsStore } from "./comments-store";
import type { GoneReason } from "./doc-viewer";
import type { CommentActions } from "./thread-card";

/** Loads the document's threads (again whenever `version` changes) into a per-document store. */
export function useComments(docId: string, version: number, onGone: (why: GoneReason) => void) {
  const [comments] = useState(() => new CommentsStore(() => api.listComments(docId)));
  const threads = useStore(comments.threads);

  const report = (res: Settled<unknown>) => {
    if (res.ok) return;
    if (res.error instanceof ApiRequestError && res.error.code === "locked") onGone("locked");
    else toast.error(`Could not load comments: ${errorMessage(res.error)}`);
  };
  const onLoaded = useEffectEvent(report);

  useEffect(() => {
    let cancelled = false;
    void comments.load().then((res) => {
      if (!cancelled) onLoaded(res);
    });
    return () => {
      cancelled = true;
    };
  }, [comments, version]);

  const reload = async () => report(await comments.load());
  return { comments, threads, reload };
}

const author = () => authorOf(identityStore.get());

/** A fresh retry key for a comment POST (`createCommentSchema.requestId`). */
function newRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fail(err: unknown): false {
  toast.error(errorMessage(err));
  return false;
}

/** REST mutations for the thread list; successful responses are merged into the store right away. */
export function useCommentActions({
  docId,
  comments,
  reload,
  version,
  onCreated,
  onResolved,
  onStaleVersion,
}: {
  docId: string;
  comments: CommentsStore;
  reload: () => Promise<void>;
  /** The version the user is looking at: sent with anchored comments (409 `stale-version` if outdated). */
  version: number;
  onCreated: (threadId: string) => void;
  onResolved: (threadId: string) => void;
  /** A newer version exists: the anchor was chosen on an old one. The draft is kept by the composer. */
  onStaleVersion: () => void;
}): CommentActions {
  return {
    async createThread(body, anchor, picture = null, images = []) {
      if (!(await ensureName())) return false;
      // one key per post: a retry after a lost answer cannot create the comment twice
      const requestId = newRequestId();
      const request: CreateCommentRequest = anchor
        ? { body, author: author(), anchor, version, requestId }
        : { body, author: author(), requestId };
      if (picture === "declined") request.snapshot = "declined";
      const send = () =>
        api.createComment(docId, request, {
          snapshot: picture && picture !== "declined" ? picture : null,
          images,
        });
      let res = await settle(send());
      if (!res.ok && res.error instanceof ApiRequestError && res.error.code === "network") {
        await new Promise((r) => setTimeout(r, 1000));
        res = await settle(send());
      }
      if (!res.ok) {
        const err = res.error;
        if (err instanceof ApiRequestError && err.code === "stale-version") {
          toast.error("The document was updated while you were writing", {
            id: "stale-version",
            description:
              "Your comment is kept. Loading the new version — select the text or element again, then send it.",
            duration: 10_000,
          });
          onStaleVersion();
        } else if (err instanceof ApiRequestError && err.code.startsWith("anchor-")) {
          toast.error("Could not anchor the comment", { description: err.message });
        } else toast.error(errorMessage(err));
        return false;
      }
      comments.upsert(res.value);
      onCreated(res.value.id);
      return true;
    },
    async reply(threadId, body, images = []) {
      if (!(await ensureName())) return false;
      const request: CreateCommentRequest = {
        body,
        author: author(),
        parentId: threadId,
        requestId: newRequestId(),
      };
      const send = () => api.createComment(docId, request, { images });
      let res = await settle(send());
      if (!res.ok && res.error instanceof ApiRequestError && res.error.code === "network") {
        await new Promise((r) => setTimeout(r, 1000));
        res = await settle(send());
      }
      if (!res.ok) return fail(res.error);
      comments.upsert(res.value);
      return true;
    },
    async edit(commentId, body) {
      const res = await settle(api.updateComment(docId, commentId, { body, author: author() }));
      if (!res.ok) return fail(res.error);
      comments.upsert(res.value);
      return true;
    },
    async remove(comment) {
      const res = await settle(api.deleteComment(docId, comment.id, identityStore.get().id));
      if (!res.ok) {
        fail(res.error);
        return;
      }
      comments.remove(comment.id, comment.parentId);
      toast.success(comment.parentId ? "Reply deleted" : "Thread deleted");
    },
    async setResolved(threadId, resolved) {
      const res = await settle(api.updateComment(docId, threadId, { resolved, author: author() }));
      if (!res.ok) {
        fail(res.error);
        return;
      }
      comments.upsert(res.value);
      if (resolved) onResolved(threadId);
    },
    async removeSnapshot(threadId) {
      const res = await settle(api.removeSnapshot(docId, threadId, identityStore.get().id));
      if (!res.ok) {
        fail(res.error);
        return;
      }
      comments.upsert(res.value);
      toast.success("Picture removed");
    },
    async removeImage(commentId, imageId) {
      const res = await settle(api.removeImage(docId, commentId, imageId, identityStore.get().id));
      if (!res.ok) {
        fail(res.error);
        return;
      }
      comments.upsert(res.value);
      toast.success("Image removed");
    },
    async react(commentId, emoji) {
      if (!(await ensureName())) return;
      const me = identityStore.get();
      comments.toggleReaction(commentId, emoji, me.id, displayName(me));
      const res = await settle(api.react(docId, commentId, emoji, author()));
      if (res.ok) comments.upsert(res.value);
      else {
        fail(res.error);
        void reload();
      }
    },
  };
}
