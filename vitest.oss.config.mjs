import { defineConfig } from "vitest/config";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readExtraction } from "./scripts/lib/release-metadata.mjs";
import { packageExportEntries } from "./scripts/lib/package-exports.mjs";
import { allSuiteFiles } from "./scripts/lib/vitest-suites.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const { packageRoots } = readExtraction(root);
const alias = packageExportEntries(root, packageRoots).map(
  ({ specifier, file }) => ({
    find: new RegExp(`^${specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
    replacement: path.join(root, file),
  }),
);
// highlight.js 11 dropped the `./lib/index.js` exports entry. The vendored
// pi-mono source still uses that specifier (see its local ambient declaration),
// so resolve it to the package entry, matching the CLI build.
alias.push({
  find: /^highlight\.js\/lib\/index\.js$/,
  replacement: createRequire(import.meta.url).resolve("highlight.js"),
});
export default defineConfig({
  // Match tsconfig.node.json. Leaving Vite at its default "esnext" target passes
  // Stage-3 class decorators through to Node's VM untransformed; Node 24 then
  // rejects the @bindTool syntax while importing the local-runtime source graph.
  esbuild: {
    target: "es2022",
    // The local-runtime tool decorators only register their class constructor in a WeakMap;
    // they do not consume the Stage-3 context object. Have esbuild lower the decorator syntax
    // for Node's VM test runner instead of leaving native decorators in its transformed output.
    tsconfigRaw: {
      compilerOptions: {
        experimentalDecorators: true,
      },
    },
  },
  resolve: { alias },
  test: {
    environment: "node",
    // The macOS runner is loaded by parallel jobs; 5 s timeouts failed on unrelated
    // tests in CI. Real hangs still fail, just later.
    testTimeout: 15000,
    include: allSuiteFiles(root),
  },
});
