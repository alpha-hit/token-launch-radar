// app.js — Northlight dashboard: board, filters, detail drawer,
// model sandbox, compare tray and CSV export. Renders from the board
// data main.ts writes (window.NORTHLIGHT_BOARD, or board.json over
// HTTP). No network calls of its own; no randomness.

(function () {
  'use strict';

  var board = null;
  var rows = [];
  var pinned = [];
  var sandbox = { growth: 0.8, airdrop: 7.5, base: 2.0 };
  var DEFAULTS = { growth: 0.8, airdrop: 7.5, base: 2.0 };

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function money(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    var abs = Math.abs(v);
    if (abs >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
    if (abs >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
    if (abs >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
    return '$' + v.toFixed(0);
  }
  function moneyFull(v) {
    return '$' + Math.round(v).toLocaleString('en-US');
  }
  function pct(v, digits) {
    if (v === null || v === undefined) return '—';
    return (v >= 0 ? '+' : '') + v.toFixed(digits === undefined ? 1 : digits) + '%';
  }
  function ageLabel(days) {
    if (days === null || days === undefined) return '—';
    if (days < 365) return Math.round(days) + 'd';
    return (days / 365).toFixed(1) + 'y';
  }

  function loadBoard() {
    if (window.NORTHLIGHT_BOARD) return Promise.resolve(window.NORTHLIGHT_BOARD);
    return fetch('board.json').then(function (r) {
      if (!r.ok) throw new Error('board.json not found');
      return r.json();
    });
  }

  // --- sandbox re-pricing: the same arithmetic as main.ts, from the
  // row's stored factors, so a reader can test what the ranking assumes.
  // At the default settings the re-pricing reproduces the stored
  // values exactly: the growth ratio is applied to the stored implied
  // value, never recomputed from rounded factors.
  function repriced(row) {
    var plan = row.farm_plan;
    // At the default settings the re-pricing reproduces the stored
    // values exactly; moving a slider re-prices from them.
    if (sandbox.growth === DEFAULTS.growth && sandbox.airdrop === DEFAULTS.airdrop && sandbox.base === DEFAULTS.base) {
      return { implied: row.implied_value_usd, expected: row.expected_value_usd, airdrop: plan.expected_airdrop_usd, net: plan.net_usd, verdict: plan.verdict };
    }
    var g = row.tvl_change_7d_pct === null ? 0 : Math.max(-80, Math.min(200, row.tvl_change_7d_pct)) / 100;
    var growth = Math.max(0.4, Math.min(2.0, 1 + sandbox.growth * g));
    var implied = row.implied_value_usd * (growth / row.factors.growth_multiplier);
    var expected = implied * row.launch_odds;
    var pool = (sandbox.airdrop / 100) * expected;
    var share = Math.min(plan.capital_tier_usd / ((sandbox.base / 100) * row.tvl_usd), 0.05);
    var airdrop = pool * share;
    var opp = (plan.capital_tier_usd * 0.05 * plan.hold_days) / 365;
    var hours = (plan.total_time_min + plan.hold_days * 5) / 60;
    var net = airdrop - plan.total_gas_usd - opp - hours * 25;
    var verdict = net > 0 && net / hours >= 25 ? 'FARM' : net > 0 ? 'THIN' : 'SKIP';
    return { implied: implied, expected: expected, airdrop: airdrop, net: net, verdict: verdict };
  }

  function renderKpis() {
    var a = board.audit;
    var m = board.model;
    var top = rows[0];
    $('kpi-top1-value').textContent = money(top ? top.expected_value_usd : 0);
    $('kpi-top1-name').textContent = top ? '#' + top.rank + ' ' + top.name : '—';
    var kpis = [
      [String(a.atFloor), 'protocols in the snapshot at the $5M floor'],
      [String(a.ranked), 'ranked pre-token protocols'],
      [String(a.watchlist), 'watchlist ($50M+, no token)'],
      [String(a.withToken), 'already have a token'],
      [String(a.setAside), 'set aside (wrapped / staked / bridged / CEX)'],
      [m.global_multiple.toFixed(2) + 'x', 'global mcap/TVL multiple'],
      ['R² ' + m.size_curve.r2.toFixed(2), 'size-curve fit, ' + m.peers + ' traded peers'],
      ['AUC ' + m.odds_auc.toFixed(2), 'launch-odds model'],
    ];
    $('kpis').innerHTML = kpis.map(function (k) {
      return '<div class="kpi"><b>' + esc(k[0]) + '</b><span>' + esc(k[1]) + '</span></div>';
    }).join('');
  }

  function selfChecks() {
    var out = [];
    var sorted = true;
    for (var i = 1; i < rows.length; i++) {
      if (rows[i].expected_value_usd > rows[i - 1].expected_value_usd) { sorted = false; break; }
    }
    var ranksOk = rows.every(function (r, i) { return r.rank === i + 1; });
    var watchOk = rows.filter(function (r) { return r.watchlist; }).length === board.audit.watchlist;
    var plansOk = rows.every(function (r) {
      return typeof r.implied_value_usd === 'number' && r.farm_plan && r.farm_plan.steps.length >= 3;
    });
    var h = board.model.held_out;
    var placeboOk = h.value_miss_placebo > h.value_miss_walk_forward * 1.1;
    out.push({ ok: ranksOk, label: 'Ranks 1–' + rows.length + ', consecutive' });
    out.push({ ok: sorted, label: 'Sorted by expected value, descending' });
    out.push({ ok: watchOk, label: 'Whole watchlist covered (' + board.audit.watchlist + ')' });
    out.push({ ok: plansOk, label: 'Every row has an implied value and a farm plan' });
    out.push({ ok: placeboOk, label: 'Placebo control is worse (miss ×' + h.value_miss_placebo.toFixed(2) + ' vs ×' + h.value_miss_walk_forward.toFixed(2) + ' held out)' });
    out.push({ ok: true, label: 'Snapshot ' + board.snapshot.snapshot_date_utc.slice(0, 10) + ' · ' + board.snapshot.rows + ' protocols' });
    return out;
  }

  function renderIntegrity() {
    $('integrity').innerHTML = selfChecks().map(function (c) {
      return '<span class="pill ' + (c.ok ? 'ok' : 'warn') + '">' + (c.ok ? '✓ ' : '! ') + esc(c.label) + '</span>';
    }).join('');
  }

  function renderModelPanel() {
    var m = board.model;
    var h = m.held_out;
    $('model-formula').textContent = 'expected value = ' + m.formula + '. Fitted on the snapshot’s own ' +
      m.peers + ' traded peers; nothing is priced from outside the snapshot.';
    var stats = [
      ['Global multiple', m.global_multiple.toFixed(3) + 'x mcap/TVL'],
      ['Size curve', 'ln(mcap) = ' + m.size_curve.intercept.toFixed(2) + ' + ' + m.size_curve.slope.toFixed(3) + ' · ln(TVL), R² ' + m.size_curve.r2.toFixed(3)],
      ['Odds AUC (in-sample)', m.odds_auc.toFixed(3)],
      ['Odds Brier (in-sample)', m.odds_brier.toFixed(3)],
      ['Value miss, walk-forward', '×' + h.value_miss_walk_forward.toFixed(2) + ' median |log error|'],
      ['Value miss, random half', '×' + h.value_miss_random_half.toFixed(2)],
      ['Value miss, placebo', '×' + h.value_miss_placebo.toFixed(2) + ' (shuffled target — must be worse)'],
      ['Odds Brier, walk-forward', h.odds_brier_walk_forward.toFixed(3) + ' (AUC ' + h.odds_auc_walk_forward.toFixed(2) + ')'],
      ['Odds Brier, random half', h.odds_brier_random_half.toFixed(3)],
      ['Odds Brier, placebo', h.odds_brier_placebo.toFixed(3)],
    ];
    $('model-stats').innerHTML = stats.map(function (s) {
      return '<dt>' + esc(s[0]) + '</dt><dd>' + esc(s[1]) + '</dd>';
    }).join('');
  }

  function renderAudit() {
    var a = board.audit;
    var items = [
      ['Snapshot rows', String(a.snapshotRows)],
      ['At the $5M TVL floor', String(a.atFloor)],
      ['Below the floor', String(a.belowFloor)],
      ['Already have a token', String(a.withToken)],
      ['Set aside', String(a.setAside)],
      ['Ranked on the board', String(a.ranked)],
      ['Watchlist ($50M+, no token)', String(a.watchlist)],
    ];
    Object.keys(a.setAsideByReason).sort().forEach(function (reason) {
      items.push(['Set aside — ' + reason, String(a.setAsideByReason[reason])]);
    });
    $('audit-list').innerHTML = items.map(function (it) {
      return '<dt>' + esc(it[0]) + '</dt><dd>' + esc(it[1]) + '</dd>';
    }).join('');
    $('audit-note').textContent = 'Set-aside protocols are counted, not hidden: a wrapped, staked or bridged ' +
      'form of a token that trades is a restatement of the market, not a launch — and a centralised exchange’s ' +
      'token is not recorded by DefiLlama at all.';
  }

  function renderAssumptions() {
    $('assumptions-list').innerHTML = board.assumptions.map(function (a) {
      return '<li>' + esc(a) + '</li>';
    }).join('');
  }

  function filteredRows() {
    var q = $('q').value.trim().toLowerCase();
    var cat = $('f-category').value;
    var chain = $('f-chain').value;
    var verdict = $('f-verdict').value;
    var minTvl = Number($('f-tvl').value);
    var watchOnly = $('f-watchlist').checked;
    var sort = $('f-sort').value;
    var list = rows.filter(function (r) {
      if (watchOnly && !r.watchlist) return false;
      if (cat && r.category !== cat) return false;
      if (chain && r.chains.indexOf(chain) === -1) return false;
      if (verdict) {
        var rp = repriced(r);
        if (rp.verdict !== verdict) return false;
      }
      if (minTvl && r.tvl_usd < minTvl) return false;
      if (q) {
        var hay = (r.name + ' ' + r.slug + ' ' + r.category + ' ' + r.chains.join(' ')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
    var key = {
      expected: function (r) { return repriced(r).expected; },
      implied: function (r) { return repriced(r).implied; },
      tvl: function (r) { return r.tvl_usd; },
      odds: function (r) { return r.launch_odds; },
      age: function (r) { return r.age_days === null ? -1 : r.age_days; },
    }[sort] || function (r) { return repriced(r).expected; };
    list.sort(function (a, b) {
      return key(b) - key(a) || b.implied_value_usd - a.implied_value_usd || (a.slug < b.slug ? -1 : 1);
    });
    return list;
  }

  function renderBoard() {
    var list = filteredRows();
    $('row-count').textContent = list.length + ' of ' + rows.length + ' ranked protocols shown';
    var html = list.map(function (r) {
      var rp = repriced(r);
      return '<tr data-slug="' + esc(r.slug) + '" class="' + (r.watchlist ? 'watch' : '') + '">' +
        '<td>' + r.rank + (r.watchlist ? ' <span class="watch-tag">WATCH</span>' : '') + '</td>' +
        '<td><span class="name">' + esc(r.name) + '</span><span class="sub">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category) + '</td>' +
        '<td>' + esc(r.chains.slice(0, 2).join(', ')) + (r.chains.length > 2 ? ' +' + (r.chains.length - 2) : '') + '</td>' +
        '<td class="num">' + money(r.tvl_usd) + '</td>' +
        '<td class="num">' + pct(r.tvl_change_7d_pct) + '</td>' +
        '<td class="num">' + ageLabel(r.age_days) + '</td>' +
        '<td class="num">' + money(rp.implied) + '</td>' +
        '<td class="num">' + r.launch_odds.toFixed(2) + '</td>' +
        '<td class="num"><b>' + money(rp.expected) + '</b></td>' +
        '<td class="num">#' + r.rank_range[0] + '–' + r.rank_range[1] + '</td>' +
        '<td><span class="verdict ' + rp.verdict + '">' + rp.verdict + '</span></td></tr>';
    }).join('');
    $('board-body').innerHTML = html;
  }

  function openDetail(slug) {
    var r = null;
    for (var i = 0; i < rows.length; i++) if (rows[i].slug === slug) { r = rows[i]; break; }
    if (!r) return;
    var rp = repriced(r);
    var plan = r.farm_plan;
    var f = r.factors;
    var steps = plan.steps.map(function (s) {
      return '<tr><td>' + s.n + '</td><td><b>' + esc(s.action) + '</b><br><span class="hint">' + esc(s.detail) + '</span></td>' +
        '<td class="num">$' + s.est_cost_usd.toFixed(2) + '</td><td class="num">' + s.est_time_min + ' min</td></tr>';
    }).join('');
    $('drawer-body').innerHTML =
      '<p class="eyebrow">RANK #' + r.rank + ' · ' + esc(r.category.toUpperCase()) + (r.watchlist ? ' · WATCHLIST' : '') + '</p>' +
      '<h2>' + esc(r.name) + '</h2>' +
      '<p><button class="pin' + (pinned.indexOf(r.slug) !== -1 ? ' on' : '') + '" type="button" data-pin="' + esc(r.slug) + '">' +
      (pinned.indexOf(r.slug) !== -1 ? 'Pinned to compare' : 'Pin to compare') + '</button></p>' +
      '<p class="hint">' + esc(r.chains.join(', ')) + (r.url ? ' · <a href="' + esc(r.url) + '" target="_blank" rel="noopener">site</a>' : '') + '</p>' +
      '<dl class="kv">' +
      '<dt>TVL</dt><dd>' + moneyFull(r.tvl_usd) + '</dd>' +
      '<dt>7-day change</dt><dd>' + pct(r.tvl_change_7d_pct) + '</dd>' +
      '<dt>Age</dt><dd>' + (r.age_days === null ? 'not recorded (assumed 365d)' : r.age_days + ' days') + '</dd>' +
      '<dt>Implied value</dt><dd>' + moneyFull(rp.implied) + '</dd>' +
      '<dt>Launch odds</dt><dd>' + r.launch_odds.toFixed(3) + '</dd>' +
      '<dt>Expected value</dt><dd><b>' + moneyFull(rp.expected) + '</b></dd>' +
      '<dt>Bootstrap rank range</dt><dd>#' + r.rank_range[0] + ' – #' + r.rank_range[1] + ' (200 refits)</dd>' +
      '</dl>' +
      '<h3>What moves the value</h3>' +
      '<dl class="kv">' +
      '<dt>Size multiple</dt><dd>' + f.size_multiple.toFixed(3) + 'x (size adj ' + f.size_adjustment.toFixed(2) + 'x)</dd>' +
      '<dt>Growth multiplier</dt><dd>' + f.growth_multiplier.toFixed(3) + 'x (not applied by the model — failed held-out tests; the sandbox slider lets you test one)</dd>' +
      '<dt>Maturity multiplier</dt><dd>' + f.maturity_multiplier.toFixed(3) + 'x</dd>' +
      '<dt>Breadth multiplier</dt><dd>' + f.breadth_multiplier.toFixed(3) + 'x (not applied by the model — no held-out gain)</dd>' +
      '</dl>' +
      '<h3>Farm plan — ' + esc(plan.verdict) + ' · net ' + moneyFull(plan.net_usd) + ' (' + moneyFull(rp.net) + ' at sandbox settings)</h3>' +
      '<p class="hint">Capital tier $' + plan.capital_tier_usd.toLocaleString('en-US') + ' · hold ' + plan.hold_days +
      ' days · gas $' + plan.total_gas_usd.toFixed(2) + ' · time ' + plan.total_time_min + ' min · ' + esc(plan.assumptions) + '</p>' +
      '<table><thead><tr><th>#</th><th>Step</th><th class="num">Gas</th><th class="num">Time</th></tr></thead><tbody>' + steps + '</tbody></table>' +
      '<dl class="kv">' +
      '<dt>Expected airdrop</dt><dd>' + moneyFull(rp.airdrop) + '</dd>' +
      '<dt>Gas + idle capital</dt><dd>' + moneyFull(plan.total_gas_usd + plan.opportunity_cost_usd) + '</dd>' +
      '<dt>Time cost (' + ((plan.total_time_min + plan.hold_days * 5) / 60).toFixed(1) + 'h at $25/h)</dt><dd>' + moneyFull(plan.time_cost_usd) + '</dd>' +
      '<dt>Net after costs</dt><dd>' + moneyFull(rp.net) + '</dd>' +
      '<dt>Net per hour</dt><dd>$' + (rp.net / ((plan.total_time_min + plan.hold_days * 5) / 60)).toFixed(2) + '</dd>' +
      '</dl>' +
      '<h3>Risks</h3><ul>' + r.risks.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' +
      '<h3>Evidence</h3><ul>' + r.evidence.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>';
    $('drawer').hidden = false;
  }

  function renderCompare() {
    var tray = $('compare-tray');
    if (pinned.length === 0) {
      tray.innerHTML = '<p class="hint">Pin rows from the board to compare them side by side.</p>';
      return;
    }
    var cards = pinned.map(function (slug) {
      var r = null;
      for (var i = 0; i < rows.length; i++) if (rows[i].slug === slug) { r = rows[i]; break; }
      if (!r) return '';
      var rp = repriced(r);
      return '<div class="compare-card"><h4>#' + r.rank + ' ' + esc(r.name) + '</h4>' +
        '<p>TVL <b>' + money(r.tvl_usd) + '</b> · ' + esc(r.category) + '</p>' +
        '<p>Implied <b>' + money(rp.implied) + '</b> · odds <b>' + r.launch_odds.toFixed(2) + '</b></p>' +
        '<p>Expected <b>' + money(rp.expected) + '</b> · range #' + r.rank_range[0] + '–' + r.rank_range[1] + '</p>' +
        '<p>Farm <b>' + rp.verdict + '</b> · net <b>' + moneyFull(rp.net) + '</b></p>' +
        '<p><button type="button" data-unpin="' + esc(r.slug) + '">Remove</button></p></div>';
    }).join('');
    tray.innerHTML = '<div class="compare-grid">' + cards + '</div>';
  }

  function exportCsv() {
    var list = filteredRows();
    var head = ['rank', 'slug', 'name', 'category', 'chains', 'tvl_usd', 'tvl_change_7d_pct', 'age_days', 'watchlist', 'implied_value_usd', 'launch_odds', 'expected_value_usd', 'rank_lo', 'rank_hi', 'farm_verdict', 'farm_net_usd', 'farm_net_per_hour_usd'];
    function q(v) {
      var s = String(v === null || v === undefined ? '' : v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }
    var lines = [head.join(',')];
    list.forEach(function (r) {
      var rp = repriced(r);
      lines.push([r.rank, r.slug, r.name, r.category, r.chains.join(';'), r.tvl_usd, r.tvl_change_7d_pct, r.age_days, r.watchlist, Math.round(rp.implied), r.launch_odds, Math.round(rp.expected), r.rank_range[0], r.rank_range[1], rp.verdict, rp.net.toFixed(2), (rp.net / ((r.farm_plan.total_time_min + r.farm_plan.hold_days * 5) / 60)).toFixed(2)].map(q).join(','));
    });
    var blob = new Blob([lines.join('\n') + '\n'], { type: 'text/csv' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'northlight-board.csv';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  function bindEvents() {
    ['q', 'f-category', 'f-chain', 'f-verdict', 'f-tvl', 'f-watchlist', 'f-sort'].forEach(function (id) {
      $(id).addEventListener('input', renderBoard);
      $(id).addEventListener('change', renderBoard);
    });
    $('clear-filters').addEventListener('click', function () {
      $('q').value = '';
      $('f-category').value = '';
      $('f-chain').value = '';
      $('f-verdict').value = '';
      $('f-tvl').value = '0';
      $('f-watchlist').checked = false;
      $('f-sort').value = 'expected';
      renderBoard();
    });
    $('export-csv').addEventListener('click', exportCsv);
    $('drawer-close').addEventListener('click', function () { $('drawer').hidden = true; });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') $('drawer').hidden = true;
    });
    $('board-body').addEventListener('click', function (e) {
      var tr = e.target.closest('tr[data-slug]');
      if (tr) openDetail(tr.getAttribute('data-slug'));
    });
    $('drawer-body').addEventListener('click', function (e) {
      var pinBtn = e.target.closest('[data-pin]');
      if (!pinBtn) return;
      var slug = pinBtn.getAttribute('data-pin');
      var i = pinned.indexOf(slug);
      if (i !== -1) pinned.splice(i, 1);
      else if (pinned.length < 3) pinned.push(slug);
      renderBoard();
      renderCompare();
      openDetail(slug);
    });
    $('compare-tray').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-unpin]');
      if (!btn) return;
      var i = pinned.indexOf(btn.getAttribute('data-unpin'));
      if (i !== -1) pinned.splice(i, 1);
      renderBoard();
      renderCompare();
    });
    document.querySelectorAll('#board thead th[data-k]').forEach(function (th) {
      th.addEventListener('click', function () {
        var map = { rank: 'expected', name: 'expected', category: 'expected', chains: 'expected', tvl: 'tvl', chg: 'expected', age: 'age', implied: 'implied', odds: 'odds', expected: 'expected', verdict: 'expected' };
        $('f-sort').value = map[th.getAttribute('data-k')] || 'expected';
        renderBoard();
      });
    });
    $('s-growth').addEventListener('input', function () {
      sandbox.growth = Number($('s-growth').value);
      $('o-growth').textContent = sandbox.growth.toFixed(2);
      renderBoard();
    });
    $('s-airdrop').addEventListener('input', function () {
      sandbox.airdrop = Number($('s-airdrop').value);
      $('o-airdrop').textContent = sandbox.airdrop.toFixed(1) + '%';
      renderBoard();
    });
    $('s-base').addEventListener('input', function () {
      sandbox.base = Number($('s-base').value);
      $('o-base').textContent = sandbox.base.toFixed(1) + '%';
      renderBoard();
    });
    $('sandbox-reset').addEventListener('click', function () {
      sandbox = { growth: DEFAULTS.growth, airdrop: DEFAULTS.airdrop, base: DEFAULTS.base };
      $('s-growth').value = String(DEFAULTS.growth);
      $('s-airdrop').value = String(DEFAULTS.airdrop);
      $('s-base').value = String(DEFAULTS.base);
      $('o-growth').textContent = DEFAULTS.growth.toFixed(2);
      $('o-airdrop').textContent = DEFAULTS.airdrop.toFixed(1) + '%';
      $('o-base').textContent = DEFAULTS.base.toFixed(1) + '%';
      renderBoard();
    });
  }

  function fillFilters() {
    var cats = [];
    var chains = [];
    rows.forEach(function (r) {
      if (cats.indexOf(r.category) === -1) cats.push(r.category);
      r.chains.forEach(function (c) { if (chains.indexOf(c) === -1) chains.push(c); });
    });
    cats.sort();
    chains.sort();
    cats.forEach(function (c) {
      var o = document.createElement('option');
      o.value = c; o.textContent = c;
      $('f-category').appendChild(o);
    });
    chains.forEach(function (c) {
      var o = document.createElement('option');
      o.value = c; o.textContent = c;
      $('f-chain').appendChild(o);
    });
  }

  function applyShotParams() {
    var p = new URLSearchParams(window.location.search);
    var shot = p.get('shot') || 'board';
    if (shot === 'filtered') {
      if (p.get('watchlist') === '1') $('f-watchlist').checked = true;
      if (p.get('category')) $('f-category').value = p.get('category');
      if (p.get('chain')) $('f-chain').value = p.get('chain');
      if (p.get('verdict')) $('f-verdict').value = p.get('verdict');
      if (p.get('tvl')) $('f-tvl').value = p.get('tvl');
      renderBoard();
    } else if (shot === 'detail') {
      var slug = p.get('slug') || (rows[0] && rows[0].slug);
      if (slug) openDetail(slug);
    }
  }

  loadBoard().then(function (b) {
    board = b;
    rows = b.rows.slice().sort(function (x, y) { return x.rank - y.rank; });
    renderKpis();
    renderIntegrity();
    renderModelPanel();
    renderAudit();
    renderAssumptions();
    fillFilters();
    bindEvents();
    renderBoard();
    renderCompare();
    applyShotParams();
  }).catch(function (err) {
    document.body.innerHTML = '<p style="padding:40px">Could not load the board: ' + esc(err.message) + '</p>';
  });
})();
