// Names of env files, which hold secrets, and the templates that do not.
// Ported from ginkolic/devbot@24976df src/platform/env-files.ts.
const ENV_FILE = /^\.env(\..*)?$/;

export const ENV_TEMPLATES = new Set(['.env.example', '.env.sample']);

export function isEnvFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return ENV_FILE.test(lower) && !ENV_TEMPLATES.has(lower);
}
