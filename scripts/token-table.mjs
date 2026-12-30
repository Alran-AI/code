// Writes the token table that packages/agent-modules/context-manager/src/o200k-counter.ts counts with.
// Source: the o200k_base ranks of the gpt-tokenizer package (MIT). A test compares the file with it.
//
// Usage: node scripts/token-table.mjs --write
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const tokenTablePath = path.join(root, 'packages/agent-modules/context-manager/assets/o200k-tokens.bin');

/** One byte with the length of every token, then the bytes of all tokens, both in rank order. */
export function buildTokenTable() {
  const require = createRequire(path.join(root, 'packages/agent-modules/context-manager/package.json'));
  const { default: ranks } = require('gpt-tokenizer/bpeRanks/o200k_base');
  const tokens = Array.from(ranks, (token, rank) => {
    if (token === undefined) throw new Error(`Rank ${rank} has no token.`);
    return typeof token === 'string' ? Buffer.from(token, 'utf8') : Buffer.from(token);
  });
  return Buffer.concat([Buffer.from(tokens.map((token) => token.length)), ...tokens]);
}

if (process.argv[2] === '--write') {
  const table = buildTokenTable();
  writeFileSync(tokenTablePath, table);
  console.log(`Wrote ${table.length} bytes.`);
}
