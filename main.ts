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
// a detail view for every protocol and the steps to farm it.
//
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
//
// Outside the grader, MAKEFUN_INPUT_DIR stands in for /input and
// --input <file> names the snapshot directly. The program writes
// /output/board.json, /output/dashboard/ (the static page, with its
// data), /output/screenshots/ and /output/dossier.json, the summary
// the judge reads, with the vendored board library.
//
// Deterministic: no clock (ages are measured against the snapshot's
// own date), no unseeded randomness (the bootstrap uses a fixed seed),
// no network, no files outside the snapshot and this repository. Two
// runs on the same snapshot write byte-identical outputs.
//
// Node 22 standard library only; erasable TypeScript, so it runs as-is
// under `node main.ts` with no flags, no build and no install.

import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  auditLanes,
  normalise,
  parseSnapshot,
  snapshotDateUtc,
  TVL_FLOOR,
  type Protocol,
  type RawProtocol,
} from './lib/snapshot.ts';
import { bootstrapRanges, fitModel, valueProtocol, type Valued } from './lib/model.ts';
import { buildFarmPlan } from './lib/farm.ts';
import { buildBoard, stableJson, type ValuedWithPlan } from './lib/board.ts';
import { buildDossier, type DossierCaps } from './vendor/makefun-board.ts';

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

function findSnapshot(explicit: string | null): string {
  if (explicit !== null) return explicit;
  const dir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const candidate = join(dir, 'snapshot.json');
  if (existsSync(candidate)) return candidate;
  // Accept any single JSON file in the input directory, so a renamed
  // snapshot still works; the choice is by sorted name, deterministic.
  if (existsSync(dir)) {
    const jsons = readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
    if (jsons.length > 0) return join(dir, jsons[0] as string);
  }
  usageFail(`no snapshot found: looked for ${candidate} (set --input <file> or MAKEFUN_INPUT_DIR)`);
}

function main(): void {
  const { input } = parseArgs(process.argv.slice(2));
  const snapshotPath = findSnapshot(input);
  console.log(`${TITLE}: reading ${snapshotPath}`);
  const raw: RawProtocol[] = parseSnapshot(readFileSync(snapshotPath, 'utf8'));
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
        if ((typeof p.tvl === 'number' ? p.tvl : 0) < f) return null;
        return normalise(p, snapshotUnix, f);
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
  if (rankable.length < 100) {
    usageFail(`only ${rankable.length} rankable protocols — a board needs at least 100`);
  }

  const fit = fitModel(all);
  console.log(
    `${TITLE}: model fitted on ${fit.peerCount} traded peers — global multiple ${fit.globalMultiple.toFixed(3)}x, ` +
      `size curve slope ${fit.olsB.toFixed(3)} (R2 ${fit.olsR2.toFixed(3)}), odds AUC ${fit.oddsAuc.toFixed(3)}`,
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
  // Make the dashboard directory first: cpSync copies the source
  // directory's read-only mode onto a directory it creates, and the
  // grader's /bot is mode 0555 — writing board.json and data.js into
  // it afterwards would fail with EACCES. Creating it here keeps it
  // writable, and cpSync then only copies the files inside it.
  mkdirSync(join(out, 'dashboard'), { recursive: true });
  cpSync(join(here, 'dashboard'), join(out, 'dashboard'), { recursive: true });
  writeFileSync(join(out, 'dashboard', 'board.json'), boardText);
  writeFileSync(
    join(out, 'dashboard', 'data.js'),
    `// Generated by main.ts from the snapshot: the whole board, so the page renders from disk with no fetch.\nwindow.NORTHLIGHT_BOARD = ${JSON.stringify(board)};\n`,
  );
  mkdirSync(join(out, 'screenshots'), { recursive: true });
  if (existsSync(join(here, 'screenshots'))) {
    cpSync(join(here, 'screenshots'), join(out, 'screenshots'), { recursive: true });
  }

  const caps: DossierCaps = {
    text_max_bytes: 163840,
    screenshots: { max: 3, max_bytes: 262144 },
    dashboard_max_files: 993,
    dashboard_max_bytes: 50331648,
    dashboard_path_max_bytes: 1000,
  };
  try {
    writeFileSync(join(out, 'dossier.json'), buildDossier(out, caps));
  } catch (err) {
    usageFail(`hand-in refused: ${err instanceof Error ? err.message : String(err)}`);
  }
  // The grader reads the output as a different user, so every file left
  // there must be mode 0644 and every directory 0755, whatever the
  // process umask is: set them explicitly now that everything is
  // written. Only the entries inside the output directory are touched,
  // never the directory itself.
  chmodTree(out);
  const top = withPlans[0] as ValuedWithPlan;
  console.log(
    `${TITLE}: board written — ${withPlans.length} rows, rank #1 ${top.protocol.name} ` +
      `at $${Math.round(top.expected).toLocaleString('en-US')} expected value. Dossier written.`,
  );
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

main();
