/** Sleeps until something worth waking up for happens. Costs no model call. */

import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import type { Wake, Waker } from '../engine/index.js';
import { processAlive } from './processes.js';

/** `setTimeout` overflows at 2^31 ms and fires at once. */
const LONGEST_TIMER = 2_000_000_000;
const POLL_MS = 1_000;

function fingerprint(file: string): string {
  try {
    const stat = statSync(file);
    return `${String(stat.mtimeMs)}:${String(stat.size)}`;
  } catch {
    return 'missing';
  }
}

export class SystemWaker implements Waker {
  constructor(private readonly options: { readonly cwd: string; readonly env?: NodeJS.ProcessEnv }) {}

  wait(wakes: readonly Wake[], signal: AbortSignal): Promise<Wake | undefined> {
    return new Promise((resolve) => {
      const cleanups: (() => void)[] = [];
      let over = false;
      const finish = (wake?: Wake): void => {
        if (over) return;
        over = true;
        for (const cleanup of cleanups) cleanup();
        signal.removeEventListener('abort', abort);
        resolve(wake);
      };
      const abort = (): void => finish();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) {
        finish();
        return;
      }
      for (const wake of wakes) this.arm(wake, () => finish(wake), cleanups);
    });
  }

  private arm(wake: Wake, fire: () => void, cleanups: (() => void)[]): void {
    const every = (ms: number, check: () => void): void => {
      const timer = setInterval(check, ms);
      cleanups.push(() => clearInterval(timer));
    };
    switch (wake.kind) {
      case 'answer':
        return;
      case 'time':
      case 'probe': {
        let timer: NodeJS.Timeout;
        const arm = (): void => {
          const left = wake.at - Date.now();
          timer = left <= 0 ? setTimeout(fire, 0) : setTimeout(arm, Math.min(left, LONGEST_TIMER));
        };
        arm();
        cleanups.push(() => clearTimeout(timer));
        return;
      }
      case 'process':
        every(POLL_MS, () => {
          if (!processAlive(wake.pid)) fire();
        });
        return;
      case 'file': {
        const before = fingerprint(wake.path);
        every(POLL_MS, () => {
          if (fingerprint(wake.path) !== before) fire();
        });
        return;
      }
      case 'command': {
        let busy = false;
        const check = (): void => {
          if (busy) return;
          busy = true;
          const child = spawn('/bin/sh', ['-c', wake.command], {
            cwd: this.options.cwd,
            env: this.options.env ?? process.env,
            stdio: 'ignore',
            timeout: Math.max(wake.everyMs, 60_000),
          });
          cleanups.push(() => child.kill());
          child.on('error', () => {
            busy = false;
          });
          child.on('exit', (code) => {
            busy = false;
            if (code === 0) fire();
          });
        };
        check();
        every(Math.max(wake.everyMs, POLL_MS), check);
      }
    }
  }
}
