// What changed between two observed states, for the excerpts an `observer_delta` carries
// (ARCHITECTURE 10). A state is stored as one line of JSON with sorted keys, so cutting both sides
// at a fixed length shows whatever sorts first (`body` before `checks` and `state`) and can show
// two identical halves. These functions keep only what differs.
import { createHash } from 'node:crypto';

/** Keys that tell which entry of a list an object is, in order of preference. */
const IDENTITY_KEYS = ['id', 'number', 'databaseId', 'url', 'at', 'path', 'name', 'key'] as const;
/** Kept on both sides even when unchanged, so a reader knows what the change is about. */
const SUBJECT_KEY = 'title';
const SUBJECT_MAX = 120;
/** How much of an unchanged start is kept before the first difference inside a long text. */
const TEXT_LEAD = 40;
const TEXT_LIMITS = [400, 160, 60] as const;
const STATE_TEXT_LIMITS = [1_000, 300, 100] as const;
const STATE_LIST_MAX = 40;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12);

/** A cut text names its full length and digest, so a change past the cut still shows as one. */
const CUT_TEXT = /…\[(\d+)#([0-9a-f]{12})\]$/;
const cutText = (text: string, max: number) =>
  text.length <= max || CUT_TEXT.test(text)
    ? text
    : `${text.slice(0, max)}…[${text.length}#${digest(text)}]`;

function sameText(a: string, b: string): boolean {
  if (a === b) return true;
  const cutA = CUT_TEXT.exec(a);
  const cutB = CUT_TEXT.exec(b);
  if (!cutA && !cutB) return false;
  const mark = (text: string, cut: RegExpExecArray | null) =>
    cut ? `${cut[1]}#${cut[2]}` : `${text.length}#${digest(text)}`;
  return mark(a, cutA) === mark(b, cutB);
}

function shorten(value: Json, textMax: number, listMax = Infinity): Json {
  if (typeof value === 'string') return cutText(value, textMax);
  if (Array.isArray(value)) {
    const half = Math.floor(listMax / 2);
    const kept = value.length > listMax ? [...value.slice(0, half), ...value.slice(-half)] : value;
    return kept.map((item) => shorten(item, textMax, listMax));
  }
  if (isObject(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, shorten(item, textMax, listMax)]),
    );
  return value;
}

/**
 * A normalized state small enough to store. Long texts are cut before anything else, so the result
 * stays valid JSON with every status field in it.
 */
export function boundStateJson(normalizedJson: string, max: number): string {
  if (normalizedJson.length <= max) return normalizedJson;
  const state = JSON.parse(normalizedJson) as Json;
  for (const textMax of STATE_TEXT_LIMITS) {
    const json = JSON.stringify(shorten(state, textMax));
    if (json.length <= max) return json;
  }
  const json = JSON.stringify(shorten(state, STATE_TEXT_LIMITS.at(-1)!, STATE_LIST_MAX));
  return json.length <= max ? json : json.slice(0, max);
}

const identityOf = (value: Json): string | undefined => {
  if (!isObject(value)) return undefined;
  for (const key of IDENTITY_KEYS) {
    const id = value[key];
    if (typeof id === 'string' || typeof id === 'number') return `${key}:${id}`;
  }
  return undefined;
};

/** The entries by identity, or undefined when some have none or share one. */
function byIdentity(list: Json[]): Map<string, JsonObject> | undefined {
  const out = new Map<string, JsonObject>();
  for (const item of list) {
    const id = identityOf(item);
    if (id === undefined || out.has(id)) return undefined;
    out.set(id, item as JsonObject);
  }
  return out;
}

interface Sides {
  prev?: Json;
  next?: Json;
}

function diffLists(prev: Json[], next: Json[]): Sides | undefined {
  const before: Json[] = [];
  const after: Json[] = [];
  const prevById = byIdentity(prev);
  const nextById = byIdentity(next);
  if (prevById && nextById) {
    for (const [id, item] of nextById) {
      const old = prevById.get(id);
      if (!old) {
        after.push(item);
        continue;
      }
      const changed = diffValues(old, item);
      if (!changed) continue;
      const key = id.slice(0, id.indexOf(':'));
      const title = item[SUBJECT_KEY];
      const name = {
        [key]: item[key]!,
        ...(typeof title === 'string' ? { [SUBJECT_KEY]: title } : {}),
      };
      before.push({ ...name, ...(changed.prev as JsonObject) });
      after.push({ ...name, ...(changed.next as JsonObject) });
    }
    // A list of the latest runs or comments drops its oldest entry when one is added. That is not a
    // change to report, so what left counts only when nothing else changed.
    if (after.length === 0)
      for (const [id, item] of prevById) if (!nextById.has(id)) before.push(item);
  } else {
    const count = new Map<string, number>();
    for (const item of prev) {
      const json = JSON.stringify(item);
      count.set(json, (count.get(json) ?? 0) + 1);
    }
    for (const item of next) {
      const json = JSON.stringify(item);
      const left = count.get(json) ?? 0;
      if (left > 0) count.set(json, left - 1);
      else after.push(item);
    }
    for (const item of prev) {
      const json = JSON.stringify(item);
      const left = count.get(json) ?? 0;
      if (left === 0) continue;
      count.set(json, left - 1);
      before.push(item);
    }
  }
  return before.length || after.length ? { prev: before, next: after } : undefined;
}

/** Only what differs on each side; undefined when nothing does. */
function diffValues(prev: Json, next: Json): Sides | undefined {
  if (isObject(prev) && isObject(next)) {
    const before: JsonObject = {};
    const after: JsonObject = {};
    for (const key of new Set([...Object.keys(prev), ...Object.keys(next)])) {
      const a = prev[key];
      const b = next[key];
      if (a === undefined) after[key] = b!;
      else if (b === undefined) before[key] = a;
      else {
        const changed = diffValues(a, b);
        if (!changed) continue;
        before[key] = changed.prev!;
        after[key] = changed.next!;
      }
    }
    return Object.keys(before).length || Object.keys(after).length
      ? { prev: before, next: after }
      : undefined;
  }
  if (Array.isArray(prev) && Array.isArray(next)) return diffLists(prev, next);
  if (typeof prev === 'string' && typeof next === 'string')
    return sameText(prev, next) ? undefined : windowOnChange(prev, next);
  return JSON.stringify(prev) === JSON.stringify(next) ? undefined : { prev, next };
}

/** Two texts from just before where they first differ. */
function windowOnChange(prev: string, next: string): { prev: string; next: string } {
  let at = 0;
  while (at < prev.length && at < next.length && prev[at] === next[at]) at++;
  const from = at - TEXT_LEAD;
  if (from <= 0) return { prev, next };
  return { prev: `…${prev.slice(from)}`, next: `…${next.slice(from)}` };
}

/** One side as JSON within `max`: what it is about, then the shortest fields, long texts cut. */
function renderSide(side: Json, subject: string | undefined, max: number): string {
  if (!isObject(side)) {
    for (const limit of TEXT_LIMITS) {
      const json = JSON.stringify(shorten(side, limit));
      if (json.length <= max) return json;
    }
    return JSON.stringify(side).slice(0, max);
  }
  const head: JsonObject =
    subject && side[SUBJECT_KEY] === undefined
      ? { [SUBJECT_KEY]: cutText(subject, SUBJECT_MAX) }
      : {};
  for (const limit of TEXT_LIMITS) {
    const json = JSON.stringify({ ...head, ...(shorten(side, limit) as JsonObject) });
    if (json.length <= max) return json;
  }
  // Still too long: whole fields, shortest first, so a status is never the part that is dropped.
  const kept: JsonObject = { ...head };
  const fields = Object.entries(shorten(side, TEXT_LIMITS.at(-1)!) as JsonObject)
    .map(([key, value]) => ({ key, value, size: JSON.stringify(value).length }))
    .sort((a, b) => a.size - b.size);
  for (const { key, value } of fields) {
    if (JSON.stringify({ ...kept, [key]: value }).length <= max) {
      kept[key] = value;
      continue;
    }
    if (!Array.isArray(value)) continue;
    const some: Json[] = [];
    for (const item of value) {
      if (JSON.stringify({ ...kept, [key]: [...some, item] }).length > max) break;
      some.push(item);
    }
    if (some.length) kept[key] = some;
  }
  return JSON.stringify(kept);
}

const parse = (json: string): Json | undefined => {
  try {
    return JSON.parse(json) as Json;
  } catch {
    return undefined;
  }
};

/** Excerpts of two stored states, at most `max` characters each, showing only what changed. */
export function diffExcerpts(
  prevJson: string,
  nextJson: string,
  max: number,
): { prev: string; next: string } {
  const prev = parse(prevJson);
  const next = parse(nextJson);
  if (prev === undefined || next === undefined) {
    // A state stored before long ones were cut safely is not valid JSON.
    const changed = windowOnChange(prevJson, nextJson);
    return { prev: changed.prev.slice(0, max), next: changed.next.slice(0, max) };
  }
  const changed = diffValues(prev, next) ?? { prev: {}, next: {} };
  const title = isObject(next) ? next[SUBJECT_KEY] : undefined;
  const subject = typeof title === 'string' ? title : undefined;
  return {
    prev: renderSide(changed.prev ?? null, subject, max),
    next: renderSide(changed.next ?? null, subject, max),
  };
}

/** The whole state as an excerpt, for a first observation with nothing to compare to. */
export function stateExcerpt(stateJson: string, max: number): string {
  if (stateJson.length <= max) return stateJson;
  const state = parse(stateJson);
  return state === undefined ? stateJson.slice(0, max) : renderSide(state, undefined, max);
}
