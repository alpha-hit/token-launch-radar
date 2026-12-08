// board.ts — assembling board.json: the ranked rows, the audit, the
// model record and the assumptions, all in one deterministic document.
//
// A row carries everything the dashboard and the judge need: the
// protocol, its value and odds with every factor shown, its bootstrap
// rank range, its farm plan, its risks and its evidence — short strings
// that cite the snapshot's own figures, so any number on the board can
// be traced back to the data.

import type { Audit, Protocol } from './snapshot.ts';
import type { Fit, Valued } from './model.ts';
import type { FarmPlan } from './farm.ts';

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string;
  chains: string[];
  url: string;
  tvl_usd: number;
  tvl_change_7d_pct: number | null;
  age_days: number | null;
  listed_at: number | null;
  watchlist: boolean;
  implied_value_usd: number;
  launch_odds: number;
  expected_value_usd: number;
  rank_range: [number, number];
  factors: {
    size_multiple: number;
    size_adjustment: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    breadth_multiplier: number;
  };
  farm_plan: FarmPlan;
  risks: string[];
  evidence: string[];
}

export interface Board {
  schema: string;
  title: string;
  snapshot: {
    rows: number;
    at_tvl_floor: number;
    snapshot_date_utc: string;
  };
  model: {
    name: string;
    formula: string;
    peers: number;
    global_multiple: number;
    size_curve: { intercept: number; slope: number; r2: number };
    odds_auc: number;
    odds_brier: number;
    odds_train_n: number;
    held_out: {
      value_miss_walk_forward: number;
      value_miss_random_half: number;
      value_miss_placebo: number;
      odds_brier_walk_forward: number;
      odds_brier_random_half: number;
      odds_brier_placebo: number;
      odds_auc_walk_forward: number;
      odds_auc_random_half: number;
    };
  };
  audit: Audit;
  assumptions: string[];
  rows: BoardRow[];
}

export interface ValuedWithPlan extends Valued {
  farmPlan: FarmPlan;
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
const round4 = (v: number): number => Math.round(v * 10000) / 10000;

function risksFor(p: Protocol, v: Valued): string[] {
  const risks: string[] = [];
  if (p.ageDays !== null && p.ageDays < 180) risks.push('Young protocol: under 6 months of recorded history.');
  if (p.ageDays === null) risks.push('No listing date recorded: age is assumed at one year.');
  if (p.change7d !== null && p.change7d < -10) risks.push(`TVL fell ${round2(p.change7d)}% in the last 7 days.`);
  if (p.chains.length <= 1) risks.push('Single-chain: all value sits on one chain.');
  if (p.audits === '0') risks.push('No audit recorded by DefiLlama.');
  if (p.category === 'CDP') risks.push('Issues a stable asset that itself trades; a launch here would be a governance token, distinct from the stable asset.');
  if (v.odds < 0.35) risks.push('Launch odds under 35%: the profile looks like protocols that stay tokenless.');
  if (v.rankHi - v.rankLo > 40) risks.push('Wide bootstrap rank range: the rank is sensitive to the peer fit.');
  if (risks.length === 0) risks.push('No single dominant risk in the snapshot record.');
  return risks;
}

function evidenceFor(p: Protocol, v: Valued, fit: Fit): string[] {
  const ev: string[] = [];
  ev.push(
    `TVL $${Math.round(p.tvl).toLocaleString('en-US')}` +
      (p.change7d !== null ? `, ${p.change7d >= 0 ? '+' : ''}${round2(p.change7d)}% in 7 days` : ', 7-day change not recorded') +
      `, ${p.chains.length} chain${p.chains.length === 1 ? '' : 's'} (${p.chains.slice(0, 3).join(', ')}${p.chains.length > 3 ? ', …' : ''}).`,
  );
  if (p.ageDays !== null) ev.push(`Listed ${p.ageDays} days before the snapshot date; no token recorded since.`);
  else ev.push('No listing date recorded; age assumed at 365 days.');
  const peers = fit.categoryPeers[p.category] ?? 0;
  ev.push(
    `Category ${p.category}: ${peers} traded peer${peers === 1 ? '' : 's'} set the multiple at ${round4(v.sizeMultiple)}x of TVL` +
      (peers < 5 ? ' (small sample, shrunk toward the global median).' : '.'),
  );
  ev.push(
    `Implied value $${Math.round(v.implied).toLocaleString('en-US')} x launch odds ${round4(v.odds)} = expected $${Math.round(v.expected).toLocaleString('en-US')}.`,
  );
  return ev;
}

export function buildBoard(
  valued: ValuedWithPlan[],
  fit: Fit,
  audit: Audit,
  snapshotRows: number,
  atFloor: number,
  snapshotIso: string,
): Board {
  const rows: BoardRow[] = valued.map((v, i) => {
    const p = v.protocol;
    return {
      rank: i + 1,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      url: p.url,
      tvl_usd: Math.round(p.tvl),
      tvl_change_7d_pct: p.change7d === null ? null : round2(p.change7d),
      age_days: p.ageDays,
      listed_at: p.listedAt,
      watchlist: p.watchlist,
      implied_value_usd: Math.round(v.implied),
      launch_odds: round4(v.odds),
      expected_value_usd: Math.round(v.expected),
      rank_range: [v.rankLo, v.rankHi],
      factors: {
        size_multiple: round4(v.sizeMultiple),
        size_adjustment: round4(v.sizeAdj),
        // The model applies no growth or breadth adjustment (both
        // failed the held-out tests; see the assumptions), so these
        // read 1: the dashboard's sandbox still lets a reader test
        // one interactively, from the stored implied value.
        growth_multiplier: 1,
        maturity_multiplier: round4(v.maturityMult),
        breadth_multiplier: 1,
      },
      farm_plan: v.farmPlan,
      risks: risksFor(p, v),
      evidence: evidenceFor(p, v, fit),
    };
  });
  return {
    schema: 'token-radar/board/v1',
    title: 'Northlight — Token Launch Radar',
    snapshot: { rows: snapshotRows, at_tvl_floor: atFloor, snapshot_date_utc: snapshotIso },
    model: {
      name: 'Northlight value x odds',
      formula: 'expected = TVL x category multiple x size adjustment x maturity x launch odds',
      peers: fit.peerCount,
      global_multiple: round4(fit.globalMultiple),
      size_curve: { intercept: round4(fit.olsA), slope: round4(fit.olsB), r2: round4(fit.olsR2) },
      odds_auc: round4(fit.oddsAuc),
      odds_brier: round4(fit.oddsBrier),
      odds_train_n: fit.oddsTrainN,
      held_out: {
        value_miss_walk_forward: round4(fit.valueMissWalkForward),
        value_miss_random_half: round4(fit.valueMissRandomHalf),
        value_miss_placebo: round4(fit.valueMissPlacebo),
        odds_brier_walk_forward: round4(fit.oddsBrierWalkForward),
        odds_brier_random_half: round4(fit.oddsBrierRandomHalf),
        odds_brier_placebo: round4(fit.oddsBrierPlacebo),
        odds_auc_walk_forward: round4(fit.oddsAucWalkForward),
        odds_auc_random_half: round4(fit.oddsAucRandomHalf),
      },
    },
    audit,
    assumptions: [
      'A launch is worth the protocol’s implied value only if a token launches; expected value multiplies by fitted launch odds.',
      'Category multiples are medians of market-cap / TVL over the snapshot’s own traded peers, shrunk toward the global median for small samples.',
      ...(fit.peerCount === 0
        ? [
            'No traded peer in this snapshot records a market cap, so the launch multiple falls back to a stated 0.25x of TVL with a flat size curve; the ranking then rests on the odds model and the snapshot’s own TVLs, not on fitted multiples.',
          ]
        : []),
      'The size curve is a Huber fit (k = 1.345) on log market cap against log TVL over the traded peers, so a few outlying multiples do not bend it.',
      'The 7-day TVL growth multiplier and the chain-breadth multiplier were dropped: both failed the held-out tests on the dev snapshot and on a reconstructed Nov 14 snapshot (dropping growth cut the walk-forward value miss from x1.08 to x0.89 on the dev snapshot). Maturity survives on both.',
      'The odds model is a logistic regression on "has a token recorded", fitted only on mature protocols (listed at least a year before the snapshot date, not set aside) — a young protocol with no token has not failed to launch, and a set-aside one never will, so neither belongs in the training labels. Young protocols are still scored, but their odds are conservative: the model measures launch-by-now, not launch-in-the-next-year.',
      'Farm economics assume a 7.5% airdrop pool, a farmer base of 2% of TVL, at most 5% of the pool to one farmer, 5%/yr on idle capital, and the farmer’s time charged at $25/hour; gas costs are per-chain estimates. A plan is FARM only when its net clears $25/hour of the farmer’s time.',
      'Implied values are the model’s claims about what a launch would be worth if the protocol’s record stayed as the data shows it — not financial advice.',
    ],
    rows,
  };
}

/** JSON with sorted keys and a fixed shape: one spelling per value, so
 *  two runs on the same snapshot write byte-identical files. */
export function stableJson(value: unknown, indent = 2): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v !== null && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(o).sort()) out[k] = sorted(o[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(sorted(value), null, indent) + '\n';
}

// Valued rows carry their farm plan alongside the valuation; the board
// builder reads it off the same object.
