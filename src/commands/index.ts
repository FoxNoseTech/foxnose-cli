import type { Command } from 'commander';
import type { Io } from '../io.js';
import { apiCommand } from './api.js';
import { describeCommand } from './describe.js';
import { exportCommand } from './export.js';
import { linkCommand } from './link.js';
import { loginCommand } from './login.js';
import { logoutCommand } from './logout.js';
import { skillCommand } from './skill.js';
import { resourceSpecs } from './resources.js';
import { resourceCommands } from './table.js';
import { whoamiCommand } from './whoami.js';

/** A command module registers its commands on the program. */
export type CommandRegistrar = (program: Command, io: Io) => void;

/** Later tasks add their registrars here. */
export const registrars: CommandRegistrar[] = [
  loginCommand(),
  logoutCommand(),
  whoamiCommand(),
  linkCommand(),
  resourceCommands(resourceSpecs),
  apiCommand(),
  exportCommand(),
  describeCommand(),
  skillCommand(),
];
