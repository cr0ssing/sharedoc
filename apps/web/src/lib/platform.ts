/**
 * The platform's modifier keys, named as its users know them. Apple platforms (macOS, iOS, iPadOS —
 * iPadOS Safari reports itself as a Mac) call Alt "Option" and use ⌘ where others use Ctrl.
 * Key handling is unaffected: `KeyboardEvent.key` is "Alt" for Option on a Mac.
 */
export const isApplePlatform =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform);

/** "Option" on Apple platforms, "Alt" elsewhere. */
export const altKeyName = isApplePlatform ? "Option" : "Alt";

/** "⌘" on Apple platforms, "Ctrl" elsewhere. */
export const modKeyName = isApplePlatform ? "⌘" : "Ctrl";

/** A shortcut with the primary modifier, e.g. `modShortcut("Z")` → "⌘Z" / "Ctrl+Z". */
export function modShortcut(key: string, shift = false) {
  return isApplePlatform ? `${shift ? "⇧" : ""}⌘${key}` : `Ctrl+${shift ? "Shift+" : ""}${key}`;
}
