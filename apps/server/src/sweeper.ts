/**
 * Deletes expired documents (rows, S3 objects, rooms), retries failed object deletions and drops expired
 * account tokens and device codes, every minute.
 */
import { deleteExpiredAuth } from "./accounts.ts";
import { deleteDoc, drainPendingDeletions } from "./docs.ts";
import type { Services } from "./services.ts";
import { sweepSnapshotUploads } from "./snapshots.ts";

export async function sweepExpired(services: Services): Promise<number> {
  const rows = await services.sql<{ id: string }[]>`
    SELECT id FROM docs WHERE expires_at IS NOT NULL AND expires_at <= now() LIMIT 500`;
  for (const { id } of rows) await deleteDoc(services, id);
  return rows.length;
}

export function startSweeper(services: Services, intervalMs = 60_000): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const n = await sweepExpired(services);
      if (n) console.log(`[sharedoc] swept ${n} expired document(s)`);
      // abandoned snapshot uploads: queued here, deleted by the drain below
      await sweepSnapshotUploads(services);
      const p = await drainPendingDeletions(services);
      if (p) console.log(`[sharedoc] deleted objects of ${p} previously failed deletion(s)`);
      // Expired sessions, tokens and device codes (the tables exist whether or not login is on).
      await deleteExpiredAuth(services);
    } catch (err) {
      console.error("[sharedoc] sweeper failed:", (err as Error).message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
