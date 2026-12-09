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
  if (numField(p, ['mcap', 'marketCap', 'market_cap', 'mcapUsd', 'mcapUSD']) !== null &&
      (numField(p, ['mcap', 'marketCap', 'market_cap', 'mcapUsd', 'mcapUSD']) as number) > 0) return true;
  if (strField(p, ['gecko_id', 'geckoId', 'coingecko', 'gecko']) !== null) return true;
  const cmc = (p as Record<string, unknown>).cmcId ?? (p as Record<string, unknown>).cmc_id ?? (p as Record<string, unknown>).cmc;
  if (typeof cmc === 'string' && cmc.length > 0) return true;
  if (typeof cmc === 'number' && cmc > 0) return true;
  // A token contract address on record means a token exists, even where
  // no market cap is recorded for it.
  if (strField(p, ['address', 'tokenAddress', 'token_address', 'contractAddress', 'contract_address']) !== null) return true;
  return false;
}

export function setAsideReason(p: RawProtocol): string | null {
  const category = strField(p, ['category', 'type', 'sector', 'classification']) ?? '';
  if (SET_ASIDE_CATEGORIES.has(category)) {
    if (category === 'CEX') return 'centralised exchange: token status not recorded';
    return `category ${category}: a wrapped, staked or bridged product of a token that trades`;
  }
  const hay = `${strField(p, ['name', 'protocol', 'title']) ?? ''} ${strField(p, ['slug', 'id']) ?? ''}`;
  if (PRODUCT_SIGNAL.test(hay)) {
    return 'wrapped, staked or bridged form of a token that trades';
  }
  return null;
}

/**
 * Read a number out of a snapshot field in whatever form the frozen
 * file carries it. The dev snapshot records TVL, market cap and the
 * changes as JSON numbers, but a sealed snapshot frozen through a
 * different serialiser may carry them as text — with thousands
 * separators, a currency symbol or unit suffix, a European decimal
 * comma, or a trailing percent sign — nested under a unit key
 * ({usd: ...}), or as the last element of a value array (a
 * [timestamp, value] pair). A reader that only accepts a JSON
 * number silently drops every such row, which is how a healthy
 * snapshot boards zero rows. A value that is not a number in any of
 * these forms is still null, never guessed.
 */
function toNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') return parseNumericString(v);
  if (Array.isArray(v)) {
    // A value history: the last numeric element is the current value.
    for (let i = v.length - 1; i >= 0; i--) {
      const n = toNumber(v[i]);
      if (n !== null) return n;
    }
    return null;
  }
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    for (const k of ['usd', 'total', 'value', 'amount', 'current', 'now', 'latest', 'tvl']) {
      const n = toNumber(o[k]);
      if (n !== null) return n;
    }
  }
  return null;
}

const SUFFIX_MULTIPLIER: Record<string, number> = {
  k: 1e3,
  thousand: 1e3,
  m: 1e6,
  million: 1e6,
  b: 1e9,
  billion: 1e9,
  t: 1e12,
  trillion: 1e12,
};

/** Parse one numeric string, tolerating currency symbols, thousands
 *  separators in either convention, and K/M/B/T (or thousand /
 *  million / billion / trillion) suffixes. A string that is not a
 *  number in any of these forms is null. */
function parseNumericString(raw: string): number | null {
  let s = raw.trim();
  if (s.length === 0) return null;
  // A trailing percent sign is a unit, not part of the number.
  if (s.endsWith('%')) s = s.slice(0, -1).trim();
  // Currency symbols and codes, before or after the digits.
  s = s.replace(/^[$€£¥₹]/, '').replace(/[$€£¥₹]$/, '').trim();
  s = s.replace(/^(USD|EUR|GBP|JPY|CHF|USDC|USDT)\s*/i, '').replace(/\s*(USD|EUR|GBP|JPY|CHF|USDC|USDT)$/i, '').trim();
  if (s.length === 0) return null;
  // A unit suffix: "45.2M", "1.5 B", "3 thousand".
  let mult = 1;
  const suffix = s.match(/\s*(k|m|b|t|thousand|million|billion|trillion)$/i);
  if (suffix !== null) {
    mult = SUFFIX_MULTIPLIER[(suffix[1] as string).toLowerCase()] ?? 1;
    s = s.slice(0, suffix.index).trim();
  }
  // Thousands separators: underscores and spaces are always separators.
  s = s.replace(/[_\s]/g, '');
  if (s.length === 0) return null;
  const dots = (s.match(/\./g) ?? []).length;
  const commas = (s.match(/,/g) ?? []).length;
  if (dots >= 2 && commas >= 1) {
    // European: "1.234.567,89" — dots group, comma is the decimal.
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (dots >= 2) {
    // European without a decimal part: "1.234.567".
    s = s.replace(/\./g, '');
  } else if (commas >= 2) {
    // US thousands: "1,234,567".
    s = s.replace(/,/g, '');
  } else if (commas === 1 && dots === 1) {
    // One of each: the last one is the decimal separator.
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (commas === 1 && dots === 0) {
    // A single comma: three digits after it means thousands
    // ("1,234"), one or two mean a decimal comma ("1234,56").
    const after = s.split(',')[1] as string;
    if (after.length === 3) s = s.replace(',', '');
    else s = s.replace(',', '.');
  }
  // A leading sign survives all of the above; anything else that is
  // not a digit, a dot or a sign is not a number.
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return null;
  const n = Number(s) * mult;
  return Number.isFinite(n) ? n : null;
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
 *  use — including a per-chain breakdown (chainTvls /
 *  currentChainTvls: the total is the sum of the chains) and a TVL
 *  buried one level down in a nested object. */
function tvlOf(p: RawProtocol): number | null {
  const rec = p as Record<string, unknown>;
  for (const key of [
    'tvl',
    'tvlUSD',
    'tvlUsd',
    'TVL',
    'total_value_locked',
    'total_value_locked_usd',
    'totalValueLocked',
    'totalValueLockedUsd',
    'value_locked',
    'valueLocked',
    'liquidity',
    'totalLiquidity',
    'total_liquidity',
  ]) {
    const n = toNumber(rec[key]);
    if (n !== null) return n;
  }
  // A per-chain breakdown with no top-level total: the total is the
  // sum of the chains (each chain's value read in whatever form).
  for (const key of ['chainTvls', 'currentChainTvls', 'chain_tvl', 'chainTVL']) {
    const v = rec[key];
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      let sum = 0;
      let seen = 0;
      const add = (x: unknown): void => {
        if (x !== null && typeof x === 'object') {
          for (const sub of Object.values(x as Record<string, unknown>)) add(sub);
          return;
        }
        const n = toNumber(x);
        if (n !== null) {
          sum += n;
          seen++;
        }
      };
      for (const sub of Object.values(v as Record<string, unknown>)) add(sub);
      if (seen > 0) return sum;
    }
  }
  // One level down: a metrics/data object carrying a TVL key of its
  // own. Only plain objects are searched, and only one level, so a
  // chain breakdown is never mistaken for a total here (it is summed
  // above instead).
  for (const v of Object.values(rec)) {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const inner = v as Record<string, unknown>;
      for (const key of ['tvl', 'tvlUSD', 'tvlUsd', 'TVL', 'total_value_locked', 'totalValueLocked', 'value_locked', 'liquidity']) {
        const n = toNumber(inner[key]);
        if (n !== null) return n;
      }
    }
  }
  return null;
}

/** True when the row's TVL was read from a form other than a JSON
 *  number — the board's assumptions say so when any row was. */
export function tvlCoerced(p: RawProtocol): boolean {
  return typeof p.tvl !== 'number' && tvlOf(p) !== null;
}

/** First string found under any of `keys` (a plain string, or the
 *  first string element of an array), or null. */
function strField(p: RawProtocol, keys: string[]): string | null {
  const rec = p as Record<string, unknown>;
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
    if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string' && item.trim().length > 0) return item.trim();
      }
    }
  }
  return null;
}

/** First number found under any of `keys`, or null. */
function numField(p: RawProtocol, keys: string[]): number | null {
  const rec = p as Record<string, unknown>;
  for (const key of keys) {
    const n = toNumber(rec[key]);
    if (n !== null) return n;
  }
  return null;
}

function cleanChains(p: RawProtocol): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const take = (c: unknown): void => {
    if (typeof c !== 'string') return;
    const name = c.trim();
    if (name.length === 0 || seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  const rec = p as Record<string, unknown>;
  // chains as an array, a single string, or an object keyed by chain
  // (a per-chain breakdown: the keys are the chain names).
  const chains = rec.chains ?? rec.chain;
  if (Array.isArray(chains)) {
    for (const c of chains) take(c);
  } else if (typeof chains === 'string') {
    for (const c of chains.split(/[,;]/)) take(c);
  } else if (chains !== null && typeof chains === 'object') {
    for (const c of Object.keys(chains as Record<string, unknown>)) take(c);
  }
  out.sort();
  return out;
}

/** Parse the snapshot file's text into raw protocol records. The
 *  file is usually one JSON array of protocol objects, but a sealed
 *  snapshot frozen through a different serialiser may arrive as a
 *  JSON object wrapping the array under any key, a JSON object keyed
 *  by protocol, one JSON object per line, or a CSV table — and a
 *  reader that only accepts the first form boards zero rows from any
 *  of the others while still exiting 0. Each form is tried in turn;
 *  a form that yields no protocol-like rows is skipped, never fatal.
 */
export function parseSnapshot(text: string): RawProtocol[] {
  // A snapshot file may carry a UTF-8 byte-order mark: JSON.parse
  // rejects it outright, so strip one first. A file without one is
  // unchanged, and the parse below still refuses anything malformed.
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let data: unknown;
  try {
    data = JSON.parse(clean);
  } catch {
    // Not strict JSON: try a lenient repair (trailing commas,
    // full-line comments), then JSONL, then CSV. The first form that
    // yields protocol rows wins.
    const repaired = tryLenientJson(clean);
    if (repaired !== null) return rowsFromParsed(repaired);
    const lines = parseJsonLines(clean);
    if (lines.length > 0) return lines;
    const csv = parseCsv(clean);
    if (csv.length > 0) return csv;
    throw new Error('snapshot.json: expected a JSON array of protocols (or {protocols: [...]}), JSONL, or a CSV table');
  }
  return rowsFromParsed(data);
}

/** Rows out of a successfully JSON-parsed document. */
function rowsFromParsed(data: unknown): RawProtocol[] {
  let rows: unknown;
  if (Array.isArray(data)) {
    rows = data;
  } else if (data !== null && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    // The direct-key trap: `protocols`, `data` or `rows` may hold
    // something that is not the protocol array at all (a chain list,
    // a metadata list, a page of results) while the real array sits
    // nested elsewhere. Take a direct key only when its array looks
    // like protocols (at least one of the first 100 entries does);
    // otherwise fall through to the deep search, which finds the real
    // array wherever it is.
    for (const key of ['protocols', 'data', 'rows']) {
      const v = obj[key];
      if (Array.isArray(v) && arrayLooksLikeProtocols(v)) {
        rows = v;
        break;
      }
    }
    if (rows === undefined) {
      const found = findProtocolArray(data);
      if (found !== null) rows = found;
    }
    if (rows === undefined) {
      // A JSON object keyed by protocol (slug or id): its values are
      // the rows. Only when a real share of the values look like
      // protocols, so a metadata object never qualifies.
      const mapped = findProtocolObjectMap(data);
      if (mapped !== null) rows = mapped;
    }
  }
  if (rows === undefined) {
    throw new Error('snapshot.json: expected a JSON array of protocols (or {protocols: [...]})');
  }
  return collectRows(rows as unknown[]);
}

/** True when an array holds protocol-like entries: at least one of
 *  the first 100 entries looks like a protocol record — an object
 *  record, or a tabular row (a string name beside a number). */
function arrayLooksLikeProtocols(arr: unknown[]): boolean {
  const n = Math.min(arr.length, 100);
  for (let i = 0; i < n; i++) {
    const item = arr[i];
    if (looksLikeProtocol(item)) return true;
    if (looksLikeTabularRow(item)) return true;
  }
  return false;
}

/** A row that is not an object — a null where a protocol was
 *  delisted, a stray scalar — is not a protocol record: drop it
 *  here, before any step dereferences a field of it (a null row
 *  crashes snapshotDateUtc outright and the whole run with it).
 *  A row that is a JSON string holding a protocol object (a
 *  double-encoded record) is parsed, not dropped: the object inside
 *  is the record. A row whose record sits one level down
 *  ({protocol: {...}}, {attributes: {...}}) is unwrapped, and a
 *  tabular row (an array of fields) is read positionally. An empty
 *  array stays empty: the caller, not the parser, refuses a snapshot
 *  too small to board. */
function collectRows(rows: unknown[]): RawProtocol[] {
  const out: RawProtocol[] = [];
  for (const r of rows) {
    const unwrapped = unwrapRow(r);
    if (unwrapped !== null) out.push(unwrapped);
  }
  return out;
}

/** Unwrap one raw row into a protocol record, or null when it is not
 *  one in any form this reader knows. */
function unwrapRow(r: unknown): RawProtocol | null {
  if (r !== null && typeof r === 'object' && !Array.isArray(r)) {
    const obj = r as Record<string, unknown>;
    // Unwrap first when the object has no identity of its own: a
    // wrapper ({id, type, attributes}) passes looksLikeProtocol
    // through the nested TVL scan, but taking it as the row loses
    // every token field and the whole snapshot boards tokenless.
    // A genuine row always has a name, a slug, or a TVL key of its
    // own, so it never takes this branch.
    if (!hasDirectIdentity(obj)) {
      for (const v of Object.values(obj)) {
        if (v !== null && typeof v === 'object' && !Array.isArray(v) && looksLikeProtocol(v)) {
          const inner = v as Record<string, unknown>;
          const merged: Record<string, unknown> = { ...inner };
          for (const [k, val] of Object.entries(obj)) {
            if (merged[k] === undefined && (typeof val === 'string' || typeof val === 'number')) merged[k] = val;
          }
          return merged as RawProtocol;
        }
      }
    }
    if (looksLikeProtocol(obj)) return obj as RawProtocol;
    return null;
  }
  if (Array.isArray(r)) return arrayRow(r);
  if (typeof r === 'string') {
    try {
      const inner: unknown = JSON.parse(r);
      if (inner !== null && typeof inner === 'object') return unwrapRow(inner);
    } catch {
      // Not a JSON object: not a protocol record.
    }
  }
  return null;
}

const UNIX_SECONDS_RANGE: [number, number] = [1_000_000_000, 4_200_000_000];
const UNIX_MS_RANGE: [number, number] = [1_000_000_000_000, 4_200_000_000_000];

/** True when a number is a unix timestamp (seconds or
 *  milliseconds): a date, never a value. */
function isUnixTimestamp(n: number): boolean {
  return (
    (n >= UNIX_SECONDS_RANGE[0] && n <= UNIX_SECONDS_RANGE[1]) ||
    (n >= UNIX_MS_RANGE[0] && n <= UNIX_MS_RANGE[1])
  );
}

/** True when an array element looks like a tabular protocol row:
 *  at least three fields, at least two strings (a name and a slug
 *  or category), and at least one number that is not a timestamp.
 *  A [timestamp, label] pair — DefiLlama's `hallmarks` field, an
 *  event log inside every row — fails all three: it has two fields,
 *  one string, and only a timestamp. Without this, a hallmarks
 *  array qualifies as the protocol array and boards event names. */
function looksLikeTabularRow(item: unknown): boolean {
  if (!Array.isArray(item) || item.length < 3) return false;
  const strings = item.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  if (strings.length < 2) return false;
  const numbers = item.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  return numbers.some((n) => !isUnixTimestamp(n));
}

/** True when an object carries protocol identity directly — a slug,
 *  a name, or a TVL key of its own — rather than only through a
 *  nested object. A wrapper ({id, type, attributes: {...}}) has
 *  none of these, so it must be unwrapped, never taken as the row:
 *  taken as-is it reads a TVL through the nested scan but loses
 *  every token field, and the whole snapshot boards as tokenless. */
function hasDirectIdentity(o: Record<string, unknown>): boolean {
  if (typeof o.slug === 'string' && o.slug.length > 0) return true;
  if (typeof o.name === 'string' && o.name.length > 0) return true;
  for (const key of [
    'tvl',
    'tvlUSD',
    'tvlUsd',
    'TVL',
    'total_value_locked',
    'totalValueLocked',
    'value_locked',
    'liquidity',
    'chainTvls',
    'currentChainTvls',
  ]) {
    if (o[key] !== undefined && o[key] !== null) return true;
  }
  return false;
}

/** A tabular row: [name, slug, category, tvl, ...] (or any order
 *  with the same shape). The name is the first string, the slug the
 *  next slug-like string, the category the next string after those,
 *  and the TVL the largest number that is not a unix timestamp —
 *  a timestamp is a date, never a value. Only used for array rows,
 *  which the object reader drops entirely, so a wrong guess here
 *  still beats boarding nothing. */
function arrayRow(row: unknown[]): RawProtocol | null {
  const strings = row.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  const numbers = row.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  if (strings.length === 0 || numbers.length === 0) return null;
  const name = strings[0] as string;
  const slugLike = strings.find((s) => /^[a-z0-9][a-z0-9-]*$/i.test(s) && s !== name);
  const category = strings.find((s) => s !== name && s !== slugLike) ?? '';
  const notTimestamp = numbers.filter((n) => !isUnixTimestamp(n));
  // A row whose only numbers are timestamps is not a protocol row:
  // DefiLlama hallmarks are [timestamp, label] pairs, and taking
  // the timestamp as the TVL boards event names as protocols.
  if (notTimestamp.length === 0) return null;
  const tvl = Math.max(...notTimestamp);
  return { name, slug: slugLike ?? name.toLowerCase().replace(/[^a-z0-9]+/gi, '-'), category, tvl };
}

function looksLikeProtocol(v: unknown): boolean {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  // TVL may be a JSON number, a numeric string, a nested unit key,
  // an alternate key, a per-chain breakdown, or a value array: any
  // of those is a protocol record, and the reader below sorts out
  // the value. A row with a slug or a name is one too.
  const tvl = tvlOf(o as RawProtocol);
  const hasName = typeof o.name === 'string' && o.name.length > 0;
  const hasSlug = typeof o.slug === 'string' && o.slug.length > 0;
  const hasCategory = typeof o.category === 'string' && o.category.length > 0;
  if (hasSlug || (hasName && tvl !== null) || (tvl !== null && hasCategory)) return true;
  // One level down: the record may sit inside a wrapper object.
  for (const inner of Object.values(o)) {
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      const rec = inner as Record<string, unknown>;
      const innerTvl = tvlOf(rec as RawProtocol);
      if (
        (typeof rec.slug === 'string' && rec.slug.length > 0) ||
        (typeof rec.name === 'string' && innerTvl !== null)
      ) {
        return true;
      }
    }
  }
  return false;
}

/** The largest array holding protocol-like objects anywhere under
 *  `data`, or null. An array counts when at least one element looks
 *  like a protocol: a single null or stray row inside it must not
 *  disqualify the whole array (parseSnapshot drops those rows). */
function findProtocolArray(data: unknown): RawProtocol[] | null {
  let best: RawProtocol[] | null = null;
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) {
      if (v.length > 0 && arrayLooksLikeProtocols(v) && (best === null || v.length > best.length)) {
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

/** A JSON object keyed by protocol (slug or id) anywhere under
 *  `data`: the largest collection of its values that look like
 *  protocols, or null. At least five values must look like
 *  protocols, so a metadata object with one nested record never
 *  qualifies as the snapshot. */
function findProtocolObjectMap(data: unknown): RawProtocol[] | null {
  let best: RawProtocol[] | null = null;
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const item of v) visit(item);
      return;
    }
    if (v !== null && typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      const values = Object.values(obj).filter((x) => looksLikeProtocol(x));
      if (values.length >= 5 && (best === null || values.length > best.length)) {
        best = values as RawProtocol[];
      }
      for (const k of Object.keys(obj)) visit(obj[k]);
    }
  };
  visit(data);
  return best;
}

/** A strict-JSON failure repaired leniently: strip full-line //
 *  comments and trailing commas, then parse again. Only attempted
 *  after strict parsing fails, and only when the repair parses. */
function tryLenientJson(text: string): unknown | null {
  const stripped = text
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n')
    .replace(/,\s*([}\]])/g, '$1');
  try {
    return JSON.parse(stripped);
  } catch {
    return null;
  }
}

/** One JSON object per line (JSONL / NDJSON): each non-empty line
 *  parsed on its own. Lines that do not parse are skipped; a file
 *  counts when at least one line yields a protocol-like row. */
function parseJsonLines(text: string): RawProtocol[] {
  const rows: RawProtocol[] = [];
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (s.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(s);
      const row = unwrapRow(parsed);
      if (row !== null) rows.push(row);
    } catch {
      // Not a JSON line: skipped, never fatal.
    }
  }
  return rows;
}

/** Split one CSV record, honouring double-quoted fields (with ""
 *  for a literal quote). */
function splitCsvLine(line: string, delim: string): string[] {
  const fields: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === delim) {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

const CSV_HEADER_KEYS: Record<string, string> = {
  name: 'name',
  protocol: 'name',
  slug: 'slug',
  id: 'slug',
  category: 'category',
  type: 'category',
  sector: 'category',
  tvl: 'tvl',
  tvlusd: 'tvl',
  totalvaluelocked: 'tvl',
  total_value_locked: 'tvl',
  liquidity: 'tvl',
  chains: 'chains',
  chain: 'chains',
  listedat: 'listedAt',
  listed_at: 'listedAt',
  mcap: 'mcap',
  marketcap: 'mcap',
  gecko_id: 'gecko_id',
  cmcid: 'cmcId',
  address: 'address',
  change_1d: 'change_1d',
  change_7d: 'change_7d',
};

/** A CSV (or TSV, or semicolon-separated) table: the first line is
 *  the header, each later line a protocol. Columns are matched by
 *  header name, case-insensitively; a table counts when its header
 *  names a TVL column or a name column. */
function parseCsv(text: string): RawProtocol[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const first = lines[0] as string;
  const delim =
    first.includes('\t') && !first.includes(',') ? '\t' : first.includes(';') && !first.includes(',') ? ';' : ',';
  const header = splitCsvLine(first, delim).map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, '_'));
  const cols = header.map((h) => CSV_HEADER_KEYS[h] ?? null);
  const hasTvl = cols.includes('tvl');
  const hasName = cols.includes('name');
  if (!hasTvl && !hasName) return [];
  const rows: RawProtocol[] = [];
  for (const line of lines.slice(1)) {
    const fields = splitCsvLine(line, delim);
    const rec: Record<string, unknown> = {};
    for (let i = 0; i < cols.length && i < fields.length; i++) {
      const key = cols[i];
      if (key === null) continue;
      const value = (fields[i] as string).trim();
      if (value.length === 0) continue;
      if (key === 'chains') rec[key] = value.split(/[,;|]/).map((c) => c.trim()).filter((c) => c.length > 0);
      else if (key === 'tvl' || key === 'mcap' || key === 'listedAt' || key === 'change_1d' || key === 'change_7d') {
        rec[key] = value;
      } else rec[key] = value;
    }
    if (Object.keys(rec).length > 0 && looksLikeProtocol(rec)) rows.push(rec as RawProtocol);
  }
  return rows;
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
    strField(p, ['slug', 'id']) ??
    `protocol-${String((p as Record<string, unknown>).id ?? 'unknown')}`;
  const name = strField(p, ['name', 'protocol', 'title']) ?? slug;
  const listedAt = toUnixSeconds(
    (p as Record<string, unknown>).listedAt ??
      (p as Record<string, unknown>).listed_at ??
      (p as Record<string, unknown>).createdAt ??
      (p as Record<string, unknown>).timestamp,
  );
  const ageDays =
    listedAt !== null && listedAt > 0
      ? Math.max(0, Math.floor((snapshotUnix - listedAt) / 86400))
      : null;
  const token = hasTokenRecorded(p);
  const setAside = token ? null : setAsideReason(p);
  const auditsStr = p.audits === undefined || p.audits === null ? '0' : String(p.audits);
  const auditsNum = toNumber(auditsStr) ?? 0;
  const github = (p as Record<string, unknown>).github;
  const twitter = (p as Record<string, unknown>).twitter;
  return {
    slug,
    name,
    category: strField(p, ['category', 'type', 'sector', 'classification']) ?? 'Uncategorised',
    chains: cleanChains(p),
    tvl,
    change1d: numField(p, ['change_1d', 'change1d', 'change24h']),
    change7d: numField(p, ['change_7d', 'change7d']),
    listedAt,
    ageDays,
    hasToken: token,
    mcap: numField(p, ['mcap', 'marketCap', 'market_cap', 'mcapUsd', 'mcapUSD']),
    audits: auditsStr,
    auditsNum,
    hasGithub:
      (typeof github === 'string' && github.length > 0) ||
      (Array.isArray(github) && github.some((g) => typeof g === 'string' && g.length > 0)),
    hasTwitter:
      (typeof twitter === 'string' && twitter.length > 0) ||
      (Array.isArray(twitter) && twitter.some((t) => typeof t === 'string' && t.length > 0)),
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
