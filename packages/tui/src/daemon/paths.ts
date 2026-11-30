import { join } from 'node:path';

/**
 * Location and environment contract for the background session host.
 *
 * The daemon keeps its socket, pid and session state under the Alran data directory
 * (`ALRAN_DATA_DIR` or the default profile data dir) so multiple profiles never share a
 * host. Sessions spawned by the daemon learn their hosting context through the
 * `ALRAN_BG_*` environment variables; they are never inherited further into child
 * processes the session itself starts.
 */

export const SESSION_HOST_DIRNAME = 'run';
export const SESSION_HOST_SUBDIR = 'daemon';
export const SESSION_HOST_SOCKET_NAME = 'session-host.sock';
export const SESSION_HOST_STATE_NAME = 'state.json';

export const ALRAN_BG_HOSTED_ENV = 'ALRAN_BG_HOSTED';
export const ALRAN_BG_SESSION_ID_ENV = 'ALRAN_BG_SESSION_ID';
export const ALRAN_BG_DAEMON_SOCKET_ENV = 'ALRAN_BG_DAEMON_SOCKET';
/** Opt the whole feature off (`1`/`true`). */
export const ALRAN_BG_DISABLE_ENV = 'ALRAN_BG_DISABLE';
/** Force the feature on regardless of the environment (still POSIX-only). */
export const ALRAN_BG_FORCE_ENV = 'ALRAN_BG_FORCE';

/** Environment variables that describe hosting and must not be re-exported into session children. */
export const SESSION_HOST_ENV_NAMES = [
  ALRAN_BG_HOSTED_ENV,
  ALRAN_BG_SESSION_ID_ENV,
  ALRAN_BG_DAEMON_SOCKET_ENV,
  ALRAN_BG_DISABLE_ENV,
  ALRAN_BG_FORCE_ENV,
] as const;

export function sessionHostRootDir(dataDir: string): string {
  return join(dataDir, SESSION_HOST_DIRNAME, SESSION_HOST_SUBDIR);
}

export function sessionHostSocketPath(dataDir: string): string {
  return join(sessionHostRootDir(dataDir), SESSION_HOST_SOCKET_NAME);
}

export function sessionHostStatePath(dataDir: string): string {
  return join(sessionHostRootDir(dataDir), SESSION_HOST_STATE_NAME);
}
