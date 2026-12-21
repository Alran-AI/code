/** How much this machine can take right now. */

import { availableParallelism, freemem } from 'node:os';

const AGENT_MB = 700;
/** Left alone for everything else that runs here. */
const HEADROOM_MB = 1_536;

/**
 * Agents that may run at once. Agents in flight already hold their memory, so
 * they are added to what the free memory allows on top. Never below one: a
 * tight machine makes a run slow, not impossible.
 */
export function agentCapacity(input: {
  readonly wanted: number;
  readonly inFlight: number;
  readonly freeMb?: number;
  readonly cpus?: number;
}): number {
  const freeMb = input.freeMb ?? freemem() / 1024 / 1024;
  const more = Math.max(0, Math.floor((freeMb - HEADROOM_MB) / AGENT_MB));
  // Agents mostly wait for a model; the processor allows several per core.
  const byCpu = (input.cpus ?? availableParallelism()) * 3;
  return Math.max(1, Math.min(input.wanted, input.inFlight + more, byCpu));
}
