/**
 * Inbound message policy.
 *
 * The receiver's explicit `link.inbound` setting always wins. When it is
 * unset, the decision table from the spec applies, based on whether each
 * side "asks before acting" or "bypasses permissions":
 *
 * | Receiver | Sender bypasses | Sender asks |
 * |----------|-----------------|-------------|
 * | asks     | hold            | deliver     |
 * | bypass   | deliver         | hold        |
 *
 * Rationale: a bypassing receiver is already acting without per-action
 * consent, so a message to it is no worse than its normal operation; an
 * asking receiver should not start doing things it would not do alone, so a
 * bypassing sender's request is held for a human.
 */

import type { InboundPolicy, LinkPermissionClass } from './types.js';

export type InboundDecision = 'deliver' | 'hold' | 'refuse';

export function decideInbound(args: {
  configured?: InboundPolicy;
  receiver: LinkPermissionClass;
  sender: LinkPermissionClass;
}): InboundDecision {
  const { configured, receiver, sender } = args;
  if (configured === 'accept') return 'deliver';
  if (configured === 'refuse') return 'refuse';
  if (configured === 'hold') return 'hold';
  if (receiver === 'bypass' && sender === 'bypass') return 'deliver';
  if (receiver === 'asks' && sender === 'asks') return 'deliver';
  return 'hold';
}
