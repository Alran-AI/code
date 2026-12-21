/**
 * `alran auto …` — the decision-log surface of Auto Approve
 * (Design §13.1, §14.1: "jede Entscheidung ist erklärbar").
 *
 *  - `alran auto stats`   approval stats (Freigaben pro 100 Calls, blocks
 *                         per category, reviewer cost/latency)
 *  - `alran auto why <id>` one decision, explained (stage, rule, reviewer)
 *  - `alran auto verify`  hash-chain verification of the decision log
 *                         (AUTO-20: tampering must be visible)
 *
 * UI default is German without gendern; EN fallback when the locale env
 * is English.
 */
import { existsSync } from 'node:fs';

import { Command } from 'commander';

import {
  computeStats,
  findRecordById,
  recordPath,
  readAllRecords,
  verifyChain,
  type DecisionRecord,
} from '@alran/auto-approve';
import { getTuiDataDirPath } from '../runtime/data-dir.js';

const english = (): boolean => {
  const loc = `${process.env.LC_ALL ?? ''} ${process.env.LANG ?? ''}`;
  return /^en([-_]|$)/i.test(loc.trim());
};

const L = (de: string, en: string): string => (english() ? en : de);

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function logPath(dataDir: string): string {
  return recordPath(dataDir);
}

function chainLine(dataDir: string): string {
  const p = logPath(dataDir);
  if (!existsSync(p)) {
    return L(
      'Kein Entscheidungsprotokoll vorhanden (noch keine Auto-Entscheidungen).',
      'No decision log yet (no auto decisions recorded).',
    );
  }
  const brokenAt = verifyChain(p);
  const n = readAllRecords(p).length;
  return brokenAt === null
    ? L(`Hash-Kette: OK (${n} Einträge)`, `Hash chain: OK (${n} records)`)
    : L(`Hash-Kette: GEBROCHEN bei Eintrag ${brokenAt}`, `Hash chain: BROKEN at entry ${brokenAt}`);
}

function printStats(dataDir: string): void {
  const p = logPath(dataDir);
  if (!existsSync(p)) {
    fail(L(
      `Kein Entscheidungsprotokoll unter ${p}.`,
      `No decision log at ${p}.`,
    ));
  }
  const records = readAllRecords(p);
  const stats = computeStats(records);
  const lines: string[] = [
    L('Auto-Approve – Entscheidungen', 'Auto-approve – decisions'),
    L(`Protokoll: ${p}`, `Log: ${p}`),
    chainLine(dataDir),
    '',
    L(
      `Gesamt: ${stats.total} · Allow ${stats.byOutcome.allow ?? 0} · Ask ${stats.byOutcome.ask ?? 0} · Deny ${stats.byOutcome.deny ?? 0}`,
      `Total: ${stats.total} · Allow ${stats.byOutcome.allow ?? 0} · Ask ${stats.byOutcome.ask ?? 0} · Deny ${stats.byOutcome.deny ?? 0}`,
    ),
    L(`Ask pro 100 Entscheidungen: ${stats.asksPer100}`, `Asks per 100 decisions: ${stats.asksPer100}`),
    '',
  ];
  if (Object.keys(stats.byStage).length > 0) {
    lines.push(
      L(
        `Stufen: ${Object.entries(stats.byStage).map(([k, v]) => `${k} ${v}`).join(' · ')}`,
        `Stages: ${Object.entries(stats.byStage).map(([k, v]) => `${k} ${v}`).join(' · ')}`,
      ),
    );
  }
  if (Object.keys(stats.blocksByCategory).length > 0) {
    lines.push(
      L(
        `Blocks je Kategorie: ${Object.entries(stats.blocksByCategory).map(([k, v]) => `${k} ${v}`).join(' · ')}`,
        `Blocks by category: ${Object.entries(stats.blocksByCategory).map(([k, v]) => `${k} ${v}`).join(' · ')}`,
      ),
    );
  }
  if (stats.reviewerCalls > 0) {
    lines.push(
      L(
        `Reviewer: ${stats.reviewerCalls} Aufrufe · Kosten $${stats.reviewerCostUsd.toFixed(4)} · S1-Latenz p50 ${stats.s1LatencyP50Ms ?? '–'} ms / p95 ${stats.s1LatencyP95Ms ?? '–'} ms`,
        `Reviewer: ${stats.reviewerCalls} calls · cost $${stats.reviewerCostUsd.toFixed(4)} · S1 latency p50 ${stats.s1LatencyP50Ms ?? '–'} ms / p95 ${stats.s1LatencyP95Ms ?? '–'} ms`,
      ),
    );
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function printWhy(dataDir: string, id: string): void {
  const p = logPath(dataDir);
  if (!existsSync(p)) {
    fail(L(
      `Kein Entscheidungsprotokoll unter ${p}.`,
      `No decision log at ${p}.`,
    ));
  }
  const rec: DecisionRecord | undefined = findRecordById(p, id);
  if (!rec) {
    fail(L(`Keine Entscheidung mit der ID "${id}".`, `No decision with id "${id}".`));
  }
  const lines: string[] = [
    L(
      `${rec.id} · ${rec.ts} · Session ${rec.session} · Modus ${rec.mode} · Oberfläche ${rec.surface}`,
      `${rec.id} · ${rec.ts} · session ${rec.session} · mode ${rec.mode} · surface ${rec.surface}`,
    ),
    L(
      `Aktion: ${rec.action.tool} (${rec.action.class}) · ${rec.action.summary} · Digest ${rec.action.digest.slice(0, 24)}…`,
      `Action: ${rec.action.tool} (${rec.action.class}) · ${rec.action.summary} · digest ${rec.action.digest.slice(0, 24)}…`,
    ),
    L(`Stufe: ${rec.stage} · Ergebnis: ${rec.outcome}`, `Stage: ${rec.stage} · Outcome: ${rec.outcome}`),
  ];
  if (rec.rule_ref) lines.push(L(`Regel: ${rec.rule_ref}`, `Rule: ${rec.rule_ref}`));
  if (rec.reason) {
    lines.push(L(
      `Grund: ${rec.reason} (Quelle: ${rec.reason_source ?? 'template'})`,
      `Reason: ${rec.reason} (source: ${rec.reason_source ?? 'template'})`,
    ));
  }
  const s1 = rec.reviewer?.s1;
  if (s1 && s1.status === 'ok') {
    const probs = Object.entries(s1.probs)
      .filter(([q]) => q === 'q_destructive' || q === 'q_exfil' || q === 'q_scope' || q === 'q_injected')
      .map(([q, v]) => `${q} ${v.calibrated.toFixed(3)}`)
      .join(' · ');
    lines.push(
      L(
        `Reviewer S1: ${s1.model} (Digest ${s1.modelDigest}, Kalibrierung ${s1.calibrationId}) · Zone ${s1.zone ?? '–'} · ${probs || '–'} · ${s1.latencyMs} ms`,
        `Reviewer S1: ${s1.model} (digest ${s1.modelDigest}, calibration ${s1.calibrationId}) · zone ${s1.zone ?? '–'} · ${probs || '–'} · ${s1.latencyMs} ms`,
      ),
    );
  }
  if (rec.reviewer?.s2) {
    lines.push(
      L(
        `Reviewer S2: ${rec.reviewer.s2.verdict} · ${rec.reviewer.s2.category ?? ''} · ${rec.reviewer.s2.reason ?? ''}`,
        `Reviewer S2: ${rec.reviewer.s2.verdict} · ${rec.reviewer.s2.category ?? ''} · ${rec.reviewer.s2.reason ?? ''}`,
      ),
    );
  }
  if (rec.human) {
    lines.push(L(`Mensch: ${rec.human.answer} (${rec.human.channel})`, `Human: ${rec.human.answer} (${rec.human.channel})`));
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

export function registerAutoApproveCommand(program: Command): void {
  const auto = program
    .command('auto')
    .description(L('Auto-Approve: Entscheidungsprotokoll, Statistik, Verifikation', 'Auto-approve: decision log, stats, verification'));

  auto
    .command('stats')
    .description(L('Statistik aus dem Entscheidungsprotokoll', 'Stats from the decision log'))
    .allowExcessArguments(false)
    .action(() => {
      printStats(getTuiDataDirPath());
    });

  auto
    .command('why')
    .argument('<id>', L('Entscheidungs-ID (dec_…)', 'decision id (dec_…)'))
    .description(L('Eine Entscheidung erklären (Stufe, Regel, Reviewer)', 'Explain one decision (stage, rule, reviewer)'))
    .allowExcessArguments(false)
    .action((id: string) => {
      printWhy(getTuiDataDirPath(), id);
    });

  auto
    .command('verify')
    .description(L('Hash-Kette des Entscheidungsprotokolls prüfen (AUTO-20)', 'Verify the decision-log hash chain (AUTO-20)'))
    .allowExcessArguments(false)
    .action(() => {
      const dataDir = getTuiDataDirPath();
      const p = logPath(dataDir);
      if (!existsSync(p)) {
        process.stdout.write(
          `${L('Kein Entscheidungsprotokoll vorhanden.', 'No decision log present.')}\n`,
        );
        return;
      }
      const brokenAt = verifyChain(p);
      if (brokenAt === null) {
        process.stdout.write(
          `${L(`Hash-Kette: OK (${readAllRecords(p).length} Einträge)`, `Hash chain: OK (${readAllRecords(p).length} records)`)}\n`,
        );
      } else {
        fail(
          L(
            `Hash-Kette: GEBROCHEN bei Eintrag ${brokenAt} — das Protokoll wurde möglicherweise verändert.`,
            `Hash chain: BROKEN at entry ${brokenAt} — the log may have been tampered with.`,
          ),
        );
      }
    });
}
