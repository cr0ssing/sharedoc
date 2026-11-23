import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Textarea } from "@/components/ui/textarea";
import { modKeyName } from "@/lib/platform";
import { cn, withBusy } from "@/lib/utils";
import { LIMITS } from "@sharedoc/shared";
import { LoaderCircleIcon } from "lucide-react";
import { use, useEffect, useId, useRef, useState } from "react";
import { DraftsContext, setComposerDirty, setDraft } from "./composer-state";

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
  onPasteImage,
}: {
  placeholder: string;
  submitLabel?: string;
  initial?: string;
  autoFocus?: boolean;
  /** Resolve true to clear the composer. */
  onSubmit: (body: string) => Promise<boolean>;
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
  /** An image was pasted into the text (it is not inserted as text). */
  onPasteImage?: (file: File) => void;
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
  const dirty = body.trim() !== "" && body !== initial;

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

  const submit = async () => {
    const text = body.trim();
    if ((!text && !allowEmpty) || busy || disabled) return;
    const ok = await withBusy(setBusy, () => onSubmit(text));
    // a composer replaced meanwhile (another anchor took its place) leaves the new one's draft alone
    if (ok && alive.current) setBody("");
  };

  return (
    <div className={cn("grid grid-cols-1 gap-2", className)} data-testid={testId}>
      <Textarea
        ref={ref}
        value={body}
        placeholder={placeholder}
        maxLength={LIMITS.maxCommentLength}
        className={cn("max-h-64 resize-none bg-background text-sm", compact ? "min-h-9 py-1.5" : "min-h-20")}
        onChange={(e) => setBody(e.target.value)}
        onPaste={(e) => {
          if (!onPasteImage) return;
          const file = Array.from(e.clipboardData.files).find((f) => f.type.startsWith("image/"));
          if (!file) return;
          e.preventDefault();
          onPasteImage(file);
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
      {(!compact || body) && (
        <div className="flex items-center justify-between gap-2">
          <span className="hidden items-center gap-1 text-xs text-muted-foreground sm:flex">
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
              disabled={(!body.trim() && !allowEmpty) || busy || disabled}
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
