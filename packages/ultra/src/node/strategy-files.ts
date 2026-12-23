/** Strategies that users have written themselves, next to the ones Ultra brings. */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseStrategy, STRATEGIES, type Strategy } from '../policy/index.js';

/** Later directories win. A file that cannot be read is an error, because it may hold a limit. */
export function loadStrategies(dirs: readonly string[]): readonly Strategy[] {
  const own = dirs.filter((dir) => existsSync(dir)).flatMap((dir) =>
    readdirSync(dir).filter((name) => name.endsWith('.md')).sort().map((name) => {
      const file = path.join(dir, name);
      return parseStrategy(readFileSync(file, 'utf8'), file);
    }));
  return [...new Map([...STRATEGIES, ...own].map((strategy) => [strategy.name, strategy])).values()];
}
