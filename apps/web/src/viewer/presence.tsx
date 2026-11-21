import { UserAvatar } from "@/components/user-avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { Peer } from "@sharedoc/shared";
import { BadgeCheckIcon, EyeIcon, EyeOffIcon, FileTextIcon, PencilIcon } from "lucide-react";

/** "Ana" / "Claude · for Ana" (an agent acting for an account). */
function peerLabel(p: Peer) {
  return p.kind === "agent" && p.account ? `${p.name} · for ${p.account.name}` : p.name;
}

export function PresenceAvatars({
  peers,
  self,
  selfName,
  currentPage,
  following,
  pageTitle,
  onFollow,
  onRename,
  max = 4,
}: {
  peers: Peer[];
  self: Peer | null;
  selfName: string;
  currentPage: string;
  following: string | null;
  pageTitle: (path: string) => string;
  onFollow: (connId: string | null) => void;
  onRename: () => void;
  max?: number;
}) {
  const shown = peers.slice(0, max);
  const hidden = peers.slice(max);
  return (
    <div className="flex items-center" data-testid="presence">
      <div className="flex items-center -space-x-1.5">
        {shown.map((p) => {
          const elsewhere = p.state && p.state.page && p.state.page !== currentPage;
          const followsMe = self && p.state?.following === self.connId;
          const isFollowed = following === p.connId;
          return (
            <DropdownMenu key={p.connId}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      className="relative rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={`${peerLabel(p)}${p.account ? " (signed in)" : ""}${elsewhere ? ` (on ${pageTitle(p.state!.page)})` : ""}`}
                      data-testid="peer-avatar"
                      data-peer-name={p.name}
                    >
                      <span
                        className={cn(
                          "block rounded-full p-[2px] transition-transform hover:z-10 hover:scale-105",
                          isFollowed && "animate-pulse",
                        )}
                        style={{ background: p.color }}
                      >
                        <span className="block rounded-full bg-background p-[1.5px]">
                          <UserAvatar
                            id={p.clientId}
                            name={p.name}
                            color={p.color}
                            kind={p.kind}
                            size="sm"
                            src={p.account?.avatarUrl}
                            signedIn={!!p.account}
                          />
                        </span>
                      </span>
                      {elsewhere && (
                        <span className="absolute -right-0.5 -bottom-0.5 flex size-3.5 items-center justify-center rounded-full border border-background bg-muted text-muted-foreground">
                          <FileTextIcon className="size-2" />
                        </span>
                      )}
                      {followsMe && (
                        <span className="absolute -top-0.5 -right-0.5 flex size-3.5 items-center justify-center rounded-full border border-background bg-primary text-primary-foreground">
                          <EyeIcon className="size-2" />
                        </span>
                      )}
                    </button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent>
                  {peerLabel(p)}
                  {p.kind === "agent" ? " (agent)" : p.account ? " · signed in" : ""}
                  {elsewhere ? ` · on ${pageTitle(p.state!.page)}` : ""}
                  {followsMe ? " · following you" : ""}
                </TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuLabel className="flex items-center gap-2">
                  <span className="size-2 shrink-0 rounded-full" style={{ background: p.color }} />
                  <span className="truncate">{peerLabel(p)}</span>
                  {p.account && (
                    <BadgeCheckIcon
                      className="ml-auto size-3.5 shrink-0 text-sky-600 dark:text-sky-400"
                      aria-label="Signed in"
                    />
                  )}
                </DropdownMenuLabel>
                {elsewhere && (
                  <p className="px-2 pb-1.5 text-xs text-muted-foreground">
                    Viewing {pageTitle(p.state!.page)}
                  </p>
                )}
                <DropdownMenuSeparator />
                {isFollowed ? (
                  <DropdownMenuItem onSelect={() => onFollow(null)} data-testid="stop-follow">
                    <EyeOffIcon />
                    Stop following
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem onSelect={() => onFollow(p.connId)} data-testid="follow-peer">
                    <EyeIcon />
                    Follow {p.name}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          );
        })}
        {hidden.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="relative flex size-[31px] items-center justify-center rounded-full border-2 border-background bg-muted text-xs font-medium text-muted-foreground"
              >
                +{hidden.length}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              {hidden.map((p) => (
                <DropdownMenuItem
                  key={p.connId}
                  onSelect={() => onFollow(following === p.connId ? null : p.connId)}
                >
                  <span className="size-2 rounded-full" style={{ background: p.color }} />
                  <span className="truncate">{peerLabel(p)}</span>
                  <span className="ml-auto text-xs text-muted-foreground">
                    {following === p.connId ? "Stop" : "Follow"}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {self && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={onRename}
              className="group relative ml-2 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="You — change your name"
              data-testid="self-avatar"
            >
              <span className="block rounded-full p-[2px]" style={{ background: self.color }}>
                <span className="block rounded-full bg-background p-[1.5px]">
                  <UserAvatar id={self.clientId} name={selfName} color={self.color} size="sm" />
                </span>
              </span>
              <span className="absolute -right-1 -bottom-1 hidden size-3.5 items-center justify-center rounded-full border border-background bg-foreground text-background group-hover:flex">
                <PencilIcon className="size-2" />
              </span>
            </button>
          </TooltipTrigger>
          <TooltipContent>{selfName} (you) · click to rename</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}
