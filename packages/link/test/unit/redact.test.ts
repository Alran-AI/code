import { describe, expect, it } from 'vitest';

import { redactSecrets } from '../../src/redact.js';

describe('redactSecrets', () => {
  it('redacts key=value style credentials', () => {
    expect(redactSecrets('token: abcdef123456')).toBe('token: [redacted]');
    expect(redactSecrets('password=hunter22')).toBe('password=[redacted]');
    expect(redactSecrets('API_KEY = "sk-something123"')).toBe('API_KEY = [redacted]');
    expect(redactSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig')).toBe(
      'Authorization: [redacted]',
    );
  });

  it('redacts well-known opaque credential prefixes', () => {
    expect(redactSecrets('use sk-abcdef1234567890abcdef to call the api')).toBe(
      'use [redacted] to call the api',
    );
    expect(redactSecrets('ghp_abcdefghijklmnopqrstuvwxyz1234567890')).toBe('[redacted]');
    expect(redactSecrets('AKIAIOSFODNN7EXAMPLE')).toBe('[redacted]');
  });

  it('redacts long hex blobs', () => {
    const hex = 'a'.repeat(32);
    expect(redactSecrets(`sha is ${hex} done`)).toBe('sha is [redacted] done');
  });

  it('redacts long mixed base64 blobs', () => {
    const blob = 'Abcdef1234567890Abcdef1234567890Abcdef1234567890Abcdef';
    expect(redactSecrets(blob)).toBe('[redacted]');
  });

  it('leaves normal prose untouched', () => {
    const text = 'The fix is in packages/link/src/server.ts and it works now.';
    expect(redactSecrets(text)).toBe(text);
  });

  it('leaves short hex words untouched', () => {
    expect(redactSecrets('deadbeef coffee')).toBe('deadbeef coffee');
  });

  it('handles empty input', () => {
    expect(redactSecrets('')).toBe('');
  });
});
