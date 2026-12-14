import { Button } from "@/components/ui/button";
import { accountApi, errorMessage } from "@/lib/api";
import { useOwnedDocs } from "@/lib/owned";
import { readJSON, writeJSON } from "@/lib/store";
import { settle, withBusy } from "@/lib/utils";
import { countImports, importSummary } from "@/lib/doc-list";
import { LIMITS, type ImportDocsResponse, type Me } from "@sharedoc/shared";
import { HardDriveUploadIcon, LoaderCircleIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

const handledKey = (userId: string) => `sharedoc:import-handled:${userId}`;

/**
 * After logging in: "Add N docs from this device to your account". Accepting sends each edit token
 * once (the server records a `token` grant); local storage stays as it is. Accepted or dismissed, it
 * is not offered again to this account in this browser.
 */
export function ImportOffer({ me, onImported }: { me: Me; onImported: () => void }) {
  // Docs this account uploaded while logged in are its own already.
  const local = useOwnedDocs().filter((d) => d.accountId !== me.id);
  const [handled, setHandled] = useState(() => readJSON<boolean>(handledKey(me.id), false));
  const [busy, setBusy] = useState(false);
  if (handled || local.length === 0) return null;

  const finish = () => {
    writeJSON(handledKey(me.id), true);
    setHandled(true);
  };
  const accept = async () => {
    const docs = local.map((d) => ({ id: d.id, editToken: d.editToken }));
    const results: ImportDocsResponse["results"] = [];
    for (let i = 0; i < docs.length; i += LIMITS.maxImportDocs) {
      const res = await settle(accountApi.importDocs({ docs: docs.slice(i, i + LIMITS.maxImportDocs) }));
      if (!res.ok) {
        toast.error("Could not add the documents", { description: errorMessage(res.error) });
        // an earlier batch may have gone through
        if (results.some((r) => r.status === "imported")) onImported();
        return;
      }
      results.push(...res.value.results);
    }
    finish();
    const counts = countImports(results);
    const summary = importSummary(counts);
    (summary.ok ? toast.success : toast.warning)(summary.title, { description: summary.description });
    if (counts.imported > 0) onImported();
  };

  const n = local.length;
  return (
    <div
      className="flex flex-wrap items-center gap-3 rounded-2xl border border-primary/30 bg-primary/5 p-3 sm:flex-nowrap sm:p-4"
      role="region"
      aria-label="Import documents from this device"
      data-testid="import-offer"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
        <HardDriveUploadIcon className="size-4" />
      </span>
      <div className="min-w-0 flex-1 basis-48">
        <p className="text-sm font-medium">
          Add {n} doc{n === 1 ? "" : "s"} from this device to your account
        </p>
        <p className="text-xs text-pretty text-muted-foreground">
          This browser holds their edit links. Once added, they appear in My docs on every device you log in
          with.
        </p>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <Button variant="ghost" size="sm" onClick={finish} data-testid="import-dismiss">
          <XIcon />
          Dismiss
        </Button>
        <Button
          size="sm"
          disabled={busy}
          onClick={() => void withBusy(setBusy, accept)}
          data-testid="import-accept"
        >
          {busy && <LoaderCircleIcon className="animate-spin" />}
          Add {n === 1 ? "it" : `all ${n}`}
        </Button>
      </div>
    </div>
  );
}
