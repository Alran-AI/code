import path from 'node:path';

import { isBuiltIn, type AlranStoreApplication, type StoreCatalog, type StoreItem } from '../store/application.js';
import { ARCHIVE_LIMITS, computeContentDigest, sha256Hex } from '../store/archive.js';
import {
  StoreError,
  type PLUGIN_CATEGORIES,
  type StoreEntryKind,
  type StorePluginEntry,
  type StorePluginContents,
} from '../store/contract.js';
import {
  formatConsent,
  formatItemDetail,
  formatItemTable,
  itemSelector,
  searchItems,
} from '../store/format.js';
import { inspectPluginFiles } from '../store/inspect.js';
import type { StagedInstall } from '../store/installer.js';
import { formatBytes, formatCopyAge, formatCopyDate, storeFailureKind } from '../store/status.js';
import {
  classifyPluginSelector,
  gitAddressHost,
  isGitPluginSelector,
  PluginSelectorUsageError,
  type ClassifiedPluginSelector,
} from './plugin-git-address.js';

/**
 * The most unpacked bytes a Plugin install may write. The catalog path already bounds a package
 * at this same total in `readStoreArchive` (`ARCHIVE_LIMITS.totalBytes`); the git path cloned
 * files with only a per-file cap and no total, so a repository could spend far more disk than
 * the Plugin needs. One limit in both places: past it the install is refused before anything
 * is written.
 */
export const PLUGIN_INSTALL_MAX_BYTES = ARCHIVE_LIMITS.totalBytes;

/** The unpacked size of a set of package files: the sum of their byte lengths. */
export function pluginUnpackedBytes(files: readonly { readonly content: Buffer }[]): number {
  return files.reduce((sum, file) => sum + file.content.length, 0);
}

/** Throws when `bytes` exceeds the install limit. `name` is the package being installed. */
export function assertPluginWithinInstallLimit(name: string, bytes: number): void {
  if (bytes > PLUGIN_INSTALL_MAX_BYTES) {
    throw new StoreError(
      'INSTALL_FAILED',
      `Plugin ${name} exceeds the ${formatBytes(PLUGIN_INSTALL_MAX_BYTES)} install limit (${bytes} bytes); refusing to install`,
    );
  }
}

/** Origins provisioned by an organization (bundled/official registry, or a store id marking one). */
function isOrganizationProvisionedOrigin(origin: string): boolean {
  return origin === 'official' || origin === 'bundled' || /managed|org|enterprise/iu.test(origin);
}

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What the store commands need from their surroundings; tests supply their own. */
export interface StoreCliHost {
  readonly store: AlranStoreApplication;
  /** Asks a yes/no question. Resolves `undefined` when nobody can be asked (no terminal). */
  readonly confirm: (question: string) => Promise<boolean | undefined>;
  /** Writes a line to the person (standard error: standard output stays the result). */
  readonly notify: (text: string) => void;
  /** Terminal width for tables; 100 when unknown. */
  readonly width?: number;
  /**
   * Clones a classified git address and returns the Plugin files at its root. The production
   * host runs `git clone` with an argv array (see `createGitPluginCloner`); tests supply a
   * fake. Absent means git installs are unavailable on this host.
   */
  readonly clonePluginFromGit?: (classified: ClassifiedPluginSelector) => Promise<GitPluginClone>;
}

/** The files a git clone produced, plus what the clone reported (commit, for the message). */
export interface GitPluginClone {
  readonly files: readonly { readonly path: string; readonly content: Buffer }[];
  readonly commit?: string;
}

const WORD: Record<StoreEntryKind, string> = { plugin: 'Plugin', skill: 'Skill' };

/** Alran Code ships without a catalogue; a person adds the store they want. */
export const NO_STORE_MESSAGE =
  'No store is configured yet. Add one with: alran plugin marketplace add <url>';

export function toCliItem(item: StoreItem) {
  return {
    id: item.id,
    kind: item.kind,
    name: item.name,
    displayName: item.displayName,
    origin: item.origin,
    ...(item.version ? { version: item.version } : {}),
    ...(item.installedVersion ? { installedVersion: item.installedVersion } : {}),
    description: item.description,
    ...(item.author ? { author: item.author } : {}),
    ...(item.group ? { group: item.group } : {}),
    ...(item.license ? { license: item.license } : {}),
    installed: item.installed,
    enabled: item.enabled,
    updateAvailable: item.updateAvailable,
    ...(item.conflict ? { conflict: item.conflict } : {}),
    summary: item.summary,
  };
}

function sourceNotes(catalog: StoreCatalog): string[] {
  const notes: string[] = [];
  for (const status of catalog.sources) {
    if (status.error && status.index) {
      const when = status.fetchedAtMs
        ? ` from ${formatCopyDate(status.fetchedAtMs)} (${formatCopyAge(status.fetchedAtMs)})`
        : '';
      const what =
        storeFailureKind(status.errorCode) === 'rejected'
          ? 'rejected the new index'
          : 'could not be reached';
      notes.push(`note: store "${status.source.id}" ${what} (${status.error}); showing the copy${when}.`);
    } else if (status.error) {
      const what =
        storeFailureKind(status.errorCode) === 'rejected' ? 'rejected the index' : 'could not be read';
      notes.push(`note: store "${status.source.id}" ${what}: ${status.error}`);
    }
  }
  return notes;
}

function ofKind(catalog: StoreCatalog, kind: StoreEntryKind): StoreItem[] {
  // The two lists are kept apart, so that a command about Plugins does not build the Skills.
  return kind === 'plugin' ? [...catalog.plugins] : [...catalog.skills];
}

function groupedTable(items: readonly StoreItem[], width: number): string {
  const groups = new Map<string, StoreItem[]>();
  for (const item of [...items].sort((a, b) => a.name.localeCompare(b.name))) {
    const key = item.group ?? 'Other';
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([group, members]) => `${group}\n${formatItemTable(members, width)}`)
    .join('\n\n');
}

export async function listItems(
  host: StoreCliHost,
  kind: StoreEntryKind,
  options: { readonly installed?: boolean; readonly json?: boolean },
): Promise<string> {
  const catalog = await host.store.catalog({ offline: options.installed === true });
  // A built-in Skill is not "installed" by anyone: it only appears in the full library.
  const items = ofKind(catalog, kind).filter((item) => !options.installed || (item.installed && !isBuiltIn(item)));
  if (options.json) {
    return JSON.stringify(
      { items: items.map(toCliItem), ...(sourceNotes(catalog).length ? { notes: sourceNotes(catalog) } : {}) },
      null,
      2,
    );
  }
  const body = items.length
    ? groupedTable(items, host.width ?? 100)
    : options.installed
      ? `No ${kind}s installed. Browse with: alran ${kind === 'plugin' ? 'plugin' : 'skills'} search`
      : catalog.sources.length === 0
        ? NO_STORE_MESSAGE
        : `No ${kind}s are available.`;
  return [body, ...sourceNotes(catalog)].join('\n');
}

export async function searchStore(
  host: StoreCliHost,
  kind: StoreEntryKind,
  options: { readonly query?: string; readonly refresh?: boolean; readonly json?: boolean },
): Promise<string> {
  const catalog = await host.store.catalog({ ...(options.refresh ? { refresh: true } : {}) });
  const matches = searchItems(ofKind(catalog, kind), options.query ?? '');
  if (options.json) {
    return JSON.stringify(
      { query: options.query ?? '', items: matches.map(toCliItem), ...(sourceNotes(catalog).length ? { notes: sourceNotes(catalog) } : {}) },
      null,
      2,
    );
  }
  const body = matches.length
    ? formatItemTable(matches, host.width ?? 100)
    : catalog.sources.length === 0
      ? NO_STORE_MESSAGE
      : `No ${kind}s match "${options.query ?? ''}".`;
  return [body, ...sourceNotes(catalog)].join('\n');
}

export async function showItem(
  host: StoreCliHost,
  kind: StoreEntryKind,
  selector: string,
  json?: boolean,
): Promise<string> {
  const catalog = await host.store.catalog();
  const item = host.store.resolve(catalog, kind, selector);
  return json ? JSON.stringify(toCliItem(item), null, 2) : formatItemDetail(item, undefined, host.width ?? 100);
}

/** Asks for approval of what a package runs. Throws when approval is needed and cannot be had. */
async function approve(host: StoreCliHost, staged: StagedInstall, yes: boolean | undefined): Promise<boolean> {
  if (!staged.inspection.requiresConsent) return false;
  const notes = formatConsent(staged.inspection.executes.map((note) => note.line));
  host.notify(`${WORD[staged.entry.kind]} ${staged.entry.name} ${staged.entry.version}\n${notes}`);
  if (yes) return true;
  const answer = await host.confirm(`Install ${staged.entry.name}? [y/N] `);
  if (answer === undefined) {
    throw new StoreError(
      'CONSENT_REQUIRED',
      `${staged.entry.name} runs commands or connects to services (listed above). Nobody can be asked here: read the list and run again with --yes to approve it.`,
    );
  }
  if (!answer) throw new StoreError('CONSENT_REQUIRED', `Not installed: ${staged.entry.name} was not approved.`);
  return true;
}

async function installOne(
  host: StoreCliHost,
  item: StoreItem,
  yes: boolean | undefined,
): Promise<{ readonly item: StoreItem; readonly warnings: readonly string[]; readonly executes: readonly string[]; readonly updated: boolean }> {
  const staged = await host.store.stage(item);
  const consent = await approve(host, staged, yes);
  const outcome = await host.store.commit(staged, { consent });
  return {
    item,
    warnings: outcome.warnings,
    executes: staged.inspection.executes.map((note) => note.line),
    updated: staged.replacesVersion !== undefined,
  };
}

/** Installs an already-staged package: the consent question, then the Store commit. */
async function commitStaged(
  host: StoreCliHost,
  staged: StagedInstall,
  item: StoreItem,
  yes: boolean | undefined,
): Promise<{ readonly item: StoreItem; readonly warnings: readonly string[]; readonly executes: readonly string[]; readonly updated: boolean }> {
  assertPluginWithinInstallLimit(staged.entry.name, pluginUnpackedBytes(staged.files));
  const consent = await approve(host, staged, yes);
  const outcome = await host.store.commit(staged, { consent });
  return {
    item,
    warnings: outcome.warnings,
    executes: staged.inspection.executes.map((note) => note.line),
    updated: staged.replacesVersion !== undefined,
  };
}

/**
 * The Store source id a git install is recorded under. Stable per host so a re-install of the
 * same address updates in place; the ledger refuses a second source for one name.
 */
export function gitPluginSourceId(classified: ClassifiedPluginSelector): string {
  const host = gitAddressHost(classified).replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '');
  return `git-${host || 'repo'}`.slice(0, 40);
}

export const GIT_PLUGIN_CATEGORIES: readonly string[] = [
  'Office', 'Studio', 'Design & Sites', 'Code', 'Business', 'Sales', 'Productivity',
  'Science & Healthcare', 'Education', 'Other',
];

/** Builds the Store entry for a cloned Plugin, mirroring what the store builder would write. */
export function gitPluginEntry(
  files: readonly { readonly path: string; readonly content: Buffer }[],
  gitUrl: string,
): { readonly entry: StorePluginEntry; readonly contentDigest: string; readonly archiveSha256: string } {
  const FAIL = (message: string): never => {
    throw new StoreError('PACKAGE_INVALID', `The cloned repository is not an installable Plugin: ${message}`);
  };
  const byPath = new Map(files.map((file) => [file.path, file.content] as const));
  const manifestBytes = byPath.get('.alran-plugin/plugin.json');
  if (!manifestBytes) FAIL('it has no .alran-plugin/plugin.json at its root');
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse((manifestBytes as Buffer).toString('utf8')) as Record<string, unknown>;
  } catch {
    FAIL('.alran-plugin/plugin.json is not valid JSON');
  }
  const text = (value: unknown, field: string): string => {
    if (typeof value !== 'string' || !value.trim()) FAIL(`manifest ${field} is missing`);
    return value as string;
  };
  const list = (value: unknown, field: string): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      FAIL(`manifest ${field} must be a list of file names`);
    }
    return value as string[];
  };
  const name = text(manifest!.name, 'name');
  const version = text(manifest!.version, 'version');
  assertPluginWithinInstallLimit(name, pluginUnpackedBytes(files));
  const inspection = inspectPluginFiles(files, { name, version });
  const contents: StorePluginContents = {
    skills: inspection.skills.map((skill) => ({ name: skill.name })),
    mcpServers: inspection.mcpServers,
    apps: inspection.apps,
    hooks: inspection.hooks,
  };
  const category = (GIT_PLUGIN_CATEGORIES.includes(String(manifest!.category))
    ? String(manifest!.category)
    : 'Other') as (typeof PLUGIN_CATEGORIES)[number];
  // The digest is derived here from the cloned files themselves (the same `sha256-tree-v1`
  // the archive reader computes), so the Store stages exactly these bytes.
  const contentDigest = computeContentDigest(files);
  const archiveSha256 = sha256Hex(Buffer.from(gitUrl, 'utf8'));
  const entry: StorePluginEntry = {
    kind: 'plugin',
    name,
    displayName: inspection.displayName,
    version,
    description: inspection.description,
    author: inspection.author,
    category,
    ...(typeof manifest!.license === 'string' && manifest!.license ? { license: manifest!.license as string } : {}),
    ...(typeof manifest!.homepage === 'string' && manifest!.homepage ? { homepage: manifest!.homepage as string } : {}),
    exampleQueries: list(manifest!.exampleQueries, 'exampleQueries'),
    contents,
    archive: { url: gitUrl, size: pluginUnpackedBytes(files), archiveSha256, contentDigest },
  };
  return { entry, contentDigest, archiveSha256 };
}


/**
 * Installs a Plugin from a git address (`git@…`, `https://…`, `owner/repo`, each optionally
 * `#<ref>`). The address bypasses catalog resolution: the repository is cloned through the
 * host seam, its files are inspected exactly like a store archive, and the result is staged
 * and committed through the same Store path a catalog install uses (consent included).
 * `--yes`/`json` behave as for a catalog install.
 */
export async function installPluginFromGit(
  host: StoreCliHost,
  classified: ClassifiedPluginSelector,
  options: { readonly yes?: boolean; readonly json?: boolean },
): Promise<string> {
  if (!isGitPluginSelector(classified) || !classified.gitUrl) {
    throw new PluginSelectorUsageError(classified.selector);
  }
  const clone = host.clonePluginFromGit;
  if (!clone) {
    throw new StoreError(
      'INSTALL_FAILED',
      `Installing a Plugin from ${classified.gitUrl} is not available here: no git cloner is configured for this host.`,
    );
  }
  host.notify(`installing Plugin from ${classified.gitUrl}${classified.ref ? ` at ${classified.ref}` : ''} …`);
  let cloned: GitPluginClone;
  try {
    cloned = await clone(classified);
  } catch (error) {
    const detail = failureReason(error);
    host.notify(`warning: Could not install Plugin from ${classified.gitUrl}: ${detail}`);
    throw new StoreError('INSTALL_FAILED', `Could not install a Plugin from ${classified.gitUrl}: ${detail}`, { cause: error });
  }
  host.notify('cloned; inspecting the Plugin …');
  const { entry } = gitPluginEntry(cloned.files, classified.gitUrl);
  const sourceId = gitPluginSourceId(classified);
  const item: StoreItem = {
    id: `plugin:${entry.name}@${sourceId}`,
    kind: 'plugin',
    name: entry.name,
    displayName: entry.displayName,
    description: entry.description,
    ...(entry.author ? { author: entry.author } : {}),
    ...(entry.category ? { group: entry.category } : {}),
    ...(entry.license ? { license: entry.license } : {}),
    version: entry.version,
    origin: sourceId,
    installed: false,
    enabled: false,
    updateAvailable: false,
    summary: '',
    entry,
  };
  const dataDir = (host.store as unknown as { options?: { dataDir?: string } }).options?.dataDir;
  const target = dataDir ? path.join(dataDir, 'plugins', entry.name) : entry.name;
  const staged: StagedInstall = {
    entry,
    sourceId,
    inspection: inspectPluginFiles(cloned.files, { name: entry.name, version: entry.version }),
    target,
    files: cloned.files,
    contentDigest: entry.archive.contentDigest,
  };
  const result = await commitStaged(host, staged, item, options.yes);
  if (options.json) {
    return JSON.stringify(
      {
        ...toCliItem({ ...item, installed: true, enabled: true, installedVersion: entry.version, summary: item.summary }),
        changed: true,
        source: 'git',
        gitUrl: classified.gitUrl,
        ...(classified.ref ? { ref: classified.ref } : {}),
        ...(cloned.commit ? { commit: cloned.commit } : {}),
        executes: result.executes,
        warnings: result.warnings,
      },
      null,
      2,
    );
  }
  return [
    `Installed Plugin ${itemSelector(item)} ${entry.version} from ${classified.gitUrl}${classified.ref ? ` (${classified.ref})` : ''} — ${entry.description}`,
    'It is enabled; Alran loads its skills in new sessions and after /reload.',
    ...result.warnings.map((warning) => `warning: ${warning}`),
  ].join('\n');
}

export async function installItem(
  host: StoreCliHost,
  kind: StoreEntryKind,
  selector: string,
  options: { readonly yes?: boolean; readonly json?: boolean },
): Promise<string> {
  // A git address never resolves against the catalog: it installs from the repository itself.
  if (kind === 'plugin') {
    const classified = classifyPluginSelector(selector);
    if (classified.kind === 'invalid') throw new PluginSelectorUsageError(selector);
    if (isGitPluginSelector(classified) && !/@(?:official|local)$/u.test(classified.selector)) {
      // A catalog selector keeps its `@store` meaning; a git address has none.
      if (classified.kind === 'github-shorthand' && classified.selector.includes('@')) {
        // `owner/repo@store` is not a git address form; fall through to the catalog.
      } else {
        return installPluginFromGit(host, classified, options);
      }
    }
  }
  const catalog = await host.store.catalog();
  const item = host.store.resolve(catalog, kind, selector);
  if (isBuiltIn(item)) {
    return options.json
      ? JSON.stringify({ ...toCliItem(item), changed: false }, null, 2)
      : `${WORD[kind]} ${item.name} is built in to Alran Code; there is nothing to install.`;
  }
  if (item.installed && !item.updateAvailable) {
    return options.json
      ? JSON.stringify({ ...toCliItem(item), changed: false }, null, 2)
      : `${WORD[kind]} ${itemSelector(item)} is already installed (${item.installedVersion ?? item.version ?? 'unknown version'}).`;
  }
  let result: Awaited<ReturnType<typeof installOne>>;
  try {
    result = await installOne(host, item, options.yes);
  } catch (error) {
    // An organization-provisioned Plugin that cannot be installed must not fail
    // silently: warn naming the Plugin and the reason, then re-throw untouched
    // (exit code and error are unchanged).
    if (kind === 'plugin' && isOrganizationProvisionedOrigin(item.origin)) {
      host.notify(`warning: Could not install Plugin ${item.name}@${item.origin}: ${failureReason(error)}`);
    }
    throw error;
  }
  const after = host.store.resolve(await host.store.catalog(), kind, `${item.name}@${item.origin}`);
  if (options.json) {
    return JSON.stringify({ ...toCliItem(after), changed: true, executes: result.executes, warnings: result.warnings }, null, 2);
  }
  const verb = result.updated ? 'Updated' : 'Installed';
  const version = after.installedVersion ? ` ${after.installedVersion}` : '';
  return [
    `${verb} ${WORD[kind]} ${itemSelector(after)}${version} — ${after.summary}.`,
    ...(kind === 'plugin' ? ['It is enabled; Alran loads its skills in new sessions and after /reload.'] : ['Alran picks it up in new sessions and after /reload.']),
    ...result.warnings.map((warning) => `warning: ${warning}`),
  ].join('\n');
}

export async function updateItems(
  host: StoreCliHost,
  kind: StoreEntryKind,
  options: { readonly selector?: string; readonly yes?: boolean; readonly json?: boolean },
): Promise<string> {
  const catalog = await host.store.catalog({ refresh: true });
  const targets = options.selector
    ? [host.store.resolve(catalog, kind, options.selector)]
    : ofKind(catalog, kind).filter((item) => item.installed && item.updateAvailable);
  const updated: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  for (const item of targets) {
    if (!item.installed) {
      failed.push(`${itemSelector(item)}: not installed`);
      continue;
    }
    if (!item.updateAvailable) {
      skipped.push(`${itemSelector(item)}: already current`);
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      await installOne(host, item, options.yes);
      updated.push(`${itemSelector(item)}: ${item.installedVersion ?? '?'} → ${item.version ?? '?'}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A named item fails loudly; a sweep carries on with the others.
      if (options.selector) throw error;
      failed.push(`${itemSelector(item)}: ${message}`);
    }
  }
  if (options.json) return JSON.stringify({ updated, skipped, failed }, null, 2);
  const lines = [
    ...updated.map((line) => `updated ${line}`),
    ...skipped.map((line) => `skipped ${line}`),
    ...failed.map((line) => `failed ${line}`),
  ];
  return lines.length ? lines.join('\n') : `All ${kind}s from stores are up to date.`;
}

export async function removeItem(
  host: StoreCliHost,
  kind: StoreEntryKind,
  selector: string,
  json?: boolean,
): Promise<string> {
  // Removing is about what is installed; no store is asked, so an unknown name is simply not installed.
  const catalog = await host.store.catalog({ offline: true });
  let item: StoreItem;
  try {
    item = host.store.resolve(catalog, kind, selector);
  } catch (error) {
    if (error instanceof StoreError && error.code === 'NOT_FOUND') {
      throw new StoreError('NOT_FOUND', `${WORD[kind]} ${selector} is not installed.`);
    }
    throw error;
  }
  if (isBuiltIn(item)) {
    throw new StoreError('INSTALL_FAILED', `${WORD[kind]} ${item.name} is built in to Alran Code and cannot be removed.`);
  }
  if (!item.installed) throw new StoreError('NOT_FOUND', `${WORD[kind]} ${itemSelector(item)} is not installed.`);
  const warnings = await host.store.remove(item);
  return json
    ? JSON.stringify({ ...toCliItem(item), installed: false, enabled: false, warnings }, null, 2)
    : [`Removed ${WORD[kind]} ${itemSelector(item)}.`, ...warnings.map((warning) => `warning: ${warning}`)].join('\n');
}

export async function listSources(host: StoreCliHost, dataDirectory: string, json?: boolean): Promise<string> {
  const sources = await host.store.sources.list();
  const rows = [
    ...sources.map((source) => ({ name: source.id, kind: 'store', location: source.url, builtin: source.builtin === true })),
    { name: 'local', kind: 'directory', location: `${dataDirectory}/plugins`, builtin: true },
  ];
  if (json) return JSON.stringify(rows, null, 2);
  return rows.map((row) => `${row.name}\t${row.kind}\t${row.location}`).join('\n');
}

export async function addSource(
  host: StoreCliHost,
  options: { readonly url: string; readonly name?: string; readonly json?: boolean },
): Promise<string> {
  const source = await host.store.sources.add({ url: options.url, ...(options.name ? { id: options.name } : {}) });
  // Read it once now so a wrong address is reported while the person is looking.
  const catalog = await host.store.catalog({ refresh: true });
  const status = catalog.sources.find((candidate) => candidate.source.id === source.id);
  if (options.json) {
    return JSON.stringify({ source, readable: Boolean(status?.index), ...(status?.error ? { error: status.error } : {}) }, null, 2);
  }
  const counts = status?.index
    ? `${status.index.plugins.length} plugins, ${status.index.skills.length} skills`
    : `not readable yet: ${status?.error ?? 'unknown error'}`;
  return `Added store "${source.id}" (${source.url}): ${counts}.`;
}

export async function removeSource(host: StoreCliHost, name: string, json?: boolean): Promise<string> {
  const source = await host.store.sources.remove(name);
  return json ? JSON.stringify({ removed: source }, null, 2) : `Removed store "${source.id}". Packages installed from it stay installed.`;
}

/**
 * The production git cloner for `alran plugin install <git-address>`. Runs `git` with an argv
 * array only — the classified address is a single argument, never shell text — into a fresh
 * temporary directory, reads the regular files (`.git` excluded), and removes the clone.
 * A `#<ref>` becomes `--branch <ref>`; the address itself is never interpolated anywhere.
 */
export function createGitPluginCloner(
  options: {
    readonly gitBinary?: string;
    readonly timeoutMs?: number;
    readonly maxFiles?: number;
    readonly maxFileBytes?: number;
  } = {},
): (classified: ClassifiedPluginSelector) => Promise<GitPluginClone> {
  const git = options.gitBinary ?? 'git';
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxFiles = options.maxFiles ?? 16_384;
  const maxFileBytes = options.maxFileBytes ?? 16 * 1024 * 1024;
  return async (classified) => {
    if (!classified.gitUrl) {
      throw new StoreError('INSTALL_FAILED', `Not a git address: ${JSON.stringify(classified.selector)}`);
    }
    const { mkdtemp, readdir, readFile, rm, stat } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { execFile } = await import('node:child_process');
    const run = (args: readonly string[], cwd?: string): Promise<string> =>
      new Promise((resolvePromise, rejectPromise) => {
        execFile(git, [...args], { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
          if (error) {
            const tail = String(stderr ?? '').trim().split('\n').slice(-3).join(' ');
            rejectPromise(new Error(tail ? `${error.message}: ${tail}` : error.message));
            return;
          }
          resolvePromise(String(stdout));
        });
      });
    const work = await mkdtemp(path.join(tmpdir(), 'alran-plugin-git-'));
    try {
      const target = path.join(work, 'repo');
      const args = ['clone', '--depth', '1'];
      if (classified.ref) args.push('--branch', classified.ref);
      args.push('--', classified.gitUrl, target);
      await run(args);
      let commit: string | undefined;
      try {
        commit = (await run(['rev-parse', 'HEAD'], target)).trim() || undefined;
      } catch {
        commit = undefined;
      }
      const files: { path: string; content: Buffer }[] = [];
      const walk = async (dir: string, prefix: string): Promise<void> => {
        const entries = await readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (prefix === '' && entry.name === '.git') continue;
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            // eslint-disable-next-line no-await-in-loop
            await walk(full, rel);
          } else if (entry.isFile()) {
            // eslint-disable-next-line no-await-in-loop
            const info = await stat(full);
            if (info.size > maxFileBytes) {
              throw new StoreError('INSTALL_FAILED', `${classified.gitUrl}: ${rel} is larger than the ${maxFileBytes}-byte limit.`);
            }
            if (files.length >= maxFiles) {
              throw new StoreError('INSTALL_FAILED', `${classified.gitUrl}: the repository holds more than ${maxFiles} files.`);
            }
            // eslint-disable-next-line no-await-in-loop
            files.push({ path: rel, content: await readFile(full) });
          }
          // Symlinks and other special files are never followed into the install.
        }
      };
      await walk(target, '');
      return { files, ...(commit ? { commit } : {}) };
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}

/** A host for a command line: questions on the terminal, notes on standard error. */
export function createTerminalHost(
  store: AlranStoreApplication,
  streams: {
    readonly stdin: NodeJS.ReadStream;
    readonly stderr: NodeJS.WriteStream;
    readonly stdout: NodeJS.WriteStream;
  } = { stdin: process.stdin, stderr: process.stderr, stdout: process.stdout },
  options: { readonly clonePluginFromGit?: StoreCliHost['clonePluginFromGit'] } = {},
): StoreCliHost {
  return {
    store,
    clonePluginFromGit: options.clonePluginFromGit ?? createGitPluginCloner(),
    width: streams.stdout.columns && streams.stdout.columns > 40 ? streams.stdout.columns : 100,
    notify: (text) => {
      streams.stderr.write(`${text}\n`);
    },
    confirm: async (question) => {
      if (!streams.stdin.isTTY || !streams.stderr.isTTY) return undefined;
      const { createInterface } = await import('node:readline');
      const reader = createInterface({ input: streams.stdin, output: streams.stderr });
      try {
        const answer = await new Promise<string>((resolve) => {
          reader.question(question, resolve);
        });
        return /^y(es)?$/iu.test(answer.trim());
      } finally {
        reader.close();
      }
    },
  };
}
