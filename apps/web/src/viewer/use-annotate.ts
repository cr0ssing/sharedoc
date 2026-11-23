import type { PointerKind, Tool, ToolState } from "@/bridge/protocol";
import { useMediaQuery } from "@/hooks/use-media-query";
import { isPhone } from "@/lib/platform";
import { storageGet, storageSet } from "@/lib/utils";
import type { ElementAnchor } from "@sharedoc/shared";
import { useEffect, useEffectEvent, useState } from "react";
import {
  applyShortcut,
  DRAW_SETTINGS_KEY,
  isTypingTarget,
  parseDrawSettings,
  shortcutFor,
  type DrawSettings,
  type ShortcutAction,
} from "./annotate";

/**
 * The annotate tools: the active tool, the remembered draw settings (shape, colour, size, "pen
 * draws"), holding Alt for a temporary Select, the element under the pointer while selecting, and the
 * kind of pointer in use. Never anything but Pointer on read-only versions.
 *
 * Keys pressed while the app (not the frame) has the focus are handled here: the tool shortcuts,
 * Escape (back to Pointer), Alt, and Ctrl/⌘+Z / ⇧ for the sketch (`onUndo` / `onRedo` say whether
 * there was something to act on). Keys pressed inside the document arrive as bridge messages.
 */
export function useAnnotate({
  readOnly,
  onToolChange,
  onUserPointer,
  onEscape,
  onUndo,
  onRedo,
}: {
  readOnly: boolean;
  /** The user picked a tool (toolbar, shortcut, Escape, or after a pick / region / post). */
  onToolChange: (tool: Tool) => void;
  /** The user went back to Pointer by hand (a shortcut, Escape). */
  onUserPointer?: () => void;
  onEscape: () => void;
  onUndo: () => boolean;
  onRedo: () => boolean;
}) {
  const [tool, setToolState] = useState<Tool>("pointer");
  // "pen draws" is not remembered: every document starts with it on, so the pen's first touch
  // turns it on (turning it off holds for this document only)
  const [settings, setSettingsState] = useState(() => ({
    ...parseDrawSettings(storageGet(DRAW_SETTINGS_KEY)),
    penDraws: true,
  }));
  const [bridgeAlt, setBridgeAlt] = useState(false);
  const [hover, setHover] = useState<ElementAnchor | null>(null);
  const [pointerKind, setPointerKind] = useState<PointerKind>("mouse");
  const [penSeen, setPenSeen] = useState(false);
  const coarseMedia = useMediaQuery("(pointer: coarse)");
  const touchScreen = useMediaQuery("(any-pointer: coarse)");

  const setTool = (t: Tool) => {
    setToolState(t);
    if (t !== "select") setHover(null);
    onToolChange(t);
  };
  const apply = (action: ShortcutAction) => {
    const next = applyShortcut({ tool, ...settings }, action);
    setTool(next.tool);
    if (next.tool === "pointer") onUserPointer?.();
    if (next.shape !== settings.shape) setSettings({ shape: next.shape });
  };
  const setSettings = (patch: Partial<DrawSettings>) => {
    setSettingsState((prev) => {
      const next = { ...prev, ...patch };
      const { penDraws: _session, ...kept } = next;
      storageSet(DRAW_SETTINGS_KEY, JSON.stringify(kept));
      return next;
    });
  };

  const appAlt = useAppKeys({
    enabled: !readOnly,
    onShortcut: apply,
    onEscape: () => {
      setTool("pointer");
      onUserPointer?.();
      onEscape();
    },
    onUndo,
    onRedo,
  });

  /** What the document does with the pointer right now (Alt held in the app = Select). */
  const effective: Tool = readOnly ? "pointer" : appAlt ? "select" : tool;
  /** What the toolbar shows as active (also Alt held inside the document). */
  const shown: Tool = !readOnly && bridgeAlt ? "select" : effective;
  const toolState: ToolState = {
    ...settings,
    tool: effective,
    penDraws: !readOnly && settings.penDraws,
    // a stylus seen anywhere in this workspace: fingers keep scrolling in a new frame too
    penSeen,
  };

  return {
    tool: shown,
    toolState,
    settings,
    setTool,
    setSettings,
    /** A shortcut from the app or the document (`shortcut` message). */
    shortcut(key: string) {
      if (readOnly) return;
      const action = shortcutFor(key);
      if (action) apply(action);
    },
    /** Clicks in the document pick elements. */
    picking: effective === "select",
    /** The element under the pointer while selecting (never a leftover from an earlier pick). */
    hover: shown === "select" ? hover : null,
    setHover,
    bridgeAlt(on: boolean) {
      setBridgeAlt(on);
      if (!on) setHover(null);
    },
    pointerKind,
    /** The bridge reports the pointer in use. */
    setPointerKind(kind: PointerKind) {
      setPointerKind(kind);
      if (kind === "pen") setPenSeen(true);
    },
    penSeen,
    /**
     * "Pen draws, fingers scroll" is in effect. On a touch screen it starts off and comes on with the
     * first pen contact, or by hand (which also takes the Draw tool).
     */
    penActive: settings.penDraws && penSeen,
    /** The pen button: on takes the Draw tool (the pen draws right away), off the Pointer tool. */
    setPenActive(on: boolean) {
      setSettings({ penDraws: on });
      if (!on) {
        setTool("pointer");
        onUserPointer?.();
        return;
      }
      setPenSeen(true);
      if (!readOnly && tool !== "draw") setTool("draw");
    },
    /** Big touch targets: a coarse primary pointer, or touch / a pen in use. */
    coarse: coarseMedia || pointerKind !== "mouse",
    /**
     * Offer the "pen draws" setting: a pen was used, or a touch screen that may take one (a tablet
     * or a touch laptop — not a phone).
     */
    offerPenSetting: penSeen || pointerKind === "pen" || (touchScreen && !isPhone),
  };
}

/**
 * Keys while the app has the focus: tool shortcuts (not while typing or with modifiers), Escape,
 * undo / redo, and holding Alt (→ temporary Select; the returned flag).
 */
function useAppKeys(handlers: {
  enabled: boolean;
  onShortcut: (a: ShortcutAction) => void;
  onEscape: () => void;
  onUndo: () => boolean;
  onRedo: () => boolean;
}) {
  const [altHeld, setAltHeld] = useState(false);
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.key === "Escape") {
      if (!e.defaultPrevented) handlers.onEscape();
      return;
    }
    if (!handlers.enabled || isTypingTarget(e.target) || e.defaultPrevented) return;
    if (e.key === "Alt") {
      if (!e.ctrlKey && !e.metaKey && !e.shiftKey) setAltHeld(true);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "z") {
      if (e.shiftKey ? handlers.onRedo() : handlers.onUndo()) e.preventDefault();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "y") {
      if (handlers.onRedo()) e.preventDefault();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const action = shortcutFor(e.key);
    if (!action) return;
    e.preventDefault();
    handlers.onShortcut(action);
  });
  useEffect(() => {
    const down = (e: KeyboardEvent) => onKey(e);
    const up = (e: KeyboardEvent) => {
      if (e.key === "Alt") setAltHeld(false);
    };
    const blur = () => setAltHeld(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
    };
  }, []);
  return altHeld && handlers.enabled;
}
