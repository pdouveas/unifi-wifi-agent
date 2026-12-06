/* Wi-Fi Agent dashboard */
const $ = (s) => document.querySelector(s);
const BAND = { ng: '2.4 GHz', na: '5 GHz', '6e': '6 GHz' };
const STATUS_TEXT = {
  pending: 'Waiting', approved: 'Approved', applying: 'Applying', verifying: 'Measuring', kept: 'Kept',
  rolled_back: 'Rolled back', rejected: 'Rejected', expired: 'Expired', superseded: 'Replaced', failed: 'Failed',
};
const state = { ap: 'all', band: 'na', hours: 24, nbBand: 'na', charts: {}, canAct: false };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (v, d = 0) => (v == null ? '–' : Number(v).toFixed(d));
const when = (ts) => (ts ? new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–');
const ago = (ts) => {
  if (!ts) return 'never';
  // measure against the NAS's clock, so a clock difference between NAS and this device doesn't matter
  const s = Math.max(0, Math.round((Date.now() + (state.clockSkew || 0) - ts) / 1000));
  if (s < 5) return 'just now';
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};

async function api(path, opts) {
  // the custom header proves the request comes from this dashboard (cross-site pages can't send it)
  const res = await fetch(path, { ...opts, headers: { 'X-Wifi-Agent': '1', ...(opts?.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove('show'), 3500);
}

const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();

/* ---------- status ---------- */
async function loadStatus() {
  const s = await api('/api/status');
  if (s.serverTime) state.clockSkew = s.serverTime - Date.now();
  $('#version').textContent = s.version ? 'v' + s.version : '';
  const chip = (cls, text) => `<span class="chip"><i class="dot ${cls}"></i>${esc(text)}</span>`;
  const chips = [];
  chips.push(s.controller.error ? chip('bad', 'Controller error') : chip('good', s.mock ? 'Mock controller' : 'Controller connected'));
  chips.push(chip(s.ai ? 'good' : 'warn', s.ai ? `AI: ${s.ai}` : 'AI off (rules only)'));
  const d = s.notify.discord;
  const dText = d === 'disabled' ? 'Discord off' : d.startsWith('connected') ? 'Discord connected' : d.startsWith('error') ? 'Discord error' : 'Discord connecting';
  chips.push(chip(d.startsWith('connected') ? 'good' : d === 'disabled' ? '' : d.startsWith('error') ? 'bad' : 'warn', dText));
  chips.push(chip(s.autonomy === 'monitor' ? '' : 'good', { approve: 'Approve-first', auto: 'Automatic', monitor: 'Monitor only' }[s.autonomy]));
  $('#chips').innerHTML = chips.join('');

  const probs = [];
  const reBtn = s.actionsEnabled ? ' <button class="btn small" data-reconnect>↻ Reconnect</button>' : '';
  if (s.controller.error) probs.push(`<div class="problem bad"><b>Cannot read the UniFi controller:</b> ${esc(s.controller.error)}${reBtn}</div>`);
  if (d.startsWith('error')) probs.push(`<div class="problem bad"><b>Discord:</b> ${esc(d.slice(7))}${reBtn}</div>`);
  for (const p of s.problems.filter((p) => !/rules-only|Discord disabled/.test(p))) probs.push(`<div class="problem">${esc(p)}</div>`);
  $('#problems').innerHTML = probs.join('');
  const could = state.canAct;
  state.canAct = s.actionsEnabled;
  $('#analyzeBtn').hidden = !s.actionsEnabled;
  $('#reconnectBtn').hidden = !s.actionsEnabled;
  document.body.classList.toggle('view-only', !s.actionsEnabled);
  if (could !== state.canAct) loadProposals();

  if (s.lastAnalysis) {
    const h = s.lastAnalysis.health;
    $('#summary').classList.remove('muted');
    $('#summary').innerHTML = `${h ? `<span class="health ${h}">${h[0].toUpperCase() + h.slice(1)}</span>` : ''}${esc(s.lastAnalysis.summary)}`;
    $('#summaryTime').textContent = `${s.lastAnalysis.source === 'ai' ? 'Claude' : 'Rule engine'} · ${ago(s.lastAnalysis.ts)}`;
    const la = s.lastAnalysis;
    const parts = [];
    parts.push(`<p class="outcome">${la.created.length} new · ${la.unchanged.length} still waiting for you · ${la.dropped.length} blocked</p>`);
    if (la.dropped.length) {
      parts.push(`<details class="blocked" open><summary>Blocked by safety rules (${la.dropped.length})</summary><ul>${la.dropped.map((d) =>
        `<li><b>${esc(d.title)}</b><br><span class="muted">${esc(d.problem)}</span></li>`).join('')}</ul></details>`);
    }
    $('#analysisDetail').innerHTML = parts.join('');
  }
  $('#schedule').innerHTML = `
    <dt>Analysis runs</dt><dd>${esc(s.analyzeAt.join(', '))} daily</dd>
    <dt>Changes applied</dt><dd>${esc(s.maintenanceWindow)} ${s.inWindow ? '<span class="tag">now</span>' : ''}</dd>
    <dt>Next window</dt><dd>${when(s.nextWindow)}</dd>
    <dt>Last data</dt><dd>${ago(s.lastCollect)}</dd>
    <dt>Controller cert</dt><dd>${s.mock ? 'n/a (mock)' : s.certFingerprint ? `pinned <span class="tag" title="${esc(s.certFingerprint)}">${esc(s.certFingerprint.slice(0, 11))}…${esc(s.certFingerprint.slice(-5))}</span>` : 'not connected yet'}</dd>
    <dt>Applied changes</dt><dd>${(s.counts.kept || 0) + (s.counts.verifying || 0)} kept · ${s.counts.rolled_back || 0} rolled back</dd>`;
}

/* ---------- proposals ---------- */
function proposalCard(p) {
  const btns = !state.canAct ? '<span class="muted small">View-only: set WEB_PASSWORD to decide here, or use Discord.</span>'
    : p.status === 'pending'
    ? `<button class="btn good" data-act="approve" data-id="${p.id}">✓ Approve</button>
       <button class="btn bad" data-act="reject" data-id="${p.id}">✕ Reject</button>
       <button class="btn" data-act="apply_now" data-id="${p.id}">⚡ Apply now</button>`
    : `<button class="btn" data-act="apply_now" data-id="${p.id}">⚡ Apply now</button>
       <button class="btn bad" data-act="reject" data-id="${p.id}">Cancel</button>`;
  return `<article class="proposal" style="${p.status === 'approved' ? 'border-left-color: var(--accent)' : ''}">
    <div class="title">#${p.id} ${esc(p.title)}</div>
    <p><b>Why:</b> ${esc(p.reason)}</p>
    ${p.expected ? `<p><b>Expected:</b> ${esc(p.expected)}</p>` : ''}
    <div class="meta">${p.source === 'ai' ? 'Claude' : 'Rule engine'} · confidence ${esc(p.confidence || '?')} · ${ago(p.created_at)}
      ${p.status === 'approved' ? ' · <b>approved, will apply in the maintenance window</b>' : ''}</div>
    <div class="actions">${btns}</div>
  </article>`;
}

async function loadProposals() {
  const list = await api('/api/proposals?limit=100');
  const open = list.filter((p) => ['pending', 'approved'].includes(p.status));
  $('#pendingCount').textContent = open.length;
  $('#pending').innerHTML = open.length ? open.map(proposalCard).join('') : '<div class="empty">Nothing to decide right now. 👌</div>';

  const rows = list.filter((p) => !['pending', 'superseded'].includes(p.status)).slice(0, 40);
  $('#history tbody').innerHTML = rows.length ? rows.map((p) => {
    const r = p.result || {};
    let res = '–';
    if (r.better?.length) res = `<span style="color:var(--good)">${esc(r.better.join(', '))}</span>`;
    else if (r.worse?.length) res = `<span style="color:var(--bad)">${esc(r.worse.join(', '))}</span>`;
    else if (r.verdict === 'neutral') res = 'No measurable change';
    else if (r.verdict === 'inconclusive') res = `<span title="${esc((r.unclear || []).join(', '))}">Inconclusive: within the normal day-to-day swing</span>`;
    else if (r.error) res = esc(r.error);
    else if (r.note) res = esc(r.note);
    const undo = state.canAct && ['verifying', 'kept'].includes(p.status) ? `<button class="btn small" data-act="rollback" data-id="${p.id}">Undo</button>` : '';
    return `<tr><td class="num">${p.id}</td><td>${when(p.applied_at || p.decided_at || p.created_at)}</td>
      <td>${esc(p.title)}</td><td><span class="status s-${p.status}">${STATUS_TEXT[p.status] || p.status}</span></td><td>${res}</td><td>${undo}</td></tr>`;
  }).join('') : '<tr><td colspan="6" class="muted">No changes yet.</td></tr>';
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const act = b.dataset.act;
  if (act === 'rollback' && !confirm('Restore the previous settings? Clients on that radio will reconnect briefly.')) return;
  if (act === 'apply_now' && !confirm('Apply this change right now? Clients on that radio will disconnect for a few seconds.')) return;
  b.disabled = true;
  try {
    await api(`/api/proposals/${b.dataset.id}/${act}`, { method: 'POST' });
    toast({ approve: 'Approved: it will be applied in the maintenance window', reject: 'Rejected', apply_now: 'Applying now…', rollback: 'Rolled back' }[act]);
    setTimeout(refreshAll, 600);
  } catch (err) {
    toast(err.message);
    b.disabled = false;
  }
});

/* ---------- access points ---------- */
async function loadAps() {
  const aps = await api('/api/aps');
  const sel = $('#apSel');
  const want = ['<option value="all">All APs</option>', ...aps.map((a) => `<option value="${esc(a.mac)}">${esc(a.name)}</option>`)].join('');
  if (sel.dataset.sig !== want) { sel.innerHTML = want; sel.value = state.ap; sel.dataset.sig = want; }

  $('#aps').innerHTML = aps.map((ap) => {
    const online = ap.state === 1;
    const radios = ap.radios.map((r) => {
      const self = r.cu_self ?? 0;
      const other = Math.max(0, (r.cu_total ?? 0) - self);
      const satColor = r.satisfaction == null ? '' : r.satisfaction >= 85 ? 'var(--good)' : r.satisfaction >= 65 ? 'var(--warn)' : 'var(--bad)';
      return `<div class="radio">
        <div class="radio-top">
          <span class="band">${BAND[r.band] || r.band}</span>
          <span><span class="tag">ch ${r.channel ?? '?'}${r.channel_setting === 'auto' ? ' (auto)' : ''}</span>
          <span class="tag">${r.width ?? '?'} MHz</span> <span class="tag">power ${esc(r.tx_power_mode)}${r.tx_power ? ` · ${r.tx_power} dBm` : ''}</span></span>
        </div>
        <div class="bar" title="Channel busy: ${fmt(r.cu_total)}% (this AP ${fmt(self)}%, others ${fmt(other)}%)"><i class="self" style="width:${self}%"></i><i class="other" style="width:${other}%"></i></div>
        <div class="radio-stats">
          <div class="stat"><b>${r.clients}</b><span>clients</span></div>
          <div class="stat"><b>${fmt(r.cu_total)}%</b><span>channel busy</span></div>
          <div class="stat"><b style="color:${satColor}">${fmt(r.satisfaction)}</b><span>satisfaction</span></div>
          <div class="stat"><b>${r.avg_signal ?? '–'}</b><span>avg dBm</span></div>
        </div>
      </div>`;
    }).join('');
    return `<div class="card">
      <div class="ap-head"><span class="ap-name">${esc(ap.name)}</span>
        <span class="chip"><i class="dot ${online ? 'good' : 'bad'}"></i>${online ? 'online' : 'offline'}</span></div>
      <div class="muted small">${esc(ap.model)} · ${esc(ap.ip)} · v${esc(ap.version)} · ${ap.num_sta} clients</div>
      ${radios}
    </div>`;
  }).join('') || '<div class="card muted">No access points found yet.</div>';
}

/* ---------- charts ---------- */
const changeLines = {
  id: 'changeLines',
  afterDatasetsDraw(chart, _a, opts) {
    const xs = opts.changes || [];
    const { ctx, chartArea, scales } = chart;
    ctx.save();
    ctx.strokeStyle = css('--violet');
    ctx.setLineDash([4, 4]);
    for (const c of xs) {
      const x = scales.x.getPixelForValue(c.applied_at);
      if (x < chartArea.left || x > chartArea.right) continue;
      ctx.beginPath(); ctx.moveTo(x, chartArea.top); ctx.lineTo(x, chartArea.bottom); ctx.stroke();
    }
    ctx.restore();
  },
};

function lineChart(id, datasets, { yMax, y2 } = {}) {
  const grid = css('--line');
  const tick = css('--muted');
  const existing = state.charts[id];
  if (existing) existing.destroy();
  const scales = {
    x: { type: 'linear', ticks: { color: tick, maxTicksLimit: 7, callback: (v) => {
      const d = new Date(v);
      return state.hours > 48 ? d.toLocaleDateString([], { month: 'short', day: 'numeric' }) : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } }, grid: { color: grid } },
    y: { min: 0, max: yMax, ticks: { color: tick }, grid: { color: grid } },
  };
  if (y2) scales.y2 = { position: 'right', ticks: { color: tick }, grid: { display: false }, ...y2 };
  state.charts[id] = new Chart($(id), {
    type: 'line',
    data: { datasets },
    options: {
      animation: false, responsive: true, maintainAspectRatio: false, parsing: false, spanGaps: true,
      interaction: { mode: 'index', intersect: false },
      elements: { point: { radius: 0 }, line: { borderWidth: 2, tension: 0.25 } },
      plugins: {
        legend: { labels: { color: tick, boxWidth: 12 } },
        tooltip: { callbacks: { title: (items) => new Date(items[0].parsed.x).toLocaleString() } },
        changeLines: { changes: state.changes || [] },
      },
      scales,
    },
    plugins: [changeLines],
  });
}

async function loadMetrics() {
  const m = await api(`/api/metrics?ap=${encodeURIComponent(state.ap)}&band=${state.band}&hours=${state.hours}`);
  state.changes = m.changes;
  const pts = (k) => m.rows.map((r) => ({ x: r.t, y: r[k] == null ? null : Math.round(r[k] * 10) / 10 }));
  const accent = css('--accent'), warn = css('--warn'), good = css('--good'), bad = css('--bad'), violet = css('--violet');
  const ds = (label, data, color, extra = {}) => ({ label, data, borderColor: color, backgroundColor: color + '22', ...extra });
  lineChart('#cuChart', [ds('Total busy', pts('cu_total'), accent, { fill: true }), ds('From others', pts('interference'), warn)], { yMax: 100 });
  lineChart('#staChart', [ds('Clients', pts('num_sta'), violet, { fill: true })]);
  lineChart('#qualChart', [ds('Satisfaction', pts('satisfaction'), good), ds('Retries %', pts('retry_pct'), bad, { yAxisID: 'y2' })],
    { yMax: 100, y2: { min: 0, suggestedMax: 30 } });
  lineChart('#rateChart', [ds('Link speed', pts('avg_rate'), accent), ds('Signal', pts('avg_rssi'), warn, { yAxisID: 'y2' })],
    { y2: { suggestedMin: -90, suggestedMax: -40 } });
}

async function loadNeighbors() {
  const all = await api('/api/neighbors');
  const list = all.filter((n) => n.band === state.nbBand);
  const byCh = {};
  for (const n of list) byCh[n.channel] = (byCh[n.channel] || 0) + Math.max(0, n.signal + 92);
  const channels = state.nbBand === 'ng' ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13] : Object.keys(byCh).map(Number).sort((a, b) => a - b);
  const aps = await api('/api/aps');
  const ours = new Set(aps.flatMap((a) => a.radios.filter((r) => r.band === state.nbBand).map((r) => r.channel)));
  const tick = css('--muted'), grid = css('--line');
  state.charts.nb?.destroy();
  state.charts.nb = new Chart($('#nbChart'), {
    type: 'bar',
    data: {
      labels: channels.map((c) => `ch ${c}`),
      datasets: [{
        label: 'Neighbour interference (stronger = higher)',
        data: channels.map((c) => byCh[c] || 0),
        backgroundColor: channels.map((c) => (ours.has(c) ? css('--accent') : css('--warn'))),
        borderRadius: 4,
      }],
    },
    options: {
      animation: false, responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: false }, tooltip: { callbacks: { afterLabel: (i) => (ours.has(channels[i.dataIndex]) ? 'One of your APs uses this channel' : '') } } },
      scales: { x: { ticks: { color: tick }, grid: { display: false } }, y: { ticks: { color: tick }, grid: { color: grid }, title: { display: true, text: 'interference score', color: tick } } },
    },
  });
  $('#nbTable tbody').innerHTML = list.slice(0, 30).map((n) =>
    `<tr><td>${esc(n.essid)}</td><td class="num">${n.channel}</td><td class="num">${n.width}</td><td class="num">${n.signal} dBm</td></tr>`).join('')
    || '<tr><td colspan="4" class="muted">No neighbours seen yet.</td></tr>';
}

async function loadEvents() {
  const ev = await api('/api/events?limit=80');
  $('#events').innerHTML = ev.map((e) => `<li><time>${when(e.ts)}</time><span class="ev-${e.level}">${esc(e.message)}</span></li>`).join('');
}

/* ---------- controls ---------- */
function seg(id, key, after) {
  $(id).addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    $(id).querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    state[key] = key === 'hours' ? Number(b.dataset.v) : b.dataset.v;
    after();
  });
}
seg('#bandSeg', 'band', loadMetrics);
seg('#rangeSeg', 'hours', loadMetrics);
seg('#nbBandSeg', 'nbBand', loadNeighbors);
$('#apSel').addEventListener('change', (e) => { state.ap = e.target.value; loadMetrics(); });

async function reconnect() {
  const buttons = [$('#reconnectBtn'), ...document.querySelectorAll('[data-reconnect]')];
  buttons.forEach((b) => { b.disabled = true; });
  $('#reconnectBtn').textContent = '↻ Reconnecting…';
  try {
    const r = await api('/api/reconnect', { method: 'POST' });
    const ctrl = r.controller === 'connected' ? 'Controller connected' : 'Controller: ' + r.controller.replace(/^error: /, '');
    const disc = r.discord === 'disabled' ? '' : r.discord.startsWith('connected') ? ' · Discord connected' : ' · Discord: ' + r.discord.replace(/^error: /, '');
    toast(ctrl + disc);
  } catch (err) {
    toast(err.message);
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
    $('#reconnectBtn').textContent = '↻ Reconnect';
    refreshAll();
  }
}
$('#reconnectBtn').addEventListener('click', reconnect);
document.addEventListener('click', (e) => { if (e.target.closest('[data-reconnect]')) reconnect(); });

$('#analyzeBtn').addEventListener('click', async () => {
  const b = $('#analyzeBtn');
  b.disabled = true;
  b.textContent = 'Analyzing…';
  try {
    const r = await api('/api/analyze', { method: 'POST' });
    toast(r.skipped ? r.skipped
      : `${r.created.length} new · ${r.unchanged.length} still waiting · ${r.dropped.length} blocked${r.dropped.length ? ' (details under Network health)' : ''}`);
    refreshAll();
  } catch (err) {
    toast(err.message);
  } finally {
    b.disabled = false;
    b.textContent = 'Analyze now';
  }
});

async function refreshAll() {
  const jobs = [loadStatus, loadProposals, loadAps, loadMetrics, loadNeighbors, loadEvents];
  await Promise.all(jobs.map((j) => j().catch((e) => console.error(j.name, e))));
}
refreshAll();
setInterval(refreshAll, 30_000);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', refreshAll);
