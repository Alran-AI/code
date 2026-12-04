import {
  resolveTranscriptCellDisplayMode,
  type TranscriptCell,
  type TranscriptDisplayMode,
} from '../model.js';

export type TranscriptMainMode = 'compact' | 'detailed';

export interface TranscriptDisplayModeResolver {
  readonly revision: number;
  resolveMainDisplayMode(cell: TranscriptCell, groupKey?: string): TranscriptDisplayMode;
  toggleMainMode?(): TranscriptMainMode;
  readonly mainMode?: TranscriptMainMode;
  isGroupExpanded?(groupKey: string): boolean;
  toggleGroup?(groupKey: string): boolean;
}

export interface TranscriptPresentationControllerOptions {
  initialMode?: TranscriptMainMode;
  /** Invoked after the main (normal/verbose) mode changes. Used to persist the preference. */
  onModeChange?: (mode: TranscriptMainMode) => void;
}

/**
 * Presentation state for the transcript rail: the global normal/verbose main mode plus
 * per-activity-group expand/collapse state.
 *
 * Group expansion is keyed by the id of the group's first cell so it is stable across
 * renders and reproducible from the durable cell list. It never mutates the underlying
 * cells; the full technical detail of every cell stays available in the store.
 */
export class TranscriptPresentationController implements TranscriptDisplayModeResolver {
  private mode: TranscriptMainMode;
  private revisionValue = 0;
  private readonly expandedGroups = new Set<string>();
  private readonly onModeChange?: (mode: TranscriptMainMode) => void;

  constructor(options: TranscriptPresentationControllerOptions = {}) {
    this.mode = options.initialMode ?? 'compact';
    this.onModeChange = options.onModeChange;
  }

  get revision(): number {
    return this.revisionValue;
  }

  get mainMode(): TranscriptMainMode {
    return this.mode;
  }

  setMainMode(mode: TranscriptMainMode): TranscriptMainMode {
    if (this.mode === mode) return this.mode;
    this.mode = mode;
    this.revisionValue += 1;
    this.onModeChange?.(mode);
    return this.mode;
  }

  toggleMainMode(): TranscriptMainMode {
    return this.setMainMode(this.mode === 'compact' ? 'detailed' : 'compact');
  }

  isGroupExpanded(groupKey: string): boolean {
    return this.expandedGroups.has(groupKey);
  }

  setGroupExpanded(groupKey: string, expanded: boolean): boolean {
    if (expanded === this.isGroupExpanded(groupKey)) return expanded;
    if (expanded) this.expandedGroups.add(groupKey);
    else this.expandedGroups.delete(groupKey);
    this.revisionValue += 1;
    return expanded;
  }

  toggleGroup(groupKey: string): boolean {
    return this.setGroupExpanded(groupKey, !this.expandedGroups.has(groupKey));
  }

  clearGroupExpansion(): void {
    if (this.expandedGroups.size === 0) return;
    this.expandedGroups.clear();
    this.revisionValue += 1;
  }

  resolveMainDisplayMode(cell: TranscriptCell, groupKey?: string): TranscriptDisplayMode {
    if (this.mode === 'detailed' && isExpandableCell(cell)) return 'expanded';
    if (cell.kind === 'tool') {
      return groupKey !== undefined && this.expandedGroups.has(groupKey) ? 'expanded' : 'collapsed';
    }
    if (cell.kind === 'thinking') {
      return cell.status === 'pending' || cell.status === 'running' ? 'preview' : 'collapsed';
    }
    return resolveTranscriptCellDisplayMode(cell);
  }
}

function isExpandableCell(cell: TranscriptCell): boolean {
  return cell.kind === 'thinking' || cell.kind === 'tool' || cell.kind === 'diff';
}
