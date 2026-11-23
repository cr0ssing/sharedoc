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

/**
 * A phone: an iPhone / iPod, or a screen whose shorter side is under 600 CSS px. Phones take no
 * stylus worth a setting (no Apple Pencil on an iPhone); a pen still shows itself when it is used.
 */
export const isPhone =
  typeof navigator !== "undefined" &&
  (/\b(iPhone|iPod)\b/.test(navigator.userAgent) ||
    (typeof screen !== "undefined" && Math.min(screen.width, screen.height) < 600));
