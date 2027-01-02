/** Prefixes the global/project instruction layers so the model treats them as overriding defaults. */
export const INSTRUCTIONS_CONTEXT_PREAMBLE = [
  "As you answer the user's questions, you can use the following context:",
  'Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.',
].join('\n');

export const SYSTEM_REMINDER_DESCRIPTION =
  '`<system-reminder>` blocks come from the harness, not from the user or a tool.';

export const TOOL_CALL_PREAMBLE_REMINDER =
  'Before the first tool call, say in one short sentence what you are about to do, and again when the plan changes. ' +
  'Send it together with the calls, and leave it out for routine steps.';

export const LANGUAGE_RULES =
  'Answer in the language of the user, unless they ask for another one; use appLocale when there is nothing to go by.';

export const ENVIRONMENT_RULES =
  'Work in the working directory unless the user names another path. ' +
  'Files of Alran Code itself (config, agents, skills, memory, logs) are in activeDataDir, whatever older paths say.';

export const FILE_OPERATION_RULES = [
  '- Search in the workspace, and ask before you look anywhere else. Put results there too, not into the home, desktop or temp directory.',
  '- Name a file as delivered only after a tool showed that it exists.',
].join('\n');

export interface MemoryPromptBlockOptions {
  /** Hidden task children and legacy read-through blocks are read-only. */
  readonly includeWriteGuidance?: boolean;
  /** Exact retired owner that supplied a compatibility block. */
  readonly sourceAgent?: string;
  readonly legacy?: boolean;
}

export interface MemoryPromptSource {
  readonly agentName: string;
  readonly canonical: boolean;
}

function includeMemoryWriteGuidance(options?: MemoryPromptBlockOptions): boolean {
  return options?.includeWriteGuidance !== false && options?.legacy !== true;
}

function memoryProvenanceAttributes(options?: MemoryPromptBlockOptions): string {
  if (!options?.legacy || !options.sourceAgent) return '';
  return ` sourceAgent="${escapeXml(options.sourceAgent)}" legacy="true"`;
}

export function buildUserProfileBlock(
  content: string,
  capNote = '',
  options?: MemoryPromptBlockOptions,
): string {
  const writeGuidance = includeMemoryWriteGuidance(options);
  return [
    '<user_profile>',
    'What you know about the user so far:',
    '',
    content + capNote,
    '',
    '---',
    'The profile is durable context, not an activity log.',
    ...(writeGuidance
      ? [
          'Use the native `memory` tool for updates; do not edit this injected block directly.',
          'Do NOT store: sensitive guesses, psychological labels, one-off moods, raw logs, transient task status, or routine recaps.',
        ]
      : []),
    '</user_profile>',
  ].join('\n');
}

export function buildMemorySummaryBlock(
  summary: string,
  memoryPath: string,
  options?: MemoryPromptBlockOptions,
): string {
  return [
    `<agent_memory_summary${memoryProvenanceAttributes(options)}>`,
    `This is the INDEX of your MEMORY.md (full file: ${memoryPath}).`,
    'The <agent_memory_tail> below only shows the most recent slice — older entries are NOT in the tail.',
    'Use the source: line ranges below to Read the full file directly when you need older content.',
    'Topic files are listed separately in <available_memory_topics>; this index does NOT cover them.',
    '',
    summary,
    '</agent_memory_summary>',
  ].join('\n');
}

export function buildMemoryTailBlock(
  tail: string,
  memoryPath: string,
  options?: MemoryPromptBlockOptions,
): string {
  const writeGuidance = includeMemoryWriteGuidance(options);
  return [
    `<agent_memory_tail path="${memoryPath}"${memoryProvenanceAttributes(options)}>`,
    ...(writeGuidance
      ? [
          'Recent entries from your memory. If anything below needs updating, use the `memory` tool (target=main, operation=edit) — do NOT append.',
        ]
      : ['Recent entries from your memory.']),
    '',
    tail,
    '</agent_memory_tail>',
  ].join('\n');
}

export function buildMemoryNoteBlock(memoryPath: string): string {
  return [
    '<agent_memory_note>',
    'Memory exceeded the injection budget — older entries are not shown above.',
    `For older entries, read ${memoryPath}; for topic files, see <available_memory_topics>.`,
    '</agent_memory_note>',
  ].join('\n');
}

export function buildAvailableMemoryTopicsBlock(
  topics: readonly {
    readonly name: string;
    readonly description: string;
    readonly path: string;
  }[],
  options?: MemoryPromptBlockOptions,
): string {
  const writeGuidance = includeMemoryWriteGuidance(options);
  return [
    `<available_memory_topics${memoryProvenanceAttributes(options)}>`,
    'Topic bodies are NOT injected — only metadata below.',
    ...(writeGuidance
      ? [
          'To READ a topic: use Read tool with `path`. To UPDATE a topic: use the `memory` tool (target=topic).',
        ]
      : ['To READ a topic: use Read tool with `path`.']),
    '',
    ...topics.flatMap((topic) => [
      '  <topic>',
      `    name: ${escapeXml(topic.name)}`,
      `    desc: ${escapeXml(topic.description)}`,
      `    path: ${topic.path}`,
      '  </topic>',
    ]),
    '</available_memory_topics>',
  ].join('\n');
}

export function buildDailyMemoryBlock(content: string): string {
  return [
    '<daily_digest>',
    'Recent daily summaries — what happened in the past few days.',
    '',
    content,
    '</daily_digest>',
  ].join('\n');
}

function escapeXml(value: string): string {
  return value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}
