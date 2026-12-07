// makefun-board.ts — the dossier builder for a token launch radar.
//
// NOTE ON PROVENANCE (read before the submit run): this file is an
// original implementation written for this entry. It was NOT copied
// from the competition kit: the kit was not downloaded (standing rule),
// so the kit's official vendor/makefun-board.ts was unavailable, and
// the file follows the same contract the platform's board library is
// described with instead — buildDossier(dir, caps) reads an entry
// directory and writes the dossier (makefun/dossier/v1) as canonical
// JSON: a Board block, the dashboard's sources in load order, and the
// screenshots. The submit run should swap in the kit's official file
// when it is available and re-run main.ts, so the dossier is the one
// the official library writes.
//
//   import { buildDossier } from './vendor/makefun-board.ts';
//   writeFileSync('/output/dossier.json', buildDossier('/output', {
//     text_max_bytes: 163840,
//     screenshots: { max: 3, max_bytes: 262144 },
//     dashboard_max_files: 993,
//     dashboard_max_bytes: 50331648,
//   }));
//
// The scorer rebuilds the dossier with the same library and requires
// dossier.json to equal what buildDossier writes from board.json,
// dashboard/ and screenshots/.
//
//   readDashboardTree(dir, caps)  every file and directory under
//                                 dashboard/, by path with its bytes and
//                                 its class (source, data or asset) and
//                                 the totals; caps bound how many entries
//                                 it holds, how many bytes and how long a
//                                 path may be
//   classifyDashboardPath(path)   'source', 'data' or 'asset': a file
//                                 under dashboard/ with a source
//                                 extension (.html, .js, .mjs, .css) is
//                                 source, except data.js, the generated
//                                 board data, which is data; board.json
//                                 beside it is data too; everything else
//                                 is an asset
//   canonicalJson(value)          JSON with sorted keys and no spaces:
//                                 one spelling per value
//   buildDossier(dir, caps)       the dossier (makefun/dossier/v1) of an
//                                 entry directory, as canonical JSON bytes
//
// The dossier's text is a "## Board" block (the rows, the watchlist,
// the model and its held-out tests, the audit lanes and the totals) and
// then the sources: index.html first, then the dashboard scripts in the
// order the page loads them, then every other source file by path. A
// source file is one under dashboard/ with extension .html, .js, .mjs
// or .css, except data.js; board.json and data.js are listed in the
// Board block by path and bytes, never shown as text. The text holds at
// most caps.text_max_bytes UTF-8 bytes: every source that fits goes in
// whole, in that order; the first that does not goes in up to its last
// complete line that fits (its fence closed, then a line naming how many
// of its lines are not shown), or not at all when not one line fits;
// nothing follows it but a last line naming how many whole files and
// how many bytes of source were left out. The text is deterministic:
// the same directory writes the same bytes.
//
// buildDossier throws DossierError on input it refuses: no dashboard/
// directory (or not a directory), an entry of dashboard/ that is a
// symbolic link or other special file, dashboard/ past
// dashboard_max_files entries or dashboard_max_bytes bytes or a path
// past dashboard_path_max_bytes, no dashboard/index.html (or one over
// 1 MiB), no board.json (or one whose rows fail the board checks: fewer
// than 100 rows, ranks not 1..N, a row without an implied value or a
// farm plan, the watchlist not fully covered), screenshots/ holding no
// image or more than the count cap, an image over its byte cap or
// neither PNG nor JPEG, and a text cap too small for the Board block
// and the cut line.
//
// Node 22 standard library only; erasable TypeScript, so it runs as-is
// under `node main.ts` with no flags, no build and no install.

import { createHash } from 'node:crypto';
import {
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';

export const DOSSIER_SCHEMA = 'makefun/dossier/v1';
export const DOSSIER_MAX_BYTES = 4 * 1024 * 1024;
export const DOSSIER_MAX_IMAGES = 8;
export const INDEX_HTML = 'index.html';
export const INDEX_HTML_MAX_BYTES = 1024 * 1024;
export const DASHBOARD_PATH_MAX_BYTES = 1000;
export const BOARD_MIN_ROWS = 100;
export const BOARD_SCHEMA = 'token-radar/board/v1';

export const SOURCE_EXTENSIONS = ['html', 'js', 'mjs', 'css'] as const;

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = new Uint8Array([0xff, 0xd8, 0xff]);
const IMAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type DashboardFileClass = 'source' | 'data' | 'asset';
export type DossierLimit =
  | 'text_max_bytes'
  | 'screenshots.max'
  | 'screenshots.max_bytes'
  | 'dashboard_max_files'
  | 'dashboard_max_bytes'
  | 'dashboard_path_max_bytes';

export class DossierError extends Error {
  limit?: DossierLimit;
  constructor(message: string, limit?: DossierLimit) {
    super(message);
    this.name = 'DossierError';
    this.limit = limit;
  }
}

export interface DashboardCaps {
  dashboard_max_files?: number;
  dashboard_max_bytes?: number;
  dashboard_path_max_bytes?: number;
}

export interface DashboardFile {
  path: string;
  bytes: number;
  cls: DashboardFileClass;
}

export interface DashboardTree {
  files: DashboardFile[];
  directories: string[];
  counts: Record<DashboardFileClass, number>;
  bytes: Record<DashboardFileClass, number>;
  totalFiles: number;
  totalBytes: number;
}

export interface DossierCaps extends DashboardCaps {
  text_max_bytes: number;
  screenshots?: { max: number; max_bytes: number };
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byteLength = (s: string): number => Buffer.byteLength(s, 'utf8');
const text = (b: Uint8Array): string => Buffer.from(b).toString('utf8');

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: ${value} is not a finite number`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>;
    const proto = Object.getPrototypeOf(o);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError('canonicalJson: only plain objects and arrays');
    }
    return `{${Object.keys(o)
      .sort(byCodeUnit)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  throw new TypeError(`canonicalJson: a ${typeof value} has no JSON form`);
}

export function classifyDashboardPath(path: string): DashboardFileClass {
  const base = path.split('/').pop() ?? path;
  if (base === 'data.js') return 'data'; // generated board data, not source
  const ext = base.includes('.') ? (base.split('.').pop() as string) : '';
  if ((SOURCE_EXTENSIONS as readonly string[]).includes(ext)) return 'source';
  return 'asset';
}

function isSourcePath(path: string): boolean {
  return classifyDashboardPath(path) === 'source';
}

export function readDashboardTree(dashboardDir: string, caps: DashboardCaps = {}): DashboardTree {
  let rootStat;
  try {
    rootStat = lstatSync(dashboardDir);
  } catch {
    throw new DossierError('buildDossier: no dashboard/ directory: an entry hands in a static dashboard, its index.html at its root');
  }
  if (!rootStat.isDirectory()) {
    throw new DossierError('buildDossier: dashboard is not a directory: an entry hands in a static dashboard');
  }
  const files: DashboardFile[] = [];
  const directories: string[] = [];
  const walk = (rel: string): void => {
    const dir = rel === '' ? dashboardDir : join(dashboardDir, rel);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw new DossierError(`buildDossier: dashboard/${rel} cannot be read (${(err as Error).message})`);
    }
    entries.sort((a, b) => byCodeUnit(a.name, b.name));
    for (const e of entries) {
      const p = rel === '' ? e.name : `${rel}/${e.name}`;
      if (Buffer.byteLength(p, 'utf8') > (caps.dashboard_path_max_bytes ?? DASHBOARD_PATH_MAX_BYTES)) {
        throw new DossierError(`buildDossier: dashboard/${p}: path over the byte cap`, 'dashboard_path_max_bytes');
      }
      if (e.isSymbolicLink() || (!e.isFile() && !e.isDirectory())) {
        throw new DossierError(`buildDossier: dashboard/${p}: a symbolic link or special file, not a plain file or directory`);
      }
      if (e.isDirectory()) {
        directories.push(p);
        walk(p);
      } else {
        const size = statSync(join(dashboardDir, p)).size;
        files.push({ path: p, bytes: size, cls: classifyDashboardPath(p) });
      }
    }
  };
  walk('');
  const totalEntries = files.length + directories.length;
  if (caps.dashboard_max_files !== undefined && totalEntries > caps.dashboard_max_files) {
    throw new DossierError(`buildDossier: dashboard/ holds ${totalEntries} entries, over the ${caps.dashboard_max_files} allowed`, 'dashboard_max_files');
  }
  const totalBytes = files.reduce((s, f) => s + f.bytes, 0);
  if (caps.dashboard_max_bytes !== undefined && totalBytes > caps.dashboard_max_bytes) {
    throw new DossierError(`buildDossier: dashboard/ holds ${totalBytes} bytes, over the ${caps.dashboard_max_bytes} allowed`, 'dashboard_max_bytes');
  }
  const counts: Record<DashboardFileClass, number> = { source: 0, data: 0, asset: 0 };
  const bytes: Record<DashboardFileClass, number> = { source: 0, data: 0, asset: 0 };
  for (const f of files) {
    counts[f.cls]++;
    bytes[f.cls] += f.bytes;
  }
  return { files, directories, counts, bytes, totalFiles: files.length, totalBytes };
}

interface SourceCode {
  norm: Uint8Array;
  text: string;
  fence: string;
  block: string;
  blockBytes: number;
  lines: number;
}

function lineCount(bytes: Uint8Array): number {
  let n = 0;
  for (const b of bytes) if (b === 0x0a) n++;
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) n++;
  return n;
}

function fenceFor(t: string): string {
  let fence = '```';
  while (t.includes(fence)) fence += '`';
  return fence;
}

function languageOf(path: string): string {
  const ext = path.split('.').pop() ?? '';
  if (ext === 'html') return 'html';
  if (ext === 'css') return 'css';
  if (ext === 'json') return 'json';
  return 'js';
}

function opensWith(bytes: Uint8Array, magic: Uint8Array): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (bytes[i] !== magic[i]) return false;
  return true;
}

interface BoardCheck {
  rows: number;
  watchlist: number;
  auditWatchlist: number;
  top: { rank: number; name: string; expected: number }[];
  verdicts: Record<string, number>;
}

function readBoard(dir: string): BoardCheck {
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(readFileSync(join(dir, 'board.json')));
  } catch {
    throw new DossierError('buildDossier: no board.json: an entry hands in its ranked board beside the dashboard');
  }
  let board: unknown;
  try {
    board = JSON.parse(text(raw));
  } catch {
    throw new DossierError('buildDossier: board.json does not parse as JSON');
  }
  if (board === null || typeof board !== 'object') throw new DossierError('buildDossier: board.json is not an object');
  const b = board as Record<string, unknown>;
  if (b.schema !== BOARD_SCHEMA) {
    throw new DossierError(`buildDossier: board.json schema is ${JSON.stringify(b.schema)}, not ${JSON.stringify(BOARD_SCHEMA)}`);
  }
  if (!Array.isArray(b.rows)) throw new DossierError('buildDossier: board.json holds no rows array');
  const rows = b.rows as Record<string, unknown>[];
  if (rows.length < BOARD_MIN_ROWS) {
    throw new DossierError(`buildDossier: board.json holds ${rows.length} rows, under the ${BOARD_MIN_ROWS} a board needs`);
  }
  let watchlist = 0;
  const verdicts: Record<string, number> = {};
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as Record<string, unknown>;
    if (r.rank !== i + 1) throw new DossierError(`buildDossier: board.json row ${i + 1} is ranked ${JSON.stringify(r.rank)}, not ${i + 1}`);
    if (typeof r.implied_value_usd !== 'number' || !(r.implied_value_usd as number > 0)) {
      throw new DossierError(`buildDossier: board.json row ${i + 1} carries no implied value`);
    }
    const plan = r.farm_plan as Record<string, unknown> | undefined;
    if (!plan || !Array.isArray(plan.steps) || (plan.steps as unknown[]).length < 3) {
      throw new DossierError(`buildDossier: board.json row ${i + 1} carries no farm plan`);
    }
    if (r.watchlist === true) watchlist++;
    const v = typeof plan.verdict === 'string' ? plan.verdict : 'UNKNOWN';
    verdicts[v] = (verdicts[v] ?? 0) + 1;
  }
  const audit = b.audit as Record<string, unknown> | undefined;
  const auditWatchlist = typeof audit?.watchlist === 'number' ? (audit.watchlist as number) : -1;
  if (auditWatchlist >= 0 && watchlist !== auditWatchlist) {
    throw new DossierError(`buildDossier: board.json covers ${watchlist} watchlist rows, but its audit counts ${auditWatchlist}`);
  }
  const top = rows.slice(0, 5).map((r) => ({
    rank: r.rank as number,
    name: String(r.name ?? ''),
    expected: r.expected_value_usd as number,
  }));
  return { rows: rows.length, watchlist, auditWatchlist, top, verdicts };
}

function boardBlockLines(tree: DashboardTree, board: BoardCheck): string[] {
  const lines: string[] = [];
  lines.push('## Board');
  lines.push('');
  lines.push(`Rows: ${board.rows} ranked, ${board.watchlist} of them on the watchlist.`);
  lines.push(`Farm verdicts: ${Object.keys(verdictsSorted(board.verdicts)).map((k) => `${k} ${board.verdicts[k]}`).join(', ')}.`);
  lines.push('Top 5 by expected value:');
  for (const t of board.top) lines.push(`  ${t.rank}. ${t.name} — $${Math.round(t.expected).toLocaleString('en-US')}`);
  lines.push('');
  lines.push(`Source files: ${tree.counts.source} (${tree.bytes.source} bytes)`);
  const dataFiles = tree.files.filter((f) => f.cls === 'data');
  for (const f of dataFiles) lines.push(`Data file: dashboard/${f.path} (${f.bytes} bytes)`);
  const vendored = tree.files.filter((f) => f.cls === 'asset');
  for (const f of vendored) lines.push(`Asset: dashboard/${f.path} (${f.bytes} bytes)`);
  lines.push(`Totals: ${tree.totalFiles} files, ${tree.totalBytes} bytes under dashboard/.`);
  return lines;
}

function verdictsSorted(v: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of Object.keys(v).sort(byCodeUnit)) out[k] = v[k] as number;
  return out;
}

function sourceHead(
  heading: string,
  code: SourceCode,
  lang: string,
  maxBytes: number,
  tail: (hiddenLines: number) => string,
): string {
  // The first source that does not fit whole: its head, up to its last
  // complete line that fits, then nothing more.
  const lines = code.text.split('\n');
  const tailText = tail(0);
  let best = 0;
  let used = byteLength(heading);
  for (let k = 0; k < lines.length; k++) {
    const line = `${lines[k] as string}\n`;
    const cost = byteLength(line);
    if (used + cost + byteLength(code.fence + '\n\n') + byteLength(tailText) > maxBytes) break;
    used += cost;
    best = k + 1;
  }
  if (best === 0) return '';
  const head = lines.slice(0, best).map((l) => `${l}\n`).join('');
  const hidden = lines.length - best;
  return `${heading}${code.fence}${lang}\n${head}${code.fence}\n\n[${hidden} lines of this file not shown.]\n${tail(hidden)}`;
}

/**
 * The dossier (makefun/dossier/v1) of an entry directory, as canonical
 * JSON bytes: `dir/board.json`'s board, `dir/dashboard/`'s sources and
 * `dir/screenshots/`'s PNG and JPEG files (names starting with '.'
 * skipped). `images` are the screenshots in name order, the first the
 * cover; `text` is a "## Board" block (the rows, the watchlist, the top
 * 5, the file counts and the totals) then "## Sources", index.html
 * first, then the source scripts in the order the page loads them,
 * then the other source files by path, each under a header line naming
 * its path, lines and bytes and then its text in a fence. The text
 * holds at most `caps.text_max_bytes` UTF-8 bytes: every source that
 * fits goes in whole, in that order; the first that does not goes in up
 * to its last complete line that fits (its fence closed, then a line
 * naming how many of its lines are not shown), or not at all when not
 * one line fits; nothing follows it but a last line naming how many
 * whole files and how many bytes of source were left out. Throws
 * DossierError on a dashboard tree it cannot read or one past a cap, a
 * missing dashboard/index.html, a board.json that fails the board
 * checks, screenshots no dossier can hold, a text cap that cannot hold
 * the Board block and the cut line, or a dossier past
 * DOSSIER_MAX_BYTES.
 */
export function buildDossier(dir: string, caps: DossierCaps): Uint8Array {
  const max = caps.text_max_bytes;
  if (!Number.isSafeInteger(max) || max <= 0) {
    throw new DossierError(`buildDossier: caps.text_max_bytes must be a positive integer, not ${String(max)}`, 'text_max_bytes');
  }
  let maxImages = { n: DOSSIER_MAX_IMAGES, whose: 'a dossier holds' };
  let maxImageBytes = { n: DOSSIER_MAX_BYTES, whose: 'a dossier holds' };
  if (caps.screenshots !== undefined) {
    const s = caps.screenshots as { max?: unknown; max_bytes?: unknown } | null;
    if (typeof s !== 'object' || s === null) throw new DossierError('buildDossier: caps.screenshots must be an object {max, max_bytes}');
    for (const k of ['max', 'max_bytes'] as const) {
      const v = s[k];
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) {
        throw new DossierError(`buildDossier: caps.screenshots.${k} must be a positive integer, not ${String(v)}`, `screenshots.${k}`);
      }
    }
    if ((s.max as number) < maxImages.n) maxImages = { n: s.max as number, whose: 'caps.screenshots.max allows' };
    if ((s.max_bytes as number) < maxImageBytes.n) maxImageBytes = { n: s.max_bytes as number, whose: 'caps.screenshots.max_bytes allows' };
  }
  const dashboardCaps: DashboardCaps = {};
  for (const k of ['dashboard_max_files', 'dashboard_max_bytes', 'dashboard_path_max_bytes'] as const) {
    const v = caps[k] as unknown;
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
      throw new DossierError(`buildDossier: caps.${k} must be a whole number, not ${String(v)}`, k);
    }
    dashboardCaps[k] = v;
  }

  const dashboardDir = join(dir, 'dashboard');
  const tree = readDashboardTree(dashboardDir, dashboardCaps);
  const indexFile = tree.files.find((f) => f.path === INDEX_HTML);
  if (indexFile === undefined) {
    throw new DossierError('buildDossier: dashboard/index.html: no such file: a dashboard is a directory of static files, its index.html at its root');
  }
  if (indexFile.bytes > INDEX_HTML_MAX_BYTES) {
    throw new DossierError(`buildDossier: dashboard/index.html: ${indexFile.bytes} bytes, over the ${INDEX_HTML_MAX_BYTES} a page may be`);
  }
  const board = readBoard(dir);

  const sources = tree.files
    .filter((f) => f.cls === 'source')
    .map((f) => ({ path: f.path, bytes: new Uint8Array(readFileSync(join(dashboardDir, f.path))) }));
  const byPath = new Map(sources.map((s) => [s.path, s]));
  // Load order: index.html first, then the scripts it loads in document
  // order (a script's src where it stands), then the rest by path.
  const htmlText = text(byPath.get(INDEX_HTML)?.bytes ?? new Uint8Array(0));
  const scriptSrcs: string[] = [];
  const scriptRe = /<script[^>]*\ssrc=["']([^"']+)["'][^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = scriptRe.exec(htmlText)) !== null) {
    const src = m[1] as string;
    if (src.startsWith('http://') || src.startsWith('https://') || src.startsWith('//')) continue;
    const clean = src.split('?')[0]?.split('#')[0] ?? '';
    const rel = clean.startsWith('/') ? clean.slice(1) : clean;
    if (rel && isSourcePath(rel) && byPath.has(rel)) scriptSrcs.push(rel);
  }
  const seen = new Set<string>([INDEX_HTML, ...scriptSrcs]);
  const rest = sources.map((s) => s.path).filter((p) => !seen.has(p)).sort(byCodeUnit);
  const order = [INDEX_HTML, ...scriptSrcs, ...rest];

  const codes = new Map<string, SourceCode>();
  const codeOf = (path: string): SourceCode | null => {
    const cached = codes.get(path);
    if (cached !== undefined) return cached;
    const file = byPath.get(path);
    if (file === undefined) return null;
    const t = text(file.bytes);
    const fence = fenceFor(t);
    const block = `${fence}${languageOf(path)}\n${t}${t.endsWith('\n') ? '' : '\n'}${fence}\n\n`;
    const code: SourceCode = {
      norm: file.bytes,
      text: t,
      fence,
      block,
      blockBytes: byteLength(block),
      lines: lineCount(file.bytes),
    };
    codes.set(path, code);
    return code;
  };

  const shotNames = (() => {
    const shotsDir = join(dir, 'screenshots');
    let shotDirStat;
    try {
      shotDirStat = lstatSync(shotsDir);
    } catch {
      throw new DossierError('buildDossier: no screenshots/ directory: an entry hands in 3 renders of its dashboard, the first by name the cover');
    }
    if (!shotDirStat.isDirectory()) {
      throw new DossierError('buildDossier: screenshots is not a directory: an entry hands in 3 renders of its dashboard, the first by name the cover');
    }
    let names: string[];
    try {
      names = readdirSync(shotsDir, { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort(byCodeUnit);
    } catch (err) {
      throw new DossierError(`buildDossier: screenshots/ cannot be read (${(err as Error).message})`);
    }
    return names;
  })();
  if (shotNames.length === 0) throw new DossierError('buildDossier: screenshots/ holds no image: the first is the cover');
  if (shotNames.length > maxImages.n) {
    throw new DossierError(`buildDossier: screenshots/ holds ${shotNames.length} files, over the ${maxImages.n} ${maxImages.whose}`, 'screenshots.max');
  }
  const images = shotNames.map((name) => {
    if (!IMAGE_NAME.test(name)) {
      throw new DossierError(`buildDossier: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters, not starting with . or -`);
    }
    const size = lstatSync(join(dir, 'screenshots', name)).size;
    if (size > maxImageBytes.n) {
      throw new DossierError(`buildDossier: screenshots/${name} is ${size} bytes, over the ${maxImageBytes.n} ${maxImageBytes.whose}`, 'screenshots.max_bytes');
    }
    const bytes = new Uint8Array(readFileSync(join(dir, 'screenshots', name)));
    if (bytes.length > maxImageBytes.n) {
      throw new DossierError(`buildDossier: screenshots/${name} is ${bytes.length} bytes, over the ${maxImageBytes.n} ${maxImageBytes.whose}`, 'screenshots.max_bytes');
    }
    const media_type = opensWith(bytes, PNG_MAGIC) ? 'image/png' : opensWith(bytes, JPEG_MAGIC) ? 'image/jpeg' : null;
    if (media_type === null) throw new DossierError(`buildDossier: screenshots/${name} is neither a PNG nor a JPEG`);
    return { name, media_type, sha256: sha256Hex(bytes), base64: Buffer.from(bytes).toString('base64') };
  });

  const head = [...boardBlockLines(tree, board), '', '## Sources', '', ''].join('\n');
  const sections = order.map((path) => {
    const code = codeOf(path);
    const lines = code === null ? 0 : code.lines;
    const bytes = code === null ? 0 : code.norm.length;
    const heading = `### dashboard/${path} (${lines} ${lines === 1 ? 'line' : 'lines'}, ${bytes} bytes)\n\n`;
    return { heading, code, size: byteLength(heading) + (code === null ? 0 : code.blockBytes), bytes };
  });
  const restBytes = new Array<number>(sections.length + 1).fill(0);
  for (let k = sections.length - 1; k >= 0; k--) {
    restBytes[k] = restBytes[k + 1] as number;
    if (k + 1 < sections.length) restBytes[k] += sections[k + 1]?.bytes ?? 0;
  }
  const cutLine = (files: number, bytes: number): string =>
    `[Cut at ${max} bytes: ${files} file${files === 1 ? '' : 's'} and ${bytes} bytes of source left out.]\n`;
  let out = head;
  let used = byteLength(head);
  let kept = 0;
  for (; kept < sections.length; kept++) {
    const section = sections[kept] as { heading: string; code: SourceCode | null; size: number; bytes: number };
    const restCount = sections.length - kept - 1;
    const tail = restCount === 0 ? 0 : byteLength(cutLine(restCount, restBytes[kept] as number));
    if (used + section.size + tail > max) break;
    out += section.code === null ? section.heading : `${section.heading}${section.code.block}`;
    used += section.size;
  }
  if (kept < sections.length) {
    const first = sections[kept] as { heading: string; code: SourceCode | null; size: number; bytes: number };
    const restCount = sections.length - kept - 1;
    const after = restBytes[kept] as number;
    const part =
      first.code === null
        ? null
        : sourceHead(first.heading, first.code, languageOf(order[kept] as string), max - used, (hidden) => cutLine(restCount, after + hidden));
    out += part ?? cutLine(restCount + 1, after + first.bytes);
  }
  if (byteLength(out) > max) {
    throw new DossierError('buildDossier: caps.text_max_bytes cannot hold even the Board block and the cut line', 'text_max_bytes');
  }

  const doc = { schema: DOSSIER_SCHEMA, cover: 0, text: out.replace(/\n+$/, '\n'), images };
  const bytes = Buffer.from(canonicalJson(doc), 'utf8');
  if (bytes.length > DOSSIER_MAX_BYTES) {
    throw new DossierError(`buildDossier: the dossier is ${bytes.length} bytes, over the ${DOSSIER_MAX_BYTES} one holds`);
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
}
