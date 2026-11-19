import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { colorFor, initials } from "@/lib/color";
import { cn } from "@/lib/utils";
import { BotIcon } from "lucide-react";

export function UserAvatar({
  id,
  name,
  color,
  kind = "human",
  size = "default",
  className,
  ring,
}: {
  id: string;
  name: string;
  color?: string;
  kind?: "human" | "agent";
  size?: "sm" | "default" | "lg";
  className?: string;
  /** Draw a coloured presence ring. */
  ring?: boolean;
}) {
  const c = color ?? colorFor(id);
  return (
    <Avatar
      size={size}
      className={cn(ring && "ring-2 ring-offset-2 ring-offset-background", className)}
      style={ring ? ({ "--tw-ring-color": c } as React.CSSProperties) : undefined}
    >
      <AvatarFallback
        className="font-semibold text-white group-data-[size=default]/avatar:text-xs group-data-[size=sm]/avatar:text-[10px]"
        style={{ backgroundColor: c }}
      >
        {kind === "agent" ? <BotIcon className="size-[55%]" /> : initials(name)}
      </AvatarFallback>
    </Avatar>
  );
}
