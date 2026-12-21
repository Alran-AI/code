/**
 * Breaker (Design §12) — block counters with escalation.
 *
 * Defaults: 3 consecutive blocks or 20 total → auto pauses (interactive:
 * ask; unattended: park). Configurable (O-05). A human approval after a
 * trip resumes. An allow resets the consecutive counter only.
 */

import type { Breaker, BreakerConfig, BreakerState } from './types.js';

export class MemoryBreaker implements Breaker {
  private cur: BreakerState;
  private readonly cfg: BreakerConfig;

  constructor(cfg?: Partial<BreakerConfig>) {
    this.cfg = {
      consecutive: cfg?.consecutive ?? 3,
      total: cfg?.total ?? 20,
    };
    this.cur = { consecutive: 0, total: 0, paused: false };
  }

  config(): BreakerConfig {
    return { ...this.cfg };
  }

  state(): BreakerState {
    return { ...this.cur };
  }

  registerBlock(): BreakerState {
    this.cur.consecutive += 1;
    this.cur.total += 1;
    if (!this.cur.paused && (this.cur.consecutive >= this.cfg.consecutive || this.cur.total >= this.cfg.total)) {
      this.cur.paused = true;
    }
    return this.state();
  }

  registerAllow(): BreakerState {
    this.cur.consecutive = 0;
    return this.state();
  }

  resume(): BreakerState {
    this.cur.paused = false;
    this.cur.consecutive = 0;
    return this.state();
  }

  isTripped(): boolean {
    return this.cur.paused;
  }
}
