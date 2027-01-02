import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonBytesOver } from './json-size.js';

const exact = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

afterEach(() => vi.restoreAllMocks());

describe('jsonBytesOver', () => {
  it.each([
    ['text', 'plain'],
    ['bytes that grow in JSON', '\u0000\u001f"\\\n'.repeat(50)],
    ['other scripts, emoji and half of one', 'äöü Ж ไทย € 😀 \ud83d'],
    ['numbers', [0, -0, 1.7976931348623157e308, -5e-324, Number.NaN, Number.POSITIVE_INFINITY]],
    ['what JSON leaves out', { a: undefined, b: () => 1, c: [undefined, Symbol('x')], d: null, e: [true, false] }],
    ['a date', { at: new Date(0) }],
    ['a buffer', { data: Buffer.from([1, 2, 3]) }],
    ['nesting', { a: [{ b: { c: [[[]]] } }], 'key "with" quotes': {} }],
    ['nothing', {}],
  ])('agrees with the real size at the limit: %s', (_name, value) => {
    const size = exact(value);
    expect(jsonBytesOver(value, size)).toBeUndefined();
    expect(jsonBytesOver(value, size - 1)).toBe(size);
    expect(jsonBytesOver(value, 1_000_000)).toBeUndefined();
  });

  it('does not build the JSON of what is far below the limit', () => {
    const stringify = vi.spyOn(JSON, 'stringify');
    const conversation = Array.from({ length: 500 }, (_, id) => ({ role: 'user', content: 'x'.repeat(1000), id }));
    expect(jsonBytesOver(conversation, 32_000_000)).toBeUndefined();
    expect(stringify).not.toHaveBeenCalled();
    expect(jsonBytesOver(conversation, 1_000_000)).toBeUndefined();
    expect(stringify).toHaveBeenCalledOnce();
  });

  it('fails like JSON.stringify where that fails', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => jsonBytesOver(cyclic, 1_000_000)).toThrow(TypeError);
    expect(() => jsonBytesOver({ big: 1n }, 1_000_000)).toThrow(TypeError);
  });
});
