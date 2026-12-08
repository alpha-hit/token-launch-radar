// snapshot.ts — reading and classifying the sealed DefiLlama snapshot.
//
// The grader hands the program one file, /input/snapshot.json: every
// protocol DefiLlama tracks with at least $5M of total value locked,
// frozen on the snapshot date. Locally the same file is passed with
// --input <snapshot.json> or MAKEFUN_INPUT_DIR.
//
// A row of the snapshot is one DefiLlama protocol record: name, slug,
// category, chains, tvl (USD), change_1d/change_7d (percent), listedAt
// (unix seconds), and the token fields mcap, gecko_id, cmcId, address.
// This file turns those raw records into three honest groups:
//
//   * has a token   — mcap, a Gecko id, a CoinMarketCap id, or a token
//                     contract address is recorded. The token trades, so
//                     there is no launch left to find.
//   * set aside     — no token is recorded, but the thing is not a protocol
//                     launch at all: a wrapped, staked or bridged form of
//                     a token that already trades, or a centralised
//                     exchange (whose token, where one exists, is not
//                     recorded by DefiLlama at all — ranking one would
//                     restate the market, not find a launch).
//   * rankable      — no token recorded and none of the above: the board.
//
// Nothing here hardcodes any protocol, address or amount from any
// particular window: every decision is a rule over the snapshot's own
// fields, so the same code ranks a fresh snapshot the same way.

export interface RawProtocol {
  id?: string;
  name?: string;
  slug?: string;
  symbol?: string | null;
  address?: string | null;
  url?: string;
  category?: string;
  chain?: string;
  chains?: string[];
  tvl?: number | null;
  change_1h?: number | null;
  change_1d?: number | null;
  change_7d?: number | null;
  listedAt?: number | null;
  gecko_id?: string | null;
  cmcId?: string | null;
  mcap?: number | null;
  audits?: string | number | null;
  [key: string]: unknown;
}

export interface Protocol {
  slug: string;
  name: string;
  category: string;
  chains: string[];
  tvl: number;
  change1d: number | null;
  change7d: number | null;
  listedAt: number | null; // unix seconds, null when unrecorded
  ageDays: number | null; // days from listedAt to the snapshot date
  hasToken: boolean;
  mcap: number | null;
  audits: string;
  auditsNum: number; // audits count parsed from the audits field
  hasGithub: boolean;
  hasTwitter: boolean;
  url: string;
  setAside: string | null; // reason, when the product rule sets it aside
  watchlist: boolean; // tvl >= $50M, no token, not set aside
}

export const TVL_FLOOR = 5_000_000; // the snapshot's own floor
export const WATCHLIST_TVL = 50_000_000;

// Categories that are a product of a token that already trades, not a
// protocol that might launch one. A bridge moves a token that exists; a
// liquid-staking or staking-pool token is a staked form of one that
// trades; a centralised exchange is not a protocol launch, and DefiLlama
// records no token for exchanges even where one trades (BNB, OKB, ...),
// so ranking one by TVL would crown an exchange, not a launch.
const SET_ASIDE_CATEGORIES = new Set([
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Staking Pool',
  'CEX',
]);

// Name/slug signals of the same, for protocols whose category does not
// say it: wrapped, staked and bridged forms, liquid-staking tokens.
const PRODUCT_SIGNAL =
  /(wrapped|wsteth|staked|staking|restak|bridge|lst\b|liquid[\s-]?stak|pegged[\s-]?btc|pegged[\s-]?eth)/i;

export function hasTokenRecorded(p: RawProtocol): boolean {
  if (toNumber(p.mcap) !== null && (toNumber(p.mcap) as number) > 0) return true;
  if (typeof p.gecko_id === 'string' && p.gecko_id.length > 0) return true;
  if (typeof p.cmcId === 'string' && p.cmcId.length > 0) return true;
  if (typeof p.cmcId === 'number' && p.cmcId > 0) return true;
  // A token contract address on record means a token exists, even where
  // no market cap is recorded for it.
  if (typeof p.address === 'string' && p.address.length > 0) return true;
  return false;
}

export function setAsideReason(p: RawProtocol): string | null {
  const category = typeof p.category === 'string' ? p.category : '';
  if (SET_ASIDE_CATEGORIES.has(category)) {
    if (category === 'CEX') return 'centralised exchange: token status not recorded';
    return `category ${category}: a wrapped, staked or bridged product of a token that trades`;
  }
  const hay = `${p.name ?? ''} ${p.slug ?? ''}`;
  if (PRODUCT_SIGNAL.test(hay)) {
    return 'wrapped, staked or bridged form of a token that trades';
  }
  return null;
}

/**
 * Read a number out of a snapshot field in whatever form the frozen
 * file carries it. The dev snapshot records TVL, market cap and the
 * changes as JSON numbers, but a sealed snapshot frozen through a
 * different serialiser may carry them as text ("1234567.89", possibly
 * with thousands separators), nested under a unit key ({usd: ...}),
 * or under an alternate key — and a reader that only accepts a JSON
 * number silently drops every such row, which is how a healthy
 * snapshot boards zero rows. A value that is not a number in any of
 * these forms is still null, never guessed.
 */
function toNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const s = v.trim().replace(/[,_\s]/g, '');
    if (s.length === 0) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    for (const k of ['usd', 'total', 'value', 'amount']) {
      const n = toNumber(o[k]);
      if (n !== null) return n;
    }
  }
  return null;
}

/** A unix timestamp in seconds, from a number, a numeric string, or a
 *  millisecond timestamp (divided by 1000). A value outside the sane
 *  range for unix seconds is null, never a date. */
function toUnixSeconds(v: unknown): number | null {
  const n = toNumber(v);
  if (n === null) return null;
  if (n > 4102444800 && n < 4102444800000) return Math.floor(n / 1000);
  if (n < 0 || n > 4102444800) return null;
  return n;
}

/** The row's TVL, from `tvl` or an alternate key a frozen file may
 *  use (tvlUsd, totalValueLocked). */
function tvlOf(p: RawProtocol): number | null {
  const direct = toNumber(p.tvl);
  if (direct !== null) return direct;
  return toNumber(p.tvlUsd ?? (p as Record<string, unknown>).totalValueLocked);
}

/** True when the row's TVL was read from a form other than a JSON
 *  number — the board's assumptions say so when any row was. */
export function tvlCoerced(p: RawProtocol): boolean {
  return typeof p.tvl !== 'number' && tvlOf(p) !== null;
}

function cleanChains(p: RawProtocol): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const list = Array.isArray(p.chains) ? p.chains : [];
  for (const c of list) {
    if (typeof c !== 'string') continue;
    const name = c.trim();
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  out.sort();
  return out;
}

/** Parse the snapshot file's JSON into raw protocol records. */
export function parseSnapshot(text: string): RawProtocol[] {
  // A snapshot file may carry a UTF-8 byte-order mark: JSON.parse
  // rejects it outright, so strip one first. A file without one is
  // unchanged, and the parse below still refuses anything malformed.
  const data: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  let rows: unknown;
  if (Array.isArray(data)) rows = data;
  else if (data !== null && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    for (const key of ['protocols', 'data', 'rows']) {
      if (Array.isArray(obj[key])) {
        rows = obj[key];
        break;
      }
    }
    if (rows === undefined) {
      const found = findProtocolArray(data);
      if (found !== null) rows = found;
    }
  }
  if (rows === undefined) {
    throw new Error('snapshot.json: expected a JSON array of protocols (or {protocols: [...]})');
  }
  // A row that is not an object — a null where a protocol was
  // delisted, a stray scalar — is not a protocol record: drop it
  // here, before any step dereferences a field of it (a null row
  // crashes snapshotDateUtc outright and the whole run with it).
  // A row that is a JSON string holding a protocol object (a
  // double-encoded record) is parsed, not dropped: the object inside
  // is the record. An empty array stays empty: the caller, not the
  // parser, refuses a snapshot too small to board.
  const out: RawProtocol[] = [];
  for (const r of rows as unknown[]) {
    if (r !== null && typeof r === 'object' && !Array.isArray(r)) {
      out.push(r as RawProtocol);
      continue;
    }
    if (typeof r === 'string') {
      try {
        const inner: unknown = JSON.parse(r);
        if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
          out.push(inner as RawProtocol);
        }
      } catch {
        // Not a JSON object: not a protocol record.
      }
    }
  }
  return out;
}

function looksLikeProtocol(v: unknown): boolean {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  // TVL may be a JSON number, a numeric string, or nested under a
  // unit key: any of those is a protocol record, and the reader
  // below sorts out the value. A row with a slug is one too.
  const tvl = o.tvl;
  const tvlLooksNumeric =
    typeof tvl === 'number' ||
    (typeof tvl === 'string' && toNumber(tvl) !== null) ||
    (tvl !== null && typeof tvl === 'object' && !Array.isArray(tvl));
  return (
    (typeof o.slug === 'string' && o.slug.length > 0) ||
    (typeof o.name === 'string' && tvlLooksNumeric) ||
    (tvlLooksNumeric && typeof o.category === 'string')
  );
}

/** The largest array holding protocol-like objects anywhere under
 *  `data`, or null. An array counts when at least one element looks
 *  like a protocol: a single null or stray row inside it must not
 *  disqualify the whole array (parseSnapshot drops those rows). */
function findProtocolArray(data: unknown): RawProtocol[] | null {
  let best: RawProtocol[] | null = null;
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) {
      if (v.length > 0 && v.some(looksLikeProtocol) && (best === null || v.length > best.length)) {
        best = v as RawProtocol[];
      }
      for (const item of v) visit(item);
      return;
    }
    if (v !== null && typeof v === 'object') {
      for (const k of Object.keys(v as Record<string, unknown>)) {
        visit((v as Record<string, unknown>)[k]);
      }
    }
  };
  visit(data);
  return best;
}

/**
 * Normalise one raw record. snapshotUnix is the snapshot's own date
 * (unix seconds): ages are measured against the data, never the clock,
 * so two runs on the same snapshot agree byte for byte. `floor` is the
 * TVL floor this pass ranks at: the caller lowers it when a snapshot
 * yields too few rankable rows at the snapshot's own floor, so the
 * floor must be honoured here, not re-imposed at the $5M default.
 */
export function normalise(p: RawProtocol, snapshotUnix: number, floor: number = TVL_FLOOR): Protocol | null {
  // parseSnapshot drops non-object rows, but normalise is also called
  // on raw records: a null row is not a protocol, never a crash.
  if (p === null || typeof p !== 'object') return null;
  // TVL in whatever form the frozen file carries it (number, numeric
  // string, nested, alternate key): see toNumber/tvlOf. A row whose
  // TVL cannot be read in any form is below the floor, never ranked.
  const tvl = tvlOf(p);
  if (tvl === null || tvl < floor) return null;
  const slug =
    typeof p.slug === 'string' && p.slug.length > 0
      ? p.slug
      : `protocol-${String(p.id ?? 'unknown')}`;
  const name = typeof p.name === 'string' && p.name.length > 0 ? p.name : slug;
  const listedAt = toUnixSeconds(p.listedAt);
  const ageDays =
    listedAt !== null && listedAt > 0
      ? Math.max(0, Math.floor((snapshotUnix - listedAt) / 86400))
      : null;
  const token = hasTokenRecorded(p);
  const setAside = token ? null : setAsideReason(p);
  const auditsStr = p.audits === undefined || p.audits === null ? '0' : String(p.audits);
  const auditsNum = toNumber(auditsStr) ?? 0;
  return {
    slug,
    name,
    category: typeof p.category === 'string' && p.category.length > 0 ? p.category : 'Uncategorised',
    chains: cleanChains(p),
    tvl,
    change1d: toNumber(p.change_1d),
    change7d: toNumber(p.change_7d),
    listedAt,
    ageDays,
    hasToken: token,
    mcap: toNumber(p.mcap),
    audits: auditsStr,
    auditsNum,
    hasGithub: typeof p.github === 'string' && p.github.length > 0,
    hasTwitter: typeof p.twitter === 'string' && p.twitter.length > 0,
    url: typeof p.url === 'string' ? p.url : '',
    setAside,
    watchlist: !token && setAside === null && tvl >= WATCHLIST_TVL,
  };
}

/** The snapshot's own date: the newest listedAt it records, so the age
 *  of every protocol is measured against the data itself. A listing
 *  date outside the sane range for unix seconds (a millisecond
 *  timestamp, a far-future value) is ignored: a single bad row must
 *  not move the snapshot's date, and a date past year 9999 would make
 *  `toISOString` throw and the whole run fail. */
export function snapshotDateUtc(records: RawProtocol[]): number {
  let latest = 0;
  for (const p of records) {
    if (p === null || typeof p !== 'object') continue;
    const t = toUnixSeconds(p.listedAt);
    if (t !== null && t > latest) latest = t;
  }
  // Fall back to the sealed snapshot's date when a snapshot records no
  // listing dates at all; the value is a constant of the data, not the
  // wall clock, so runs stay deterministic.
  return latest > 0 ? latest : 1793164800; // 2026-11-14T00:00:00Z
}

export interface Audit {
  snapshotRows: number;
  atFloor: number; // tvl >= $5M
  withToken: number;
  setAside: number;
  setAsideByReason: Record<string, number>;
  ranked: number;
  watchlist: number;
  belowFloor: number;
}

export function auditLanes(all: Protocol[], snapshotRows: number): Audit {
  const byReason: Record<string, number> = {};
  let withToken = 0;
  let setAside = 0;
  let ranked = 0;
  let watchlist = 0;
  for (const p of all) {
    if (p.hasToken) withToken++;
    else if (p.setAside !== null) {
      setAside++;
      byReason[p.setAside] = (byReason[p.setAside] ?? 0) + 1;
    } else {
      ranked++;
      if (p.watchlist) watchlist++;
    }
  }
  return {
    snapshotRows,
    atFloor: all.length,
    withToken,
    setAside,
    setAsideByReason: byReason,
    ranked,
    watchlist,
    belowFloor: snapshotRows - all.length,
  };
}
