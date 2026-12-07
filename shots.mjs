// shots.mjs — take the three dashboard screenshots with headless
// Chromium (the puppeteer chrome-headless-shell on this machine).
// Usage: node shots.mjs [out-dir] [port]
// Serves the out dir on localhost, screenshots board / detail /
// filtered views at 1280x800, writes JPEGs to screenshots/.
//
// The dashboard reads ?shot= on load: shot=board (the board),
// shot=detail&slug=<rank-1 slug> (the detail drawer), shot=filtered
// (watchlist-only). A fixed virtual-time budget makes the renders
// deterministic; the shots are of the built board, never composited.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const outDir = process.argv[2] ?? join(here, 'out');
const port = Number(process.argv[3] ?? 8901);
const CHROME =
  '/home/hatch/.cache/puppeteer/chrome-headless-shell/linux-158.0.8127.91/chrome-headless-shell-linux64/chrome-headless-shell';

const board = JSON.parse(readFileSync(join(outDir, 'board.json'), 'utf8'));
const top1 = board.rows[0].slug;
const shots = [
  { name: '1-board.jpg', url: `http://localhost:${port}/dashboard/index.html?shot=board&seed=20261207` },
  { name: '2-detail.jpg', url: `http://localhost:${port}/dashboard/index.html?shot=detail&slug=${encodeURIComponent(top1)}&seed=20261207` },
  { name: '3-filtered.jpg', url: `http://localhost:${port}/dashboard/index.html?shot=filtered&watchlist=1&seed=20261207` },
];

const server = spawn(process.execPath, [join(here, 'serve.ts'), outDir, String(port)], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 1200));
try {
  const shotsDir = join(here, 'screenshots');
  mkdirSync(shotsDir, { recursive: true });
  for (const shot of shots) {
    const tmp = join('/tmp', `northlight-${shot.name}.png`);
    execFileSync(
      CHROME,
      [
        '--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
        `--screenshot=${tmp}`, '--window-size=1280,800',
        '--virtual-time-budget=6000', '--force-device-scale-factor=1',
        shot.url,
      ],
      { stdio: 'ignore', timeout: 60000 },
    );
    // Convert to JPEG quality 82 so each shot stays well under the 256 KiB cap.
    const jpg = join(shotsDir, shot.name);
    execFileSync('python3', ['-c',
      `from PIL import Image; im=Image.open(${JSON.stringify(tmp)}).convert('RGB'); im.save(${JSON.stringify(jpg)}, 'JPEG', quality=82, optimize=True)`,
    ], { stdio: 'ignore' });
    rmSync(tmp, { force: true });
    console.log(`shot ${shot.name} written`);
  }
} finally {
  server.kill();
}
console.log('shots done');
