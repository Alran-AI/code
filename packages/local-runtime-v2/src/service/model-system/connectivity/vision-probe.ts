import type { ModelConnectionTestTarget, VisionProbeState } from '../contracts.js';
import { buildProviderHeaders, providerCompletionUrl } from './provider-request.js';

/**
 * Vision capability probe for models served through OpenAI-compatible endpoints.
 *
 * `/v1/models` does not expose input modalities, so models discovered from a custom
 * provider are indistinguishable from vision-capable models without probing. This probe
 * sends a single minimal image request and classifies the outcome:
 *
 * - `supported`   — the provider accepted the image content and completed the request.
 * - `unsupported` — the provider explicitly rejected image input.
 * - `unknown`     — anything else (auth, network, timeout, 5xx, unexpected shape):
 *                   capabilities must stay unchanged.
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

/** Provider errors that explicitly say image input is not supported. */
const IMAGE_UNSUPPORTED_PATTERN =
  /(image|vision|multimodal|modality|content part|unsupported (content|input|message|type))/i;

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
        max_tokens: 4,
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
      return { state: 'supported' };
    }
    const detail = await readErrorDetail(response);
    const status = response.status;
    if (
      (status === 400 || status === 415 || status === 422) &&
      detail &&
      IMAGE_UNSUPPORTED_PATTERN.test(detail)
    ) {
      return { state: 'unsupported', detail };
    }
    return {
      state: 'unknown',
      detail: `vision probe failed with HTTP ${status}${detail ? `: ${detail}` : ''}`,
    };
  } catch (error) {
    const aborted =
      controller.signal.aborted ||
      (error instanceof Error && error.name === 'AbortError');
    if (aborted) {
      return { state: 'unknown', detail: `vision probe timed out after ${timeoutMs}ms` };
    }
    return {
      state: 'unknown',
      detail: `vision probe error: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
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
