// Flat ESLint config for the whole workspace.
import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/screenshots/**",
      "**/*.d.ts",
      "apps/web/src/components/ui/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      "no-console": "off",
    },
  },
  {
    // The web app: browser globals, Rules of Hooks and the React Compiler diagnostics.
    files: ["apps/web/src/**/*.{ts,tsx,js}"],
    extends: [reactHooks.configs.flat["recommended-latest"], reactRefresh.configs.vite],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // The PWA service worker template (apps/web/pwa/plugin.ts fills it in at build time).
    files: ["apps/web/pwa/sw.js"],
    languageOptions: { globals: { ...globals.serviceworker } },
  },
  prettier,
);
