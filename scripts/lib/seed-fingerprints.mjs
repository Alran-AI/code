// Writes `<skillsDir>/.seed-fingerprints.json` for the built skill tree. The
// runtime then compares these aggregates with its seed marker on start instead
// of reading and hashing every file of every builtin skill.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// The runtime's own algorithm, so the two cannot drift apart.
import { fingerprintSkillDir } from '../../packages/local-runtime/src/skills/seed-fingerprint.ts';

const yaml = createRequire(
  new URL('../../packages/local-runtime/package.json', import.meta.url),
)('js-yaml');

/** A retired skill is left out; the runtime then reads its front matter and skips it. */
function isRetired(skillDir) {
  const file = path.join(skillDir, 'SKILL.md');
  if (!existsSync(file)) return false;
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(file, 'utf8'))?.[1];
  return frontmatter !== undefined && yaml.load(frontmatter)?.retired === true;
}

export function writeSeedFingerprints(skillsDir) {
  const skills = {};
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    const skillDir = path.join(skillsDir, entry.name);
    if (!entry.isDirectory() || isRetired(skillDir)) continue;
    skills[entry.name] = { aggregate: fingerprintSkillDir(skillDir).aggregate };
  }
  writeFileSync(
    path.join(skillsDir, '.seed-fingerprints.json'),
    `${JSON.stringify({ schemaVersion: 1, skills }, null, 2)}\n`,
  );
}
