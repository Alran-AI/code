/**
 * Link config (`link:` in config.yaml).
 *
 * ```yaml
 * link:
 *   enabled: true               # default: true; `false` disables Link entirely
 *   name: my-agent              # optional display name for this session
 *   inbound: accept             # accept | hold | refuse — default by session kind
 *   idleNoticeAfterMinutes: 720 # default: 720 (12 h); a pending one-shot idle notice
 *                               # expires after this many minutes (at most 1440 = 24 h)
 *   peerJoinNotice: true        # default: true; notify live peers when this session joins
 * ```
 */

export type LinkInboundPolicy = 'accept' | 'hold' | 'refuse';

export interface LinkConfig {
  /** Master switch. Default true. */
  enabled: boolean;
  /** Display name for sessions started without `--name`. */
  name?: string;
  /** Inbound policy override (default per session kind; see @alran/link). */
  inbound?: LinkInboundPolicy;
  /**
   * How long (in whole minutes) a pending one-shot idle notice stays pending
   * before it expires. A `notifyWhenIdle` send registers the notice; it is
   * delivered the moment the receiver next goes idle or exits, or dropped once
   * this many minutes have passed. Unset uses the @alran/link default (12 h);
   * values above 1440 (24 h) are clamped to it.
   */
  idleNoticeAfterMinutes?: number;
  /**
   * When this session first registers, tell the already-live peers about it
   * (one short message each) so spontaneous peer-to-peer coordination does
   * not depend on the user telling anyone to look around. Default true;
   * set false to stay quiet on join.
   */
  peerJoinNotice?: boolean;
}

export const LINK_CONFIG_DEFAULTS: LinkConfig = {
  enabled: true,
};

export interface LinkConfigParseResult {
  config: LinkConfig;
  warnings: readonly string[];
}

const INBOUND_VALUES: readonly LinkInboundPolicy[] = ['accept', 'hold', 'refuse'];

/**
 * Read the `link:` block of the config file. Everything is optional and a
 * missing or invalid value falls back to the default, the same rule the
 * `retry:` block follows. Invalid values are reported as warnings, never fatal.
 */
export function parseLinkConfig(raw: unknown): LinkConfigParseResult {
  const warnings: string[] = [];
  const config: LinkConfig = { ...LINK_CONFIG_DEFAULTS };
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw !== undefined && raw !== null) {
      warnings.push('link: must be a mapping; using defaults');
    }
    return { config, warnings };
  }
  const rec = raw as Record<string, unknown>;

  if (rec.enabled !== undefined && typeof rec.enabled !== 'boolean') {
    warnings.push('link.enabled must be a boolean; using default (true)');
  } else if (typeof rec.enabled === 'boolean') {
    config.enabled = rec.enabled;
  }

  if (rec.name !== undefined) {
    if (typeof rec.name === 'string' && rec.name.trim() !== '') {
      config.name = rec.name.trim().slice(0, 64);
    } else {
      warnings.push('link.name must be a non-empty string; ignored');
    }
  }

  if (rec.inbound !== undefined) {
    if (typeof rec.inbound === 'string' && INBOUND_VALUES.includes(rec.inbound as LinkInboundPolicy)) {
      config.inbound = rec.inbound as LinkInboundPolicy;
    } else {
      warnings.push(`link.inbound must be one of ${INBOUND_VALUES.join(', ')}; using default`);
    }
  }

  if (rec.idleNoticeAfterMinutes !== undefined) {
    const value = rec.idleNoticeAfterMinutes;
    // Whole minutes only, the same rule the `subagents:` block follows;
    // out-of-range integers are clamped to the 24 h cap instead of rejected.
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
      config.idleNoticeAfterMinutes = Math.min(1440, value);
    } else {
      warnings.push(
        'link.idleNoticeAfterMinutes must be a whole number of minutes above 0; using the default (12 h)',
      );
    }
  }

  if (rec.peerJoinNotice !== undefined && typeof rec.peerJoinNotice !== 'boolean') {
    warnings.push('link.peerJoinNotice must be a boolean; using default (true)');
  } else if (typeof rec.peerJoinNotice === 'boolean') {
    config.peerJoinNotice = rec.peerJoinNotice;
  }

  return { config, warnings };
}
