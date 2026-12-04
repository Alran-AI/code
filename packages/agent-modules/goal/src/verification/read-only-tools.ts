/**
 * Read-only tool definitions for Goal verifiers.
 *
 * These tools let the evaluator and subagent verifier independently inspect
 * workspace files, search content, and verify the worker's claims against
 * actual evidence instead of relying solely on what the conversation transcript
 * says.
 *
 * The `parameters` field is a TypeBox TSchema object (from @sinclair/typebox),
 * which is the same format the runtime's LLM provider expects via
 * `@earendil-works/pi-ai`'s `Tool<TSchema>` interface. This module does not
 * import pi-ai directly — the goal package remains IO-free and host-agnostic.
 * It only uses the TypeBox primitives that @alran/goal already depends on.
 */

import { Type } from '@sinclair/typebox';
import type { TSchema } from '@sinclair/typebox';

/**
 * Lightweight tool shape compatible with pi-ai's `Tool<TSchema>`.
 *
 * Defined here rather than imported from pi-ai because @alran/goal must stay
 * IO-free and host-agnostic. The structure is identical: name, description,
 * and a TypeBox parameters schema.
 */
export interface VerifierTool<P extends TSchema = TSchema> {
  readonly name: string;
  readonly description: string;
  readonly parameters: P;
}

/**
 * Minimal TypeBox schema for read_file input — must have path.
 */
const ReadFileParams = Type.Object({
  path: Type.String({
    description:
      'Path relative to the current Session workspace. Absolute paths and parent-directory traversal are rejected.',
  }),
});

/**
 * Minimal TypeBox schema for grep_file input — must have path and pattern.
 */
const GrepFileParams = Type.Object({
  path: Type.String({
    description:
      'Path relative to the current Session workspace. Searches a file or directory recursively; symbolic links are not followed.',
  }),
  pattern: Type.String({
    description:
      'Literal text to find in matching lines; this is not a regular expression.',
  }),
});

/**
 * Minimal TypeBox schema for list_dir input — path is optional.
 */
const ListDirParams = Type.Object({
  path: Type.Optional(
    Type.String({
      description:
        'Directory path relative to the current Session workspace. Defaults to the workspace root.',
    }),
  ),
});

/**
 * Read all text from a workspace file.
 *
 * The verifier uses this to confirm file deliverables exist and their
 * content matches the objective.
 */
export const READ_FILE_TOOL: VerifierTool<typeof ReadFileParams> = {
  name: 'read_file',
  description:
    'Read the entire text content of a file at the given path. ' +
    'Useful for verifying that a file was created or modified and checking its content. ' +
    'Supports text files, source code, config files, logs, and other readable content. ' +
    'For large files, consider using grep_file to search for specific patterns instead.',
  parameters: ReadFileParams,
};

/**
 * Search file content for a pattern.
 *
 * The verifier uses this to check for specific code patterns, function
 * definitions, imports, or other structural elements in workspace files.
 */
export const GREP_FILE_TOOL: VerifierTool<typeof GrepFileParams> = {
  name: 'grep_file',
  description:
    'Search file content for lines matching a regular expression pattern. ' +
    'Returns matching lines with their line numbers and file paths. ' +
    'Useful for verifying that specific code patterns, function definitions, ' +
    'imports, or other structural elements exist in workspace files.',
  parameters: GrepFileParams,
};

/**
 * List files and directories in a directory.
 *
 * The verifier uses this to confirm directory structure, check for expected
 * files, and verify the existence of output directories or generated artifacts.
 */
export const LIST_DIR_TOOL: VerifierTool<typeof ListDirParams> = {
  name: 'list_dir',
  description:
    'List files and directories inside the given directory. ' +
    'Returns a structured listing showing file names, types (file/directory), ' +
    'and sizes. Useful for verifying directory structure and confirming the ' +
    'existence of expected files or generated artifacts.',
  parameters: ListDirParams,
};

/**
 * All read-only tools available to verifiers.
 *
 * The evaluator receives these tools from the local runtime, which scopes
 * every path to the settled Session workspace. The subagent verifier uses
 * the read/grep/glob tools registered by its verifier Agent role.
 *
 * The array is typed as `readonly` to prevent mutation at the adapter level,
 * but the runtime may forward it to an LLM provider that expects a mutable
 * `Tool[]` — the structural contract (name/description/parameters) is identical.
 */
export const VERIFIER_READ_ONLY_TOOLS: readonly VerifierTool[] = [
  READ_FILE_TOOL,
  GREP_FILE_TOOL,
  LIST_DIR_TOOL,
];
