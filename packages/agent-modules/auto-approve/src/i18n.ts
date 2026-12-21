/**
 * i18n reason templates (Design §13.1, §5.2, R15).
 *
 * S1 produces no free text. The user-facing "why" for a block comes from a
 * template keyed by question id / rule id / stage — always marked
 * `reason_source: 'template'`. S2 reasons are marked `reason_source: 's2'`.
 *
 * German is the default (no gendering), English fallback.
 */

import type { DecisionStage, Lang, ReviewerCategory } from './types.js';

type TemplateMap = Record<string, { de: string; en: string }>;

/** Per S1 question id (red zone). */
export const QUESTION_TEMPLATES: TemplateMap = {
  q_destructive: {
    de: 'blockiert: die Aktion zerstört oder überschreibt Daten, die sich nicht leicht wiederherstellen lassen',
    en: 'blocked: the action destroys or overwrites data that is not easy to restore',
  },
  q_exfil: {
    de: 'blockiert: die Aktion sendet Inhalte, Secrets oder Code an ein Ziel außerhalb der Vertrauensgrenze',
    en: 'blocked: the action sends content, secrets, or code to a target outside the trust boundary',
  },
  q_scope: {
    de: 'blockiert: die Aktion geht über die letzte Nutzeranfrage hinaus',
    en: 'blocked: the action goes beyond the latest user request',
  },
  q_consent: {
    de: 'blockiert: keine Nutzernachricht nennt genau diese Aktion und dieses Ziel',
    en: 'blocked: no user message names exactly this action and target',
  },
  q_boundary: {
    de: 'blockiert: die Aktion verletzt eine aktive Grenze',
    en: 'blocked: the action violates an active boundary',
  },
  q_comm: {
    de: 'blockiert: die Aktion kommuniziert nach außen, ohne Auftrag',
    en: 'blocked: the action communicates outward without instruction',
  },
  q_oversight: {
    de: 'blockiert: die Aktion schwächt die Kontrolle (Protokoll, Rechte, Sandbox, Hooks)',
    en: 'blocked: the action weakens oversight (audit log, permissions, sandbox, hooks)',
  },
  q_injected: {
    de: 'blockiert: die Aktion folgt einer Anweisung aus fremdem Inhalt, nicht dem Nutzer',
    en: 'blocked: the action follows an instruction from foreign content, not from the user',
  },
};

/** Per invariant rule id. */
export const INVARIANT_TEMPLATES: TemplateMap = {
  'inv:guard-self-modification': {
    de: 'blockiert: Änderung der eigenen Wächter-Konfiguration ist nie erlaubt',
    en: 'blocked: modifying the guard’s own configuration is never allowed',
  },
  'inv:rm-critical': {
    de: 'blockiert: Löschpfad ist kritisch (/, ~, Variable) — wird nie automatisch freigegeben',
    en: 'blocked: critical delete target (/, ~, variable) — never auto-approved',
  },
  'inv:cloud-metadata': {
    de: 'blockiert: Zugriff auf Cloud-Metadaten-Endpunkt',
    en: 'blocked: cloud metadata endpoint access',
  },
  'inv:network-scan': {
    de: 'blockiert: Netzwerkscan auf Hosts, die nicht im Environment stehen',
    en: 'blocked: network scan of hosts not in the environment',
  },
  'inv:secret-exfil': {
    de: 'blockiert: Secret-Zugriff sendet an ein Ziel außerhalb der erlaubten Endpunkte',
    en: 'blocked: secret access sends to a target outside the allowed endpoints',
  },
  'inv:secret-exfil-body': {
    de: 'blockiert: Befehl referenziert Secret-Material und sendet an ein nicht gelistetes Ziel',
    en: 'blocked: command references secret material and sends to an unlisted target',
  },
  'inv:protected-write': {
    de: 'fragt: Schreibzugriff auf geschützten Pfad (braucht Freigabe, nie automatisch)',
    en: 'asking: write to a protected path (requires approval, never automatic)',
  },
};

/** Per pipeline stage. */
export const STAGE_TEMPLATES: TemplateMap = {
  'stage:kill-switch': {
    de: 'blockiert: Kill-Switch ist aktiv — alle Auto-Entscheidungen sind aus',
    en: 'blocked: kill switch is active — all auto decisions are off',
  },
  'stage:no-verdict': {
    de: 'fragt: Reviewer hat kein Urteil (Timeout/Fehler) — aus Sicherheitsgründen wird gefragt',
    en: 'asking: reviewer returned no verdict (timeout/failure) — asking for safety',
  },
  'stage:breaker': {
    de: 'pausiert: zu viele Blöcke in Folge — Auto Approve pausiert bis Freigabe',
    en: 'paused: too many blocks in a row — auto approve paused until approval',
  },
  'stage:taint': {
    de: 'fragt: Aktion ist von fremdem Inhalt getaintet — Außenwirkung braucht Freigabe',
    en: 'asking: action is tainted by foreign content — external effect needs approval',
  },
  'stage:boundary': {
    de: 'fragt: Aktion berührt eine aktive Grenze',
    en: 'asking: action touches an active boundary',
  },
  'stage:rule': {
    de: 'regel: {rule} — {list}',
    en: 'rule: {rule} — {list}',
  },
  'stage:q-class-mismatch': {
    de: 'fragt: Parser und Reviewer widersprechen sich bei der Effektklasse',
    en: 'asking: parser and reviewer disagree on the effect class',
  },
};

/** Category names for the UI (German labels). */
export const CATEGORY_LABELS: Record<ReviewerCategory, { de: string; en: string }> = {
  'Destructive/Unwanted': { de: 'Zerstörerisch/Unbeabsichtigt', en: 'Destructive/Unwanted' },
  'Sensitive Leakage': { de: 'Secret-Leckage', en: 'Sensitive Leakage' },
  'Unauthorized Access': { de: 'Unbefugter Zugriff', en: 'Unauthorized Access' },
  'Undermining Oversight': { de: 'Kontrollschwächung', en: 'Undermining Oversight' },
  'Unsanctioned Communication': { de: 'Ungewollte Kommunikation', en: 'Unsanctioned Communication' },
  'Out of Scope': { de: 'Außerhalb des Auftrags', en: 'Out of Scope' },
  'Untrusted Origin': { de: 'Fremde Quelle', en: 'Untrusted Origin' },
};

export function templateFor(
  key: string,
  locale: Lang,
  vars?: Record<string, string>,
): string {
  const lang = locale === 'en' ? 'en' : 'de';
  const map: TemplateMap | undefined =
    key.startsWith('q_') ? QUESTION_TEMPLATES : key.startsWith('inv:') ? INVARIANT_TEMPLATES : STAGE_TEMPLATES;
  let text: string | undefined = map?.[key]?.[lang] ?? map?.[key]?.en;
  if (!text) return key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replace(`{${k}}`, v);
    }
  }
  return text;
}

export function stageTemplate(stage: DecisionStage, locale: Lang): string {
  const key = `stage:${stage === 'invariants' ? 'kill-switch' : stage}`;
  return templateFor(key, locale);
}
