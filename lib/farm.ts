// farm.ts — the farm plan: concrete, costed steps per ranked protocol.
//
// A farm plan is what a reader would actually do to position for a
// launch: use the protocol, on its own chains, for a stated hold, at a
// stated capital tier. Every step names its action, its detail (with
// the protocol's name and chains filled in), a gas-cost estimate and a
// time estimate; the plan totals them and nets them against the
// expected airdrop to give a verdict.
//
// The economics are assumptions, stated on the board and in the
// dashboard, never hidden: an airdrop is assumed to distribute 7.5% of
// the implied launch value (the middle of the 5–10% range token launches
// commonly allocate to early users), a farmer's share of that pool is
// their capital over 2% of the protocol's TVL (the assumed active-farmer
// base), capped at 5% of the pool, and idle capital is charged 5% a
// year. Gas costs are typical per-chain transaction costs, labelled as
// estimates. Nothing here is a promise: the verdict is the model's own
// arithmetic, shown so it can be checked.

import type { Protocol } from './snapshot.ts';
import type { Valued } from './model.ts';

export interface FarmStep {
  n: number;
  action: string;
  detail: string;
  est_cost_usd: number;
  est_time_min: number;
}

export interface FarmPlan {
  steps: FarmStep[];
  capital_tier_usd: number;
  hold_days: number;
  total_gas_usd: number;
  total_time_min: number;
  opportunity_cost_usd: number;
  time_cost_usd: number;
  expected_airdrop_usd: number;
  net_usd: number;
  net_per_hour_usd: number;
  verdict: 'FARM' | 'THIN' | 'SKIP';
  assumptions: string;
}

// Typical transaction cost in USD per chain, as an estimate. The plan
// costs the steps on the protocol's own first chain (alphabetical, so
// the choice is deterministic) and falls back to the default.
const GAS_USD: Record<string, number> = {
  Ethereum: 8.0,
  Arbitrum: 0.3,
  Base: 0.15,
  Optimism: 0.25,
  Solana: 0.02,
  BSC: 0.2,
  Binance: 0.2,
  Polygon: 0.05,
  Avalanche: 0.4,
  Sui: 0.05,
  Aptos: 0.05,
  zkSync: 0.2,
  'zkSync Era': 0.2,
  Linea: 0.2,
  Scroll: 0.25,
  Blast: 0.2,
  Mantle: 0.1,
  Sei: 0.05,
  Hyperliquid: 0.05,
  Berachain: 0.1,
  Sonic: 0.1,
  Unichain: 0.15,
  World: 0.15,
  'World Chain': 0.15,
  TON: 0.05,
  Near: 0.02,
  Cosmos: 0.05,
  Gnosis: 0.1,
  Fantom: 0.1,
  Cronos: 0.1,
  Kava: 0.1,
  Celo: 0.05,
  Moonbeam: 0.1,
  Evmos: 0.1,
};
const GAS_DEFAULT = 0.5;

const AIRDROP_SHARE = 0.075; // assumed: 7.5% of implied value to users
const FARMER_BASE_SHARE = 0.02; // assumed active-farmer base: 2% of TVL
const MAX_USER_POOL_SHARE = 0.05; // one farmer takes at most 5% of the pool
const OPPORTUNITY_APR = 0.05; // 5% a year on idle capital
const TIME_RATE_USD_PER_HOUR = 25; // a farmer's active and monitoring time, charged at $25/hour
const FARM_NET_PER_HOUR = 25; // FARM only when the net clears $25/hour of the farmer's time

const round2 = (v: number): number => Math.round(v * 100) / 100;

function mainChain(p: Protocol): string {
  return p.chains.length > 0 ? p.chains[0] : 'Ethereum';
}

function gas(p: Protocol, txs = 1): number {
  return round2((GAS_USD[mainChain(p)] ?? GAS_DEFAULT) * txs);
}

interface StepSpec {
  action: string;
  detail: string;
  txs: number;
  mins: number;
}

function stepsFor(p: Protocol, v: Valued): StepSpec[] {
  const name = p.name;
  const chain = mainChain(p);
  const cat = p.category;
  const first = (rest: StepSpec[]): StepSpec[] => rest;
  switch (cat) {
    case 'Lending':
      return first([
        { action: 'Bridge funds in', detail: `Move stablecoins to ${chain} for use on ${name}.`, txs: 1, mins: 15 },
        { action: 'Supply collateral', detail: `Supply USDC to ${name}'s lending market on ${chain}.`, txs: 1, mins: 10 },
        { action: 'Borrow against it', detail: `Borrow a modest share of the supplied value to show active use.`, txs: 1, mins: 10 },
        { action: 'Repay in part', detail: `Repay half the borrow after two weeks; keep the position open.`, txs: 1, mins: 5 },
        { action: 'Supply a second asset', detail: `Add a second supplied asset to widen the footprint.`, txs: 1, mins: 10 },
        { action: 'Use the app weekly', detail: `Adjust the position weekly so activity spans the hold window.`, txs: 2, mins: 20 },
        { action: 'Hold to the window', detail: `Keep supplied value in place for the full hold; withdraw only after.`, txs: 1, mins: 5 },
      ]);
    case 'Dexs':
      return first([
        { action: 'Bridge funds in', detail: `Move funds to ${chain} for trading on ${name}.`, txs: 1, mins: 15 },
        { action: 'Swap in', detail: `Swap into the pool's base asset on ${name}.`, txs: 1, mins: 5 },
        { action: 'Add liquidity', detail: `Provide liquidity to the busiest ${name} pool on ${chain}.`, txs: 1, mins: 10 },
        { action: 'Swap weekly', detail: `Route one real swap a week through ${name} to build volume.`, txs: 4, mins: 20 },
        { action: 'Collect fees', detail: `Claim accrued trading fees once during the hold.`, txs: 1, mins: 5 },
        { action: 'Hold the LP position', detail: `Keep liquidity in place for the full hold; remove only after.`, txs: 1, mins: 5 },
      ]);
    case 'Yield':
    case 'Yield Aggregator':
    case 'Risk Curators':
    case 'Onchain Capital Allocator':
      return first([
        { action: 'Bridge funds in', detail: `Move stablecoins to ${chain} for ${name}.`, txs: 1, mins: 15 },
        { action: 'Deposit to a vault', detail: `Deposit into ${name}'s flagship vault on ${chain}.`, txs: 1, mins: 10 },
        { action: 'Deposit a second vault', detail: `Split the deposit across a second ${name} vault or strategy.`, txs: 1, mins: 10 },
        { action: 'Rebalance once', detail: `Move part of the deposit to the better-performing vault mid-hold.`, txs: 1, mins: 10 },
        { action: 'Claim rewards', detail: `Claim any vault rewards once during the hold.`, txs: 1, mins: 5 },
        { action: 'Hold to the window', detail: `Keep deposits in place for the full hold; withdraw only after.`, txs: 1, mins: 5 },
      ]);
    case 'Derivatives':
    case 'Options':
    case 'Perps':
      return first([
        { action: 'Bridge funds in', detail: `Move collateral to ${chain} for ${name}.`, txs: 1, mins: 15 },
        { action: 'Open a small position', detail: `Open a modest perpetual position on ${name} with low leverage.`, txs: 1, mins: 10 },
        { action: 'Close and reopen', detail: `Close the position after a week and open a fresh one.`, txs: 2, mins: 10 },
        { action: 'Provide liquidity', detail: `Add to ${name}'s liquidity pool if one is open on ${chain}.`, txs: 1, mins: 10 },
        { action: 'Trade weekly', detail: `Place one real trade a week so volume spans the hold window.`, txs: 4, mins: 20 },
        { action: 'Flatten at the end', detail: `Close all positions before the hold window ends.`, txs: 1, mins: 5 },
      ]);
    case 'CDP':
      return first([
        { action: 'Bridge funds in', detail: `Move collateral to ${chain} for ${name}.`, txs: 1, mins: 15 },
        { action: 'Lock collateral', detail: `Lock collateral in a ${name} vault on ${chain}.`, txs: 1, mins: 10 },
        { action: 'Mint the stable asset', detail: `Mint ${name}'s stable asset against the locked collateral.`, txs: 1, mins: 5 },
        { action: 'Use the minted asset', detail: `Supply the minted asset to a ${name} pool or hold it in-wallet.`, txs: 1, mins: 10 },
        { action: 'Repay in part', detail: `Repay part of the minted amount mid-hold to show management.`, txs: 1, mins: 5 },
        { action: 'Hold to the window', detail: `Keep the vault open for the full hold; close only after.`, txs: 1, mins: 5 },
      ]);
    case 'RWA':
      return first([
        { action: 'Pass checks', detail: `Complete ${name}'s onboarding or allowlist on ${chain} if one applies.`, txs: 0, mins: 30 },
        { action: 'Bridge funds in', detail: `Move funds to ${chain} for ${name}.`, txs: 1, mins: 15 },
        { action: 'Buy the tokenised asset', detail: `Buy ${name}'s tokenised asset on ${chain}.`, txs: 1, mins: 10 },
        { action: 'Hold through the window', detail: `Hold the position for the full window; RWA value is in the holding.`, txs: 0, mins: 0 },
        { action: 'Claim distributions', detail: `Claim any yield or distribution ${name} pays during the hold.`, txs: 1, mins: 5 },
        { action: 'Review at the end', detail: `Reassess the position at the end of the hold before exiting.`, txs: 0, mins: 10 },
      ]);
    case 'Restaking':
    case 'Liquid Restaking':
      return first([
        { action: 'Bridge funds in', detail: `Move stakeable assets to ${chain} for ${name}.`, txs: 1, mins: 15 },
        { action: 'Restake', detail: `Restake through ${name} on ${chain}.`, txs: 1, mins: 10 },
        { action: 'Delegate to an operator', detail: `Point the restake at a ${name} operator or vault.`, txs: 1, mins: 10 },
        { action: 'Top up once', detail: `Add to the restaked position mid-hold.`, txs: 1, mins: 5 },
        { action: 'Claim rewards', detail: `Claim restaking rewards once during the hold.`, txs: 1, mins: 5 },
        { action: 'Hold to the window', detail: `Keep the restake in place for the full hold.`, txs: 0, mins: 0 },
      ]);
    case 'Staking':
      return first([
        { action: 'Bridge funds in', detail: `Move assets to ${chain} for ${name}.`, txs: 1, mins: 15 },
        { action: 'Stake', detail: `Stake through ${name} on ${chain}.`, txs: 1, mins: 10 },
        { action: 'Claim rewards', detail: `Claim staking rewards once during the hold.`, txs: 1, mins: 5 },
        { action: 'Top up once', detail: `Add to the stake mid-hold.`, txs: 1, mins: 5 },
        { action: 'Hold to the window', detail: `Keep the stake in place for the full hold.`, txs: 0, mins: 0 },
      ]);
    default:
      return first([
        { action: 'Bridge funds in', detail: `Move funds to ${chain} for use on ${name}.`, txs: 1, mins: 15 },
        { action: 'Use the core feature', detail: `Use ${name}'s main feature on ${chain} with a real position.`, txs: 1, mins: 10 },
        { action: 'Use it again', detail: `Repeat the core action a second time to show continued use.`, txs: 1, mins: 10 },
        { action: 'Try a second feature', detail: `Use a second ${name} feature on ${chain} if one is open.`, txs: 1, mins: 10 },
        { action: 'Stay active weekly', detail: `Return weekly so activity spans the hold window.`, txs: 2, mins: 20 },
        { action: 'Hold to the window', detail: `Keep the position in place for the full hold; exit only after.`, txs: 1, mins: 5 },
      ]);
  }
}

function capitalTier(p: Protocol): number {
  if (p.tvl >= 250_000_000) return 5000;
  if (p.tvl >= 25_000_000) return 2000;
  return 500;
}

function holdDays(p: Protocol): number {
  // Larger, older protocols get the longer hold: their launches, if
  // they come, are slower; small ones move faster or not at all.
  if (p.tvl >= 250_000_000) return 120;
  if (p.tvl >= 25_000_000) return 90;
  return 60;
}

export function buildFarmPlan(p: Protocol, v: Valued): FarmPlan {
  const specs = stepsFor(p, v);
  const steps: FarmStep[] = specs.map((s, i) => ({
    n: i + 1,
    action: s.action,
    detail: s.detail,
    est_cost_usd: gas(p, s.txs),
    est_time_min: s.mins,
  }));
  const capital = capitalTier(p);
  const hold = holdDays(p);
  const totalGas = round2(steps.reduce((s, x) => s + x.est_cost_usd, 0));
  const totalTime = steps.reduce((s, x) => s + x.est_time_min, 0);
  const monitoringMin = hold * 5; // five minutes a week of checking in
  const oppCost = round2((capital * OPPORTUNITY_APR * hold) / 365);
  const pool = AIRDROP_SHARE * v.expected;
  const userShare = Math.min(capital / (FARMER_BASE_SHARE * p.tvl), MAX_USER_POOL_SHARE);
  const expectedAirdrop = round2(pool * userShare);
  // The farmer's time is the scarce resource: the active minutes plus
  // five minutes a week of checking in, charged at the time rate. A
  // plan whose airdrop cannot pay for the hours it takes is not a farm.
  const hours = (totalTime + monitoringMin) / 60;
  const timeCost = round2(hours * TIME_RATE_USD_PER_HOUR);
  const net = round2(expectedAirdrop - totalGas - oppCost - timeCost);
  const netPerHour = round2(net / hours);
  const verdict: FarmPlan['verdict'] =
    net > 0 && netPerHour >= FARM_NET_PER_HOUR ? 'FARM' : net > 0 ? 'THIN' : 'SKIP';
  return {
    steps,
    capital_tier_usd: capital,
    hold_days: hold,
    total_gas_usd: totalGas,
    total_time_min: totalTime,
    opportunity_cost_usd: oppCost,
    time_cost_usd: timeCost,
    expected_airdrop_usd: expectedAirdrop,
    net_usd: net,
    net_per_hour_usd: netPerHour,
    verdict,
    assumptions: `Airdrop pool ${AIRDROP_SHARE * 100}% of expected value; farmer share = capital / ${FARMER_BASE_SHARE * 100}% of TVL, capped at ${MAX_USER_POOL_SHARE * 100}% of the pool; idle capital charged ${OPPORTUNITY_APR * 100}%/yr; time charged $${TIME_RATE_USD_PER_HOUR}/hour; gas is a per-chain estimate on ${mainChain(p)}.`,
  };
}
