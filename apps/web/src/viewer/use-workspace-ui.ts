import { storageGet, storageSet } from "@/lib/utils";
import { useState } from "react";

const SIDEBAR_KEY = "sharedoc:sidebar";

/**
 * Comments panel: a remembered sidebar on desktop, a drawer (closed by default) below. `isDesktop`
 * picks the sidebar layout (false in fullscreen: the drawer then comes over the document);
 * `fullscreen` is part of the layout too.
 */
export function useCommentsPanel(isDesktop: boolean, fullscreen = false) {
  const [sidebarOpen, setSidebarOpen] = useState(() => storageGet(SIDEBAR_KEY) !== "closed");
  const [drawerOpen, setDrawerOpen] = useState(false);
  // the drawer belongs to its layout: switching layouts closes it (it must not pop up again later)
  const layout = `${isDesktop}:${fullscreen}`;
  const [lastLayout, setLastLayout] = useState(layout);
  if (lastLayout !== layout) {
    setLastLayout(layout);
    setDrawerOpen(false);
  }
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

const OUTLINE_KEY = "sharedoc:outline";

/**
 * Outline panel: a remembered left sidebar on wide screens, a sheet from the left (closed by default)
 * below. `available`: the page has an outline (latched per frame, see `useOutline`); without, it stays
 * closed whatever was remembered.
 */
export function useOutlinePanel(isWide: boolean, available: boolean) {
  const [sidebarOpen, setSidebarOpen] = useState(() => storageGet(OUTLINE_KEY) !== "closed");
  const [sheetOpen, setSheetOpen] = useState(false);
  // the sheet belongs to the narrow layout: once wide, it is closed (and stays closed when narrow again)
  const [wasWide, setWasWide] = useState(isWide);
  if (wasWide !== isWide) {
    setWasWide(isWide);
    if (isWide) setSheetOpen(false);
  }
  // a page without an outline closes the sheet for good (it must not come back on a later page)
  if (!available && sheetOpen) setSheetOpen(false);
  const setSidebar = (open: boolean) => {
    setSidebarOpen(open);
    storageSet(OUTLINE_KEY, open ? "open" : "closed");
  };
  return {
    sidebarOpen: available && sidebarOpen,
    sheetOpen: available && !isWide && sheetOpen,
    setSheetOpen,
    /** Whether the outline is visible right now (sidebar or sheet). */
    visible: available && (isWide ? sidebarOpen : sheetOpen),
    toggle() {
      if (!available) return;
      if (isWide) setSidebar(!sidebarOpen);
      else setSheetOpen((o) => !o);
    },
    close() {
      if (isWide) setSidebar(false);
      else setSheetOpen(false);
    },
    /** After a jump: get the sheet out of the way (the sidebar stays). */
    revealDocument() {
      if (!isWide) setSheetOpen(false);
    },
  };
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
