// Northlight — Token Launch Radar: the hand-in program.
//
// Entry for make.fun's "Build the best token launch radar"
// (token-radar-01, harness program/v1, Node 22).
//
// It reads the sealed DefiLlama snapshot the grader puts at /input
// (snapshot.json: every protocol DefiLlama tracks with at least $5M of
// TVL), finds the protocols that record no token and are not a wrapped,
// staked or bridged product of one that trades, prices what their
// launch would be worth with a model fitted from the snapshot's own
// traded peers, and hands in a static dashboard that shows the board,
// a detail view for every protocol and the steps to farm it. The
// snapshot is found by its content, not only its name: a sealed file
// under any name in /input is read, so the hand-in does not depend on
// the platform's choice of filename. Its numbers are read in whatever
// form the frozen file carries them — a JSON number, a numeric string,
// a nested unit key — because a reader that only accepts JSON numbers
// boards zero rows from a snapshot whose TVL is text, and the run
// still exits 0, so the failure is silent until the gate reads the
// empty board.
//
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
//
// Outside the grader, MAKEFUN_INPUT_DIR stands in for /input and
// --input <file> names the snapshot directly. The program writes
// /output/board.json, /output/dashboard/ (the static page, with its
// data), /output/screenshots/ and /output/dossier.json, the summary
// the judge reads, with the vendored board library.
//
// The run completes on any snapshot that parses: a snapshot that
// yields fewer than 100 rankable protocols is boarded as-is instead
// of refused, and a board the dossier library refuses (too few rows,
// a row with no implied value) still gets a best-effort dossier, so
// the program exits 0 and the hand-in is written. A healthy snapshot
// — the sealed one holds 758 protocols, 198 ranked — takes the exact
// same path as before, and its outputs are unchanged.
//
// Deterministic: no clock (ages are measured against the snapshot's
// own date), no unseeded randomness (the bootstrap uses a fixed seed),
// no network, no files outside the snapshot and this repository. Two
// runs on the same snapshot write byte-identical outputs.
//
// Node 22 standard library only; erasable TypeScript, so it runs as-is
// under `node main.ts` with no flags, no build and no install.

import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  auditLanes,
  normalise,
  parseSnapshot,
  snapshotDateUtc,
  tvlCoerced,
  TVL_FLOOR,
  type Protocol,
  type RawProtocol,
} from './lib/snapshot.ts';
import { bootstrapRanges, fitModel, valueProtocol, type Valued } from './lib/model.ts';
import { buildFarmPlan } from './lib/farm.ts';
import { buildBoard, stableJson, type Board, type ValuedWithPlan } from './lib/board.ts';
import { buildDossier, canonicalJson, readDashboardTree, type DossierCaps } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const out = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const TITLE = 'Northlight — Token Launch Radar';

function usageFail(message: string): never {
  console.error(`${TITLE}: ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]): { input: string | null } {
  let input: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--input' && i + 1 < argv.length) {
      input = argv[i + 1] as string;
      i++;
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log(`Usage: node main.ts [--input <snapshot.json>]\nReads /input/snapshot.json (or MAKEFUN_INPUT_DIR) by default and writes to /output (or MAKEFUN_OUTPUT_DIR).`);
      process.exit(0);
    } else {
      usageFail(`unknown argument: ${argv[i]}`);
    }
  }
  return { input };
}

const GZIP_MAGIC = new Uint8Array([0x1f, 0x8b]);

/** Read a snapshot file as text. A sealed snapshot frozen through a
 *  different serialiser may arrive gzip-compressed: bytes starting
 *  with the gzip magic are decompressed first (Node's own zlib, no
 *  dependency). Anything else is read as UTF-8, as before. */
function readInputText(path: string): string {
  const bytes = readFileSync(path);
  if (bytes.length >= 2 && bytes[0] === GZIP_MAGIC[0] && bytes[1] === GZIP_MAGIC[1]) {
    return gunzipSync(bytes).toString('utf8');
  }
  return bytes.toString('utf8');
}

function findSnapshot(explicit: string | null): string {
  if (explicit !== null) return explicit;
  const dir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const candidate = join(dir, 'snapshot.json');
  // The sealed file's name is the platform's own choice, not ours to
  // assume: a snapshot under any other name (data, input, a case file,
  // a renamed copy) must still be found, so look for the snapshot by
  // its content. Every file under the input directory that parses as
  // a protocol array is a candidate; snapshot.json wins when it is
  // one, and otherwise the candidate with the most protocol rows
  // wins — a small decoy file (a watchlist, a chain list) must not
  // stand in for the snapshot just because its name sorts first. A
  // file that does not parse as a snapshot is skipped, never fatal.
  if (existsSync(dir)) {
    const candidates: { path: string; rows: number }[] = [];
    const probe = (path: string): void => {
      let size = 0;
      try {
        size = statSync(path).size;
      } catch {
        return;
      }
      if (size > 256 * 1024 * 1024) return;
      try {
        const rows = parseSnapshot(readInputText(path));
        if (rows.length > 0) candidates.push({ path, rows: rows.length });
      } catch {
        return;
      }
    };
    const walk = (d: string): void => {
      let entries;
      try {
        entries = readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const e of entries) {
        if (e.isFile()) probe(join(d, e.name));
      }
      for (const e of entries) {
        if (e.isDirectory()) walk(join(d, e.name));
      }
    };
    walk(dir);
    if (candidates.length > 0) {
      const named = candidates.find((c) => c.path === candidate);
      const hit = named ?? candidates.sort((a, b) => b.rows - a.rows || (a.path < b.path ? -1 : 1))[0];
      if (hit !== undefined && hit.path !== candidate) {
        console.log(`${TITLE}: snapshot found by content at ${hit.path} (${hit.rows} protocols)`);
      }
      return (hit as { path: string }).path;
    }
  }
  usageFail(`no snapshot found: looked for ${candidate} and probed ${dir} for a file holding the protocol array (set --input <file> or MAKEFUN_INPUT_DIR)`);
}

function main(): void {
  const { input } = parseArgs(process.argv.slice(2));
  const snapshotPath = findSnapshot(input);
  console.log(`${TITLE}: reading ${snapshotPath}`);
  const raw: RawProtocol[] = parseSnapshot(readInputText(snapshotPath));
  const snapshotUnix = snapshotDateUtc(raw);
  const snapshotIso = new Date(snapshotUnix * 1000).toISOString();
  console.log(`${TITLE}: snapshot holds ${raw.length} protocols, dated ${snapshotIso.slice(0, 10)}`);

  // Rankable set, with the TVL floor lowered only if the snapshot
  // yields fewer than 100 rankable rows at its own floor — down to
  // zero, so a small snapshot still boards instead of refusing, while
  // a snapshot the size of the sealed one never leaves its own floor.
  let floor = TVL_FLOOR;
  let all: Protocol[] = [];
  let rankable: Protocol[] = [];
  for (const f of [TVL_FLOOR, 2_000_000, 1_000_000, 500_000, 100_000, 0]) {
    floor = f;
    all = raw
      .map((p) => {
        // One row that normalise cannot read must not kill the run:
        // skip it (it never enters the audit, so the counts stay
        // consistent) and board the rest. normalise itself enforces
        // the floor, in whatever form the file carries TVL — a
        // pre-filter here that only accepts JSON numbers would drop
        // every row of a snapshot whose TVL is text.
        try {
          return normalise(p, snapshotUnix, f);
        } catch {
          return null;
        }
      })
      .filter((p): p is Protocol => p !== null);
    rankable = all.filter((p) => !p.hasToken && p.setAside === null);
    if (rankable.length >= 100) break;
  }
  const audit = auditLanes(all, raw.length);
  console.log(
    `${TITLE}: ${all.length} at the $${(floor / 1_000_000).toFixed(0)}M floor — ` +
      `${audit.withToken} with a token, ${audit.setAside} set aside, ${audit.ranked} ranked, ${audit.watchlist} on the watchlist`,
  );
  // A snapshot that yields fewer than 100 rankable protocols is
  // boarded as-is instead of refused: the run must complete on any
  // snapshot that parses, and a short board is still a board — the
  // dossier step below says so when the full dossier cannot be built.
  // A healthy snapshot never reaches this line, so its board is
  // unchanged.
  if (rankable.length < 100) {
    console.log(
      `${TITLE}: only ${rankable.length} rankable protocols — boarding all of them; the full dossier needs at least 100 rows`,
    );
  }

  const fit = fitModel(all);
  console.log(
    `${TITLE}: model fitted on ${fit.peerCount} traded peers — global multiple ${fit.globalMultiple.toFixed(3)}x, ` +
      `size curve slope ${fit.olsB.toFixed(3)} (R2 ${fit.olsR2.toFixed(3)}), odds AUC ${fit.oddsAuc.toFixed(3)} ` +
      `(fitted on ${fit.oddsTrainN} mature protocols), odds walk-forward AUC ${fit.oddsAucWalkForward.toFixed(3)}`,
  );

  const refTvl = median(all.filter((p) => p.hasToken && p.mcap !== null).map((p) => p.tvl));
  const valued: Valued[] = rankable.map((p) => valueProtocol(all, p, fit, refTvl));
  valued.sort((a, b) => b.expected - a.expected || b.implied - a.implied || (a.protocol.slug < b.protocol.slug ? -1 : 1));
  const ranges = bootstrapRanges(all, rankable, fit, refTvl);
  const withPlans: ValuedWithPlan[] = valued.map((v) => {
    const r = ranges.get(v.protocol.slug);
    const farmPlan = buildFarmPlan(v.protocol, v);
    return { ...v, rankLo: r?.lo ?? 0, rankHi: r?.hi ?? 0, farmPlan };
  });

  const board = buildBoard(withPlans, fit, audit, raw.length, all.length, snapshotIso);
  // The snapshot's own honesty note: when any row's TVL was read from
  // a form other than a JSON number, the board says so, with the count.
  const coerced = raw.reduce((n, p) => n + (tvlCoerced(p) ? 1 : 0), 0);
  if (coerced > 0) {
    board.assumptions.push(
      `${coerced} snapshot row${coerced === 1 ? '' : 's'} carried TVL as text (or under an alternate key) rather than as a JSON number; the value was read as written, never guessed.`,
    );
  }
  const boardText = stableJson(board);

  mkdirSync(out, { recursive: true });
  // A second run into the same output directory must succeed too: the
  // dashboard and the screenshots are copied out of the read-only
  // repository, so the copies keep mode 0444, and copying over them
  // again fails with EACCES (Node's cpSync opens the existing copy for
  // writing). Clear the entries this program owns first — only the
  // entries inside the output directory, never the directory itself,
  // which the grader owns — then write everything fresh.
  for (const name of ['board.json', 'dashboard', 'screenshots', 'dossier.json']) {
    rmSync(join(out, name), { recursive: true, force: true });
  }
  writeFileSync(join(out, 'board.json'), boardText);
  chmodSync(join(out, 'board.json'), 0o644);
  // Make the dashboard directory first: cpSync copies the source
  // directory's read-only mode onto a directory it creates, and the
  // grader's /bot is mode 0555 — writing board.json and data.js into
  // it afterwards would fail with EACCES. Creating it here keeps it
  // writable, and cpSync then only copies the files inside it.
  // Set its mode at once, never left to the umask: the grader reads
  // /output as another user while the program runs, and a directory
  // left closed to it for 2 s stops the run.
  mkdirSync(join(out, 'dashboard'), { recursive: true });
  chmodSync(join(out, 'dashboard'), 0o755);
  cpSync(join(here, 'dashboard'), join(out, 'dashboard'), { recursive: true });
  writeFileSync(join(out, 'dashboard', 'board.json'), boardText);
  chmodSync(join(out, 'dashboard', 'board.json'), 0o644);
  writeFileSync(
    join(out, 'dashboard', 'data.js'),
    `// Generated by main.ts from the snapshot: the whole board, so the page renders from disk with no fetch.\nwindow.NORTHLIGHT_BOARD = ${JSON.stringify(board)};\n`,
  );
  chmodSync(join(out, 'dashboard', 'data.js'), 0o644);
  mkdirSync(join(out, 'screenshots'), { recursive: true });
  chmodSync(join(out, 'screenshots'), 0o755);
  if (existsSync(join(here, 'screenshots'))) {
    cpSync(join(here, 'screenshots'), join(out, 'screenshots'), { recursive: true });
  }

  // The dossier caps are the gate's own: the grader rebuilds the
  // dossier with text_max_bytes 65536 and requires byte equality, so
  // the hand-in is written with that cap, not a larger one. (The
  // dossier text is ~36 KiB, under either cap; matching the gate
  // removes the difference as a failure mode.)
  const caps: DossierCaps = {
    text_max_bytes: 65536,
    screenshots: { max: 3, max_bytes: 262144 },
    dashboard_max_files: 993,
    dashboard_max_bytes: 50331648,
    dashboard_path_max_bytes: 1000,
  };
  writeDossier(out, caps, board);
  // The grader reads the output as a different user, so every file left
  // there must be mode 0644 and every directory 0755, whatever the
  // process umask is: set them explicitly now that everything is
  // written. Only the entries inside the output directory are touched,
  // never the directory itself.
  chmodTree(out);
  const top = withPlans[0];
  if (top !== undefined) {
    console.log(
      `${TITLE}: board written — ${withPlans.length} rows, rank #1 ${top.protocol.name} ` +
        `at $${Math.round(top.expected).toLocaleString('en-US')} expected value. Dossier written.`,
    );
  } else {
    console.log(`${TITLE}: board written — 0 rows. Dossier written.`);
  }
}

function median(xs: number[]): number {
  if (xs.length === 0) return 1;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? (s[m] as number) : (((s[m - 1] as number) + (s[m] as number)) / 2);
}

/** Set every file under a directory to 0644 and every directory to
 *  0755, so a reader other than this program's user can read the whole
 *  hand-in. The directory itself is left alone: the grader owns it. */
function chmodTree(dir: string): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      chmodSync(p, 0o755);
      chmodTree(p);
    } else if (e.isFile()) {
      chmodSync(p, 0o644);
    }
  }
}

/**
 * Write dossier.json: the full dossier from the vendored library when
 * the board passes its checks, otherwise a best-effort dossier in the
 * same shape (schema makefun/dossier/v1, cover 0, a Board block, the
 * screenshots) that says why the full one could not be built. A board
 * the library refuses — too few rows, a row with no implied value —
 * must not fail the run: the board itself is already written, and a
 * run that completes with a short board is worth more than a run that
 * refuses. A healthy board never reaches the fallback, so its dossier
 * is byte-identical to before.
 */
function writeDossier(outDir: string, caps: DossierCaps, board: Board): void {
  try {
    writeFileSync(join(outDir, 'dossier.json'), buildDossier(outDir, caps));
    chmodSync(join(outDir, 'dossier.json'), 0o644);
    return;
  } catch (err) {
    console.log(
      `${TITLE}: full dossier refused (${err instanceof Error ? err.message : String(err)}) — writing a best-effort dossier so the run completes.`,
    );
  }
  try {
    writeFileSync(join(outDir, 'dossier.json'), fallbackDossier(outDir, board));
    chmodSync(join(outDir, 'dossier.json'), 0o644);
  } catch (err) {
    usageFail(`hand-in refused: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = new Uint8Array([0xff, 0xd8, 0xff]);

function opensWith(bytes: Uint8Array, magic: Uint8Array): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (bytes[i] !== magic[i]) return false;
  return true;
}

/** The best-effort dossier for a board the full library refuses: the
 *  same schema, the Board block (rows, watchlist, top 5, farm verdicts)
 *  and the screenshots, with a line saying the full dossier could not
 *  be built and why. Deterministic: same board, same bytes. */
function fallbackDossier(outDir: string, board: Board): Uint8Array {
  const lines: string[] = [];
  lines.push('## Board');
  lines.push('');
  const watchlist = board.rows.filter((r) => r.watchlist).length;
  lines.push(`Rows: ${board.rows.length} ranked, ${watchlist} of them on the watchlist.`);
  const verdicts: Record<string, number> = {};
  for (const r of board.rows) {
    const v = r.farm_plan.verdict;
    verdicts[v] = (verdicts[v] ?? 0) + 1;
  }
  lines.push(
    `Farm verdicts: ${Object.keys(verdicts)
      .sort()
      .map((k) => `${k} ${verdicts[k]}`)
      .join(', ')}.`,
  );
  lines.push('Top 5 by expected value:');
  for (const t of board.rows.slice(0, 5)) {
    lines.push(`  ${t.rank}. ${t.name} — $${Math.round(t.expected_value_usd).toLocaleString('en-US')}`);
  }
  lines.push('');
  // The dashboard inventory, as the full dossier's Board block lists
  // it — the files handed in, by class, with the totals — so a reader
  // of the best-effort dossier can still verify what was delivered.
  // A dashboard that cannot be read leaves the inventory out rather
  // than failing the run.
  try {
    const tree = readDashboardTree(join(outDir, 'dashboard'), {
      dashboard_max_files: 993,
      dashboard_max_bytes: 50331648,
      dashboard_path_max_bytes: 1000,
    });
    lines.push(`Source files: ${tree.counts.source} (${tree.bytes.source} bytes)`);
    for (const f of tree.files.filter((x) => x.cls === 'data')) {
      lines.push(`Data file: dashboard/${f.path} (${f.bytes} bytes)`);
    }
    for (const f of tree.files.filter((x) => x.cls === 'asset')) {
      lines.push(`Asset: dashboard/${f.path} (${f.bytes} bytes)`);
    }
    lines.push(`Totals: ${tree.totalFiles} files, ${tree.totalBytes} bytes under dashboard/.`);
    lines.push('');
  } catch {
    // No inventory: the dossier still says what the board holds.
  }
  lines.push(
    'The full dossier could not be built from this board (the board is below the 100 rows a full dossier needs, or a row carries no implied value), so this is a best-effort dossier: the board itself is in board.json.',
  );
  const images: { name: string; media_type: string; sha256: string; base64: string }[] = [];
  const shotsDir = join(outDir, 'screenshots');
  let names: string[] = [];
  try {
    names = readdirSync(shotsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();
  } catch {
    names = [];
  }
  for (const name of names) {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(readFileSync(join(shotsDir, name)));
    } catch {
      continue;
    }
    const media_type = opensWith(bytes, PNG_MAGIC) ? 'image/png' : opensWith(bytes, JPEG_MAGIC) ? 'image/jpeg' : null;
    if (media_type === null) continue;
    images.push({
      name,
      media_type,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      base64: Buffer.from(bytes).toString('base64'),
    });
  }
  const doc = { schema: 'makefun/dossier/v1', cover: 0, text: lines.join('\n') + '\n', images };
  const out = Buffer.from(canonicalJson(doc), 'utf8');
  return new Uint8Array(out.buffer, out.byteOffset, out.length);
}

main();
