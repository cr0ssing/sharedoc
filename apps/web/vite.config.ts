import path from "node:path";
import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { serviceWorker } from "./pwa/plugin";

const API = process.env.SHAREDOC_API_URL ?? "http://localhost:4747";

export default defineConfig({
  plugins: [react(), babel({ presets: [reactCompilerPreset()] }), tailwindcss(), serviceWorker()],
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "src") },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: API, ws: true, changeOrigin: true },
      // Raw document HTML is served by the API; `/d/:id` itself stays with the SPA.
      "^/d/[^/]+/raw(?:[/?].*)?$": { target: API, changeOrigin: true },
      "/llms.txt": { target: API, changeOrigin: true },
      "/skill.md": { target: API, changeOrigin: true },
    },
  },
  preview: {
    port: 4173,
    proxy: {
      "/api": { target: API, ws: true, changeOrigin: true },
      "^/d/[^/]+/raw(?:[/?].*)?$": { target: API, changeOrigin: true },
      "/llms.txt": { target: API, changeOrigin: true },
      "/skill.md": { target: API, changeOrigin: true },
    },
  },
});
