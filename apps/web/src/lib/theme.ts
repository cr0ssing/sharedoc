import { createStore, useStore } from "./store";

export type ThemePref = "light" | "dark" | "system";
const KEY = "sharedoc:theme";
const media = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;

function readPref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

function resolve(pref: ThemePref): "light" | "dark" {
  return pref === "system" ? (media?.matches ? "dark" : "light") : pref;
}

export const themeStore = createStore({ pref: readPref(), resolved: resolve(readPref()) });

function apply() {
  const { resolved } = themeStore.get();
  document.documentElement.classList.toggle("dark", resolved === "dark");
  document.documentElement.style.colorScheme = resolved;
  // Browser chrome and the installed app's title bar; matches --surface in index.css.
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", resolved === "dark" ? "#08080a" : "#fafafb");
}

media?.addEventListener("change", () => {
  themeStore.set((s) => ({ ...s, resolved: resolve(s.pref) }));
  apply();
});
apply();

export function setTheme(pref: ThemePref) {
  try {
    if (pref === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, pref);
  } catch {
    /* ignore */
  }
  themeStore.set({ pref, resolved: resolve(pref) });
  apply();
}

export function useTheme() {
  return useStore(themeStore);
}
