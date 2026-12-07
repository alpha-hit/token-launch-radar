// check.mjs — verify a built hand-in the way the grader's gate would:
// board shape, ranking invariants, watchlist coverage, farm plans,
// offline dashboard, screenshots and the dossier. Exits 1 on any failure.
// Usage: node scripts/check.mjs [out-dir]
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = process.argv[2] ?? 'out';
const failures = [];
const notes = [];
const check = (ok, label) => {
  if (ok) console.log(`  ok   ${label}`);
  else {
    failures.push(label);
    console.log(`  FAIL ${label}`);
  }
};

console.log(`Northlight check: ${out}`);
const boardPath = join(out, 'board.json');
check(existsSync(boardPath), 'board.json exists');
const board = JSON.parse(readFileSync(boardPath, 'utf8'));
check(board.schema === 'token-radar/board/v1', 'board.json schema is token-radar/board/v1');
check(Array.isArray(board.rows) && board.rows.length >= 100, `board has at least 100 rows (has ${board.rows.length})`);
const ranksOk = board.rows.every((r, i) => r.rank === i + 1);
check(ranksOk, 'ranks are consecutive 1..N');
const sortedOk = board.rows.every((r, i) => i === 0 || r.expected_value_usd <= board.rows[i - 1].expected_value_usd);
check(sortedOk, 'rows sorted by expected value, descending');
const distinctImplied = new Set(board.rows.map((r) => r.implied_value_usd)).size;
check(distinctImplied === board.rows.length, `implied values all distinct (${distinctImplied}/${board.rows.length})`);
const plansOk = board.rows.every((r) => typeof r.implied_value_usd === 'number' && r.implied_value_usd > 0 &&
  r.farm_plan && Array.isArray(r.farm_plan.steps) && r.farm_plan.steps.length >= 3 &&
  typeof r.farm_plan.verdict === 'string' && typeof r.farm_plan.net_usd === 'number');
check(plansOk, 'every row has an implied value and a farm plan (3+ steps, verdict, net)');
const watchRows = board.rows.filter((r) => r.watchlist).length;
check(watchRows === board.audit.watchlist, `whole watchlist covered (${watchRows} rows, audit says ${board.audit.watchlist})`);
check(board.audit.ranked === board.rows.length, 'audit ranked count equals board rows');
const accounted = board.audit.withToken + board.audit.setAside + board.audit.ranked;
check(accounted === board.audit.atFloor, `audit accounts for every protocol at the floor (${accounted}/${board.audit.atFloor})`);
const h = board.model.held_out;
check(h.value_miss_placebo > h.value_miss_walk_forward, `placebo worse than held-out value fit (x${h.value_miss_placebo} vs x${h.value_miss_walk_forward})`);
notes.push(`walk-forward value miss x${h.value_miss_walk_forward}, odds AUC ${board.model.odds_auc}, Brier ${board.model.odds_brier}`);

// Dashboard: static, offline, complete.
const dash = join(out, 'dashboard');
check(existsSync(join(dash, 'index.html')), 'dashboard/index.html exists');
const html = readFileSync(join(dash, 'index.html'), 'utf8');
const appJs = readFileSync(join(dash, 'app.js'), 'utf8');
const css = readFileSync(join(dash, 'style.css'), 'utf8');
const external = [...html.matchAll(/(?:src|href)\s*=\s*["'](https?:)?\/\//gi)];
check(external.length === 0, 'dashboard loads nothing over the network (no external src/href)');
check(!/fetch\(\s*["']https?:/.test(appJs) && !/import\(\s*["']https?:/.test(appJs), 'dashboard JS fetches nothing external');
check(/NORTHLIGHT_BOARD|board\.json/.test(appJs), 'dashboard reads the board data');
check(existsSync(join(dash, 'data.js')) && existsSync(join(dash, 'board.json')), 'dashboard carries its data (data.js + board.json)');

// Screenshots: 3 JPEG/PNG renders of the dashboard itself.
const shotsDir = join(out, 'screenshots');
const shots = existsSync(shotsDir) ? readdirSync(shotsDir).filter((n) => !n.startsWith('.')).sort() : [];
check(shots.length === 3, `3 screenshots (has ${shots.length}: ${shots.join(', ')})`);
for (const name of shots) {
  const p = join(shotsDir, name);
  const buf = readFileSync(p);
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50;
  check(isJpeg || isPng, `${name} is a JPEG or PNG`);
  check(buf.length <= 262144, `${name} is at most 256 KiB (${buf.length} bytes)`);
}
check(shots[0] === '1-board.jpg' && shots[1] === '2-detail.jpg' && shots[2] === '3-filtered.jpg',
  'screenshots are board, detail and filtered views in order');

// Dossier: present, parses, carries the board and the sources.
const dossierPath = join(out, 'dossier.json');
check(existsSync(dossierPath), 'dossier.json exists');
const dossier = JSON.parse(readFileSync(dossierPath, 'utf8'));
check(dossier.schema === 'makefun/dossier/v1', 'dossier schema is makefun/dossier/v1');
check(typeof dossier.text === 'string' && dossier.text.includes('## Board'), 'dossier text holds the Board block');
check(Array.isArray(dossier.images) && dossier.images.length === 3, 'dossier holds the 3 screenshots');
check(dossier.text.includes('dashboard/index.html'), 'dossier text holds the dashboard sources');

// Output caps: at most 1000 entries, 64 MiB (the grader's own caps).
let entries = 0;
let bytes = 0;
const walk = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    entries++;
    const p = join(d, e.name);
    if (e.isDirectory()) walk(p);
    else bytes += statSync(p).size;
  }
};
walk(out);
check(entries <= 1000, `/output holds ${entries} entries (cap 1000)`);
check(bytes <= 64 * 1024 * 1024, `/output holds ${(bytes / 1048576).toFixed(2)} MiB (cap 64 MiB)`);

for (const n of notes) console.log(`  note ${n}`);
if (failures.length > 0) {
  console.log(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed.');
