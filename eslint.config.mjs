import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";

const eslintConfig = defineConfig([
  ...nextVitals,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Build output of the CLI package (`cli/scripts/build-cli.js`).
    ".next-cli-build/**",
    "cli/app/**",
    "cli/.build-home/**",
  ]),
]);

export default eslintConfig;
