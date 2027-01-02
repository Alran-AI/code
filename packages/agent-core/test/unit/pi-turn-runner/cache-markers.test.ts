import { describe, expect, it } from 'vitest';
import { createCacheMarkers } from '../../../src/pi-turn-runner/cache-markers.js';

const marker = { type: 'ephemeral' };
const text = (value: string, marked = false) => ({
  type: 'text',
  text: value,
  ...(marked ? { cache_control: marker } : {}),
});
const count = (value: unknown) => JSON.stringify(value).split('"cache_control"').length - 1;

describe('cache markers', () => {
  it('marks the end of this request and the end of the previous one', () => {
    const place = createCacheMarkers();
    const system = () => [text('system', true)];
    const first = [{ role: 'user', content: [text('go', true)] }];
    place({ system: system(), messages: first });
    const second = {
      system: system(),
      messages: [
        { role: 'user', content: [text('go')] },
        { role: 'assistant', content: [{ type: 'tool_use', id: '1' }] },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: '1', cache_control: marker }],
        },
      ],
    };
    place(second);
    expect(second.messages.map(count)).toEqual([1, 0, 1]);
  });

  it('marks tool results of an OpenAI-compatible request', () => {
    const payload = {
      messages: [
        { role: 'system', content: [text('system', true)] },
        { role: 'user', content: [text('go', true)] },
        { role: 'assistant', content: null, tool_calls: [{ id: '1' }] },
        { role: 'tool', tool_call_id: '1', content: 'result' },
      ],
    };
    createCacheMarkers()(payload);
    expect(payload.messages.at(-1)?.content).toEqual([text('result', true)]);
  });

  it('also marks the last text, for a gateway that drops markers on tool results', () => {
    const payload = {
      messages: [
        { role: 'system', content: [text('system', true)] },
        { role: 'user', content: 'go' },
        { role: 'assistant', content: 'I will look.', tool_calls: [{ id: '1' }] },
        { role: 'tool', tool_call_id: '1', content: 'result' },
      ],
      tools: [{ type: 'function', cache_control: marker }],
    };
    createCacheMarkers()(payload);
    expect(payload.messages.map(count)).toEqual([1, 0, 1, 1]);
    expect(count(payload)).toBe(4);
  });

  it('never uses more than four markers', () => {
    const place = createCacheMarkers();
    const request = (messages: unknown[]) => ({
      system: [text('identity', true), text('system', true)],
      tools: [{ name: 'a', cache_control: marker }],
      messages,
    });
    place(request([{ role: 'user', content: [text('go', true)] }]));
    const next = request([
      { role: 'user', content: [text('go')] },
      { role: 'assistant', content: [text('hm')] },
      { role: 'user', content: [text('on', true)] },
    ]);
    place(next);
    expect(count(next)).toBe(4);
    expect(count(next.system[0])).toBe(0);
  });

  it('leaves a request without markers alone', () => {
    const payload = { messages: [{ role: 'user', content: 'go' }] };
    const before = structuredClone(payload);
    createCacheMarkers()(payload);
    expect(payload).toEqual(before);
  });
});
