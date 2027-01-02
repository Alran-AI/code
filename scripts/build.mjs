import { build } from "esbuild";
import {
  readFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  cpSync,
  chmodSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from "node:url";
import path from "node:path";
import { copyLocalRuntimeAssets } from "./lib/local-runtime-assets.mjs";
import { createTuiBundleModuleLocationConfig } from "./lib/tui-npm-bundle-profile.mjs";
import { shouldCopyTuiRuntimeResource } from "./lib/tui-package-privacy.mjs";
import { TUI_DISABLED_BUILTIN_SKILL_NAMES } from "./lib/builtin-skills.mjs";
import { copyAlranToolsArtifact } from './lib/alran-tools-artifact.mjs';
import { readExtraction } from "./lib/release-metadata.mjs";
import { cliBuildVersion, cliExternalModules } from './lib/cli-release.mjs';

const root = fileURLToPath(new URL("../", import.meta.url));
const metadata = readExtraction(root);
const packages = new Map(
  metadata.packageRoots.map((directory) => {
    const manifest = JSON.parse(
      readFileSync(path.join(root, directory, "package.json"), "utf8"),
    );
    return [manifest.name, { directory, manifest }];
  }),
);
const location = createTuiBundleModuleLocationConfig();
// The environment the bundle is built for. A plain build signs in to the real
// ottili.one services; set ALRAN_BUILD_ENV=test (or --env test) to point a
// local build at the local Platform and gateway. The release workflow sets
// ALRAN_BUILD_ENV=prod so a published CLI signs in to the real services.
const EMBEDDED_BUILD_ENV =
  process.env.ALRAN_BUILD_ENV === "staging"
    ? "staging"
    : process.env.ALRAN_BUILD_ENV === "test"
      ? "test"
      : "prod";
const outdir = path.join(root, "dist");
rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

// Bundle checked-in workspace sources and resolve npm dependencies from each importer.
// Native and optional platform integrations keep their installed module locations.
const highlightJsEntry = createRequire(
  path.join(root, "third_party/pi-mono/packages/coding-agent/package.json"),
).resolve("highlight.js");
const sourcePlugin = {
  name: "standalone-workspace-sources",
  setup(bundler) {
    // highlight.js 11 stopped exporting `./lib/index.js` from its exports map,
    // so the legacy specifier (still covered by a local ambient declaration and
    // intentionally kept to avoid pulling `lib.dom` into the Node build) is
    // mapped onto the package entry here.
    bundler.onResolve(
      { filter: /^highlight\.js\/lib\/index\.js$/ },
      () => ({ path: highlightJsEntry }),
    );
    bundler.onResolve({ filter: /^[^./]/ }, ({ path: specifier }) => {
      const parts = specifier.split("/");
      const name = specifier.startsWith("@")
        ? parts.slice(0, 2).join("/")
        : parts[0];
      const pkg = packages.get(name);
      if (!pkg) return undefined;
      const subpath =
        specifier === name ? "." : `.${specifier.slice(name.length)}`;
      const exports = pkg.manifest.exports;
      const exported =
        exports?.[subpath] ?? (subpath === "." ? exports : undefined);
      const target =
        (typeof exported === "string"
          ? exported
          : (exported?.types ?? exported?.import ?? exported?.default)) ??
        (subpath === "." ? pkg.manifest.types : undefined);
      if (typeof target !== "string" || !target.startsWith("./"))
        throw new Error(`Unmapped workspace export: ${specifier}`);
      const source = target
        .replace(/^\.\/dist\//, "./src/")
        .replace(/\.d\.ts$/, ".ts")
        .replace(/\.js$/, ".ts");
      const directory = path.join(root, pkg.directory);
      const resolved = path.resolve(directory, source);
      if (
        path.relative(directory, resolved).startsWith("..") ||
        !existsSync(resolved)
      )
        throw new Error(`Missing workspace source: ${specifier}`);
      return { path: resolved };
    });
  },
};
// An `import` of node:http reads every export of the module to name them, and three of those are
// getters (WebSocket, CloseEvent, MessageEvent) that load Node's own copy of undici: about 35 ms and
// 10 MB in every process. The CLI brings its own undici, so nothing here needs that one. `require`
// reads only what is used.
const lazyNodeHttpPlugin = {
  name: "lazy-node-http",
  setup(bundler) {
    bundler.onResolve({ filter: /^(node:)?http$/ }, ({ kind }) =>
      kind === "require-call" ? undefined : { path: "node:http", namespace: "lazy-builtin" },
    );
    bundler.onLoad({ filter: /./, namespace: "lazy-builtin" }, () => ({
      contents: 'module.exports = require("node:http");',
      loader: "js",
    }));
  },
};
const version = cliBuildVersion(root);
const result = await build({
  absWorkingDir: root,
  entryPoints: {
    cli: "packages/tui/src/index.ts",
    "image-preview-worker": "packages/tui/src/host/image-preview-worker.ts",
    // run_code resolves its Worker beside the bundled caller (ptcWorkerUrl).
    "quickjs-worker":
      "packages/local-runtime-v2/src/service/turn-system/agent-host/runner/ptc/quickjs-worker.ts",
    'alran-tools': 'packages/tui/src/cli/alran-tools-entry.ts',
    'matrix-mcp-stdio': 'packages/agent-tools/src/desktop/matrix-mcp-stdio.ts',
  },
  external: cliExternalModules,
  outdir,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  minifyIdentifiers: true,
  minifyWhitespace: true,
  target: "node22",
  chunkNames: "chunks/[name]-[hash]",
  banner: { js: location.banner },
  plugins: [sourcePlugin, lazyNodeHttpPlugin],
  metafile: true,
  define: {
    ...location.define,
    __CLI_VERSION__: JSON.stringify(version),
    __CLI_CHANNEL__: '"source"',
    __IS_NPM_BUILD__: "true",
    __BUILD_PROFILE__: '"tui"',
    __TUI_BUILD_ENV__: JSON.stringify(EMBEDDED_BUILD_ENV),
    __TUI_BUILD_VARIANT__: '"standard"',
    __TUI_NPM_DIST_TAG__: '"latest"',
  },
  logLevel: "info",
});
copyLocalRuntimeAssets({
  repositoryRoot: root,
  outputDir: outdir,
  filter: shouldCopyTuiRuntimeResource,
  excludedBuiltinSkillNames: TUI_DISABLED_BUILTIN_SKILL_NAMES,
});
for (const name of ["configs", "native"])
  cpSync(path.join(root, "packages/tui", name), path.join(outdir, name), {
    recursive: true,
  });
for (const name of ["seccomp", "srt-win", "java-proxy-agent"]) {
  cpSync(
    path.join(root, "third_party/sandbox-runtime/vendor", name),
    path.join(outdir, "vendor", name),
    { recursive: true },
  );
}
chmodSync(path.join(outdir, "cli.js"), 0o755);
await copyAlranToolsArtifact(root, outdir);
cpSync(path.join(root, 'packages/tui/src/cli/alran-tools-launchers'), path.join(outdir, 'internal-bin'), { recursive: true });
for (const name of ['internal-bin/alran-tools', 'alran-tools.js', 'matrix-mcp-stdio.js'])
  chmodSync(path.join(outdir, name), 0o755);
// `alran web` serves its browser app from beside the bundle. NODE_ENV is set
// here because a shell that says `development` would ship React's debug build.
execFileSync(
  process.execPath,
  [
    path.join(root, 'node_modules/vite/bin/vite.js'),
    'build',
    '--config',
    path.join(root, 'packages/web/vite.config.mjs'),
    '--logLevel',
    'warn',
  ],
  { cwd: path.join(root, 'packages/web'), stdio: 'inherit', env: { ...process.env, NODE_ENV: 'production' } },
);
writeFileSync(
  path.join(outdir, "metafile.json"),
  JSON.stringify(result.metafile, null, 2) + "\n",
);
console.log(
  `Built Alran Code ${version} from ${Object.keys(result.metafile.inputs).length} source files.`,
);

writeFileSync(
  path.join(outdir, "package.json"),
  JSON.stringify(
    {
      name: "alran", version, type: "module", private: true,
      // The vendored agent core reads its product name from the package manifest
      // of the file it runs from. In the bundle that manifest is this one, so it
      // carries the same value as the vendored package manifest and the bundled
      // CLI names itself the same way a source run does.
      piConfig: { name: "alran" },
      ...(process.env.ALRAN_RELEASE_TAG ? {
        gitHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
      } : {}),
    },
    null,
    2,
  ) + "\n",
);

const piRequire = createRequire(
  path.join(root, "third_party/pi-mono/packages/coding-agent/package.json"),
);
cpSync(
  piRequire.resolve("@silvia-odwyer/photon-node/photon_rs_bg.wasm"),
  path.join(outdir, "photon_rs_bg.wasm"),
);

// run_code's QuickJS Worker (getQuickJS -> release-sync variant) loads its
// wasm from beside dist/quickjs-worker.js.
const quickJsRequire = createRequire(
  createRequire(path.join(root, "packages/local-runtime-v2/package.json")).resolve(
    "quickjs-emscripten",
  ),
);
cpSync(
  quickJsRequire.resolve("@jitl/quickjs-wasmfile-release-sync/wasm"),
  path.join(outdir, "emscripten-module.wasm"),
);
