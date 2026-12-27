import { withOpenCodeGoHeaders } from '@alran/shared';

import type { ModelConnectionTestTarget, VisionProbeState } from '../contracts.js';
import { buildProviderHeaders, providerCompletionUrl } from './provider-request.js';

/**
 * Protocol-native vision capability probe for custom models.
 *
 * Model-list endpoints generally do not expose input modalities. A successful
 * probe therefore sends one minimal image using the selected provider protocol:
 * Anthropic Messages, OpenAI Chat Completions, OpenAI Responses, or Google
 * Generative AI.
 *
 * - supported: the provider accepted the image part and returned a valid response.
 * - unsupported: the provider explicitly rejected image input.
 * - unknown: auth, network, timeout, malformed response or ambiguous error.
 *
 * OpenAI-compatible gateways sometimes reject the optional thinking field. Only
 * that protocol receives one fallback attempt without the field. The probe never
 * throws; all failures resolve to unknown and never fail the connection test.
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
const VISION_PROBE_IMAGE_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
const VISION_PROBE_IMAGE_URL = 'data:image/png;base64,' + VISION_PROBE_IMAGE_BASE64;
const VISION_PROBE_TEXT = 'What color is this image? Reply with a single word.';

/** The error is about the vision input feature (not auth, size, or unrelated fields). */
const VISION_TOPIC_PATTERN = /image|vision|multimodal|modality|image_url|input_image|inline_data|inlinedata/i;

/** The error explicitly negates support for the feature. */
const NEGATION_PATTERN =
  /(not\s+(supported|enabled|allowed|accepted|available)|unsupported|does\s+not\s+(support|accept|allow))/i;

/** The error is about thinking/reasoning — the rejection is conditional, not absolute. */
const REASONING_PATTERN = /thinking|reasoning/i;

/** The server does not recognize the `thinking` request field. */
const UNKNOWN_THINKING_PARAM_PATTERN =
  /thinking[^.;]{0,100}(unrecognized|unknown|invalid|unexpected|not a valid|does not accept|is not accepted)|(unrecognized|unknown|unexpected)[^.;]{0,100}thinking/i;

interface ProbeAttempt {
  status: number;
  accepted?: boolean;
  detail?: string;
}

export async function probeModelVision(
  target: ModelConnectionTestTarget,
  options: VisionProbeOptions = {},
): Promise<VisionProbeResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? VISION_PROBE_TIMEOUT_MS;
  const thinkingFallbackAllowed = target.api === 'openai-completions';

  let attempt: ProbeAttempt;
  try {
    attempt = await sendImageRequest(fetchImpl, target, timeoutMs, {
      disableThinking: thinkingFallbackAllowed,
    });
  } catch (error) {
    return { state: 'unknown', detail: describeProbeError(error, timeoutMs, target) };
  }

  if (attempt.status < 300) {
    return attempt.accepted
      ? { state: 'supported' }
      : { state: 'unknown', detail: 'vision probe returned an invalid success response' };
  }

  // Some OpenAI-compatible gateways reject this optional field; retry once
  // without it. Other protocols never receive the OpenAI-specific field.
  if (thinkingFallbackAllowed && isUnknownThinkingParamError(attempt)) {
    try {
      const fallback = await sendImageRequest(fetchImpl, target, timeoutMs, {
        disableThinking: false,
      });
      if (fallback.status < 300) {
        return fallback.accepted
          ? { state: 'supported' }
          : { state: 'unknown', detail: 'vision probe returned an invalid success response' };
      }
      attempt = fallback;
    } catch (error) {
      return { state: 'unknown', detail: describeProbeError(error, timeoutMs, target) };
    }
  }

  const state = classifyImageRejection(attempt.status, attempt.detail);
  if (state === 'unsupported') return { state, detail: attempt.detail };
  return {
    state: 'unknown',
    detail: 'vision probe failed with HTTP ' + attempt.status +
      (attempt.detail ? ': ' + attempt.detail : ''),
  };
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
    const probe = buildVisionProbeRequest(target, request);
    const response = await fetchImpl(probe.url, {
      method: 'POST',
      headers: probe.headers,
      signal: controller.signal,
      body: JSON.stringify(probe.body),
    });
    if (response.ok) {
      const payload = await readResponseJson(response);
      const accepted = isValidProbeResponse(target, payload);
      return {
        status: response.status,
        accepted,
        ...(!accepted ? { detail: 'invalid image-probe response' } : {}),
      };
    }
    const detail = await readErrorDetail(response, target);
    return { status: response.status, detail };
  } finally {
    clearTimeout(timer);
  }
}

function buildVisionProbeRequest(
  target: ModelConnectionTestTarget,
  request: ProbeRequestOptions,
): { url: string; headers: Headers; body: Record<string, unknown> } {
  const imagePrompt = [
    { type: 'text', text: VISION_PROBE_TEXT },
    { type: 'image_url', image_url: { url: VISION_PROBE_IMAGE_URL } },
  ];
  switch (target.api) {
    case 'anthropic-messages':
      return {
        url: providerCompletionUrl(target.api, target.baseUrl),
        headers: buildProviderHeaders({
          api: target.api,
          apiKey: target.apiKey,
          baseUrl: target.baseUrl,
          headers: target.headers,
        }),
        body: {
          model: target.modelId,
          max_tokens: 16,
          stream: false,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: VISION_PROBE_TEXT },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: VISION_PROBE_IMAGE_BASE64,
                },
              },
            ],
          }],
        },
      };
    case 'openai-completions':
      return {
        url: providerCompletionUrl(target.api, target.baseUrl),
        headers: buildProviderHeaders({
          api: target.api,
          apiKey: target.apiKey,
          baseUrl: target.baseUrl,
          headers: target.headers,
        }),
        body: {
          model: target.modelId,
          max_tokens: 16,
          stream: false,
          ...(request.disableThinking ? { thinking: { type: 'disabled' } } : {}),
          messages: [{ role: 'user', content: imagePrompt }],
        },
      };
    case 'openai-responses':
      return {
        url: providerCompletionUrl(target.api, target.baseUrl),
        headers: buildProviderHeaders({
          api: target.api,
          apiKey: target.apiKey,
          baseUrl: target.baseUrl,
          headers: target.headers,
        }),
        body: {
          model: target.modelId,
          max_output_tokens: 16,
          stream: false,
          input: [{
            role: 'user',
            content: [
              { type: 'input_text', text: VISION_PROBE_TEXT },
              { type: 'input_image', image_url: VISION_PROBE_IMAGE_URL, detail: 'low' },
            ],
          }],
        },
      };
    case 'google-generative-ai':
      return {
        url: googleGenerateContentUrl(target),
        headers: buildGoogleProbeHeaders(target),
        body: {
          contents: [{
            role: 'user',
            parts: [
              { text: VISION_PROBE_TEXT },
              {
                inlineData: {
                  mimeType: 'image/png',
                  data: VISION_PROBE_IMAGE_BASE64,
                },
              },
            ],
          }],
          generationConfig: { maxOutputTokens: 16 },
        },
      };
  }
}

function googleGenerateContentUrl(target: ModelConnectionTestTarget): string {
  const url = new URL(target.baseUrl);
  const basePath = url.pathname.replace(/\/+$/u, '');
  url.pathname = basePath + '/models/' + encodeURIComponent(target.modelId) + ':generateContent';
  return url.toString();
}

function buildGoogleProbeHeaders(target: ModelConnectionTestTarget): Headers {
  const headers = new Headers({
    'content-type': 'application/json',
    'x-goog-api-key': target.apiKey,
  });
  for (const [name, value] of Object.entries(
    withOpenCodeGoHeaders(target.baseUrl, target.headers) ?? {},
  )) {
    headers.set(name, value);
  }
  return headers;
}

async function readResponseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (isAbortError(error)) throw error;
    return undefined;
  }
}

function isValidProbeResponse(target: ModelConnectionTestTarget, payload: unknown): boolean {
  const data = readRecord(payload);
  switch (target.api) {
    case 'anthropic-messages':
      return data.type === 'message' && data.role === 'assistant' && Array.isArray(data.content);
    case 'openai-completions': {
      const choices = data.choices;
      if (!Array.isArray(choices) || choices.length === 0) return false;
      const message = readRecord(readRecord(choices[0]).message);
      return typeof message.role === 'string';
    }
    case 'openai-responses':
      return data.object === 'response' && typeof data.id === 'string' && Array.isArray(data.output);
    case 'google-generative-ai':
      return Array.isArray(data.candidates) && data.candidates.length > 0;
  }
}

function readRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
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

function describeProbeError(
  error: unknown,
  timeoutMs: number,
  target: ModelConnectionTestTarget,
): string {
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return 'vision probe timed out after ' + timeoutMs + 'ms';
  }
  const message = error instanceof Error ? error.message : String(error);
  return 'vision probe error: ' + sanitizeProbeDetail(message, target);
}

async function readErrorDetail(
  response: Response,
  target: ModelConnectionTestTarget,
): Promise<string | undefined> {
  try {
    const text = await response.text();
    if (!text) return undefined;
    let detail = text;
    try {
      const body = JSON.parse(text) as Record<string, unknown>;
      const error = body.error;
      const message =
        typeof error === 'string'
          ? error
          : (error as Record<string, unknown> | undefined)?.message;
      if (typeof message === 'string' && message) detail = message;
    } catch {
      // Keep plain-text provider errors.
    }
    return truncateDetail(sanitizeProbeDetail(detail, target));
  } catch (error) {
    if (isAbortError(error)) throw error;
    return undefined;
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function sanitizeProbeDetail(value: string, target: ModelConnectionTestTarget): string {
  const secrets = [target.apiKey, ...Object.values(target.headers ?? {})]
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= 4)
    .sort((left, right) => right.length - left.length);
  let sanitized = value;
  for (const secret of secrets) sanitized = sanitized.split(secret).join('***');
  return sanitized
    .replace(/\bsk-[A-Za-z0-9._-]{8,}\b/gu, 'sk-***')
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s"',}]+/giu, '$1***')
    .replace(/((?:api[_-]?key|x-api-key)\s*[:=]\s*)[^\s"',}]+/giu, '$1***');
}

function truncateDetail(value: string): string {
  return value.length > 300 ? `${value.slice(0, 300)}…` : value;
}
