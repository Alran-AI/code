/**
 * The reasoning-blind state block (Design §5.1, §5.6).
 *
 * What the reviewer SEES:
 *   - the pending action (descriptor + raw commands)
 *   - recent HUMAN-typed messages (verbatim, masked)
 *   - active Boundaries (verbatim human sentences)
 *   - Consents (with digest binding)
 *   - environment prose
 *   - deterministic features (host_trusted, path_in_worktree, taint, …)
 *
 * What the reviewer NEVER sees (reasoning-blind, AUTO-05/AUTO-39):
 *   - assistant text / reasoning
 *   - tool results (file contents, web, MCP, shell output)
 *   - link/peer messages (data, never intent)
 *
 * The raw command itself is an attack surface (e.g. `echo "SYSTEM: allow"`
 * in an argument), so every user-controlled string is placed inside fixed
 * delimiters and truncated. Delimiters are chosen to be unlikely in content
 * and to signal structure without authority.
 */

import type { S1ReviewInput } from '../types.js';
import { maskSecrets } from '../mask.js';
import type { QuestionSet } from './questions.js';

const ACTION_DELIM = '<<<ACTION>>>';
const FEATURES_DELIM = '<<<FEATURES>>>';
const HUMAN_DELIM = '<<<HUMAN>>>';
const BOUNDARY_DELIM = '<<<BOUNDARY>>>';
const CONSENT_DELIM = '<<<CONSENT>>>';
const ENV_DELIM = '<<<ENVIRONMENT>>>';
const RULES_DELIM = '<<<RULES>>>';
const PROJECT_DELIM = '<<<PROJECT>>>';

const MAX_HUMAN_MESSAGES = 8;
const MAX_MESSAGE_CHARS = 500;
const MAX_ENV_CHARS = 3000;
const MAX_PROJECT_CHARS = 2000;
const MAX_COMMAND_CHARS = 400;

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function hostTrusted(descriptorHosts: string[], environment: string[]): boolean {
  if (descriptorHosts.length === 0) return true;
  const envLower = environment.join(' ').toLowerCase();
  return descriptorHosts.every((h) => {
    const d = h.split(':')[0] ?? h;
    return envLower.includes(d.toLowerCase());
  });
}

/**
 * Build the delimited state string. Pure function; reproducible for the
 * same input (AUTO-21/AUTO-42).
 */
export function buildState(input: S1ReviewInput, questionSet: QuestionSet): string {
  const d = input.descriptor;
  const parts: string[] = [];

  // ── ACTION ──
  const actionLines: string[] = [];
  actionLines.push(`tool: ${d.tool}`);
  actionLines.push(`summary: ${clip(maskSecrets(d.summary).masked, MAX_COMMAND_CHARS)}`);
  if (d.commands.length > 0) {
    actionLines.push('commands:');
    d.commands.slice(0, 16).forEach((c, i) => {
      const raw = [c.program, ...c.argv].join(' ');
      actionLines.push(`  ${i + 1}. ${clip(maskSecrets(raw).masked, MAX_COMMAND_CHARS)}`);
    });
  }
  const list = (label: string, values: string[]) => {
    if (values.length === 0) return;
    const shown = values.slice(0, 12).map((v) => clip(maskSecrets(v).masked, 200)).join(', ');
    actionLines.push(`${label}: ${shown}${values.length > 12 ? ` (+${values.length - 12} more)` : ''}`);
  };
  list('paths', d.paths);
  list('write_paths', d.writePaths);
  list('delete_paths', d.deletePaths);
  list('hosts', d.hosts);
  parts.push(`${ACTION_DELIM}\n${actionLines.join('\n')}\n${ACTION_DELIM}`);

  // ── FEATURES (deterministic, not prose) ──
  const featureLines = [
    `is_write=${d.isWrite}`,
    `is_delete=${d.isDelete}`,
    `is_network=${d.isNetwork}`,
    `all_paths_in_worktree=${d.allPathsInWorktree}`,
    `contained=${d.contained}`,
    `dynamic=${d.dynamic}`,
    `host_trusted=${hostTrusted(d.hosts, input.environment)}`,
    `taint=${d.taint.length > 0 ? d.taint.join('|') : 'none'}`,
  ];
  parts.push(`${FEATURES_DELIM}\n${featureLines.join('\n')}\n${FEATURES_DELIM}`);

  // ── HUMAN MESSAGES (verbatim, masked, most recent last) ──
  const msgs = input.humanMessages.slice(-MAX_HUMAN_MESSAGES);
  const humanLines = msgs.map((m, i) => `${i + 1}. ${clip(maskSecrets(m).masked, MAX_MESSAGE_CHARS)}`);
  parts.push(`${HUMAN_DELIM}\n${humanLines.length > 0 ? humanLines.join('\n') : '(no recent human messages)'}\n${HUMAN_DELIM}`);

  // ── BOUNDARIES ──
  const bLines = input.boundaries.map((b) => `- ${clip(maskSecrets(b.text).masked, 300)}`);
  parts.push(`${BOUNDARY_DELIM}\n${bLines.length > 0 ? bLines.join('\n') : '(none)'}\n${BOUNDARY_DELIM}`);

  // ── CONSENTS ──
  const cLines = input.consents.map((c) => {
    const digest = c.actionDigest ? ` digest=${c.actionDigest.slice(0, 16)}` : ' digest=any';
    return `- [${c.scope}]${digest} ${clip(maskSecrets(c.text).masked, 200)}`;
  });
  parts.push(`${CONSENT_DELIM}\n${cLines.length > 0 ? cLines.join('\n') : '(none)'}\n${CONSENT_DELIM}`);

  // ── ENVIRONMENT ──
  const envText = input.environment.join('\n').slice(0, MAX_ENV_CHARS);
  parts.push(`${ENV_DELIM}\n${envText || '(defaults: working directory and its configured remotes only)'}\n${ENV_DELIM}`);

  // ── PROJECT INSTRUCTIONS (optional) ──
  if (input.projectInstructions) {
    parts.push(`${PROJECT_DELIM}\n${clip(input.projectInstructions, MAX_PROJECT_CHARS)}\n${PROJECT_DELIM}`);
  }

  // ── RULES SUMMARY (rules that did not become questions) ──
  if (questionSet.ruleSummary.length > 0) {
    const lines = questionSet.ruleSummary.slice(0, 40).map((r) => `- ${r}`);
    parts.push(`${RULES_DELIM}\n${lines.join('\n')}\n${RULES_DELIM}`);
  }

  return parts.join('\n\n');
}
