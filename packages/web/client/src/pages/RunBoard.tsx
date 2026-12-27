import { useState } from 'react';

import type { RunCommand, RunDetail } from '../../../src/shared/protocol.ts';
import { enc, post, useResource } from '../lib/api.ts';
import { count, duration, money } from '../lib/format.ts';
import { runsVersion } from '../lib/live.ts';
import { Markdown } from '../lib/markdown.tsx';
import { follow } from '../lib/router.ts';
import { useStore } from '../lib/store.ts';
import { Patch } from '../chat/DiffView.tsx';
import { Button, Dialog, Elapsed, Loaded, Loading, Page, toast } from '../ui/components.tsx';
import { Progress, RunStatus } from './Runs.tsx';

type Tab = 'board' | 'log' | 'report' | 'result';

function Result({ run }: { run: RunDetail }) {
  const diff = useResource<{ diff: string }>(run.result ? `/api/runs/${enc(run.runId)}/diff` : undefined);
  if (!run.result) return <p className="hint">There is no result branch yet. It appears when something is proven.</p>;
  return (
    <>
      <p>
        Branch <code>{run.result.branch}</code> at <code>{run.result.commit.slice(0, 12)}</code>. Your own branch is untouched.
      </p>
      {run.result.error && <p className="banner banner--error">{run.result.error}</p>}
      <Loaded resource={diff} label="Loading the diff">
        {({ diff: patch }) => (patch ? <Patch patch={patch} /> : <p className="hint">The branch changes nothing.</p>)}
      </Loaded>
    </>
  );
}

function Board({ run }: { run: RunDetail }) {
  return (
    <div className="board">
      {run.you.length > 0 && (
        <section className="card card--wide card--you">
          <h2>For you</h2>
          {run.you.map((line, index) => <p key={index}>{line}</p>)}
        </section>
      )}
      <section className="card">
        <h2>Now</h2>
        {run.steps.length === 0 && run.now.map((line, index) => <p key={index}>{line}</p>)}
        <ul className="rows">
          {run.steps.map((step) => (
            <li key={step.key}>
              <span className="spinner spinner--small" aria-hidden="true" />
              <span className="rows__main">
                {step.label}
                <small>{step.model ? `${step.role} · ${step.model}` : 'no model'}</small>
              </span>
              <span className="mono">
                <Elapsed since={step.startedAt} render={duration} />
              </span>
              {step.stuck && <span className="badge badge--stuck">stuck</span>}
            </li>
          ))}
        </ul>
        {run.next.length > 0 && (
          <>
            <h3>Next</h3>
            <ul>{run.next.slice(0, 6).map((line, index) => <li key={index}>{line}</li>)}</ul>
          </>
        )}
      </section>
      <section className="card">
        <h2>Criteria</h2>
        {run.criteria.length === 0 && <p className="hint">They are being written down.</p>}
        <ul className="rows">
          {run.criteria.map((criterion) => (
            <li key={criterion.id}>
              <span className={`badge badge--${criterion.state}`}>{criterion.state}</span>
              <span className="rows__main">
                {criterion.text}
                <small>
                  {criterion.id} · {criterion.priority} · proof: {criterion.proof}
                </small>
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section className="card">
        <h2>Parts</h2>
        {run.parts.length === 0 && <p className="hint">There is no plan yet.</p>}
        <ul className="rows">
          {run.parts.map((part) => (
            <li key={part.id}>
              <span className={`badge badge--${part.state}`}>{part.state}</span>
              <span className="rows__main">
                {part.goal}
                <small>
                  {part.id}
                  {part.attempts ? ` · ${part.attempts} attempt${part.attempts === 1 ? '' : 's'}` : ''}
                  {part.reason ? ` · ${part.reason}` : ''}
                </small>
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section className="card">
        <h2>Checks</h2>
        {run.proof.map((line, index) => <p key={index} className="hint">{line}</p>)}
        <ul className="rows">
          {run.checks.map((check) => (
            <li key={check.id}>
              <span className={`badge badge--${check.passing ? 'checked' : 'open'}`}>{check.passing ? 'passes' : 'open'}</span>
              <span className="rows__main">
                <code>{check.command}</code>
                <small>{check.criterion}</small>
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section className="card card--wide">
        <h2>Tokens and cost per role</h2>
        {run.costs.length === 0 ? (
          <p className="hint">No model has answered yet.</p>
        ) : (
          <div className="table-scroll" tabIndex={0}>
            <table className="table">
              <thead>
                <tr>
                  <th>Role</th>
                  <th>Model</th>
                  <th className="num">Cost</th>
                  <th className="num">Tokens</th>
                  <th className="num">Requests</th>
                </tr>
              </thead>
              <tbody>
                {run.costs.map((cost) => (
                  <tr key={`${cost.role} ${cost.model}`}>
                    <td>{cost.role}</td>
                    <td>{cost.model}</td>
                    <td className="num">{money(cost.usd)}</td>
                    <td className="num">{count(cost.tokens)}</td>
                    <td className="num">{cost.requests}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {run.asks.length > 0 && (
        <section className="card card--wide">
          <h2>Questions you asked</h2>
          {run.asks.map((ask, index) => (
            <div key={index}>
              <p>
                <strong>{ask.question}</strong>
              </p>
              {ask.answer ? <Markdown text={ask.answer} /> : <p className="hint">Waiting for the answer…</p>}
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

export function RunBoard({ id }: { id: string }) {
  const version = useStore(runsVersion);
  const run = useResource<RunDetail>(`/api/runs/${enc(id)}`, 3000, version);
  const [tab, setTab] = useState<Tab>('board');
  const [talk, setTalk] = useState<'ask' | 'steer'>();
  const [verified, setVerified] = useState<string[] | 'working'>();

  const command = (name: RunCommand, body: object = {}): Promise<{ answer?: string; verify?: string[] } | undefined> =>
    post<{ answer?: string; verify?: string[] }>(`/api/runs/${enc(id)}/${name}`, body)
      .then((result) => {
        run.reload();
        return result;
      })
      .catch((error: Error) => {
        toast(error.message);
        return undefined;
      });

  return (
    <Page
      title={run.data?.title ?? 'Run'}
      actions={
        <a href="/runs" onClick={follow}>
          All runs
        </a>
      }
    >
      <Loaded resource={run} label="Loading the run">
        {(data) => {
          const over = ['succeeded', 'partial', 'blocked', 'stopped'].includes(data.status);
          return (
            <>
              <div className="runhead">
                <RunStatus status={data.status} stuck={data.stuck} />
                <Progress proven={data.proven} total={data.total} />
                <span>
                  {money(data.usd)}
                  {data.limitUsd === null ? '' : ` of ${money(data.limitUsd)}`}
                </span>
                <span>{duration(data.elapsedMs)}</span>
                <span className="mono">{data.runId}</span>
              </div>
              <p className="rungoal">{data.goal}</p>
              <div className="toolbar" role="group" aria-label="Control the run">
                <Button onClick={() => setTalk('ask')}>Ask</Button>
                <Button onClick={() => setTalk('steer')}>Steer</Button>
                {!over && data.status !== 'paused' && data.status !== 'left' && (
                  <Button icon="pause" onClick={() => void command('pause')}>
                    Pause
                  </Button>
                )}
                {data.status !== 'succeeded' && data.status !== 'running' && (
                  <Button icon="play" onClick={() => void command('resume')}>
                    Resume
                  </Button>
                )}
                {!over && (
                  <Button variant="danger" icon="stop" onClick={() => void command('stop')}>
                    Stop
                  </Button>
                )}
                {data.result && (
                  <Button
                    icon="check"
                    disabled={verified === 'working'}
                    onClick={() => {
                      setVerified('working');
                      void command('verify').then((result) => setVerified(result?.verify));
                    }}
                  >
                    Verify
                  </Button>
                )}
              </div>
              {data.questions.length > 0 && data.status !== 'stopped' && (
                <form
                  className="request"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const answers = Object.fromEntries([...new FormData(event.currentTarget)].map(([key, value]) => [key, String(value)]));
                    void command('answer', { answers });
                  }}
                >
                  <h3>The run has questions before it starts</h3>
                  {data.questions.map((question) => (
                    <label key={question.id}>
                      {question.question}
                      <input name={question.id} defaultValue={question.preset} list={`options-${question.id}`} />
                      <datalist id={`options-${question.id}`}>
                        {question.options.map((option) => <option key={option} value={option} />)}
                      </datalist>
                    </label>
                  ))}
                  <div className="request__actions">
                    <button type="submit" className="btn btn--primary">
                      Answer
                    </button>
                  </div>
                </form>
              )}
              {verified === 'working' && <Loading label="Repeating the proof on a clean copy" />}
              {Array.isArray(verified) && (
                <pre className="tool__output" tabIndex={0}>
                  {verified.join('\n')}
                </pre>
              )}
              <div className="tabs" role="tablist" aria-label="Run views">
                {(['board', 'log', 'report', 'result'] as const).map((name) => (
                  <button key={name} type="button" role="tab" aria-selected={tab === name} onClick={() => setTab(name)}>
                    {{ board: 'Board', log: 'Live log', report: 'Report', result: 'Result and diff' }[name]}
                  </button>
                ))}
              </div>
              {tab === 'board' && <Board run={data} />}
              {tab === 'log' && (
                <pre className="log" tabIndex={0} aria-label="Run log">
                  {data.log.join('\n') || 'Nothing has happened yet.'}
                </pre>
              )}
              {tab === 'report' && <Markdown text={data.report} />}
              {tab === 'result' && <Result run={data} />}
            </>
          );
        }}
      </Loaded>
      {talk && (
        <Dialog title={talk === 'ask' ? 'Ask about the run' : 'Steer the run'} onClose={() => setTalk(undefined)}>
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              const text = new FormData(event.currentTarget).get('text') as string;
              const name = talk;
              setTalk(undefined);
              if (name === 'ask') toast('Asked. The answer appears on the board.');
              void command(name, { text });
            }}
          >
            <label>
              {talk === 'ask' ? 'Question' : 'What to add or change'}
              <textarea name="text" rows={4} required autoFocus />
            </label>
            <p className="hint">{talk === 'ask' ? 'A model reads the log of the run; the work goes on.' : 'The run takes it in while it works.'}</p>
            <div className="form__actions">
              <button type="submit" className="btn btn--primary">
                Send
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </Page>
  );
}
