/* ===================================================================
   Saja GPT - spelling dictation for Groep 6
   Works offline; progress optionally syncs across devices via Firebase.
   =================================================================== */
"use strict";

const ALL_MIX = "🌍 Alle categorieën door elkaar";
const LS_STARS = "saja.stars";
const LS_STARMETA = "saja.starmeta";
const LS_SYNC = "saja.sync";
const LS_SPEED = "saja.speed";
const LS_SESSION = "saja.session";
const LS_DONE = "saja.done";
const LS_VISITED = "saja.visited";

const COMPLIMENTS = [
  "Goed gedaan!", "Top!", "Wat knap!", "Super!", "Helemaal goed!",
  "Prima werk!", "Je kunt het!", "Fantastisch!", "Wauw, knap hoor!",
];

const state = {
  data: null,
  stars: new Set(),
  starMeta: {},           // word -> {s:1 starred | 0 removed, t: epoch ms}
  sync: null,             // {url, code}
  speed: 1.0,
  track: true,
  done: {},               // category -> {d:1 finished | 0 not, t: epoch ms}
  visited: {},            // category -> {n: times started, f: first ms, t: last ms}
  sessions: {},           // category -> unfinished snapshot, or a {cleared} tombstone
  cat: "",                // category of the running session
  mode: "all",            // "all" | "star"
  activity: "practice",   // "practice" | "test"
  words: [],              // [{word, status, typed, attempts, firstTry}]
  index: 0,
  label: "",
  totalAtStart: 0,
  awaitingNext: false,
  totalAttempts: 0,
  audioToken: 0,
  audio: null,
  player: null,
  audioUnlocked: false,
};

/* ---------------------------------------------------------------
   Tiny helpers
   --------------------------------------------------------------- */
const $ = (id) => document.getElementById(id);
const app = () => $("app");

function show(tplId) {
  const tpl = $(tplId);
  const node = tpl.content.cloneNode(true);
  app().innerHTML = "";
  app().appendChild(node);
}

function lsGet(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch (e) {
    return fallback;
  }
}

function lsSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    /* private mode / full disk: stay silent, app still works */
  }
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/* ---------------------------------------------------------------
   Word data
   --------------------------------------------------------------- */
function categoryNames() {
  return Object.keys(state.data.categories);
}

function allWords() {
  const out = [];
  for (const list of Object.values(state.data.categories)) {
    for (const w of list) out.push(w);
  }
  return out;
}

function wordsForCategory(cat) {
  if (!cat || cat === ALL_MIX) return allWords();
  return (state.data.categories[cat] || []).slice();
}

function starredForCategory(cat) {
  const seen = new Set();
  return wordsForCategory(cat).filter((w) => {
    const k = w.toLowerCase();
    if (!state.stars.has(k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/* Temporary backfill for old progress: before visited/finished history was
   tracked, many categories only show evidence through a large star list. */
function markStarHeavyCategoriesDone() {
  const now = Date.now();
  let changed = false;
  for (const cat of categoryNames()) {
    if (isDone(cat)) continue;
    if (starredForCategory(cat).length <= 10) continue;
    state.done[cat] = { d: 1, t: now };
    changed = true;
  }
  if (!changed) return false;
  lsSet(LS_DONE, state.done);
  pushProgress();
  return true;
}

function translation(word, table) {
  if (!table) return "";
  const w = (word || "").trim().toLowerCase();
  let g = table[w];
  if (g) return g;
  // Forgiving fallbacks so simple inflections still show a hint.
  const suffixes = ["tje", "etje", "pje", "je", "en", "s", "e"];
  for (const suf of suffixes) {
    if (w.endsWith(suf) && w.length - suf.length >= 3) {
      const stem = w.slice(0, w.length - suf.length);
      for (const cand of [stem, stem + "e", stem.length > 3 ? stem.slice(0, -1) : stem]) {
        g = table[cand];
        if (g) return g;
      }
    }
  }
  return "";
}

/* ---------------------------------------------------------------
   Letter comparison (same rules as the desktop app)
   --------------------------------------------------------------- */
function diffLetters(typed, correct) {
  const t = [];
  const c = [];
  const n = Math.max(typed.length, correct.length);
  for (let i = 0; i < n; i++) {
    const a = typed[i];
    const b = correct[i];
    if (a !== undefined) t.push([a, a === b]);
    if (b !== undefined) c.push([b, a === b]);
  }
  return [t, c];
}

/* ---------------------------------------------------------------
   Speech: pre-made MP3 first, browser voice as fallback
   --------------------------------------------------------------- */

function audioUrl(word) {
  const id = state.data.audio && state.data.audio[word.toLowerCase()];
  return id ? "audio/" + id + ".mp3" : null;
}

// iOS Safari only allows audio that starts inside a real user gesture. We keep
// ONE <audio> element for the whole app and unlock it on the first tap, so every
// later playback (including auto-speak on a new word) is allowed.
function audioElement() {
  if (!state.player) {
    const a = new Audio();
    a.preload = "auto";
    a.playsInline = true;
    state.player = a;
  }
  return state.player;
}

function unlockAudio() {
  if (state.audioUnlocked) return;
  state.audioUnlocked = true;
  const a = audioElement();
  a.muted = true;
  const p = a.play();
  if (p && typeof p.catch === "function") p.catch(() => {});
  try { a.pause(); } catch (e) { /* ignore */ }
  a.muted = false;
  try { window.speechSynthesis.getVoices(); } catch (e) { /* ignore */ }
}

function stopSpeech() {
  state.audioToken++;
  if (state.player) {
    try { state.player.pause(); } catch (e) { /* ignore */ }
  }
  state.audio = null;
  try { window.speechSynthesis.cancel(); } catch (e) { /* ignore */ }
}

/* The recorded voice is much clearer than the device's built-in one, so when we
   have to fall back, say so instead of letting it look like bad audio. */
function showAudioWarning(on) {
  const el = document.getElementById("audio-warn");
  if (!el) return;
  el.textContent = on
    ? "⚠️ Kon de opgenomen stem niet laden — je hoort nu de stem van dit apparaat."
    : "";
  el.hidden = !on;
}

function speakBrowser(word, token) {
  if (!("speechSynthesis" in window)) return;
  try {
    const u = new SpeechSynthesisUtterance(word);
    u.lang = "nl-NL";
    u.rate = Math.max(0.4, Math.min(1.4, state.speed));
    const voices = window.speechSynthesis.getVoices() || [];
    const nl = voices.find((v) => /^nl/i.test(v.lang));
    if (nl) u.voice = nl;
    if (token === state.audioToken) window.speechSynthesis.speak(u);
  } catch (e) { /* nothing else we can do */ }
}

function speak(word) {
  if (!word) return;
  stopSpeech();
  const token = state.audioToken;

  const url = audioUrl(word);
  // No recording for this text (e.g. a whole sentence) is expected, not a fault.
  if (!url) { speakBrowser(word, token); return; }
  /* One failed word must produce at most one spoken fallback: the error event
     and the rejected play() promise both fire for the same failure, and two
     calls would say the word twice. */
  let spoken = false;
  const fallback = () => {
    if (spoken || token !== state.audioToken) return;
    spoken = true;
    showAudioWarning(true);
    speakBrowser(word, token);
  };
  const a = audioElement();
  a.onerror = fallback;
  a.src = url;
  a.currentTime = 0;
  a.playbackRate = Math.max(0.5, Math.min(1.4, state.speed));
  state.audio = a;
  const p = a.play();
  if (p && typeof p.catch === "function") {
    p.catch((err) => {
      /* Neither autoplay rules nor an interruption by the next word mean the
         recording is broken — speaking then would talk over good audio. */
      const name = err && err.name;
      if (name === "NotAllowedError" || name === "AbortError") return;
      fallback();
    });
  } else {
    showAudioWarning(false);
  }
  a.onplaying = () => { spoken = true; showAudioWarning(false); };
}

function prefetch(words) {
  for (const w of words) {
    const url = w ? audioUrl(w) : null;
    if (!url) continue;
    const a = new Audio();
    a.preload = "auto";
    a.src = url;
  }
}

/* ---------------------------------------------------------------
   Starred words + cross-device sync
   --------------------------------------------------------------- */
/* Every star change is stamped, and un-starring leaves a tombstone ({s:0}).
   Without those tombstones a merge can only ever add words, so a word removed
   on the iPad came straight back from the laptop on the next sync. */
function markStar(word, starred) {
  const k = String(word).trim().toLowerCase();
  if (!k) return;
  if (starred) state.stars.add(k); else state.stars.delete(k);
  state.starMeta[k] = { s: starred ? 1 : 0, t: Date.now() };
}

/* Older devices (and file backups) only send a plain word list. Treat those as
   "starred, long ago" so a newer un-star on this device still wins. */
function metaFromList(list) {
  const out = {};
  for (const w of list || []) {
    const k = String(w).trim().toLowerCase();
    if (k) out[k] = { s: 1, t: 0 };
  }
  return out;
}

/* Both stars and finished categories are merged the same way: each entry
   carries the moment it was set, and the most recent change wins. Without this
   an un-star (or a re-opened category) on one device is undone by the next
   sync from another one. */
function mergeStamped(local, remote, field) {
  const out = {};
  for (const k of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const a = local[k], b = remote[k];
    if (!a || !b) { out[k] = a || b; continue; }
    if (b.t > a.t) out[k] = b;
    else if (a.t > b.t) out[k] = a;
    else out[k] = (a[field] || b[field]) ? { [field]: 1, t: a.t } : a;
  }
  return out;
}

function mergeMeta(local, remote) {
  return mergeStamped(local, remote, "s");
}

function starsFromMeta(meta) {
  return new Set(Object.keys(meta).filter((k) => meta[k].s === 1));
}

/* ---------------------------------------------------------------
   Finished categories, and picking up an unfinished one again
   --------------------------------------------------------------- */
function markDone(cat, finished) {
  if (!cat) return;
  state.done[cat] = { d: finished ? 1 : 0, t: Date.now() };
  lsSet(LS_DONE, state.done);
}

function isDone(cat) {
  const e = state.done[cat];
  return !!(e && e.d === 1);
}

function doneAt(cat) {
  const e = state.done[cat];
  return e && e.d === 1 ? e.t : 0;
}

/* "Visited" is remembered separately from "finished" and from the half-finished
   round. A round that is finished, or stopped and cleared, leaves no session
   behind, so without this a category she had already worked on looked untouched. */
function markVisited(cat) {
  if (!cat || cat === ALL_MIX) return;
  const e = state.visited[cat] || { n: 0, f: 0, t: 0 };
  const now = Date.now();
  state.visited[cat] = { n: (e.n || 0) + 1, f: e.f || now, t: now };
  lsSet(LS_VISITED, state.visited);
}

function wasVisited(cat) {
  const e = state.visited[cat];
  return !!(e && e.n > 0);
}

function visitedInfo(cat) {
  return state.visited[cat] || null;
}

/* Devices merge by keeping the highest number of visits, the earliest first
   time and the latest last time, so no device can lose another's history. */
function mergeVisited(local, remote) {
  const out = {};
  for (const k of new Set([...Object.keys(local || {}), ...Object.keys(remote || {})])) {
    const a = (local && local[k]) || {};
    const b = (remote && remote[k]) || {};
    const firsts = [a.f, b.f].filter((x) => typeof x === "number" && x > 0);
    out[k] = {
      n: Math.max(Number(a.n) || 0, Number(b.n) || 0),
      f: firsts.length ? Math.min(...firsts) : 0,
      t: Math.max(Number(a.t) || 0, Number(b.t) || 0),
    };
  }
  return out;
}

/* " op 3 maart" — a bare timestamp means nothing to a nine-year-old. */
function dateText(t) {
  if (!t) return "";
  try {
    return " op " + new Date(t).toLocaleDateString("nl-NL",
      { day: "numeric", month: "long" });
  } catch (e) {
    return "";
  }
}

/* Everything needed to carry on later, on this device or another one. */
function sessionSnapshot() {
  if (!state.words.length) return null;
  return {
    cat: state.cat,
    mode: state.mode,
    activity: state.activity,
    label: state.label,
    track: state.track,
    index: state.index,
    totalAtStart: state.totalAtStart,
    totalAttempts: state.totalAttempts,
    words: state.words.map((w) => ({
      word: w.word, status: w.status, typed: w.typed,
      attempts: w.attempts, firstTry: w.firstTry,
    })),
    t: Date.now(),
  };
}

function sessionRemaining(s) {
  if (!s || !s.words) return 0;
  if (s.activity === "test") return s.words.filter((w) => w.status === "new").length;
  return s.words.filter((w) => (s.track ? w.status !== "correct" : w.status === "new")).length;
}

/* A snapshot is only useful if it is unfinished and still matches the word
   list we have now — data.json grows, and old saves must not crash the app. */
function validSession(s) {
  if (!s || s.cleared) return null;
  if (!Array.isArray(s.words) || !s.words.length) return null;
  if (!s.words.every((w) => w && typeof w.word === "string")) return null;
  if (sessionRemaining(s) === 0 && s.activity !== "test") return null;
  return s;
}

/* Each category keeps its own half-finished round, so stopping halfway
   through one category never throws away progress in another. */
function sessionKey(cat, activity) {
  return activity === "test" ? "__saja_test__:" + encodeURIComponent(cat).replace(/\./g, "%2E") : cat;
}

function savedFor(cat, activity = "practice") {
  return validSession(state.sessions[sessionKey(cat, activity)]);
}

function saveSessions() {
  lsSet(LS_SESSION, state.sessions);
  pushProgress();
}

function saveSession() {
  const snap = sessionSnapshot();
  if (!snap) return;
  state.sessions[sessionKey(snap.cat, snap.activity)] = snap;
  saveSessions();
}

/* Clearing leaves a stamped tombstone; without one, another device's older
   copy of the same round would simply come back on the next sync. */
function clearSession(cat = state.cat, activity = state.activity) {
  const key = sessionKey(cat, activity);
  state.sessions[key] = { cat: key, cleared: true, t: Date.now() };
  saveSessions();
}

/* Newest decision per category wins, exactly like the finished flags. */
function mergeSessions(local, remote) {
  const out = { ...(local || {}) };
  for (const [cat, r] of Object.entries(remote || {})) {
    if (!r || typeof r !== "object") continue;
    const l = out[cat];
    if (!l || (r.t || 0) > (l.t || 0)) out[cat] = r;
  }
  return out;
}

/* Older builds stored one global snapshot. Give it a home under its own
   category rather than dropping the round she was in the middle of. */
function sessionsFromStored(v) {
  if (!v || typeof v !== "object") return {};
  if (Array.isArray(v.words)) return v.cat ? { [v.cat]: v } : {};
  return v;
}

function saveStars() {
  lsSet(LS_STARS, [...state.stars].sort());
  lsSet(LS_STARMETA, state.starMeta);
  pushProgress();
}

function syncEndpoint() {
  if (!state.sync || !state.sync.url || !state.sync.code) return null;
  const base = state.sync.url.replace(/\/+$/, "");
  const code = encodeURIComponent(state.sync.code.trim());
  return `${base}/saja/${code}.json`;
}

// Firebase object keys cannot contain these characters; category names can.
const SYNC_KEY_PREFIX = "__saja_cat__:";
function syncCategoryKeys(entries, encode) {
  const out = {};
  for (const [key, value] of Object.entries(entries || {})) {
    let mapped = key;
    if (encode && (key.startsWith(SYNC_KEY_PREFIX) || /[.#$[\]/\u0000-\u001f\u007f]/.test(key))) {
      mapped = SYNC_KEY_PREFIX + encodeURIComponent(key).replace(/\./g, "%2E");
    } else if (!encode && key.startsWith(SYNC_KEY_PREFIX)) {
      try { mapped = decodeURIComponent(key.slice(SYNC_KEY_PREFIX.length)); }
      catch (e) { console.warn("Invalid synced category key:", key); }
    }
    out[mapped] = value;
  }
  return out;
}

async function pullProgress() {
  const url = syncEndpoint();
  if (!url) return { ok: false, reason: "off" };
  try {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) return { ok: false, reason: "http " + r.status };
    const body = await r.json();
    const remoteList = (body && body.starred) || [];
    const remoteMeta = (body && body.meta) || metaFromList(remoteList);

    const before = new Set(state.stars);
    state.starMeta = mergeMeta(state.starMeta, remoteMeta);
    state.stars = starsFromMeta(state.starMeta);

    let added = 0, removed = 0;
    for (const k of state.stars) if (!before.has(k)) added++;
    for (const k of before) if (!state.stars.has(k)) removed++;
    if (added || removed) {
      lsSet(LS_STARS, [...state.stars].sort());
      lsSet(LS_STARMETA, state.starMeta);
    }

    // Which categories are finished, newest decision per category wins.
    const doneBefore = JSON.stringify(state.done);
    state.done = mergeStamped(state.done, syncCategoryKeys(body && body.done, false), "d");
    const doneChanged = JSON.stringify(state.done) !== doneBefore;
    if (doneChanged) lsSet(LS_DONE, state.done);

    // Which categories she has ever opened, merged the same forgiving way.
    const seenBefore = JSON.stringify(state.visited);
    state.visited = mergeVisited(state.visited, syncCategoryKeys(body && body.visited, false));
    if (JSON.stringify(state.visited) !== seenBefore) lsSet(LS_VISITED, state.visited);

    /* Half-finished rounds are kept per category, so stopping in one
       category never discards the round saved for another. */
    const sessBefore = JSON.stringify(state.sessions);
    const remoteSessions = sessionsFromStored(
      (body && (body.sessions || body.session)) || {}
    );
    state.sessions = mergeSessions(state.sessions, syncCategoryKeys(remoteSessions, false));
    const resumed = JSON.stringify(state.sessions) !== sessBefore;
    if (resumed) lsSet(LS_SESSION, state.sessions);

    return { ok: true, added, removed, doneChanged, resumed, remote: remoteList.length };
  } catch (e) {
    return { ok: false, reason: String(e.message || e) };
  }
}

async function pushProgress() {
  const url = syncEndpoint();
  if (!url) return { ok: false, reason: "off" };
  try {
    const r = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        starred: [...state.stars].sort(),
        meta: state.starMeta,
        done: syncCategoryKeys(state.done, true),
        visited: syncCategoryKeys(state.visited, true),
        session: syncCategoryKeys(state.sessions, true),
        sessions: syncCategoryKeys(state.sessions, true),
        updated: Date.now(),
      }),
    });
    return r.ok ? { ok: true } : { ok: false, reason: "http " + r.status };
  } catch (e) {
    return { ok: false, reason: String(e.message || e) };
  }
}

/* "3 added, 1 removed" — removals only became possible with tombstones, so
   they need saying out loud or a vanished word looks like a bug. */
function syncChangeText(res) {
  const bits = [];
  if (res.added) bits.push(`${res.added} added`);
  if (res.removed) bits.push(`${res.removed} removed`);
  if (res.resumed) bits.push("unfinished practice picked up");
  if (res.doneChanged) bits.push("finished categories updated");
  return bits.length ? bits.join(", ") + "." : "";
}

async function syncNow() {
  const pulled = await pullProgress();
  if (!pulled.ok) return pulled;
  const pushed = await pushProgress();
  return pushed.ok
    ? { ok: true, added: pulled.added, removed: pulled.removed,
        doneChanged: pulled.doneChanged, resumed: pulled.resumed }
    : pushed;
}

/* ---------------------------------------------------------------
   Backup: write the stars to a file, and read one back in
   --------------------------------------------------------------- */
const STAR_FILE_NAME = "Saja_sterwoorden.json";

/* Every word in the list, so a backup can't smuggle in words that
   would sit in the star list forever without ever being practised. */
function knownWords() {
  const set = new Set();
  const cats = (state.data && state.data.categories) || {};
  for (const list of Object.values(cats)) {
    for (const w of list) set.add(String(w).trim().toLowerCase());
  }
  return set;
}

/* Deliberately the same shape the macOS app writes, so a single
   file works in both places. */
function exportStars() {
  const words = [...state.stars].sort();
  const body = { starred_words: words, done: state.done };
  const blob = new Blob([JSON.stringify(body, null, 2)],
                        { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = STAR_FILE_NAME;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Safari still needs the blob a moment after the click.
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return words.length;
}

/* Accepts the macOS format, the sync format, or a bare list. */
function wordsFromBackup(data) {
  const list = Array.isArray(data) ? data
    : data && Array.isArray(data.starred_words) ? data.starred_words
    : data && Array.isArray(data.starred) ? data.starred
    : null;
  if (!list) return null;
  return list.map((w) => String(w).trim().toLowerCase()).filter(Boolean);
}

async function importStars(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (e) {
    return { ok: false, reason: "I couldn't read that file" };
  }
  const words = wordsFromBackup(data);
  if (!words) return { ok: false, reason: "there are no starred words in it" };

  const known = knownWords();
  let added = 0, skipped = 0;
  for (const w of words) {
    if (!known.has(w)) { skipped++; continue; }
    if (!state.stars.has(w)) { markStar(w, true); added++; }
  }
  if (added) saveStars();

  // Finished categories travel with the file too, for anyone not using sync.
  let doneAdded = 0;
  if (data && data.done && typeof data.done === "object") {
    const before = JSON.stringify(state.done);
    state.done = mergeStamped(state.done, data.done, "d");
    if (JSON.stringify(state.done) !== before) {
      lsSet(LS_DONE, state.done);
      doneAdded = 1;
      pushProgress();
    }
  }
  return { ok: true, added, skipped, doneAdded, total: words.length };
}

/* ---------------------------------------------------------------
   Speed label
   --------------------------------------------------------------- */
function speedText() {
  const v = state.speed;
  if (v <= 0.5) return "🐢 Heel langzaam";
  if (v <= 0.75) return "🚶 Rustig";
  if (v <= 1.0) return "🙂 Normaal";
  return "🐇 Snel";
}

function wireSpeed(sliderId, labelId) {
  const s = $(sliderId);
  const l = $(labelId);
  if (!s) return;
  s.value = String(state.speed);
  if (l) l.textContent = speedText();
  s.addEventListener("input", () => {
    state.speed = parseFloat(s.value);
    lsSet(LS_SPEED, state.speed);
    if (l) l.textContent = speedText();
  });
}

/* ---------------------------------------------------------------
   HOME
   --------------------------------------------------------------- */
function showHome() {
  stopSpeech();
  show("tpl-home");

  const sel = $("category");
  const optionLabel = (name) =>
    (isDone(name) ? "✅ " : savedFor(name) || savedFor(name, "test") ? "▶️ " : wasVisited(name) ? "👀 " : "") +
    name +
    ` (${wordsForCategory(name).length} woorden)`;
  for (const name of [ALL_MIX, ...categoryNames()]) {
    const o = document.createElement("option");
    o.value = name;
    o.textContent = optionLabel(name);
    sel.appendChild(o);
  }
  sel.value = lsGet("saja.cat", ALL_MIX);

  const relabelOptions = () => {
    for (const o of sel.options) o.textContent = optionLabel(o.value);
  };

  const refresh = () => {
    const cat = sel.value;
    const total = wordsForCategory(cat).length;
    const starred = starredForCategory(cat).length;
    const names = categoryNames();
    const doneN = names.filter(isDone).length;
    const busyN = names.filter((n) => !isDone(n) && (savedFor(n) || savedFor(n, "test"))).length;
    const seenN = names.filter((n) => !isDone(n) && !savedFor(n) && !savedFor(n, "test") && wasVisited(n)).length;
    $("cat-progress").textContent =
      `✅ ${doneN} van de ${names.length} categorieën af` +
      (busyN ? ` · ▶️ ${busyN} mee bezig` : "") +
      (seenN ? ` · 👀 ${seenN} al eens geoefend` : "");
    $("cat-count").textContent = `Deze categorie heeft ${total} woorden.`;
    const seen = visitedInfo(cat);
    $("done-note").textContent = isDone(cat)
      ? `✅ Deze had je al af${dateText(doneAt(cat))}.`
      : seen && seen.n
      ? `👀 Hier heb je al ${seen.n} keer geoefend, laatst${dateText(seen.t)}.`
      : "";
    $("btn-undone").hidden = !isDone(cat);
    $("star-note").textContent = starred
      ? `⭐ Je hebt hier ${starred} sterwoord${starred === 1 ? "" : "en"} om te oefenen.`
      : "⭐ Nog geen sterwoorden in deze categorie.";
    $("btn-all").textContent = `Alle ${total} woorden`;
    $("btn-star").textContent = `⭐ ${starred} sterwoorden`;
    $("btn-star").disabled = starred === 0;
    lsSet("saja.cat", cat);
    refreshResume();
  };

  /* The offer to carry on belongs to the category she is looking at, so
     picking a different one shows that category's own half-finished round. */
  const refreshResume = () => {
    const practice = savedFor(sel.value);
    const test = savedFor(sel.value, "test");
    $("resume-card").hidden = !practice && !test;
    for (const [saved, textId, buttonId, name] of [
      [practice, "resume-text", "btn-resume", "oefening"],
      [test, "resume-test-text", "btn-resume-test", "toets"],
    ]) {
      $(textId).hidden = $(buttonId).hidden = !saved;
      if (!saved) continue;
      const left = sessionRemaining(saved);
      $(textId).textContent = left
        ? `Je ${name} "${saved.label}": nog ${left} woord${left === 1 ? "" : "en"} te doen.`
        : `Je toets "${saved.label}" is klaar. Bekijk je score!`;
    }
  };

  $("btn-resume").addEventListener("click", () => {
    const saved = savedFor(sel.value);
    if (saved) resumeQuiz(saved);
  });
  $("btn-resume-test").addEventListener("click", () => {
    const saved = savedFor(sel.value, "test");
    if (saved) resumeQuiz(saved);
  });

  $("btn-undone").addEventListener("click", () => {
    markDone(sel.value, false);
    pushProgress();
    relabelOptions();
    refresh();
  });

  let mode = lsGet("saja.mode", "all");
  const markMode = () => {
    $("btn-all").classList.toggle("btn-blue", mode === "all");
    $("btn-all").classList.toggle("btn-grey", mode !== "all");
    $("btn-star").classList.toggle("btn-yellow", mode === "star");
    $("btn-star").classList.toggle("btn-grey", mode !== "star");
    $("count-hint").textContent = mode === "star"
      ? "Je oefent alleen je sterwoorden van deze categorie."
      : "Je oefent alle woorden van deze categorie.";
  };

  sel.addEventListener("change", () => { refresh(); markMode(); });
  $("btn-all").addEventListener("click", () => { mode = "all"; lsSet("saja.mode", mode); markMode(); });
  $("btn-star").addEventListener("click", () => { mode = "star"; lsSet("saja.mode", mode); markMode(); });

  $("track").checked = state.track;
  $("track").addEventListener("change", () => {
    state.track = $("track").checked;
  });

  wireSpeed("speed", "speed-label");
  // Demo a real word from the chosen category, so the sample uses the same
  // pre-made MP3 Saja will actually hear. The old fixed sentence had no MP3,
  // so it always fell back to the browser voice and sounded far worse.
  $("btn-testvoice").addEventListener("click", () => {
    const pool = wordsForCategory(sel.value).filter((w) => audioUrl(w));
    speak(pool.length
      ? pool[Math.floor(Math.random() * pool.length)]
      : "hallo, dit is de stem");
  });
  $("btn-start").addEventListener("click", () => startQuiz(sel.value, mode));
  $("btn-start-test").addEventListener("click", () => showTestSetup(sel.value));
  $("btn-settings").addEventListener("click", showSettings);

  $("sync-state").textContent = syncEndpoint()
    ? "☁️ Progress is shared between devices."
    : "📱 Progress is saved on this device only.";

  refresh();
  markMode();
}

function testWords(cat) {
  const seen = new Set();
  return wordsForCategory(cat).filter((word) => {
    const key = word.trim().toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function showTestSetup(selectedCat) {
  stopSpeech();
  show("tpl-test-setup");
  const sel = $("test-category");
  for (const name of categoryNames()) {
    const o = document.createElement("option");
    const count = testWords(name).length;
    o.value = name;
    o.textContent = `${name} (${count} woord${count === 1 ? "" : "en"})`;
    sel.appendChild(o);
  }
  sel.value = categoryNames().includes(selectedCat) ? selectedCat : "";

  const refresh = () => {
    const count = sel.value ? testWords(sel.value).length : 0;
    $("test-count").textContent = sel.value
      ? `Deze toets heeft ${count} woord${count === 1 ? "" : "en"}.`
      : "Kies één categorie voor je toets.";
    $("btn-confirm-test").disabled = !count;
  };
  sel.addEventListener("change", refresh);
  $("btn-confirm-test").addEventListener("click", () => {
    if (!sel.value || !testWords(sel.value).length) return;
    lsSet("saja.cat", sel.value);
    startQuiz(sel.value, "all", "test");
  });
  $("btn-test-back").addEventListener("click", showHome);
  refresh();
}

/* ---------------------------------------------------------------
   QUIZ
   --------------------------------------------------------------- */
function startQuiz(cat, mode, activity = "practice") {
  let pool;
  if (mode === "star") {
    pool = starredForCategory(cat);
    if (!pool.length) {
      alert("Nog geen sterwoorden in deze categorie.\n\n" +
            "Woorden die fout gaan komen hier vanzelf bij te staan.");
      return;
    }
    state.label = "⭐ " + (cat === ALL_MIX ? "Alle categorieën" : cat);
  } else {
    pool = wordsForCategory(cat);
    state.label = cat === ALL_MIX ? "Alle categorieën" : cat;
  }
  if (activity === "test") {
    pool = testWords(cat);
  }
  if (!pool.length) {
    alert("Deze categorie heeft geen woorden.");
    return;
  }

  state.words = shuffle(pool).map((w) => ({
    word: activity === "test" ? w.trim().toLowerCase() : w.toLowerCase(),
    status: "new", typed: "", attempts: 0, firstTry: false,
  }));
  state.cat = cat;
  state.mode = mode;
  state.activity = activity;
  state.index = 0;
  state.totalAtStart = state.words.length;
  state.totalAttempts = 0;
  markVisited(cat);
  saveSession();
  showPractice();
  prefetch(state.words.slice(0, 6).map((i) => i.word));
}

/* Carry on from where she stopped, even if that was on another device. */
function resumeQuiz(s) {
  state.cat = s.cat;
  state.mode = s.mode;
  state.activity = s.activity === "test" ? "test" : "practice";
  state.track = s.track !== false;
  state.label = s.label;
  state.words = s.words.map((w) => ({
    word: w.word, status: w.status || "new", typed: w.typed || "",
    attempts: w.attempts || 0, firstTry: !!w.firstTry,
  }));
  state.index = Math.min(Math.max(0, s.index | 0), state.words.length - 1);
  state.totalAtStart = s.totalAtStart || state.words.length;
  state.totalAttempts = s.totalAttempts || 0;
  state.sessions[sessionKey(s.cat, state.activity)] = s;
  if (state.activity === "test" && current().status !== "new") {
    const next = unfinishedIndexes()[0];
    if (next === undefined) { showResult(); return; }
    state.index = next;
  }
  showPractice();
  prefetch(state.words.slice(state.index, state.index + 6).map((i) => i.word));
}

const current = () => state.words[state.index] || null;
const firstTryCorrect = () => state.words.filter((w) => w.firstTry).length;
const correctCount = () => state.words.filter((w) => w.status === "correct").length;
const answeredCount = () => state.words.filter((w) => w.status !== "new").length;

function unfinishedIndexes() {
  const n = state.words.length;
  if (!n) return [];
  const out = [];
  for (let step = 1; step <= n; step++) {
    const i = (state.index + step) % n;
    const w = state.words[i];
    const done = state.activity === "test" ? w.status !== "new"
      : state.track ? w.status === "correct" : w.status !== "new";
    if (!done) out.push(i);
  }
  return out;
}

function sessionFinished() {
  return state.words.length > 0 && unfinishedIndexes().length === 0;
}

function scoreText() {
  return `⭐ ${firstTryCorrect()} / ${state.totalAtStart}`;
}

function showPractice() {
  show("tpl-practice");
  const item = current();

  $("chip").textContent = (state.activity === "test" ? "📝 Toets: " : "📖 ") + state.label;
  $("score").textContent = state.activity === "test" ? "" : scoreText();

  const done = state.activity === "test" ? answeredCount() : correctCount();
  const total = state.totalAtStart || 1;
  $("prog").style.width = Math.round((done / total) * 100) + "%";
  $("prog-text").textContent =
    state.activity === "test"
      ? `Woord ${state.index + 1} van de ${state.totalAtStart} · ${done} gemaakt`
      : `Woord ${state.index + 1} van de ${state.totalAtStart}      ✔️ ${done} goed`;

  const status = item ? item.status : "new";
  $("prompt").textContent = {
    new: "Typ hier het woord:",
    correct: "✔️ Dit woord had je goed — je mag het nog eens proberen:",
    wrong: "❌ Dit woord ging fout — probeer het opnieuw:",
  }[status];
  $("entry-border").style.background = {
    new: "var(--blue-lt)", correct: "var(--green)", wrong: "var(--red)",
  }[status];

  const entry = $("entry");
  entry.value = "";
  entry.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); handleEnter(); }
  });
  setTimeout(() => entry.focus(), 50);

  wireSpeed("speed2", "speed-label2");

  $("btn-listen").addEventListener("click", () => speak(item ? item.word : ""));
  $("btn-prev").addEventListener("click", previousWord);
  $("btn-skip").addEventListener("click", skipWord);
  $("btn-stop").addEventListener("click", showHome);
  $("btn-starword").addEventListener("click", toggleStar);
  $("btn-action").addEventListener("click", () => {
    if (sessionFinished()) showResult();
    else if (state.awaitingNext) nextWord();
    else checkAnswer();
  });

  state.awaitingNext = false;
  refreshStarButton();
  refreshNav();
  refreshAction();

  stopSpeech();
  const token = ++state.audioToken;
  setTimeout(() => { if (token === state.audioToken && item) speak(item.word); }, 350);
  prefetch(state.words.slice(state.index, state.index + 4).map((i) => i.word));
}

function handleEnter() {
  const entry = $("entry");
  if (state.awaitingNext) {
    if (sessionFinished()) showResult(); else nextWord();
  } else if (!entry.value.trim()) {
    speak(current() ? current().word : "");
  } else {
    checkAnswer();
  }
}

function refreshAction() {
  const b = $("btn-action");
  if (!b) return;
  b.classList.remove("btn-green", "btn-blue", "btn-purple");
  if (sessionFinished()) {
    b.textContent = "🏁 Bekijk je score";
    b.classList.add("btn-purple");
  } else if (state.awaitingNext) {
    b.textContent = "Volgende ➡️";
    b.classList.add("btn-blue");
  } else {
    b.textContent = "✅ Nakijken";
    b.classList.add("btn-green");
  }
}

function refreshNav() {
  const many = state.words.length > 1;
  $("btn-prev").hidden = state.activity === "test";
  $("btn-skip").hidden = state.activity === "test";
  $("btn-prev").disabled = !many || state.activity === "test";
  $("btn-skip").disabled = !many || state.activity === "test";
}

function refreshStarButton() {
  const item = current();
  const b = $("btn-starword");
  if (!b || !item) return;
  const on = state.stars.has(item.word);
  b.textContent = on ? "⭐ Ster staat aan" : "☆ Zet ster aan";
  b.classList.toggle("btn-yellow", on);
  b.classList.toggle("btn-grey", !on);
  /* A star can only be added, never taken off here. Saja should not be able to
     drop a word out of her practice list; only a grown-up can, from Settings. */
  b.disabled = on;
}

function toggleStar() {
  const item = current();
  if (!item) return;
  if (state.stars.has(item.word)) return;
  markStar(item.word, true);
  saveStars();
  refreshStarButton();
}

function checkAnswer() {
  const entry = $("entry");
  const typed = entry.value.trim().toLowerCase();
  const item = current();
  if (!item) return;
  if (state.activity === "test" && item.status !== "new") return;
  if (!typed) { speak(item.word); return; }

  entry.readOnly = true;
  state.awaitingNext = true;
  state.totalAttempts++;
  item.attempts++;
  item.typed = typed;
  if (item.attempts === 1 && typed === item.word) item.firstTry = true;

  const fb = $("feedback");
  fb.innerHTML = "";
  const box = document.createElement("div");

  if (typed === item.word) {
    item.status = "correct";
    $("entry-border").style.background = "var(--green)";
    box.className = "fb ok";
    const h = document.createElement("h3");
    h.textContent = "🎉 " + pick(COMPLIMENTS);
    const w = document.createElement("p");
    w.className = "word";
    w.textContent = item.word;
    box.append(h, w);
    addHints(box, item.word);
  } else {
    item.status = "wrong";
    $("entry-border").style.background = "var(--red)";
    markStar(item.word, true);
    saveStars();

    box.className = "fb no";
    const h = document.createElement("h4");
    h.textContent = "🧐 Bijna! Kijk goed naar de letters:";
    box.appendChild(h);

    const [tm, cm] = diffLetters(typed, item.word);
    box.appendChild(letterRow("Jij typte:", tm));
    box.appendChild(letterRow("Goed is:", cm));
    addHints(box, item.word);

    const note = document.createElement("p");
    note.className = "note";
    note.textContent = state.track && state.activity !== "test"
      ? "Je komt vanzelf nog een keer bij dit woord terug 🔁"
      : "Onthoud dit woord goed!";
    box.appendChild(note);
    speak(item.word);
  }

  fb.appendChild(box);
  refreshStarButton();
  refreshNav();
  refreshAction();
  $("score").textContent = state.activity === "test" ? "" : scoreText();
  saveSession();
}

function letterRow(label, marks) {
  const row = document.createElement("div");
  row.className = "letters";
  const lab = document.createElement("span");
  lab.className = "lab";
  lab.textContent = label;
  row.appendChild(lab);
  for (const [ch, ok] of marks) {
    const s = document.createElement("span");
    s.className = "lt " + (ok ? "good" : "bad");
    s.textContent = ch;
    row.appendChild(s);
  }
  return row;
}

/* The example sentence must contain the exact word she just practised, so no
   stem fallback here — a near miss would show her a different spelling. */
function sentenceFor(word) {
  const table = state.data.nl;
  if (!table) return "";
  return table[(word || "").trim().toLowerCase()] || "";
}

/* Build the sentence as nodes with the word emphasised, so it stands out
   without dropping raw HTML into the page. */
function sentenceLine(sentence, word) {
  const p = document.createElement("p");
  p.className = "hint nl";
  p.appendChild(document.createTextNode("🇳🇱 In een zin: "));
  const re = new RegExp("(" + word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")", "i");
  const parts = sentence.split(re);
  for (const part of parts) {
    if (!part) continue;
    if (part.toLowerCase() === word.toLowerCase()) {
      const b = document.createElement("b");
      b.textContent = part;
      p.appendChild(b);
    } else {
      p.appendChild(document.createTextNode(part));
    }
  }
  return p;
}

function addHints(box, word) {
  const sentence = sentenceFor(word);
  if (sentence) box.appendChild(sentenceLine(sentence, word));

  const pairs = [
    ["🇬🇧 In het Engels: ", translation(word, state.data.en), "hint"],
    ["🇸🇦 In het Arabisch: ", translation(word, state.data.ar), "hint ar"],
  ];
  for (const [prefix, gloss, cls] of pairs) {
    if (!gloss) continue;
    const p = document.createElement("p");
    p.className = cls;
    p.textContent = prefix + gloss;
    box.appendChild(p);
  }
}

function nextWord() {
  if (state.activity === "test") {
    const next = unfinishedIndexes()[0];
    if (next === undefined) { showResult(); return; }
    state.index = next;
    saveSession();
    showPractice();
    return;
  }
  if (state.words.length < 2) { showPractice(); return; }
  state.index = (state.index + 1) % state.words.length;
  saveSession();
  showPractice();
}

function previousWord() {
  if (state.words.length < 2) { showPractice(); return; }
  state.index = (state.index - 1 + state.words.length) % state.words.length;
  saveSession();
  showPractice();
}

function skipWord() {
  nextWord();
}

/* ---------------------------------------------------------------
   RESULT
   --------------------------------------------------------------- */
function showResult() {
  stopSpeech();
  show("tpl-result");

  // This run is over, so there is nothing left to pick up later. Only a full
  // run counts as "finished": a star round is just the tricky words again.
  if (state.mode === "all" && state.activity === "practice") markDone(state.cat, true);
  clearSession();

  const got = firstTryCorrect();
  const total = state.totalAtStart || 1;
  const pct = got / total;

  let emoji = "🌟", title = "Goed geoefend!";
  if (pct >= 0.9) { emoji = "🏆"; title = "Wauw, bijna alles goed!"; }
  else if (pct >= 0.7) { emoji = "🎉"; title = "Heel knap gedaan!"; }
  else if (pct >= 0.5) { emoji = "💪"; title = "Goed bezig!"; }
  else { emoji = "🌱"; title = "Blijf oefenen, je groeit!"; }

  $("result-emoji").textContent = emoji;
  $("result-title").textContent = title;
  $("result-compliment").textContent = pick(COMPLIMENTS);
  let resultCategory = $("result-category");
  if (!resultCategory) {
    resultCategory = document.createElement("p");
    resultCategory.id = "result-category";
    resultCategory.className = "chip";
    $("result-score").before(resultCategory);
  }
  resultCategory.hidden = state.activity !== "test";
  resultCategory.textContent = `📝 Categorie: ${state.label}`;
  $("result-score").textContent = state.activity === "test"
    ? `${got} / ${total} goed (${Math.round(pct * 100)}%)`
    : `${got} van de ${total} in één keer goed`;

  const wrong = state.words.filter((w) => !w.firstTry).map((w) => w.word);
  const card = $("wrong-card");
  const list = $("wrong-list");
  if (!wrong.length) {
    card.style.display = "none";
  } else {
    for (const w of wrong) {
      const chip = document.createElement("span");
      chip.className = "wordchip";
      chip.textContent = w;
      list.appendChild(chip);
    }
  }

  $("btn-again").addEventListener("click", () => {
    state.words = shuffle(state.words.map((w) => w.word)).map((w) => ({
      word: w, status: "new", typed: "", attempts: 0, firstTry: false,
    }));
    state.index = 0;
    state.totalAtStart = state.words.length;
    state.totalAttempts = 0;
    saveSession();
    showPractice();
  });
  $("btn-home").addEventListener("click", showHome);
}

/* ---------------------------------------------------------------
   SETTINGS / SYNC
   --------------------------------------------------------------- */
function starTotalText() {
  const n = state.stars.size;
  return `You have ${n} starred word${n === 1 ? "" : "s"} saved.`;
}

function emptyNote(text) {
  const p = document.createElement("p");
  p.className = "muted";
  p.textContent = text;
  return p;
}

function showSettings() {
  stopSpeech();
  show("tpl-settings");

  $("fb-url").value = (state.sync && state.sync.url) || "";
  $("fb-code").value = (state.sync && state.sync.code) || "";
  $("star-total").textContent = starTotalText();

  /* Saja can only put stars on. Taking one off is deliberately kept here in
     Settings, away from the practice screen, so it is a grown-up's decision. */
  const renderStarList = () => {
    const box = $("star-list");
    if (!box) return;
    const q = ($("star-search").value || "").trim().toLowerCase();
    const words = [...state.stars].sort().filter((w) => !q || w.includes(q));
    box.textContent = "";
    if (!state.stars.size) {
      box.appendChild(emptyNote("No starred words yet."));
      return;
    }
    if (!words.length) {
      box.appendChild(emptyNote(`No starred word matches “${q}”.`));
      return;
    }
    for (const w of words) {
      const row = document.createElement("div");
      row.className = "star-row";
      const label = document.createElement("span");
      label.textContent = w;
      const del = document.createElement("button");
      del.className = "btn btn-grey star-del";
      del.type = "button";
      del.textContent = "✕";
      del.title = `Remove the star from “${w}”`;
      del.setAttribute("aria-label", `Remove the star from ${w}`);
      del.addEventListener("click", () => {
        markStar(w, false);
        saveStars();
        $("star-total").textContent = starTotalText();
        renderStarList();
      });
      row.appendChild(label);
      row.appendChild(del);
      box.appendChild(row);
    }
  };
  $("star-search").addEventListener("input", renderStarList);
  renderStarList();

  $("btn-save-sync").addEventListener("click", async () => {
    const url = $("fb-url").value.trim();
    const code = $("fb-code").value.trim();
    if (!url || !code) {
      $("sync-msg").textContent = "Please fill in both fields.";
      return;
    }
    state.sync = { url, code };
    lsSet(LS_SYNC, state.sync);
    $("sync-msg").textContent = "Testing…";
    const res = await syncNow();
    $("sync-msg").textContent = res.ok
      ? `✅ It works! ${syncChangeText(res) || "Everything is up to date."}`
      : `❌ Didn't work (${res.reason}). Check the address and the rules in Firebase.`;
    $("star-total").textContent = starTotalText();
  });

  $("btn-clear-sync").addEventListener("click", () => {
    state.sync = null;
    lsSet(LS_SYNC, null);
    $("fb-url").value = "";
    $("fb-code").value = "";
    $("sync-msg").textContent = "Syncing is switched off.";
  });

  $("btn-sync-now").addEventListener("click", async () => {
    $("sync-msg").textContent = "Working…";
    const res = await syncNow();
    $("sync-msg").textContent = res.ok
      ? `✅ Done. ${syncChangeText(res) || "Everything was already up to date."}`
      : `❌ Didn't work (${res.reason}).`;
    $("star-total").textContent = starTotalText();
  });

  $("btn-export-stars").addEventListener("click", () => {
    if (!state.stars.size) {
      $("backup-msg").textContent = "There are no starred words to save yet.";
      return;
    }
    const n = exportStars();
    $("backup-msg").textContent =
      `✅ Saved ${n} starred word${n === 1 ? "" : "s"} to ${STAR_FILE_NAME}.`;
  });

  $("btn-import-stars").addEventListener("click", () => $("star-file").click());

  $("star-file").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    // Let the same file be picked twice in a row.
    e.target.value = "";
    if (!file) return;

    $("backup-msg").textContent = "Reading…";
    const res = await importStars(file);
    if (!res.ok) {
      $("backup-msg").textContent = `❌ Didn't work — ${res.reason}.`;
      return;
    }
    let msg = res.added
      ? `✅ Added ${res.added} new starred word${res.added === 1 ? "" : "s"}.`
      : "✅ Done — you already had all of these.";
    if (res.skipped) {
      msg += ` (${res.skipped} word${res.skipped === 1 ? " is" : "s are"} not in the word list and ${res.skipped === 1 ? "was" : "were"} skipped.)`;
    }
    $("backup-msg").textContent = msg;
    $("star-total").textContent = starTotalText();
  });

  $("btn-back").addEventListener("click", showHome);
}

/* ---------------------------------------------------------------
   Boot
   --------------------------------------------------------------- */
async function boot() {
  state.stars = new Set(lsGet(LS_STARS, []));
  // Stars saved before tombstones existed get t:0, so any later change wins.
  state.starMeta = lsGet(LS_STARMETA, null) || metaFromList([...state.stars]);
  state.stars = starsFromMeta(state.starMeta);
  state.sync = lsGet(LS_SYNC, null);
  state.speed = lsGet(LS_SPEED, 1.0);
  // Always start with "keep practising" on. Saja can switch it off for one
  // round, but the next time the app opens it is back on - it is the setting
  // that actually makes her finish a category.
  state.track = true;
  state.done = lsGet(LS_DONE, {}) || {};
  state.visited = lsGet(LS_VISITED, {}) || {};
  state.sessions = sessionsFromStored(lsGet(LS_SESSION, null));

  try {
    const r = await fetch("data.json", { cache: "default" });
    state.data = await r.json();
  } catch (e) {
    app().innerHTML =
      '<div class="card"><h2>Oeps</h2><p class="muted">De woordenlijst kon niet geladen worden. ' +
      "Controleer je internetverbinding en probeer het opnieuw.</p></div>";
    return;
  }

  markStarHeavyCategoriesDone();
  showHome();
  // Merge any progress made on other devices, quietly.
  if (syncEndpoint()) {
    const res = await pullProgress();
    if (res.ok && (res.added || res.removed || res.doneChanged || res.resumed)) showHome();
  }
}

document.addEventListener("DOMContentLoaded", boot);
["pointerdown", "touchstart", "keydown"].forEach((evt) => {
  document.addEventListener(evt, unlockAudio, { once: true, capture: true });
});

if ("serviceWorker" in navigator) {
  let hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController) { hadController = true; return; }
    if ($("update-banner")) return;
    const banner = document.createElement("div");
    banner.id = "update-banner";
    banner.className = "update-banner";
    banner.setAttribute("role", "status");
    const message = document.createElement("span");
    message.textContent = "Er is een nieuwe versie. Maak je woord eerst af.";
    const button = document.createElement("button");
    button.className = "btn btn-purple";
    button.textContent = "🔄 Nieuwe versie laden";
    button.addEventListener("click", () => window.location.reload());
    banner.append(message, button);
    document.body.prepend(banner);
  });
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js", { updateViaCache: "none" })
      .then((registration) => {
        window.addEventListener("focus", () => {
          registration.update().catch((e) => console.warn("Update controleren mislukt:", e));
        });
      })
      .catch((e) => console.warn("Offline-app starten mislukt:", e));
  });
}
