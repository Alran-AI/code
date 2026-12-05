import type { ModelConnectionTestTarget, VisionProbeState } from '../contracts.js';
import { buildProviderHeaders, providerCompletionUrl } from './provider-request.js';

/**
 * Vision capability probe for models served through OpenAI-compatible endpoints.
 *
 * `/v1/models` does not expose input modalities, so models discovered from a custom
 * provider are indistinguishable from vision-capable models without probing. This probe
 * sends one minimal image request (plus one fallback retry, see below) and classifies the
 * outcome:
 *
 * - `supported`   — the provider accepted the image content and completed the request.
 * - `unsupported` — the provider explicitly rejected image input.
 * - `unknown`     — anything else (auth, network, timeout, 5xx, ambiguous errors):
 *                   capabilities must stay unchanged.
 *
 * Design notes:
 * - The probe requests `thinking: {type: "disabled"}`. Reasoning-by-default models may
 *   reject the image + enabled-reasoning combination even though they support images,
 *   and OpenAI-compatible servers ignore unknown request fields (Hetzner's docs state
 *   explicitly that unknown fields do not cause an error). If the server rejects the
 *   `thinking` field itself, the probe retries once without it.
 * - Provider error wording is not stable (Hetzner's docs warn against matching specific
 *   text), so `unsupported` requires an explicit negation, and any error that also
 *   mentions thinking/reasoning is treated as ambiguous (`unknown`) instead of a
 *   capability rejection.
 *
 * The probe never throws: every failure path resolves to `unknown`.
 */

export interface VisionProbeResult {
  state: VisionProbeState;
  detail?: string;
}

export interface VisionProbeOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export const VISION_PROBE_TIMEOUT_MS = 10_000;

/** 1x1 red pixel PNG — the smallest image that exercises the vision input path. */
const VISION_PROBE_IMAGE_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

/** The error is about the vision input feature (not auth, size, or unrelated fields). */
const VISION_TOPIC_PATTERN = /image|vision|multimodal|modality|image_url/i;

/** The error explicitly negates support for the feature. */
const NEGATION_PATTERN =
  /(not\s+(supported|enabled|allowed|accepted|available)|unsupported|does\s+not\s+(support|accept|allow)|unrecognized|invalid)/i;

/** The error is about thinking/reasoning — the rejection is conditional, not absolute. */
const REASONING_PATTERN = /thinking|reasoning/i;

/** The server does not recognize the `thinking` request field. */
const UNKNOWN_THINKING_PARAM_PATTERN =
  /thinking[^.;]{0,100}(unrecognized|unknown|invalid|unexpected|not a valid|does not accept|is not accepted)|(unrecognized|unknown|unexpected)[^.;]{0,100}thinking/i;

interface ProbeAttempt {
  status: number;
  detail?: string;
}

export async function probeModelVision(
  target: ModelConnectionTestTarget,
  options: VisionProbeOptions = {},
): Promise<VisionProbeResult> {
  if (target.api !== 'openai-completions') {
    return {
      state: 'unknown',
      detail: `vision probe supports openai-completions, not ${target.api}`,
    };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? VISION_PROBE_TIMEOUT_MS;

  let attempt: ProbeAttempt | undefined;
  try {
    attempt = await sendImageRequest(fetchImpl, target, timeoutMs, { disableThinking: true });
  } catch (error) {
    return { state: 'unknown', detail: describeProbeError(error, timeoutMs) };
  }

  // The server rejected the `thinking` field itself — retry once without it.
  if (attempt && isUnknownThinkingParamError(attempt)) {
    try {
      const fallback = await sendImageRequest(fetchImpl, target, timeoutMs, {
        disableThinking: false,
      });
      if (fallback.status < 300) {
        return { state: 'supported' };
      }
      attempt = fallback;
    } catch (error) {
      return { state: 'unknown', detail: describeProbeError(error, timeoutMs) };
    }
  }

  if (attempt && attempt.status < 300) {
    return { state: 'supported' };
  }
  if (attempt) {
    const state = classifyImageRejection(attempt.status, attempt.detail);
    if (state === 'unsupported') {
      return { state, detail: attempt.detail };
    }
    return {
      state: 'unknown',
      detail: `vision probe failed with HTTP ${attempt.status}${attempt.detail ? `: ${attempt.detail}` : ''}`,
    };
  }
  return { state: 'unknown', detail: 'vision probe produced no response' };
}

interface ProbeRequestOptions {
  disableThinking: boolean;
}

async function sendImageRequest(
  fetchImpl: typeof fetch,
  target: ModelConnectionTestTarget,
  timeoutMs: number,
  request: ProbeRequestOptions,
): Promise<ProbeAttempt> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(providerCompletionUrl(target.api, target.baseUrl), {
      method: 'POST',
      headers: buildProviderHeaders({
        api: target.api,
        apiKey: target.apiKey,
        baseUrl: target.baseUrl,
        headers: target.headers,
      }),
      signal: controller.signal,
      body: JSON.stringify({
        model: target.modelId,
        stream: false,
        max_tokens: 16,
        ...(request.disableThinking ? { thinking: { type: 'disabled' } } : {}),
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What color is this image? Reply with a single word.' },
              { type: 'image_url', image_url: { url: VISION_PROBE_IMAGE_URL } },
            ],
          },
        ],
      }),
    });
    if (response.ok) {
      return { status: response.status };
    }
    const detail = await readErrorDetail(response);
    return { status: response.status, detail };
  } finally {
    clearTimeout(timer);
  }
}

function isUnknownThinkingParamError(attempt: ProbeAttempt): boolean {
  return (
    (attempt.status === 400 || attempt.status === 415 || attempt.status === 422) &&
    Boolean(attempt.detail) &&
    UNKNOWN_THINKING_PARAM_PATTERN.test(attempt.detail ?? '')
  );
}

function classifyImageRejection(status: number, detail: string | undefined): VisionProbeState {
  if (status !== 400 && status !== 415 && status !== 422) return 'unknown';
  if (!detail || !VISION_TOPIC_PATTERN.test(detail)) return 'unknown';
  // The rejection is conditional on the reasoning mode, not an absolute lack of vision.
  if (REASONING_PATTERN.test(detail)) return 'unknown';
  if (!NEGATION_PATTERN.test(detail)) return 'unknown';
  return 'unsupported';
}

function describeProbeError(error: unknown, timeoutMs: number): string {
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return `vision probe timed out after ${timeoutMs}ms`;
  }
  return `vision probe error: ${error instanceof Error ? error.message : String(error)}`;
}

async function readErrorDetail(response: Response): Promise<string | undefined> {
  try {
    const text = await response.text();
    if (!text) return undefined;
    try {
      const body = JSON.parse(text) as Record<string, unknown>;
      const error = body.error;
      const message =
        typeof error === 'string'
          ? error
          : (error as Record<string, unknown> | undefined)?.message;
      if (typeof message === 'string' && message) return truncateDetail(message);
    } catch {
      // Fall through to the raw text.
    }
    return truncateDetail(text);
  } catch {
    return undefined;
  }
}

function truncateDetail(value: string): string {
  return value.length > 300 ? `${value.slice(0, 300)}…` : value;
}
