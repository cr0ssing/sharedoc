import { storageGet, storageSet } from "@/lib/utils";
import type { ElementAnchor } from "@sharedoc/shared";
import { useEffect, useEffectEvent, useState } from "react";

const SIDEBAR_KEY = "sharedoc:sidebar";

/** Comments panel: a remembered sidebar on desktop, a drawer (closed by default) below. */
export function useCommentsPanel(isDesktop: boolean) {
  const [sidebarOpen, setSidebarOpen] = useState(() => storageGet(SIDEBAR_KEY) !== "closed");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const setSidebar = (open: boolean) => {
    setSidebarOpen(open);
    storageSet(SIDEBAR_KEY, open ? "open" : "closed");
  };
  return {
    sidebarOpen,
    drawerOpen,
    setDrawerOpen,
    /** Whether comments are visible right now (sidebar or drawer). */
    visible: isDesktop ? sidebarOpen : drawerOpen,
    open() {
      if (isDesktop) setSidebar(true);
      else setDrawerOpen(true);
    },
    toggle() {
      if (isDesktop) setSidebar(!sidebarOpen);
      else setDrawerOpen((o) => !o);
    },
    /** Get the drawer out of the way to show the document (no-op for the desktop sidebar). */
    revealDocument() {
      if (!isDesktop) setDrawerOpen(false);
    },
  };
}

/**
 * Element picking: the toolbar toggle, or holding Alt (in the app — handled here — or inside the
 * document, reported by the bridge). Never on read-only versions.
 */
export function usePicking(readOnly: boolean) {
  const [toggled, setToggled] = useState(false);
  const [bridgeAlt, setBridgeAlt] = useState(false);
  const [appAlt, setAppAlt] = useAltKeyPick(() => setToggled(false));
  const [hover, setHover] = useState<ElementAnchor | null>(null);
  const active = !readOnly && (toggled || appAlt);
  const indicator = active || (bridgeAlt && !readOnly);
  return {
    /** Clicks in the document pick elements. */
    active,
    /** Show the toolbar toggle as pressed (also while Alt is held inside the document). */
    indicator,
    /** The element under the pointer while picking (never a leftover from an earlier pick mode). */
    hover: indicator ? hover : null,
    setHover,
    setToggled,
    bridgeAlt(on: boolean) {
      setBridgeAlt(on);
      if (!on) setHover(null);
    },
    /** An element was picked: leave pick mode. */
    done() {
      setToggled(false);
      setAppAlt(false);
      setHover(null);
    },
  };
}

/**
 * Holding Alt while the app (not the iframe) has focus → temporary element picking.
 * (Inside the iframe the bridge reports Alt itself.) Escape calls `onEscape`.
 */
function useAltKeyPick(onEscape: () => void) {
  const [altHeld, setAltHeld] = useState(false);
  const escape = useEffectEvent(onEscape);
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) escape();
      if (e.key !== "Alt" || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.closest("input,textarea,[contenteditable=true]") || t.isContentEditable)) return;
      setAltHeld(true);
    };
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
  return [altHeld, setAltHeld] as const;
}

const CURSORS_KEY = "sharedoc:cursors";

/** Whether other people's cursors are drawn in the document (on by default, remembered). */
export function useShowCursors() {
  const [show, setShow] = useState(() => storageGet(CURSORS_KEY) !== "hidden");
  const set = (on: boolean) => {
    setShow(on);
    storageSet(CURSORS_KEY, on ? "shown" : "hidden");
  };
  return [show, set] as const;
}
