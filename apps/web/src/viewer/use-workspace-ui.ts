import { storageGet, storageSet } from "@/lib/utils";
import { useState } from "react";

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
