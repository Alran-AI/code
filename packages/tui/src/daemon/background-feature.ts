import {
  ALRAN_BG_DISABLE_ENV,
  ALRAN_BG_HOSTED_ENV,
} from './paths.js';

/**
 * Feature gate for background sessions.
 *
 * The feature is on by default on POSIX platforms. It is off on Windows (v1 is
 * unix-socket based) and can be opted out with `ALRAN_BG_DISABLE=1`. Sessions
 * that already run inside the host never re-enter the gate.
 */
export function isBackgroundSessionsEnabled(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'linux' && platform !== 'darwin') return false;
  const disable = environment[ALRAN_BG_DISABLE_ENV]?.trim().toLowerCase();
  if (disable === '1' || disable === 'true') return false;
  return true;
}

/** The environment a hosted session runs with. */
export function isHostedSessionEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return environment[ALRAN_BG_HOSTED_ENV] === '1';
}
