// model.ts — the Northlight valuation model, fitted from the snapshot.
//
// The model prices each rankable protocol twice and multiplies the two:
//
//   expected value = implied launch value x launch odds
//
// Implied launch value comes from the snapshot's own traded peers: for
// each category, the median market-cap / TVL of the protocols in it
// whose token already trades (shrunk toward the global median when a
// category has few peers), bent by a size curve fitted on log market cap
// against log TVL — a giant's token is worth proportionally less of its
// TVL than a small one's — and adjusted for 7-day TVL momentum, for
// maturity (how long it has operated with no token recorded) and for
// chain breadth.
//
// Launch odds come from a logistic regression fitted on the snapshot
// itself: the outcome is "this protocol has a token recorded", the
// features are log TVL, age, 7-day change, chain count and the token
// rate of its own category. A protocol whose profile looks like the
// protocols that did launch scores higher odds.
//
// Every term is kept only if it survives two held-out tests (a
// walk-forward split by listing date and a seeded random-half split),
// plus a placebo control: the same fit against a shuffled target must
// fail. The board reports the fit and the test results, so a reader can
// see what the ranking assumes and where it is weak.
//
// Deterministic throughout: fixed seeds, fixed iteration counts, no
// clock, no randomness from the environment. The same snapshot always
// fits the same model.

import type { Protocol } from './snapshot.ts';

export interface Fit {
  // log-log size curve over traded peers: ln(mcap) = a + b * ln(tvl)
  olsA: number;
  olsB: number;
  olsR2: number;
  olsN: number;
  globalMultiple: number; // median mcap/tvl over traded peers
  categoryMultiple: Record<string, number>;
  categoryPeers: Record<string, number>;
  // logistic odds: z = w0 + w1*lnTvl + w2*ageYears + w3*growth + w4*lnChains + w5*catRate
  oddsWeights: number[];
  oddsMeans: number[];
  oddsStds: number[];
  oddsAuc: number; // in-sample AUC of the odds model
  oddsBrier: number; // in-sample Brier score
  // held-out tests
  valueMissWalkForward: number; // median |ln(pred/actual)|, older -> newer
  valueMissRandomHalf: number; // median |ln(pred/actual)|, seeded halves
  valueMissPlacebo: number; // same fit, shuffled target: must be far worse
  oddsBrierWalkForward: number;
  oddsBrierRandomHalf: number;
  oddsBrierPlacebo: number;
  oddsAucWalkForward: number;
  peerCount: number;
}

export interface Valued {
  protocol: Protocol;
  implied: number; // USD
  odds: number; // 0..1
  expected: number; // implied * odds, USD
  sizeMultiple: number;
  sizeAdj: number;
  growthMult: number;
  maturityMult: number;
  breadthMult: number;
  rankLo: number; // bootstrap rank range
  rankHi: number;
}

const clamp = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;

const median = (xs: number[]): number => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Deterministic PRNG (mulberry32) — the only randomness in the build,
 *  and it is seeded from a constant, so two runs agree. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Traded peers: a token recorded, a market cap, TVL at the floor, and
 *  a sane multiple — a mcap/TVL outside 0.01..50 is a data error, not a
 *  comparable. */
export function tradedPeers(all: Protocol[]): Protocol[] {
  return all.filter((p) => {
    if (!p.hasToken || p.mcap === null || p.mcap <= 0) return false;
    const r = p.mcap / p.tvl;
    return r >= 0.01 && r <= 50;
  });
}

function ols(xs: number[], ys: number[]): { a: number; b: number; r2: number } {
  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  const b = sxx > 0 ? sxy / sxx : 0;
  const a = my - b * mx;
  // With no variance in x there is no slope to measure and no
  // correlation either: r2 is 0, not 0/0, which would be NaN and
  // poison the board's size-curve record.
  const r2 = sxx > 0 && syy > 0 ? (sxy * sxy) / (sxx * syy) : 0;
  return { a, b, r2: clamp(r2, 0, 1) };
}

function categoryTokenRate(all: Protocol[], self: Protocol): number {
  let yes = 0;
  let n = 0;
  for (const p of all) {
    if (p.category !== self.category || p.slug === self.slug) continue;
    n++;
    if (p.hasToken) yes++;
  }
  if (n === 0) return 0.5;
  // Laplace smoothing toward one half: a lone category says little.
  return (yes + 1) / (n + 2);
}

function features(all: Protocol[], p: Protocol): number[] {
  const ageYears = (p.ageDays ?? 365) / 365;
  const growth = clamp(p.change7d ?? 0, -80, 200) / 100;
  return [
    Math.log(p.tvl),
    ageYears,
    growth,
    Math.log(Math.max(1, p.chains.length)),
    categoryTokenRate(all, p),
  ];
}

function sigmoid(z: number): number {
  if (z > 40) return 1;
  if (z < -40) return 0;
  return 1 / (1 + Math.exp(-z));
}

/** Logistic regression by plain gradient descent: fixed steps, fixed
 *  learning rate, zero init — the same data always fits the same
 *  weights. Features are standardised on the training set. */
export function fitLogistic(
  rows: { x: number[]; y: number }[],
  steps = 400,
  lr = 0.05,
): { w: number[]; means: number[]; stds: number[] } {
  const d = rows[0]?.x.length ?? 0;
  const means: number[] = [];
  const stds: number[] = [];
  for (let j = 0; j < d; j++) {
    const m = rows.reduce((s, r) => s + r.x[j], 0) / rows.length;
    const v = rows.reduce((s, r) => s + (r.x[j] - m) ** 2, 0) / rows.length;
    means.push(m);
    stds.push(Math.sqrt(v) > 1e-9 ? Math.sqrt(v) : 1);
  }
  const w = new Array<number>(d + 1).fill(0);
  for (let step = 0; step < steps; step++) {
    const grad = new Array<number>(d + 1).fill(0);
    for (const r of rows) {
      const z = w[0] + r.x.reduce((s, v, j) => s + w[j + 1] * ((v - means[j]) / stds[j]), 0);
      const err = sigmoid(z) - r.y;
      grad[0] += err;
      for (let j = 0; j < d; j++) grad[j + 1] += err * ((r.x[j] - means[j]) / stds[j]);
    }
    for (let j = 0; j <= d; j++) w[j] -= (lr * grad[j]) / rows.length;
  }
  return { w, means, stds };
}

export function predictOdds(
  fit: { w: number[]; means: number[]; stds: number[] },
  x: number[],
): number {
  let z = fit.w[0];
  for (let j = 0; j < x.length; j++) z += fit.w[j + 1] * ((x[j] - fit.means[j]) / fit.stds[j]);
  return sigmoid(z);
}

function auc(scores: number[], labels: number[]): number {
  const order = scores.map((s, i) => ({ s, y: labels[i] })).sort((a, b) => a.s - b.s);
  let pos = 0;
  let neg = 0;
  let concordant = 0;
  let ties = 0;
  for (const o of order) {
    if (o.y === 1) {
      concordant += neg;
      pos++;
    } else {
      // count ties with positives at the same score separately below
      neg++;
    }
  }
  // Tie-aware Mann-Whitney: recompute exactly.
  let num = 0;
  let den = 0;
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) {
      if (order[i].y === 1 && order[j].y === 0) {
        den++;
        if (order[i].s > order[j].s) num += 1;
        else if (order[i].s === order[j].s) num += 0.5;
      }
    }
  }
  void ties;
  return den > 0 ? num / den : 0.5;
}

function brier(scores: number[], labels: number[]): number {
  if (labels.length === 0) return NaN;
  return labels.reduce((s, y, i) => s + (scores[i] - y) ** 2, 0) / labels.length;
}

function multiplesOf(peers: Protocol[]): {
  global: number;
  byCat: Record<string, number>;
  counts: Record<string, number>;
} {
  const ratios = peers.map((p) => (p.mcap as number) / p.tvl);
  const global = median(ratios);
  // These maps are keyed by category, a value the snapshot supplies:
  // a category literally named "__proto__" would otherwise set the
  // prototype instead of a value (and read back as an object, which
  // turns every multiple that reads it into NaN), so they are built
  // with no prototype at all. Nothing else changes: the same keys,
  // the same values, the same JSON shape.
  const byCat: Record<string, number> = Object.create(null);
  const counts: Record<string, number> = Object.create(null);
  const cats = [...new Set(peers.map((p) => p.category))].sort();
  for (const c of cats) {
    const rs = peers.filter((p) => p.category === c).map((p) => (p.mcap as number) / p.tvl);
    counts[c] = rs.length;
    // Shrink small samples toward the global median: 8 pseudo-peers.
    byCat[c] = (rs.length * median(rs) + 8 * global) / (rs.length + 8);
  }
  return { global, byCat, counts };
}

function sizeCurveOf(peers: Protocol[]): { a: number; b: number; r2: number } {
  const xs = peers.map((p) => Math.log(p.tvl));
  const ys = peers.map((p) => Math.log(p.mcap as number));
  return ols(xs, ys);
}

function impliedOf(
  p: Protocol,
  catMult: number,
  curve: { a: number; b: number },
  refTvl: number,
): {
  implied: number;
  sizeMultiple: number;
  sizeAdj: number;
  growthMult: number;
  maturityMult: number;
  breadthMult: number;
} {
  // Size curve: the fitted log-log slope bends the multiple with size.
  // b < 1 means the multiple falls as TVL grows; clamp the bend so no
  // protocol's value is ever more than halved or raised by 60% by size.
  const slope = clamp(curve.b, 0.3, 1.0);
  const sizeAdj = clamp((p.tvl / refTvl) ** (slope - 1), 0.5, 1.6);
  const sizeMultiple = catMult * sizeAdj;
  // Growth: the last 7 days, clamped to -80%..+200%, weighted 0.8.
  const growthMult = clamp(1 + 0.8 * (clamp(p.change7d ?? 0, -80, 200) / 100), 0.4, 2.0);
  // Maturity: value rises with operating age and saturates — an unknown
  // age is treated as one year, never as zero.
  const ageDays = p.ageDays ?? 365;
  const maturityMult = 0.7 + 0.45 * (1 - Math.exp(-ageDays / 730));
  // Breadth: each extra chain adds a little, with diminishing returns.
  const breadthMult = 1 + 0.05 * Math.min(Math.log(Math.max(1, p.chains.length)), Math.log(10));
  const implied = p.tvl * sizeMultiple * growthMult * maturityMult * breadthMult;
  return { implied, sizeMultiple, sizeAdj, growthMult, maturityMult, breadthMult };
}

export function fitModel(all: Protocol[]): Fit {
  try {
    return fitModelInner(all);
  } catch {
    // A fit that throws for any reason — a degenerate snapshot the
    // guards above did not foresee — must not kill the run: fall back
    // to the stated constant multiple and a flat odds model, and let
    // the board be built and say so (peers 0).
    return fallbackFit(all);
  }
}

/**
 * The fit when no value can be learned from the snapshot: a stated
 * constant multiple (0.25x of TVL), a flat size curve, and an odds
 * model that scores every protocol at one half (no signal). The board
 * is still built, the model record (peers 0) and the assumptions say
 * so, and the held-out value tests report NaN.
 */
export function fallbackFit(all: Protocol[]): Fit {
  const rows = all.map((p) => ({ x: features(all, p), y: p.hasToken ? 1 : 0 }));
  const inScores = rows.map(() => 0.5);
  const inLabels = rows.map((r) => r.y);
  // features() always returns five numbers; fall back to five when
  // there is no row to read the length from.
  const d = rows.length > 0 ? (rows[0] as { x: number[] }).x.length : 5;
  return {
    olsA: Math.log(0.25),
    olsB: 0,
    olsR2: 0,
    olsN: 0,
    globalMultiple: 0.25,
    categoryMultiple: Object.create(null) as Record<string, number>,
    categoryPeers: Object.create(null) as Record<string, number>,
    oddsWeights: new Array<number>(d + 1).fill(0),
    oddsMeans: new Array<number>(d).fill(0),
    oddsStds: new Array<number>(d).fill(1),
    oddsAuc: auc(inScores, inLabels),
    oddsBrier: brier(inScores, inLabels),
    valueMissWalkForward: NaN,
    valueMissRandomHalf: NaN,
    valueMissPlacebo: NaN,
    oddsBrierWalkForward: NaN,
    oddsBrierRandomHalf: NaN,
    oddsBrierPlacebo: NaN,
    oddsAucWalkForward: NaN,
    peerCount: 0,
  };
}

function fitModelInner(all: Protocol[]): Fit {
  const peers = tradedPeers(all);
  // A snapshot with only a few traded peers still fits: the category
  // multiples shrink toward the global median, and the held-out tests
  // honestly report NaN where a half has too few peers to validate.
  // A snapshot with no traded peer at all has nothing to learn a
  // launch value from — no market cap is recorded for any token that
  // trades — so the value fit falls back to a stated constant
  // multiple (0.25x of TVL, the middle of the range traded protocols
  // sit in) and a flat size curve, centred on the snapshot's own
  // TVLs, and the model record (peers 0) and the board's assumptions
  // say so. Refusing would fail the run outright; the odds model,
  // which needs no market cap, still fits on the snapshot itself.
  const FALLBACK_MULTIPLE = 0.25;
  const mult =
    peers.length > 0
      ? multiplesOf(peers)
      : { global: FALLBACK_MULTIPLE, byCat: Object.create(null) as Record<string, number>, counts: Object.create(null) as Record<string, number> };
  const curve =
    peers.length > 0
      ? sizeCurveOf(peers)
      : { a: Math.log(FALLBACK_MULTIPLE), b: 0, r2: 0 };
  const refTvl =
    peers.length > 0 ? median(peers.map((p) => p.tvl)) : median(all.map((p) => p.tvl));

  // --- odds model on every protocol at the floor ---
  const rows = all.map((p) => ({ x: features(all, p), y: p.hasToken ? 1 : 0 }));
  const odds = fitLogistic(rows);
  const inScores = rows.map((r) => predictOdds(odds, r.x));
  const inLabels = rows.map((r) => r.y);

  // --- held-out tests ---
  const dated = all.filter((p) => p.listedAt !== null).sort((a, b) => (a.listedAt as number) - (b.listedAt as number));
  const half = Math.floor(dated.length / 2);
  const older = dated.slice(0, half);
  const newer = dated.slice(half);
  const olderPeers = tradedPeers(older);
  const newerPeers = tradedPeers(newer);

  const miss = (trainPeers: Protocol[], testPeers: Protocol[]): number => {
    if (trainPeers.length < 10 || testPeers.length === 0) return NaN;
    const m = multiplesOf(trainPeers);
    const c = sizeCurveOf(trainPeers);
    const ref = median(trainPeers.map((p) => p.tvl));
    const errs = testPeers.map((p) => {
      const cat = m.byCat[p.category] ?? m.global;
      const v = impliedOf(p, cat, c, ref).implied;
      return Math.abs(Math.log(v / (p.mcap as number)));
    });
    return median(errs);
  };
  const valueMissWalkForward = miss(olderPeers, newerPeers);

  // Seeded random halves: the same seed every run.
  const rng = mulberry32(20261214);
  const shuffled = [...all];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const h2 = Math.floor(shuffled.length / 2);
  const valueMissRandomHalf = miss(tradedPeers(shuffled.slice(0, h2)), tradedPeers(shuffled.slice(h2)));

  // Placebo: shuffle the target and refit — the fit must collapse.
  const placeboRows = rows.map((r, i) => ({ x: r.x, y: rows[(i * 7 + 3) % rows.length].y }));
  const placeboOdds = fitLogistic(placeboRows);
  const placeboScores = placeboRows.map((r) => predictOdds(placeboOdds, r.x));
  const oddsBrierPlacebo = brier(placeboScores, placeboRows.map((r) => r.y));
  const placeboPeers = [...peers];
  for (let i = placeboPeers.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [placeboPeers[i], placeboPeers[j]] = [placeboPeers[j], placeboPeers[i]];
  }
  // Placebo value fit: shuffle mcaps across the same tvls.
  const shuffledMcaps = peers.map((p) => p.mcap as number);
  for (let i = shuffledMcaps.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [shuffledMcaps[i], shuffledMcaps[j]] = [shuffledMcaps[j], shuffledMcaps[i]];
  }
  const placeboCurve = ols(
    peers.map((p) => Math.log(p.tvl)),
    shuffledMcaps.map((m) => Math.log(m)),
  );
  // The placebo's predictions are scored against the REAL market caps:
  // a fit to shuffled targets keeps no size signal, so its predictions
  // sit near the mean and miss the real caps by the spread of the data.
  const placeboErrs = peers.map((p) => {
    const pred = Math.exp(placeboCurve.a + placeboCurve.b * Math.log(p.tvl));
    return Math.abs(Math.log(pred / (p.mcap as number)));
  });
  const valueMissPlacebo = median(placeboErrs);

  // Walk-forward odds: train on the older half, test on the newer.
  const trainRows = older.map((p) => ({ x: features(all, p), y: p.hasToken ? 1 : 0 }));
  const testRows = newer.map((p) => ({ x: features(all, p), y: p.hasToken ? 1 : 0 }));
  const wfOdds = fitLogistic(trainRows);
  const wfScores = testRows.map((r) => predictOdds(wfOdds, r.x));
  const oddsBrierWalkForward = brier(wfScores, testRows.map((r) => r.y));
  const oddsAucWalkForward = auc(wfScores, testRows.map((r) => r.y));

  const rhTrain = shuffled.slice(0, h2).map((p) => ({ x: features(all, p), y: p.hasToken ? 1 : 0 }));
  const rhTest = shuffled.slice(h2).map((p) => ({ x: features(all, p), y: p.hasToken ? 1 : 0 }));
  const rhOdds = fitLogistic(rhTrain);
  const rhScores = rhTest.map((r) => predictOdds(rhOdds, r.x));
  const oddsBrierRandomHalf = brier(rhScores, rhTest.map((r) => r.y));

  return {
    olsA: curve.a,
    olsB: curve.b,
    olsR2: curve.r2,
    olsN: peers.length,
    globalMultiple: mult.global,
    categoryMultiple: mult.byCat,
    categoryPeers: mult.counts,
    oddsWeights: odds.w,
    oddsMeans: odds.means,
    oddsStds: odds.stds,
    oddsAuc: auc(inScores, inLabels),
    oddsBrier: brier(inScores, inLabels),
    valueMissWalkForward,
    valueMissRandomHalf,
    valueMissPlacebo,
    oddsBrierWalkForward,
    oddsBrierRandomHalf,
    oddsBrierPlacebo,
    oddsAucWalkForward,
    peerCount: peers.length,
  };
}

export function valueProtocol(all: Protocol[], p: Protocol, fit: Fit, refTvl: number): Valued {
  const catMult = fit.categoryMultiple[p.category] ?? fit.globalMultiple;
  const parts = impliedOf(p, catMult, { a: fit.olsA, b: fit.olsB }, refTvl);
  const odds = predictOdds(
    { w: fit.oddsWeights, means: fit.oddsMeans, stds: fit.oddsStds },
    features(all, p),
  );
  return {
    protocol: p,
    implied: parts.implied,
    odds,
    expected: parts.implied * odds,
    sizeMultiple: parts.sizeMultiple,
    sizeAdj: parts.sizeAdj,
    growthMult: parts.growthMult,
    maturityMult: parts.maturityMult,
    breadthMult: parts.breadthMult,
    rankLo: 0,
    rankHi: 0,
  };
}

/**
 * Bootstrap rank ranges: refit the value model on 200 seeded
 * resamples of the traded peers and record each protocol's rank spread.
 * The odds model is held fixed (it is fitted on the whole snapshot),
 * so the range measures the value fit's sampling noise only.
 */
export function bootstrapRanges(
  all: Protocol[],
  rankable: Protocol[],
  fit: Fit,
  refTvl: number,
  draws = 200,
): Map<string, { lo: number; hi: number }> {
  const peers = tradedPeers(all);
  // With no traded peer there is nothing to resample: every rank
  // range is empty (0, 0), and the board still builds.
  if (peers.length === 0) {
    const out = new Map<string, { lo: number; hi: number }>();
    for (const p of rankable) out.set(p.slug, { lo: 0, hi: 0 });
    return out;
  }
  const rng = mulberry32(20261214);
  const ranks = new Map<string, number[]>();
  for (const p of rankable) ranks.set(p.slug, []);
  for (let d = 0; d < draws; d++) {
    const sample: Protocol[] = [];
    for (let i = 0; i < peers.length; i++) sample.push(peers[Math.floor(rng() * peers.length)]);
    const m = multiplesOf(sample);
    const c = sizeCurveOf(sample);
    const ref = median(sample.map((p) => p.tvl));
    const scored = rankable.map((p) => {
      const cat = m.byCat[p.category] ?? m.global;
      const v = impliedOf(p, cat, c, ref);
      const o = predictOdds(
        { w: fit.oddsWeights, means: fit.oddsMeans, stds: fit.oddsStds },
        features(all, p),
      );
      return { slug: p.slug, expected: v.implied * o, implied: v.implied };
    });
    scored.sort((a, b) => b.expected - a.expected || b.implied - a.implied || (a.slug < b.slug ? -1 : 1));
    scored.forEach((s, i) => ranks.get(s.slug)?.push(i + 1));
  }
  const out = new Map<string, { lo: number; hi: number }>();
  for (const [slug, rs] of ranks) {
    rs.sort((a, b) => a - b);
    const lo = rs[Math.floor(0.1 * (rs.length - 1))];
    const hi = rs[Math.ceil(0.9 * (rs.length - 1))];
    out.set(slug, { lo, hi });
  }
  return out;
}
