import type { Command } from 'commander';

/** What a command does to state, declared by the command itself and reported by `describe`. */
export interface CommandMeta {
  /** It changes something: remote state, or the local sign-in or link file. */
  writes: boolean;
  /** It removes or overwrites something that cannot be had back. */
  destructive: boolean;
  /** What the flags above leave out, for example that they depend on an argument. */
  notes?: string;
}

const declared = new WeakMap<Command, CommandMeta>();

/** Records the declaration of a command and returns the command, for chaining. */
export function declareMeta(command: Command, meta: CommandMeta): Command {
  declared.set(command, meta);
  return command;
}

export function metaOf(command: Command): CommandMeta | undefined {
  return declared.get(command);
}
