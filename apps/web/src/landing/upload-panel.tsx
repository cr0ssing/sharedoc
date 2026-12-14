import { CardHeader } from "@/components/card-header";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useCopy } from "@/hooks/use-copy";
import { api, ApiRequestError, errorMessage } from "@/lib/api";
import { EXPIRY_OPTIONS } from "@/lib/expiry";
import { uploadTargets, type FlatFolder } from "@/lib/doc-list";
import { addOwnedDoc } from "@/lib/owned";
import { getMe } from "@/lib/session";
import { docHref, editLink, navigate } from "@/lib/router";
import { expiryLabel } from "@/lib/time";
import { cn, settle, withBusy } from "@/lib/utils";
import {
  LIMITS,
  pagePathProblem,
  type LinkMode,
  type PolicyIssue,
  type UploadFile,
  type UploadReceipt,
  type UploadRequest,
} from "@sharedoc/shared";
import {
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  FileCodeIcon,
  FileIcon,
  FileTextIcon,
  KeyRoundIcon,
  LoaderCircleIcon,
  TriangleAlertIcon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { FileSelection, isMixedPdf, MIXED_MESSAGE, PDF, uploadPath } from "./upload-selection";

const ACCEPT = /\.(html?|md|markdown|pdf)$/i;

/** Bytes of a file as uploaded (a PDF travels base64-encoded). */
function fileBytes(f: UploadFile): number {
  if (f.encoding !== "base64") return new Blob([f.content]).size;
  const pad = f.content.endsWith("==") ? 2 : f.content.endsWith("=") ? 1 : 0;
  return Math.floor((f.content.length * 3) / 4) - pad;
}

/** A file's bytes as base64, without holding a second copy as a string of char codes. */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * `title`: when the problem is with the selection, not with an upload; `intro`: the line above the
 * issues (default: fix the file and publish again).
 */
type UploadError = { message: string; issues: PolicyIssue[]; title?: string; intro?: string };

function selectionStatus(count: number, bytes: number, converting: boolean): string {
  if (converting) return "Converting the PDF’s pages — this can take a little while";
  if (count === 0) return "Nothing selected yet";
  return `${count} file${count === 1 ? "" : "s"} · ${formatBytes(bytes)}`;
}

/**
 * The files worth reading, from their metadata alone: unsupported and oversized PDFs are skipped
 * (with a toast), and so are files whose names cannot be page paths (`refused`, shown in the panel).
 */
function pickFiles(list: FileList | File[]): { files: File[]; refused: PolicyIssue[] } {
  const arr = Array.from(list);
  const rejected = arr.filter((f) => !ACCEPT.test(f.name));
  if (rejected.length)
    toast.error(
      `Only .html, .md and .pdf files are supported (skipped ${rejected.map((f) => f.name).join(", ")})`,
    );
  const tooLarge = arr.filter((f) => PDF.test(f.name) && f.size > LIMITS.maxPdfBytes);
  if (tooLarge.length)
    toast.error(
      `PDFs can be up to ${formatBytes(LIMITS.maxPdfBytes)} (skipped ${tooLarge.map((f) => f.name).join(", ")})`,
    );
  const refused: PolicyIssue[] = [];
  const files = arr.filter((f) => {
    if (!ACCEPT.test(f.name) || (PDF.test(f.name) && f.size > LIMITS.maxPdfBytes)) return false;
    const path = uploadPath(f);
    const problem = pagePathProblem(path);
    if (problem) refused.push({ path, ...problem });
    return !problem;
  });
  return { files, refused };
}

async function readFiles(picked: File[]): Promise<UploadFile[]> {
  return Promise.all(
    picked.map(async (f): Promise<UploadFile> => {
      const path = uploadPath(f);
      try {
        if (PDF.test(f.name)) return { path, content: await readBase64(f), encoding: "base64" };
        return { path, content: await f.text() };
      } catch {
        throw new Error(`Could not read ${f.name}. Choose it again, or check that it is still there.`);
      }
    }),
  );
}

/** Logged in: the upload is owned by the account and can be filed in a folder / restricted. */
export interface AccountUpload {
  folders: FlatFolder[];
  /** The folder My docs shows right now: the default for new uploads. */
  currentFolder: string | null;
  onPublished: () => void;
  /** Only `currentFolder` (a shared folder's own page): no folder picker. */
  fixedFolder?: boolean;
}

const NO_FOLDER = "__top__";

/** The create request: optional fields only when set; folder and link mode only when logged in. */
function uploadRequest(
  files: UploadFile[],
  options: UploadOptionsValue,
  account: { folderId: string | null; linkMode: LinkMode; shared?: boolean } | null,
): UploadRequest {
  const title = options.title.trim();
  const restricted = account?.linkMode === "restricted";
  return {
    files,
    ...(title ? { title } : {}),
    ...(options.password && !restricted ? { password: options.password } : {}),
    ...(options.expiresIn !== "never" ? { expiresIn: options.expiresIn } : {}),
    ...(account?.folderId ? { folderId: account.folderId } : {}),
    // In a shared folder the server defaults to restricted: "anyone with the link" has to be asked for.
    ...(restricted || account?.shared ? { linkMode: account!.linkMode } : {}),
  };
}

/** Folder and link mode of a logged-in upload (null when logged out). */
function useAccountChoice(account: AccountUpload | undefined) {
  // undefined = follow the folder My docs shows
  const [folderChoice, setFolderChoice] = useState<string | undefined>(undefined);
  // undefined = the folder's default: restricted in a shared folder, anyone with the link elsewhere
  const [linkChoice, setLinkMode] = useState<LinkMode | undefined>(undefined);
  if (!account) return null;
  const targets = uploadTargets(account.folders);
  const wanted = folderChoice === NO_FOLDER ? null : (folderChoice ?? account.currentFolder);
  const folder = wanted ? (targets.find((f) => f.id === wanted) ?? null) : null;
  const shared = !!folder?.workspaceId;
  return {
    folders: targets,
    folderId: folder?.id ?? null,
    shared,
    setFolder: (id: string | null) => setFolderChoice(id ?? NO_FOLDER),
    linkMode: linkChoice ?? (shared ? "restricted" : "link"),
    setLinkMode,
  };
}

export function UploadPanel({ account, className }: { account?: AccountUpload; className?: string }) {
  const [mode, setMode] = useState<"files" | "paste">("files");
  const [files, setFiles] = useState<UploadFile[]>([]);
  // picks are applied in order, each checked against the list it will join (upload-selection.ts)
  const [selection] = useState(() => new FileSelection(setFiles, readFiles));
  const [pasted, setPasted] = useState("");
  const [pasteKind, setPasteKind] = useState<"md" | "html">("md");
  const [options, setOptions] = useState<UploadOptionsValue>({ title: "", password: "", expiresIn: "never" });
  const choice = useAccountChoice(account);
  const [busy, setBusy] = useState(false);
  /** What the request in flight carries: "Converting…" only while a PDF is being uploaded. */
  const [sentPdf, setSentPdf] = useState(false);
  const [error, setError] = useState<UploadError | null>(null);
  const [receipt, setReceipt] = useState<UploadReceipt | null>(null);
  /** The receipt's doc went into a shared folder: its people can open it too. */
  const [sharedReceipt, setSharedReceipt] = useState(false);

  const addFiles = async (list: FileList | File[]) => {
    const { files: picked, refused } = pickFiles(list);
    const refusedError: UploadError | null = refused.length
      ? {
          title: refused.length === 1 ? "File not added" : "Files not added",
          intro: `Rename ${refused.length === 1 ? "the file" : "these files"} and upload ${refused.length === 1 ? "it" : "them"} again:`,
          message: "",
          issues: refused,
        }
      : null;
    if (refusedError) setError(refusedError);
    if (picked.length === 0) return;
    const added = await selection.add(picked);
    setError(added.ok ? refusedError : { title: "Files not added", message: added.message, issues: [] });
  };

  const pastedFile = pasted.trim()
    ? [{ path: pasteKind === "md" ? "index.md" : "index.html", content: pasted }]
    : [];
  const uploadFiles: UploadFile[] = mode === "files" ? files : pastedFile;
  const totalBytes = uploadFiles.reduce((n, f) => n + fileBytes(f), 0);
  const restricted = choice?.linkMode === "restricted";
  const passwordInvalid =
    !restricted && options.password.length > 0 && options.password.length < LIMITS.minPasswordLength;
  const canSubmit =
    uploadFiles.length > 0 && !busy && !passwordInvalid && !isMixedPdf(uploadFiles.map((f) => f.path));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setError(null);
    const title = options.title.trim();
    const request = uploadRequest(uploadFiles, options, choice);
    setSentPdf(request.files.some((f) => PDF.test(f.path)));
    const res = await withBusy(setBusy, () => settle(api.createDoc(request)));
    if (!res.ok) {
      const err = res.error;
      setError({
        message: errorMessage(err),
        issues: err instanceof ApiRequestError ? (err.issues ?? []) : [],
      });
      return;
    }
    const r = res.value;
    if (r.editToken) {
      const me = getMe();
      addOwnedDoc({
        id: r.id,
        editToken: r.editToken,
        title: title || r.pages[0]?.title || r.id,
        createdAt: new Date().toISOString(),
        ...(r.owned && me ? { accountId: me.id } : {}),
      });
    }
    setSharedReceipt(!!choice?.shared);
    setReceipt(r);
    account?.onPublished();
  };

  const reset = () => {
    setReceipt(null);
    selection.clear();
    setPasted("");
    setOptions({ title: "", password: "", expiresIn: "never" });
  };

  if (receipt)
    return <Receipt receipt={receipt} sharedFolder={sharedReceipt} onAnother={reset} className={className} />;

  // A column, so when the caller stretches the panel the drop zone or paste box takes the extra height.
  return (
    <form
      onSubmit={submit}
      className={cn("flex min-w-0 flex-col rounded-2xl border bg-card shadow-xs", className)}
      data-testid="upload-panel"
      aria-labelledby="upload-title"
    >
      <CardHeader icon={<UploadIcon />} title="Upload a document" titleId="upload-title">
        <span className="ml-auto hidden truncate text-xs text-muted-foreground sm:inline">
          Up to {formatBytes(LIMITS.maxTotalBytes)} · PDF {formatBytes(LIMITS.maxPdfBytes)}
        </span>
      </CardHeader>
      <div className="flex flex-1 flex-col p-4">
        <Tabs value={mode} onValueChange={(v) => setMode(v as "files" | "paste")} className="flex-1">
          <TabsList className="mb-3 w-full">
            <TabsTrigger value="files" className="flex-1">
              Files
            </TabsTrigger>
            <TabsTrigger value="paste" className="flex-1" data-testid="paste-tab">
              Paste
            </TabsTrigger>
          </TabsList>
          <TabsContent value="files" className="flex flex-col gap-2">
            <FilePicker onFiles={(list) => void addFiles(list)} />
            <FileList files={files} onRemove={(path) => selection.remove(path)} />
          </TabsContent>
          <TabsContent value="paste" className="flex flex-col gap-2">
            <PasteInput
              value={pasted}
              kind={pasteKind}
              onKindChange={setPasteKind}
              onChange={(v) => {
                setPasted(v);
                setError(null);
              }}
            />
          </TabsContent>
        </Tabs>

        <UploadOptions
          value={options}
          onChange={setOptions}
          passwordInvalid={passwordInvalid}
          passwordDisabled={restricted}
        />
        {account && choice && (
          <AccountOptions
            folders={choice.folders}
            folderId={choice.folderId}
            onFolderChange={choice.setFolder}
            linkMode={choice.linkMode}
            onLinkModeChange={choice.setLinkMode}
            shared={choice.shared}
            fixedFolder={account.fixedFolder}
          />
        )}
        {error && <UploadErrorAlert error={error} />}

        <SubmitRow
          status={selectionStatus(uploadFiles.length, totalBytes, busy && sentPdf)}
          busy={busy}
          converting={busy && sentPdf}
          disabled={!canSubmit}
        />
      </div>
    </form>
  );
}

function SubmitRow(props: { status: string; busy: boolean; converting: boolean; disabled: boolean }) {
  return (
    <div className="mt-4 flex items-center justify-between gap-3">
      <span className="text-xs text-muted-foreground tabular-nums" aria-live="polite">
        {props.status}
      </span>
      <Button type="submit" disabled={props.disabled} data-testid="publish">
        {props.busy ? <LoaderCircleIcon className="animate-spin" /> : <UploadIcon />}
        {props.converting ? "Converting…" : "Publish"}
      </Button>
    </div>
  );
}

/** Drop zone + hidden file input. */
function FilePicker({ onFiles }: { onFiles: (files: FileList) => void }) {
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          onFiles(e.dataTransfer.files);
        }}
        className={cn(
          "flex flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-4 py-8 text-center transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
          dragging ? "border-primary bg-primary/5" : "hover:border-foreground/25 hover:bg-muted/50",
        )}
        data-testid="dropzone"
      >
        <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <UploadIcon className="size-4.5" />
        </span>
        <span className="text-sm font-medium">Drop .html, .md or .pdf files here</span>
        <span className="text-xs text-muted-foreground">
          or click to choose · several files become pages (index.html / index.md is the entry) · a PDF stands
          alone
        </span>
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        accept=".html,.htm,.md,.markdown,.pdf,text/html,text/markdown,application/pdf"
        className="hidden"
        data-testid="file-input"
        onChange={(e) => {
          if (e.target.files) onFiles(e.target.files);
          e.target.value = "";
        }}
      />
    </>
  );
}

function FileList({ files, onRemove }: { files: UploadFile[]; onRemove: (path: string) => void }) {
  if (files.length === 0) return null;
  return (
    <ul className="grid grid-cols-1 gap-1" data-testid="file-list">
      {files.map((f) => (
        <li key={f.path} className="flex items-center gap-2 rounded-lg bg-muted/60 px-2.5 py-1.5 text-sm">
          {PDF.test(f.path) ? (
            <FileIcon className="size-4 shrink-0 text-muted-foreground" />
          ) : /\.(md|markdown)$/i.test(f.path) ? (
            <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <FileCodeIcon className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 flex-1 truncate font-mono text-xs">{f.path}</span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {formatBytes(fileBytes(f))}
          </span>
          <button
            type="button"
            className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
            aria-label={`Remove ${f.path}`}
            onClick={() => onRemove(f.path)}
          >
            <XIcon className="size-3.5" />
          </button>
        </li>
      ))}
      {isMixedPdf(files.map((f) => f.path)) && (
        <li className="text-xs text-destructive" role="alert" data-testid="pdf-mixed">
          {MIXED_MESSAGE}
        </li>
      )}
    </ul>
  );
}

function PasteInput({
  value,
  kind,
  onKindChange,
  onChange,
}: {
  value: string;
  kind: "md" | "html";
  onKindChange: (kind: "md" | "html") => void;
  onChange: (value: string) => void;
}) {
  return (
    <>
      <div className="flex items-center gap-2">
        <Label className="text-xs text-muted-foreground">Format</Label>
        <Select value={kind} onValueChange={(v) => onKindChange(v as "md" | "html")}>
          <SelectTrigger size="sm" className="w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="md">Markdown</SelectItem>
            <SelectItem value="html">HTML</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <Textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={
          kind === "md" ? "# My plan\n\nPaste Markdown here…" : "<!doctype html>\n<h1>My plan</h1>…"
        }
        className="min-h-44 flex-1 resize-none font-mono text-xs [field-sizing:fixed]"
        data-testid="paste-input"
      />
    </>
  );
}

interface UploadOptionsValue {
  title: string;
  password: string;
  expiresIn: string;
}

function UploadOptions({
  value,
  onChange,
  passwordInvalid,
  passwordDisabled,
}: {
  value: UploadOptionsValue;
  onChange: (value: UploadOptionsValue) => void;
  passwordInvalid: boolean;
  /** Restricted uploads have no password. */
  passwordDisabled?: boolean;
}) {
  return (
    <div className="mt-4 grid gap-3 sm:grid-cols-2">
      <div className="grid gap-1.5 sm:col-span-2">
        <Label htmlFor="up-title" className="text-xs">
          Title <span className="font-normal text-muted-foreground">(optional)</span>
        </Label>
        <Input
          id="up-title"
          value={value.title}
          onChange={(e) => onChange({ ...value, title: e.target.value })}
          maxLength={LIMITS.maxTitleLength}
          placeholder="Defaults to the document's <title> or first heading"
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="up-password" className="text-xs">
          Password <span className="font-normal text-muted-foreground">(optional)</span>
        </Label>
        <Input
          id="up-password"
          type="password"
          autoComplete="new-password"
          value={passwordDisabled ? "" : value.password}
          disabled={passwordDisabled}
          aria-invalid={passwordInvalid || undefined}
          onChange={(e) => onChange({ ...value, password: e.target.value })}
          placeholder={passwordDisabled ? "No password needed" : "Anyone with the link"}
        />
      </div>
      <div className="grid gap-1.5">
        <Label className="text-xs">Expires</Label>
        <Select value={value.expiresIn} onValueChange={(expiresIn) => onChange({ ...value, expiresIn })}>
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {EXPIRY_OPTIONS.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}

function AccountOptions({
  folders,
  folderId,
  onFolderChange,
  linkMode,
  onLinkModeChange,
  shared,
  fixedFolder,
}: {
  folders: FlatFolder[];
  folderId: string | null;
  onFolderChange: (id: string | null) => void;
  linkMode: LinkMode;
  onLinkModeChange: (mode: LinkMode) => void;
  /** The chosen folder is shared: restricted by default, the folder's people get access. */
  shared: boolean;
  fixedFolder?: boolean;
}) {
  return (
    <div className="mt-3 grid gap-3 sm:grid-cols-2" data-testid="account-upload-options">
      <div className={cn("grid grid-cols-1 gap-1.5", fixedFolder && "hidden")}>
        <Label htmlFor="up-folder" className="text-xs">
          Folder
        </Label>
        <Select
          value={folderId ?? NO_FOLDER}
          onValueChange={(v) => onFolderChange(v === NO_FOLDER ? null : v)}
        >
          <SelectTrigger id="up-folder" className="w-full" data-testid="upload-folder">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_FOLDER}>My docs (top level)</SelectItem>
            {folders.map((f) => (
              <SelectItem key={f.id} value={f.id}>
                <span style={{ paddingLeft: `${f.depth * 0.75}rem` }}>
                  {f.name}
                  {f.workspaceId ? " (shared)" : ""}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="grid grid-cols-1 gap-1.5">
        <Label htmlFor="up-access" className="text-xs">
          Who can open it
        </Label>
        <Select value={linkMode} onValueChange={(v) => onLinkModeChange(v as LinkMode)}>
          <SelectTrigger id="up-access" className="w-full" data-testid="upload-access">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="link">Anyone with the link</SelectItem>
            <SelectItem value="restricted">
              {shared ? "Folder’s people only" : "Only people I add"}
            </SelectItem>
          </SelectContent>
        </Select>
      </div>
      {shared && (
        <p className="text-xs text-muted-foreground sm:col-span-2" data-testid="shared-upload-hint">
          {linkMode === "restricted"
            ? "Restricted by default: everyone with access to the shared folder can open it (and people you add), nobody else. "
            : "Anyone with the document’s link can open it, and everyone with access to the folder. "}
          You own it and keep its edit link, even if you leave the folder.
        </p>
      )}
    </div>
  );
}

/** Keys from the issue's content; identical issues (e.g. two on one line) get a running suffix. */
function withIssueKeys(issues: PolicyIssue[]) {
  const seen = new Map<string, number>();
  return issues.map((issue) => {
    const base = `${issue.path}:${issue.line ?? ""}:${issue.code}:${issue.message}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { key: n ? `${base}#${n}` : base, issue };
  });
}

function UploadErrorAlert({ error }: { error: UploadError }) {
  const hasIssues = error.issues.length > 0;
  return (
    <Alert variant="destructive" className="mt-4" data-testid="upload-error">
      <TriangleAlertIcon />
      <AlertTitle>
        {error.title ?? (hasIssues ? "The document was not published" : "Upload failed")}
      </AlertTitle>
      <AlertDescription>
        <p>
          {hasIssues ? (error.intro ?? "Fix these issues in your file and publish again:") : error.message}
        </p>
        {hasIssues && (
          <ul className="mt-2 grid w-full gap-1.5">
            {withIssueKeys(error.issues).map(({ key, issue: i }) => (
              <li key={key} className="rounded-md bg-destructive/5 px-2 py-1.5 text-xs">
                <span className="font-mono text-foreground/80">
                  {i.path}
                  {i.line ? `:${i.line}` : ""}
                </span>{" "}
                <code className="rounded bg-destructive/10 px-1 py-px font-mono text-[11px]">{i.code}</code>
                <div className="mt-0.5 text-muted-foreground">{i.message}</div>
              </li>
            ))}
          </ul>
        )}
      </AlertDescription>
    </Alert>
  );
}

function Receipt({
  receipt,
  sharedFolder,
  onAnother,
  className,
}: {
  receipt: UploadReceipt;
  /** Filed in a shared folder: restricted then still includes the folder's people. */
  sharedFolder: boolean;
  onAnother: () => void;
  className?: string;
}) {
  const link = useCopy();
  const edit = useCopy();
  const token = useCopy();
  const url = receipt.url || `${location.origin}/d/${receipt.id}`;
  const editUrl = receipt.editUrl || (receipt.editToken ? editLink(receipt.id, receipt.editToken) : null);
  return (
    <div
      className={cn("animate-pop rounded-2xl border bg-card p-4 shadow-sm sm:p-5", className)}
      data-testid="receipt"
    >
      <div className="flex items-center gap-2.5">
        <span className="flex size-8 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
          <CheckIcon className="size-4" />
        </span>
        <div>
          <h2 className="text-sm font-semibold">Published</h2>
          <p className="text-xs text-muted-foreground">
            {receipt.pages.length} page{receipt.pages.length === 1 ? "" : "s"} · v{receipt.version}
            {receipt.protected ? " · password protected" : ""}
            {receipt.linkMode === "restricted"
              ? sharedFolder
                ? " · only the folder’s people and people you add"
                : " · only people you add"
              : ""}{" "}
            · {expiryLabel(receipt.expiresAt)}
          </p>
        </div>
      </div>

      <Label className="mt-5 mb-1.5 block text-xs">Share link (read-only)</Label>
      <div className="flex gap-2">
        <Input
          readOnly
          value={url}
          className="font-mono text-xs"
          onFocus={(e) => e.currentTarget.select()}
          data-testid="receipt-url"
        />
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label="Copy link"
          onClick={() => void link.copy(url, "Link copied")}
        >
          {link.copied ? <CheckIcon /> : <CopyIcon />}
        </Button>
      </div>

      {receipt.editToken && (
        <div className="mt-4 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-900 dark:text-amber-200">
            <KeyRoundIcon className="size-3.5" />
            {receipt.owned
              ? "Edit link (editor rights) — shown only once"
              : "Edit link — save this, it is shown only once"}
          </div>
          {receipt.owned ? (
            <p className="mt-1 text-xs text-amber-900/80 dark:text-amber-200/80">
              You own this document through your account. The edit link lets an agent publish new versions (
              <code>sharedoc upload … --doc &lt;edit link&gt;</code>) and change title and description
              {receipt.linkMode === "restricted" ? "; it also opens this restricted document" : ""}. Sharing,
              password, expiry and deletion stay with the owners.
            </p>
          ) : (
            <p className="mt-1 text-xs text-amber-900/80 dark:text-amber-200/80">
              Grants owner rights: publish new versions (
              <code>sharedoc upload … --doc &lt;edit link&gt;</code>
              ), change the password or expiry, delete the document. Share it only with co-owners. This
              browser remembers it for you.
            </p>
          )}
          <div className="mt-2 flex gap-2">
            <Input
              readOnly
              value={editUrl!}
              className="bg-background font-mono text-xs"
              onFocus={(e) => e.currentTarget.select()}
              aria-label="Edit link"
              data-testid="receipt-edit-url"
            />
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="bg-background"
              aria-label="Copy edit link"
              onClick={() => void edit.copy(editUrl!, "Edit link copied")}
            >
              {edit.copied ? <CheckIcon /> : <CopyIcon />}
            </Button>
          </div>
          <Label className="mt-3 mb-1.5 block text-xs text-amber-900/80 dark:text-amber-200/80">
            Edit token (for the API or <code>SHAREDOC_EDIT_TOKEN</code>)
          </Label>
          <div className="flex gap-2">
            <Input
              readOnly
              value={receipt.editToken}
              className="bg-background font-mono text-xs"
              onFocus={(e) => e.currentTarget.select()}
              aria-label="Edit token"
              data-testid="receipt-token"
            />
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="bg-background"
              aria-label="Copy edit token"
              onClick={() => void token.copy(receipt.editToken!, "Edit token copied")}
            >
              {token.copied ? <CheckIcon /> : <CopyIcon />}
            </Button>
          </div>
        </div>
      )}

      <div className="mt-5 flex items-center justify-between gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onAnother}>
          Upload another
        </Button>
        <Button type="button" onClick={() => navigate(docHref(receipt.id))} data-testid="open-doc">
          Open document
          <ArrowRightIcon />
        </Button>
      </div>
    </div>
  );
}
