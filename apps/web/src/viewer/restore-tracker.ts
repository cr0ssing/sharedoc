/** A frame that never answers `setDraft` does not block posting longer than this. */
export const RESTORE_TIMEOUT_MS = 5_000;

/** A `setDraft` waiting for its `restored` answer. */
export interface RestoreRequest {
  id: string;
  page: string;
  frameKey: string;
}

/**
 * The pending `setDraft` of the unsent sketch: at most one, identified by an id that the bridge
 * echoes in `restored`. Only the reply to the pending request settles it; a request ends with its
 * frame instance (replaced or unmounted) or after `RESTORE_TIMEOUT_MS` without an answer.
 */
export class RestoreTracker {
  private pending: (RestoreRequest & { timer: ReturnType<typeof setTimeout> }) | null = null;
  private seq = 0;
  private readonly ms: number;

  constructor(ms = RESTORE_TIMEOUT_MS) {
    this.ms = ms;
  }

  /** Whether a restore is pending. */
  get busy() {
    return this.pending !== null;
  }

  /** A new request (any pending one is dropped). `onTimeout` runs if it gets no answer in time. */
  start(page: string, frameKey: string, onTimeout: (req: RestoreRequest) => void): RestoreRequest {
    this.cancel();
    this.seq += 1;
    const req: RestoreRequest = { id: `r${this.seq}`, page, frameKey };
    const timer = setTimeout(() => {
      if (this.pending?.id !== req.id) return;
      this.pending = null;
      onTimeout(req);
    }, this.ms);
    this.pending = { ...req, timer };
    return req;
  }

  /** A `restored` reply from frame `frameKey`: the request it answers, or null if it answers none. */
  answer(id: string | undefined, frameKey: string): RestoreRequest | null {
    const p = this.pending;
    if (!p || id === undefined || p.id !== id || p.frameKey !== frameKey) return null;
    this.cancel();
    return { id: p.id, page: p.page, frameKey: p.frameKey };
  }

  /** Frame instance `frameKey` was replaced or unmounted: its pending request ends silently. */
  frameGone(frameKey: string) {
    if (this.pending?.frameKey === frameKey) this.cancel();
  }

  cancel() {
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = null;
  }
}

/** Where a sketch post started: page, frame instance (from its mount), the submitted sketch. */
export interface PostStart {
  page: string;
  frameKey: string;
  /** The submitted sketch (its revision: compared by content). */
  json: string;
}

/**
 * What the completion of a sketch post does, given where the user is now and what the mounted frame
 * shows (`shown`: the mirrored sketch's content, null for none):
 *  - `clear`: clear the frame — only the originating instance (by mount, not by `ready`: a
 *    replacement that has not said `ready` yet is another instance) still showing that sketch;
 *  - `restore`: after a failure, put the held-back sketch into the frame where the user is now (a
 *    new instance of the same page);
 *  - `here`: the user is still in the interaction that started the post (composer, tool may end).
 */
export function postCompletion(
  ok: boolean,
  start: PostStart,
  now: { page: string; frameKey: string; readOnly: boolean },
  shown: string | null,
): { clear: boolean; restore: boolean; here: boolean } {
  const sameInstance = now.frameKey === start.frameKey;
  const here = sameInstance && now.page === start.page;
  if (!ok) return { clear: false, restore: !sameInstance && now.page === start.page && !now.readOnly, here };
  return { clear: sameInstance && shown === start.json, restore: false, here };
}
