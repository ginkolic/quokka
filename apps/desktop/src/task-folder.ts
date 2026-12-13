import { lstatSync } from 'node:fs';
import { join } from 'node:path';

/** The folder Quokka made for a task, or undefined when the id is not one or the folder is gone. */
export function taskFolder(stateDir: string, taskId: unknown): string | undefined {
  if (typeof taskId !== 'string' || !/^[\w-]{1,64}$/.test(taskId)) return undefined;
  const folder = join(stateDir, 'workspaces', taskId);
  try {
    // A link would lead somewhere else, so only a real folder counts.
    return lstatSync(folder).isDirectory() ? folder : undefined;
  } catch {
    return undefined;
  }
}
