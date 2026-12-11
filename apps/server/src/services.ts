import type { RateLimiter } from "./access.ts";
import type { Config } from "./config.ts";
import type { Sql } from "./db.ts";
import type { Health } from "./health.ts";
import type { PdfConverter } from "./pdf/convert.ts";
import type { RoomHub } from "./realtime.ts";
import type { Storage } from "./storage.ts";
import type { WebhookDispatcher } from "./webhooks.ts";

/** Everything a request handler needs; built once in `createApp`. */
export interface Services {
  config: Config;
  sql: Sql;
  storage: Storage;
  hub: RoomHub;
  webhooks: WebhookDispatcher;
  health: Health;
  /** Password attempts (unlock + password header), per ip+doc. */
  unlockLimiter: RateLimiter;
  /** PDF conversions: admission (tickets, rate), child processes, limits. */
  converter: PdfConverter;
  /** Tests only: a CA certificate trusted when fetching OAuth client metadata documents (oauth.ts). */
  oauthFetchCa?: string;
}
