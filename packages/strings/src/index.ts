import { zhCN } from './zh-CN.ts';

export type StringKey = keyof typeof zhCN;

type Placeholders<S extends string> = S extends `${string}{${infer Name}}${infer Rest}`
  ? Name | Placeholders<Rest>
  : never;

type Args<K extends StringKey> = [Placeholders<(typeof zhCN)[K]>] extends [never]
  ? []
  : [params: Record<Placeholders<(typeof zhCN)[K]>, string | number>];

/** The catalog text for a key, with its placeholders filled in. */
export function t<K extends StringKey>(key: K, ...[params]: Args<K>): string {
  const text: string = zhCN[key];
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in params ? String((params as Record<string, string | number>)[name]) : whole,
  );
}
