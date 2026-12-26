import { useCallback, useEffect, useRef, useState } from 'react';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

let onSignedOut = (): void => undefined;
export const whenSignedOut = (listener: () => void): void => {
  onSignedOut = listener;
};

/** Every request ends: with an answer, or with an error after the time limit. */
export async function api<T>(
  path: string,
  options: { method?: string; body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 60_000);
  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
      ...(options.body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(options.body) }),
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ApiError(
      timeout.aborted ? 'The server did not answer in time.' : 'The server cannot be reached.',
      0,
    );
  }
  let value: { error?: string; code?: string };
  try {
    value = (await response.json()) as { error?: string; code?: string };
  } catch (error) {
    // Cancelled while the answer was still arriving: that is no answer, not an empty one.
    if (options.signal?.aborted) throw error;
    if (response.ok) throw new ApiError('The answer of the server did not arrive whole.', 0);
    value = {};
  }
  if (!response.ok) {
    if (response.status === 401) onSignedOut();
    throw new ApiError(value.error ?? `Request failed (${response.status}).`, response.status, value.code);
  }
  return value as T;
}

export const post = <T = unknown>(path: string, body: unknown = {}): Promise<T> => api<T>(path, { body });
export const del = <T = unknown>(path: string): Promise<T> => api<T>(path, { method: 'DELETE' });
export const enc = encodeURIComponent;

export interface Resource<T> {
  data: T | undefined;
  error: string | undefined;
  loading: boolean;
  reload: () => void;
}

/** Loads `path`, again when it changes, when asked, and every `everyMs`. */
export function useResource<T>(path: string | undefined, everyMs?: number, version = 0): Resource<T> {
  const [state, setState] = useState<{ path?: string; data?: T; error?: string; loading: boolean }>({
    loading: Boolean(path),
  });
  const [turn, setTurn] = useState(0);
  const reload = useCallback(() => setTurn((value) => value + 1), []);
  const busy = useRef(false);

  useEffect(() => {
    if (!path) {
      setState({ loading: false });
      return;
    }
    const controller = new AbortController();
    setState((old) => (old.path === path ? { ...old, loading: true } : { path, loading: true }));
    const load = (): void => {
      busy.current = true;
      api<T>(path, { signal: controller.signal })
        .then((data) => setState({ path, data, loading: false }))
        .catch((error: Error) => {
          if (!controller.signal.aborted) {
            setState((old) => ({ ...old, path, error: error.message, loading: false }));
          }
        })
        .finally(() => (busy.current = false));
    };
    load();
    const timer = everyMs
      ? setInterval(() => {
          if (!busy.current && !document.hidden) load();
        }, everyMs)
      : undefined;
    return () => {
      clearInterval(timer);
      controller.abort();
      busy.current = false;
    };
  }, [path, everyMs, turn, version]);

  const current = state.path === path ? state : undefined;
  return {
    data: current?.data,
    error: current?.error,
    loading: current ? current.loading : Boolean(path),
    reload,
  };
}
