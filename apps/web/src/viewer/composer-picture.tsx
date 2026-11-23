import { Button } from "@/components/ui/button";
import type { DrawingAnchor, RegionAnchor } from "@sharedoc/shared";
import { ImageIcon, XIcon } from "lucide-react";
import { useRef } from "react";
import { toast } from "sonner";
import { AnchorTile } from "./anchor-tile";
import type { ComposerPictureState } from "./use-composer-picture";

/**
 * The new-thread composer's tile for a region or sketch: the picture that will be stored with the
 * comment (see `useComposerPicture`), which the author can remove or replace with an image of their
 * own; until there is one, the live page as before.
 */
export function ComposerPicture({
  anchor,
  state,
}: {
  anchor: DrawingAnchor | RegionAnchor;
  state: ComposerPictureState;
}) {
  const file = useRef<HTMLInputElement>(null);
  const attach = async (f: File) => {
    if (!(await state.attach(f))) toast.error("This image cannot be used", { id: "picture-attach" });
  };
  return (
    <div className="mb-1.5" data-testid="composer-picture">
      <div className="relative">
        <AnchorTile anchor={anchor} height={112} priority={1} picture={state.picture} />
        {state.picture && (
          <Button
            type="button"
            variant="secondary"
            size="icon-xs"
            className="absolute top-1 right-1 rounded-full bg-white/90 text-neutral-700 shadow-sm hover:bg-white"
            aria-label="Remove the picture"
            title="Remove the picture"
            onClick={state.remove}
            data-testid="picture-remove"
          >
            <XIcon />
          </Button>
        )}
      </div>
      <div
        className="mt-1 flex min-h-5 items-center gap-2 text-[11px] leading-tight text-muted-foreground"
        data-testid="picture-status"
        data-state={
          state.removed
            ? "removed"
            : state.picture
              ? state.picture.source
              : state.capturing
                ? "capturing"
                : "none"
        }
      >
        <span className="min-w-0">
          {state.removed ? (
            <>
              No picture will be stored.{" "}
              <button type="button" className="underline hover:text-foreground" onClick={state.restore}>
                Undo
              </button>
            </>
          ) : state.picture?.source === "attached" ? (
            "Your image is stored with the comment."
          ) : state.picture ? (
            "A picture of this area is stored with the comment."
          ) : state.capturing ? (
            "Taking a picture of this area…"
          ) : (
            "The thread will show the live page here."
          )}
        </span>
        <button
          type="button"
          className="ml-auto inline-flex shrink-0 items-center gap-1 hover:text-foreground"
          onClick={() => file.current?.click()}
          data-testid="picture-attach"
        >
          <ImageIcon className="size-3" />
          Attach image
        </button>
        <input
          ref={file}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void attach(f);
          }}
          data-testid="picture-file"
        />
      </div>
    </div>
  );
}
