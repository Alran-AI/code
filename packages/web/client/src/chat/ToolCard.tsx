import { memo, useState } from 'react';

import type { ToolEntry } from '../../../src/shared/protocol.ts';
import { duration } from '../lib/format.ts';
import { Elapsed } from '../ui/components.tsx';
import { Icon, type IconName } from '../ui/icons.tsx';
import { FileDiff } from './DiffView.tsx';

const ICONS: Record<string, IconName> = { execute: 'terminal', read: 'file', edit: 'edit', search: 'search', fetch: 'globe' };

export function toolSummary(input: unknown): string {
  if (typeof input === 'string') return input;
  const args = (input ?? {}) as Record<string, unknown>;
  if (Array.isArray(args.todos)) return `${args.todos.length} ${args.todos.length === 1 ? 'item' : 'items'}`;
  const question = Array.isArray(args.steps) ? (args.steps[0] as { question?: unknown } | undefined)?.question : undefined;
  if (typeof question === 'string') return question;
  for (const key of ['command', 'path', 'file_path', 'filePath', 'pattern', 'query', 'url', 'description', 'name']) {
    if (typeof args[key] === 'string') return args[key];
  }
  const text = JSON.stringify(args);
  return text === '{}' ? '' : text;
}

export const ToolCard = memo(function ToolCard({ entry, open, onToggle }: { entry: ToolEntry; open: boolean | undefined; onToggle: (open: boolean) => void }) {
  const failed = entry.status === 'failed';
  const busy = entry.status === 'running' || entry.status === 'pending';
  const [allOutput, setAllOutput] = useState(false);
  // Failed calls are never folded; file changes show their diff until closed.
  const expanded = failed || (open ?? Boolean(entry.diffs));
  const command = (entry.input as { command?: unknown } | undefined)?.command;
  const output = entry.output ?? '';
  const long = output.length > 4000;
  return (
    <div className={`tool tool--${entry.status}`}>
      <button type="button" className="tool__head" aria-expanded={expanded} disabled={failed} onClick={() => onToggle(!expanded)}>
        <Icon name={ICONS[entry.toolKind] ?? 'tool'} />
        <span className="tool__name">{entry.name}</span>
        <span className="tool__summary">{toolSummary(entry.input)}</span>
        <span className="tool__meta">
          {entry.exitCode !== undefined && <span className={entry.exitCode ? 'tool__exit tool__exit--bad' : 'tool__exit'}>exit {entry.exitCode}</span>}
          {entry.durationMs !== undefined && <span>{duration(entry.durationMs)}</span>}
          {busy && entry.at && entry.durationMs === undefined && <Elapsed since={entry.at} render={duration} />}
          {busy ? <span className="spinner spinner--small" role="img" aria-label="Running" /> : failed ? <span className="tool__state">Failed</span> : <Icon name="check" size={14} />}
          {!failed && <Icon name={expanded ? 'down' : 'chevron'} size={14} />}
        </span>
      </button>
      {expanded && (
        <div className="tool__body">
          {typeof command === 'string' && (
            <pre className="tool__command" tabIndex={0}>
              $ {command}
            </pre>
          )}
          {entry.diffs?.map((diff, index) => <FileDiff key={index} path={diff.path} newText={diff.newText} {...(diff.oldText === undefined ? {} : { oldText: diff.oldText })} />)}
          {typeof command !== 'string' && !entry.diffs && entry.input !== undefined && (
            <pre className="tool__command" tabIndex={0}>
              {typeof entry.input === 'string' ? entry.input : JSON.stringify(entry.input, null, 2)}
            </pre>
          )}
          {output && (!entry.diffs || failed) && (
            <pre className="tool__output" tabIndex={0}>
              {long && !allOutput ? `…${output.slice(-4000)}` : output}
            </pre>
          )}
          {long && !allOutput && (!entry.diffs || failed) && (
            <button type="button" className="linkbtn" onClick={() => setAllOutput(true)}>
              Show the whole output
            </button>
          )}
        </div>
      )}
    </div>
  );
});
