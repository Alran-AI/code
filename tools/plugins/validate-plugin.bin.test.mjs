// Tests for the bin/ warning in validate-plugin.mjs.
// Harness: node:test (run with `node --test tools/plugins/validate-plugin.bin.test.mjs`),
// matching the repository-level node:test suites under test/.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const VALIDATOR = fileURLToPath(new URL("./validate-plugin.mjs", import.meta.url));

function makePlugin(files = []) {
  const base = mkdtempSync(join(tmpdir(), "validate-plugin-bin-"));
  const root = join(base, "myplugin");
  mkdirSync(join(root, ".alran-plugin"), { recursive: true });
  writeFileSync(join(root, "icon.png"), "");
  writeFileSync(join(root, "hooks.json"), "{}\n");
  writeFileSync(
    join(root, ".alran-plugin", "plugin.json"),
    JSON.stringify({
      schemaVersion: 1,
      name: "myplugin",
      version: "1.0.0",
      description: "test plugin",
      author: "test",
      icon: "icon.png",
      category: "Code",
      exampleQueries: [],
      apps: [],
      mcpServers: [],
      skills: [],
      hooks: ["hooks.json"],
    }),
  );
  for (const file of files) {
    const target = join(root, file);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, "#!/bin/sh\nexit 0\n");
  }
  return { base, root };
}

function run(root, args = []) {
  return spawnSync(process.execPath, [VALIDATOR, ...args, root], { encoding: "utf8" });
}

test("bin/ file warns by default and exits 0", (t) => {
  const { base, root } = makePlugin(["bin/tool"]);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const result = run(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /BIN_DIR_FILES: package contains bin\/ files \(1\): bin\/tool; claude\.ai refuses plugins with bin\/ entries/);
  assert.doesNotMatch(result.stderr, /BIN_DIR_FILES/);
});

test("bin/ file fails with --strict", (t) => {
  const { base, root } = makePlugin(["bin/tool"]);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const result = run(root, ["--strict"]);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /error: BIN_DIR_FILES: package contains bin\/ files \(1\): bin\/tool/);
});

test("bin/ file list is capped at 5 with remainder count", (t) => {
  const files = Array.from({ length: 7 }, (_, i) => `bin/tool-${i}`);
  const { base, root } = makePlugin(files);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const result = run(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /bin\/ files \(7\): bin\/tool-0, bin\/tool-1, bin\/tool-2, bin\/tool-3, bin\/tool-4 …and 2 more;/);
});

test("no bin/ is clean", (t) => {
  const { base, root } = makePlugin([]);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const args of [[], ["--strict"]]) {
    const result = run(root, args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /BIN_DIR_FILES/);
  }
});

test("nested sub/bin/ is not flagged", (t) => {
  const { base, root } = makePlugin(["sub/bin/tool"]);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const args of [[], ["--strict"]]) {
    const result = run(root, args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /BIN_DIR_FILES/);
  }
});

test("empty bin/ directory is not flagged", (t) => {
  const { base, root } = makePlugin([]);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(root, "bin"));
  for (const args of [[], ["--strict"]]) {
    const result = run(root, args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /BIN_DIR_FILES/);
  }
});
