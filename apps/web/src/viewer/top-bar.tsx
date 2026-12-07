import { Logo } from "@/components/logo";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ThemeToggle } from "@/components/theme-toggle";
import { AccountControl, AccountItems } from "@/components/account-menu";
import { useCopy } from "@/hooks/use-copy";
import { useAbout } from "@/lib/about";
import { errorMessage } from "@/lib/api";
import { useOwnedDocs } from "@/lib/owned";
import type { DocCapabilities } from "@/lib/permissions";
import { editLink, navigate } from "@/lib/router";
import { loginHref, useSession } from "@/lib/session";
import { setTheme, useTheme, type ThemePref } from "@/lib/theme";
import { relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import type { Me, Peer } from "@sharedoc/shared";
import type { ReactNode } from "react";
import { toast } from "sonner";
import {
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  CodeIcon,
  CodeXmlIcon,
  DownloadIcon,
  FileCodeIcon,
  FileTextIcon,
  KeyRoundIcon,
  LinkIcon,
  LogInIcon,
  Share2Icon,
  LoaderCircleIcon,
  LockIcon,
  Maximize2Icon,
  MessageSquareTextIcon,
  MoreHorizontalIcon,
  MousePointer2Icon,
  MousePointer2OffIcon,
  PencilLineIcon,
  RadioIcon,
  ScaleIcon,
  ShieldCheckIcon,
  SunMoonIcon,
  TableOfContentsIcon,
  Trash2Icon,
  UserPenIcon,
} from "lucide-react";
import type { UnlockedMeta } from "./doc-viewer";
import { FullscreenToggle } from "./fullscreen";
import { cancelPrint, downloadName, downloadSource, printPage, sourceLabel } from "./download";
import type { OwnerDialog } from "./owner-dialogs";
import { PresenceAvatars } from "./presence";
import type { RealtimeStatus } from "./realtime";

interface TopBarProps {
  meta: UnlockedMeta;
  currentPage: string;
  /** False while an old version's page list loads (`currentPage` is only the requested page then). */
  pageResolved: boolean;
  viewVersion: number;
  status: RealtimeStatus;
  peers: Peer[];
  self: Peer | null;
  selfName: string;
  following: string | null;
  openCount: number;
  sidebarOpen: boolean;
  compact: boolean;
  onSummon: () => void;
  onFollow: (connId: string | null) => void;
  onRename: () => void;
  onSelectPage: (path: string) => void;
  onSelectVersion: (v: number) => void;
  onToggleSidebar: () => void;
  /** The page outline: shown?, enough headings for one?, show / hide. */
  outline: { open: boolean; available: boolean; onToggle: () => void };
  onOwnerDialog: (d: OwnerDialog) => void;
  /** Draw other people's cursors in the document (their selections are always shown). */
  showCursors: boolean;
  onShowCursorsChange: (on: boolean) => void;
  /** What the caller's role allows (permission matrix). */
  caps: DocCapabilities;
  /** The logged-in account (null: guest, or login is off). */
  me: Me | null;
  /** Login exists on this instance: Share opens the share dialog (links + people). */
  onShareDialog: (() => void) | null;
  /** Maximize the document to the whole window (bars and sidebars hidden). */
  onEnterFullscreen: () => void;
}

export function TopBar(props: TopBarProps) {
  const { meta, currentPage, viewVersion, status, peers, compact } = props;
  const { copied, copy } = useCopy();
  const pageTitle = (path: string) => meta.pages.find((p) => p.path === path)?.title || path;
  const copyShareLink = () => void copy(`${location.origin}/d/${meta.id}`, "Link copied");
  // Owners (edit token in this browser, confirmed by the server) can also hand out the edit link.
  const editToken = useOwnedDocs().find((d) => d.id === meta.id)?.editToken;
  const copyEditLink =
    meta.owner && editToken ? () => void copy(editLink(meta.id, editToken), "Edit link copied") : null;
  const onShareDialog = props.onShareDialog;

  return (
    <header
      className="flex h-12 shrink-0 items-center gap-1 border-b bg-background px-2 sm:gap-2 sm:px-3"
      data-testid="top-bar"
    >
      <HomeLink />
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <h1
          className="min-w-0 truncate text-sm font-semibold"
          title={meta.description ? `${meta.title}\n${meta.description}` : meta.title}
          data-testid="doc-title"
        >
          {meta.title || "Untitled"}
        </h1>
        {meta.protected && !compact && (
          <Tooltip>
            <TooltipTrigger asChild>
              <LockIcon className="size-3.5 shrink-0 text-muted-foreground" aria-label="Password protected" />
            </TooltipTrigger>
            <TooltipContent>Password protected</TooltipContent>
          </Tooltip>
        )}
        <VersionSwitcher meta={meta} viewVersion={viewVersion} onSelectVersion={props.onSelectVersion} />
        {!compact &&
          (onShareDialog ? (
            <Button
              variant="outline"
              size="sm"
              className="ml-1 shrink-0"
              aria-label="Share"
              onClick={onShareDialog}
              data-testid="share"
            >
              <Share2Icon />
              <span className="hidden lg:inline">Share</span>
            </Button>
          ) : copyEditLink ? (
            <ShareMenu
              copied={copied}
              isProtected={meta.protected}
              onCopyLink={copyShareLink}
              onCopyEditLink={copyEditLink}
            />
          ) : (
            <Button
              variant="outline"
              size="sm"
              className="ml-1 shrink-0"
              aria-label="Copy share link"
              onClick={copyShareLink}
              data-testid="share"
            >
              {copied ? <CheckIcon /> : <LinkIcon />}
              <span className="hidden lg:inline">Share</span>
            </Button>
          ))}
        {meta.pages.length > 1 && (
          <PageSwitcher
            meta={meta}
            currentPage={currentPage}
            peers={peers}
            pageTitle={pageTitle}
            onSelectPage={props.onSelectPage}
          />
        )}
      </div>

      <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
        {status !== "open" && <ConnectionStatus status={status} />}
        {!compact && (
          <CursorsToggle pressed={props.showCursors} onPressedChange={props.onShowCursorsChange} />
        )}
        {!compact && (
          <IconAction
            label="Bring everyone to me"
            testId="summon"
            disabled={peers.length === 0}
            onClick={props.onSummon}
          >
            <RadioIcon />
          </IconAction>
        )}
        <PresenceAvatars
          peers={peers}
          // logged in, the account menu (with the presence colour) stands for "you"
          self={compact || props.me ? null : props.self}
          selfName={props.selfName}
          currentPage={currentPage}
          following={props.following}
          pageTitle={pageTitle}
          onFollow={props.onFollow}
          onRename={props.onRename}
          max={compact ? 2 : 4}
        />
        {!compact && <OutlineToggle {...props.outline} />}
        <SidebarToggle
          open={props.sidebarOpen}
          openCount={props.openCount}
          onToggle={props.onToggleSidebar}
        />
        {!compact && <FullscreenToggle onEnter={props.onEnterFullscreen} />}
        {!compact && <ThemeToggle />}
        <MoreMenu {...props} onCopyLink={copyShareLink} onCopyEditLink={copyEditLink} />
        {!compact && <AccountControl ringColor={props.self?.color} className="ml-1" compactLogin />}
      </div>
    </header>
  );
}

/** Share for owners: the read-only link for reviewers, or the edit link for co-owners. */
function ShareMenu({
  copied,
  isProtected,
  onCopyLink,
  onCopyEditLink,
}: {
  copied: boolean;
  isProtected: boolean;
  onCopyLink: () => void;
  onCopyEditLink: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="ml-1 shrink-0" aria-label="Share" data-testid="share">
          {copied ? <CheckIcon /> : <LinkIcon />}
          <span className="hidden lg:inline">Share</span>
          <ChevronDownIcon className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72">
        <ShareItems isProtected={isProtected} onCopyLink={onCopyLink} onCopyEditLink={onCopyEditLink} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ShareItems({
  isProtected,
  onCopyLink,
  onCopyEditLink,
}: {
  isProtected: boolean;
  onCopyLink: () => void;
  onCopyEditLink: () => void;
}) {
  return (
    <>
      <DropdownMenuItem onSelect={onCopyLink} className="items-start" data-testid="share-read">
        <LinkIcon className="mt-0.5" />
        <span className="flex flex-col gap-0.5">
          <span>Copy read-only link</span>
          <span className="text-xs text-muted-foreground">
            {isProtected
              ? "Anyone with it and the password can view and comment"
              : "Anyone with it can view and comment"}
          </span>
        </span>
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={onCopyEditLink} className="items-start" data-testid="share-edit">
        <KeyRoundIcon className="mt-0.5" />
        <span className="flex flex-col gap-0.5">
          <span>Copy edit link</span>
          <span className="text-xs text-muted-foreground">
            Owner rights: new versions from the CLI, settings, delete
          </span>
        </span>
      </DropdownMenuItem>
    </>
  );
}

function HomeLink() {
  return (
    <a
      href="/"
      className="shrink-0 rounded-md p-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label="sharedoc home"
      onClick={(e) => {
        e.preventDefault();
        navigate("/");
      }}
    >
      <Logo withText={false} />
    </a>
  );
}

function VersionSwitcher({
  meta,
  viewVersion,
  onSelectVersion,
}: {
  meta: UnlockedMeta;
  viewVersion: number;
  onSelectVersion: (v: number) => void;
}) {
  if (meta.versions.length <= 1) {
    return (
      <span className="inline-flex h-5 shrink-0 items-center rounded-full border px-1.5 text-[11px] font-medium text-muted-foreground tabular-nums">
        v{meta.version}
      </span>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="version-switcher"
          className={cn(
            "inline-flex h-5 shrink-0 items-center gap-0.5 rounded-full border px-1.5 text-[11px] font-medium tabular-nums transition-colors hover:bg-muted",
            viewVersion !== meta.version &&
              "border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300",
          )}
        >
          v{viewVersion}
          <ChevronDownIcon className="size-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuLabel>Versions</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={String(viewVersion)} onValueChange={(v) => onSelectVersion(Number(v))}>
          {meta.versions.toReversed().map((v) => (
            <DropdownMenuRadioItem key={v.version} value={String(v.version)}>
              <span className="font-medium">Version {v.version}</span>
              <span className="ml-auto pl-3 text-xs text-muted-foreground">
                {v.version === meta.version ? "latest" : relativeTime(v.createdAt)}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function PageSwitcher({
  meta,
  currentPage,
  peers,
  pageTitle,
  onSelectPage,
}: {
  meta: UnlockedMeta;
  currentPage: string;
  peers: Peer[];
  pageTitle: (path: string) => string;
  onSelectPage: (path: string) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="min-w-0 shrink overflow-hidden text-muted-foreground"
          data-testid="page-switcher"
        >
          <FileTextIcon />
          <span className="hidden max-w-40 min-w-0 truncate sm:inline">{pageTitle(currentPage)}</span>
          <ChevronDownIcon className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80 w-64">
        <DropdownMenuLabel>Pages</DropdownMenuLabel>
        {meta.pages.map((p) => {
          const here = peers.filter((x) => x.state?.page === p.path).slice(0, 3);
          return (
            <DropdownMenuItem key={p.path} onSelect={() => onSelectPage(p.path)}>
              <FileTextIcon />
              <span className="min-w-0 flex-1 truncate">{p.title || p.path}</span>
              {p.path === currentPage && <CheckIcon className="ml-auto" />}
              {here.length > 0 && (
                <span className="flex -space-x-1">
                  {here.map((x) => (
                    <span
                      key={x.connId}
                      className="size-2 rounded-full ring-1 ring-popover"
                      style={{ background: x.color }}
                    />
                  ))}
                </span>
              )}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ConnectionStatus({ status }: { status: RealtimeStatus }) {
  return (
    <span
      className="mr-1 hidden items-center gap-1 text-xs text-muted-foreground sm:inline-flex"
      data-testid="connection-status"
    >
      <LoaderCircleIcon className="size-3 animate-spin" />
      {status === "connecting" ? "Connecting" : status === "closed" ? "Offline" : "Reconnecting"}
    </span>
  );
}

function IconAction({
  label,
  testId,
  disabled,
  onClick,
  children,
}: {
  label: string;
  testId: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          data-testid={testId}
          disabled={disabled}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function CursorsToggle({
  pressed,
  onPressedChange,
}: {
  pressed: boolean;
  onPressedChange: (on: boolean) => void;
}) {
  const label = pressed ? "Hide other people’s cursors" : "Show other people’s cursors";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Show cursors"
          aria-pressed={pressed}
          onClick={() => onPressedChange(!pressed)}
          data-testid="cursors-toggle"
          className={cn(!pressed && "text-muted-foreground")}
        >
          {pressed ? <MousePointer2Icon /> : <MousePointer2OffIcon />}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function MoreMenu({
  meta,
  currentPage,
  pageResolved,
  viewVersion,
  compact,
  peers,
  onSummon,
  onRename,
  onOwnerDialog,
  onCopyLink,
  onCopyEditLink,
  showCursors,
  onShowCursorsChange,
  outline,
  caps,
  me,
  onShareDialog,
  onEnterFullscreen,
}: TopBarProps & { onCopyLink: () => void; onCopyEditLink: (() => void) | null }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label="More"
          data-testid="more-menu"
          data-outline-trigger={compact || undefined}
          data-fullscreen-trigger={compact || undefined}
        >
          <MoreHorizontalIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        {compact && (
          <>
            {onShareDialog ? (
              <DropdownMenuItem onSelect={onShareDialog} data-testid="share">
                <Share2Icon />
                Share…
              </DropdownMenuItem>
            ) : onCopyEditLink ? (
              <ShareItems
                isProtected={meta.protected}
                onCopyLink={onCopyLink}
                onCopyEditLink={onCopyEditLink}
              />
            ) : (
              <DropdownMenuItem onSelect={onCopyLink}>
                <LinkIcon />
                Copy share link
              </DropdownMenuItem>
            )}
            <DropdownMenuItem disabled={peers.length === 0} onSelect={onSummon}>
              <RadioIcon />
              Bring everyone to me
            </DropdownMenuItem>
            <DropdownMenuCheckboxItem checked={showCursors} onCheckedChange={onShowCursorsChange}>
              <MousePointer2Icon />
              Show cursors
            </DropdownMenuCheckboxItem>
            <DropdownMenuItem
              disabled={!outline.available}
              onSelect={outline.onToggle}
              data-testid="outline-menu-item"
            >
              <TableOfContentsIcon />
              {outline.available ? "Outline" : "Outline (no headings)"}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onEnterFullscreen} data-testid="fullscreen-menu-item">
              <Maximize2Icon />
              Fullscreen
            </DropdownMenuItem>
          </>
        )}
        <DropdownMenuItem
          onSelect={() =>
            window.open(rawHref(meta, currentPage, viewVersion), "_blank", "noopener,noreferrer")
          }
        >
          <CodeIcon />
          Open raw HTML
        </DropdownMenuItem>
        <DownloadSubmenu
          meta={meta}
          currentPage={currentPage}
          pageResolved={pageResolved}
          viewVersion={viewVersion}
        />
        {!me && (
          <DropdownMenuItem onSelect={onRename}>
            <UserPenIcon />
            Change your name
          </DropdownMenuItem>
        )}
        <ThemeSubmenu />
        {caps.canEdit && (
          <DropdownMenuItem onSelect={() => onOwnerDialog("details")} data-testid="edit-details">
            <PencilLineIcon />
            Edit title and description
          </DropdownMenuItem>
        )}
        {caps.ownerMenu && (
          <OwnerItems isProtected={meta.protected} caps={caps} onOwnerDialog={onOwnerDialog} />
        )}
        {compact && <CompactAccountItems me={me} />}
        <AboutItems />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DownloadSubmenu({
  meta,
  currentPage,
  pageResolved,
  viewVersion,
}: {
  meta: UnlockedMeta;
  currentPage: string;
  pageResolved: boolean;
  viewVersion: number;
}) {
  const kind = meta.pages.find((p) => p.path === currentPage)?.kind;
  const fileName = downloadName(currentPage, meta.title);
  const ext = fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".")) : "";
  const multiPage = meta.pages.length > 1;
  const downloadRaw = () =>
    void downloadSource(meta.id, currentPage, viewVersion, meta.title, kind).catch((err: unknown) =>
      toast.error("Download failed", { description: errorMessage(err) }),
    );
  const downloadPdf = () => {
    const id = toast.loading("Preparing PDF…");
    printPage(meta.id, currentPage, viewVersion, () =>
      toast.loading("Choose “Save as PDF” in the print dialog", {
        id,
        action: { label: "Cancel", onClick: cancelPrint },
      }),
    ).then(
      () => toast.dismiss(id),
      (err: unknown) => toast.error("Could not prepare the PDF", { id, description: errorMessage(err) }),
    );
  };
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={!pageResolved} data-testid="download-menu">
        <DownloadIcon />
        Download
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-56">
        {multiPage && (
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
            This page
          </DropdownMenuLabel>
        )}
        <DropdownMenuItem onSelect={downloadRaw} data-testid="download-raw">
          {kind === "pdf" ? <FileTextIcon /> : <FileCodeIcon />}
          {sourceLabel(kind)}
          <span className="ml-auto pl-3 text-xs text-muted-foreground">{ext}</span>
        </DropdownMenuItem>
        {/* an uploaded PDF is its own PDF: printing its picture copy would only be a worse one */}
        {kind !== "pdf" && (
          <DropdownMenuItem onSelect={downloadPdf} data-testid="download-pdf">
            <FileTextIcon />
            PDF
            <span className="ml-auto pl-3 text-xs text-muted-foreground">.pdf</span>
          </DropdownMenuItem>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function ThemeSubmenu() {
  const theme = useTheme();
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <SunMoonIcon />
        Theme
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <DropdownMenuRadioGroup value={theme.pref} onValueChange={(v) => setTheme(v as ThemePref)}>
          <DropdownMenuRadioItem value="system">System</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="light">Light</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="dark">Dark</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** Impressum, privacy policy and source code; in a new tab, so the review stays open. */
function AboutItems() {
  const { sourceUrl } = useAbout();
  const items = [
    { href: "/imprint", icon: <ScaleIcon />, label: "Impressum" },
    { href: "/privacy", icon: <ShieldCheckIcon />, label: "Privacy policy" },
    { href: sourceUrl, icon: <CodeXmlIcon />, label: "Source code" },
  ];
  return (
    <>
      <DropdownMenuSeparator />
      {items.map((item) => (
        <DropdownMenuItem key={item.label} asChild className="text-muted-foreground">
          <a href={item.href} target="_blank" rel="noopener noreferrer">
            {item.icon}
            {item.label}
          </a>
        </DropdownMenuItem>
      ))}
    </>
  );
}

function OwnerItems({
  isProtected,
  caps,
  onOwnerDialog,
}: {
  isProtected: boolean;
  caps: DocCapabilities;
  onOwnerDialog: (d: OwnerDialog) => void;
}) {
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel className="text-xs text-muted-foreground">Owner</DropdownMenuLabel>
      {caps.canSetPassword && (
        <DropdownMenuItem onSelect={() => onOwnerDialog("password")} data-testid="owner-password">
          <LockIcon />
          {isProtected ? "Change or remove password" : "Set password"}
        </DropdownMenuItem>
      )}
      {caps.canSetExpiry && (
        <DropdownMenuItem onSelect={() => onOwnerDialog("expiry")}>
          <ClockIcon />
          Set expiry
        </DropdownMenuItem>
      )}
      {caps.canDelete && (
        <DropdownMenuItem
          variant="destructive"
          onSelect={() => onOwnerDialog("delete")}
          data-testid="owner-delete"
        >
          <Trash2Icon />
          Delete document
        </DropdownMenuItem>
      )}
    </>
  );
}

/** Phones: the account menu (or "Log in") lives in the "More" menu. */
function CompactAccountItems({ me }: { me: Me | null }) {
  const session = useSession();
  if (me)
    return (
      <>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="truncate text-xs text-muted-foreground">{me.name}</DropdownMenuLabel>
        <AccountItems me={me} withHeader={false} />
      </>
    );
  if (session.status !== "anonymous") return null;
  return (
    <>
      <DropdownMenuSeparator />
      {session.auth.providers.map((p) => (
        <DropdownMenuItem key={p.name} asChild>
          <a href={loginHref(p.name)} data-testid="login">
            <LogInIcon />
            {session.auth.providers.length === 1 ? "Log in" : `Log in with ${p.label}`}
          </a>
        </DropdownMenuItem>
      ))}
    </>
  );
}

function OutlineToggle({
  open,
  available,
  onToggle,
}: {
  open: boolean;
  available: boolean;
  onToggle: () => void;
}) {
  const label = !available ? "No headings on this page" : open ? "Hide outline" : "Show outline";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* a disabled button gets no pointer events: the wrapper carries the tooltip */}
        <span className="inline-flex" tabIndex={available ? undefined : 0}>
          <Button
            variant={open ? "secondary" : "ghost"}
            size="icon"
            aria-label={label}
            aria-pressed={open}
            disabled={!available}
            onClick={onToggle}
            data-testid="outline-toggle"
            data-outline-trigger
          >
            <TableOfContentsIcon />
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function SidebarToggle({
  open,
  openCount,
  onToggle,
}: {
  open: boolean;
  openCount: number;
  onToggle: () => void;
}) {
  const label = open ? "Hide comments" : "Show comments";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant={open ? "secondary" : "ghost"}
          size="sm"
          className="gap-1 px-2"
          aria-label={label}
          aria-pressed={open}
          onClick={onToggle}
          data-testid="sidebar-toggle"
        >
          <MessageSquareTextIcon />
          {openCount > 0 && <span className="text-xs tabular-nums">{openCount}</span>}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function rawHref(meta: UnlockedMeta, page: string, version: number) {
  const base = `/d/${meta.id}/raw`;
  const path = page === meta.entry ? "" : `/${page.split("/").map(encodeURIComponent).join("/")}`;
  return `${base}${path}${version !== meta.version ? `?version=${version}` : ""}`;
}
