// Detects additional external coding agent CLIs installed on this machine (such as claude, codex,
// opencode, gemini) so Settings can report what is already present even before an adapter ships.
import type { DetectedAgent } from '@quokka/protocol';
import { findCommand, type FindCommandOptions } from './cli.ts';

export interface ExternalAgentSpec {
  name: string;
  command: string;
}

/** Well-known external agent CLIs scanned beyond the currently wired worker runtimes. */
export const EXTERNAL_AGENTS: readonly ExternalAgentSpec[] = [
  { name: 'claude', command: 'claude' },
  { name: 'opencode', command: 'opencode' },
  { name: 'gemini', command: 'gemini' },
];

/** Scan PATH and common install locations for additional external agent CLIs. */
export function detectExternalAgents(
  env: NodeJS.ProcessEnv = process.env,
  options: FindCommandOptions = {},
): DetectedAgent[] {
  return EXTERNAL_AGENTS.map((spec) => ({
    name: spec.name,
    installed: findCommand(spec.command, env, options) !== undefined,
  }));
}
