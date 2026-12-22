import { decodePrintableKey, isKeyRelease, matchesKey } from '../../engine/public.js';

/** Quiet time a prompt asks for before a key can answer it. */
export const TUI_TYPEAHEAD_QUIET_MS = 600;

/** Keys that move, scroll, open details or decline. None of them can approve. */
const SAFE_KEYS = [
  'escape',
  'ctrl+c',
  'ctrl+e',
  'ctrl+o',
  'up',
  'down',
  'left',
  'right',
  'pageUp',
  'pageDown',
] as const;

export interface TuiTypeaheadGuardOptions {
  readonly quietMs: number;
  /** Receives text that was still meant for the prompt editor, so none of it is lost. */
  readonly keepText: (data: string) => void;
  readonly now?: () => number;
}

interface KeyboardPanel {
  handleInput(data: string): void;
}

/**
 * A prompt can appear while someone is typing. Until the keyboard has been quiet
 * for a moment, Enter and the number shortcuts do nothing and typed text goes to
 * the draft, so a key meant for the draft can never approve an action.
 */
export function guardTypeahead(panel: KeyboardPanel, options: TuiTypeaheadGuardOptions): void {
  const now = options.now ?? Date.now;
  const answer = panel.handleInput.bind(panel);
  let quietSince = now();
  let armed = false;
  const shownAt = quietSince;
  // A click is aimed, but one already on its way when the prompt appears must not answer it.
  Object.assign(panel, {
    acceptsPointer: (): boolean => {
      armed ||= now() - shownAt >= options.quietMs;
      return armed;
    },
  });
  panel.handleInput = (data: string): void => {
    armed ||= now() - quietSince >= options.quietMs;
    if (armed || isKeyRelease(data) || SAFE_KEYS.some((key) => matchesKey(data, key))) {
      answer(data);
      return;
    }
    quietSince = now();
    if (isTypedText(data)) options.keepText(data);
  };
}

function isTypedText(data: string): boolean {
  if (data.startsWith('\x1b[200~')) return true;
  if (decodePrintableKey(data) !== undefined) return true;
  // Correcting the draft belongs to the draft too.
  if (matchesKey(data, 'backspace')) return true;
  // A burst of characters arrives as one chunk without any control byte.
  return data.length > 0 && !/[\u0000-\u001f\u007f]/u.test(data);
}
