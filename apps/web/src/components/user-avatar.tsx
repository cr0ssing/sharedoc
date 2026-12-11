import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { agentBrand, type AgentBrand } from "@/lib/agent-brands";
import { colorFor, initials } from "@/lib/color";
import { cn } from "@/lib/utils";
import { BadgeCheckIcon, BotIcon } from "lucide-react";

export function UserAvatar({
  id,
  name,
  color,
  kind = "human",
  size = "default",
  className,
  ring,
  ringColor,
  src,
  signedIn,
}: {
  id: string;
  name: string;
  color?: string;
  kind?: "human" | "agent";
  /** `xs` (16px) is for avatar stacks and badges; `xl` (56px) for profiles. */
  size?: "xs" | "sm" | "default" | "lg" | "xl";
  className?: string;
  /** Draw a coloured presence ring. */
  ring?: boolean;
  /** Ring colour when it differs from the avatar's own (implies `ring`). */
  ringColor?: string;
  /** Account avatar (`AccountRef.avatarUrl`); initials (or the agent icon / product logo) while it loads or without one. */
  src?: string | null;
  /** Mark a signed-in account (comments and presence of guests never carry it). */
  signedIn?: boolean;
}) {
  const c = color ?? colorFor(id);
  const r = ringColor ?? (ring ? c : undefined);
  // An agent named after its product ("Claude", "codex-cli", …) shows the product's logo.
  const brand = kind === "agent" ? agentBrand(name) : undefined;
  const base = size === "xs" ? "sm" : size === "xl" ? "lg" : size;
  return (
    <Avatar
      size={base}
      className={cn(
        size === "xs" && "data-[size=sm]:size-4",
        size === "xl" && "data-[size=lg]:size-14",
        r && "ring-2 ring-offset-2 ring-offset-background",
        className,
      )}
      style={r ? ({ "--tw-ring-color": r } as React.CSSProperties) : undefined}
    >
      {src && kind !== "agent" && <AvatarImage src={src} alt="" />}
      <AvatarFallback
        className={cn(
          "font-semibold text-white group-data-[size=default]/avatar:text-xs group-data-[size=sm]/avatar:text-[10px]",
          size === "xs" && "group-data-[size=sm]/avatar:text-[7px]",
          size === "xl" && "group-data-[size=lg]/avatar:text-lg",
        )}
        style={brand ? { background: brand.background } : { backgroundColor: c }}
        data-agent-brand={brand?.key}
      >
        {brand ? (
          <BrandLogo brand={brand} />
        ) : kind === "agent" ? (
          <BotIcon className="size-[55%]" />
        ) : (
          initials(name)
        )}
      </AvatarFallback>
      {signedIn && <SignedInBadge />}
    </Avatar>
  );
}

function BrandLogo({ brand }: { brand: AgentBrand }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" className="size-[55%]" aria-hidden="true">
      <path d={brand.path} />
    </svg>
  );
}

/** Small check badge on an avatar: this person is signed in with an account. */
function SignedInBadge() {
  return (
    <span
      className="absolute -right-1 -bottom-1 z-10 flex size-3.5 items-center justify-center rounded-full bg-background text-sky-600 group-data-[size=lg]/avatar:size-4 dark:text-sky-400"
      data-testid="signed-in-badge"
      role="img"
      aria-label="Signed in"
    >
      <BadgeCheckIcon className="size-3.5 fill-sky-500/15 group-data-[size=lg]/avatar:size-4" />
    </span>
  );
}
