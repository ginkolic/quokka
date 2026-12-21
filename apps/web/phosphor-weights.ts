// Every Phosphor icon module carries all six weights, while the app shows almost everything in
// `regular` (DESIGN 9). In a build, keep `regular` and the few other weights listed here; an icon
// asked for a weight that was dropped shows `regular`, never nothing.
import type { Plugin } from 'vite';

/** Weights kept besides `regular`, by icon. A test checks that the source uses no others. */
export const EXTRA_WEIGHTS: Record<string, readonly string[]> = {
  Check: ['bold'],
  Stop: ['fill'],
  // The icons of the Settings sections; the open one is duotone.
  BookOpenText: ['duotone'],
  Brain: ['duotone'],
  ClockCounterClockwise: ['duotone'],
  Devices: ['duotone'],
  Folders: ['duotone'],
  Plug: ['duotone'],
  Repeat: ['duotone'],
  ShieldCheck: ['duotone'],
  SlidersHorizontal: ['duotone'],
  Sparkle: ['duotone'],
  TerminalWindow: ['duotone'],
};

const DEFS = /@phosphor-icons[\\/]react[\\/]dist[\\/]defs[\\/](\w+)\.es\.js$/;
/** The start of one `["weight", element]` entry of the module's Map. */
const ENTRY = /^ {2}\[\r?\n {4}"(\w+)",$/gm;

/** The module of one icon with only the weights it needs, or undefined if it looks unfamiliar. */
export function trimWeights(code: string, icon: string): string | undefined {
  const starts = [...code.matchAll(ENTRY)];
  const end = code.search(/^\]\);$/m);
  if (starts.length !== 6 || end < 0) return undefined;
  const keep = new Set(['regular', ...(EXTRA_WEIGHTS[icon] ?? [])]);
  const entries = starts
    .map((match, i) => ({
      weight: match[1]!,
      text: code.slice(match.index, starts[i + 1]?.index ?? end).replace(/,?\s*$/, ''),
    }))
    .filter((entry) => keep.has(entry.weight));
  if (entries.length !== keep.size) return undefined;
  const name = /^const (\w+) = /m.exec(code)?.[1];
  if (!name) return undefined;
  return (
    code.slice(0, starts[0]!.index) +
    entries.map((entry) => entry.text).join(',\n') +
    '\n' +
    code
      .slice(end)
      .replace(
        /^\]\);$/m,
        `]);\nconst all = { get: (weight) => ${name}.get(weight) ?? ${name}.get("regular") };`,
      )
  ).replace(new RegExp(`\\b${name} as default`), 'all as default');
}

export function phosphorWeights(): Plugin {
  return {
    name: 'quokka:phosphor-weights',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      const icon = DEFS.exec(id.split('?')[0]!)?.[1];
      if (!icon) return undefined;
      const trimmed = trimWeights(code, icon);
      if (!trimmed) this.warn(`${icon}: unfamiliar icon module, kept whole`);
      return trimmed ? { code: trimmed, map: null } : undefined;
    },
  };
}
