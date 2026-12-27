/**
 * One ordered stream of events to every browser. Each event has a number; a
 * browser that reconnects says the last one it saw and gets the rest, or is told
 * to fetch everything again when that is no longer possible.
 */
import { randomUUID } from 'node:crypto';

import type { ServerEvent } from '../shared/protocol.js';

export interface StreamedEvent {
  readonly id: string;
  readonly data: string;
}

type Listener = (event: StreamedEvent) => void;

export class EventHub {
  readonly epoch = randomUUID().slice(0, 8);
  private seq = 0;
  private readonly buffer: StreamedEvent[] = [];
  private readonly listeners = new Set<Listener>();

  constructor(private readonly capacity = 20_000) {}

  get size(): number {
    return this.listeners.size;
  }

  publish(event: ServerEvent): void {
    this.seq += 1;
    const streamed = { id: `${this.epoch}:${this.seq}`, data: JSON.stringify(event) };
    this.buffer.push(streamed);
    if (this.buffer.length > this.capacity) this.buffer.splice(0, this.buffer.length - this.capacity);
    for (const listener of this.listeners) listener(streamed);
  }

  /** Delivers what came after `lastId` and then everything new. */
  subscribe(lastId: string | undefined, listener: Listener): () => void {
    for (const event of this.since(lastId)) listener(event);
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private since(lastId: string | undefined): readonly StreamedEvent[] {
    const current = `${this.epoch}:${this.seq}`;
    if (!lastId) return [{ id: current, data: JSON.stringify({ type: 'hello' }) }];
    const [epoch, text] = lastId.split(':');
    const seen = Number(text);
    const oldest = this.seq - this.buffer.length + 1;
    if (epoch !== this.epoch || !Number.isInteger(seen) || seen > this.seq || seen + 1 < oldest) {
      return [{ id: current, data: JSON.stringify({ type: 'resync' }) }];
    }
    return this.buffer.slice(this.buffer.length - (this.seq - seen));
  }
}
