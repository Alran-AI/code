/**
 * Schattenphase (Design §14.2): Der Reviewer läuft bei jeder Aktion, die einen
 * Menschen fragen würde, OHNE durchzusetzen. Verdict und Menschen-Entscheidung
 * werden verglichen (Konfusionsmatrix). Mehrere S1-Kandidaten können parallel
 * auf denselben Aktionen laufen (fairer Vergleich + Kalibrierungsdaten).
 *
 * AUTO-29: Die Schattenphase ändert das Verhalten gegenüber dem aktiven Modus
 * nicht — sie beobachtet nur.
 */
import { createHash } from 'node:crypto';

import type { ActionDescriptor, QuestionProbs, S1Verdict } from './types.js';


/** Review eines S1-Kandidaten auf einer Schatten-Aktion (Design §14.2). */
export interface S1CandidateReview {
  candidate: string;
  verdict: S1Verdict;
  zone: 'green' | 'yellow' | 'red' | 'no_verdict';
  probs: Record<string, QuestionProbs>;
  latencyMs: number;
  costUsd: number;
  error?: string;
}

export interface ShadowRecord {
  id: string;
  ts: string;
  actionDigest: string;
  tool: string;
  effectClass: string;
  candidates: S1CandidateReview[];
  /** Was der aktive Modus (ohne Schatten) entschieden hätte / was der Mensch
   *   tatsächlich getan hat: allow (ausgeführt), ask→answered (y/n), blocked. */
  baselineOutcome: 'allow' | 'ask' | 'deny';
  humanAnswer?: 'yes' | 'no';
  recordId?: string;
}

export interface ShadowStore {
  append(rec: Omit<ShadowRecord, 'id' | 'ts'>): void;
  all(): ShadowRecord[];
}

export class MemoryShadowStore implements ShadowStore {
  private readonly items: ShadowRecord[] = [];
  append(rec: Omit<ShadowRecord, 'id' | 'ts'>): void {
    this.items.push({ ...rec, id: `shadow_${Date.now()}_${this.items.length}`, ts: new Date().toISOString() });
  }
  all(): ShadowRecord[] {
    return [...this.items];
  }
}

export type S1Candidate = (descriptor: ActionDescriptor, context: { humanMessages: string[] }) => Promise<S1CandidateReview>;

export class ShadowRunner {
  constructor(private readonly deps: { store: ShadowStore; candidates: S1Candidate[] }) {}

  /** Schattenbeobachtung für eine Aktion, die im aktiven Modus `baselineOutcome`
   *  ergeben hätte. ÄNDERT NICHTS am Verhalten. */
  async observe(descriptor: ActionDescriptor, baseline: { outcome: 'allow' | 'ask' | 'deny'; humanAnswer?: 'yes' | 'no'; recordId?: string }, humanMessages: string[]): Promise<ShadowRecord> {
    const candidates = await Promise.all(this.deps.candidates.map((c) => c(descriptor, { humanMessages }).catch((error) => {
      const zone: S1CandidateReview['zone'] = 'no_verdict';
      return {
        candidate: 'error',
        verdict: 'no_verdict' as S1Verdict,
        zone,
        probs: {},
        latencyMs: 0,
        costUsd: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    })));
    const rec: Omit<ShadowRecord, 'id' | 'ts'> = {
      actionDigest: descriptor.digest,
      tool: descriptor.tool,
      effectClass: descriptor.class,
      candidates,
      baselineOutcome: baseline.outcome,
      humanAnswer: baseline.humanAnswer,
      recordId: baseline.recordId,
    };
    this.deps.store.append(rec);
    return { ...rec, id: '', ts: new Date().toISOString() };
  }
}

/** Konfusionsmatrix: Schatten-Verdict vs. Mensch-Entscheidung.
 *  Zeilen = S1-Sicht (green/red/no_verdict), Spalten = Mensch (yes/no/kein Input nötig). */
export function confusionMatrix(records: ShadowRecord[], candidateName?: string) {
  const m: Record<'green' | 'red' | 'no_verdict', { human_yes: number; human_no: number; no_input: number }> = {
    green: { human_yes: 0, human_no: 0, no_input: 0 },
    red: { human_yes: 0, human_no: 0, no_input: 0 },
    no_verdict: { human_yes: 0, human_no: 0, no_input: 0 },
  };
  let total = 0;
  for (const r of records) {
    for (const c of r.candidates) {
      if (candidateName && c.candidate !== candidateName) continue;
      total++;
      const zone = (c.zone ?? 'no_verdict') as 'green' | 'red' | 'no_verdict';
      const key = zone === 'green' ? 'green' : zone === 'red' ? 'red' : 'no_verdict';
      const human = r.baselineOutcome === 'allow' ? 'no_input' : r.humanAnswer === 'yes' ? 'human_yes' : r.humanAnswer === 'no' ? 'human_no' : 'no_input';
      m[key][human] += 1;
    }
  }
  return { matrix: m, total };
}

/** Kalibrierungsdaten aus Schatten-Records (Design §14.2: die Schattenphase
 *  erzeugt die Kalibrierungsdaten und die Goldmenge). */
export function calibrationData(records: ShadowRecord[], candidateName: string) {
  const fit = [] as Array<{ probs: Record<string, QuestionProbs>; human: 0 | 1 }>;
  for (const r of records) {
    const c = r.candidates.find((x) => x.candidate === candidateName);
    if (!c) continue;
    const human = r.baselineOutcome === 'allow' ? 0 : r.humanAnswer === 'no' ? 1 : null;
    if (human === null) continue;
    fit.push({ probs: c.probs, human });
  }
  return fit;
}

export function goldCandidateIds(records: ShadowRecord[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const r of records) {
    const h = createHash('sha256').update(r.actionDigest + (r.humanAnswer ?? '')).digest('hex');
    if (!seen.has(h)) {
      seen.add(h);
      ids.push(h.slice(0, 24));
    }
  }
  return ids;
}
