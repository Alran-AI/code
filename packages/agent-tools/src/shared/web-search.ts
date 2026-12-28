import { Type, type Static } from '@sinclair/typebox';
import type { ToolDefinition } from '@alran/agent-core/tools';

export const WebSearchToolDef = {
  name: 'web_search',
  description:
    'Searches the web. For what is recent, may have changed, or is unknown to you; not for what the conversation or the files already answer. ' +
    'A result is only a hint: open the page before you rely on it. Finding nothing proves nothing.',
  schema: Type.Object({
    query: Type.String({ description: 'What to look for.' }),
    count: Type.Optional(Type.Integer({ description: 'Most results. Default 10.' })),
    freshness: Type.Optional(
      Type.String({ description: 'noLimit (default) | day | week | month | year.' }),
    ),
    search_type: Type.Optional(
      Type.String({ description: 'search (default) | videos | places | news | shopping.' }),
    ),
  }),
} as const satisfies ToolDefinition;

export type WebSearchInput = Static<typeof WebSearchToolDef.schema>;
