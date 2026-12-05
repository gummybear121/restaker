// @ts-check
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      ".claude/**",
      "**/node_modules/**",
      "**/dist/**",
      "**/.next/**",
      "**/coverage/**",
      "data/**",
      "buildplan.md",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      // Money is integer tinybar. Floats in arithmetic are a bug, so flag the usual offenders.
      "no-restricted-properties": [
        "error",
        { object: "Math", property: "round", message: "Use bigint tinybar arithmetic." },
        { object: "Number", property: "parseFloat", message: "Use bigint tinybar arithmetic." },
      ],
      "no-restricted-globals": ["error", { name: "parseFloat", message: "Use bigint tinybar arithmetic." }],
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
);
