import { describe, expect, it } from 'vitest';

import { decideInbound } from '../../src/policy.js';

describe('decideInbound', () => {
  describe('default table (no explicit setting)', () => {
    it('receiver asks + sender asks -> deliver', () => {
      expect(decideInbound({ receiver: 'asks', sender: 'asks' })).toBe('deliver');
    });
    it('receiver asks + sender bypasses -> hold', () => {
      expect(decideInbound({ receiver: 'asks', sender: 'bypass' })).toBe('hold');
    });
    it('receiver bypasses + sender asks -> hold', () => {
      expect(decideInbound({ receiver: 'bypass', sender: 'asks' })).toBe('hold');
    });
    it('receiver bypasses + sender bypasses -> deliver', () => {
      expect(decideInbound({ receiver: 'bypass', sender: 'bypass' })).toBe('deliver');
    });
  });

  describe('explicit link.inbound wins over the table', () => {
    it('accept always delivers', () => {
      expect(decideInbound({ configured: 'accept', receiver: 'asks', sender: 'bypass' })).toBe(
        'deliver',
      );
    });
    it('hold always holds', () => {
      expect(decideInbound({ configured: 'hold', receiver: 'bypass', sender: 'bypass' })).toBe(
        'hold',
      );
    });
    it('refuse always refuses', () => {
      expect(decideInbound({ configured: 'refuse', receiver: 'bypass', sender: 'bypass' })).toBe(
        'refuse',
      );
    });
  });
});
