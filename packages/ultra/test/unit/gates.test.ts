import { describe, expect, it } from 'vitest';
import { detectUltraGates } from '../../src/gates.js';

describe('detectUltraGates', () => {
  it('reads the test command out of a package.json script', () => {
    const gates = detectUltraGates({ packageJson: { scripts: { test: 'vitest' } } });
    // The detected command runs the project's own script; the script's
    // contents are the project's business, not Ultra's.
    expect(gates.test.join(' ')).toMatch(/test/iu);
  });
});
