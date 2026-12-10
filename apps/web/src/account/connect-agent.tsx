import { SectionCard } from "@/components/app-shell";
import { Button } from "@/components/ui/button";
import { useCopy } from "@/hooks/use-copy";
import type { AboutMcp } from "@sharedoc/shared";
import { CheckIcon, CopyIcon } from "lucide-react";

/** The MCP endpoints of this server and a client config snippet, on the account page. */
export function ConnectAgent({ mcp }: { mcp: AboutMcp }) {
  const url = mcp.accountUrl ?? mcp.url;
  const snippet = JSON.stringify({ mcpServers: { sharedoc: { type: "http", url } } }, null, 2);
  return (
    <SectionCard
      title="Connect an agent"
      description="Use sharedoc from an AI app that speaks MCP (remote server, Streamable HTTP)."
      testId="connect-agent"
    >
      <div className="grid gap-3">
        {mcp.accountUrl && (
          <Endpoint
            label="With your account"
            url={mcp.accountUrl}
            hint="The app asks you to log in here in the browser; the connection then shows up under MCP logins."
          />
        )}
        <Endpoint
          label="Without login"
          url={mcp.url}
          hint="Uploads, links and comments as on the website without login. An API token sent as Authorization: Bearer … works here too."
        />
        <div className="min-w-0">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">Client configuration</span>
            <CopyButton text={snippet} label="Copy configuration" message="Configuration copied" />
          </div>
          <pre
            className="overflow-x-auto rounded-lg border bg-muted/40 px-3 py-2 font-mono text-xs leading-relaxed"
            data-testid="mcp-config"
          >
            {snippet}
          </pre>
        </div>
      </div>
    </SectionCard>
  );
}

function Endpoint({ label, url, hint }: { label: string; url: string; hint: string }) {
  return (
    <div className="min-w-0">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 flex items-center gap-2">
        <code
          className="min-w-0 flex-1 truncate rounded-lg border bg-muted/40 px-3 py-1.5 font-mono text-xs"
          title={url}
        >
          {url}
        </code>
        <CopyButton text={url} label={`Copy ${label.toLowerCase()} URL`} message="URL copied" />
      </div>
      <p className="mt-1 text-xs text-pretty text-muted-foreground">{hint}</p>
    </div>
  );
}

function CopyButton({ text, label, message }: { text: string; label: string; message: string }) {
  const { copied, copy } = useCopy();
  return (
    <Button
      type="button"
      variant="outline"
      size="icon"
      className="size-8 shrink-0"
      aria-label={label}
      onClick={() => void copy(text, message)}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
}
