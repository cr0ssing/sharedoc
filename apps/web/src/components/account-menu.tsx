import { AppLink } from "@/components/site-footer";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { UserAvatar } from "@/components/user-avatar";
import { navigate } from "@/lib/router";
import { loginHref, logout, useSession } from "@/lib/session";
import { cn } from "@/lib/utils";
import type { AboutAuth, Me } from "@sharedoc/shared";
import { ChevronDownIcon, FolderIcon, LogInIcon, LogOutIcon, UserCogIcon } from "lucide-react";

/**
 * "Log in" (one button, or a menu with one entry per provider) or the account menu. Renders nothing
 * while loading and when the instance has no login.
 */
export function AccountControl({
  className,
  ringColor,
  compactLogin,
}: {
  className?: string;
  /** The user's presence colour in a live room, drawn around the avatar. */
  ringColor?: string;
  /** Icon-only login button (narrow headers). */
  compactLogin?: boolean;
}) {
  const session = useSession();
  if (session.status === "anonymous")
    return <LoginButton auth={session.auth} className={className} compact={compactLogin} />;
  if (session.status === "user")
    return <AccountMenu me={session.me} className={className} ringColor={ringColor} />;
  return null;
}

export function LoginButton({
  auth,
  className,
  compact,
  variant = "outline",
  size = "sm",
  returnTo,
}: {
  auth: AboutAuth;
  className?: string;
  compact?: boolean;
  variant?: "outline" | "default" | "ghost";
  size?: "sm" | "default" | "lg";
  returnTo?: string;
}) {
  const providers = auth.providers;
  const content = (
    <>
      <LogInIcon />
      <span className={cn(compact && "sr-only")}>Log in</span>
    </>
  );
  if (providers.length === 1) {
    return (
      <Button variant={variant} size={size} asChild className={className}>
        <a
          href={loginHref(providers[0]!.name, returnTo)}
          data-testid="login"
          aria-label={`Log in with ${providers[0]!.label}`}
        >
          {content}
        </a>
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant={variant} size={size} className={className} data-testid="login">
          {content}
          <ChevronDownIcon className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="text-xs text-muted-foreground">Log in with</DropdownMenuLabel>
        {providers.map((p) => (
          <DropdownMenuItem key={p.name} asChild>
            <a href={loginHref(p.name, returnTo)} data-testid={`login-${p.name}`}>
              <LogInIcon />
              {p.label}
            </a>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One full-width button per provider (login prompts on status screens and pages). */
export function ProviderButtons({ auth, returnTo }: { auth: AboutAuth; returnTo?: string }) {
  return (
    <div className="grid w-full gap-2" data-testid="provider-buttons">
      {auth.providers.map((p, i) => (
        <Button key={p.name} asChild size="lg" variant={i === 0 ? "default" : "outline"} className="w-full">
          <a href={loginHref(p.name, returnTo)} data-testid={`login-${p.name}`}>
            <LogInIcon />
            {auth.providers.length === 1 ? "Log in" : `Log in with ${p.label}`}
          </a>
        </Button>
      ))}
    </div>
  );
}

export function AccountMenu({
  me,
  className,
  ringColor,
}: {
  me: Me;
  className?: string;
  ringColor?: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            "shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring",
            className,
          )}
          aria-label={`Account: ${me.name}`}
          data-testid="account-menu"
        >
          {ringColor ? (
            // Ring and gap are box-shadows of the avatar itself, so they stay concentric at any zoom
            // (nested boxes with fractional padding snap to pixels apart at 100%).
            <span className="block p-1">
              <UserAvatar id={me.id} name={me.name} src={me.avatarUrl} size="sm" ringColor={ringColor} />
            </span>
          ) : (
            <UserAvatar id={me.id} name={me.name} src={me.avatarUrl} />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <AccountItems me={me} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Header + My docs / Account / Log out, also used inside the viewer's "More" menu on phones. */
export function AccountItems({ me, withHeader = true }: { me: Me; withHeader?: boolean }) {
  return (
    <>
      {withHeader && (
        <>
          <DropdownMenuLabel className="flex items-center gap-2.5 py-2">
            <UserAvatar id={me.id} name={me.name} src={me.avatarUrl} />
            <span className="grid min-w-0">
              <span className="truncate text-sm font-medium text-foreground">{me.name}</span>
              {me.email && (
                <span className="truncate text-xs font-normal text-muted-foreground">{me.email}</span>
              )}
            </span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
        </>
      )}
      <DropdownMenuItem onSelect={() => navigate("/")} data-testid="menu-my-docs">
        <FolderIcon />
        My docs
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => navigate("/account")} data-testid="menu-account">
        <UserCogIcon />
        Account
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => void logout()} data-testid="menu-logout">
        <LogOutIcon />
        Log out
      </DropdownMenuItem>
    </>
  );
}

/** A plain link to the account page (for text). */
export function AccountLink({ children }: { children: React.ReactNode }) {
  return (
    <AppLink href="/account" className="font-medium text-primary underline-offset-4 hover:underline">
      {children}
    </AppLink>
  );
}
