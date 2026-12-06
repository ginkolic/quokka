// Which hosts the sandbox may reach. Kept free of runtime imports: reading settings must not start
// the sandbox stack.
// Ported from ginkolic/devbot@24976df src/platform/sandbox-settings.ts.
import { t } from '@quokka/strings';

/** Whether the host's sandbox backend works; availability.ts probes it. */
/**
 * Whether the system sandbox can be used. When not: `reason` says so in plain words for the user;
 * `detail` is the technical cause and how to install what is missing, for those who want it.
 */
export type SandboxAvailability =
  { available: true } | { available: false; reason: string; detail?: string };
export const DEFAULT_SANDBOX_DOMAINS = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'static.crates.io',
];

/** Hostnames only: IP literals, wildcard grants, URLs and local names are never accepted. */
export function sandboxDomains(values: readonly string[]): string[] {
  return [
    ...new Set(
      values.map((value) => {
        const host = value.toLowerCase().replace(/\.$/, '');
        if (
          !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) ||
          host.split('.').some((s) => !s || s.startsWith('-') || s.endsWith('-')) ||
          !host.includes('.') ||
          /^[\d.]+$/.test(host) ||
          /^[\d.]+$/.test(new URL('http://' + host).hostname) ||
          /(^|\.)(localhost|local|internal|metadata|home|lan)$/.test(host) ||
          host === 'metadata.google.internal' ||
          host === 'metadata.goog'
        )
          throw new Error(t('sandbox.badDomain'));
        return host;
      }),
    ),
  ];
}
