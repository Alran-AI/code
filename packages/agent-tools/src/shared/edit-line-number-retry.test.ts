import { describe, expect, it, vi } from 'vitest';

import {
  executeEditWithLineNumberRetry,
  normalizeEditsForLineNumberRetry,
} from './edit-line-number-retry.js';
import {
  addLineNumbers,
  stripLineNumberPrefixesFromBlock,
} from './read-postprocess.js';

describe('read-shaped line-number edit retry', () => {
  it('strips consecutive six-column prefixes while preserving the original newline', () => {
    const numbered = addLineNumbers('alpha\nbeta\n', 4);

    expect(numbered).toBe('     4→alpha\n     5→beta\n');
    expect(stripLineNumberPrefixesFromBlock(numbered)).toBe('alpha\nbeta\n');
  });

  it('rejects gaps, zero-based prefixes, and legacy tab prefixes', () => {
    expect(stripLineNumberPrefixesFromBlock('     1→first\n     3→third')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('     0→zero')).toBeNull();
    expect(stripLineNumberPrefixesFromBlock('1\t42\tAlice\n2\t43\tBob')).toBeNull();
  });

  it('preserves an unnumbered numeric TSV replacement while normalizing the read-shaped old text', () => {
    expect(normalizeEditsForLineNumberRetry([{
      oldText: addLineNumbers('42\tAlice\n43\tBob'),
      newText: '44\tCarol',
    }])).toEqual([{
      oldText: '42\tAlice\n43\tBob',
      newText: '44\tCarol',
    }]);
  });

  it('normalizes both sides only when both are read-shaped', () => {
    expect(normalizeEditsForLineNumberRetry([{
      oldText: '     1→before\n     2→old',
      newText: '     1→after\n     2→new',
    }])).toEqual([{ oldText: 'before\nold', newText: 'after\nnew' }]);
  });

  it('retries one exact-match failure once and marks the result', async () => {
    const calls: unknown[] = [];
    const tool = {
      execute: vi.fn(async (_id: string, input: unknown) => {
        calls.push(input);
        if (calls.length === 1) {
          throw new Error('Could not find the exact text in file.txt. The text may have changed.');
        }
        return { content: [{ type: 'text', text: 'updated' }], details: { source: 'test' } };
      }),
    };

    const result = await executeEditWithLineNumberRetry(tool as never, {
      path: 'file.txt',
      edits: [{ oldText: '     1→before', newText: 'after' }],
    });

    expect(tool.execute).toHaveBeenCalledTimes(2);
    expect((calls[1] as { edits: Array<{ oldText: string }> }).edits[0]?.oldText).toBe('before');
    expect(result.details).toMatchObject({
      source: 'test',
      line_number_prefixes_stripped: true,
    });
  });

  it('never retries replace_all or unrelated edit errors', async () => {
    const notFound = new Error('Could not find the exact text in file.txt. The text may have changed.');
    const replaceAllTool = { execute: vi.fn(async () => { throw notFound; }) };
    await expect(executeEditWithLineNumberRetry(replaceAllTool as never, {
      path: 'file.txt',
      edits: [{ oldText: '     1→before', newText: 'after' }],
      replacedCount: 2,
    })).rejects.toBe(notFound);
    expect(replaceAllTool.execute).toHaveBeenCalledTimes(1);

    const otherError = new Error('Permission denied');
    const failingTool = { execute: vi.fn(async () => { throw otherError; }) };
    await expect(executeEditWithLineNumberRetry(failingTool as never, {
      path: 'file.txt',
      edits: [{ oldText: '     1→before', newText: 'after' }],
    })).rejects.toBe(otherError);
    expect(failingTool.execute).toHaveBeenCalledTimes(1);
  });

  it('leaves multi-edit requests untouched', () => {
    expect(normalizeEditsForLineNumberRetry([
      { oldText: '     1→before', newText: 'after' },
      { oldText: '     1→other', newText: 'changed' },
    ])).toBeNull();
  });
});
