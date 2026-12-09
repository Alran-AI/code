/**
 * Classifies a Plugin install selector: a catalog name (`playbooks`, `playbooks@ottili`) or a
 * git address (`git@github.com:owner/repo`, `https://github.com/owner/repo.git`,
 * `owner/repo`), each optionally followed by `#<branch-or-tag>`.
 *
 * Pure and total: every input gets a kind, and hostile input is `invalid`, never a throw.
 * A classified git address names where to clone from; it is data for an argv-array `git`
 * invocation or a URL builder, never text to interpolate into a shell string.
 */

export type PluginSelectorKind = 'git-ssh' | 'git-https' | 'github-shorthand' | 'catalog' | 'invalid';

export interface ClassifiedPluginSelector {
  /** The selector as typed, trimmed. */
  readonly selector: string;
  readonly kind: PluginSelectorKind;
  /** `#<branch-or-tag>` suffix, split off before classification. Absent for catalog/invalid. */
  readonly ref?: string;
  /** Canonical clone address. Present for the three git kinds only. */
  readonly gitUrl?: string;
  /** Owner and repository taken from the address, when the address has that shape. */
  readonly owner?: string;
  readonly repo?: string;
}

const SHELL_METACHARS = /[;&|$`"'<>\\{}\[\]!*?~^\n\r\t]/u;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u;
const REPO_PATTERN = /^[A-Za-z0-9._-]+$/u;
const HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]{1,5})?$/u;
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/u;

function invalid(selector: string): ClassifiedPluginSelector {
  return { selector, kind: 'invalid' };
}

function validRepo(repo: string): boolean {
  return (
    REPO_PATTERN.test(repo) &&
    !repo.startsWith('.') &&
    !repo.endsWith('.') &&
    !repo.endsWith('.git.') &&
    repo !== '.' &&
    repo !== '..' &&
    !repo.includes('..')
  );
}

function validRef(ref: string): boolean {
  return (
    REF_PATTERN.test(ref) &&
    !ref.includes('..') &&
    !ref.endsWith('/') &&
    !ref.endsWith('.lock') &&
    !ref.split('/').some((segment) => !segment || segment.startsWith('.'))
  );
}

function stripGitSuffix(repo: string): string {
  return /\.git$/iu.test(repo) ? repo.slice(0, -4) : repo;
}

/**
 * Classifies one install selector. Catalog selectors (`name`, `name@store`, `name@official`)
 * are everything that is not a git address and not invalid.
 */
export function classifyPluginSelector(input: string): ClassifiedPluginSelector {
  const selector = typeof input === 'string' ? input.trim() : '';
  if (!selector) return invalid(selector);
  // Whitespace/control/shell metachars anywhere, or a leading dash (option injection into any
  // downstream argv), make the whole selector invalid rather than a catalog name.
  // eslint-disable-next-line no-control-regex
  if (/\s/u.test(selector) || CONTROL_CHARS.test(selector) || SHELL_METACHARS.test(selector)) {
    return invalid(selector);
  }
  if (selector.startsWith('-')) return invalid(selector);

  // `#<branch-or-tag>` fragment, parsed off before classification.
  let address = selector;
  let ref: string | undefined;
  const hash = selector.indexOf('#');
  if (hash !== -1) {
    address = selector.slice(0, hash);
    ref = selector.slice(hash + 1);
    if (!address || !ref || ref.includes('#') || !validRef(ref)) return invalid(selector);
  }

  const withRef = (base: Omit<ClassifiedPluginSelector, 'selector' | 'ref'>): ClassifiedPluginSelector => ({
    selector,
    ...base,
    ...(ref ? { ref } : {}),
  });

  // `git@host:owner/repo[.git]` (scp-like SSH syntax).
  const ssh = /^git@([^:/]+):(.+)$/u.exec(address);
  if (ssh) {
    const host = ssh[1] as string;
    const pathPart = ssh[2] as string;
    const segments = pathPart.split('/');
    if (
      !HOST_PATTERN.test(host) ||
      segments.length !== 2 ||
      !OWNER_PATTERN.test(segments[0] as string) ||
      !validRepo(stripGitSuffix(segments[1] as string)) ||
      !(segments[1] as string).length
    ) {
      return invalid(selector);
    }
    const owner = segments[0] as string;
    const repo = stripGitSuffix(segments[1] as string);
    if (!validRepo(repo)) return invalid(selector);
    return withRef({
      kind: 'git-ssh',
      gitUrl: `git@${host.toLowerCase()}:${owner}/${repo}.git`,
      owner,
      repo,
    });
  }
  if (address.startsWith('git@')) return invalid(selector);

  // `https://host/<path>[.git]` — at least owner/repo in the path.
  if (/^https:\/\//iu.test(address)) {
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      return invalid(selector);
    }
    if (url.username || url.password || url.search) return invalid(selector);
    if (!HOST_PATTERN.test(url.hostname)) return invalid(selector);
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length < 2 || segments.some((segment) => !SEGMENT_PATTERN.test(segment) || segment === '.' || segment === '..')) {
      return invalid(selector);
    }
    const last = segments[segments.length - 1] as string;
    const repo = stripGitSuffix(last);
    const owner = segments[segments.length - 2] as string;
    if (!validRepo(repo) || !OWNER_PATTERN.test(owner)) return invalid(selector);
    segments[segments.length - 1] = `${repo}.git`;
    const gitUrl = `https://${url.hostname.toLowerCase()}${url.port ? `:${url.port}` : ''}/${segments.join('/')}`;
    return withRef({ kind: 'git-https', gitUrl, owner, repo });
  }
  // Any other scheme (`ssh://`, `git://`, `http://`, `ftp://`) is not an accepted form.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(address)) return invalid(selector);

  // `owner/repo` — exactly one '/', valid GitHub-style owner/repo characters.
  if (address.includes('/')) {
    const parts = address.split('/');
    if (
      parts.length !== 2 ||
      !OWNER_PATTERN.test(parts[0] as string) ||
      !validRepo(stripGitSuffix(parts[1] as string)) ||
      !(parts[1] as string).length
    ) {
      return invalid(selector);
    }
    const owner = parts[0] as string;
    const repo = stripGitSuffix(parts[1] as string);
    return withRef({
      kind: 'github-shorthand',
      gitUrl: `https://github.com/${owner}/${repo}.git`,
      owner,
      repo,
    });
  }

  // A `#ref` on a bare catalog name has no meaning; refuse it instead of guessing.
  if (ref) return invalid(selector);
  return { selector, kind: 'catalog' };
}

/** True for the three kinds that install from git instead of resolving a catalog selector. */
export function isGitPluginSelector(classified: ClassifiedPluginSelector): boolean {
  return classified.kind === 'git-ssh' || classified.kind === 'git-https' || classified.kind === 'github-shorthand';
}

/** Usage text for an invalid selector; lists every accepted form. */
export const PLUGIN_SELECTOR_USAGE = [
  'Usage: alran plugin install <selector>',
  'Accepted forms:',
  '  <name>[@<store>|@official|@local]        a Plugin from the Plugin Store',
  '  git@<host>:<owner>/<repo>[.git][#<ref>]  install from a git SSH address',
  '  https://<host>/<owner>/<repo>[.git][#<ref>]  install from a git HTTPS address',
  '  <owner>/<repo>[#<ref>]                   install a GitHub repository (github.com/<owner>/<repo>)',
].join('\n');

/** Thrown for an `invalid` selector; carries the CLI exit code (2, a usage error). */
export class PluginSelectorUsageError extends Error {
  readonly exitCode = 2;
  constructor(selector: string) {
    super(`Invalid Plugin selector: ${JSON.stringify(selector)}\n${PLUGIN_SELECTOR_USAGE}`);
    this.name = 'PluginSelectorUsageError';
  }
}

/** The host/port a git address clones from, for display and for a store source id. */
export function gitAddressHost(classified: ClassifiedPluginSelector): string {
  if (classified.kind === 'git-ssh') {
    return /^git@([^:/]+)/u.exec(classified.gitUrl ?? '')?.[1]?.toLowerCase() ?? 'git';
  }
  if (classified.gitUrl) {
    try {
      return new URL(classified.gitUrl).hostname.toLowerCase();
    } catch {
      return 'git';
    }
  }
  return 'git';
}
