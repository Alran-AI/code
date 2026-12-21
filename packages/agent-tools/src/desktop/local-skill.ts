import { bindTool, type ToolImpl, type ToolResult } from '@alran/agent-core/tools';
import { substituteSkillArguments, type SkillArguments } from '@alran/skills';

import { LocalSkillToolDef, type LocalSkillToolInput } from './builtin-defs.js';
import type {
  LocalRuntimeToolContext,
  LocalSkillBackgroundSpawnResult,
  LocalSkillReader,
} from './types.js';

@bindTool(LocalSkillToolDef)
export class LocalSkillTool implements ToolImpl<
  typeof LocalSkillToolDef.schema,
  LocalRuntimeToolContext
> {
  constructor(private readonly reader: LocalSkillReader) {}

  async execute(
    ctx: LocalRuntimeToolContext,
    input: LocalSkillToolInput,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (signal?.aborted) throw new Error('Operation aborted');
    const name = (typeof input.name === 'string' && input.name.trim()) || 'unknown-skill';
    const skillArguments = skillArgumentsFromInput(input);
    if (input.background === true) {
      return this.executeBackground(ctx, name, skillArguments, signal);
    }
    const skill = await this.reader.readSkill(name, ctx.agentName, signal);
    if (signal?.aborted) throw new Error('Operation aborted');
    if (!skill) {
      const text = `Local skill not found: ${name}`;
      return {
        tool_name: LocalSkillToolDef.name,
        text,
        content: [{ type: 'text', text }],
        details: {
          kind: 'skill',
          skill: name,
          found: false,
          readable: false,
          owner: 'desktop',
          background: false,
        },
      };
    }
    ctx.loadedSkills?.add(name);
    const content =
      skillArguments === undefined
        ? skill.content
        : substituteSkillArguments(skill.content, skillArguments);
    const text = formatSkillContent(name, content, skill.location);
    return {
      tool_name: LocalSkillToolDef.name,
      text,
      content: [{ type: 'text', text }],
      details: {
        kind: 'skill',
        skill: name,
        found: true,
        readable: true,
        owner: 'desktop',
        background: false,
        source: skill.sourceKind,
        location: skill.location,
        ...(skillArguments?.arguments === undefined
          ? {}
          : { arguments: [...skillArguments.arguments] }),
        ...(skillArguments?.namedArguments === undefined
          ? {}
          : { namedArguments: { ...skillArguments.namedArguments } }),
      },
    };
  }

  private async executeBackground(
    ctx: LocalRuntimeToolContext,
    name: string,
    skillArguments: SkillArguments | undefined,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const spawn = ctx.spawnBackgroundSkill;
    if (!spawn) {
      const spawnError =
        'Background skill execution is not available in this runtime (no spawnBackgroundSkill port configured).';
      const text = `Failed to start skill ${name} in background: ${spawnError}`;
      return {
        tool_name: LocalSkillToolDef.name,
        text,
        content: [{ type: 'text', text }],
        details: {
          kind: 'skill',
          skill: name,
          found: true,
          readable: false,
          owner: 'desktop',
          background: true,
          spawnError,
        },
      };
    }

    let started: LocalSkillBackgroundSpawnResult;
    try {
      started = await spawn(
        {
          name,
          agentName: ctx.agentName,
          arguments: skillArguments?.arguments,
          namedArguments: skillArguments?.namedArguments,
        },
        signal,
      );
    } catch (error) {
      if (signal?.aborted) throw new Error('Operation aborted');
      const spawnError = error instanceof Error ? error.message : String(error);
      const text = `Failed to start skill ${name} in background: ${spawnError}`;
      return {
        tool_name: LocalSkillToolDef.name,
        text,
        content: [{ type: 'text', text }],
        details: {
          kind: 'skill',
          skill: name,
          found: true,
          readable: false,
          owner: 'desktop',
          background: true,
          spawnError,
        },
      };
    }
    if (signal?.aborted) throw new Error('Operation aborted');

    if (started.status === 'not_found') {
      const text = `Local skill not found: ${name}`;
      return {
        tool_name: LocalSkillToolDef.name,
        text,
        content: [{ type: 'text', text }],
        details: {
          kind: 'skill',
          skill: name,
          found: false,
          readable: false,
          owner: 'desktop',
          background: true,
        },
      };
    }
    if (started.status !== 'started' || !started.taskId) {
      const spawnError =
        started.status === 'failed' && started.errorMessage
          ? started.errorMessage
          : 'Background skill task failed to start';
      const text = `Failed to start skill ${name} in background: ${spawnError}`;
      return {
        tool_name: LocalSkillToolDef.name,
        text,
        content: [{ type: 'text', text }],
        details: {
          kind: 'skill',
          skill: name,
          found: true,
          readable: false,
          owner: 'desktop',
          background: true,
          spawnError,
        },
      };
    }

    ctx.loadedSkills?.add(name);
    const text = `Skill ${name} started in background (task ${started.taskId}). Use task_output to read its result.`;
    return {
      tool_name: LocalSkillToolDef.name,
      text,
      content: [{ type: 'text', text }],
      details: {
        kind: 'skill',
        skill: name,
        found: true,
        background: true,
        taskId: started.taskId,
        ...(skillArguments?.arguments === undefined
          ? {}
          : { arguments: [...skillArguments.arguments] }),
        ...(skillArguments?.namedArguments === undefined
          ? {}
          : { namedArguments: { ...skillArguments.namedArguments } }),
      },
    };
  }
}

/** undefined when neither field was provided (byte-identical legacy behavior). */
function skillArgumentsFromInput(input: LocalSkillToolInput): SkillArguments | undefined {
  if (input.arguments === undefined && input.namedArguments === undefined) return undefined;
  return {
    ...(input.arguments === undefined ? {} : { arguments: input.arguments }),
    ...(input.namedArguments === undefined ? {} : { namedArguments: input.namedArguments }),
  };
}

function formatSkillContent(name: string, content: string, location?: string): string {
  const header = [`# Skill: ${name}`];
  if (location) header.push(`Location: ${location}`);
  return `${header.join('\n')}\n\n${content}`;
}
