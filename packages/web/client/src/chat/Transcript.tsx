/**
 * The transcript, virtualized: only what is on screen is in the page, so tens of
 * thousands of entries scroll like ten. It follows new output while you are at
 * the bottom and stays put when you have scrolled up.
 */
import { useVirtualizer } from '@tanstack/react-virtual';
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';

import type { Entry } from '../../../src/shared/protocol.ts';
import { Markdown } from '../lib/markdown.tsx';
import { CopyButton, IconButton } from '../ui/components.tsx';
import { Icon } from '../ui/icons.tsx';
import { ToolCard } from './ToolCard.tsx';

export interface EntryActions {
  fork?: (entry: Entry) => void;
  retry?: (entry: Entry) => void;
}

interface RowProps {
  entry: Entry;
  open: boolean | undefined;
  onToggle: (id: string, open: boolean) => void;
  actions: EntryActions;
  streaming: boolean;
}

const Row = memo(function Row({ entry, open, onToggle, actions, streaming }: RowProps) {
  switch (entry.kind) {
    case 'user':
      return (
        <div className="msg msg--user">
          <div className="bubble">
            {entry.images?.map((image, index) => <img key={index} src={`data:${image.mimeType};base64,${image.data}`} alt="Attached" />)}
            {entry.text}
          </div>
          <div className="msg__actions">
            <CopyButton text={entry.text} label="Copy message" />
            {actions.retry && <IconButton icon="retry" label="Retry with another model" onClick={() => actions.retry!(entry)} />}
          </div>
        </div>
      );
    case 'assistant':
      return (
        <div className="msg msg--assistant">
          <Markdown text={entry.text} />
          {!streaming && (
            <div className="msg__actions">
              <CopyButton text={entry.text} label="Copy message" />
              {actions.fork && entry.messageId && <IconButton icon="fork" label="Fork from here" onClick={() => actions.fork!(entry)} />}
            </div>
          )}
        </div>
      );
    case 'thought':
      return (
        <div className="thought">
          <button type="button" aria-expanded={Boolean(open)} onClick={() => onToggle(entry.id, !open)}>
            <Icon name={open ? 'down' : 'chevron'} size={14} />
            {streaming ? 'Thinking…' : 'Thought'}
          </button>
          {open && <div className="thought__text">{entry.text}</div>}
        </div>
      );
    case 'tool':
      return <ToolCard entry={entry} open={open} onToggle={(next) => onToggle(entry.id, next)} />;
    case 'plan':
      return (
        <div className="plancard">
          <h3>Plan</h3>
          <Markdown text={entry.markdown} />
        </div>
      );
    case 'notice':
      return (
        <p className={entry.tone === 'error' ? 'notice notice--error' : 'notice'} {...(entry.tone === 'error' ? { role: 'alert' } : {})}>
          {entry.text}
        </p>
      );
  }
});

export function Transcript({ entries, running, actions, find, compact }: { entries: Entry[]; running: boolean; actions: EntryActions; find?: string; compact?: boolean }) {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const virtual = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 72,
    overscan: 6,
    getItemKey: (index) => entries[index]!.id,
    initialRect: { width: 800, height: 800 },
  });
  const total = virtual.getTotalSize();

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && stick.current) element.scrollTop = element.scrollHeight;
  }, [total, entries]);

  // Your own message is always scrolled to.
  const last = entries.at(-1);
  useEffect(() => {
    if (last?.kind === 'user') stick.current = true;
  }, [last?.id, last?.kind]);

  // Coming from a search: go to the first entry that has the words.
  const found = useRef('');
  useEffect(() => {
    if (!find || found.current === find || entries.length === 0) return;
    const needle = find.toLowerCase();
    const index = entries.findIndex((entry) => 'text' in entry && entry.text.toLowerCase().includes(needle));
    if (index < 0) return;
    found.current = find;
    stick.current = false;
    setAway(true);
    virtual.scrollToIndex(index, { align: 'start' });
  }, [find, entries, virtual]);

  const toggle = useRef((id: string, open: boolean) => setOpened((old) => ({ ...old, [id]: open }))).current;

  return (
    <div className="transcript-wrap">
      <div
        ref={scroller}
        className={compact ? 'transcript transcript--compact' : 'transcript'}
        tabIndex={0}
        role="log"
        aria-label="Conversation"
        onScroll={() => {
          const element = scroller.current!;
          const atEnd = element.scrollHeight - element.scrollTop - element.clientHeight < 60;
          stick.current = atEnd;
          if (away === atEnd) setAway(!atEnd);
        }}
      >
        <div className="transcript__space" style={{ height: total }}>
          {virtual.getVirtualItems().map((item) => {
            const entry = entries[item.index]!;
            return (
              <div key={item.key} data-index={item.index} ref={virtual.measureElement} className="transcript__row" style={{ transform: `translateY(${item.start}px)` }}>
                <Row entry={entry} open={opened[entry.id]} onToggle={toggle} actions={actions} streaming={running && item.index === entries.length - 1} />
              </div>
            );
          })}
        </div>
      </div>
      {away && (
        <button
          type="button"
          className="jump"
          onClick={() => {
            stick.current = true;
            setAway(false);
            virtual.scrollToIndex(entries.length - 1, { align: 'end' });
          }}
        >
          <Icon name="down" size={14} /> Latest
        </button>
      )}
    </div>
  );
}
