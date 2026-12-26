/**
 * What the Alran web server and the browser say to each other. No Node or DOM
 * imports: both sides compile this file.
 */

export type SessionStatus = 'idle' | 'running' | 'needs-you' | 'done' | 'failed';

export interface SessionSummary {
  id: string;
  cwd: string;
  project: string;
  title: string;
  updatedAt: number;
  createdAt?: number;
  status: SessionStatus;
  /** Running in another process (terminal or exec); the web follows it by reloading. */
  external: boolean;
  pinned: boolean;
  archived: boolean;
  error?: string;
  model?: string;
}

export interface DiffContent {
  path: string;
  oldText?: string;
  newText: string;
}

export type ToolStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface ToolEntry {
  id: string;
  kind: 'tool';
  callId: string;
  name: string;
  toolKind: string;
  status: ToolStatus;
  input?: unknown;
  output?: string;
  diffs?: DiffContent[];
  durationMs?: number;
  exitCode?: number;
  at?: number;
}

export interface TextEntry {
  id: string;
  kind: 'user' | 'assistant' | 'thought';
  text: string;
  messageId?: string;
  images?: { mimeType: string; data: string }[];
  at?: number;
}

export interface NoticeEntry {
  id: string;
  kind: 'notice';
  tone: 'info' | 'error';
  text: string;
  at?: number;
}

export interface PlanEntry {
  id: string;
  kind: 'plan';
  planId: string;
  markdown: string;
  at?: number;
}

export type Entry = TextEntry | ToolEntry | NoticeEntry | PlanEntry;

export interface Todo {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface SelectOption {
  value: string;
  name: string;
}

export interface ConfigOption {
  id: string;
  name: string;
  value: string;
  options: SelectOption[];
}

export interface PermissionRequest {
  id: string;
  sessionId: string;
  title: string;
  toolName?: string;
  input?: unknown;
  options: { id: string; name: string; kind: string }[];
}

export interface QuestionField {
  id: string;
  title: string;
  description?: string;
  type: 'choice' | 'multi' | 'text';
  options: { value: string; label: string; description?: string }[];
  required: boolean;
}

export interface QuestionRequest {
  id: string;
  sessionId: string;
  message: string;
  fields: QuestionField[];
}

export interface SubAgent {
  sessionId: string;
  parentSessionId: string;
  name: string;
  task: string;
  status: string;
  startedAt?: number;
  updatedAt?: number;
  error?: string;
}

export interface QueuedPrompt {
  id: string;
  text: string;
}

export interface SessionState {
  running: boolean;
  /** A prompt of this web server is active, so it can be steered and stopped. */
  steerable: boolean;
  external: boolean;
  loading: boolean;
  stopReason?: string;
  modes: { current: string; available: { id: string; name: string }[] };
  config: ConfigOption[];
  commands: { name: string; description: string; hint?: string }[];
  context?: { used: number; size: number; costUsd?: number };
  tokensPerSecond?: number;
  permissions: PermissionRequest[];
  questions: QuestionRequest[];
  queue: QueuedPrompt[];
  agents: SubAgent[];
  todos: Todo[];
}

export interface Snapshot {
  sessionId: string;
  cwd: string;
  /** Every later event of this session carries `rev + 1`, `rev + 2`, … */
  rev: number;
  entries: Entry[];
  state: SessionState;
  /** The session as the list shows it, also when it is too old to be in the list sent. */
  summary: SessionSummary;
}

/** The newest sessions, or those matching a search. There can be tens of thousands. */
export interface SessionPage {
  sessions: SessionSummary[];
  /** How many sessions there are in all. */
  total: number;
  /** How many match what was asked for. */
  matching: number;
  archived: number;
  /** Older sessions are still being read, so a search may not be complete yet. */
  indexing: boolean;
}

export type ServerEvent =
  | { type: 'entry'; sessionId: string; rev: number; entry: Entry }
  | { type: 'append'; sessionId: string; rev: number; id: string; text: string }
  | { type: 'remove'; sessionId: string; rev: number; id: string }
  | { type: 'state'; sessionId: string; rev: number; state: SessionState }
  | { type: 'reset'; sessionId: string; rev: number }
  | { type: 'sessions' }
  | { type: 'runs' }
  | { type: 'notify'; title: string; body: string; sessionId?: string; runId?: string }
  /** The server cannot replay what was missed: fetch everything again. */
  | { type: 'resync' }
  | { type: 'hello' };

export interface PromptAttachment {
  name: string;
  mimeType: string;
  /** Base64. */
  data: string;
}

export interface PromptBody {
  text: string;
  attachments?: PromptAttachment[];
  /** Workspace-relative paths named with @. */
  mentions?: string[];
  mode?: 'send' | 'steer' | 'queue';
}

export interface NewSessionBody {
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  plan?: boolean;
  prompt?: PromptBody;
}

/* ----------------------------------------------------------------- Ultra -- */

export interface RunSummary {
  runId: string;
  project: string;
  title: string;
  goal: string;
  status: string;
  proven: number;
  total: number;
  usd: number;
  limitUsd: number | null;
  elapsedMs: number;
  createdAt: number;
  driven: boolean;
  /** Running, but nothing has happened for ten minutes. */
  stuck: boolean;
}

export interface RunStep {
  key: string;
  label: string;
  model?: string;
  role?: string;
  startedAt: number;
  stuck: boolean;
}

export interface RunDetail extends RunSummary {
  now: string[];
  proof: string[];
  next: string[];
  you: string[];
  criteria: { id: string; text: string; priority: string; proof: string; state: string }[];
  parts: { id: string; goal: string; state: string; attempts: number; reason?: string }[];
  checks: { id: string; criterion: string; command: string; passing: boolean }[];
  steps: RunStep[];
  log: string[];
  costs: { role: string; model: string; usd: number; tokens: number; requests: number }[];
  asks: { question: string; answer?: string }[];
  questions: { id: string; question: string; options: string[]; preset: string }[];
  report: string;
  result?: { branch: string; commit: string; base: string; error?: string };
}

export interface NewRunBody {
  cwd: string;
  goal: string;
  budget?: string;
  worker?: string;
  planOnly?: boolean;
  /** Start later, at this time (epoch milliseconds). */
  at?: number;
}

export type RunCommand = 'ask' | 'steer' | 'pause' | 'resume' | 'stop' | 'verify' | 'answer';

/* ------------------------------------------------------- mission control -- */

export interface AlranProcess {
  pid: number;
  kind: 'tui' | 'exec' | 'acp' | 'web' | 'ultra' | 'other';
  cwd: string;
  name: string;
  model?: string;
  action: string;
  cpuPercent: number;
  rssBytes: number;
  uptimeSeconds: number;
  /** Set when this process can receive a Link message. */
  linkId?: string;
  self: boolean;
}

export interface GitStatus {
  root: string;
  branch: string;
  files: { path: string; status: string; staged: boolean }[];
  commits: { hash: string; subject: string; author: string; at: number }[];
}

export interface UsageRow {
  day: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  costUsd: number;
  tokensPerSecond?: number;
}

export interface UsageReport {
  rows: UsageRow[];
  sessions: { id: string; title: string; used: number; size: number }[];
  scanned: number;
  /** Sessions still being read; the totals grow until this is zero. */
  pending: number;
}

export interface Health {
  disks: { label: string; path: string; freeBytes: number; totalBytes: number }[];
  memory: { availableBytes: number; totalBytes: number };
  load: [number, number, number];
  cpus: number;
  warnings: string[];
}

export interface Catalog {
  models: {
    value: string;
    name: string;
    providerId: string;
    modelId: string;
    variant?: string;
    selected: boolean;
    efforts: string[];
  }[];
  permissionMode: string | null;
  planModeAvailable: boolean;
  skills: { name: string; description: string; enabled: boolean }[];
  mcpServers: { name: string; status: string | null }[];
}

export interface Providers {
  providers: { id: string; name: string; kind: string; active: boolean; models: string[] }[];
}

export interface Plugin {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
}

export interface SavedPrompt {
  id: string;
  title: string;
  body: string;
}

export interface Schedule {
  id: string;
  at: number;
  cwd: string;
  goal: string;
  budget?: string;
  worker?: string;
  planOnly?: boolean;
  state: 'pending' | 'started' | 'failed';
  runId?: string;
  error?: string;
}

export interface SearchResult {
  results: { sessionId: string; cwd: string; title: string; hits: { role: string; snippet: string }[] }[];
  scanned: number;
  truncated: boolean;
}

export interface Bootstrap {
  version: string;
  home: string;
  dataDir: string;
  projects: string[];
  preferences: { theme?: 'light' | 'dark'; ntfyUrl?: string };
  needsLogin: boolean;
  ultra: boolean;
}
