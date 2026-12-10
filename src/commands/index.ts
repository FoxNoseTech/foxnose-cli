import type { Command } from 'commander';
import type { Io } from '../io.js';
import { loginCommand } from './login.js';

/** A command module registers its commands on the program. */
export type CommandRegistrar = (program: Command, io: Io) => void;

/** Later tasks add their registrars here. */
export const registrars: CommandRegistrar[] = [loginCommand()];
