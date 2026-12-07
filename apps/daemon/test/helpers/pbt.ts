// Zero-dependency, deterministic, shrinking Property-Based Testing (PBT) helper for Node's test runner.
// Uses a seedable Mulberry32 PRNG so every failure is 100% reproducible and automatically shrunk to
// a minimal counterexample.

export class Prng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Uniform float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Uniform integer in [min, max] inclusive. */
  int(min: number, max: number): number {
    if (max <= min) return min;
    return min + Math.floor(this.next() * (max - min + 1));
  }

  bool(p = 0.5): boolean {
    return this.next() < p;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }
}

export interface Arbitrary<T> {
  generate(rng: Prng): T;
  shrink?(value: T): Iterable<T>;
}

function* shrinkInt(n: number, min: number): Iterable<number> {
  if (n === min) return;
  const target = min <= 0 && n > 0 ? 0 : min;
  if (target !== n) yield target;
  let step = Math.trunc((n - target) / 2);
  while (step !== 0) {
    const candidate = n - step;
    if (candidate !== n && candidate !== target) yield candidate;
    step = Math.trunc(step / 2);
  }
}

function* shrinkString(s: string, minLen = 0): Iterable<string> {
  if (s.length <= minLen) return;
  if (minLen === 0) yield '';
  if (s.length > minLen + 1) {
    const half = Math.max(minLen, Math.floor(s.length / 2));
    yield s.slice(0, half);
    yield s.slice(s.length - half);
  }
  for (let i = 0; i < Math.min(s.length, 12); i++) {
    const candidate = s.slice(0, i) + s.slice(i + 1);
    if (candidate.length >= minLen) yield candidate;
  }
}

function* shrinkArray<T>(
  arr: readonly T[],
  minLen: number,
  shrinkItem?: (v: T) => Iterable<T>,
): Iterable<T[]> {
  if (arr.length > minLen) {
    if (minLen === 0) yield [];
    if (arr.length > minLen + 1) {
      const half = Math.max(minLen, Math.floor(arr.length / 2));
      yield arr.slice(0, half);
      yield arr.slice(arr.length - half);
    }
    for (let i = 0; i < Math.min(arr.length, 10); i++) {
      yield [...arr.slice(0, i), ...arr.slice(i + 1)];
    }
  }
  if (shrinkItem) {
    for (let i = 0; i < Math.min(arr.length, 8); i++) {
      for (const smaller of shrinkItem(arr[i]!)) {
        const copy = arr.slice();
        copy[i] = smaller;
        yield copy;
      }
    }
  }
}

export const arb = {
  constant<T>(value: T): Arbitrary<T> {
    return { generate: () => value };
  },

  constantFrom<T>(...values: readonly T[]): Arbitrary<T> {
    return {
      generate: (rng) => rng.pick(values),
      *shrink(value) {
        if (value !== values[0]) yield values[0]!;
      },
    };
  },

  bool(p = 0.5): Arbitrary<boolean> {
    return {
      generate: (rng) => rng.bool(p),
      *shrink(value) {
        if (value) yield false;
      },
    };
  },

  int(min: number, max: number): Arbitrary<number> {
    return {
      generate: (rng) => rng.int(min, max),
      shrink: (value) => shrinkInt(value, min),
    };
  },

  string(options: { minLen?: number; maxLen?: number; alphabet?: string } = {}): Arbitrary<string> {
    const minLen = options.minLen ?? 0;
    const maxLen = options.maxLen ?? 24;
    const alphabet =
      options.alphabet ?? 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-./ ';
    return {
      generate(rng) {
        const len = rng.int(minLen, maxLen);
        let out = '';
        for (let i = 0; i < len; i++) {
          out += alphabet[rng.int(0, alphabet.length - 1)]!;
        }
        return out;
      },
      shrink: (value) => shrinkString(value, minLen),
    };
  },

  array<T>(item: Arbitrary<T>, options: { minLen?: number; maxLen?: number } = {}): Arbitrary<T[]> {
    const minLen = options.minLen ?? 0;
    const maxLen = options.maxLen ?? 8;
    return {
      generate(rng) {
        const len = rng.int(minLen, maxLen);
        const out: T[] = [];
        for (let i = 0; i < len; i++) out.push(item.generate(rng));
        return out;
      },
      shrink: (value) => shrinkArray(value, minLen, item.shrink),
    };
  },

  oneOf<T>(...arbs: readonly Arbitrary<T>[]): Arbitrary<T> {
    return {
      generate: (rng) => rng.pick(arbs).generate(rng),
    };
  },

  record<T extends Record<string, unknown>>(spec: {
    [K in keyof T]: Arbitrary<T[K]>;
  }): Arbitrary<T> {
    const keys = Object.keys(spec) as (keyof T)[];
    return {
      generate(rng) {
        const out = {} as T;
        for (const k of keys) out[k] = spec[k].generate(rng);
        return out;
      },
      *shrink(value) {
        for (const k of keys) {
          const shrinker = spec[k].shrink;
          if (!shrinker) continue;
          for (const smaller of shrinker(value[k])) {
            yield { ...value, [k]: smaller };
          }
        }
      },
    };
  },

  map<A, B>(base: Arbitrary<A>, fn: (a: A) => B): Arbitrary<B> {
    return {
      generate: (rng) => fn(base.generate(rng)),
    };
  },
};

export interface PropertyOptions {
  runs?: number;
  seed?: number;
  maxShrinkSteps?: number;
}

function formatCounterexample(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Synchronously check `predicate` across `runs` generated values, shrinking any failure. */
export function assertProperty<T>(
  name: string,
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => void | boolean,
  options: PropertyOptions = {},
): void {
  const runs = options.runs ?? 150;
  const seed = options.seed ?? 0x51a7_c0de;
  const maxShrinkSteps = options.maxShrinkSteps ?? 64;
  const rng = new Prng(seed);

  const runOne = (val: T): Error | undefined => {
    try {
      const res = predicate(val);
      if (res === false) return new Error('predicate returned false');
      return undefined;
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  };

  for (let i = 0; i < runs; i++) {
    const sample = arbitrary.generate(rng);
    let err = runOne(sample);
    if (!err) continue;

    let minimal = sample;
    let steps = 0;
    while (arbitrary.shrink && steps < maxShrinkSteps) {
      let improved = false;
      for (const candidate of arbitrary.shrink(minimal)) {
        const nextErr = runOne(candidate);
        if (nextErr) {
          minimal = candidate;
          err = nextErr;
          improved = true;
          steps++;
          break;
        }
      }
      if (!improved) break;
    }

    throw new Error(
      `Property "${name}" failed on run ${i + 1}/${runs} (seed=${seed}, shrinks=${steps})\n` +
        `Counterexample: ${formatCounterexample(minimal)}\n` +
        `Error: ${err.message}`,
      { cause: err },
    );
  }
}

/** Asynchronously check `predicate` across `runs` generated values, shrinking any failure. */
export async function assertAsyncProperty<T>(
  name: string,
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => Promise<void | boolean>,
  options: PropertyOptions = {},
): Promise<void> {
  const runs = options.runs ?? 80;
  const seed = options.seed ?? 0x51a7_c0de;
  const maxShrinkSteps = options.maxShrinkSteps ?? 32;
  const rng = new Prng(seed);

  const runOne = async (val: T): Promise<Error | undefined> => {
    try {
      const res = await predicate(val);
      if (res === false) return new Error('predicate returned false');
      return undefined;
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  };

  for (let i = 0; i < runs; i++) {
    const sample = arbitrary.generate(rng);
    let err = await runOne(sample);
    if (!err) continue;

    let minimal = sample;
    let steps = 0;
    while (arbitrary.shrink && steps < maxShrinkSteps) {
      let improved = false;
      for (const candidate of arbitrary.shrink(minimal)) {
        const nextErr = await runOne(candidate);
        if (nextErr) {
          minimal = candidate;
          err = nextErr;
          improved = true;
          steps++;
          break;
        }
      }
      if (!improved) break;
    }

    throw new Error(
      `Property "${name}" failed on run ${i + 1}/${runs} (seed=${seed}, shrinks=${steps})\n` +
        `Counterexample: ${formatCounterexample(minimal)}\n` +
        `Error: ${err.message}`,
      { cause: err },
    );
  }
}
