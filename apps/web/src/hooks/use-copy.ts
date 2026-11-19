import { useEffect, useState } from "react";
import { toast } from "sonner";

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for non-secure contexts
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

/** Copy with a transient "copied" flag. */
export function useCopy(timeout = 1600) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), timeout);
    return () => clearTimeout(t);
  }, [copied, timeout]);
  const copy = async (text: string, message?: string) => {
    const ok = await copyText(text);
    if (ok) {
      setCopied(true);
      if (message) toast.success(message);
    } else toast.error("Could not copy to the clipboard");
  };
  return { copied, copy };
}
