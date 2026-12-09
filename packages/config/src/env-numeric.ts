/**
 * Numeric environment-variable parsing with unit suffixes.
 *
 * Mirrors upstream Claude Code behaviour: a numeric env var may carry a
 * magnitude suffix (`64k` means 64000), while a duration suffix on a count
 * (`60s`) is ignored (parsed as `undefined`) instead of being silently read
 * as the bare number 60.
 *
 * Two sibling helpers, because the same letters mean different things:
 *
 * | Input      | {@link parseEnvNumber} (counts/sizes) | {@link parseEnvDurationMs} (durations) |
 * | ---------- | ------------------------------------- | --------------------------------------- |
 * | `64k`      | 64000                                 | undefined                               |
 * | `2m`       | 2000000 (mega)                        | 120000 (minutes)                        |
 * | `1g`       | 1000000000                            | undefined                               |
 * | `60s`      | undefined (duration suffix ignored)   | 60000                                   |
 * | `500ms`    | undefined                             | 500                                     |
 * | `60`       | 60                                    | 60 (milliseconds)                       |
 *
 * Note the deliberate `m` ambiguity: in {@link parseEnvNumber} a lone `m`
 * is mega (x1_000_000); in {@link parseEnvDurationMs} it is minutes. Pick
 * the helper that matches the variable's meaning.
 *
 * Both helpers are total: they never throw and never return `NaN` or
 * `Infinity` — anything unparseable, including overflow past the finite
 * double range (e.g. `1e400`, `9e15g`), yields `undefined` so callers can
 * fall back to their default.
 */

export interface ParseEnvNumberOptions {
  /**
   * Allow a leading `-` sign. Defaults to `false`: negative values return
   * `undefined`, which suits count/size contexts. Pass `true` for signed
   * settings (offsets, deltas). A leading `+` is always accepted.
   */
  allowNegative?: boolean;
  /**
   * Truncate the scaled result toward zero (`Math.trunc`) — after unit
   * scaling and exponent evaluation, so `1.5k` becomes `1500` and `1.9`
   * becomes `1`. Defaults to `false`.
   */
  integer?: boolean;
}

const COUNT_SCALE: Readonly<Record<string, number>> = {
  k: 1_000,
  m: 1_000_000,
  g: 1_000_000_000,
};

const DURATION_SCALE_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

/**
 * Decimal mantissa with optional exponent, then an optional alphabetic
 * suffix captured separately so each helper can reject suffixes that do
 * not belong to it. Hex (`0x10`), `Infinity`, `NaN`, underscores and
 * internal whitespace intentionally do not match.
 */
const NUMERIC_WITH_SUFFIX_RE =
  /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)([a-zA-Z]*)$/;

function parseScaled(
  value: string | undefined,
  suffixScales: Readonly<Record<string, number>>,
  options: ParseEnvNumberOptions | undefined,
): number | undefined {
  // Defensive typeof check: JS callers occasionally hand us a number or
  // null from a config file despite the static type.
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;

  const match = NUMERIC_WITH_SUFFIX_RE.exec(trimmed);
  if (!match) return undefined;
  const [, mantissa, rawSuffix] = match;
  const suffix = rawSuffix.toLowerCase();

  let scale = 1;
  if (suffix !== "") {
    const suffixScale = suffixScales[suffix];
    if (suffixScale === undefined) return undefined;
    scale = suffixScale;
  }

  const mantissaValue = Number(mantissa);
  if (!Number.isFinite(mantissaValue)) return undefined;
  if (mantissaValue < 0 && options?.allowNegative !== true) return undefined;

  let result = mantissaValue * scale;
  if (!Number.isFinite(result)) return undefined;
  if (options?.integer === true) result = Math.trunc(result);
  // Normalise -0 (e.g. trunc(-0.5) with allowNegative) to 0.
  return result === 0 ? 0 : result;
}

/**
 * Parse a count/size env var, honouring `k`/`m`/`g` magnitude suffixes
 * (case-insensitive; decimal and exponent mantissas allowed: `1.5k` ->
 * 1500, `1e3` -> 1000, `1e3k` -> 1000000). Any other alphabetic suffix —
 * notably duration suffixes like `60s` — is rejected as `undefined`
 * rather than read as the bare digits. Hex is rejected.
 */
export function parseEnvNumber(
  value: string | undefined,
  options?: ParseEnvNumberOptions,
): number | undefined {
  return parseScaled(value, COUNT_SCALE, options);
}

/**
 * Parse an integer count/size env var: {@link parseEnvNumber} with
 * `integer: true`, i.e. the scaled value is truncated toward zero.
 * `parseEnvInteger("1.9k")` is 1900; `parseEnvInteger("1.9")` is 1.
 */
export function parseEnvInteger(
  value: string | undefined,
  options?: Omit<ParseEnvNumberOptions, "integer">,
): number | undefined {
  return parseScaled(value, COUNT_SCALE, { ...options, integer: true });
}

/**
 * Parse a duration env var into milliseconds. A plain number is already
 * milliseconds (`60` -> 60); explicit suffixes `ms`, `s`, `m` (minutes)
 * and `h` scale it (`60s` -> 60000, `2m` -> 120000, `1h` -> 3600000).
 * Magnitude suffixes (`64k`, `1g`) are rejected here — use
 * {@link parseEnvNumber} for counts.
 */
export function parseEnvDurationMs(
  value: string | undefined,
  options?: ParseEnvNumberOptions,
): number | undefined {
  return parseScaled(value, DURATION_SCALE_MS, options);
}
