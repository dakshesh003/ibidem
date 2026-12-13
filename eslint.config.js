// Type-aware rules matter most here: floating promises in an agent loop are silent bugs.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import security from "eslint-plugin-security";
import noSecrets from "eslint-plugin-no-secrets";

export default tseslint.config(
  {
    ignores: [
      "dist/",
      "node_modules/",
      "eslint.config.js",
      ".scan/",
      "scripts/check-core-lines.mjs",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked.map((c) => ({ ...c, files: ["**/*.ts"] })),
  // Security plugins: prototype pollution, sandbox escape, eval, child_process sinks.
  { plugins: { security }, rules: security.configs.recommended.rules },
  // Secrets detection, including files it would otherwise skip (package-lock.json etc.).
  { plugins: { "no-secrets": noSecrets }, rules: { "no-secrets/no-secrets": "error" } },
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // Handlers are deliberately async: they may become await-based later, and a
      // non-awaiting async function is not a bug here (all return promises).
      "@typescript-eslint/require-await": "off",
    },
  },
  {
    rules: {
      // Agent code legitimately dispatches dynamic keys and dynamic paths from
      // model/tool input that is validated before use; the sinks are guarded by
      // the JSON-schema-only-keys rule and the Permissions allow-list.
      "security/detect-object-injection": "off",
      "security/detect-non-literal-fs-filename": "off",
      "security/detect-unsafe-regex": "warn",
      "security/detect-buffer-noassert": "off",
      "security/detect-child-process": "error",
      "security/detect-disable-mustache-escape": "error",
      "security/detect-eval-with-expression": "error",
      "security/detect-non-literal-require": "error",
    },
  },
  { files: ["**/*.mjs"], ...tseslint.configs.disableTypeChecked },
);
