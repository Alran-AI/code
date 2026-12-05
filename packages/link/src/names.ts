/**
 * Readable session names for Link.
 *
 * A session's Link name is: an explicit `--name`/`/link name` value, else the
 * session title, else a generated readable name. When two sessions share a
 * name, each is disambiguated with a short id suffix.
 */

const ADJECTIVES: readonly string[] = [
  'amber', 'brave', 'calm', 'clever', 'crisp', 'daring', 'eager', 'fast',
  'gentle', 'glad', 'grand', 'humble', 'jolly', 'keen', 'lively', 'lucky',
  'merry', 'noble', 'proud', 'quiet', 'rapid', 'sharp', 'sunny', 'swift',
  'tidy', 'vivid', 'warm', 'witty',
];

const ANIMALS: readonly string[] = [
  'beaver', 'condor', 'dolphin', 'ferret', 'gecko', 'heron', 'ibex', 'jaguar',
  'koala', 'lynx', 'marmot', 'narwhal', 'otter', 'panda', 'quokka', 'ragbird',
  'seal', 'tamarin', 'urchin', 'vulture', 'walrus', 'xerus', 'yak', 'zebra',
];

export function generateLinkName(random: () => number = Math.random): string {
  const adjective = ADJECTIVES[Math.floor(random() * ADJECTIVES.length)];
  const animal = ANIMALS[Math.floor(random() * ANIMALS.length)];
  const number = Math.floor(random() * 100);
  return `${adjective}-${animal}-${String(number).padStart(2, '0')}`;
}

/** The short id suffix used to disambiguate duplicate names. */
export function shortSessionId(sessionId: string): string {
  return sessionId.replace(/[^a-z0-9]/gi, '').slice(-4) || '0000';
}

/**
 * Decide the display name for an entry given the names of the other live
 * entries. Duplicates get `<name>-<shortId>`; if even that collides the full
 * short id is repeated, which cannot collide for two different sessions.
 */
export function disambiguateName(
  name: string,
  sessionId: string,
  otherNames: readonly string[],
): string {
  const trimmed = name.trim();
  if (trimmed === '') return generateLinkName();
  if (!otherNames.includes(trimmed)) return trimmed;
  return `${trimmed}-${shortSessionId(sessionId)}`;
}
