/** What a session waits for from you: permissions and questions. */
import { useState } from 'react';

import type { PermissionRequest, QuestionRequest } from '../../../src/shared/protocol.ts';
import { enc, post } from '../lib/api.ts';
import { attempt, Button } from '../ui/components.tsx';
import { toolSummary } from './ToolCard.tsx';

export function Permission({ request }: { request: PermissionRequest }) {
  const [sent, setSent] = useState(false);
  const answer = (optionId: string): void => {
    setSent(true);
    attempt(async () => {
      try {
        await post(`/api/sessions/${enc(request.sessionId)}/permissions/${enc(request.id)}`, { optionId });
      } catch (error) {
        setSent(false);
        throw error;
      }
    });
  };
  return (
    <section className="request" aria-label="Permission request">
      <h3>Allow this?</h3>
      <p>{request.title}</p>
      {request.input !== undefined && <pre tabIndex={0}>{toolSummary(request.input)}</pre>}
      <div className="request__actions">
        {request.options.map((option) => (
          <Button key={option.id} disabled={sent} variant={option.kind === 'allow_once' ? 'primary' : 'default'} onClick={() => answer(option.id)}>
            {option.name}
          </Button>
        ))}
      </div>
    </section>
  );
}

export function Question({ request }: { request: QuestionRequest }) {
  const [sent, setSent] = useState(false);
  const send = (content: Record<string, string | string[]> | undefined): void => {
    setSent(true);
    attempt(async () => {
      try {
        await post(`/api/sessions/${enc(request.sessionId)}/questions/${enc(request.id)}`, content ? { content } : {});
      } catch (error) {
        setSent(false);
        throw error;
      }
    });
  };
  // A question with options and a free text field: the second belongs to the first.
  return (
    <form
      className="request"
      aria-label="Question"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const content: Record<string, string | string[]> = {};
        for (const field of request.fields) {
          const values = data.getAll(field.id).map(String).filter(Boolean);
          if (values.length) content[field.id] = field.type === 'multi' ? values : values[0]!;
        }
        send(content);
      }}
    >
      <h3>{request.message}</h3>
      {request.fields.map((field) => (
        <fieldset key={field.id}>
          <legend>{field.title}</legend>
          {field.description && <p className="hint">{field.description}</p>}
          {field.type === 'text' ? (
            <input name={field.id} aria-label={field.title} required={field.required} />
          ) : (
            field.options.map((option) => (
              <label key={option.value} className="choice">
                <input type={field.type === 'multi' ? 'checkbox' : 'radio'} name={field.id} value={option.value} required={field.required && field.type === 'choice'} />
                <span>
                  {option.label}
                  {option.description && <small>{option.description}</small>}
                </span>
              </label>
            ))
          )}
        </fieldset>
      ))}
      <div className="request__actions">
        <button type="submit" className="btn btn--primary" disabled={sent}>
          Answer
        </button>
        <Button disabled={sent} onClick={() => send(undefined)}>
          Skip
        </Button>
      </div>
    </form>
  );
}
