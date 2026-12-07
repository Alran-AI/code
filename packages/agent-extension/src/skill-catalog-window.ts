interface SkillCatalogWindowState {
  readonly signature: string;
  readonly compactionKey: string;
  readonly catalog: string;
}

export interface SkillCatalogWindow {
  /** Returns the frozen catalog until the Session's history is compacted. */
  render(input: {
    readonly sessionId: string;
    readonly history: readonly unknown[];
    readonly signature: string;
    readonly createCatalog: () => string;
  }): string;
  forget(sessionId: string): void;
}

/**
 * Process-local Session windows for the `<available_skills>` system-prompt block.
 * Registry refreshes and newly installed Skills do not rewrite an active
 * Session's prefix; a committed compaction starts a new catalog generation.
 */
export function createSkillCatalogWindow(
  maxSessions = 512,
): SkillCatalogWindow {
  const sessions = new Map<string, SkillCatalogWindowState>();
  return {
    render(input) {
      const compactionKey = lastCompactionKey(input.history);
      const existing = sessions.get(input.sessionId);
      if (
        existing &&
        existing.signature === input.signature &&
        existing.compactionKey === compactionKey
      ) {
        sessions.delete(input.sessionId);
        sessions.set(input.sessionId, existing);
        return existing.catalog;
      }
      const catalog = input.createCatalog();
      sessions.delete(input.sessionId);
      sessions.set(input.sessionId, {
        signature: input.signature,
        compactionKey,
        catalog,
      });
      while (sessions.size > Math.max(1, maxSessions)) {
        const oldest = sessions.keys().next().value;
        if (oldest === undefined) break;
        sessions.delete(oldest);
      }
      return catalog;
    },
    forget(sessionId) {
      sessions.delete(sessionId);
    },
  };
}

function lastCompactionKey(history: readonly unknown[]): string {
  let key = '';
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index];
    if (!message || typeof message !== 'object') continue;
    const role = Reflect.get(message, 'role');
    if (role === 'compactionSummary') {
      key = JSON.stringify([
        index,
        role,
        Reflect.get(message, 'summary') ?? '',
        Reflect.get(message, 'timestamp') ?? null,
        Reflect.get(message, 'tokensBefore') ?? null,
      ]);
    } else {
      const marker = Reflect.get(message, 'archonCompaction');
      if (marker !== undefined) {
        key = JSON.stringify([
          index,
          marker,
          Reflect.get(message, 'timestamp') ?? null,
        ]);
      }
    }
  }
  return key;
}
