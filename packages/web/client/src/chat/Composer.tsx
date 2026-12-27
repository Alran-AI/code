import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import type { PromptAttachment, PromptBody, SessionState } from '../../../src/shared/protocol.ts';
import { api, enc } from '../lib/api.ts';
import { IconButton, toast } from '../ui/components.tsx';
import { Icon } from '../ui/icons.tsx';

const MAX_TOTAL = 20 * 1024 * 1024;
const drafts = new Map<string, string>();

function readFile(file: File): Promise<PromptAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve({
        name: file.name || 'pasted.png',
        mimeType: file.type || 'application/octet-stream',
        data: String(reader.result).split(',')[1] ?? '',
      });
    reader.onerror = () => reject(new Error(`${file.name} cannot be read.`));
    reader.readAsDataURL(file);
  });
}

interface Suggestion {
  value: string;
  label: string;
  detail?: string;
}

export function Composer({
  draftKey,
  cwd,
  commands = [],
  running = false,
  steerable = false,
  disabled,
  placeholder = 'Message Alran',
  initial,
  autoFocus,
  footer,
  onSend,
  onStop,
}: {
  draftKey: string;
  cwd: string;
  commands?: SessionState['commands'];
  running?: boolean;
  steerable?: boolean;
  disabled?: string;
  placeholder?: string;
  initial?: string;
  autoFocus?: boolean;
  footer?: ReactNode;
  onSend: (body: PromptBody) => Promise<unknown>;
  onStop?: () => void;
}) {
  const [text, setText] = useState(() => initial ?? drafts.get(draftKey) ?? '');
  const [files, setFiles] = useState<PromptAttachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'steer' | 'queue'>('steer');
  const [suggest, setSuggest] = useState<{ kind: '@' | '/'; query: string; items: Suggestion[]; at: number }>();
  const [dragging, setDragging] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const mentions = useRef(new Set<string>());

  useEffect(() => {
    drafts.set(draftKey, text);
  }, [draftKey, text]);
  useLayoutEffect(() => {
    const element = area.current!;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, 220)}px`;
  }, [text]);

  const look = (value: string, caret: number): void => {
    const before = value.slice(0, caret);
    const slash = /^\/([\w:.-]*)$/u.exec(before);
    const mention = /(?:^|\s)@([^\s@]*)$/u.exec(before);
    if (slash) {
      const items = commands
        .filter((command) => command.name.startsWith(slash[1]!))
        .slice(0, 12)
        .map((command) => ({ value: command.name, label: `/${command.name}`, detail: command.description }));
      setSuggest(items.length ? { kind: '/', query: slash[1]!, items, at: 0 } : undefined);
    } else if (mention && cwd) {
      const query = mention[1]!;
      setSuggest((old) => ({ kind: '@', query, items: old?.kind === '@' ? old.items : [], at: 0 }));
    } else setSuggest(undefined);
  };

  const query = suggest?.kind === '@' ? suggest.query : undefined;
  useEffect(() => {
    if (query === undefined) return;
    const controller = new AbortController();
    api<{ files: string[] }>(`/api/files?cwd=${enc(cwd)}&q=${enc(query)}`, { signal: controller.signal })
      .then(({ files: found }) =>
        setSuggest((old) => (old?.kind === '@' ? { ...old, items: found.slice(0, 12).map((file) => ({ value: file, label: file })), at: 0 } : old)),
      )
      .catch(() => undefined);
    return () => controller.abort();
  }, [query, cwd]);

  const pick = (item: Suggestion): void => {
    const element = area.current!;
    const caret = element.selectionStart;
    let before = text.slice(0, caret);
    if (suggest?.kind === '/') before = `/${item.value} `;
    else {
      before = `${before.slice(0, before.lastIndexOf('@'))}@${item.value} `;
      mentions.current.add(item.value);
    }
    setText(before + text.slice(caret));
    setSuggest(undefined);
    requestAnimationFrame(() => {
      element.focus();
      element.setSelectionRange(before.length, before.length);
    });
  };

  const add = async (list: Iterable<File>): Promise<void> => {
    try {
      const next = [...files, ...(await Promise.all([...list].map(readFile)))];
      if (next.reduce((sum, file) => sum + file.data.length * 0.75, 0) > MAX_TOTAL) {
        throw new Error('Attachments may be 20 MB together.');
      }
      setFiles(next);
    } catch (error) {
      toast((error as Error).message);
    }
  };

  const send = async (): Promise<void> => {
    if (busy || disabled || (!text.trim() && files.length === 0)) return;
    setBusy(true);
    try {
      const named = [...mentions.current].filter((file) => text.includes(`@${file}`));
      await onSend({
        text: text.trim(),
        ...(files.length ? { attachments: files } : {}),
        ...(named.length ? { mentions: named } : {}),
        mode: running ? mode : 'send',
      });
      setText('');
      setFiles([]);
      mentions.current.clear();
      drafts.delete(draftKey);
    } catch (error) {
      toast((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const listed = suggest?.items.length ? suggest : undefined;
  return (
    <div
      className={dragging ? 'composer composer--drop' : 'composer'}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        void add(event.dataTransfer.files);
      }}
    >
      {listed && (
        <ul className="suggest" role="listbox" aria-label={listed.kind === '@' ? 'Files' : 'Commands'} id="suggest">
          {listed.items.map((item, index) => (
            <li
              key={item.value}
              id={`s-${index}`}
              role="option"
              aria-selected={index === listed.at}
              onPointerDown={(event) => {
                event.preventDefault();
                pick(item);
              }}
            >
              <span>{item.label}</span>
              {item.detail && <small>{item.detail}</small>}
            </li>
          ))}
        </ul>
      )}
      {files.length > 0 && (
        <ul className="chips" aria-label="Attachments">
          {files.map((file, index) => (
            <li key={index} className="chip">
              <Icon name="file" size={14} />
              {file.name}
              <IconButton icon="close" label={`Remove ${file.name}`} size={12} onClick={() => setFiles(files.filter((_, at) => at !== index))} />
            </li>
          ))}
        </ul>
      )}
      <textarea
        ref={area}
        rows={1}
        value={text}
        autoFocus={autoFocus}
        placeholder={disabled ?? (running ? (mode === 'steer' ? 'Steer the running turn' : 'Queue for when it is done') : placeholder)}
        disabled={Boolean(disabled)}
        aria-label="Message"
        aria-controls={listed ? 'suggest' : undefined}
        aria-activedescendant={listed ? `s-${listed.at}` : undefined}
        onChange={(event) => {
          setText(event.target.value);
          look(event.target.value, event.target.selectionStart);
        }}
        onBlur={() => setSuggest(undefined)}
        onPaste={(event) => {
          if (event.clipboardData.files.length) {
            event.preventDefault();
            void add(event.clipboardData.files);
          }
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (listed) {
            const move = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
            const chosen = listed.items[listed.at]!;
            if (move) {
              event.preventDefault();
              setSuggest({ ...listed, at: (listed.at + move + listed.items.length) % listed.items.length });
              return;
            }
            if (event.key === 'Tab' || (event.key === 'Enter' && !(listed.kind === '/' && chosen.value === listed.query))) {
              event.preventDefault();
              pick(chosen);
              return;
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              setSuggest(undefined);
              return;
            }
          }
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            void send();
          } else if (event.key === 'Escape' && running && steerable) onStop?.();
        }}
      />
      <div className="composer__bar">
        <IconButton icon="attach" label="Attach files or images" onClick={() => picker.current?.click()} disabled={Boolean(disabled)} />
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            void add(event.target.files ?? []);
            event.target.value = '';
          }}
        />
        <div className="composer__footer">{footer}</div>
        {running && steerable && (
          <select value={mode} onChange={(event) => setMode(event.target.value as 'steer' | 'queue')} aria-label="While it is running">
            <option value="steer">Steer now</option>
            <option value="queue">Queue next</option>
          </select>
        )}
        {running && steerable && (
          <button type="button" className="send send--stop" onClick={onStop} aria-label="Stop" title="Stop (Esc)">
            <Icon name="stop" />
          </button>
        )}
        <button type="button" className="send" onClick={() => void send()} disabled={busy || Boolean(disabled) || (!text.trim() && !files.length)} aria-label="Send" title="Send">
          {busy ? <span className="spinner spinner--small" /> : <Icon name="send" />}
        </button>
      </div>
    </div>
  );
}
