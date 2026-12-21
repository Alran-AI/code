import type { TranscriptCell, TranscriptCellKind, TranscriptCellUpdate } from './model.js';
import type {
  TranscriptCellLocation,
  TranscriptProjectionSource,
  TranscriptTurnRange,
} from './projection-window.js';

export interface TranscriptActivitySource {
  readonly length: number;
  findVisibleError(error: string): { readonly turnId?: string } | undefined;
  latestSettledFailure(): { readonly turnId?: string } | undefined;
  hasConcreteTurnActivity(turnId: string): boolean;
  /** Whether the model is thinking right now: a thinking cell still in flight. */
  hasActiveThinking(turnId: string): boolean;
}

export class TranscriptStore implements TranscriptProjectionSource, TranscriptActivitySource {
  private readonly orderedIds: string[] = [];
  private readonly cells = new Map<string, TranscriptCell>();
  private readonly indexById = new Map<string, number>();
  private readonly turnStarts: number[] = [];
  private readonly idsByTurn = new Map<string, Set<string>>();
  private readonly unassignedUserIds = new Set<string>();
  private readonly optimisticUserIds = new Set<string>();
  private readonly userIdsBySourceMessage = new Map<string, Set<string>>();
  private readonly pendingSteerIds = new Set<string>();
  private readonly pendingTextDeltas = new Map<string, string>();
  private readonly kindCounts = new Map<TranscriptCellKind, number>();
  private revisionValue = 0;
  private readonly cellRevisions = new Map<string, number>();

  constructor(initialCells: readonly TranscriptCell[] = []) {
    for (const cell of initialCells) {
      this.upsert(cell);
    }
  }

  get(id: string): TranscriptCell | undefined {
    const cell = this.cells.get(id);
    return cell ? { ...cell } : undefined;
  }

  get length(): number {
    return this.orderedIds.length;
  }

  get revision(): number {
    return this.revisionValue;
  }

  cellRevision(cell: TranscriptCell): number | undefined {
    return this.cells.get(cell.id) === cell ? this.cellRevisions.get(cell.id) : undefined;
  }

  /** Counts a cell kind without cloning the full transcript snapshot. */
  countByKind(kind: TranscriptCellKind): number {
    return this.kindCounts.get(kind) ?? 0;
  }

  /** Returns the current Turn's cells without cloning unrelated history. */
  cellsForTurn(turnId: string): TranscriptCell[] {
    return this.cellsForIds(this.idsByTurn.get(turnId));
  }

  /**
   * Returns only plausible user-message echoes without cloning unrelated history.
   * Optimistic messages are included even when Runtime has assigned them to a
   * different Turn than the live event currently being projected.
   */
  userMessageCandidates(turnId: string, sourceMessageId?: string): TranscriptCell[] {
    const ids = new Set(this.idsByTurn.get(turnId) ?? []);
    for (const id of this.unassignedUserIds) ids.add(id);
    for (const id of this.optimisticUserIds) ids.add(id);
    const canonicalTurnUser = this.cells.get(`user:${turnId}`);
    if (canonicalTurnUser?.kind === 'user') ids.add(canonicalTurnUser.id);
    if (sourceMessageId) {
      for (const id of this.userIdsBySourceMessage.get(sourceMessageId) ?? []) ids.add(id);
    }
    return this.cellsForIds(ids).filter((cell) => cell.kind === 'user');
  }

  /** Returns active queued User cells without walking or cloning settled history. */
  pendingSteerCells(): TranscriptCell[] {
    return this.cellsForIds(this.pendingSteerIds);
  }

  /**
   * Moves all active pending steers to the tail in one index rebuild, keeping
   * their current transcript order. Repeated stream deltas are a no-op while
   * the pending cells remain at the tail.
   */
  movePendingSteersToEnd(): boolean {
    const ids = [...this.pendingSteerIds]
      .filter((id) => this.indexById.has(id))
      .sort(
        (left, right) =>
          (this.indexById.get(left) ?? Number.MAX_SAFE_INTEGER) -
          (this.indexById.get(right) ?? Number.MAX_SAFE_INTEGER),
      );
    return this.moveIdsToEndInOrder(ids);
  }

  /** The cell immediately before another cell in current transcript order. */
  previousCell(id: string): TranscriptCell | undefined {
    const index = this.indexById.get(id);
    return index === undefined || index <= 0 ? undefined : this.cellAt(index - 1);
  }

  findFirstByKindAndTurn(kind: TranscriptCellKind, turnId: string): TranscriptCell | undefined {
    for (const cell of this.cellsForTurn(turnId)) if (cell.kind === kind) return cell;
    return undefined;
  }

  findLastByKind(kind: TranscriptCellKind): TranscriptCell | undefined {
    for (let index = this.orderedIds.length - 1; index >= 0; index -= 1) {
      const cell = this.cellAt(index);
      if (cell?.kind === kind) return cell;
    }
    return undefined;
  }

  /** Finds an index without materializing a snapshot of every TranscriptCell. */
  findLastIndexMatching(predicate: (cell: TranscriptCell) => boolean): number {
    for (let index = this.orderedIds.length - 1; index >= 0; index -= 1) {
      const cell = this.cellAt(index);
      if (cell && predicate(cell)) return index;
    }
    return -1;
  }

  /** Returns live cell references from an ordered tail range, not deep copies. */
  cellsFrom(index: number): TranscriptCell[] {
    const start = Math.max(0, Math.min(this.orderedIds.length, Math.trunc(index)));
    const result: TranscriptCell[] = [];
    for (let cursor = start; cursor < this.orderedIds.length; cursor += 1) {
      const cell = this.cellAt(cursor);
      if (cell) result.push(cell);
    }
    return result;
  }

  get turnCount(): number {
    return this.turnStarts.length;
  }

  cellAt(index: number): TranscriptCell | undefined {
    const id = this.orderedIds[index];
    return id === undefined ? undefined : this.cells.get(id);
  }

  locateCell(id: string): TranscriptCellLocation | undefined {
    const index = this.indexById.get(id);
    if (index === undefined) return undefined;
    return { index, turnIndex: this.findTurnIndex(index) };
  }

  turnRange(turnIndex: number): TranscriptTurnRange | undefined {
    const start = this.turnStarts[turnIndex];
    if (start === undefined) return undefined;
    return {
      start,
      end: this.turnStarts[turnIndex + 1] ?? this.orderedIds.length,
    };
  }

  snapshot(): TranscriptCell[] {
    return this.orderedIds.flatMap((id) => {
      const cell = this.cells.get(id);
      return cell ? [{ ...cell }] : [];
    });
  }

  findVisibleError(error: string): { readonly turnId?: string } | undefined {
    for (let index = this.orderedIds.length - 1; index >= 0; index -= 1) {
      const cell = this.cellAt(index);
      if (cell?.kind !== 'error' || cell.content.trim() !== error) continue;
      return cell.turnId ? { turnId: cell.turnId } : {};
    }
    return undefined;
  }

  latestSettledFailure(): { readonly turnId?: string } | undefined {
    for (let index = this.orderedIds.length - 1; index >= 0; index -= 1) {
      const cell = this.cellAt(index);
      if (!cell?.turnId) continue;
      if (cell.status === 'pending' || cell.status === 'running') return undefined;
      if (cell.kind === 'error' && cell.status === 'failed') return { turnId: cell.turnId };
      return undefined;
    }
    return undefined;
  }

  hasConcreteTurnActivity(turnId: string): boolean {
    for (let index = this.orderedIds.length - 1; index >= 0; index -= 1) {
      const cell = this.cellAt(index);
      if (!cell || cell.turnId !== turnId) continue;
      if (cell.status !== 'pending' && cell.status !== 'running') continue;
      if (cell.kind === 'tool') return true;
      if (
        (cell.kind === 'thinking' ||
          cell.kind === 'assistant' ||
          cell.kind === 'assistant-preamble') &&
        cell.content.trim()
      ) {
        return true;
      }
    }
    return false;
  }

  hasActiveThinking(turnId: string): boolean {
    for (let index = this.orderedIds.length - 1; index >= 0; index -= 1) {
      const cell = this.cellAt(index);
      if (!cell || cell.turnId !== turnId) continue;
      if (cell.kind === 'thinking' && (cell.status === 'pending' || cell.status === 'running')) {
        return true;
      }
    }
    return false;
  }

  upsert(update: TranscriptCellUpdate): TranscriptCell {
    const current = this.cells.get(update.id);
    const next = current ? mergeCell(current, update) : requireCompleteCell(update);

    if (!current) {
      const index = this.orderedIds.length;
      const previous = this.cellAt(index - 1);
      this.orderedIds.push(next.id);
      this.indexById.set(next.id, index);
      if (!previous || turnKey(previous) !== turnKey(next)) this.turnStarts.push(index);
    }
    if (current) this.unindexCell(current);
    this.cells.set(next.id, next);
    this.indexCell(next);
    if (!current) this.adjustKindCount(next.kind, 1);
    else if (current.kind !== next.kind) {
      this.adjustKindCount(current.kind, -1);
      this.adjustKindCount(next.kind, 1);
    }
    if (current && turnKey(current) !== turnKey(next)) this.rebuildIndexes();
    this.revisionValue += 1;
    this.cellRevisions.set(next.id, this.revisionValue);
    return { ...next };
  }

  remove(id: string): boolean {
    const existing = this.cells.get(id);
    if (!existing) return false;
    this.unindexCell(existing);
    this.cells.delete(id);
    this.adjustKindCount(existing.kind, -1);
    this.cellRevisions.delete(id);
    const index = this.orderedIds.indexOf(id);
    if (index >= 0) this.orderedIds.splice(index, 1);
    this.pendingTextDeltas.delete(id);
    this.rebuildIndexes();
    this.revisionValue += 1;
    return true;
  }

  moveBefore(id: string, anchorId: string): boolean {
    const sourceIndex = this.indexById.get(id);
    const anchorIndex = this.indexById.get(anchorId);
    if (
      sourceIndex === undefined ||
      anchorIndex === undefined ||
      sourceIndex === anchorIndex ||
      sourceIndex + 1 === anchorIndex
    ) {
      return false;
    }
    this.orderedIds.splice(sourceIndex, 1);
    const nextAnchorIndex = this.orderedIds.indexOf(anchorId);
    this.orderedIds.splice(nextAnchorIndex, 0, id);
    this.rebuildIndexes();
    this.revisionValue += 1;
    return true;
  }

  moveToEnd(id: string): boolean {
    const sourceIndex = this.indexById.get(id);
    if (sourceIndex === undefined || sourceIndex === this.orderedIds.length - 1) return false;
    this.orderedIds.splice(sourceIndex, 1);
    this.orderedIds.push(id);
    this.rebuildIndexes();
    this.revisionValue += 1;
    return true;
  }

  queueTextDelta(id: string, delta: string): void {
    if (!delta) return;
    if (!this.cells.has(id)) {
      throw new Error(`Cannot queue transcript delta for unknown cell: ${id}`);
    }
    this.pendingTextDeltas.set(id, `${this.pendingTextDeltas.get(id) ?? ''}${delta}`);
  }

  flushTextDeltas(updatedAtMs: number): string[] {
    const updatedIds: string[] = [];

    for (const [id, delta] of this.pendingTextDeltas) {
      const cell = this.cells.get(id);
      if (!cell) continue;
      this.cells.set(id, {
        ...cell,
        content: `${cell.content}${delta}`,
        updatedAtMs,
      });
      updatedIds.push(id);
      this.cellRevisions.set(id, this.revisionValue + 1);
    }

    this.pendingTextDeltas.clear();
    if (updatedIds.length > 0) this.revisionValue += 1;
    return updatedIds;
  }

  clear(): void {
    const hadCells = this.orderedIds.length > 0;
    this.orderedIds.length = 0;
    this.cells.clear();
    this.kindCounts.clear();
    this.idsByTurn.clear();
    this.unassignedUserIds.clear();
    this.optimisticUserIds.clear();
    this.userIdsBySourceMessage.clear();
    this.pendingSteerIds.clear();
    this.cellRevisions.clear();
    this.indexById.clear();
    this.turnStarts.length = 0;
    this.pendingTextDeltas.clear();
    if (hadCells) this.revisionValue += 1;
  }

  replaceDurableProjection(projectDurable: () => void): void {
    const current = this.snapshot();
    let durableBefore = 0;
    const retained = current.flatMap((cell, index) => {
      if (!cell.ephemeral) {
        durableBefore += 1;
        return [];
      }
      return [
        {
          cell,
          previousDurable: findDurableCell(current, index, -1),
          nextDurable: findDurableCell(current, index, 1),
          durableBefore,
        },
      ];
    });

    const previousTurns = new Set(
      current.flatMap((cell) => (!cell.ephemeral && cell.turnId ? [cell.turnId] : [])),
    );

    this.clear();
    try {
      projectDurable();
    } finally {
      const projectedDurableIds = this.orderedIds.filter((id) => !this.cells.get(id)?.ephemeral);
      const projectedTurns = new Set(
        projectedDurableIds.flatMap((id) => {
          const turnId = this.cells.get(id)?.turnId;
          return turnId ? [turnId] : [];
        }),
      );
      const firstByMessage = new Map<string, number>();
      const lastByMessage = new Map<string, number>();
      const firstByTurn = new Map<string, number>();
      projectedDurableIds.forEach((id, index) => {
        const cell = this.cells.get(id);
        if (cell?.sourceMessageId) {
          if (!firstByMessage.has(cell.sourceMessageId))
            firstByMessage.set(cell.sourceMessageId, index);
          lastByMessage.set(cell.sourceMessageId, index);
        }
        if (cell?.turnId && !firstByTurn.has(cell.turnId)) firstByTurn.set(cell.turnId, index);
      });
      // Turn ids are comparable when at least one earlier turn is still projected.
      const comparableTurns = [...previousTurns].some((turnId) => projectedTurns.has(turnId));
      // An edit removes later turns from history. One-time feedback of a removed turn
      // (its run duration, terminal error or shell block) has nowhere to go and is
      // dropped instead of being placed by position in an unrelated spot (#426).
      const removedTurn = (cell: TranscriptCell): boolean =>
        comparableTurns &&
        isTurnFeedback(cell) &&
        previousTurns.has(cell.turnId ?? '') &&
        !projectedTurns.has(cell.turnId ?? '');
      let turnEnds: Map<string, number> | undefined;
      const lastIndexOfTurn = (): Map<string, number> => {
        if (turnEnds) return turnEnds;
        turnEnds = new Map();
        this.orderedIds.forEach((id, index) => {
          const turnId = this.cells.get(id)?.turnId;
          if (turnId) turnEnds?.set(turnId, index);
        });
        return turnEnds;
      };
      const anchors = retained.map(
        ({ cell, previousDurable, nextDurable, durableBefore: durableCountBefore }) => {
          const previousDurableId = previousDurable?.id;
          const nextDurableId = nextDurable?.id;
          if (nextDurableId && this.cells.has(nextDurableId)) return nextDurableId;
          if (previousDurableId) {
            const previousIndex = this.indexById.get(previousDurableId);
            if (previousIndex !== undefined) return this.orderedIds[previousIndex + 1];
          }
          // Live and history projections use different cell ids. A turn-scoped
          // cell (a run-duration note, a terminal error) stays after its turn,
          // so notes kept in history do not drift or stack up (#426).
          const turnEnd = cell.turnId ? lastIndexOfTurn().get(cell.turnId) : undefined;
          if (turnEnd !== undefined) return this.orderedIds[turnEnd + 1];
          const nextMessage = nextDurable?.sourceMessageId
            ? firstByMessage.get(nextDurable.sourceMessageId)
            : undefined;
          if (nextMessage !== undefined) return projectedDurableIds[nextMessage];
          const previousMessage = previousDurable?.sourceMessageId
            ? lastByMessage.get(previousDurable.sourceMessageId)
            : undefined;
          if (previousMessage !== undefined) return projectedDurableIds[previousMessage + 1];
          // Local notices have no turn of their own. Keep them beside the same
          // surrounding turn when live cells collapse into a different history shape.
          const previousTurnEnd = previousDurable?.turnId
            ? lastIndexOfTurn().get(previousDurable.turnId)
            : undefined;
          if (previousTurnEnd !== undefined) return this.orderedIds[previousTurnEnd + 1];
          const nextTurnStart = nextDurable?.turnId
            ? firstByTurn.get(nextDurable.turnId)
            : undefined;
          if (nextTurnStart !== undefined) return projectedDurableIds[nextTurnStart];
          return projectedDurableIds[durableCountBefore];
        },
      );
      retained.forEach(({ cell, previousDurable, nextDurable }, index) => {
        if (this.cells.has(cell.id) || removedTurn(cell)) return;
        if (
          cell.kind === 'warning' &&
          (comparableTurns || projectedDurableIds.length === 0) &&
          (previousDurable?.turnId || nextDurable?.turnId) &&
          !projectedTurns.has(previousDurable?.turnId ?? '') &&
          !projectedTurns.has(nextDurable?.turnId ?? '')
        )
          return;
        this.upsert(cell);
        const anchor = anchors[index];
        if (anchor) this.moveBefore(cell.id, anchor);
      });
    }
  }

  private moveIdsToEndInOrder(ids: readonly string[]): boolean {
    if (ids.length === 0) return false;

    const tailStart = this.orderedIds.length - ids.length;
    let alreadyTrailing = tailStart >= 0;
    for (let index = 0; alreadyTrailing && index < ids.length; index += 1) {
      alreadyTrailing = this.orderedIds[tailStart + index] === ids[index];
    }
    if (alreadyTrailing) return false;

    const moving = new Set(ids);
    let writeIndex = 0;
    for (const id of this.orderedIds) {
      if (!moving.has(id)) this.orderedIds[writeIndex++] = id;
    }
    for (const id of ids) this.orderedIds[writeIndex++] = id;

    this.rebuildIndexes();
    this.revisionValue += 1;
    return true;
  }

  private cellsForIds(ids: ReadonlySet<string> | undefined): TranscriptCell[] {
    if (!ids || ids.size === 0) return [];
    return [...ids]
      .sort(
        (left, right) =>
          (this.indexById.get(left) ?? Number.MAX_SAFE_INTEGER) -
          (this.indexById.get(right) ?? Number.MAX_SAFE_INTEGER),
      )
      .flatMap((id) => {
        const cell = this.cells.get(id);
        return cell ? [cell] : [];
      });
  }

  private indexCell(cell: TranscriptCell): void {
    if (cell.turnId) {
      let ids = this.idsByTurn.get(cell.turnId);
      if (!ids) {
        ids = new Set();
        this.idsByTurn.set(cell.turnId, ids);
      }
      ids.add(cell.id);
    }
    if (cell.kind === 'user') {
      if (!cell.turnId) this.unassignedUserIds.add(cell.id);
      if (cell.id.startsWith('optimistic:user:')) this.optimisticUserIds.add(cell.id);
      if (cell.sourceMessageId) {
        let ids = this.userIdsBySourceMessage.get(cell.sourceMessageId);
        if (!ids) {
          ids = new Set();
          this.userIdsBySourceMessage.set(cell.sourceMessageId, ids);
        }
        ids.add(cell.id);
      }
    }
    if (isActivePendingSteer(cell)) this.pendingSteerIds.add(cell.id);
  }

  private unindexCell(cell: TranscriptCell): void {
    if (cell.turnId) {
      const ids = this.idsByTurn.get(cell.turnId);
      ids?.delete(cell.id);
      if (ids?.size === 0) this.idsByTurn.delete(cell.turnId);
    }
    this.unassignedUserIds.delete(cell.id);
    this.optimisticUserIds.delete(cell.id);
    if (cell.sourceMessageId) {
      const ids = this.userIdsBySourceMessage.get(cell.sourceMessageId);
      ids?.delete(cell.id);
      if (ids?.size === 0) this.userIdsBySourceMessage.delete(cell.sourceMessageId);
    }
    this.pendingSteerIds.delete(cell.id);
  }

  private adjustKindCount(kind: TranscriptCellKind, delta: number): void {
    const count = (this.kindCounts.get(kind) ?? 0) + delta;
    if (count > 0) this.kindCounts.set(kind, count);
    else this.kindCounts.delete(kind);
  }

  private findTurnIndex(cellIndex: number): number {
    let low = 0;
    let high = this.turnStarts.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((this.turnStarts[middle] ?? 0) <= cellIndex) low = middle + 1;
      else high = middle;
    }
    return Math.max(0, low - 1);
  }

  private rebuildIndexes(): void {
    this.indexById.clear();
    this.turnStarts.length = 0;
    let previousTurn: string | undefined;
    this.orderedIds.forEach((id, index) => {
      this.indexById.set(id, index);
      const cell = this.cells.get(id);
      if (!cell) return;
      const turn = turnKey(cell);
      if (turn !== previousTurn) this.turnStarts.push(index);
      previousTurn = turn;
    });
  }
}

function isActivePendingSteer(cell: TranscriptCell): boolean {
  return (
    cell.kind === 'user' &&
    cell.userPresentation === 'pending-steer' &&
    (cell.status === 'pending' || cell.status === 'running')
  );
}

function findDurableCell(
  cells: readonly TranscriptCell[],
  startIndex: number,
  direction: -1 | 1,
): TranscriptCell | undefined {
  for (let index = startIndex + direction; index >= 0 && index < cells.length; index += direction) {
    const cell = cells[index];
    if (cell && !cell.ephemeral) return cell;
  }
  return undefined;
}

function isTurnFeedback(cell: TranscriptCell): boolean {
  return (
    cell.kind === 'turn-duration' ||
    (cell.ephemeral === true && (cell.kind === 'error' || cell.kind === 'shell'))
  );
}

function turnKey(cell: TranscriptCell): string {
  return cell.turnId?.trim() || `cell:${cell.id}`;
}

function mergeCell(current: TranscriptCell, update: TranscriptCellUpdate): TranscriptCell {
  return {
    ...current,
    ...update,
    id: current.id,
    createdAtMs: current.createdAtMs,
  };
}

function requireCompleteCell(update: TranscriptCellUpdate): TranscriptCell {
  if (
    update.kind === undefined ||
    update.status === undefined ||
    update.content === undefined ||
    update.createdAtMs === undefined
  ) {
    throw new Error(`New transcript cell ${update.id} is missing required fields`);
  }

  return {
    ...update,
    kind: update.kind,
    status: update.status,
    content: update.content,
    createdAtMs: update.createdAtMs,
    updatedAtMs: update.updatedAtMs ?? update.createdAtMs,
  };
}
