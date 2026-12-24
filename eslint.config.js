import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // dist/ is build output and plugins/ is generated, not source.
  { ignores: ["node_modules/**", "dist/**", "plugins/**"] },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
    },
  },
);
