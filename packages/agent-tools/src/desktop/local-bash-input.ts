import { Type } from '@sinclair/typebox';

export const BashDescriptionSchema = Type.Optional(
  Type.String({
    description:
      "What the command does, in a few words and in the user's language.",
  }),
);

export function resolveBashDescription(description: unknown, command: string): string {
  if (description !== undefined && typeof description !== 'string') {
    throw new Error('Bash description must be a string.');
  }
  return description || command;
}
