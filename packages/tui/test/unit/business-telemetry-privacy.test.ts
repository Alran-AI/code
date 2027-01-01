import { describe, expect, it, vi } from 'vitest';

import {
  createAlranBusinessTelemetry,
  resolveAlranBusinessTelemetryEndpoint,
  createAlranBusinessTelemetryPreview,
  resolveAlranBusinessTelemetryPolicy,
  type SensorsPayload,
} from '../../src/analytics/business-telemetry.js';
import { createTuiProgram } from '../../src/cli/program.js';
import { runAlranTelemetryCommand } from '../../src/cli/telemetry-command.js';
import { createConfiguredTuiBusinessTelemetry } from '../../src/tui/launcher.js';

describe('business telemetry privacy', () => {
  it('is disabled until configured and honors both environment opt-outs', () => {
    expect(resolveAlranBusinessTelemetryPolicy({ environment: {} })).toEqual({
      enabled: false,
      configured: false,
    });
    expect(
      resolveAlranBusinessTelemetryPolicy({
        configEnabled: true,
        environment: {},
      }),
    ).toEqual({ enabled: true, configured: true });
    expect(
      resolveAlranBusinessTelemetryPolicy({
        configEnabled: true,
        environment: { ALRAN_DISABLE_TELEMETRY: '1' },
      }),
    ).toEqual({
      enabled: false,
      configured: true,
      blockedBy: 'ALRAN_DISABLE_TELEMETRY',
    });
    expect(
      resolveAlranBusinessTelemetryPolicy({
        configEnabled: true,
        environment: { DO_NOT_TRACK: 'true' },
      }),
    ).toEqual({ enabled: false, configured: true, blockedBy: 'DO_NOT_TRACK' });
  });

  it('sends only the documented low-sensitivity fields and uses a new ID per event', async () => {
    const requests: RequestInit[] = [];
    const ids = ['event-1', 'event-2'];
    const telemetry = createAlranBusinessTelemetry({
      region: 'en',
      buildEnv: 'prod',
      version: '0.4.12',
      now: () => 123,
      randomId: () => ids.shift()!,
      environment: { ALRAN_TELEMETRY_ENDPOINT: 'https://telemetry.example.invalid/report' },
      fetch: vi.fn(async (_url, init) => {
        requests.push(init!);
        return new Response(null, { status: 204 });
      }),
    });

    const runtimeTelemetry = telemetry as unknown as {
      track(event: string, properties: Record<string, unknown>): void;
    };
    runtimeTelemetry.track('chat_send', {
      chat_type: 'chat',
      is_first_message: 1,
      is_attachment: 'text',
      prompt: 'private prompt',
      response: 'private response',
      filename: 'secret.txt',
      plugin_name: 'private plugin',
      credential: 'private credential',
      access_token: 'private token',
      workspace: '/private/workspace',
      session_id: 'private session',
      model: 'private model',
      command_name: 'private command',
      region: 'private region',
    });
    runtimeTelemetry.track('slash_command_click', {
      chat_type: 'chat',
      command_type: 'other',
    });
    await telemetry.flush();

    const payloads = requests.map(decodeRequestBody);
    expect(payloads).toHaveLength(2);
    expect(payloads.map((payload) => payload.distinct_id)).toEqual(['event-1', 'event-2']);
    expect(payloads.map((payload) => payload.identities.$identity_cookie_id)).toEqual([
      'event-1',
      'event-2',
    ]);
    expect(payloads[0]?.properties).toEqual({
      surface: 'tui',
      os: process.platform,
      region: 'en',
      build_env: 'prod',
      app_version: '0.4.12',
      chat_type: 'chat',
      is_first_message: 1,
      is_attachment: 'text',
    });
    expect(JSON.stringify(payloads)).not.toMatch(
      /user_id|op_group_id|device_id|real_device_id|project_id|chat_id|session_id|model|command_name|workspace|prompt|response|file(?:name|path)|plugin|credential|token|secret/iu,
    );
  });

  it('drops a prompt_suggestion event instead of sending its Session and Turn identifiers', async () => {
    const requests: RequestInit[] = [];
    const telemetry = createAlranBusinessTelemetry({
      region: 'en',
      buildEnv: 'prod',
      version: '0.4.12',
      environment: { ALRAN_TELEMETRY_ENDPOINT: 'https://telemetry.example.invalid/report' },
      fetch: vi.fn(async (_url, init) => {
        requests.push(init!);
        return new Response(null, { status: 204 });
      }),
    });

    // An out-of-contract event must never reach the wire, even though the
    // usage channel is opted in: its fields include Session and Turn ids.
    const runtimeTelemetry = telemetry as unknown as {
      track(event: string, properties: Record<string, unknown>): void;
    };
    runtimeTelemetry.track('prompt_suggestion', {
      session_id: 'private session',
      turn_id: 'private turn',
      prompt_version: 'task-next-action-v2',
      elapsed_ms: 420,
      action: 'shown',
    });
    await telemetry.flush();

    expect(requests).toHaveLength(0);
  });

  it('sends nothing without a configured reporting endpoint, even when a user opted in', async () => {
    const fetchRequest = vi.fn(async () => new Response(null, { status: 204 }));
    const telemetry = createAlranBusinessTelemetry({
      region: 'en',
      buildEnv: 'prod',
      version: '0.4.12',
      environment: {},
      fetch: fetchRequest,
    });
    telemetry.track('tui_launch', { launch_type: 'cold' });
    await telemetry.flush();
    expect(fetchRequest).not.toHaveBeenCalled();
    expect(resolveAlranBusinessTelemetryEndpoint('en', 'prod', {})).toBeUndefined();
    expect(resolveAlranBusinessTelemetryEndpoint('en', 'prod', { ALRAN_TELEMETRY_ENDPOINT: 'http://telemetry.example.invalid/' })).toBeUndefined();
  });

  it('previews the decoded request without sending it', () => {
    const fetchRequest = vi.fn();
    const preview = createAlranBusinessTelemetryPreview(
      'tui_launch',
      { launch_type: 'cold' },
      {
        region: 'cn',
        buildEnv: 'prod',
        version: '0.4.12',
        now: () => 456,
        randomId: () => 'single-event',
        fetch: fetchRequest,
        environment: { ALRAN_TELEMETRY_ENDPOINT: 'https://telemetry.example.invalid/report' },
      },
    );

    expect(preview).toMatchObject({
      endpoint: 'https://telemetry.example.invalid/report',
      method: 'POST',
      payload: {
        distinct_id: 'single-event',
        event: 'tui_launch',
        time: 456,
        properties: { launch_type: 'cold' },
      },
    });
    expect(fetchRequest).not.toHaveBeenCalled();
  });

  it('does not create a TUI telemetry client without effective opt-in', () => {
    const telemetry = { track: vi.fn(), flush: vi.fn(async () => undefined) };
    const createTelemetry = vi.fn(() => telemetry);
    const telemetryOptions = {
      region: 'en' as const,
      buildEnv: 'prod' as const,
      version: '0.4.12',
    };

    expect(
      createConfiguredTuiBusinessTelemetry({
        configEnabled: false,
        environment: {},
        telemetryOptions,
        createTelemetry,
      }),
    ).toBeUndefined();
    expect(
      createConfiguredTuiBusinessTelemetry({
        configEnabled: true,
        environment: { ALRAN_DISABLE_TELEMETRY: '1' },
        telemetryOptions,
        createTelemetry,
      }),
    ).toBeUndefined();
    expect(
      createConfiguredTuiBusinessTelemetry({
        configEnabled: true,
        environment: { DO_NOT_TRACK: '1' },
        telemetryOptions,
        createTelemetry,
      }),
    ).toBeUndefined();
    expect(createTelemetry).not.toHaveBeenCalled();

    expect(
      createConfiguredTuiBusinessTelemetry({
        configEnabled: true,
        environment: {},
        telemetryOptions,
        createTelemetry,
      }),
    ).toBe(telemetry);
    expect(createTelemetry).toHaveBeenCalledOnce();
  });

  it('distinguishes disabled usage previews from enabled metrics and diagnostics', () => {
    const output = JSON.parse(runAlranTelemetryCommand('preview', '0.4.12', {
      environment: {},
      readConfig: () => ({ telemetry: { enabled: false, metrics: true, diagnostics: true } }),
      readConfigPath: () => '/tmp/config.yaml',
    }));
    expect(output).toMatchObject({
      request: null,
      channels: {
        usage: { enabled: false },
        metrics: { enabled: true },
        diagnostics: { enabled: true },
      },
      message: 'Usage telemetry is disabled. No business telemetry request will be sent.',
    });
  });

  it('reports disabled status and exposes status and preview CLI subcommands', async () => {
    const output = runAlranTelemetryCommand('preview', '0.4.12', {
      environment: {},
      readConfig: () => ({ telemetry: { enabled: false } }),
      readConfigPath: () => '/tmp/config.yaml',
    });
    expect(JSON.parse(output)).toMatchObject({ enabled: false, request: null });
    const enabledOutput = runAlranTelemetryCommand('preview', '0.4.12', {
      environment: {},
      readConfig: () => ({ telemetry: { enabled: true } }),
      readConfigPath: () => '/tmp/config.yaml',
      resolveEnvironment: () => ({ region: 'en', buildEnv: 'prod' }),
      now: () => 789,
      randomId: () => 'preview-event',
    });
    expect(JSON.parse(enabledOutput)).toMatchObject({
      enabled: true,
      request: {
        // No reporting endpoint is configured: the preview says where the request would go — nowhere.
        endpoint: null,
        payload: {
          identities: { $identity_cookie_id: 'preview-event' },
          distinct_id: 'preview-event',
          event: 'tui_launch',
          time: 789,
        },
      },
    });

    const runTelemetry = vi.fn(async () => undefined);
    for (const action of ['status', 'preview'] as const) {
      const program = createTuiProgram({
        version: '0.4.12',
        launchTui: vi.fn(async () => undefined),
        runExec: vi.fn(async () => undefined),
        runLogin: vi.fn(async () => undefined),
        runLogout: vi.fn(async () => undefined),
        runUpdate: vi.fn(async () => undefined),
        runTelemetry,
      });
      await program.parseAsync(['node', 'alran', 'telemetry', action]);
    }
    expect(runTelemetry.mock.calls).toEqual([['status'], ['preview']]);
  });
});

function decodeRequestBody(init: RequestInit): SensorsPayload {
  const parameters = new URLSearchParams(String(init.body));
  const data = parameters.get('data');
  if (!data) throw new Error('Missing telemetry payload.');
  return JSON.parse(Buffer.from(data, 'base64').toString('utf8')) as SensorsPayload;
}
