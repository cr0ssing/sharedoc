/**
 * Deletes expired documents (rows, S3 objects, rooms), retries failed object deletions and drops expired
 * account tokens, device codes and MCP login (OAuth) leftovers, every minute.
 */
import { deleteExpiredAuth } from "./accounts.ts";
import { sweepOAuth } from "./oauth.ts";
import { deleteDoc, drainPendingDeletions } from "./docs.ts";
import type { Services } from "./services.ts";
import { sweepPendingUploads } from "./pictures.ts";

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
      // abandoned picture uploads: queued here, deleted by the drain below
      await sweepPendingUploads(services);
      const p = await drainPendingDeletions(services);
      if (p) console.log(`[sharedoc] deleted objects of ${p} previously failed deletion(s)`);
      // Expired sessions, tokens and device codes (the tables exist whether or not login is on).
      await deleteExpiredAuth(services);
      // MCP login: expired requests and codes, unused or long-idle client registrations
      await sweepOAuth(services.sql, services.config.auth?.sessionTtlMs ?? 30 * 24 * 3600_000);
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
