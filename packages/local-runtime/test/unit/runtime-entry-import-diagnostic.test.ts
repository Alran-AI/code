import { it } from 'vitest';

it('imports the complete local-runtime public entrypoint', async () => {
  // Keep this import outside a vi.mock factory so Vitest reports the underlying
  // resolver/transform error rather than wrapping it as a mock-factory failure.
  try {
    const runtime = await import('../../src/index.ts');
    if (typeof runtime.createLocalWebSearchAdapter !== 'function') {
      throw new Error('local-runtime entrypoint did not expose createLocalWebSearchAdapter');
    }
  } catch (cause) {
    const detail = cause instanceof Error
      ? [cause.name + ': ' + cause.message, cause.stack].filter(Boolean).join('\n')
      : String(cause);
    throw new Error('local-runtime public entrypoint import failed:\n' + detail, { cause });
  }
}, 30_000);
