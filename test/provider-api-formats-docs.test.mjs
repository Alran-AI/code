// The provider API format list in the README is a hand-written copy of
// ALRAN_PROVIDER_API_FORMATS. The CLI text derives from that shared list
// (packages/tui/src/cli/account-commands.ts), so only the documentation can
// drift; this gate fails when it does — google-generative-ai was once missing
// from the README while `alran provider add` already accepted it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function providerApiFormats() {
  const source = readFileSync(
    path.join(root, 'packages', 'tui', 'src', 'provider', 'contract.ts'),
    'utf8',
  );
  const declaration = source.match(/ALRAN_PROVIDER_API_FORMATS\s*=\s*\[([\s\S]*?)\]/u);
  assert.ok(
    declaration,
    'expected the ALRAN_PROVIDER_API_FORMATS array in packages/tui/src/provider/contract.ts',
  );
  const formats = [...declaration[1].matchAll(/'([a-z0-9-]+)'/gu)].map((entry) => entry[1]);
  assert.ok(formats.length > 0, 'ALRAN_PROVIDER_API_FORMATS is empty');
  return formats;
}

function markdownFiles(directory) {
  const found = [];
  for (const entry of readdirSync(directory)) {
    const target = path.join(directory, entry);
    if (statSync(target).isDirectory()) found.push(...markdownFiles(target));
    else if (entry.endsWith('.md')) found.push(target);
  }
  return found;
}

test('the README lists exactly the provider API formats the CLI accepts', () => {
  const formats = providerApiFormats();
  const readme = readFileSync(path.join(root, 'README.md'), 'utf8');
  const line = readme.split('\n').find((entry) => entry.startsWith('Supported formats: '));
  assert.ok(line, 'README.md has no "Supported formats:" line');
  const listed = [...line.matchAll(/`([a-z0-9-]+)`/gu)].map((entry) => entry[1]);
  assert.deepEqual(
    listed,
    formats,
    `README.md lists ${listed.join(', ')} but ALRAN_PROVIDER_API_FORMATS is ${formats.join(', ')}`,
  );
});

test('every --api-format value in the documentation is one the CLI accepts', () => {
  const formats = new Set(providerApiFormats());
  const documents = [path.join(root, 'README.md'), ...markdownFiles(path.join(root, 'docs'))];
  for (const file of documents) {
    const content = readFileSync(file, 'utf8');
    for (const match of content.matchAll(/--api-format[= ]`?([a-z0-9-]+)`?/gu)) {
      assert.ok(
        formats.has(match[1]),
        `${path.relative(root, file)} mentions --api-format ${match[1]}, which the CLI does not accept`,
      );
    }
  }
});