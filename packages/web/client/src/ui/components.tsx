import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';

import type { SessionStatus } from '../../../src/shared/protocol.ts';
import { Icon, type IconName } from './icons.tsx';

export function Button({
  variant = 'default',
  icon,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'default' | 'primary' | 'danger' | 'ghost'; icon?: IconName }) {
  return (
    <button type="button" {...rest} className={`btn btn--${variant} ${rest.className ?? ''}`}>
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}

export function IconButton({
  icon,
  label,
  size,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string; size?: number }) {
  return (
    <button type="button" {...rest} className={`iconbtn ${rest.className ?? ''}`} aria-label={label} title={label}>
      <Icon name={icon} {...(size ? { size } : {})} />
    </button>
  );
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <IconButton
      icon={copied ? 'check' : 'copy'}
      label={copied ? 'Copied' : label}
      onClick={() => {
        const done = (): void => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        };
        // The clipboard API is missing on plain http from another machine.
        if (navigator.clipboard) void navigator.clipboard.writeText(text).then(done);
        else {
          const area = document.body.appendChild(document.createElement('textarea'));
          area.value = text;
          area.select();
          document.execCommand('copy');
          area.remove();
          done();
        }
      }}
    />
  );
}

export interface MenuItem {
  label: string;
  icon?: IconName;
  danger?: boolean;
  onSelect: () => void;
}

/** A menu that the keyboard can walk: arrows, Home, End, Escape. */
export function Menu({ label, items, icon = 'more' }: { label: string; items: MenuItem[]; icon?: IconName }) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState({ x: 0, y: 0 });
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    list.current?.querySelector('button')?.focus();
    const outside = (event: Event): void => {
      if (!list.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const away = (): void => setOpen(false);
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', away);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', away);
    };
  }, [open]);

  const toggle = (): void => {
    const rect = button.current!.getBoundingClientRect();
    const height = items.length * 34 + 10;
    setAt({
      x: Math.max(8, Math.min(rect.right - 200, window.innerWidth - 208)),
      y: rect.bottom + height > window.innerHeight ? rect.top - height : rect.bottom + 4,
    });
    setOpen((value) => !value);
  };

  return (
    <>
      <button ref={button} type="button" className="iconbtn menu__button" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={toggle}>
        <Icon name={icon} />
      </button>
      {open && (
        <div
          ref={list}
          id={id}
          role="menu"
          className="menu"
          style={{ left: at.x, top: at.y }}
          onKeyDown={(event) => {
            const all = [...list.current!.querySelectorAll('button')];
            const index = all.indexOf(document.activeElement as HTMLButtonElement);
            const move = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: all.length - 1 }[event.key];
            if (move !== undefined) {
              event.preventDefault();
              all[(move + all.length) % all.length]?.focus();
            } else if (event.key === 'Escape' || event.key === 'Tab') {
              event.stopPropagation();
              setOpen(false);
              button.current?.focus();
            }
          }}
        >
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              className={item.danger ? 'menu__item menu__item--danger' : 'menu__item'}
              onClick={() => {
                setOpen(false);
                button.current?.focus();
                item.onSelect();
              }}
            >
              {item.icon && <Icon name={item.icon} />}
              {item.label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

/** A modal dialog of the browser: it keeps the focus and closes with Escape. */
export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    // `showModal` focuses the close button, which would swallow what is typed next.
    // React's `autoFocus` runs before the dialog is open, so the first field is focused here.
    ref.current?.querySelector<HTMLElement>('input:not([type="hidden"]), textarea, select')?.focus();
    return () => before?.focus?.();
  }, []);
  return (
    <dialog
      ref={ref}
      className={wide ? 'dialog dialog--wide' : 'dialog'}
      aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => event.target === ref.current && onClose()}
    >
      <div className="dialog__body">
        <header className="dialog__head">
          <h2 id={id}>{title}</h2>
          <IconButton icon="close" label="Close" onClick={onClose} />
        </header>
        {children}
      </div>
    </dialog>
  );
}

export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="state" role="status">
      <span className="spinner" aria-hidden="true" />
      <p>{label}…</p>
    </div>
  );
}

export function Empty({ title, children, icon }: { title: string; children?: ReactNode; icon?: IconName }) {
  return (
    <div className="state">
      {icon && <Icon name={icon} size={28} />}
      <h2>{title}</h2>
      {children}
    </div>
  );
}

export function Failure({ error, retry }: { error: string; retry?: () => void }) {
  return (
    <div className="state state--error" role="alert">
      <Icon name="alert" size={28} />
      <p>{error}</p>
      {retry && (
        <Button icon="retry" onClick={retry}>
          Try again
        </Button>
      )}
    </div>
  );
}

/** Loading, error, empty or the content: every screen resolves to one of them. */
export function Loaded<T>({
  resource,
  children,
  label,
}: {
  resource: { data: T | undefined; error: string | undefined; reload: () => void };
  children: (data: T) => ReactNode;
  label?: string;
}) {
  if (resource.data !== undefined) {
    return (
      <>
        {resource.error && (
          <p className="banner banner--error" role="alert">
            {resource.error}
          </p>
        )}
        {children(resource.data)}
      </>
    );
  }
  if (resource.error) return <Failure error={resource.error} retry={resource.reload} />;
  return <Loading {...(label ? { label } : {})} />;
}

export function Page({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  useEffect(() => {
    document.title = `${title} · Alran`;
  }, [title]);
  return (
    <div className="page">
      <header className="page__head">
        <h1>{title}</h1>
        <div className="page__actions">{actions}</div>
      </header>
      <div className="page__body">{children}</div>
    </div>
  );
}

const STATUS: Record<SessionStatus, string> = {
  idle: 'Not started',
  running: 'Running',
  'needs-you': 'Needs you',
  done: 'Done',
  failed: 'Failed',
};

export function StatusDot({ status }: { status: SessionStatus }) {
  return <span className={`dot dot--${status}`} role="img" aria-label={STATUS[status]} title={STATUS[status]} />;
}

export function Elapsed({ since, render }: { since: number; render: (ms: number) => ReactNode }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <>{render(Math.max(0, now - since))}</>;
}

let report = (_message: string): void => undefined;
export const toast = (message: string): void => report(message);

/** Short messages, mostly: why something did not work. */
export function Toasts() {
  const [items, setItems] = useState<{ id: number; text: string }[]>([]);
  useEffect(() => {
    let next = 0;
    report = (text) => {
      const id = ++next;
      setItems((old) => [...old.slice(-3), { id, text }]);
      setTimeout(() => setItems((old) => old.filter((item) => item.id !== id)), 6000);
    };
  }, []);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {items.map((item) => (
        <p key={item.id} className="toast">
          {item.text}
        </p>
      ))}
    </div>
  );
}

/** Runs an action and says what went wrong. */
export const attempt = (work: () => Promise<unknown>): void => {
  work().catch((error: Error) => toast(error.message));
};
