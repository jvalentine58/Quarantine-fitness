// Quarantine Fitness web app
// Everything is saved on this phone (localStorage). Use Backup to keep a copy.

const APP_VERSION = '11';
const REST_SECONDS = 45;
const DEFAULT_PLAN_LINK = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vR17UjYsIaeivysqA9iMdfENmISQGH_9IDL5ObyfHCf8Tc4DbV_F33Mdicl8cbQ1UH-nYLkZqDBZBZs/pub?output=csv';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FULL_DAY = { Mon: 'MONDAY', Tue: 'TUESDAY', Wed: 'WEDNESDAY', Thu: 'THURSDAY', Fri: 'FRIDAY', Sat: 'SATURDAY', Sun: 'SUNDAY' };

// ---------- Saved data ----------

const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem('qf.' + key); return v === null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  },
  set(key, value) { localStorage.setItem('qf.' + key, JSON.stringify(value)); }
};

const state = {
  tab: 'workout',
  view: null,            // the screen inside a tab, like an exercise or a muscle group
  dayIndex: todayIndex(),
  logs: store.get('logs', {}),          // { "week|Mon|Exercise": [{weight, reps, date, group}] }
  planLink: store.get('planLink', DEFAULT_PLAN_LINK),
  plan: { label: '', days: [] },
  status: 'No plan loaded yet',
  loading: false,
  history: store.get('history', null),   // { weeks: [...], appleHealthMonthly: {...} }
  syncUrl: store.get('syncUrl', ''),
  syncQueue: store.get('syncQueue', {}),  // exercises waiting to be saved to the sheet
  syncStatus: '',
  libSearch: '',
  lookSearch: ''
};

function saveLogs() { store.set('logs', state.logs); }
function setsFor(key) { return state.logs[key] || []; }
function logKey(label, day, ex) { return `${label}|${day.short}|${ex.name}`; }

function todayIndex() {
  const i = new Date().getDay() - 1;   // Monday is 0, Friday is 4
  return i >= 0 && i <= 4 ? i : 0;
}

// ---------- Small helpers ----------

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const commas = n => Math.round(n).toLocaleString('en-US');
function compact(v) {
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return Math.round(v / 1e3) + 'K';
  return String(Math.round(v));
}
function shortDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return m ? `${MONTHS[m - 1]} ${d}` : iso;
}
const summary = s => `${s.weight || '?'} × ${s.reps || '?'}`;

let toastTimer;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 2600);
}

// ---------- Weekly plan from the Current Week sheet ----------

function parseCSV(text) {
  const rows = []; let row = []; let cell = ''; let q = false;
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function parsePlan(csv) {
  const dayNames = { MONDAY: 'Mon', TUESDAY: 'Tue', WEDNESDAY: 'Wed', THURSDAY: 'Thu', FRIDAY: 'Fri', SATURDAY: 'Sat', SUNDAY: 'Sun' };
  let label = ''; const days = []; let cur = null;
  const finish = () => { if (cur) days.push(cur); cur = null; };
  for (const row of parseCSV(csv)) {
    const first = (row[0] || '').trim();
    if (!first) continue;
    const upper = first.toUpperCase();
    if (upper.startsWith('WORKOUT PLAN')) {
      const parts = first.split('"');
      if (parts.length >= 3) label = parts[1];
      continue;
    }
    const key = Object.keys(dayNames).find(k => upper.startsWith(k));
    if (key) {
      finish();
      let rest = first.slice(key.length).replace(/^[\s:—-]+|[\s:—-]+$/g, '');
      let title;
      if (rest.includes(' — ')) title = rest.split(' — ')[0];
      else { const p = rest.split(', '); if (p.length >= 3) p.splice(-2); title = p.join(', '); }
      cur = { short: dayNames[key], title, exercises: [], cardio: '' };
      continue;
    }
    if (upper.startsWith('CARDIO FINISHER')) {
      if (cur) cur.cardio = first.split(':').slice(1).join(':').trim();
      continue;
    }
    if (upper === 'EXERCISE' || !cur) continue;
    const sets = parseInt((row[1] || '').trim(), 10);
    if (row.length < 4 || isNaN(sets)) continue;
    cur.exercises.push({
      name: first.replace(/⚡/g, '').trim(),
      sets, reps: row[2], equipment: row[3], group: (row[4] || '').trim(),
      safe: first.includes('⚡')
    });
  }
  finish();
  return days.length ? { label: label || 'Current Week', days } : null;
}

function loadSavedPlan() {
  const csv = store.get('planCSV', '');
  const p = csv && parsePlan(csv);
  if (p) { state.plan = p; state.status = 'Showing the last plan you loaded'; }
}

// Gets the plan text. With sheet sync set up, the Google script finds the newest Workout Plan sheet itself.
// Otherwise (or if that fails) it uses the published Current Week sheet.
async function fetchPlanText() {
  if (state.syncUrl) {
    try {
      const res = await fetch(state.syncUrl + (state.syncUrl.includes('?') ? '&' : '?') + 'plan=1', { cache: 'no-store' });
      const text = await res.text();
      if (parsePlan(text)) return { text, from: 'your newest Workout Plan sheet' };
    } catch { }
  }
  if (!state.planLink) return null;
  const res = await fetch(state.planLink, { cache: 'no-store' });
  return { text: await res.text(), from: 'Current Week' };
}

async function refreshPlan() {
  if (!state.planLink && !state.syncUrl) { state.status = 'No plan link yet. Tap Settings to add it.'; render(); return; }
  state.loading = true; render();
  try {
    const got = await fetchPlanText();
    const p = got && parsePlan(got.text);
    if (p) {
      state.plan = p;
      store.set('planCSV', got.text);
      const now = new Date();
      state.status = 'Updated ' + now.toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' }) + ' from ' + got.from;
    } else {
      state.status = 'The link did not give a workout plan. Check that it ends in output=csv.';
    }
  } catch {
    state.status = state.plan.days.length ? 'Could not reach the sheet. Showing the last plan.' : 'Could not reach the sheet. Check your internet.';
  }
  state.loading = false; render();
}

function exportText() {
  const { label, days } = state.plan;
  const lines = [`Quarantine Fitness results: ${label}`, 'Format: weight x reps for each set', ''];
  for (const day of days) {
    const dl = [];
    for (const e of day.exercises) {
      const sets = setsFor(logKey(label, day, e));
      if (!sets.length) continue;
      dl.push(`${e.name}: ${sets.map(s => `${s.weight || '?'}x${s.reps || '?'}`).join(', ')}`);
    }
    if (dl.length) lines.push(`${FULL_DAY[day.short] || day.short}: ${day.title}`, ...dl, '');
  }
  if (lines.length <= 3) lines.push('No sets logged yet this week.');
  return lines.join('\n');
}

async function copyText(text, okMsg) {
  try { await navigator.clipboard.writeText(text); toast(okMsg); }
  catch {
    openSheet(`<div class="bar"><span></span><span class="title">Copy this</span><button class="link" data-act="closeSheet">Done</button></div>
      <p class="foot">Press and hold in the box, tap Select All, then Copy.</p>
      <textarea class="linkbox" style="min-height:300px" readonly>${esc(text)}</textarea>`);
  }
}

// ---------- Backup and restore ----------

function backupData() {
  return {
    app: 'Quarantine Fitness', backupVersion: 1, saved: new Date().toISOString(),
    logs: state.logs, planLink: state.planLink, syncUrl: state.syncUrl, planCSV: store.get('planCSV', ''), history: state.history
  };
}

async function doBackup() {
  const d = new Date();
  const name = `quarantine-fitness-backup-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`;
  const blob = new Blob([JSON.stringify(backupData())], { type: 'application/json' });
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function doRestore(file) {
  const reader = new FileReader();
  reader.onload = () => {
    let data;
    try { data = JSON.parse(reader.result); } catch { toast('That file is not a Quarantine Fitness backup.'); return; }
    if (data && data.app === 'Quarantine Fitness') {
      if (!confirm('Load this backup? Sets already on this phone are kept, and sets in the backup are added.')) return;
      state.logs = Object.assign({}, state.logs, data.logs || {}); saveLogs();
      if (data.planLink) { state.planLink = data.planLink; store.set('planLink', data.planLink); }
      if (data.planCSV) { store.set('planCSV', data.planCSV); loadSavedPlan(); }
      if (data.syncUrl) { state.syncUrl = data.syncUrl; store.set('syncUrl', data.syncUrl); }
      if (data.history) { state.history = data.history; store.set('history', data.history); }
      toast('Backup restored');
    } else if (data && Array.isArray(data.weeks)) {
      // A plain workout history file
      state.history = data; store.set('history', data);
      toast(`History loaded: ${data.weeks.length} weeks`);
    } else { toast('That file is not a Quarantine Fitness backup.'); return; }
    closeSheet(); render();
  };
  reader.readAsText(file);
}

// ---------- Saving sets to your Google Sheet ----------

let syncing = false;

function queueSync(key) {
  if (!state.syncUrl) return;
  const [week, day, exercise] = key.split('|');
  const sets = setsFor(key);
  let group = sets[0]?.group || '';
  if (!group) {
    for (const d of state.plan.days) for (const e of d.exercises) if (d.short === day && e.name === exercise) group = e.group;
  }
  state.syncQueue[key] = { week, day, exercise, group, sets: sets.map(s => ({ weight: s.weight, reps: s.reps })) };
  store.set('syncQueue', state.syncQueue);
  flushSync();
}

function queueWeek() {
  const label = state.plan.label;
  for (const day of state.plan.days) for (const e of day.exercises) {
    const k = logKey(label, day, e);
    if (setsFor(k).length) queueSync(k);
  }
}

function syncLine() {
  if (!state.syncUrl) return 'Sheet sync is off. Use Export Week, or set it up in Settings.';
  const n = Object.keys(state.syncQueue).length;
  if (syncing) return 'Saving to your sheet…';
  if (n) return `${n} exercise${n > 1 ? 's' : ''} waiting to save to your sheet. ${state.syncStatus}`;
  return state.syncStatus || 'Sets save to your sheet automatically.';
}

function showSyncLine() {
  document.querySelectorAll('.syncline').forEach(el => { el.textContent = syncLine(); });
}

async function flushSync() {
  const keys = Object.keys(state.syncQueue);
  if (!state.syncUrl || !keys.length || syncing) { showSyncLine(); return; }
  syncing = true; showSyncLine();
  const sent = {};
  keys.forEach(k => { sent[k] = JSON.stringify(state.syncQueue[k]); });
  try {
    const res = await fetch(state.syncUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ items: keys.map(k => state.syncQueue[k]) })
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Sheet said no');
    let missing = 0;
    keys.forEach((k, i) => {
      if (JSON.stringify(state.syncQueue[k]) === sent[k]) delete state.syncQueue[k];
      if (data.results && data.results[i] && !data.results[i].saved) missing++;
    });
    store.set('syncQueue', state.syncQueue);
    const t = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    state.syncStatus = missing ? `Saved at ${t}, but ${missing} could not find this week's sheet.` : `All sets saved to your sheet at ${t}.`;
  } catch (err) {
    state.syncStatus = navigator.onLine === false ? 'No internet. Will retry.' : 'Could not reach your sheet. Will retry.';
  }
  syncing = false;
  showSyncLine();
  if (Object.keys(state.syncQueue).some(k => sent[k] === undefined || JSON.stringify(state.syncQueue[k]) !== sent[k])) setTimeout(flushSync, 500);
}

window.addEventListener('online', flushSync);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') flushSync(); });
setInterval(flushSync, 60000);

// ---------- History numbers ----------

function mainGroup(g) {
  return ({ Tricep: 'Triceps', Bicep: 'Biceps', 'Rear Delt': 'Shoulders', Traps: 'Shoulders',
    Glutes: 'Legs', Hamstrings: 'Legs', Calves: 'Legs', Conditioning: 'Full Body' })[g] || g || 'Other';
}

const GROUP_COLORS = {
  Chest: '#00b5ad', Back: '#8c45f2', Biceps: '#f24099', Triceps: '#338cff', Shoulders: '#ff9e1a',
  Legs: '#4ccc59', Core: '#facc26', 'Full Body': '#66d9f2', Cardio: '#ec2a4a'
};
const groupColor = n => GROUP_COLORS[n] || '#b373f2';

// Sets logged in this app for weeks that are not in the history file yet
function appOnlySets() {
  const known = new Set((state.history?.weeks || []).map(w => w.label));
  const out = [];
  for (const [key, sets] of Object.entries(state.logs)) {
    const [label] = key.split('|');
    if (known.has(label)) continue;
    for (const s of sets) out.push(s);
  }
  return out;
}

function historyStats() {
  const h = state.history || { weeks: [] };
  const weight = {}, reps = {}, month = {};
  let yW = 0, yR = 0, yWk = 0;
  for (const w of h.weeks) {
    const sm = w.summary || {};
    yW += sm.volume || 0; yR += sm.reps || 0; yWk += sm.workouts || 0;
    if (!w.days || !w.days.length) {
      const m = parseInt(w.monday.slice(5, 7), 10);
      month[m] = (month[m] || 0) + (sm.volume || 0);
      continue;
    }
    for (const d of w.days) {
      const m = parseInt(d.date.slice(5, 7), 10);
      for (const e of d.exercises) {
        const g = mainGroup(e.group);
        for (const s of e.sets) {
          const r = parseInt(s.reps, 10);
          if (isNaN(r) || String(r) !== String(s.reps).trim()) continue;
          const lb = (parseFloat(s.weight) || 0) * r;
          reps[g] = (reps[g] || 0) + r;
          weight[g] = (weight[g] || 0) + lb;
          month[m] = (month[m] || 0) + lb;
        }
      }
    }
  }
  // Add sets logged in this app
  const appSets = appOnlySets();
  const appDays = new Set();
  for (const s of appSets) {
    const r = parseInt(s.reps, 10);
    if (isNaN(r)) continue;
    const lb = (parseFloat(s.weight) || 0) * r;
    const g = mainGroup(s.group);
    reps[g] = (reps[g] || 0) + r; weight[g] = (weight[g] || 0) + lb;
    const dt = new Date(s.date);
    if (dt.getFullYear() === 2026 || !h.weeks.length) month[dt.getMonth() + 1] = (month[dt.getMonth() + 1] || 0) + lb;
    yW += lb; yR += r; appDays.add(dt.toDateString());
  }
  yWk += appDays.size;

  const groups = Object.keys(weight).map(n => ({ name: n, weight: weight[n], reps: reps[n] })).sort((a, b) => b.weight - a.weight);
  const health = h.appleHealthMonthly?.months || [];
  const lastMonth = Math.max(12, ...Object.keys(month).map(Number));
  const months = [];
  for (let m = 1; m <= Math.min(lastMonth, 12); m++) {
    const hm = health.find(x => x.month === m);
    // Days the Apple Health numbers cover: a whole month, except a month still in progress (Dec 2026 data is Dec 1 to 4)
    const partial = m === 12 && hm && hm.totalKcal < 40000;
    const days = hm && hm.days ? hm.days : partial ? 4 : new Date(2026, m, 0).getDate();
    months.push({ m, label: MONTHS[m - 1] + (partial ? '*' : ''), weight: month[m] || 0, cals: hm ? hm.totalKcal : 0,
      perDay: hm ? Math.round(hm.totalKcal / days) : 0 });
  }
  const yCal = health.reduce((a, x) => a + (x.totalKcal || 0), 0);
  return { groups, months, yW, yR, yWk, yCal };
}

// ---------- Rest timer, sound and screen awake ----------

let restEnd = null, restTimer = null, audioCtx = null, wakeLock = null, lastTick = 0;
let restSounds = [], out = null, audioBorn = 0;

// A short note of what the sound did on each set, so a silent set can be traced (Settings shows it)
function soundNote(text) {
  try {
    const log = store.get('soundLog', []);
    const now = new Date();
    log.push(now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) + ' ' + text);
    store.set('soundLog', log.slice(-40));
  } catch { }
}
function unlockAudio() {
  try {
    // Short sounds that play over your music instead of stopping it
    if (navigator.audioSession) navigator.audioSession.type = 'transient';
    // iPhone can pause the sound for good (screen lock, a call, Siri, another app). A paused
    // one often never comes back, so during a tap start a fresh one instead
    if (audioCtx && audioCtx.state !== 'running' && Date.now() - audioBorn > 1500) {
      soundNote('sound was ' + audioCtx.state + ', restarted it');
      const old = audioCtx; audioCtx = null; out = null; restSounds = [];
      try { old.close(); } catch { }
    }
    if (!audioCtx) { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); audioBorn = Date.now(); }
    if (audioCtx.state !== 'running') audioCtx.resume();
    // iOS only allows sound after one has played during a tap, so play a silent one now
    const b = audioCtx.createBuffer(1, 1, 22050), src = audioCtx.createBufferSource();
    src.buffer = b; src.connect(audioCtx.destination); src.start(0);
  } catch { }
}
// A compressor in front of the speaker lets the sounds be louder without crackling
function output() {
  if (!out || out.context !== audioCtx) {
    const c = audioCtx.createDynamicsCompressor();
    c.threshold.value = -18; c.knee.value = 6; c.ratio.value = 8; c.attack.value = 0.002; c.release.value = 0.1;
    const g = audioCtx.createGain(); g.gain.value = 1.8;
    c.connect(g).connect(audioCtx.destination);
    out = { context: audioCtx, node: c };
  }
  return out.node;
}
// Plays a tone at an exact time on the sound clock (seconds from now)
function tone(freq, start, length, volume, type = 'triangle') {
  const t = audioCtx.currentTime + Math.max(0, start);
  const o = audioCtx.createOscillator(), g = audioCtx.createGain();
  o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(volume, t + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t + length);
  o.connect(g).connect(output()); o.start(t); o.stop(t + length + 0.05);
  return o;
}
const soundReady = () => audioCtx && store.get('sound', true);
// A short tick for 3, 2, 1 (two layered tones so it cuts through music)
function tickAt(start) {
  return [tone(880, start, 0.2, 1), tone(1760, start, 0.2, 0.35, 'square')];
}
function chimeAt(start) {
  return [[784, 0], [988, 0.18], [1319, 0.36], [1319, 0.7]].map(([f, d]) => tone(f, start + d, 0.32, 0.9));
}
function tick() {
  if (!soundReady()) return;
  if (audioCtx.state !== 'running') audioCtx.resume();
  tickAt(0);
}
// The rest is over chime
function beep() {
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  if (!soundReady()) return;
  if (audioCtx.state !== 'running') audioCtx.resume();
  chimeAt(0);
}
// Book the 3, 2, 1 ticks and the chime on the sound clock right when rest starts (during your tap),
// so they play on time even if iPhone slows down the app's timers
function scheduleRestSounds() {
  cancelRestSounds();
  if (!soundReady() || !restEnd) return;
  try {
    const left = (restEnd - Date.now()) / 1000;
    for (let s = 3; s >= 1; s--) if (left - s > 0.1) restSounds.push(...tickAt(left - s));
    restSounds.push(...chimeAt(Math.max(0, left)));
  } catch { restSounds = []; }
}
function cancelRestSounds() {
  restSounds.forEach(o => { try { o.stop(); o.disconnect(); } catch { } });
  restSounds = [];
}
// Screen stays on while the app is open (Settings), or at least during an exercise
const awakeSetting = () => store.get('awake', true);
async function keepAwake(on) {
  on = on || awakeSetting();
  try {
    if (on && 'wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') keepAwake(state.view?.type === 'exercise');
});

function startRest() {
  restEnd = Date.now() + REST_SECONDS * 1000; lastTick = 0;
  clearInterval(restTimer);
  scheduleRestSounds();
  soundNote('rest started, sound ' + (audioCtx ? audioCtx.state : 'not set up') + (store.get('sound', true) ? '' : ' (turned off)'));
  restTimer = setInterval(tickRest, 250);
}
// Stops the rest timer and any sounds still booked for it
function stopRest() {
  restEnd = null; clearInterval(restTimer); cancelRestSounds();
}
function tickRest() {
  if (!restEnd) return;
  const left = Math.ceil((restEnd - Date.now()) / 1000);
  // If iPhone paused the sound, wake it back up so the booked sounds still play
  if (audioCtx && audioCtx.state !== 'running') audioCtx.resume();
  if (left <= 0) { if (audioCtx && audioCtx.state !== 'running') soundNote('rest ended but sound was ' + audioCtx.state); endRest(true); return; }
  // Backup: only tick here if the sounds could not be booked ahead
  if (left <= 3 && left !== lastTick) { lastTick = left; if (!restSounds.length) tick(); }
  const n = document.getElementById('restNum'), m = document.getElementById('restMeter');
  if (n) n.textContent = left;
  if (m) m.style.width = (left / REST_SECONDS * 100) + '%';
}
function endRest(alert) {
  const booked = restSounds.length > 0;
  restEnd = null; clearInterval(restTimer);
  if (alert) {
    // The chime is already booked; only vibrate, or play it now if it was not booked
    if (booked) { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); restSounds = []; }
    else beep();
  } else cancelRestSounds();
  if (state.view?.type === 'exercise') render();
}

// Any tap during a rest brings a paused sound back and books the remaining ticks again
document.addEventListener('touchend', () => {
  if (!audioCtx || audioCtx.state === 'running' || !store.get('sound', true)) return;
  unlockAudio();
  if (restEnd) scheduleRestSounds();
}, { passive: true });

// ---------- Number pad ----------

const pad = { weight: '', reps: '', active: 'weight', fresh: true };

function padHTML() {
  const box = (f, title) => `<button class="box ${pad.active === f ? 'sel' : ''}" data-act="padSel" data-f="${f}">
      <div class="lab">${title}</div><div class="val ${pad[f] ? '' : 'empty'}">${esc(pad[f] || '0')}</div></button>`;
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '⌫'];
  return `<div class="entry">${box('weight', 'Weight')}${box('reps', 'Reps')}</div>
    <div class="pad">${keys.map(k => `<button data-act="key" data-k="${k}">${k}</button>`).join('')}</div>`;
}
function pressKey(k) {
  let t = pad[pad.active];
  if (k === '⌫') { t = pad.fresh ? '' : t.slice(0, -1); }
  else {
    if (pad.fresh) t = '';
    if (k === '.' && (t.includes('.') || pad.active === 'reps')) return;
    if (t.length >= 6) return;
    t += k;
  }
  pad.fresh = false;
  pad[pad.active] = t;
  updatePad();
}
function updatePad() {
  document.querySelectorAll('.box').forEach(b => {
    const f = b.dataset.f;
    b.classList.toggle('sel', pad.active === f);
    const v = b.querySelector('.val');
    v.textContent = pad[f] || '0';
    v.classList.toggle('empty', !pad[f]);
  });
}
function prefill(key) {
  const s = setsFor(key), last = s[s.length - 1];
  pad.weight = last ? last.weight : ''; pad.reps = last ? last.reps : '';
  pad.active = 'weight'; pad.fresh = true;
}

// ---------- How to do each exercise ----------

const HOWTO_RX = (typeof HOWTO_RULES !== 'undefined' ? HOWTO_RULES : []).map(([p, t]) => [new RegExp(p), t]);
function howtoFor(name) {
  const n = name.toLowerCase().replace(/⚡/g, '').replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
  for (const [rx, t] of HOWTO_RX) {
    if (!rx.test(n)) continue;
    if (!t) return null;
    let key = t;
    if (t === 'LATERAL') key = n.includes('cable') ? 'Cable Seated Lateral Raise' : 'Side Lateral Raise';
    if (t === 'LUNGE') key = /reverse|rear|behind/.test(n) ? 'Dumbbell Rear Lunge' : 'Dumbbell Lunges';
    return HOWTO[key] ? { name: key, ...HOWTO[key] } : null;
  }
  return null;
}
function howtoHTML(name) {
  const h = howtoFor(name);
  const yt = 'https://www.youtube.com/results?search_query=' + encodeURIComponent(name.replace(/⚡/g, '').trim() + ' proper form');
  let html = `<div class="howto"><div class="h">How to do it</div>`;
  if (h) {
    html += `<div class="pics">${h.img.map((src, i) => `<figure><img src="howto/${esc(src)}" alt="" loading="lazy">
      <figcaption>${h.img.length > 1 ? (i === 0 ? 'Start' : 'Finish') : ''}</figcaption></figure>`).join('')}</div>`;
    const words = s => s.toLowerCase().replace(/s\b/g, '').split(/[^a-z]+/).filter(Boolean);
    const mine = words(name);
    if (!words(h.name).every(w => mine.includes(w))) html += `<div class="s" style="margin:6px 0">Pictures show ${esc(h.name)}, the closest match. Your version may differ a little.</div>`;
    html += `<details><summary>Show steps</summary><ol>${h.steps.map(t => `<li>${esc(t)}</li>`).join('')}</ol></details>`;
  } else {
    html += `<div class="s" style="margin:4px 0 8px">No picture for this one yet.</div>`;
  }
  html += `<a class="plain yt" href="${yt}" target="_blank" rel="noopener">▶ Watch How on YouTube</a></div>`;
  return html;
}

// ---------- Screens ----------

function currentDay() {
  const days = state.plan.days;
  return days[Math.min(state.dayIndex, days.length - 1)];
}

function workoutScreen() {
  const { label, days } = state.plan;
  let html = `<div class="bar"><button class="link" data-act="settings">Settings</button>
    <span class="title">Workout</span><button class="link red" data-act="resetDay">Reset Day</button></div>
    <div class="hero"><img src="logo.png" alt=""><div><div class="name">Quarantine Fitness</div>
    <div class="sub">${esc(label || 'No week loaded')}</div>
    <div class="status">${state.loading ? 'Loading your plan…' : esc(state.status)}</div></div></div>`;
  if (!days.length) {
    return html + `<div class="group"><div class="row"><div class="grow">Your weekly plan has not loaded yet. Check your internet, then tap Load Plan.</div></div>
      <button class="row btnrow" data-act="reload">Load Plan</button></div>`;
  }
  const day = currentDay();
  html += `<div class="seg">${days.map((d, i) => `<button class="${i === Math.min(state.dayIndex, days.length - 1) ? 'on' : ''}" data-act="day" data-i="${i}">${d.short}</button>`).join('')}</div>`;
  html += `<div class="sec">${esc(day.title)}</div><div class="group">`;
  day.exercises.forEach((e, i) => {
    const sets = setsFor(logKey(label, day, e));
    const right = sets.length >= e.sets ? '<span class="check">✓</span>' : sets.length ? `<span class="count">${sets.length}/${e.sets}</span>` : '';
    html += `<button class="row" data-act="openEx" data-i="${i}"><div class="grow">
      <div class="h">${esc(e.name)}${e.safe ? ' ⚡' : ''}</div>
      <div class="s">${e.sets} sets, ${esc(e.reps)}, ${esc(e.equipment)}</div>
      ${sets.length ? `<div class="logged">${sets.map(summary).join(',  ')}</div>` : ''}
      </div>${right}<span class="chev">›</span></button>`;
  });
  html += `</div>`;
  if (day.cardio) html += `<div class="sec">Cardio finisher</div><div class="group"><div class="row">${esc(day.cardio)}</div></div>`;
  html += `<div class="sec">This week</div><div class="group">
    <button class="row btnrow" data-act="export">⇪ Export Week</button>
    <button class="row btnrow" data-act="reload">↻ Reload Plan</button></div>
    <button class="foot syncline" data-act="settings" style="text-align:left;padding:0">${esc(syncLine())}</button>
    <p class="foot">Export Week copies this week's logged sets as text, in case you ever need to paste them to Claude.</p>`;
  return html;
}

function exerciseScreen() {
  const { dayIdx, exIdx } = state.view;
  const day = state.plan.days[dayIdx];
  const e = day && day.exercises[exIdx];
  if (!e) { state.view = null; return workoutScreen(); }
  const key = logKey(state.plan.label, day, e);
  const logged = setsFor(key);
  let html = `<div class="bar"><button class="link" data-act="back">‹ ${esc(day.short)}</button><span class="title"></span><span style="width:50px"></span></div>
    <div class="ex-title">${esc(e.name)}${e.safe ? ' ⚡' : ''}</div>
    <div class="ex-target">Target: ${esc(e.reps)}  |  ${esc(e.equipment)}</div>`;
  if (restEnd) {
    const left = Math.max(0, Math.ceil((restEnd - Date.now()) / 1000));
    html += `<div class="rest"><div class="lab">Rest</div><div class="num" id="restNum">${left}</div>
      <div class="meter"><div id="restMeter" style="width:${left / REST_SECONDS * 100}%"></div></div>
      <button class="plain" data-act="skipRest">Skip Rest</button></div>`;
  } else if (logged.length >= e.sets) {
    html += `<div class="done"><div class="ok">✓</div><div style="font-size:22px;margin-bottom:14px">All sets done</div>
      <button class="plain" data-act="redo">Redo This Exercise</button></div>`;
  } else {
    html += `<div class="setno">Set ${logged.length + 1} of ${e.sets}</div>${padHTML()}
      <button class="big" data-act="finishSet">Finish Set</button>`;
  }
  if (logged.length) {
    html += `<div class="loglist"><div class="h">Logged (tap a set to change it)</div>
      ${logged.map((s, i) => `<button class="logrow" data-act="editSet" data-i="${i}"><span class="n">Set ${i + 1}</span>
      <span>${summary(s)}<span class="pen">✎</span></span></button>`).join('')}
      <button class="undo" data-act="undo">Undo Last Set</button></div>
      <p class="foot syncline" style="text-align:center">${esc(syncLine())}</p>`;
  }
  html += howtoHTML(e.name);
  return html;
}

function historyScreen() {
  if (state.view?.type === 'lookup') return lookupScreen();
  if (state.view?.type === 'applog') return appLogScreen();
  const st = historyStats();
  let html = `<h1>History</h1>`;
  if (!state.history) {
    html += `<div class="group"><div class="row"><div class="grow">Your 2026 workout history is not on this phone yet. Tap Restore and pick the backup file Claude gave you.</div></div>
      <button class="row btnrow" data-act="restore">Restore from File</button></div>`;
  }
  html += `<div class="sec">2026 so far</div><div class="tiles">
    <div class="tile"><div class="v">${commas(st.yW)}</div><div class="t">Pounds lifted</div></div>
    <div class="tile"><div class="v">${commas(st.yR)}</div><div class="t">Reps</div></div>
    <div class="tile"><div class="v">${st.yWk}</div><div class="t">Workouts</div></div>
    <div class="tile"><div class="v">${compact(st.yCal)}</div><div class="t">Calories</div></div></div>`;

  const hbars = (key) => {
    const max = Math.max(1, ...st.groups.map(g => g[key]));
    return st.groups.map(g => `<div class="hbar"><span class="nm">${esc(g.name)}</span><span class="track">
      <span class="fill" style="width:${g[key] / max * 78}%;background:${groupColor(g.name)}"></span>
      <span class="amt">${compact(g[key])}</span></span></div>`).join('');
  };
  html += `<div class="sec">By muscle group</div>
    <div class="chart"><div class="ct">Pounds lifted</div>${hbars('weight') || '<div class="empty-note">No data yet</div>'}</div>
    <div class="chart"><div class="ct">Reps</div>${hbars('reps') || '<div class="empty-note">No data yet</div>'}</div>
    <p class="foot">From your logged sets, Jun 8 onward, plus sets logged in this app. May 18 to Jun 7 only has weekly totals, so it is in the year totals but not here.</p>`;

  const vbars = (key, cls, emptyText, fmt = compact) => {
    const max = Math.max(1, ...st.months.map(m => m[key]));
    return `<div class="vbars">${st.months.map(m => `<div class="vbar"><span class="amt">${m[key] > 0 ? fmt(m[key]) : emptyText}</span>
      <span class="fill ${cls}" style="height:${m[key] / max * 82}%"></span><span class="ml">${m.label}</span></div>`).join('')}</div>`;
  };
  html += `<div class="sec">By month</div>
    <div class="chart"><div class="ct">Pounds lifted</div>${vbars('weight', 'pounds', 'none')}</div>
    <div class="chart"><div class="ct">Calories burned</div>${vbars('cals', 'cals', '')}</div>
    <div class="chart"><div class="ct">Calories burned per day (average)</div>${vbars('perDay', 'perday', '', v => String(v))}</div>
    <p class="foot">Calories are total (active plus resting) from Apple Health. Per day is the month total divided by the days in that month. *Dec is Dec 1 to 4 only, so its per day number is already a fair comparison. Pounds lifted come from your workout sheets, which start May 18, so Jan to Apr show none.</p>`;

  html += `<div class="sec">Look up</div><div class="group">
    <button class="row" data-act="lookup"><div class="grow">Find an exercise you did</div><span class="chev">›</span></button>
    ${Object.keys(state.logs).some(k => state.logs[k].length) ? `<button class="row" data-act="applog"><div class="grow">Sets logged in this app</div><span class="chev">›</span></button>` : ''}
    </div>`;
  return html;
}

function lookupScreen() {
  return `<div class="bar"><button class="link" data-act="back">‹ History</button><span class="title">Find an Exercise</span><span style="width:70px"></span></div>
    <input class="search" id="lookSearch" type="search" placeholder="Search an exercise" value="${esc(state.lookSearch)}" autocomplete="off" autocorrect="off">
    <div id="lookResults">${lookupResults()}</div>`;
}
function lookupResults() {
  const q = state.lookSearch.trim().toLowerCase();
  if (!q) return '<div class="empty-note">Type an exercise name, like bench or curl.</div>';
  const list = [];
  for (const w of state.history?.weeks || []) for (const d of w.days || []) for (const e of d.exercises)
    if (e.name.toLowerCase().includes(q)) list.push({ date: d.date, day: d.day, e, sets: e.sets });
  // Sets logged in this app
  for (const [key, sets] of Object.entries(state.logs)) {
    const [label, day, name] = key.split('|');
    if (sets.length && name && name.toLowerCase().includes(q) && !(state.history?.weeks || []).some(w => w.label === label))
      list.unshift({ date: sets[0].date.slice(0, 10), day, e: { name }, sets });
  }
  if (!list.length) return `<div class="empty-note">No exercises match "${esc(state.lookSearch)}"</div>`;
  return `<div class="group">${list.map(m => `<div class="row"><div class="grow">
    <div style="display:flex;justify-content:space-between;gap:8px"><span class="h">${esc(m.e.name)}</span>
    <span class="s" style="margin:0;white-space:nowrap">${esc(m.day)} ${shortDate(m.date)}</span></div>
    <div class="logged">${m.sets.map(summary).join(',  ')}</div></div></div>`).join('')}</div>`;
}

function appLogScreen() {
  const groups = {};
  for (const k of Object.keys(state.logs).filter(k => state.logs[k].length).sort()) {
    const p = k.split('|'); const t = p.length >= 2 ? `${p[0]}, ${p[1]}` : k;
    (groups[t] = groups[t] || []).push(k);
  }
  let html = `<div class="bar"><button class="link" data-act="back">‹ History</button><span class="title">Logged in App</span><span style="width:70px"></span></div>`;
  for (const t of Object.keys(groups).sort()) {
    html += `<div class="sec">${esc(t)}</div><div class="group">${groups[t].map(k => `<div class="row"><div class="grow">
      <div class="h">${esc(k.split('|').pop())}</div><div class="logged">${setsFor(k).map(summary).join(',  ')}</div></div></div>`).join('')}</div>`;
  }
  return html;
}

const libCount = () => LIBRARY.reduce((a, g) => a + g.categories.reduce((b, c) => b + c.items.length, 0), 0);
const initials = n => n === 'Full Body' ? 'FB' : n.slice(0, 2);

function libraryScreen() {
  if (state.view?.type === 'group') {
    const g = LIBRARY[state.view.i];
    return `<div class="bar"><button class="link" data-act="back">‹ Exercises</button><span class="title">${esc(g.name)}</span><span style="width:80px"></span></div>
      ${g.categories.map(c => `<div class="sec">${esc(c.title)}</div><div class="group">${c.items.map(libRow).join('')}</div>`).join('')}`;
  }
  return `<h1>Exercises (${libCount()})</h1>
    <input class="search" id="libSearch" type="search" placeholder="Search exercises" value="${esc(state.libSearch)}" autocomplete="off" autocorrect="off">
    <div id="libResults">${libraryResults()}</div>`;
}
function libRow([name, note]) {
  return `<div class="row"><div class="grow"><div style="font-size:17px">${esc(name)}</div>${note ? `<div class="s">${esc(note)}</div>` : ''}</div></div>`;
}
function libraryResults() {
  const q = state.libSearch.trim().toLowerCase();
  if (!q) {
    return `<div class="group">${LIBRARY.map((g, i) => `<button class="row" data-act="openGroup" data-i="${i}">
      <span class="gicon" style="background:${groupColor(g.name)}">${initials(g.name)}</span>
      <div class="grow h">${esc(g.name)}</div><span class="count">${g.categories.reduce((b, c) => b + c.items.length, 0)}</span><span class="chev">›</span></button>`).join('')}</div>`;
  }
  let html = '';
  for (const g of LIBRARY) {
    const m = g.categories.flatMap(c => c.items).filter(([n]) => n.toLowerCase().includes(q));
    if (m.length) html += `<div class="sec">${esc(g.name)}</div><div class="group">${m.map(libRow).join('')}</div>`;
  }
  return html || `<div class="empty-note">No exercises match "${esc(state.libSearch)}"</div>`;
}

// ---------- Pop up sheets ----------

function openSheet(html) {
  const s = document.getElementById('sheet');
  s.innerHTML = `<div class="panel">${html}</div>`;
  s.classList.remove('hidden');
}
function closeSheet() { document.getElementById('sheet').classList.add('hidden'); }

function settingsSheet() {
  openSheet(`<div class="bar"><span style="width:50px"></span><span class="title">Settings</span><button class="link" data-act="closeSheet">Done</button></div>
    <div class="sec">Save sets to Google Sheets</div>
    <textarea class="linkbox" id="syncBox" placeholder="Paste your script web app link here" autocapitalize="off" autocorrect="off" spellcheck="false">${esc(state.syncUrl)}</textarea>
    <div class="group" style="margin-top:8px">
      <button class="row btnrow" data-act="pasteSync">Paste from Clipboard</button>
      <button class="row btnrow" data-act="saveSync"><b>Save Sheet Link</b></button>
      <button class="row btnrow" data-act="sendWeek">Send This Week Now</button></div>
    <p class="foot syncline">${esc(syncLine())}</p>
    <div class="sec">Screen</div><div class="group">
      <button class="row btnrow" data-act="toggleAwake">${awakeSetting() ? 'Keep Screen On: Always (tap to change)' : 'Keep Screen On: Only during exercises (tap to change)'}</button></div>
    <p class="foot">${'wakeLock' in navigator ? 'Your phone will not dim or lock while the app is open.' : 'This iPhone does not let web apps keep the screen on. Update to the newest iOS, or set Settings, Display and Brightness, Auto Lock to Never while you train.'}</p>
    <div class="sec">Rest timer</div><div class="group">
      <button class="row btnrow" data-act="toggleSound" id="soundRow">${store.get('sound', true) ? 'Timer Sound: On (tap to turn off)' : 'Timer Sound: Off (tap to turn on)'}</button>
      <button class="row btnrow" data-act="testSound">Play Test Sound</button></div>
    <p class="foot">Plays a tick at 3, 2, 1 and a chime when rest ends. Flip off the silent switch and turn up the volume. Your music keeps playing.</p>
    <p class="foot">Sound check (newest last): ${esc(store.get('soundLog', []).slice(-8).join(' · ') || 'nothing yet')}</p>
    <div class="sec">Current Week sheet link</div>
    <textarea class="linkbox" id="linkBox" autocapitalize="off" autocorrect="off" spellcheck="false">${esc(state.planLink)}</textarea>
    <div class="group" style="margin-top:8px">
      <button class="row btnrow" data-act="pasteLink">Paste from Clipboard</button>
      <button class="row btnrow" data-act="saveLink"><b>Save and Load Plan</b></button></div>
    <p class="foot">In Google Sheets: File, Share, Publish to web, choose Comma separated values (.csv), Publish, then copy the link. Already set up for you.</p>
    <div class="sec">Status</div><div class="group">
      <div class="row">${esc(state.status)}</div>
      <div class="row s">Week: ${esc(state.plan.label || 'none')}</div></div>
    <div class="sec">Backup</div><div class="group">
      <button class="row btnrow" data-act="backup">Back Up to a File</button>
      <button class="row btnrow" data-act="restore">Restore from File</button></div>
    <p class="foot">Your sets and history live only in this app on this phone. Back up now and then, and choose Save to Files. Restore puts a backup (or your history file) back in.</p>
    <div class="sec">App</div><div class="group">
      <button class="row btnrow" data-act="checkUpdate">Check for Update</button>
      <div class="row s">Version ${APP_VERSION}</div></div>`);
}

function editSetSheet(i) {
  const { dayIdx, exIdx } = state.view;
  const day = state.plan.days[dayIdx], e = day.exercises[exIdx];
  const s = setsFor(logKey(state.plan.label, day, e))[i];
  pad.weight = s.weight; pad.reps = s.reps; pad.active = 'weight'; pad.fresh = true;
  state.editing = i;
  openSheet(`<div class="bar"><button class="link" data-act="cancelEdit">Cancel</button><span class="title">Change Set ${i + 1}</span>
    <button class="link" data-act="saveEdit"><b>Save</b></button></div><div style="height:14px"></div>${padHTML()}`);
}

// ---------- Drawing and taps ----------

function render() {
  const el = document.getElementById('screen');
  const keepY = window.scrollY;
  el.innerHTML = state.tab === 'workout' ? (state.view?.type === 'exercise' ? exerciseScreen() : workoutScreen())
    : state.tab === 'history' ? historyScreen() : libraryScreen();
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === state.tab));
  document.body.classList.toggle('notabs', state.view?.type === 'exercise');
  window.scrollTo(0, keepY);
}
function go(view) { state.view = view; render(); window.scrollTo(0, 0); }

function exKey() {
  const day = state.plan.days[state.view.dayIdx];
  const e = day.exercises[state.view.exIdx];
  return { key: logKey(state.plan.label, day, e), e };
}

const actions = {
  day: b => { state.dayIndex = +b.dataset.i; render(); },
  openEx: b => {
    const dayIdx = Math.min(state.dayIndex, state.plan.days.length - 1);
    state.view = { type: 'exercise', dayIdx, exIdx: +b.dataset.i };
    stopRest();
    unlockAudio(); prefill(exKey().key); keepAwake(true); go(state.view);
  },
  back: () => { if (state.view?.type === 'exercise') { stopRest(); keepAwake(false); } go(null); },
  padSel: b => { pad.active = b.dataset.f; pad.fresh = true; updatePad(); },
  key: b => pressKey(b.dataset.k),
  finishSet: () => {
    unlockAudio();
    const { key, e } = exKey();
    const list = state.logs[key] = state.logs[key] || [];
    list.push({ weight: pad.weight.trim(), reps: pad.reps.trim(), date: new Date().toISOString(), group: e.group || '' });
    saveLogs(); queueSync(key);
    if (navigator.vibrate) navigator.vibrate(30);
    if (list.length < e.sets) startRest();
    pad.active = 'weight'; pad.fresh = true;
    render();
  },
  skipRest: () => endRest(false),
  redo: () => { const { key } = exKey(); delete state.logs[key]; saveLogs(); queueSync(key); prefill(key); render(); },
  undo: () => {
    const { key } = exKey(); stopRest();
    if (state.logs[key]) { state.logs[key].pop(); if (!state.logs[key].length) delete state.logs[key]; saveLogs(); queueSync(key); }
    prefill(key); render();
  },
  editSet: b => editSetSheet(+b.dataset.i),
  cancelEdit: () => { closeSheet(); prefill(exKey().key); render(); },
  saveEdit: () => {
    const { key } = exKey(); const s = state.logs[key][state.editing];
    s.weight = pad.weight.trim(); s.reps = pad.reps.trim(); saveLogs(); queueSync(key);
    closeSheet(); prefill(key); render();
  },
  resetDay: () => {
    const day = currentDay(); if (!day) return;
    if (!confirm(`Erase all logged sets for ${day.short}?`)) return;
    for (const e of day.exercises) {
      const k = logKey(state.plan.label, day, e);
      if (state.logs[k]) { delete state.logs[k]; queueSync(k); }
    }
    saveLogs(); render();
  },
  export: () => copyText(exportText(), `Copied your sets for ${state.plan.label}. Paste them to Claude.`),
  reload: () => refreshPlan(),
  settings: () => settingsSheet(),
  closeSheet: () => closeSheet(),
  pasteLink: async () => {
    try { document.getElementById('linkBox').value = (await navigator.clipboard.readText()).trim(); }
    catch { toast('Press and hold in the box and tap Paste instead.'); }
  },
  saveLink: () => {
    state.planLink = document.getElementById('linkBox').value.trim();
    store.set('planLink', state.planLink); closeSheet(); refreshPlan();
  },
  backup: () => doBackup(),
  checkUpdate: () => checkForUpdate(true),
  toggleAwake: b => {
    const on = !awakeSetting(); store.set('awake', on);
    b.textContent = on ? 'Keep Screen On: Always (tap to change)' : 'Keep Screen On: Only during exercises (tap to change)';
    keepAwake(state.view?.type === 'exercise');
  },
  toggleSound: b => {
    const on = !store.get('sound', true); store.set('sound', on);
    b.textContent = on ? 'Timer Sound: On (tap to turn off)' : 'Timer Sound: Off (tap to turn on)';
    if (on) { unlockAudio(); beep(); }
  },
  testSound: () => { unlockAudio(); if (!store.get('sound', true)) { toast('Timer sound is off'); return; } beep(); },
  pasteSync: async () => {
    try { document.getElementById('syncBox').value = (await navigator.clipboard.readText()).trim(); }
    catch { toast('Press and hold in the box and tap Paste instead.'); }
  },
  saveSync: () => {
    state.syncUrl = document.getElementById('syncBox').value.trim();
    store.set('syncUrl', state.syncUrl);
    state.syncStatus = '';
    if (state.syncUrl) { queueWeek(); refreshPlan(); toast('Sheet link saved. Sending this week now.'); }
    else toast('Sheet sync turned off');
    showSyncLine();
  },
  sendWeek: () => { if (!state.syncUrl) { toast('Paste your sheet link first.'); return; } queueWeek(); toast('Sending this week to your sheet'); },
  restore: () => document.getElementById('restoreFile').click(),
  lookup: () => go({ type: 'lookup' }),
  applog: () => go({ type: 'applog' }),
  openGroup: b => go({ type: 'group', i: +b.dataset.i })
};

document.addEventListener('click', ev => {
  const tab = ev.target.closest('#tabs button');
  if (tab) {
    if (state.view?.type === 'exercise') { stopRest(); keepAwake(false); }
    state.tab = tab.dataset.tab; state.view = null; render(); window.scrollTo(0, 0); return;
  }
  if (ev.target.id === 'sheet') { if (state.editing != null && state.view?.type === 'exercise') actions.cancelEdit(); else closeSheet(); return; }
  const b = ev.target.closest('[data-act]');
  if (b && actions[b.dataset.act]) actions[b.dataset.act](b);
});

document.addEventListener('input', ev => {
  if (ev.target.id === 'libSearch') { state.libSearch = ev.target.value; document.getElementById('libResults').innerHTML = libraryResults(); }
  if (ev.target.id === 'lookSearch') { state.lookSearch = ev.target.value; document.getElementById('lookResults').innerHTML = lookupResults(); }
});

document.getElementById('restoreFile').addEventListener('change', ev => {
  const f = ev.target.files[0]; if (f) doRestore(f); ev.target.value = '';
});

// Typing numbers on a hardware keyboard (like the Magic Keyboard on iPad) also works on the set screen
document.addEventListener('keydown', ev => {
  if (state.tab !== 'workout' || !document.querySelector('.pad') || ev.target.tagName === 'INPUT' || ev.target.tagName === 'TEXTAREA') return;
  if (/^[0-9.]$/.test(ev.key)) { pressKey(ev.key); ev.preventDefault(); }
  else if (ev.key === 'Backspace') { pressKey('⌫'); ev.preventDefault(); }
  else if (ev.key === 'Tab') { pad.active = pad.active === 'weight' ? 'reps' : 'weight'; pad.fresh = true; updatePad(); ev.preventDefault(); }
  else if (ev.key === 'Enter' && document.getElementById('sheet').classList.contains('hidden') && document.querySelector('[data-act="finishSet"]')) { actions.finishSet(); ev.preventDefault(); }
});

// ---------- Start ----------

loadSavedPlan();
render();
keepAwake(false);
// Safari may only allow keeping the screen on after a tap, so try again on the first tap
document.addEventListener('click', () => { if (!wakeLock) keepAwake(state.view?.type === 'exercise'); });
refreshPlan();
flushSync();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => { });

// Pick up new versions of the app by itself, even if the app stayed open in the background
async function checkForUpdate(manual) {
  try {
    const res = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    const { version } = await res.json();
    if (version === APP_VERSION) { if (manual) toast('You have the newest version'); return; }
    if (restEnd || state.editing != null && !document.getElementById('sheet').classList.contains('hidden')) return;
    if (!manual && store.get('reloadedFor', '') === version) return;
    store.set('reloadedFor', version);
    if (navigator.serviceWorker) { const r = await navigator.serviceWorker.getRegistration(); if (r) await r.update(); }
    location.reload();
  } catch { if (manual) toast('Could not check. Are you online?'); }
}
checkForUpdate(false);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(false); });
