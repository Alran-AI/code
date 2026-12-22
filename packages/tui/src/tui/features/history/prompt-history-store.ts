import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** As many as the editor keeps. */
const MAX_ENTRIES = 100;
/** A prompt beyond this is a pasted document, not something to recall. */
const MAX_ENTRY_CHARS = 20_000;

function historyFile(dataDir: string): string {
  return path.join(dataDir, 'tui', 'prompt-history.json');
}

/** Prompts of earlier runs, oldest first. A missing or damaged file is an empty history. */
export function readPromptHistory(dataDir: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(historyFile(dataDir), 'utf8'));
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string').slice(-MAX_ENTRIES)
      : [];
  } catch {
    return [];
  }
}

/** Keeps a prompt for later runs. Never fails the caller: recall is a convenience. */
export function appendPromptHistory(dataDir: string, text: string): void {
  const entry = text.trim();
  if (!entry || entry.length > MAX_ENTRY_CHARS) return;
  try {
    // Read again each time, so terminals running side by side do not erase each other.
    const entries = readPromptHistory(dataDir).filter((earlier) => earlier !== entry);
    entries.push(entry);
    const file = historyFile(dataDir);
    mkdirSync(path.dirname(file), { recursive: true });
    const draft = `${file}.${process.pid}.tmp`;
    writeFileSync(draft, JSON.stringify(entries.slice(-MAX_ENTRIES)), { mode: 0o600 });
    renameSync(draft, file);
  } catch {
    // A read-only or full disk loses recall, not the prompt being sent.
  }
}
