import { useState, type DragEvent } from "react";

/**
 * Docs and folders dragged onto folders (rows, tree, breadcrumb) of My docs; `list` of a dragged doc,
 * `from`: the shared folder it is dragged out of (it moves from there instead of being added).
 */
export type DragItem = { kind: "doc" | "folder"; id: string; list?: "mine" | "recent"; from?: string };

const MIME = "application/x-sharedoc-item";

export function dragSourceProps(item: DragItem) {
  return {
    draggable: true,
    onDragStart: (e: DragEvent) => {
      e.dataTransfer.setData(MIME, JSON.stringify(item));
      e.dataTransfer.effectAllowed = "move";
    },
  };
}

function readItem(e: DragEvent): DragItem | null {
  try {
    const v = JSON.parse(e.dataTransfer.getData(MIME)) as Partial<DragItem>;
    if ((v.kind !== "doc" && v.kind !== "folder") || typeof v.id !== "string") return null;
    return {
      kind: v.kind,
      id: v.id,
      ...(v.list === "mine" || v.list === "recent" ? { list: v.list } : {}),
      ...(typeof v.from === "string" ? { from: v.from } : {}),
    };
  } catch {
    return null;
  }
}

/** Props for a drop target, and whether something droppable is over it. */
export function useDropTarget(onDrop: (item: DragItem) => void) {
  const [over, setOver] = useState(false);
  return {
    over,
    props: {
      onDragOver: (e: DragEvent) => {
        if (!e.dataTransfer.types.includes(MIME)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setOver(true);
      },
      onDragLeave: () => setOver(false),
      onDrop: (e: DragEvent) => {
        setOver(false);
        const item = readItem(e);
        if (!item) return;
        e.preventDefault();
        onDrop(item);
      },
    },
  };
}
