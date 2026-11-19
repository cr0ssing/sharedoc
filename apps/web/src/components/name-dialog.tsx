import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { finishNameRequest, nameRequestStore, setDisplayName, useIdentity } from "@/lib/identity";
import { useStore } from "@/lib/store";
import { LIMITS } from "@sharedoc/shared";
import { useState } from "react";

/** Asks for a display name before the first comment / reply / reaction (and for renames). */
export function NameDialog() {
  const request = useStore(nameRequestStore);
  const open = request !== null;
  return (
    <Dialog open={open} onOpenChange={(o) => !o && finishNameRequest(false)}>
      <DialogContent className="sm:max-w-sm">{open && <NameForm />}</DialogContent>
    </Dialog>
  );
}

function NameForm() {
  const identity = useIdentity();
  const [name, setName] = useState(identity.name ?? "");
  const clean = name.trim();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!clean) return;
    setDisplayName(clean);
    finishNameRequest(true);
  };
  return (
    <form onSubmit={submit} className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{identity.name ? "Change your name" : "What should we call you?"}</DialogTitle>
        <DialogDescription>
          Your name is shown next to your comments and your cursor. It is stored in this browser only — no
          account needed.
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-2">
        <Label htmlFor="display-name">Display name</Label>
        <Input
          id="display-name"
          autoFocus
          autoComplete="nickname"
          placeholder="e.g. Ada Lovelace"
          maxLength={LIMITS.maxNameLength}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={() => finishNameRequest(false)}>
          Cancel
        </Button>
        <Button type="submit" disabled={!clean}>
          {identity.name ? "Save" : "Continue"}
        </Button>
      </DialogFooter>
    </form>
  );
}
