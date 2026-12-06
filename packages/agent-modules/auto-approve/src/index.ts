/** @alran/auto-approve — die Auto-Approve-Engine (Design v0.2, Stufe 0–1).
 *
 * Determinismus-erster Ersatz für den Auto-Permission-Pfad:
 *   ① Descriptor → ② Invarianten → ③ Ceiling/Kill-Switch → ④ Regeln →
 *   ⑤ Schnellwege → ⑥ Containment → ⑦ Reviewer (S1 Perplexity Decider → S2) → ⑧ Breaker
 *
 * Ohne Reviewer-Instanz (legacy) fallen Reviewer-Stufen deterministisch
 * "ask" ab → null Verhaltensänderung gegenüber dem bisherigen auto-Vertrag.
 */
export * from './types.js';
export * from './config-types.js';
export * from './effect-class.js';
export * from './descriptor.js';
export * from './invariants.js';
export * from './rules.js';
export * from './mask.js';
export * from './calibration.js';
export * from './records.js';
export * from './taint.js';
export * from './boundaries.js';
export * from './breaker.js';
export * from './i18n.js';
export * from './probe.js';
export * from './s2.js';
export * from './shadow.js';
export * from './bench.js';
export * from './engine.js';
export {
  PerplexityDeciderTransport,
  CustomDeciderTransport,
  MockDeciderTransport,
  UnavailableDeciderTransport,
  resolveApiKey,
} from './s1/transport.js';
export { S1DeciderReviewer } from './s1/reviewer.js';
export { buildQuestionSet, hardQuestionIdsFor } from './s1/questions.js';
export { buildState } from './s1/state.js';
export { validateDeciderResponse } from './s1/validate.js';
