import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireImageDecode,
  configureImageDecoding,
  imageDecodeStats,
  isImageDecodeDeferral,
} from '../src/image-decode-gate.js';

function png(width: number, height: number, size = 24): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}

afterEach(() => configureImageDecoding({}));

describe('process-wide image decode gate', () => {
  it('rejects source images that exceed byte and pixel limits before decode', async () => {
    configureImageDecoding({ maxSourceBytes: 32, maxPixels: 10_000 });
    const oversizedSource = await acquireImageDecode(png(10, 10, 64));
    expect(isImageDecodeDeferral(oversizedSource)).toBe(true);
    if (isImageDecodeDeferral(oversizedSource)) {
      expect(oversizedSource.deferred).toBe('image_too_large_to_decode');
    }

    configureImageDecoding({ maxPixels: 10_000 });
    const oversizedPixels = await acquireImageDecode(png(200, 200));
    expect(isImageDecodeDeferral(oversizedPixels)).toBe(true);
    if (isImageDecodeDeferral(oversizedPixels)) {
      expect(oversizedPixels).toMatchObject({
        deferred: 'image_too_large_to_decode',
        width: 200,
        height: 200,
      });
    }
  });

  it('queues decodes in arrival order and releases memory exactly once', async () => {
    configureImageDecoding({ maxConcurrent: 1, queueTimeoutMs: 0 });
    const first = await acquireImageDecode(png(100, 100));
    expect(isImageDecodeDeferral(first)).toBe(false);
    if (isImageDecodeDeferral(first)) return;

    const secondPromise = acquireImageDecode(png(200, 200));
    expect(imageDecodeStats()).toMatchObject({
      active: 1,
      queued: 1,
      decoded: 1,
    });
    first.release();
    first.release();
    const second = await secondPromise;
    expect(isImageDecodeDeferral(second)).toBe(false);
    if (isImageDecodeDeferral(second)) return;
    expect(imageDecodeStats()).toMatchObject({
      active: 1,
      queued: 0,
      decoded: 2,
    });
    second.release();
    expect(imageDecodeStats()).toMatchObject({
      active: 0,
      queued: 0,
      decoded: 2,
    });
  });

  it('defers large images under memory pressure but permits small ones', async () => {
    configureImageDecoding({ underMemoryPressure: () => true });
    const large = await acquireImageDecode(png(3_000, 2_000));
    expect(isImageDecodeDeferral(large)).toBe(true);
    if (isImageDecodeDeferral(large))
      expect(large.deferred).toBe('memory_pressure');

    const small = await acquireImageDecode(png(1_000, 1_000));
    expect(isImageDecodeDeferral(small)).toBe(false);
    if (!isImageDecodeDeferral(small)) small.release();
  });

  it('queues an unknown-size image until it can run alone', async () => {
    configureImageDecoding({
      maxConcurrent: 1,
      memoryBudgetBytes: 512 * 1024 * 1024,
    });
    const first = await acquireImageDecode(png(100, 100));
    expect(isImageDecodeDeferral(first)).toBe(false);
    if (isImageDecodeDeferral(first)) return;
    const unknownPromise = acquireImageDecode(new Uint8Array([1, 2, 3]));
    expect(imageDecodeStats()).toMatchObject({ active: 1, queued: 1 });
    first.release();
    const unknown = await unknownPromise;
    expect(isImageDecodeDeferral(unknown)).toBe(false);
    if (!isImageDecodeDeferral(unknown)) unknown.release();
  });

  it('runs unknown-size images exclusively even when no memory budget is configured', async () => {
    configureImageDecoding({ maxConcurrent: 2, memoryBudgetBytes: 0 });
    const first = await acquireImageDecode(png(100, 100));
    expect(isImageDecodeDeferral(first)).toBe(false);
    if (isImageDecodeDeferral(first)) return;

    const unknownPromise = acquireImageDecode(new Uint8Array([1, 2, 3]));
    expect(imageDecodeStats()).toMatchObject({ active: 1, queued: 1 });
    first.release();

    const unknown = await unknownPromise;
    expect(isImageDecodeDeferral(unknown)).toBe(false);
    if (isImageDecodeDeferral(unknown)) return;
    expect(imageDecodeStats()).toMatchObject({ active: 1, queued: 0 });

    const knownPromise = acquireImageDecode(png(200, 200));
    expect(imageDecodeStats()).toMatchObject({ active: 1, queued: 1 });
    unknown.release();

    const known = await knownPromise;
    expect(isImageDecodeDeferral(known)).toBe(false);
    if (!isImageDecodeDeferral(known)) known.release();
    expect(imageDecodeStats()).toMatchObject({ active: 0, queued: 0 });
  });
});
