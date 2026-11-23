import { Button } from "@/components/ui/button";
import type { DrawingAnchor, RegionAnchor } from "@sharedoc/shared";
import { XIcon } from "lucide-react";
import { AnchorTile } from "./anchor-tile";
import type { ComposerPictureState } from "./use-composer-picture";

/**
 * The new-thread composer's tile for a region or sketch: the picture of the page that will be stored
 * with the comment (see `useComposerPicture`), which the author can remove; until there is one, the
 * live page as before. Images of the author's own are attached in the composer below.
 */
export function ComposerPicture({
  anchor,
  state,
}: {
  anchor: DrawingAnchor | RegionAnchor;
  state: ComposerPictureState;
}) {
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
            aria-label="Remove the picture of the page"
            title="Remove the picture of the page"
            onClick={state.remove}
            data-testid="picture-remove"
          >
            <XIcon />
          </Button>
        )}
      </div>
      <div
        className="mt-1 min-h-5 text-[11px] leading-tight text-muted-foreground"
        data-testid="picture-status"
        data-state={
          state.removed ? "removed" : state.picture ? "author" : state.capturing ? "capturing" : "none"
        }
      >
        {state.removed ? (
          <>
            No picture of the page will be stored.{" "}
            <button type="button" className="underline hover:text-foreground" onClick={state.restore}>
              Undo
            </button>
          </>
        ) : state.picture ? (
          "A picture of this area is stored with the comment."
        ) : state.capturing ? (
          "Taking a picture of this area…"
        ) : (
          "The thread will show the live page here."
        )}
      </div>
    </div>
  );
}
