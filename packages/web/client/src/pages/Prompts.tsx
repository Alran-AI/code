import { useState } from 'react';

import type { SavedPrompt } from '../../../src/shared/protocol.ts';
import { del, enc, post, useResource } from '../lib/api.ts';
import { navigate } from '../lib/router.ts';
import { attempt, Button, Dialog, Empty, IconButton, Loaded, Page } from '../ui/components.tsx';

export function Prompts() {
  const prompts = useResource<SavedPrompt[]>('/api/prompts');
  const [editing, setEditing] = useState<Partial<SavedPrompt>>();
  return (
    <Page
      title="Prompts"
      actions={
        <Button variant="primary" icon="plus" onClick={() => setEditing({})}>
          New prompt
        </Button>
      }
    >
      <Loaded resource={prompts}>
        {(list) =>
          list.length === 0 ? (
            <Empty title="No saved prompts" icon="book">
              <p>Save the ones you type again and again.</p>
            </Empty>
          ) : (
            <ul className="rows card">
              {list.map((prompt) => (
                <li key={prompt.id}>
                  <span className="rows__main">
                    {prompt.title}
                    <small>{prompt.body}</small>
                  </span>
                  <Button onClick={() => navigate(`/new?prompt=${enc(prompt.body)}`)}>Use</Button>
                  <IconButton icon="edit" label={`Edit ${prompt.title}`} onClick={() => setEditing(prompt)} />
                  <IconButton
                    icon="trash"
                    label={`Delete ${prompt.title}`}
                    onClick={() =>
                      attempt(async () => {
                        await del(`/api/prompts/${enc(prompt.id)}`);
                        prompts.reload();
                      })
                    }
                  />
                </li>
              ))}
            </ul>
          )
        }
      </Loaded>
      {editing && (
        <Dialog title={editing.id ? 'Edit prompt' : 'New prompt'} onClose={() => setEditing(undefined)}>
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              attempt(async () => {
                await post('/api/prompts', { ...(editing.id ? { id: editing.id } : {}), title: data.get('title'), body: data.get('body') });
                setEditing(undefined);
                prompts.reload();
              });
            }}
          >
            <label>
              Title
              <input name="title" defaultValue={editing.title} required autoFocus />
            </label>
            <label>
              Prompt
              <textarea name="body" rows={8} defaultValue={editing.body} required />
            </label>
            <div className="form__actions">
              <button type="submit" className="btn btn--primary">
                Save
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </Page>
  );
}
