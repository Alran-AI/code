/**
 * Process-wide holder for the Link host.
 *
 * The runtime lifecycle creates the host once the adapter is ready; the TUI
 * app and the CLI command handlers reach it through this module so they do
 * not need constructor threading.
 */

import type { TuiLinkHost } from './link-host.js';

let currentHost: TuiLinkHost | null = null;

export function setTuiLinkHost(host: TuiLinkHost | null): void {
  currentHost = host;
}

export function getTuiLinkHost(): TuiLinkHost | null {
  return currentHost;
}
