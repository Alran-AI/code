import { useSyncExternalStore } from 'react';

export interface Store<T> {
  get(): T;
  set(next: T | ((old: T) => T)): void;
  subscribe(listener: () => void): () => void;
}

export function createStore<T>(initial: T): Store<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  let scheduled = false;
  return {
    get: () => value,
    set(next) {
      value = typeof next === 'function' ? (next as (old: T) => T)(value) : next;
      // Many changes in one frame are one repaint: tokens arrive faster than screens draw.
      if (scheduled) return;
      scheduled = true;
      const flush = (): void => {
        scheduled = false;
        for (const listener of listeners) listener();
      };
      if (typeof document !== 'undefined' && !document.hidden) requestAnimationFrame(flush);
      else setTimeout(flush, 0);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const useStore = <T>(store: Store<T>): T => useSyncExternalStore(store.subscribe, store.get);
