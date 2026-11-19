import { Logo } from "@/components/logo";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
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
import { Toggle } from "@/components/ui/toggle";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ThemeToggle } from "@/components/theme-toggle";
import { useCopy } from "@/hooks/use-copy";
import { navigate } from "@/lib/router";
import { setTheme, useTheme, type ThemePref } from "@/lib/theme";
import { relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import type { Peer } from "@sharedoc/shared";
import {
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  CodeIcon,
  FileTextIcon,
  LinkIcon,
  LoaderCircleIcon,
  LockIcon,
  MessageSquareTextIcon,
  MoreHorizontalIcon,
  RadioIcon,
  SquareDashedMousePointerIcon,
  SunMoonIcon,
  Trash2Icon,
  UserPenIcon,
} from "lucide-react";
import type { UnlockedMeta } from "./doc-viewer";
import type { OwnerDialog } from "./owner-dialogs";
import { PresenceAvatars } from "./presence";
import type { RealtimeStatus } from "./realtime";

export function TopBar({
  meta,
  currentPage,
  viewVersion,
  status,
  peers,
  self,
  selfName,
  following,
  pickActive,
  readOnly,
  openCount,
  sidebarOpen,
  compact,
  onPickToggle,
  onSummon,
  onFollow,
  onRename,
  onSelectPage,
  onSelectVersion,
  onToggleSidebar,
  onOwnerDialog,
}: {
  meta: UnlockedMeta;
  currentPage: string;
  viewVersion: number;
  status: RealtimeStatus;
  peers: Peer[];
  self: Peer | null;
  selfName: string;
  following: string | null;
  pickActive: boolean;
  readOnly: boolean;
  openCount: number;
  sidebarOpen: boolean;
  compact: boolean;
  onPickToggle: (on: boolean) => void;
  onSummon: () => void;
  onFollow: (connId: string | null) => void;
  onRename: () => void;
  onSelectPage: (path: string) => void;
  onSelectVersion: (v: number) => void;
  onToggleSidebar: () => void;
  onOwnerDialog: (d: OwnerDialog) => void;
}) {
  const { copied, copy } = useCopy();
  const theme = useTheme();
  const pageTitle = (path: string) => meta.pages.find((p) => p.path === path)?.title || path;
  const shareUrl = `${location.origin}/d/${meta.id}`;
  const multiVersion = meta.versions.length > 1;

  return (
    <header className="flex h-12 shrink-0 items-center gap-1 border-b bg-background px-2 sm:gap-2 sm:px-3" data-testid="top-bar">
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
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <h1 className="min-w-0 truncate text-sm font-semibold" title={meta.title} data-testid="doc-title">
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
        {multiVersion ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid="version-switcher"
                className={cn(
                  "inline-flex h-5 shrink-0 items-center gap-0.5 rounded-full border px-1.5 text-[11px] font-medium tabular-nums transition-colors hover:bg-muted",
                  viewVersion !== meta.version && "border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300",
                )}
              >
                v{viewVersion}
                <ChevronDownIcon className="size-3" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56">
              <DropdownMenuLabel>Versions</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={String(viewVersion)} onValueChange={(v) => onSelectVersion(Number(v))}>
                {[...meta.versions].reverse().map((v) => (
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
        ) : (
          <span className="inline-flex h-5 shrink-0 items-center rounded-full border px-1.5 text-[11px] font-medium text-muted-foreground tabular-nums">
            v{meta.version}
          </span>
        )}
        {meta.pages.length > 1 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="sm" className="min-w-0 shrink text-muted-foreground" data-testid="page-switcher">
                <FileTextIcon />
                <span className="hidden max-w-40 truncate sm:inline">{pageTitle(currentPage)}</span>
                <ChevronDownIcon className="size-3" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-80 w-64">
              <DropdownMenuLabel>Pages</DropdownMenuLabel>
              {meta.pages.map((p) => (
                <DropdownMenuItem key={p.path} onSelect={() => onSelectPage(p.path)}>
                  <FileTextIcon />
                  <span className="min-w-0 flex-1 truncate">{p.title || p.path}</span>
                  {p.path === currentPage && <CheckIcon className="ml-auto" />}
                  {peers.some((x) => x.state?.page === p.path) && (
                    <span className="flex -space-x-1">
                      {peers
                        .filter((x) => x.state?.page === p.path)
                        .slice(0, 3)
                        .map((x) => (
                          <span key={x.connId} className="size-2 rounded-full ring-1 ring-popover" style={{ background: x.color }} />
                        ))}
                    </span>
                  )}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
        {status !== "open" && (
          <span className="mr-1 hidden items-center gap-1 text-xs text-muted-foreground sm:inline-flex" data-testid="connection-status">
            <LoaderCircleIcon className="size-3 animate-spin" />
            {status === "connecting" ? "Connecting" : status === "closed" ? "Offline" : "Reconnecting"}
          </span>
        )}
        <PresenceAvatars
          peers={peers}
          self={compact ? null : self}
          selfName={selfName}
          currentPage={currentPage}
          following={following}
          pageTitle={pageTitle}
          onFollow={onFollow}
          onRename={onRename}
          max={compact ? 2 : 4}
        />
        {!compact && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="ml-1"
                aria-label="Bring everyone to me"
                data-testid="summon"
                disabled={peers.length === 0}
                onClick={onSummon}
              >
                <RadioIcon />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Bring everyone to me</TooltipContent>
          </Tooltip>
        )}
        {!readOnly && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex">
              <Toggle
                size="sm"
                pressed={pickActive}
                onPressedChange={onPickToggle}
                aria-label="Comment on an element"
                data-testid="pick-toggle"
                className="data-[state=on]:bg-primary/10 data-[state=on]:text-primary"
              >
                <SquareDashedMousePointerIcon />
              </Toggle>
              </span>
            </TooltipTrigger>
            <TooltipContent>Comment on an element (or hold Alt)</TooltipContent>
          </Tooltip>
        )}
        {!compact && (
          <Button variant="outline" size="sm" className="ml-1" onClick={() => void copy(shareUrl, "Link copied")} data-testid="share">
            {copied ? <CheckIcon /> : <LinkIcon />}
            Share
          </Button>
        )}
        {!compact && <ThemeToggle />}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="More" data-testid="more-menu">
              <MoreHorizontalIcon />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-60">
            {compact && (
              <>
                <DropdownMenuItem onSelect={() => void copy(shareUrl, "Link copied")}>
                  <LinkIcon />
                  Copy share link
                </DropdownMenuItem>
                <DropdownMenuItem disabled={peers.length === 0} onSelect={onSummon}>
                  <RadioIcon />
                  Bring everyone to me
                </DropdownMenuItem>
              </>
            )}
            <DropdownMenuItem onSelect={() => window.open(rawHref(meta, currentPage, viewVersion), "_blank", "noopener,noreferrer")}>
              <CodeIcon />
              Open raw HTML
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onRename}>
              <UserPenIcon />
              Change your name
            </DropdownMenuItem>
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
            {meta.owner && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel className="text-xs text-muted-foreground">Owner</DropdownMenuLabel>
                <DropdownMenuItem onSelect={() => onOwnerDialog("password")} data-testid="owner-password">
                  <LockIcon />
                  {meta.protected ? "Change or remove password" : "Set password"}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => onOwnerDialog("expiry")}>
                  <ClockIcon />
                  Set expiry
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onSelect={() => onOwnerDialog("delete")} data-testid="owner-delete">
                  <Trash2Icon />
                  Delete document
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant={sidebarOpen ? "secondary" : "ghost"}
              size="sm"
              className="gap-1 px-2"
              aria-label={sidebarOpen ? "Hide comments" : "Show comments"}
              aria-pressed={sidebarOpen}
              onClick={onToggleSidebar}
              data-testid="sidebar-toggle"
            >
              <MessageSquareTextIcon />
              {openCount > 0 && <span className="text-xs tabular-nums">{openCount}</span>}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{sidebarOpen ? "Hide comments" : "Show comments"}</TooltipContent>
        </Tooltip>
      </div>
    </header>
  );
}

function rawHref(meta: UnlockedMeta, page: string, version: number) {
  const base = `/d/${meta.id}/raw`;
  const path = page === meta.entry ? "" : `/${page.split("/").map(encodeURIComponent).join("/")}`;
  return `${base}${path}${version !== meta.version ? `?version=${version}` : ""}`;
}
