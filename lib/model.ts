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
// TVL than a small one's — and adjusted for maturity (how long it has
// operated with no token recorded). The size curve is a Huber fit
// (iteratively reweighted, k = 1.345), so a few outlying multiples do
// not bend it the way ordinary least squares lets them.
//
// Two terms the first version carried are gone, because they failed
// the held-out tests on two snapshots (the dev snapshot and a
// reconstructed Nov 14 one): the 7-day TVL growth multiplier (dropping
// it cut the walk-forward value miss from x1.08 to x0.89 on the dev
// snapshot and from x0.86 to x0.84 on the reconstruction) and the
// chain-breadth multiplier (no held-out gain on either). Maturity
// survives on both. What stays is what the held-out tests keep.
//
// Launch odds come from a logistic regression fitted on the snapshot
// itself — but only on its mature protocols: ones listed at least a
// year before the snapshot date, that are not set aside. The outcome
// is "this protocol has a token recorded". Training on every protocol
// at the floor, as the first version did, teaches the model that
// young protocols have no token — which is true of almost every young
// protocol and says nothing about whether it will launch. A protocol
// listed a month ago with no token has not failed to launch; it has
// not had time. On the mature set the label means something, and the
// held-out numbers show it: random-half AUC 0.79 against 0.65 for the
// all-protocols fit on the dev snapshot. The features are log TVL, log
// age, 7-day change, chain count, the token rate of its own category
// among mature protocols, the audit count, and whether it records a
// GitHub repository. Young protocols are still scored — their odds
// are conservative, because the model measures launch-by-now, and the
// assumptions say so.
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
  // log-log size curve over traded peers: ln(mcap) = a + b * ln(tvl),
  // fitted by Huber regression (robust to outlying multiples)
  olsA: number;
  olsB: number;
  olsR2: number;
  olsN: number;
  globalMultiple: number; // median mcap/tvl over traded peers
  categoryMultiple: Record<string, number>;
  categoryPeers: Record<string, number>;
  // logistic odds: z = w0 + w1*lnTvl + w2*lnAge + w3*growth + w4*lnChains
  //   + w5*catRateMature + w6*ln(1+audits) + w7*github
  // fitted on mature, non-set-aside protocols only (see below)
  oddsWeights: number[];
  oddsMeans: number[];
  oddsStds: number[];
  oddsAuc: number; // in-sample AUC of the odds model, on its training set
  oddsBrier: number; // in-sample Brier score, on its training set
  oddsTrainN: number; // protocols the odds model was fitted on
  oddsMatureDays: number; // "mature" means listed at least this long ago
  // held-out tests
  valueMissWalkForward: number; // median |ln(pred/actual)|, older -> newer
  valueMissRandomHalf: number; // median |ln(pred/actual)|, seeded halves
  valueMissPlacebo: number; // same fit, shuffled target: must be far worse
  oddsBrierWalkForward: number;
  oddsBrierRandomHalf: number;
  oddsBrierPlacebo: number;
  oddsAucWalkForward: number;
  oddsAucRandomHalf: number;
  peerCount: number;
}

export interface Valued {
  protocol: Protocol;
  implied: number; // USD
  odds: number; // 0..1
  expected: number; // implied * odds, USD
  sizeMultiple: number;
  sizeAdj: number;
  maturityMult: number;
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

/** Huber regression on y ~ a + b*x by iteratively reweighted least
 *  squares (k = 1.345, the standard 95%-efficiency constant, 50
 *  iterations from the OLS start). A few protocols with outlying
 *  market-cap / TVL ratios — a meme multiple, a misrecorded cap —
 *  bend an OLS size curve and with it every implied value; Huber
 *  downweights them instead. Deterministic: fixed start, fixed
 *  iterations, no randomness. Returns the intercept, slope and a
 *  pseudo-R2 (1 - residual SS / total SS) for the board's record. */
function huber(xs: number[], ys: number[], k = 1.345, iters = 50): { a: number; b: number; r2: number } {
  const n = xs.length;
  if (n === 0) return { a: 0, b: 0, r2: 0 };
  let { a, b } = ols(xs, ys);
  const my = ys.reduce((s, v) => s + v, 0) / n;
  for (let it = 0; it < iters; it++) {
    const res = ys.map((y, i) => y - (a + b * (xs[i] as number)));
    const s = 1.4826 * median(res.map((r) => Math.abs(r - median(res))));
    const scale = s > 1e-12 ? s : 1e-12;
    const w = res.map((r) => (Math.abs(r) <= k * scale ? 1 : (k * scale) / Math.abs(r)));
    const sw = w.reduce((s2, v) => s2 + v, 0);
    const mx = w.reduce((s2, wi, i) => s2 + wi * (xs[i] as number), 0) / sw;
    const myw = w.reduce((s2, wi, i) => s2 + wi * (ys[i] as number), 0) / sw;
    let sxx = 0;
    let sxy = 0;
    for (let i = 0; i < n; i++) {
      const dx = (xs[i] as number) - mx;
      sxx += (w[i] as number) * dx * dx;
      sxy += (w[i] as number) * dx * ((ys[i] as number) - myw);
    }
    const b2 = sxx > 0 ? sxy / sxx : 0;
    const a2 = myw - b2 * mx;
    if (Math.abs(a2 - a) < 1e-10 && Math.abs(b2 - b) < 1e-10) {
      a = a2;
      b = b2;
      break;
    }
    a = a2;
    b = b2;
  }
  let ssRes = 0;
  let ssTot = 0;
  for (let i = 0; i < n; i++) {
    ssRes += ((ys[i] as number) - (a + b * (xs[i] as number))) ** 2;
    ssTot += ((ys[i] as number) - my) ** 2;
  }
  return { a, b, r2: clamp(ssTot > 0 ? 1 - ssRes / ssTot : 0, 0, 1) };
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

/** The token rate of a protocol's own category among mature,
 *  non-set-aside protocols only — the population the odds model is
 *  fitted on, so the feature and the fit agree about what "its
 *  category launches" means. */
function categoryTokenRateMature(all: Protocol[], self: Protocol): number {
  let yes = 0;
  let n = 0;
  for (const p of all) {
    if (p.category !== self.category || p.slug === self.slug) continue;
    if (p.setAside !== null) continue;
    if (p.ageDays === null || p.ageDays < ODDS_MATURE_DAYS) continue;
    n++;
    if (p.hasToken) yes++;
  }
  if (n === 0) return categoryTokenRate(all, self);
  return (yes + 1) / (n + 2);
}

/** "Mature" for the odds model: listed at least a year before the
 *  snapshot date. A younger protocol with no token has not failed to
 *  launch; it has not had time, so its label would be noise. */
export const ODDS_MATURE_DAYS = 365;

/** The protocols the odds model is fitted on: mature, not set aside.
 *  A set-aside protocol (a bridge, a CEX) will never launch by
 *  construction, so it would teach the model that its whole category
 *  never launches — the same label noise in the other direction. */
export function oddsTrainingSet(all: Protocol[]): Protocol[] {
  return all.filter((p) => p.setAside === null && p.ageDays !== null && p.ageDays >= ODDS_MATURE_DAYS);
}

function features(all: Protocol[], p: Protocol): number[] {
  const growth = clamp(p.change7d ?? 0, -80, 200) / 100;
  return [
    Math.log(p.tvl),
    Math.log(Math.max(1, p.ageDays ?? 365)),
    growth,
    Math.log(Math.max(1, p.chains.length)),
    categoryTokenRateMature(all, p),
    Math.log1p(Math.max(0, p.auditsNum)),
    p.hasGithub ? 1 : 0,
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
  return huber(xs, ys);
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
  maturityMult: number;
} {
  // Size curve: the fitted log-log slope bends the multiple with size.
  // b < 1 means the multiple falls as TVL grows; clamp the bend so no
  // protocol's value is ever more than halved or raised by 60% by size.
  const slope = clamp(curve.b, 0.3, 1.0);
  const sizeAdj = clamp((p.tvl / refTvl) ** (slope - 1), 0.5, 1.6);
  const sizeMultiple = catMult * sizeAdj;
  // Maturity: value rises with operating age and saturates — an unknown
  // age is treated as one year, never as zero. The 7-day growth and
  // chain-breadth multipliers the first version applied are gone:
  // both failed the held-out tests on two snapshots (see the header),
  // so the implied value is TVL x category multiple x size adjustment
  // x maturity, nothing else.
  const ageDays = p.ageDays ?? 365;
  const maturityMult = 0.7 + 0.45 * (1 - Math.exp(-ageDays / 730));
  const implied = p.tvl * sizeMultiple * maturityMult;
  return { implied, sizeMultiple, sizeAdj, maturityMult };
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
  const train = oddsTrainingSet(all);
  const rows = train.map((p) => ({ x: features(all, p), y: p.hasToken ? 1 : 0 }));
  const inScores = rows.map(() => 0.5);
  const inLabels = rows.map((r) => r.y);
  // features() always returns seven numbers; fall back to seven when
  // there is no row to read the length from.
  const d = rows.length > 0 ? (rows[0] as { x: number[] }).x.length : 7;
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
    oddsTrainN: rows.length,
    oddsMatureDays: ODDS_MATURE_DAYS,
    valueMissWalkForward: NaN,
    valueMissRandomHalf: NaN,
    valueMissPlacebo: NaN,
    oddsBrierWalkForward: NaN,
    oddsBrierRandomHalf: NaN,
    oddsBrierPlacebo: NaN,
    oddsAucWalkForward: NaN,
    oddsAucRandomHalf: NaN,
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

  // --- odds model on mature, non-set-aside protocols only ---
  // (see the header: a young protocol with no token has not failed
  // to launch, and a set-aside one never will, so neither belongs in
  // the training labels)
  const trainSet = oddsTrainingSet(all);
  const rows = trainSet.map((p) => ({ x: features(all, p), y: p.hasToken ? 1 : 0 }));
  const odds = rows.length > 0 ? fitLogistic(rows) : { w: new Array<number>(8).fill(0), means: new Array<number>(7).fill(0), stds: new Array<number>(7).fill(1) };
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

  // Walk-forward odds: train on the older mature half, test on the
  // newer mature half — the same time split as the value test, on the
  // population the odds model is fitted on.
  const matureDated = trainSet.filter((p) => p.listedAt !== null).sort((a, b) => (a.listedAt as number) - (b.listedAt as number));
  const mh = Math.floor(matureDated.length / 2);
  const trainRows = matureDated.slice(0, mh).map((p) => ({ x: features(all, p), y: p.hasToken ? 1 : 0 }));
  const testRows = matureDated.slice(mh).map((p) => ({ x: features(all, p), y: p.hasToken ? 1 : 0 }));
  const wfOdds = trainRows.length > 0 ? fitLogistic(trainRows) : odds;
  const wfScores = testRows.map((r) => predictOdds(wfOdds, r.x));
  const oddsBrierWalkForward = brier(wfScores, testRows.map((r) => r.y));
  const oddsAucWalkForward = auc(wfScores, testRows.map((r) => r.y));

  // Seeded random halves of the mature set: the same seed every run.
  const rngOdds = mulberry32(20261214);
  const shuffledMature = [...trainSet];
  for (let i = shuffledMature.length - 1; i > 0; i--) {
    const j = Math.floor(rngOdds() * (i + 1));
    [shuffledMature[i], shuffledMature[j]] = [shuffledMature[j], shuffledMature[i]];
  }
  const mh2 = Math.floor(shuffledMature.length / 2);
  const rhTrain = shuffledMature.slice(0, mh2).map((p) => ({ x: features(all, p), y: p.hasToken ? 1 : 0 }));
  const rhTest = shuffledMature.slice(mh2).map((p) => ({ x: features(all, p), y: p.hasToken ? 1 : 0 }));
  const rhOdds = rhTrain.length > 0 ? fitLogistic(rhTrain) : odds;
  const rhScores = rhTest.map((r) => predictOdds(rhOdds, r.x));
  const oddsBrierRandomHalf = brier(rhScores, rhTest.map((r) => r.y));
  const oddsAucRandomHalf = auc(rhScores, rhTest.map((r) => r.y));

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
    oddsTrainN: rows.length,
    oddsMatureDays: ODDS_MATURE_DAYS,
    valueMissWalkForward,
    valueMissRandomHalf,
    valueMissPlacebo,
    oddsBrierWalkForward,
    oddsBrierRandomHalf,
    oddsBrierPlacebo,
    oddsAucWalkForward,
    oddsAucRandomHalf,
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
    maturityMult: parts.maturityMult,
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
