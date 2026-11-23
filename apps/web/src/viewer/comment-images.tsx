import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { CommentImage } from "@sharedoc/shared";
import { ImageOffIcon, LoaderCircleIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { usePicture } from "./snapshot-picture";

/** One attached image as a tile of `height` px: as wide as its aspect needs, within bounds. */
function ImageTile({
  docId,
  image,
  height,
  onOpen,
}: {
  docId: string;
  image: CommentImage;
  height: number;
  onOpen: () => void;
}) {
  const url = usePicture(docId, image.url, image.createdAt);
  const width = Math.round(
    Math.min(height * 2, Math.max(height * 0.6, (height * image.width) / image.height)),
  );
  return (
    <button
      type="button"
      className="relative block shrink-0 overflow-hidden rounded-md border border-black/10 bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring dark:border-white/10"
      style={{ width, height }}
      onClick={onOpen}
      aria-label={`Attached image, ${image.width} × ${image.height}`}
      data-testid="comment-image"
    >
      {url && url !== "failed" ? (
        <img alt="" src={url} className="size-full object-cover" draggable={false} />
      ) : (
        <span className="grid size-full place-items-center text-muted-foreground">
          {url === "failed" ? (
            <ImageOffIcon className="size-4" />
          ) : (
            <LoaderCircleIcon className="size-4 animate-spin" />
          )}
        </span>
      )}
    </button>
  );
}

/** An attached image, large (opened from its tile). */
function ImageViewer({
  docId,
  image,
  canRemove,
  onRemove,
  onClose,
}: {
  docId: string;
  image: CommentImage;
  canRemove: boolean;
  onRemove: () => void;
  onClose: () => void;
}) {
  const url = usePicture(docId, image.url, image.createdAt);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className="max-h-[calc(100svh-2rem)] gap-3 sm:max-w-[min(92vw,1200px)]"
        data-testid="image-viewer"
      >
        <DialogTitle className="sr-only">Attached image</DialogTitle>
        <DialogDescription className="sr-only">
          {image.width} × {image.height} pixels
        </DialogDescription>
        <div className="grid min-h-40 place-items-center overflow-auto rounded-md bg-muted">
          {url && url !== "failed" ? (
            <img alt="" src={url} className="max-h-[calc(100svh-9rem)] w-auto max-w-full object-contain" />
          ) : url === "failed" ? (
            <ImageOffIcon className="size-6 text-muted-foreground" />
          ) : (
            <LoaderCircleIcon className="size-6 animate-spin text-muted-foreground" />
          )}
        </div>
        {canRemove && (
          <div className="flex justify-end">
            <Button
              variant="ghost"
              size="sm"
              className="text-destructive"
              onClick={onRemove}
              data-testid="image-remove"
            >
              <Trash2Icon />
              Remove image
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Images attached to a comment, side by side; a tap opens one large. Those who may change the comment
 * can remove an image there.
 */
export function CommentImages({
  docId,
  images,
  height = 64,
  canRemove,
  onRemove,
  className,
}: {
  docId: string;
  images: CommentImage[];
  height?: number;
  canRemove: boolean;
  onRemove: (imageId: string) => void;
  className?: string;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const shown = images.find((i) => i.id === open) ?? null;
  if (images.length === 0) return null;
  return (
    <>
      <div className={cn("flex gap-1.5", className)} data-testid="comment-images">
        {images.map((image) => (
          <ImageTile
            key={image.id}
            docId={docId}
            image={image}
            height={height}
            onOpen={() => setOpen(image.id)}
          />
        ))}
      </div>
      {shown && (
        <ImageViewer
          docId={docId}
          image={shown}
          canRemove={canRemove}
          onClose={() => setOpen(null)}
          onRemove={() => {
            setOpen(null);
            onRemove(shown.id);
          }}
        />
      )}
    </>
  );
}
