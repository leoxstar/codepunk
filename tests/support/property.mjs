/**
 * Deterministic seeded property-based testing & counterexample shrinking helper
 * (zero external dependencies; adheres to REVIEWED_CATALOG).
 */

export function createRng(seed = 0x5eed1234) {
  let state = seed >>> 0;
  return {
    next() {
      // Mulberry32 deterministic PRNG
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    bool(probability = 0.5) {
      return this.next() < probability;
    },
    pick(items) {
      return items[this.int(0, items.length - 1)];
    },
    shuffle(items) {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = this.int(0, i);
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    },
    subset(items, minLen = 0, maxLen = items.length) {
      const count = this.int(minLen, Math.min(maxLen, items.length));
      return this.shuffle(items).slice(0, count);
    },
  };
}

function defaultShrinkCandidates(value) {
  if (Array.isArray(value)) {
    const out = [];
    if (value.length > 0) {
      out.push([]);
      for (let i = 0; i < value.length; i += 1) {
        out.push([...value.slice(0, i), ...value.slice(i + 1)]);
      }
    }
    return out;
  }
  if (typeof value === "string" && value.length > 1) {
    const out = [value.slice(0, Math.floor(value.length / 2))];
    for (let i = 0; i < Math.min(value.length, 16); i += 1) {
      out.push(value.slice(0, i) + value.slice(i + 1));
    }
    return out;
  }
  if (typeof value === "number" && Number.isFinite(value) && value !== 0) {
    return [0, Math.trunc(value / 2)];
  }
  return [];
}

/**
 * Runs a synchronous or async property `runs` times with deterministic RNG.
 * On failure, shrinks the failing sample to a minimal counterexample and throws
 * an Error containing seed, run index, shrunk input, and failure reason.
 */
export async function forAll(options, generate, predicate) {
  const {
    name = "property",
    seed = 0x20260401,
    runs = 150,
    shrink = defaultShrinkCandidates,
    maxShrinkSteps = 40,
  } = options;
  const rng = createRng(seed);

  const checkSample = async (sample) => {
    try {
      const result = await predicate(sample);
      if (result === false) {
        return new Error("property predicate returned false");
      }
      return null;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  };

  for (let run = 0; run < runs; run += 1) {
    const sample = generate(rng, run);
    let failure = await checkSample(sample);
    if (failure === null) {
      continue;
    }
    let minimal = sample;
    let steps = 0;
    while (steps < maxShrinkSteps) {
      let improved = false;
      for (const candidate of shrink(minimal)) {
        steps += 1;
        const nextFailure = await checkSample(candidate);
        if (nextFailure !== null) {
          minimal = candidate;
          failure = nextFailure;
          improved = true;
          break;
        }
        if (steps >= maxShrinkSteps) {
          break;
        }
      }
      if (!improved) {
        break;
      }
    }
    throw new Error(
      `Property "${name}" failed on run ${run + 1}/${runs} (seed=${seed}).\n` +
        `Minimal counterexample: ${JSON.stringify(minimal)}\n` +
        `Reason: ${failure.message}`,
      { cause: failure },
    );
  }
}
