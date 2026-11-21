/**
 * Named pause points for deterministic race tests. Production code awaits `raceHook(name)` at the
 * places where a concurrent change could land between a check and the write it guards; normally no
 * hook is set and this costs one Map lookup. A test sets a one-shot hook with `setRaceHook` and makes
 * the concurrent change inside it, so the racing order is forced instead of hoped for.
 */
type Hook = () => void | Promise<void>;

const hooks = new Map<string, Hook>();

/** Runs `fn` the next time the pause point `name` is reached (once). */
export function setRaceHook(name: string, fn: Hook): void {
  hooks.set(name, fn);
}

export function clearRaceHooks(): void {
  hooks.clear();
}

export async function raceHook(name: string): Promise<void> {
  const fn = hooks.get(name);
  if (!fn) return;
  hooks.delete(name);
  await fn();
}
