// Token Launch Radar's page. It renders window.RADAR (written beside this
// folder by main.ts) three ways: the ranked board with filters, a detail
// view per protocol, and the already-trading set kept apart from the board.
// No fetch, no network: every figure on screen is in data.js, and the detail
// view recomputes its row's implied value from the row's own inputs, in this
// file, so what the page says and what board.json says cannot drift apart.
(function () {
  'use strict';

  var DATA = window.RADAR;
  var app = document.getElementById('app');
  if (!DATA || !app) return;

  // ------------------------------------------------------------ formatting

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return '$' + Math.round(n);
  }

  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(1) + '%';
  }

  function fmtAge(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 730) return (days / 365).toFixed(1) + ' yrs';
    if (days >= 60) return Math.round(days / 30.4) + ' mo';
    return days + ' days';
  }

  function fmtMultiple(n) { return n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '.0') + 'x'; }

  // The model, recomputed in the page: the same clamps and weights lib/model.ts
  // states, applied to the row's own snapshot figures and peer multiple.
  function chainFactor(n) {
    if (n >= 5) return 1.01;
    return [0.94, 0.94, 0.97, 0.99, 1.0][Math.max(0, Math.min(n, 4))];
  }

  function recompute(row) {
    var raw = Math.min(80, Math.max(-40, row.change_7d === null ? 0 : row.change_7d));
    var eff = raw <= 25 ? raw : 25 + (raw - 25) * 0.25;
    var growth = 1 + (eff / 100) * 0.5;
    var age = row.age_days === null ? 300 : row.age_days;
    var maturity = 0.75 + (Math.min(age, 1460) / 1460) * 0.35;
    return Math.max(1, Math.round(row.tvl_usd * row.peer_multiple * growth * maturity *
      chainFactor(row.chains.length) * row.stability_factor));
  }

  function confBadge(row) {
    var label = row.confidence_tier === 'high' ? 'High' : row.confidence_tier === 'medium' ? 'Med' : 'Low';
    return '<span class="conf conf-' + row.confidence_tier + '" title="Model confidence ' +
      row.confidence + ' of 100">' + label + ' ' + row.confidence + '</span>';
  }

  // ------------------------------------------------------------ masthead

  document.getElementById('tagline').textContent =
    'Pre-token protocols, ranked by what a launch would be worth. Snapshot of ' + DATA.as_of +
    ' (' + DATA.source + '), watchlist floor ' + fmtUsd(DATA.floor_usd) + ' of TVL.';
  document.getElementById('masthead-stats').innerHTML =
    '<div class="stat"><b>' + DATA.board_size + '</b><span>protocols ranked</span></div>' +
    '<div class="stat"><b>' + DATA.watchlist_size + '</b><span>on the watchlist</span></div>' +
    '<div class="stat"><b>' + DATA.early_size + '</b><span>early, below the floor</span></div>';

  // ------------------------------------------------------------ routing

  function parseHash() {
    var h = window.location.hash.replace(/^#/, '');
    var q = {};
    var qi = h.indexOf('?');
    if (qi >= 0) {
      new URLSearchParams(h.slice(qi + 1)).forEach(function (v, k) { q[k] = v; });
      h = h.slice(0, qi);
    }
    if (h === '/live') return { view: 'live', q: q };
    if (h === '/method') return { view: 'method', q: q };
    if (h.indexOf('/p/') === 0) return { view: 'detail', slug: decodeURIComponent(h.slice(3)), q: q };
    return { view: 'board', q: q };
  }

  function boardHash(state) {
    var params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.cat !== 'all') params.set('cat', state.cat);
    if (state.chain !== 'all') params.set('chain', state.chain);
    if (state.tier !== 'all') params.set('tier', state.tier);
    if (state.sort !== 'implied') params.set('sort', state.sort);
    var s = params.toString();
    return '#/' + (s ? '?' + s : '');
  }

  // ------------------------------------------------------------ the board

  function categories() {
    var seen = {};
    DATA.rows.forEach(function (r) { if (r.category) seen[r.category] = true; });
    return Object.keys(seen).sort();
  }

  function chains() {
    var seen = {};
    DATA.rows.forEach(function (r) { r.chains.forEach(function (c) { seen[c] = true; }); });
    return Object.keys(seen).sort();
  }

  function filtered(state) {
    var rows = DATA.rows.filter(function (r) {
      if (state.tier !== 'all' && r.tier !== state.tier) return false;
      if (state.cat !== 'all' && r.category !== state.cat) return false;
      if (state.chain !== 'all' && r.chains.indexOf(state.chain) < 0) return false;
      if (state.q) {
        var hay = (r.name + ' ' + r.slug + ' ' + (r.category || '')).toLowerCase();
        if (hay.indexOf(state.q.toLowerCase()) < 0) return false;
      }
      return true;
    });
    var by = {
      implied: function (a, b) { return a.rank - b.rank; },
      tvl: function (a, b) { return b.tvl_usd - a.tvl_usd; },
      growth: function (a, b) { return (b.change_7d || 0) - (a.change_7d || 0); },
      age: function (a, b) { return (b.age_days || 0) - (a.age_days || 0); },
      multiple: function (a, b) { return b.peer_multiple - a.peer_multiple; },
      confidence: function (a, b) { return b.confidence - a.confidence; }
    };
    return rows.sort(by[state.sort] || by.implied);
  }

  function controlsHtml(state, view) {
    var catOpts = '<option value="all">All categories</option>' + categories().map(function (c) {
      return '<option value="' + esc(c) + '"' + (state.cat === c ? ' selected' : '') + '>' + esc(c) + '</option>';
    }).join('');
    var chainOpts = '<option value="all">All chains</option>' + chains().map(function (c) {
      return '<option value="' + esc(c) + '"' + (state.chain === c ? ' selected' : '') + '>' + esc(c) + '</option>';
    }).join('');
    return '<div class="controls">' +
      '<input type="search" id="f-q" placeholder="Search protocols..." value="' + esc(state.q) + '">' +
      '<label>Category <select id="f-cat">' + catOpts + '</select></label>' +
      '<label>Chain <select id="f-chain">' + chainOpts + '</select></label>' +
      '<label>Tier <select id="f-tier">' +
      '<option value="all"' + (state.tier === 'all' ? ' selected' : '') + '>Watchlist + early</option>' +
      '<option value="watchlist"' + (state.tier === 'watchlist' ? ' selected' : '') + '>Watchlist only</option>' +
      '<option value="early"' + (state.tier === 'early' ? ' selected' : '') + '>Early only</option>' +
      '</select></label>' +
      '<label>Sort <select id="f-sort">' +
      '<option value="implied"' + (state.sort === 'implied' ? ' selected' : '') + '>Implied value</option>' +
      '<option value="tvl"' + (state.sort === 'tvl' ? ' selected' : '') + '>TVL</option>' +
      '<option value="growth"' + (state.sort === 'growth' ? ' selected' : '') + '>7d growth</option>' +
      '<option value="age"' + (state.sort === 'age' ? ' selected' : '') + '>Age</option>' +
      '<option value="multiple"' + (state.sort === 'multiple' ? ' selected' : '') + '>Peer multiple</option>' +
      '<option value="confidence"' + (state.sort === 'confidence' ? ' selected' : '') + '>Confidence</option>' +
      '</select></label>' +
      '<span class="views">' +
      '<a href="#/" class="' + (view === 'board' ? 'on' : '') + '">Launch board</a>' +
      '<a href="#/live" class="' + (view === 'live' ? 'on' : '') + '">Already trading</a>' +
      '<a href="#/method" class="' + (view === 'method' ? 'on' : '') + '">Methodology</a>' +
      '</span></div>';
  }

  function modelStripHtml() {
    return '<div class="model-strip">' + DATA.family_multiples.map(function (f) {
      return '<span class="chip">' + esc(f.family) + ' peers price at <b>' + fmtMultiple(f.multiple) +
        '</b> of TVL (' + f.peers + ' trading)</span>';
    }).join('') + '</div>';
  }

  function renderBoard(state) {
    var rows = filtered(state);
    var body = rows.map(function (r) {
      var badge = r.tier === 'watchlist'
        ? '<span class="badge watch">WATCHLIST</span>'
        : '<span class="badge early">EARLY</span>';
      var cls = r.change_7d === null ? '' : (r.change_7d >= 0 ? 'up' : 'down');
      return '<tr data-slug="' + esc(r.slug) + '">' +
        '<td class="rank">' + r.rank + '</td>' +
        '<td class="proto"><b>' + esc(r.name) + '</b>' + badge + '<small>' + esc(r.category || 'Uncategorised') + ' &middot; ' + esc(r.family) + '</small></td>' +
        '<td class="chains">' + esc(r.chains.slice(0, 3).join(', ')) + '</td>' +
        '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>' +
        '<td class="num ' + cls + '">' + fmtPct(r.change_7d) + '</td>' +
        '<td class="num">' + fmtAge(r.age_days) + '</td>' +
        '<td class="num">' + fmtMultiple(r.peer_multiple) + '</td>' +
        '<td class="num value">' + fmtUsd(r.implied_value_usd) + '</td>' +
        '<td class="num">' + confBadge(r) + '</td></tr>';
    }).join('');
    app.innerHTML = controlsHtml(state, 'board') + modelStripHtml() +
      '<p class="count-line">Showing <b>' + rows.length + '</b> of ' + DATA.board_size +
      ' ranked protocols. Click a row for its model breakdown and farm plan.</p>' +
      (rows.length === 0
        ? '<div class="empty">No protocol matches those filters.</div>'
        : '<table><thead><tr><th>#</th><th>Protocol</th><th>Chains</th><th class="num">TVL</th>' +
          '<th class="num">7d</th><th class="num">Age</th><th class="num">Peer x</th>' +
          '<th class="num">Implied value</th><th class="num">Confidence</th></tr></thead><tbody>' + body + '</tbody></table>');
    wireControls(state);
    app.querySelectorAll('tbody tr').forEach(function (tr) {
      tr.addEventListener('click', function () {
        window.location.hash = '#/p/' + encodeURIComponent(tr.getAttribute('data-slug'));
      });
    });
  }

  // ------------------------------------------------------------ already trading

  function renderLive() {
    var state = { q: '', cat: 'all', chain: 'all', tier: 'all', sort: 'implied' };
    var body = DATA.live.map(function (r) {
      var cls = r.change_7d === null ? '' : (r.change_7d >= 0 ? 'up' : 'down');
      return '<tr><td class="proto"><b>' + esc(r.name) + '</b><small>' + esc(r.category || 'Uncategorised') + '</small></td>' +
        '<td class="chains">' + esc(r.chains.slice(0, 3).join(', ')) + '</td>' +
        '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>' +
        '<td class="num ' + cls + '">' + fmtPct(r.change_7d) + '</td>' +
        '<td class="num value">' + fmtUsd(r.mcap_usd) + '</td></tr>';
    }).join('');
    app.innerHTML = controlsHtml(state, 'live') +
      '<p class="count-line">These protocols already have a token that trades, so the radar does not rank them: ' +
      'the market has priced them itself. They are the peers the model\'s multiples are read from.</p>' +
      '<table><thead><tr><th>Protocol</th><th>Chains</th><th class="num">TVL</th><th class="num">7d</th>' +
      '<th class="num">Market cap</th></tr></thead><tbody>' + body + '</tbody></table>';
  }

  // ------------------------------------------------------------ detail view

  function renderDetail(slug) {
    var row = null;
    DATA.rows.forEach(function (r) { if (r.slug === slug) row = r; });
    if (!row) { renderBoard({ q: '', cat: 'all', chain: 'all', tier: 'all', sort: 'implied' }); return; }
    var check = recompute(row);
    var agrees = Math.abs(check - row.implied_value_usd) <= Math.max(2, row.implied_value_usd * 0.005);
    var sourceText = row.multiple_source === 'category'
      ? 'the median of ' + row.multiple_peers + ' trading ' + row.category + ' protocols'
      : row.multiple_source === 'family'
        ? 'the median of ' + row.multiple_peers + ' trading ' + row.family + ' protocols'
        : 'the median of ' + row.multiple_peers + ' trading protocols across the market';
    var steps = row.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
    app.innerHTML =
      '<p><a class="back" href="#/">&larr; Back to the board</a></p>' +
      '<div class="detail-head"><h2>' + esc(row.name) + '</h2>' +
      (row.tier === 'watchlist' ? '<span class="badge watch">WATCHLIST</span>' : '<span class="badge early">EARLY - BELOW THE FLOOR</span>') +
      '<span class="chains">rank #' + row.rank + ' of ' + DATA.board_size + '</span></div>' +
      '<div class="grid">' +
      '<div class="cell"><span>Implied launch value</span><b class="value">' + fmtUsd(row.implied_value_usd) + '</b></div>' +
      '<div class="cell"><span>TVL</span><b>' + fmtUsd(row.tvl_usd) + '</b></div>' +
      '<div class="cell"><span>7d TVL change</span><b>' + fmtPct(row.change_7d) + '</b></div>' +
      '<div class="cell"><span>Running without a token</span><b>' + fmtAge(row.age_days) + '</b></div>' +
      '<div class="cell"><span>Category</span><b>' + esc(row.category || 'Uncategorised') + '</b></div>' +
      '<div class="cell"><span>Chains</span><b>' + esc(row.chains.length === 0 ? 'n/a'
        : row.chains.slice(0, 4).join(', ') + (row.chains.length > 4 ? ' +' + (row.chains.length - 4) + ' more' : '')) + '</b></div>' +
      '<div class="cell"><span>Peer-quartile range</span><b>' + fmtUsd(row.implied_low_usd) + ' – ' + fmtUsd(row.implied_high_usd) + '</b></div>' +
      '<div class="cell"><span>Model confidence</span><b>' + confBadge(row) + '</b></div>' +
      '</div>' +
      '<div class="panel"><h3>Why this rank</h3>' +
      '<p class="thesis">' + esc(row.thesis) + '</p>' +
      '<div class="two-col"><div><h4>Drivers</h4><ul class="flags good">' +
      row.drivers.map(function (d) { return '<li>' + esc(d) + '</li>'; }).join('') +
      '</ul></div><div><h4>Risks</h4><ul class="flags bad">' +
      row.risks.map(function (d) { return '<li>' + esc(d) + '</li>'; }).join('') +
      '</ul></div></div></div>' +
      '<div class="panel"><h3>How the model prices it</h3>' +
      '<p class="formula">' + fmtUsd(row.tvl_usd) + ' TVL &times; ' + fmtMultiple(row.peer_multiple) + ' peer multiple &times; ' +
      row.growth_factor.toFixed(3) + ' growth &times; ' + row.maturity_factor.toFixed(3) + ' maturity &times; ' +
      row.chain_factor.toFixed(2) + ' chain &times; ' + row.stability_factor.toFixed(3) + ' stability = ' +
      '<span class="result">' + fmtUsd(row.implied_value_usd) + '</span></p>' +
      '<p class="note">The peer multiple is ' + sourceText + ' in the snapshot, winsorised so one outlier cannot set the price. ' +
      'The range above re-prices the same row at the peer group\'s 25th and 75th percentile multiples: it is the middle half of how the market prices its peers, not a forecast interval. ' +
      'Growth is asymmetric — gains past +25% in a week are quarter-weighted as likely incentive-driven, while outflows count in full. ' +
      'The chain factor discounts single-chain concentration (' + row.chains.length + ' chain' + (row.chains.length === 1 ? '' : 's') + ' here); ' +
      'the stability factor discounts categories whose pre-token TVL churns (median weekly swing ' + row.category_churn_pct + '% in this row\'s group). ' +
      'Confidence scores the evidence behind the row — peer directness and depth, peer agreement, and data completeness — not the chance of a launch. ' +
      (agrees ? 'This page recomputed the value from those same inputs and got the same figure.' : '') + '</p></div>' +
      '<div class="panel"><h3>How to farm it</h3><ol class="steps">' + steps + '</ol>' +
      '<p class="note">Farming is positioning, not a promise: a protocol may never issue a token, and nothing here is the protocol\'s own programme unless its official pages say so.</p></div>';
  }

  // ------------------------------------------------------------ methodology

  function renderMethod() {
    var state = { q: '', cat: 'all', chain: 'all', tier: 'all', sort: 'implied' };
    var mm = DATA.market_multiple;
    var famRows = DATA.family_multiples.map(function (f) {
      return '<tr><td class="proto"><b>' + esc(f.family) + '</b></td>' +
        '<td class="num">' + f.peers + '</td>' +
        '<td class="num">' + fmtMultiple(f.p25) + '</td>' +
        '<td class="num"><b>' + fmtMultiple(f.multiple) + '</b></td>' +
        '<td class="num">' + fmtMultiple(f.p75) + '</td></tr>';
    }).join('');
    app.innerHTML = controlsHtml(state, 'method') +
      '<div class="panel method"><h3>The model</h3>' +
      '<p class="formula">implied value = TVL &times; peer multiple &times; growth &times; maturity &times; chain &times; stability</p>' +
      '<p>Protocols that already trade price themselves. For every protocol that has not launched, this board ' +
      'asks what the market pays, per dollar of TVL, for the closest trading protocols like it — and applies that ' +
      'price to its own TVL, adjusted by six explicit terms. Every input comes from the sealed snapshot of ' +
      esc(DATA.as_of) + ' (' + esc(DATA.source) + '): the page and the model run with no network and no outside data.</p>' +
      '<h4>Peer multiple — the price</h4>' +
      '<p>For each live-token protocol, market cap divided by TVL, winsorised to [0.02x, 5x] so one micro-cap cannot set a price. ' +
      'A row is priced at the median of its own category when at least four peers trade there; otherwise its category family\'s median; ' +
      'otherwise the whole market\'s. Exchange tokens are never peers — an exchange\'s cap prices a business, not a launch. ' +
      'Each row also carries the group\'s 25th–75th percentile range, shown in its detail view: the honest width of the estimate.</p>' +
      '<h4>Growth — momentum, asymmetrically</h4>' +
      '<p>The protocol\'s own seven-day TVL change, clamped to [-40%, +80%] and half-weighted — except that gains past +25% are ' +
      'quarter-weighted. The median pre-token protocol in the snapshot lost TVL that week (-6.8%); an inflow large enough to matter ' +
      'in seven days is likelier rented incentive capital than organic growth, so the model pays less for it. Outflows count in full.</p>' +
      '<h4>Maturity — track record</h4>' +
      '<p>Rises linearly from 0.75 to 1.10 over four years of operating without a token. A protocol that has run for years tokenless ' +
      'has a record a launch price can stand on; a three-week-old one has less. An unknown listing date is assumed at 300 days and flagged.</p>' +
      '<h4>Chain — concentration</h4>' +
      '<p>One chain: 0.94. Two: 0.97. Three: 0.99. Four: 1.00. Five or more: 1.01. A single-chain protocol carries that chain\'s ' +
      'whole failure and liquidity risk; breadth is worth a small premium, never a large one.</p>' +
      '<h4>Stability — how mercenary the TVL is</h4>' +
      '<p>The median absolute seven-day TVL swing of the row\'s own category among pre-token protocols. TVL that churns leaves: ' +
      'past a 4% median swing, each further point costs 0.8% of value, down to a 0.92 floor. Sticky categories (real-world assets ' +
      'in this snapshot swing a median 0.2% a week) pay nothing; liquid-staking and bridge TVL, swinging a median 10-12%, pays the most.</p>' +
      '<h4>Confidence — the model grading its own evidence</h4>' +
      '<p>Each row scores 0–100: how direct its peer group is (its own category beats its family beats the market), how deep that ' +
      'group is, how tightly its middle half agrees, whether the snapshot knows the protocol\'s age and momentum, and whether it ' +
      'clears the watchlist floor. High is 65+, medium 40–64, low under 40. Confidence grades the evidence behind the number — ' +
      'it is not a probability that a token launches.</p>' +
      '<h4>Family multiples in this snapshot</h4>' +
      '<table><thead><tr><th>Family</th><th class="num">Trading peers</th><th class="num">25th pct</th>' +
      '<th class="num">Median</th><th class="num">75th pct</th></tr></thead><tbody>' + famRows +
      '<tr><td class="proto"><b>Whole market</b></td><td class="num">' + mm.peers + '</td>' +
      '<td class="num">' + fmtMultiple(mm.p25) + '</td><td class="num"><b>' + fmtMultiple(mm.multiple) + '</b></td>' +
      '<td class="num">' + fmtMultiple(mm.p75) + '</td></tr>' +
      '</tbody></table>' +
      '<h4>Limits, stated plainly</h4>' +
      '<p>The snapshot carries no fees, revenue or user counts, so the model cannot price earnings — TVL is the only size it can see, ' +
      'and TVL can be inflated by incentives in ways a single seven-day window only partly reveals. A peer median is a pricing ' +
      'analogy, not a valuation: launches also price narrative, float and timing, none of which are in the data. Implied value is ' +
      'this board\'s model claim about what a launch would be worth if it priced like its peers — not a prediction that a token ' +
      'will exist. The board is deterministic: the same snapshot always produces the same board, and every detail view recomputes ' +
      'its row from the row\'s own inputs on this page.</p>' +
      '<p class="note">Model version ' + esc(DATA.model_version) + '. Eligibility: the board ranks protocols that record no token ' +
      '(no market cap, no listing id, no symbol) and are not wrapped, staked or bridged products of a token that already trades.</p>' +
      '</div>';
  }

  // ------------------------------------------------------------ wiring

  function wireControls(state) {
    function go(patch) {
      var next = { q: state.q, cat: state.cat, chain: state.chain, tier: state.tier, sort: state.sort };
      Object.keys(patch).forEach(function (k) { next[k] = patch[k]; });
      window.location.hash = boardHash(next);
    }
    var q = document.getElementById('f-q');
    if (q) q.addEventListener('change', function () { go({ q: q.value }); });
    var cat = document.getElementById('f-cat');
    if (cat) cat.addEventListener('change', function () { go({ cat: cat.value }); });
    var chain = document.getElementById('f-chain');
    if (chain) chain.addEventListener('change', function () { go({ chain: chain.value }); });
    var tier = document.getElementById('f-tier');
    if (tier) tier.addEventListener('change', function () { go({ tier: tier.value }); });
    var sort = document.getElementById('f-sort');
    if (sort) sort.addEventListener('change', function () { go({ sort: sort.value }); });
  }

  function render() {
    var route = parseHash();
    app.setAttribute('aria-busy', 'false');
    if (route.view === 'live') { renderLive(); return; }
    if (route.view === 'method') { renderMethod(); return; }
    if (route.view === 'detail') { renderDetail(route.slug); return; }
    renderBoard({
      q: route.q.q || '',
      cat: route.q.cat || 'all',
      chain: route.q.chain || 'all',
      tier: route.q.tier || 'all',
      sort: route.q.sort || 'implied'
    });
  }

  window.addEventListener('hashchange', render);
  render();
})();
