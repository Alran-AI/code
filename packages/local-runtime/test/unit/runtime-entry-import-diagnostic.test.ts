import { it } from 'vitest';

it('imports the complete local-runtime public entrypoint', async () => {
  // Keep this import outside a vi.mock factory so Vitest reports the underlying
  // resolver/transform error rather than wrapping it as a mock-factory failure.
  const runtime = await import('../../src/index.ts');
  if (typeof runtime.createLocalWebSearchAdapter !== 'function') {
    throw new Error('local-runtime entrypoint did not expose createLocalWebSearchAdapter');
  }
});
