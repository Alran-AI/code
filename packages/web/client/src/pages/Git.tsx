import { useState } from 'react';

import type { Bootstrap, GitStatus } from '../../../src/shared/protocol.ts';
import { enc, useResource } from '../lib/api.ts';
import { ago, shortPath } from '../lib/format.ts';
import { Code } from '../lib/markdown.tsx';
import { navigate, useLocation } from '../lib/router.ts';
import { Patch } from '../chat/DiffView.tsx';
import { Empty, Loaded, Page } from '../ui/components.tsx';

type Shown = { kind: 'change' | 'file'; path: string } | { kind: 'commit'; hash: string };

function Viewer({ cwd, shown }: { cwd: string; shown: Shown }) {
  const url =
    shown.kind === 'file'
      ? `/api/file?cwd=${enc(cwd)}&path=${enc(shown.path)}`
      : `/api/git/diff?cwd=${enc(cwd)}&${shown.kind === 'commit' ? `commit=${enc(shown.hash)}` : `path=${enc(shown.path)}`}`;
  const resource = useResource<{ content?: string; diff?: string }>(url);
  return (
    <Loaded resource={resource}>
      {(data) =>
        shown.kind === 'file' ? (
          <Code code={data.content ?? ''} language={extension(shown.path)} />
        ) : data.diff ? (
          <Patch patch={data.diff} />
        ) : (
          <p className="hint">No differences.</p>
        )
      }
    </Loaded>
  );
}

const extension = (path: string): string => {
  const end = path.split('.').at(-1) ?? '';
  return { ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', py: 'python', rs: 'rust', sh: 'bash', md: 'markdown', yml: 'yaml', html: 'xml' }[end] ?? end;
};

export function Git({ bootstrap }: { bootstrap: Bootstrap }) {
  const { query } = useLocation();
  const cwd = query.get('cwd') ?? bootstrap.projects.at(-1) ?? '';
  const git = useResource<{ status: GitStatus | null }>(cwd ? `/api/git?cwd=${enc(cwd)}` : undefined, 10_000);
  const [shown, setShown] = useState<Shown>();
  const [needle, setNeedle] = useState('');
  const files = useResource<{ files: string[] }>(cwd ? `/api/files?cwd=${enc(cwd)}&q=${enc(needle)}` : undefined);

  if (!cwd) {
    return (
      <Page title="Git">
        <Empty title="No project yet" icon="branch">
          <p>Projects appear here once they have a session or a run.</p>
        </Empty>
      </Page>
    );
  }
  return (
    <Page
      title="Git"
      actions={
        <select
          value={cwd}
          aria-label="Project"
          onChange={(event) => {
            setShown(undefined);
            navigate(`/git?cwd=${enc(event.target.value)}`);
          }}
        >
          {[...new Set([cwd, ...bootstrap.projects])].map((project) => (
            <option key={project} value={project}>
              {shortPath(project, bootstrap.home)}
            </option>
          ))}
        </select>
      }
    >
      <div className="split">
        <div className="split__list">
          <Loaded resource={git}>
            {({ status }) =>
              !status ? (
                <p className="hint">This folder is not a git repository. Its files are listed below.</p>
              ) : (
                <>
                  <p>
                    Branch <code>{status.branch}</code>
                  </p>
                  <h2>Changed files</h2>
                  {status.files.length === 0 && <p className="hint">The working tree is clean.</p>}
                  <ul className="picklist">
                    {status.files.map((file) => (
                      <li key={file.path}>
                        <button type="button" aria-pressed={shown?.kind === 'change' && shown.path === file.path} onClick={() => setShown({ kind: 'change', path: file.path })}>
                          <span className="mono">{file.status}</span> {file.path}
                        </button>
                      </li>
                    ))}
                  </ul>
                  <h2>Commits</h2>
                  <ul className="picklist">
                    {status.commits.map((commit) => (
                      <li key={commit.hash}>
                        <button type="button" aria-pressed={shown?.kind === 'commit' && shown.hash === commit.hash} onClick={() => setShown({ kind: 'commit', hash: commit.hash })}>
                          <span className="mono">{commit.hash.slice(0, 7)}</span> {commit.subject}
                          <small>
                            {commit.author} · {ago(commit.at)}
                          </small>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )
            }
          </Loaded>
          <h2>Files</h2>
          <input type="search" value={needle} onChange={(event) => setNeedle(event.target.value)} placeholder="Find a file" aria-label="Find a file" />
          <ul className="picklist">
            {files.data?.files.map((file) => (
              <li key={file}>
                <button type="button" aria-pressed={shown?.kind === 'file' && shown.path === file} onClick={() => setShown({ kind: 'file', path: file })}>
                  {file}
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div className="split__view">{shown ? <Viewer cwd={cwd} shown={shown} /> : <Empty title="Choose a file or commit" icon="file" />}</div>
      </div>
    </Page>
  );
}
