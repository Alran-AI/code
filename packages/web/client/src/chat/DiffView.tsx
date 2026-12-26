import { memo, useMemo, useState } from 'react';

import { diffLines, parsePatch, type DiffLine } from '../lib/diff.ts';

const SHOWN = 600;
const MARK = { add: '+', del: '−', same: ' ', meta: ' ' } as const;

function Lines({ lines, label }: { lines: DiffLine[]; label: string }) {
  const [all, setAll] = useState(false);
  const shown = all ? lines : lines.slice(0, SHOWN);
  return (
    <>
      <pre className="diff" tabIndex={0} aria-label={label}>
        {shown.map((line, index) => (
          <div key={index} className={`diff__line diff__line--${line.type}`}>
            <span aria-hidden="true">{MARK[line.type]}</span>
            {line.text || ' '}
          </div>
        ))}
      </pre>
      {shown.length < lines.length && (
        <button type="button" className="linkbtn" onClick={() => setAll(true)}>
          Show all {lines.length} lines
        </button>
      )}
    </>
  );
}

export const FileDiff = memo(function FileDiff({ path, oldText, newText }: { path: string; oldText?: string; newText: string }) {
  const lines = useMemo(() => diffLines(oldText ?? '', newText), [oldText, newText]);
  const added = lines.filter((line) => line.type === 'add').length;
  const removed = lines.filter((line) => line.type === 'del').length;
  return (
    <div className="filediff">
      <div className="filediff__head">
        <span>{path}</span>
        <span className="diff-add">+{added}</span>
        <span className="diff-del">−{removed}</span>
      </div>
      <Lines lines={lines} label={`Changes to ${path}`} />
    </div>
  );
});

export function Patch({ patch }: { patch: string }) {
  const lines = useMemo(() => parsePatch(patch), [patch]);
  return <Lines lines={lines} label="Changes" />;
}
