import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Await a promise without try/catch at the call site (keeps components React-Compiler friendly). */
export async function settle<T>(p: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await p };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Run `fn` with a busy flag: set before, always reset in `finally` (also when `fn` throws).
 * A plain function rather than a hook, so components can use it without try/finally of their own.
 */
export async function withBusy<T>(setBusy: (busy: boolean) => void, fn: () => Promise<T>): Promise<T> {
  setBusy(true);
  try {
    return await fn();
  } finally {
    setBusy(false);
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function storageSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}

/** Handlers for some members of a `{ type }`-tagged union, each receiving its narrowed member. */
export type TypeHandlers<M extends { type: string }> = {
  [K in M["type"]]?: (msg: Extract<M, { type: K }>) => void;
};

/** Call the handler registered for `msg.type`, if any. */
export function dispatchByType<M extends { type: string }>(msg: M, handlers: TypeHandlers<M>) {
  const handler = handlers[msg.type as M["type"]] as ((m: M) => void) | undefined;
  handler?.(msg);
}
