import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Textarea } from "@/components/ui/textarea";
import { imageFiles, prepareImage } from "@/lib/images";
import { modKeyName } from "@/lib/platform";
import { cn, withBusy } from "@/lib/utils";
import { LIMITS } from "@sharedoc/shared";
import { ImagePlusIcon, LoaderCircleIcon, XIcon } from "lucide-react";
import { use, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { DraftsContext, setComposerDirty, setDraft } from "./composer-state";

/** An image attached in the composer, ready to upload. */
interface Attached {
  id: string;
  blob: Blob;
  url: string;
}

export function Composer({
  placeholder,
  submitLabel = "Comment",
  initial = "",
  autoFocus,
  onSubmit,
  onCancel,
  className,
  compact,
  testId,
  draftKey,
  allowEmpty,
  disabled,
  attachments,
}: {
  placeholder: string;
  submitLabel?: string;
  initial?: string;
  autoFocus?: boolean;
  /** Resolve true to clear the composer. `images`: the attached images (with `attachments`). */
  onSubmit: (body: string, images: Blob[]) => Promise<boolean>;
  onCancel?: () => void;
  className?: string;
  compact?: boolean;
  testId?: string;
  /** Keep the unsent text in the workspace's drafts under this key (see `Drafts`). */
  draftKey?: string;
  /** Sending without text is fine (a comment on a drawing: the ink can be the whole comment). */
  allowEmpty?: boolean;
  /** Sending is not possible right now (the text can still be edited). */
  disabled?: boolean;
  /**
   * Images can be attached (up to `LIMITS.maxImagesPerComment`): picked, pasted into the text or dropped
   * on the composer. A comment with images needs no text.
   */
  attachments?: boolean;
}) {
  const id = useId();
  const drafts = use(DraftsContext);
  const [body, setBodyState] = useState(
    () => (draftKey ? drafts?.get().get(draftKey) : undefined) ?? initial,
  );
  const setBody = (text: string) => {
    setBodyState(text);
    if (draftKey && drafts) setDraft(drafts, draftKey, text);
  };
  /** Explicit discard (Cancel button / Escape). */
  const cancel = () => {
    if (draftKey && drafts) setDraft(drafts, draftKey, "");
    onCancel?.();
  };
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const ref = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [images, setImages] = useState<Attached[]>([]);
  const [preparing, setPreparing] = useState(0);
  const [dropping, setDropping] = useState(false);
  const room = LIMITS.maxImagesPerComment - images.length - preparing;
  // object URLs of attached images are freed when an image is removed, sent or the composer goes
  const shown = useRef<Attached[]>([]);
  useEffect(() => {
    shown.current = images;
  }, [images]);
  useEffect(() => () => shown.current.forEach((i) => URL.revokeObjectURL(i.url)), []);
  const attach = async (files: File[]) => {
    if (!attachments || files.length === 0) return;
    const take = files.slice(0, Math.max(0, room));
    if (take.length < files.length)
      toast.error(`At most ${LIMITS.maxImagesPerComment} images per comment`, { id: "image-limit" });
    setPreparing((n) => n + take.length);
    for (const file of take) {
      const ready = await prepareImage(file);
      setPreparing((n) => n - 1);
      if (!ready) {
        toast.error(`${file.name || "This image"} cannot be used`, { id: `image-${file.name}` });
        continue;
      }
      if (!alive.current) return;
      setImages((list) => [
        ...list,
        { id: crypto.randomUUID(), blob: ready.blob, url: URL.createObjectURL(ready.blob) },
      ]);
    }
  };
  const detach = (id: string) => {
    const gone = images.find((i) => i.id === id);
    if (gone) URL.revokeObjectURL(gone.url);
    setImages((list) => list.filter((i) => i.id !== id));
  };
  const dirty = (body.trim() !== "" && body !== initial) || images.length > 0;

  useEffect(() => {
    setComposerDirty(id, dirty);
  }, [id, dirty]);
  useEffect(() => () => setComposerDirty(id, false), [id]);

  useEffect(() => {
    if (!autoFocus) return;
    const el = ref.current;
    if (!el) return;
    // wait for drawers / popovers to finish opening
    const t = setTimeout(() => {
      el.focus({ preventScroll: false });
      el.setSelectionRange(el.value.length, el.value.length);
    }, 30);
    return () => clearTimeout(t);
  }, [autoFocus]);

  const canSend = (body.trim() !== "" || allowEmpty || images.length > 0) && !busy && !disabled && !preparing;
  const submit = async () => {
    const text = body.trim();
    if (!canSend) return;
    const ok = await withBusy(setBusy, () =>
      onSubmit(
        text,
        images.map((i) => i.blob),
      ),
    );
    // a composer replaced meanwhile (another anchor took its place) leaves the new one's draft alone
    if (ok && alive.current) {
      setBody("");
      images.forEach((i) => URL.revokeObjectURL(i.url));
      setImages([]);
    }
  };

  return (
    <div
      className={cn(
        "grid grid-cols-1 gap-2 rounded-md",
        dropping && "outline-2 outline-offset-2 outline-primary/60 outline-dashed",
        className,
      )}
      data-testid={testId}
      onDragOver={(e) => {
        if (!attachments || !e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={(e) => {
        setDropping(false);
        const files = imageFiles(e.dataTransfer);
        if (!attachments || files.length === 0) return;
        e.preventDefault();
        void attach(files);
      }}
    >
      <Textarea
        ref={ref}
        value={body}
        placeholder={placeholder}
        maxLength={LIMITS.maxCommentLength}
        className={cn("max-h-64 resize-none bg-background text-sm", compact ? "min-h-9 py-1.5" : "min-h-20")}
        onChange={(e) => setBody(e.target.value)}
        onPaste={(e) => {
          const files = imageFiles(e.clipboardData);
          if (!attachments || files.length === 0) return;
          e.preventDefault();
          void attach(files);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          } else if (e.key === "Escape" && onCancel) {
            e.preventDefault();
            e.stopPropagation();
            cancel();
          }
        }}
      />
      {(images.length > 0 || preparing > 0) && (
        <div className="flex flex-wrap gap-1.5" data-testid="composer-images">
          {images.map((i) => (
            <span
              key={i.id}
              className="relative block size-16 overflow-hidden rounded-md border bg-white"
              data-testid="composer-image"
            >
              <img alt="" src={i.url} className="size-full object-cover" draggable={false} />
              <button
                type="button"
                className="absolute top-0.5 right-0.5 grid size-5 place-items-center rounded-full bg-black/60 text-white hover:bg-black/80"
                aria-label="Remove this image"
                onClick={() => detach(i.id)}
                data-testid="composer-image-remove"
              >
                <XIcon className="size-3" />
              </button>
            </span>
          ))}
          {Array.from({ length: preparing }, (_, n) => (
            <span key={`p${n}`} className="grid size-16 place-items-center rounded-md border bg-muted">
              <LoaderCircleIcon className="size-4 animate-spin text-muted-foreground" />
            </span>
          ))}
        </div>
      )}
      {(!compact || body || attachments) && (
        <div className="flex items-center justify-between gap-2">
          {attachments && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground"
                aria-label="Attach images"
                title={`Attach images (up to ${LIMITS.maxImagesPerComment}); you can also paste or drop them`}
                disabled={room <= 0}
                onClick={() => picker.current?.click()}
                data-testid="composer-attach"
              >
                <ImagePlusIcon />
              </Button>
              <input
                ref={picker}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                multiple
                hidden
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  e.target.value = "";
                  void attach(files);
                }}
                data-testid="composer-file"
              />
            </>
          )}
          <span className="mr-auto hidden items-center gap-1 text-xs text-muted-foreground sm:flex">
            <Kbd>{modKeyName}</Kbd>
            <Kbd>Enter</Kbd>
            <span className="ml-0.5">to send</span>
          </span>
          <div className="ml-auto flex gap-1.5">
            {onCancel && (
              <Button type="button" variant="ghost" size="sm" onClick={cancel}>
                Cancel
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              disabled={!canSend}
              onClick={() => void submit()}
              data-testid="composer-submit"
            >
              {busy && <LoaderCircleIcon className="animate-spin" />}
              {submitLabel}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
