(function () {
  'use strict';

  // ---------- auth gate (added for multi-user backend) ----------
  const authToken = () => localStorage.getItem('sn_token');
  // Only enforce auth on the hosted web build (not in the Claude artifact frame or Android wrapper)
  const _onHostedWeb = !window.SpinNextAndroid && !(window.claude && typeof window.claude.use === 'function');
  if (_onHostedWeb && !authToken()) {
    window.location.replace('/login.html');
    return;
  }
  async function apiFetch(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + authToken(), ...(opts.headers || {}) },
    });
    if (res.status === 401) {
      Object.keys(localStorage).filter(k => k.startsWith('sn_')).forEach(k => localStorage.removeItem(k));
      window.location.replace('/login.html');
      return null;
    }
    return res;
  }

  // ---------- data ----------
  // row: [sheetRow, artist, title, year, genre, minutes, songs, english, edition(-1 removed, 1 added), rating, date]
  const A = ALBUMS.map(r => ({ id: r[0], artist: r[1], title: r[2], year: r[3], genre: r[4], mins: r[5], songs: r[6],
    english: !!r[7], edition: r[8], baseRating: r[9], baseDate: r[10] }));
  A.forEach(a => {
    const t = TAGS[a.id] || [[], [], '', [], ''];
    a.style = t[0]; a.inst = t[1]; a.region = t[2]; a.mood = t[3]; a.desc = t[4];
  });
  const byId = new Map(A.map(a => [a.id, a]));
  const CURRENT = A.length;   // every album, including the 13 dropped from the 2026 list

  const MOODS = [
    { k: 'mellow', label: 'Mellow & reflective', sub: 'folk, jazz, country, blues', g: ['Folk', 'Jazz', 'Country', 'Blues', 'Soul'] },
    { k: 'loud', label: 'Loud & driving', sub: 'rock, punk, metal', g: ['Rock', 'Punk', 'Metal'] },
    { k: 'groove', label: 'Something to move to', sub: 'soul, funk, R&B, hip hop', g: ['Soul', 'Funk', 'RnB', 'Hip Hop', 'Afrobeat', 'Reggae', 'Ska', 'Cuban', 'Dance'] },
    { k: 'electric', label: 'Electronic & hypnotic', sub: 'electronic, dance', g: ['Electronic', 'Dance'] },
    { k: 'pop', label: 'Big hooks', sub: 'pop', g: ['Pop'] },
    { k: 'far', label: 'Somewhere unfamiliar', sub: 'non-English & world', far: true },
    { k: 'any', label: 'Surprise me', sub: 'anything goes' }
  ];
  const ERAS = [['any', 'Any era']].concat([1950, 1960, 1970, 1980, 1990, 2000, 2010, 2020].map(d => [String(d), "'" + String(d).slice(2) + 's']));
  const FAR_GENRES = ['African', 'Afrobeat', 'Cuban', 'Indian', 'Reggae', 'Ska'];
  const HUES = { Rock: '#d9483b', Pop: '#e889b5', 'Hip Hop': '#e0a526', Punk: '#9bd13b', Folk: '#b98a52', Electronic: '#36b5c9', Jazz: '#3e6fd8',
    Country: '#c9733a', Soul: '#a05bd1', Metal: '#8a8f99', RnB: '#d4567a', Dance: '#21b892', Funk: '#f07f2d', Blues: '#2d5fa8',
    Reggae: '#3f9d4a', Indian: '#e3622c', African: '#c08a1e', Afrobeat: '#d29a1f', Ska: '#6a6f7a', Cuban: '#c4433a' };

  // ---------- environment ----------
  // Three places the same code runs:
  //  - Android app: a native bridge does HTTP for us (no CORS limits) and offers voice dictation.
  //  - Claude artifact: the frame blocks requests to other sites, so ratings go to the sheet through "Write to sheet" links.
  //  - Normal website (GitHub Pages / your domain): talks to the Apps Script web app directly with fetch().
  const native = window.SpinNextAndroid || null;
  const inArtifact = !native && (
    !!(window.claude && typeof window.claude.use === 'function') ||
    /(^|\.)(claude\.ai|claudeusercontent\.com|anthropic\.com)$/.test(location.hostname));
  const ENV = native ? 'android' : inArtifact ? 'artifact' : 'web';

  // ---------- state + storage ----------
  let S = { now: null, nowSince: null, ratings: {}, skipped: [], history: [], settings: { url: '', token: '' }, prefs: { mood: 'any', era: 'any' } };
  const LS_KEY = 'spinnext.v1';
  let dbRef = null, saveTimer = null;

  function lsGet() { try { return JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (e) { return null; } }
  function lsSet(v) { try { localStorage.setItem(LS_KEY, JSON.stringify(v)); } catch (e) {} }
  function merge(saved) {
    if (!saved || typeof saved !== 'object') return;
    // Data read back from the store is frozen; work on a plain copy so ratings can be added.
    try { saved = JSON.parse(JSON.stringify(saved)); } catch (e) { return; }
    S = Object.assign(S, saved);
    S.ratings = saved.ratings || {}; S.skipped = saved.skipped || []; S.history = saved.history || [];
    S.settings = Object.assign({ url: '', token: '' }, saved.settings || {});
    S.prefs = Object.assign({ mood: 'any', era: 'any' }, saved.prefs || {});
  }
  function unwrap(snap) {
    if (!snap) return null;
    if (typeof snap.data === 'function') return snap.data();
    if (snap.data && typeof snap.data === 'object') return snap.data;
    return snap;
  }
  async function connectDb() {
    try {
      const [db, user] = await Promise.all([window.claude.use('db'), window.claude.use('user')]);
      if (!db || !user) return;
      const uid = await user.id();
      if (!uid) return;
      dbRef = db.collection('data/users/' + uid).doc('spinnext');
      const saved = unwrap(await dbRef.get());
      if (saved && saved.ratings) { merge(saved); lsSet(S); render(); }
      else { await dbRef.set(JSON.parse(JSON.stringify(S))); }
    } catch (e) { dbRef = null; }
  }
  let apiSyncTimer = null;
  function persist() {
    lsSet(S);
    if (_onHostedWeb) {
      // Debounced background sync to our Node backend
      clearTimeout(apiSyncTimer);
      apiSyncTimer = setTimeout(() => { apiSyncTimer = null; _syncUpApi().catch(() => {}); }, 500);
      return;
    }
    if (!dbRef) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { dbRef.set(JSON.parse(JSON.stringify(S))).catch(() => {}); }, 400);
  }

  // ---------- helpers ----------
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const fmtMins = m => m == null ? 'length n/a' : (m >= 60 ? Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0') + ' min' : m + ' min');
  const fmtR = r => (r % 1 ? Math.floor(r) + '½' : String(r));
  const cat = id => 'No. ' + String(id - 1).padStart(4, '0');
  const spotify = a => 'https://open.spotify.com/search/' + encodeURIComponent(a.artist + ' ' + a.title);
  const norm = s => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');

  function ratingOf(a) {
    const r = S.ratings[a.id];
    if (r) return r;
    // Ratings baked into albums.js belong to the original sheet owner, not to every account.
    if (!_onHostedWeb && a.baseRating != null) return { r: a.baseRating, d: a.baseDate, s: 1 };
    return null;
  }
  const isRated = a => !!ratingOf(a);
  const pending = () => Object.keys(S.ratings).map(Number).filter(id => S.ratings[id] && !S.ratings[id].s);
  // With the multi-user backend, every signed-in user is "configured" by definition.
  // The Claude artifact + Android paths still fall back to their original sheet config.
  const configured = () => _onHostedWeb || !!(S.settings.url && S.settings.token);

  function rateUrl(a, r, page) {
    const u = new URL(S.settings.url);
    u.searchParams.set('action', 'rate'); u.searchParams.set('token', S.settings.token);
    u.searchParams.set('artist', a.artist); u.searchParams.set('title', a.title);
    u.searchParams.set('rating', r.r); u.searchParams.set('date', r.d || today());
    const nt = notesText(r); if (nt) u.searchParams.set('notes', nt.slice(0, 1500));
    if (page) u.searchParams.set('page', '1');
    return u.toString();
  }

  // ---------- network (Android bridge or fetch) ----------
  let seq = 0; const waiting = {};
  window.__spinNextReply = function (id, ok, text) {
    const w = waiting[id]; if (!w) return; delete waiting[id];
    ok ? w.res(text) : w.rej(new Error(text || 'Network error'));
  };
  function http(method, url, body) {
    if (native) return new Promise((res, rej) => {
      const id = String(++seq); waiting[id] = { res, rej };
      setTimeout(() => { if (waiting[id]) { delete waiting[id]; rej(new Error('The sheet did not answer within 30 seconds.')); } }, 30000);
      native.request(id, method, url, body || '');
    });
    // text/plain keeps this a "simple" CORS request, which Apps Script web apps accept without a preflight.
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    return fetch(url, { method, body, headers: body ? { 'Content-Type': 'text/plain;charset=utf-8' } : undefined, redirect: 'follow', signal: ctrl.signal })
      .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
      .catch(e => { throw new Error(e.name === 'AbortError' ? 'The sheet did not answer within 20 seconds.' : (e.message || 'Network error')); })
      .finally(() => clearTimeout(timer));
  }
  const canFetch = () => !inArtifact; // the Claude artifact frame blocks requests to other sites

  // ---------- sync: hosted-web path uses /api/state; legacy paths keep sheet code ----------

  // Hosted-web: pull the whole state blob from the server and merge it in
  async function _syncDownApi() {
    const r = await apiFetch('/api/state');
    if (!r || !r.ok) return 0;
    const server = await r.json();
    if (!server || typeof server !== 'object') return 0;
    const localPending = new Set(pending());
    let n = 0;
    if (server.ratings) {
      for (const [idStr, sr] of Object.entries(server.ratings)) {
        const id = Number(idStr);
        if (localPending.has(id)) continue;  // local unsynced edit wins
        const cur = S.ratings[id];
        if (!cur || cur.r !== sr.r) n++;
        S.ratings[id] = { r: sr.r, d: sr.d || '', n: sr.n || '', t: sr.t || '', g: sr.g || '', gd: sr.gd || '', p: sr.p || '', s: 1 };
      }
    }
    if (Array.isArray(server.skipped)) {
      S.skipped = Array.from(new Set([...(S.skipped || []), ...server.skipped]));
    }
    if (Array.isArray(server.history)) {
      // Same merge as the server: one entry per album, keeping the latest date
      const hist = new Map();
      for (const h of [...(S.history || []), ...server.history]) {
        if (!h || h.id == null) continue;
        const prev = hist.get(h.id);
        if (!prev || String(h.d || '') > String(prev.d || '')) hist.set(h.id, h);
      }
      S.history = [...hist.values()].sort((a, b) => String(b.d || '').localeCompare(String(a.d || ''))).slice(0, 60);
    }
    if (server.prefs && typeof server.prefs === 'object') {
      S.prefs = Object.assign({}, server.prefs, S.prefs || {});
    }
    if (server.now !== undefined && !S.now) { S.now = server.now; S.nowSince = server.nowSince; }
    if (server.draft && !S.draft) S.draft = server.draft;
    lsSet(S);
    return n;
  }

  // Hosted-web: push the current state blob; mark everything synced on success
  async function _syncUpApi(opts) {
    const payload = {
      ratings: S.ratings, skipped: S.skipped, history: S.history, prefs: S.prefs,
      now: S.now, nowSince: S.nowSince, draft: S.draft || null,
    };
    const sent = pending().map(id => [id, S.ratings[id]]);
    let r;
    try { r = await apiFetch('/api/state', Object.assign({ method: 'PUT', body: JSON.stringify(payload) }, opts || {})); }
    catch (e) { throw new Error('You seem to be offline.'); }
    if (!r || !r.ok) throw new Error('The server didn’t accept it (HTTP ' + (r ? r.status : '?') + ').');
    let up = 0;
    // Only what was in this request: a rating edited while it was in flight is still unsent
    for (const [id, obj] of sent) {
      if (S.ratings[id] === obj) { obj.s = 1; up++; }
    }
    if (up) lsSet(S);
    return up;
  }

  async function pushRating(id) {
    if (_onHostedWeb) {
      await _syncUpApi();
      return true;
    }
    // Legacy sheet path (Android bridge / direct Apps Script)
    const a = byId.get(id), r = S.ratings[id];
    if (!a || !r || !canFetch()) return false;
    const txt = await http('POST', S.settings.url, JSON.stringify({ action: 'rate', token: S.settings.token, artist: a.artist, title: a.title, rating: r.r, date: r.d, notes: notesText(r) }));
    const res = JSON.parse(txt);
    if (!res.ok) throw new Error(res.error || 'The sheet refused the rating.');
    r.s = 1; persist(); return true;
  }
  async function pullFromSheet() {
    if (_onHostedWeb) return _syncDownApi();
    const u = new URL(S.settings.url); u.searchParams.set('token', S.settings.token);
    const res = JSON.parse(await http('GET', u.toString()));
    if (!res.ok) throw new Error(res.error || 'The sheet refused the request.');
    const idx = new Map(A.map(a => [norm(a.artist) + '|' + norm(a.title), a]));
    let n = 0;
    res.ratings.forEach(x => {
      const a = idx.get(norm(x.artist) + '|' + norm(x.title)); if (!a) return;
      const cur = S.ratings[a.id];
      if (cur && !cur.s) return;
      if (!cur || cur.r !== x.rating) n++;
      const keep = cur && (cur.t || cur.n) && notesText(cur) === (x.notes || '');
      S.ratings[a.id] = { r: x.rating, d: x.date || '', s: 1, t: keep ? cur.t : '', n: keep ? cur.n : (x.notes || '') };
    });
    persist(); return n;
  }
  async function syncAll() {
    if (_onHostedWeb) {
      const down = await _syncDownApi();
      const up   = await _syncUpApi();
      return { up, down };
    }
    if (!configured()) throw new Error('Add the web app URL and secret word first.');
    let up = 0;
    for (const id of pending()) { if (await pushRating(id)) up++; }
    const down = await pullFromSheet();
    return { up, down };
  }

  // ---------- picking ----------
  function pool() {
    const p = S.prefs, mood = MOODS.find(m => m.k === p.mood) || MOODS[MOODS.length - 1];
    const skipped = new Set(S.skipped);
    return A.filter(a => {
      if (isRated(a) || skipped.has(a.id) || a.id === S.now) return false;
      if (mood.g && !mood.g.includes(a.genre)) return false;
      if (mood.far && a.english && !FAR_GENRES.includes(a.genre)) return false;
      if (p.era !== 'any' && Math.floor(a.year / 10) * 10 !== Number(p.era)) return false;
      return true;
    });
  }
  let seen = new Set(), current = null;
  function pick() {
    if (justSaved) { justSaved = null; $('now').hidden = true; $('now').innerHTML = ''; }
    let p = pool();
    let fresh = p.filter(a => !seen.has(a.id));
    if (!fresh.length) { seen = new Set(); fresh = p; }
    current = fresh.length ? fresh[Math.floor(Math.random() * fresh.length)] : null;
    if (current) { seen.add(current.id); remember(current.id); }
    renderPick(p.length);
    renderRecent();
  }

  function remember(id) {
    S.history = [{ id: id, d: today() }].concat((S.history || []).filter(h => h.id !== id)).slice(0, 60);
    persist();
  }
  function suggestedUnrated() {
    return (S.history || []).map(h => ({ a: byId.get(h.id), d: h.d })).filter(x => x.a && !isRated(x.a) && x.a.id !== S.now && !S.skipped.includes(x.a.id));
  }
  function renderRecent() {
    const el = $('recent');
    const items = suggestedUnrated().filter(x => !current || x.a.id !== current.id);
    if (!items.length) { el.innerHTML = ''; return; }
    el.innerHTML = '<h3 class="sub">Suggested earlier, not rated yet</h3><div class="list" style="border-top:0">' +
      items.slice(0, 4).map(x => itemHtml(x.a, 'suggested ' + x.d)).join('') + '</div>' +
      (items.length > 4 ? '<button class="linkbtn" id="seeAllRecent" style="justify-self:start;margin-top:6px">See all ' + items.length + ' in Log</button>' : '');
    const b = $('seeAllRecent'); if (b) b.onclick = () => show('log');
  }

  // ---------- rendering ----------
  function discHtml(a, spin) {
    return '<div class="disc-wrap"><div class="disc' + (spin ? ' spin' : '') + '" style="--hue:' + (HUES[a.genre] || 'var(--label)') + '" aria-hidden="true"></div>' +
      coverHtml(a, 'big') + '</div>';
  }

  // ---------- album covers ----------
  // Looked up on Apple's iTunes search and loaded straight from Apple. The link is remembered
  // on this device. For albums you've spun (rated or now playing) the server keeps a small copy.
  const COVER_KEY = 'spinnext.covers';
  let coverMap = (() => { try { return JSON.parse(localStorage.getItem(COVER_KEY) || '{}'); } catch (e) { return {}; } })();
  const saveCoverMap = () => { try { localStorage.setItem(COVER_KEY, JSON.stringify(coverMap)); } catch (e) {} };
  const coverAt = (tpl, px) => tpl.replace('{s}', px + 'x' + px);
  const isSpun = a => !!S.ratings[a.id] || S.now === a.id;
  const localCoverOk = new Map();   // id -> true/false once we've tried /covers/<id>.jpg
  function coverHtml(a, size) { return '<span class="cover ' + size + '" data-cover="' + a.id + '" aria-hidden="true"></span>'; }

  function paintCover(id, src) {
    document.querySelectorAll('[data-cover="' + id + '"]').forEach(el => {
      const want = el.classList.contains('big') ? 600 : 200;
      const url = src.includes('{s}') ? coverAt(src, want) : src;
      if (el.dataset.src === url) return;
      el.dataset.src = url;
      const img = new Image();
      img.onload = () => { el.style.backgroundImage = 'url("' + url + '")'; el.classList.add('has'); el.parentElement && el.parentElement.classList.add('has-cover'); };
      img.src = url;
    });
  }

  const lookupQueue = []; let lookupBusy = false;
  function queueLookup(id) {
    if (lookupQueue.includes(id)) return;
    lookupQueue.push(id);
    if (!lookupBusy) runLookups();
  }
  async function runLookups() {
    lookupBusy = true;
    while (lookupQueue.length) {
      const id = lookupQueue.shift();
      if (coverMap[id] !== undefined) { applyCover(id); continue; }
      const a = byId.get(id); if (!a) continue;
      try {
        const res = await fetch('https://itunes.apple.com/search?entity=album&limit=8&term=' + encodeURIComponent(a.artist + ' ' + a.title));
        const data = await res.json();
        const ar = norm(a.artist), ti = norm(a.title);
        const results = (data.results || []).filter(x => x.artworkUrl100);
        const sameArtist = results.filter(x => { const n = norm(x.artistName || ''); return n.includes(ar) || ar.includes(n); });
        const best = sameArtist.find(x => norm(x.collectionName || '').startsWith(ti)) ||
                     sameArtist.find(x => norm(x.collectionName || '').includes(ti)) || sameArtist[0];
        coverMap[id] = best ? best.artworkUrl100.replace(/\d+x\d+bb/, '{s}bb') : '';
        saveCoverMap();
        applyCover(id);
      } catch (e) {
        // Network hiccup or rate limit: leave it for next time
      }
      await new Promise(r => setTimeout(r, 3200));   // stay under Apple's ~20 lookups a minute
    }
    lookupBusy = false;
  }

  function storeOnServer(id) {
    const tpl = coverMap[id];
    if (!_onHostedWeb || !tpl || localCoverOk.get(id)) return;
    localCoverOk.set(id, true);
    apiFetch('/api/covers/' + id, { method: 'POST', body: JSON.stringify({ url: coverAt(tpl, 200) }) }).catch(() => localCoverOk.delete(id));
  }

  function applyCover(id) {
    const a = byId.get(id); if (!a) return;
    if (coverMap[id]) { paintCover(id, coverMap[id]); if (isSpun(a)) storeOnServer(id); }
  }

  function hydrateCovers() {
    document.querySelectorAll('[data-cover]:not([data-seen])').forEach(el => {
      el.dataset.seen = '1';
      const id = Number(el.dataset.cover), a = byId.get(id); if (!a) return;
      if (_onHostedWeb && isSpun(a) && localCoverOk.get(id) !== false) {
        // Try the server's stored copy first, fall back to Apple
        const local = '/covers/' + id + '.jpg';
        const img = new Image();
        img.onload = () => { localCoverOk.set(id, true); paintCover(id, local); };
        img.onerror = () => { localCoverOk.set(id, false); coverMap[id] !== undefined ? applyCover(id) : queueLookup(id); };
        img.src = local;
        return;
      }
      if (coverMap[id] !== undefined) applyCover(id); else queueLookup(id);
    });
  }
  // Fill covers whenever the app redraws any part of the page
  new MutationObserver(() => { clearTimeout(hydrateCovers.t); hydrateCovers.t = setTimeout(hydrateCovers, 30); })
    .observe(document.body, { childList: true, subtree: true });
  function flagHtml(a) { return a.edition === 1 ? '<span class="flag added">New in 2026</span>' : a.edition === -1 ? '<span class="flag removed">Dropped in 2026</span>' : ''; }
  function recordTop(a, spin) {
    return '<div class="record-top">' + discHtml(a, spin) + '<div class="record-meta">' +
      '<span class="eyebrow mono">' + cat(a.id) + ' · ' + esc(a.genre) + '</span>' +
      '<h3>' + esc(a.title) + '</h3><div class="artist">' + esc(a.artist) + '</div>' +
      '<div class="facts"><span>' + a.year + '</span><span>' + fmtMins(a.mins) + '</span>' + (a.songs ? '<span>' + a.songs + ' tracks</span>' : '') + '</div>' +
      (flagHtml(a) ? '<div>' + flagHtml(a) + '</div>' : '') + othersHtml(a) + '</div></div>';
  }
  function traitsHtml(a) {
    if (!a.desc && !a.style.length) return '';
    const tags = list => list.map(x => '<span class="tag">' + esc(x) + '</span>').join('');
    return '<div class="traits">' + (a.desc ? '<p>' + esc(a.desc) + '</p>' : '') +
      '<div class="trait-row"><span>Style</span>' + tags(a.style) + '</div>' +
      '<div class="trait-row"><span>Sound</span>' + tags(a.inst) + '</div>' +
      '<div class="trait-row"><span>From</span>' + tags([a.region]) + '</div>' +
      '<div class="trait-row"><span>Feel</span>' + tags(a.mood) + '</div></div>';
  }

  function renderHeader() {
    const rated = A.filter(isRated).length;
    $('count').innerHTML = '<b>' + rated.toLocaleString() + '</b> / ' + CURRENT.toLocaleString() + ' rated';
    $('bar').style.width = Math.min(100, rated / CURRENT * 100) + '%';
    const n = inArtifact && configured() ? pending().length : (configured() ? pending().length : 0);
    $('pendingDot').hidden = !n; $('pendingDot').textContent = n;
  }

  function chipGroup(el, items, key) {
    el.innerHTML = items.map(([k, label, sub]) => '<button class="chip" type="button" data-k="' + k + '" aria-pressed="' + (S.prefs[key] === k) + '">' + esc(label) + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</button>').join('');
    el.onclick = e => { const b = e.target.closest('.chip'); if (!b) return; S.prefs[key] = b.dataset.k; persist(); chipGroup(el, items, key); };
  }

  function renderAsk() {
    chipGroup($('q-mood'), MOODS.map(m => [m.k, m.label, m.sub]), 'mood');
    chipGroup($('q-era'), ERAS, 'era');
  }

  function renderPick(poolSize) {
    const el = $('pick');
    $('ask').hidden = true; el.hidden = false;
    if (!current) {
      el.innerHTML = '<div class="record"><h3 style="font-size:22px">Nothing left in that corner</h3><p class="muted" style="margin:0">You have rated or skipped every album that matches. Pick a different mood or era and try again.</p><button class="btn" id="backAsk">Change answers</button></div>';
      $('backAsk').onclick = showAsk; return;
    }
    const a = current;
    el.innerHTML = '<div class="record">' +
      '<div class="now-label"><span class="eyebrow">Your next record</span><span class="eyebrow mono">' + poolSize + ' match' + (poolSize === 1 ? '' : 'es') + '</span></div>' +
      recordTop(a, false) + traitsHtml(a) +
      '<a class="btn" href="' + spotify(a) + '" target="_blank" rel="noopener">Find it on Spotify ↗</a>' +
      '<div class="row"><button class="btn primary" id="startBtn">I’m listening to this</button><button class="btn" id="againBtn">Pick another</button></div>' +
      '<button class="linkbtn" id="backAsk" style="justify-self:start">Change answers</button></div>';
    $('startBtn').onclick = () => startListening(a.id, true);
    $('againBtn').onclick = pick;
    $('backAsk').onclick = showAsk;
  }

  function showAsk() { $('pick').hidden = true; $('ask').hidden = !!S.now; current = null; }

  function startListening(id, openSpotify) {
    justSaved = null; S.now = id; S.nowSince = today(); remember(id); persist();
    $('pick').hidden = true;
    renderNow(); renderHeader(); renderRecent();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  let chosen = null, justSaved = null, draft = null;
  function ensureDraft(a) {
    if (!draft || draft.id !== a.id) {
      const r = ratingOf(a) || {};
      draft = (S.draft && S.draft.id === a.id) ? Object.assign({}, S.draft) : { id: a.id, t: r.t || '', n: r.n || '', g: r.g || '', gd: r.gd || '', p: r.p || '' };
    }
    return draft;
  }
  function saveDraft() { S.draft = Object.assign({}, draft); clearTimeout(saveDraft.t); saveDraft.t = setTimeout(persist, 600); }
  window.__spinNextDictation = function (text) {
    if (!draft || !text) return;
    draft.n = (draft.n ? draft.n.replace(/\s+$/, '') + ' ' : '') + text;
    const ta = $('nNotes'); if (ta) ta.value = draft.n;
    saveDraft();
  };
  function notesText(r) {
    const parts = [];
    if (r.t) parts.push('Standout tracks: ' + r.t);
    if (r.n) parts.push(r.n);
    return parts.join('\n');
  }

  // ---------- how and where you listened (optional, hosted only) ----------
  const GEAR = ['AirPods', 'Bluetooth headphones', 'Wired headphones', 'In-ears', 'Loudspeaker setup', 'Bluetooth speaker', 'Soundbar or TV', 'Car stereo', 'Phone or laptop speaker', 'Other'];
  const PLACES = ['Home', 'Listening room', 'Theater', 'Car', 'Work', 'Travelling'];
  function listenText(r) {
    return [[r.g, r.gd].filter(Boolean).join(' – '), r.p].filter(Boolean).join(' · ');
  }
  // Suggest what you've typed before, so a setup only has to be described once
  function usedBefore(key) { return Object.values(S.ratings).map(r => r && r[key]).filter(Boolean); }
  function listenFieldsHtml(v) {
    if (!_onHostedWeb) return '';
    const opts = list => Array.from(new Set(list)).map(x => '<option value="' + esc(x) + '"></option>').join('');
    return '<fieldset class="listen"><legend>How did you listen? <span class="muted">Optional</span></legend>' +
      '<div class="field"><label for="lGear">Headphones or speakers</label><select id="lGear"><option value="">Not set</option>' +
        GEAR.map(g => '<option' + (v.g === g ? ' selected' : '') + '>' + esc(g) + '</option>').join('') + '</select></div>' +
      '<div class="field"><label for="lDetail">Setup details</label><input id="lDetail" type="text" maxlength="200" autocomplete="off" list="lDetails" placeholder="Turntable, amp, speakers, phone…" value="' + esc(v.gd || '') + '"><datalist id="lDetails">' + opts(usedBefore('gd')) + '</datalist></div>' +
      '<div class="field"><label for="lPlace">Where were you?</label><input id="lPlace" type="text" maxlength="100" autocomplete="off" list="lPlaces" placeholder="Home, listening room…" value="' + esc(v.p || '') + '"><datalist id="lPlaces">' + opts(usedBefore('p').concat(PLACES)) + '</datalist></div>' +
      '</fieldset>';
  }
  function wireListen(onChange) {
    if (!$('lGear')) return;
    $('lGear').onchange = e => onChange('g', e.target.value);
    $('lDetail').oninput = e => onChange('gd', e.target.value);
    $('lPlace').oninput = e => onChange('p', e.target.value);
  }

  function renderNow() {
    const el = $('now');
    if (!S.now && justSaved) { renderSaved(el); return; }
    if (!S.now) { el.hidden = true; el.innerHTML = ''; $('ask').hidden = false; return; }
    const a = byId.get(S.now);
    $('ask').hidden = true; el.hidden = false;
    const existing = ratingOf(a);
    if (chosen == null && existing) chosen = existing.r;
    const steps = [1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5];
    el.innerHTML = '<div class="record">' +
      '<div class="now-label"><span class="pill">Now spinning</span><span class="eyebrow mono">since ' + esc(S.nowSince || today()) + '</span></div>' +
      recordTop(a, true) + traitsHtml(a) +
      '<a class="btn" href="' + spotify(a) + '" target="_blank" rel="noopener">Open in Spotify ↗</a>' +
      '<div class="rate"><h4>Finished? Rate it</h4>' +
      '<div class="scale" role="group" aria-label="Rating from 1 to 5">' + steps.map(s => '<button type="button" class="' + (s % 1 ? 'half' : '') + '" data-r="' + s + '" aria-pressed="' + (chosen === s) + '" aria-label="' + s + ' out of 5">' + fmtR(s) + '</button>').join('') + '</div>' +
      '<div class="scale-ends"><span>not for me</span><span>all-timer</span></div>' +
      '<div class="notes-in">' +
        '<div class="field"><label for="nTracks">Standout tracks</label><input id="nTracks" type="text" autocomplete="off" placeholder="Songs that grabbed you"></div>' +
        '<div class="field"><label for="nNotes">What did you like or dislike?</label><textarea id="nNotes" rows="4" placeholder="The sound, the songs, the moments that stuck with you…"></textarea>' +
        (native && native.dictate ? '<button class="btn" type="button" id="dictateBtn">Dictate a voice note</button>' : '<span class="note">To dictate, tap the microphone on your phone’s keyboard (on a Mac, press the dictation key).</span>') +
        '</div>' + listenFieldsHtml(ensureDraft(a)) + '</div>' +
      '<button class="btn primary big" id="saveRating"' + (chosen == null ? ' disabled' : '') + '>Save ' + (chosen == null ? 'rating' : fmtR(chosen) + ' / 5') + '</button>' +
      '<div class="row"><button class="btn" id="skipBtn">Didn’t finish – skip it</button><button class="btn" id="dropBtn">Put it back</button></div>' +
      '</div></div>';
    const d = ensureDraft(a);
    $('nTracks').value = d.t; $('nNotes').value = d.n;
    $('nTracks').oninput = e => { draft.t = e.target.value; saveDraft(); };
    $('nNotes').oninput = e => { draft.n = e.target.value; saveDraft(); };
    wireListen((k, val) => { draft[k] = val; saveDraft(); });
    const db = $('dictateBtn'); if (db) db.onclick = () => native.dictate();
    el.querySelector('.scale').onclick = e => {
      const b = e.target.closest('button'); if (!b) return;
      chosen = Number(b.dataset.r);
      el.querySelectorAll('.scale button').forEach(x => x.setAttribute('aria-pressed', String(Number(x.dataset.r) === chosen)));
      const sv = $('saveRating'); sv.disabled = false; sv.textContent = 'Save ' + fmtR(chosen) + ' / 5';
    };
    $('saveRating').onclick = () => saveRating(a.id, chosen);
    $('skipBtn').onclick = () => { S.skipped.push(a.id); S.now = null; chosen = null; persist(); renderNow(); renderHeader(); flash('Skipped ' + a.title + '. It won’t be suggested again.'); };
    $('dropBtn').onclick = () => { S.now = null; chosen = null; persist(); renderNow(); };
  }

  async function saveRating(id, r) {
    if (r == null) return;
    try {
      const d = draft && draft.id === id ? draft : { t: '', n: '' };
      S.ratings[id] = { r, d: today(), s: 0, t: (d.t || '').trim(), n: (d.n || '').trim(), g: d.g || '', gd: (d.gd || '').trim(), p: (d.p || '').trim() };
      draft = null; S.draft = null;
      S.now = null; chosen = null; persist();
      justSaved = { id, sync: configured() ? (inArtifact ? 'link' : 'sending') : 'none', msg: '' };
      const old = $('flash'); if (old) old.remove();
      renderNow(); renderHeader(); renderLog(); renderRecent();
      $('now').scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (justSaved.sync === 'sending') {
        try { await pushRating(id); if (justSaved && justSaved.id === id) justSaved.sync = 'done'; }
        catch (e) { if (justSaved && justSaved.id === id) { justSaved.sync = 'failed'; justSaved.msg = e.message; } }
        if (justSaved && justSaved.id === id) {
          // Hosted: only swap the status line, so someone already filling in the setup isn't interrupted
          if (_onHostedWeb && $('saveStatus')) $('saveStatus').innerHTML = savedStatusHtml(); else renderNow();
        }
        renderHeader(); renderLog();
      }
    } catch (e) {
      flash('Could not save the rating: ' + e.message, 'warn');
    }
  }

  function savedStatusHtml() {
    return justSaved.sync === 'done' ? '<div class="status ok">Saved to your account.</div>'
      : justSaved.sync === 'sending' ? '<div class="status">Saving to your account…</div>'
      : '<div class="status warn">Saved on this device, but it hasn’t reached the server yet: ' + esc(justSaved.msg) + ' It will be sent automatically when you’re back online.</div>';
  }
  // Setup or place added after the rating was saved
  function editSaved(id, key, val) {
    S.ratings[id] = Object.assign({}, S.ratings[id], { [key]: val, s: 0 });
    lsSet(S);
    const status = sync => {
      if (!justSaved || justSaved.id !== id) return;
      justSaved.sync = sync; const box = $('saveStatus'); if (box) box.innerHTML = savedStatusHtml();
    };
    status('sending');
    clearTimeout(editSaved.t);
    editSaved.t = setTimeout(async () => {
      try { await pushRating(id); status(S.ratings[id].s ? 'done' : 'sending'); }
      catch (e) { if (justSaved) justSaved.msg = e.message; status('failed'); }
      renderHeader(); renderLog();
    }, 600);
  }

  function renderSaved(el) {
    const a = byId.get(justSaved.id), r = S.ratings[a.id];
    $('ask').hidden = true; el.hidden = false;
    let sync = '';
    if (_onHostedWeb) {
      sync = '<div id="saveStatus">' + savedStatusHtml() + '</div>';
    }
    else if (justSaved.sync === 'none') sync = '<div class="status warn">Saved in the app only. Add your sheet link in Settings to record it in the spreadsheet. <button class="linkbtn" id="goSettings">Open Settings</button></div>';
    else if (justSaved.sync === 'link') sync = r.s
      ? '<div class="status ok">Sent to your sheet. The tab that opened confirms the row it was written to.</div>'
      : '<a class="btn primary big" href="' + esc(rateUrl(a, r, true)) + '" target="_blank" rel="noopener" data-sync="' + a.id + '">Write to sheet ↗</a><p class="note" style="margin:0">Opens a tab that records ' + fmtR(r.r) + '/5 and today’s date in your spreadsheet.</p>';
    else if (justSaved.sync === 'sending') sync = '<div class="status">Writing to your sheet…</div>';
    else if (justSaved.sync === 'done') sync = '<div class="status ok">Written to your sheet.</div>';
    else sync = '<div class="status warn">Saved in the app, but the sheet didn’t accept it: ' + esc(justSaved.msg) + ' It will retry on the next sync.</div>';
    el.innerHTML = '<div class="record">' +
      '<div class="now-label"><span class="pill saved">Rating saved</span><span class="eyebrow mono">' + esc(r.d) + '</span></div>' +
      recordTop(a, false) +
      '<div class="saved-score"><span class="mono">' + fmtR(r.r) + '</span><span class="muted">/ 5</span></div>' +
      (notesText(r) ? '<p class="notes-out">' + esc(notesText(r)) + '</p>' : '') +
      listenFieldsHtml(r) + sync +
      '<button class="btn big" id="nextBtn">Pick my next album</button></div>';
    $('nextBtn').onclick = () => { justSaved = null; renderNow(); window.scrollTo({ top: 0, behavior: 'smooth' }); };
    const savedId = a.id; wireListen((k, val) => editSaved(savedId, k, val));
    const gs = $('goSettings'); if (gs) gs.onclick = () => show('settings');
  }

  function flash(msg, kind, withSettings) {
    const box = document.createElement('div');
    box.className = 'status' + (kind ? ' ' + kind : ''); box.id = 'flash';
    box.innerHTML = esc(msg) + (withSettings ? ' <button class="linkbtn" id="goSettings">Open Settings</button>' : '');
    const old = $('flash'); if (old) old.remove();
    $('view-spin').prepend(box);
    if (withSettings) $('goSettings').onclick = () => show('settings');
  }
  document.addEventListener('click', e => {
    const l = e.target.closest('a[data-sync]'); if (!l) return;
    const id = Number(l.dataset.sync); if (S.ratings[id]) { S.ratings[id].s = 1; persist(); }
    setTimeout(() => { renderHeader(); renderLog(); if (justSaved && justSaved.id === id) renderNow(); }, 50);
  });

  // ---------- log ----------
  // Decade filter chips at the top of the Log (the Stats tab has the full decade chart)
  let logDecade = null;
  const decadeOf = a => Math.floor(a.year / 10) * 10;
  function renderStats() {
    const decs = [1950, 1960, 1970, 1980, 1990, 2000, 2010, 2020];
    const rated = A.filter(isRated);
    const isOn = d => d === '' ? logDecade == null : logDecade === d;
    const chip = (d, label, n) => '<button type="button" class="dchip' + (isOn(d) ? ' on' : '') + (n ? '' : ' empty') + '" data-dec="' + d + '" aria-pressed="' + isOn(d) + '">' +
      label + ' <b>' + n + '</b></button>';
    $('decadeStats').innerHTML = chip('', 'All', rated.length) +
      decs.map(d => chip(d, '\'' + String(d).slice(2) + 's', rated.filter(a => decadeOf(a) === d).length)).join('');
  }
  $('decadeStats').addEventListener('click', e => {
    const b = e.target.closest('[data-dec]'); if (!b) return;
    const d = b.dataset.dec === '' ? null : Number(b.dataset.dec);
    logDecade = logDecade === d ? null : d;
    renderLog();
  });
  function listenLine(x) { const l = listenText(x); return l ? '<em class="muted">Listened: ' + esc(l) + '</em>' : ''; }
  function itemHtml(a, note) {
    const r = ratingOf(a);
    const acts = [];
    if (!r) acts.push('<button class="linkbtn" data-listen="' + a.id + '">' + (note ? 'Rate or listen now' : 'Listen to this') + '</button>');
    else acts.push('<button class="linkbtn" data-listen="' + a.id + '">Re-rate</button>');
    acts.push('<a href="' + spotify(a) + '" target="_blank" rel="noopener">Spotify ↗</a>');
    if (r && !r.s && configured() && inArtifact) acts.push('<a href="' + esc(rateUrl(a, r, true)) + '" target="_blank" rel="noopener" data-sync="' + a.id + '">Write to sheet ↗</a>');
    return '<div class="item">' + coverHtml(a, 'thumb') + '<div class="t"><b>' + esc(a.title) + '</b><span>' + esc(a.artist) + ' · ' + a.year + ' · ' + esc(a.genre) + (a.edition === 1 ? ' · new in 2026' : a.edition === -1 ? ' · dropped in 2026' : '') + (note ? ' · ' + esc(note) : '') + '</span>' + (r && notesText(r) ? '<em>' + esc(notesText(r).slice(0, 220)) + (notesText(r).length > 220 ? '…' : '') + '</em>' : '') + (r ? listenLine(r) : '') + othersHtml(a) + '</div>' +
      '<div class="r">' + (r ? fmtR(r.r) + '<span class="muted">/5</span>' + (r.s ? '' : '<div class="eyebrow" style="color:var(--warn)">' + (_onHostedWeb ? 'not saved yet' : 'not in sheet') + '</div>') : '<span class="muted">—</span>') + '</div>' +
      '<div class="acts">' + acts.join('') + '</div></div>';
  }
  function renderLog() {
    renderStats();
    const q = norm($('search').value || '');
    let rows;
    const inDec = a => logDecade == null || decadeOf(a) === logDecade;
    if (q) rows = A.filter(a => inDec(a) && norm(a.artist + a.title).includes(q)).slice(0, 60);
    else rows = A.filter(a => inDec(a) && isRated(a)).sort((x, y) => String(ratingOf(y).d || '').localeCompare(String(ratingOf(x).d || '')) || y.id - x.id);
    const p = pending();
    $('pendingBox').innerHTML = p.length && _onHostedWeb
      ? '<div class="status warn">' + p.length + ' rating' + (p.length === 1 ? ' is' : 's are') + ' only on this device so far. ' + (p.length === 1 ? 'It' : 'They') + ' will be sent automatically when you’re online.</div>'
      : p.length && configured()
      ? '<div class="status warn">' + p.length + ' rating' + (p.length === 1 ? ' is' : 's are') + ' not in your sheet yet. ' + (inArtifact ? 'Use “Write to sheet” on each one below.' : 'Go to Settings › Sync now.') + '</div>' : '';
    if (q) {
      $('list').innerHTML = rows.length ? rows.map(a => itemHtml(a)).join('') : '<p class="muted">No album matches “' + esc($('search').value) + '”.</p>';
    } else {
      const sug = suggestedUnrated().filter(x => inDec(x.a));
      $('list').innerHTML =
        (sug.length ? '<h3 class="sub">Suggested, not rated yet</h3>' + sug.map(x => itemHtml(x.a, 'suggested ' + x.d)).join('') : '') +
        '<h3 class="sub">Rated</h3>' +
        (rows.length ? rows.map(a => itemHtml(a)).join('') : '<p class="muted">' + (logDecade != null ? 'Nothing rated from the \'' + String(logDecade).slice(2) + 's yet.' : 'Nothing rated yet. Your first rating will show up here.') + '</p>');
    }
  }
  $('list').addEventListener('click', e => {
    const b = e.target.closest('[data-listen]'); if (!b) return;
    chosen = null; startListening(Number(b.dataset.listen)); show('spin');
  });
  $('search').addEventListener('input', renderLog);
  $('recent').addEventListener('click', e => {
    const b = e.target.closest('[data-listen]'); if (!b) return;
    chosen = null; startListening(Number(b.dataset.listen));
  });

  // ---------- stats ----------
  // Mirrors the spreadsheet's summary tabs: RatingCounts, AverageRatingPerDecade, Artist Stats and the genre pivots.
  const TARGET = { 1: 0.20, 2: 0.25, 3: 0.30, 4: 0.15, 5: 0.10 };   // "Ideal %" from the RatingCounts tab
  const avgOf = list => list.length ? list.reduce((t, x) => t + x, 0) / list.length : 0;
  const fmtAvg = v => v ? v.toFixed(2) : '–';
  const hours = m => Math.round(m / 60).toLocaleString();
  function hbar(label, value, max, right, target) {
    const w = max ? Math.max(value / max * 100, value ? 2 : 0) : 0;
    return '<div class="hbar"><span class="lab">' + label + '</span><span class="track"><span class="fill" style="width:' + w.toFixed(1) + '%"></span>' +
      (target != null ? '<span class="target" style="left:' + Math.min(target, 100).toFixed(1) + '%" title="Target"></span>' : '') +
      '</span><span class="val">' + right + '</span></div>';
  }
  function albumLine(x) {
    return '<li><span class="r mono">' + fmtR(x.r.r) + '</span><span class="t"><b>' + esc(x.a.title) + '</b><span>' + esc(x.a.artist) + ' · ' + x.a.year + '</span></span></li>';
  }
  function renderInsights() {
    const el = $('insights');
    const rated = A.filter(isRated).map(a => ({ a, r: ratingOf(a) }));
    const current = A;
    const ratedCurrent = current.filter(isRated).length;
    if (!rated.length) {
      el.innerHTML = '<div class="record"><h3 style="font-size:22px">No stats yet</h3><p class="muted" style="margin:0">Rate your first album and this page fills in: your average, rating spread, decades, genres and artists.</p></div>';
      return;
    }
    const scores = rated.map(x => x.r.r);
    const avg = avgOf(scores);
    const listened = rated.reduce((t, x) => t + (x.a.mins || 0), 0);
    const leftMins = current.filter(a => !isRated(a)).reduce((t, a) => t + (a.mins || 0), 0);
    const pct = ratedCurrent / CURRENT * 100;

    // rating spread, whole stars like the sheet (3½ counts towards 3)
    const buckets = [1, 2, 3, 4, 5].map(b => ({ b, n: rated.filter(x => Math.min(5, Math.floor(x.r.r)) === b).length }));
    const maxB = Math.max(...buckets.map(x => x.n), 1);
    const spread = buckets.map(x => {
      const share = x.n / rated.length * 100;
      return hbar(x.b + (x.b === 5 ? '' : '–' + x.b + '½'), share, 100, x.n + ' · ' + Math.round(share) + '%', TARGET[x.b] * 100);
    }).join('');

    // decades
    const decades = [1950, 1960, 1970, 1980, 1990, 2000, 2010, 2020].map(d => {
      const all = current.filter(a => Math.floor(a.year / 10) * 10 === d);
      const r = rated.filter(x => Math.floor(x.a.year / 10) * 10 === d);
      return { d, total: all.length, done: all.filter(isRated).length, avg: avgOf(r.map(x => x.r.r)) };
    });
    const decadeRows = decades.map(x => hbar("'" + String(x.d).slice(2) + 's', x.done, x.total, x.done + '/' + x.total + ' · avg ' + fmtAvg(x.avg))).join('');

    // genres
    const gMap = {};
    rated.forEach(x => { (gMap[x.a.genre] = gMap[x.a.genre] || []).push(x.r.r); });
    const genres = Object.keys(gMap).map(g => ({ g, n: gMap[g].length, avg: avgOf(gMap[g]) })).sort((p, q) => q.n - p.n || q.avg - p.avg);
    const maxG = Math.max(...genres.map(x => x.n), 1);
    const genreRows = genres.slice(0, 8).map(x => hbar(esc(x.g), x.n, maxG, x.n + ' · avg ' + fmtAvg(x.avg))).join('');
    const loved = genres.filter(x => x.n >= 2).sort((p, q) => q.avg - p.avg)[0];

    // artists with the most albums on the list (the sheet's Artist Stats tab)
    const aMap = {};
    current.forEach(a => { const k = a.artist; (aMap[k] = aMap[k] || { artist: k, total: 0, done: 0 }); aMap[k].total++; if (isRated(a)) aMap[k].done++; });
    const artists = Object.values(aMap).filter(x => x.total >= 3).sort((p, q) => q.total - p.total || p.artist.localeCompare(q.artist)).slice(0, 10);
    const artistRows = artists.map(x => hbar(esc(x.artist), x.done, x.total, x.done + '/' + x.total)).join('');

    // best and worst
    const byScore = rated.slice().sort((p, q) => q.r.r - p.r.r || String(q.r.d).localeCompare(String(p.r.d)));
    const top = byScore.slice(0, 5), bottom = byScore.slice(-5).reverse().filter(x => !top.includes(x));

    // activity over the last 12 months
    const now = new Date(), months = [];
    for (let k = 11; k >= 0; k--) {
      const d = new Date(now.getFullYear(), now.getMonth() - k, 1);
      const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
      months.push({ key, label: d.toLocaleString('en', { month: 'short' }).slice(0, 1), full: d.toLocaleString('en', { month: 'long', year: 'numeric' }), n: rated.filter(x => String(x.r.d || '').slice(0, 7) === key).length });
    }
    const maxM = Math.max(...months.map(m => m.n), 1);
    const monthCols = months.map(m => '<div class="col" title="' + m.full + ': ' + m.n + '"><span class="n mono">' + (m.n || '') + '</span><span class="barwrap"><i style="height:' + (m.n / maxM * 100).toFixed(1) + '%"></i></span><span class="m">' + m.label + '</span></div>').join('');

    const nonEnglish = rated.filter(x => !x.a.english).length;
    const added = A.filter(a => a.edition === 1), addedDone = added.filter(isRated).length;

    el.innerHTML =
      '<div class="tiles">' +
        '<div class="tile"><b>' + ratedCurrent.toLocaleString() + '</b><span>of ' + CURRENT.toLocaleString() + ' rated · ' + pct.toFixed(1) + '%</span></div>' +
        '<div class="tile"><b>' + avg.toFixed(2) + '</b><span>average rating out of 5</span></div>' +
        '<div class="tile"><b>' + hours(listened) + ' h</b><span>of music listened to</span></div>' +
        '<div class="tile"><b>' + (CURRENT - ratedCurrent).toLocaleString() + '</b><span>to go · about ' + hours(leftMins) + ' hours</span></div>' +
      '</div>' +
      '<div class="panel"><h3>How you rate</h3>' + '<div class="hbars">' + spread + '</div>' +
        '<p class="legend">Bars show your share of ratings. The tick marks your target spread from the RatingCounts tab: 20 / 25 / 30 / 15 / 10%.</p></div>' +
      '<div class="panel"><h3>Ratings by month</h3><div class="months">' + monthCols + '</div></div>' +
      '<div class="panel"><h3>Decades</h3><div class="hbars">' + decadeRows + '</div></div>' +
      '<div class="panel"><h3>Genres you’ve rated</h3><div class="hbars">' + genreRows + '</div>' +
        (loved ? '<p class="legend">Highest average so far: <b>' + esc(loved.g) + '</b> at ' + loved.avg.toFixed(2) + ' across ' + loved.n + ' albums.</p>' : '') + '</div>' +
      '<div class="panel"><h3>Artists with the most albums on the list</h3><div class="hbars">' + artistRows + '</div></div>' +
      '<div class="panel two"><div><h3>Your top rated</h3><ol class="ranked">' + top.map(albumLine).join('') + '</ol></div>' +
        (bottom.length ? '<div><h3>Not for you</h3><ol class="ranked">' + bottom.map(albumLine).join('') + '</ol></div>' : '') + '</div>' +
      '<div class="panel"><h3>Odds and ends</h3><ul class="facts-list">' +
        '<li><b>' + nonEnglish + '</b> of your rated albums aren’t in English.</li>' +
        '<li><b>' + addedDone + ' of ' + added.length + '</b> albums new to the 2026 edition rated.</li>' +
        '<li><b>' + Object.keys(gMap).length + '</b> genres and <b>' + new Set(rated.map(x => x.a.artist)).size + '</b> artists so far.</li>' +
      '</ul></div>';
  }

  // ---------- settings ----------
  function renderSettings() {
    // On hosted-web the settings panel has been rewritten (see boot block) and
    // the Apps Script fields no longer exist — bail out.
    if (!$('sUrl') || !$('sToken')) return;
    $('sUrl').value = S.settings.url || ''; $('sToken').value = S.settings.token || '';
    $('syncNow').hidden = inArtifact;
    $('envNote').textContent = inArtifact
      ? 'In this Claude artifact each rating is written through a “Write to sheet” link that opens in a new tab, because the artifact cannot contact other sites directly. The Android app syncs in the background and also pulls ratings you made elsewhere.'
      : 'Each rating is written to your sheet as you save it. Ratings already in the sheet are pulled in when you open the app or tap Sync now. Your web app URL and secret word are stored only on this device.';
  }
  function setStatus(msg, kind) { $('settingsStatus').innerHTML = msg ? '<div class="status ' + (kind || '') + '">' + esc(msg) + '</div>' : ''; }
  $('settingsForm').addEventListener('submit', async e => {
    e.preventDefault();
    // Hosted-web: the Apps Script URL/token UI has been removed; nothing to save here.
    if (!$('sUrl') || !$('sToken')) return;
    const url = $('sUrl').value.trim(), token = $('sToken').value.trim();
    if (url && !/^https:\/\/script\.google(usercontent)?\.com\//.test(url)) { setStatus('That doesn’t look like an Apps Script web app URL. It starts with https://script.google.com/macros/s/', 'warn'); return; }
    S.settings = { url, token }; persist(); renderHeader(); renderLog();
    if (!url || !token) { setStatus('Saved. Add both the URL and the secret word to turn on syncing.', 'warn'); return; }
    if (inArtifact) { setStatus('Saved. After each rating, tap “Write to sheet” to record it.', 'ok'); return; }
    await doSync();
  });
  async function doSync() {
    setStatus('Syncing with your sheet…');
    try { const r = await syncAll(); setStatus('Synced. Sent ' + r.up + ', received ' + r.down + ' rating' + (r.down === 1 ? '' : 's') + ' from the sheet.', 'ok'); render(); }
    catch (e) { setStatus('Sync failed: ' + e.message, 'warn'); }
  }
  $('syncNow').addEventListener('click', doSync);

  // ---------- tabs ----------
  function show(view) {
    ['spin', 'log', 'stats', 'feed', 'settings'].forEach(v => { $('view-' + v).hidden = v !== view; $('tab-' + v).setAttribute('aria-selected', String(v === view)); });
    if (view === 'log') renderLog();
    if (view === 'stats') renderInsights();
    if (view === 'feed') renderFeed();
    if (view === 'settings') renderSettings();
  }

  // ---------- feed, people + profiles (hosted only) ----------
  const me = () => localStorage.getItem('sn_username') || '';
  function ago(x) {
    if (!x.at) return x.d || '';
    const s = (Date.now() - new Date(x.at).getTime()) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago';
    if (s < 7 * 86400) return Math.floor(s / 86400) + ' d ago';
    return x.at.slice(0, 10);
  }
  // ★★★½☆ — whole and half stars out of 5
  function starsHtml(r) {
    const full = Math.floor(r), half = r % 1 >= 0.5 ? 1 : 0;
    return '<span class="stars" aria-label="' + fmtR(r) + ' out of 5">' + '★'.repeat(full) + (half ? '½' : '') +
      '<span class="off">' + '☆'.repeat(5 - full - half) + '</span></span>';
  }
  function userLink(name) {
    return '<button type="button" class="linkbtn userlink" data-user="' + esc(name) + '">' + esc(name === me() ? 'You' : name) + '</button>';
  }
  // Notes/standouts, or say plainly that there are none (or that they're private)
  function notesBlock(x, shared) {
    if (shared === false) return '<em class="muted">Notes private</em>';
    const parts = (x.t ? '<em>Standouts: ' + esc(x.t) + '</em>' : '') + (x.n ? '<em>' + esc(x.n) + '</em>' : '');
    return (parts || '<em class="muted">No notes</em>') + listenLine(x);
  }
  const HEART = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M12 20.5 4.2 12.9a5 5 0 0 1 7.1-7.1l.7.8.7-.8a5 5 0 0 1 7.1 7.1z"/></svg>';
  function heartHtml(x, owner) {
    const n = x.hearts || 0, label = n + (n === 1 ? ' heart' : ' hearts');
    // Your own ratings show the count but can't be hearted
    if (owner === me()) return '<span class="heart own" title="' + label + '">' + HEART + '<b>' + n + '</b></span>';
    return '<button type="button" class="heart" data-heart="' + esc(owner) + '" data-album="' + x.id + '" aria-pressed="' + !!x.hearted + '" aria-label="Heart this rating, ' + label + '">' + HEART + '<b>' + n + '</b></button>';
  }
  async function toggleHeart(b) {
    const owner = b.dataset.heart, id = Number(b.dataset.album), was = b.getAttribute('aria-pressed') === 'true';
    const paint = (on, n) => {
      b.setAttribute('aria-pressed', String(on)); b.querySelector('b').textContent = n;
      b.setAttribute('aria-label', 'Heart this rating, ' + n + (n === 1 ? ' heart' : ' hearts'));
    };
    const before = Number(b.querySelector('b').textContent);
    b.disabled = true; paint(!was, before + (was ? -1 : 1));
    try {
      const r = await apiFetch('/api/hearts/' + encodeURIComponent(owner) + '/' + id, { method: was ? 'DELETE' : 'PUT' });
      if (!r || !r.ok) throw new Error();
      const h = await r.json(); paint(h.hearted, h.hearts);
      const x = profile && profile.username === owner && profile.ratings.find(y => y.id === id);
      if (x) Object.assign(x, h);
    } catch (e) { paint(was, before); }
    b.disabled = false;
  }
  function feedItemHtml(x, opts) {
    const a = byId.get(x.id); if (!a) return '';
    const showUser = opts.showUser, mine = S.ratings[a.id];
    const acts = [heartHtml(x, opts.owner || x.user)];
    if (x.user !== me() && opts.owner !== me()) {
      acts.push(mine ? '<span class="muted">You: ' + fmtR(mine.r) + '/5</span>'
                     : '<button class="linkbtn" data-listen="' + a.id + '">Listen to this</button>');
    }
    acts.push('<a href="' + spotify(a) + '" target="_blank" rel="noopener">Spotify ↗</a>');
    return '<div class="item">' + coverHtml(a, 'thumb') + '<div class="t">' +
      (showUser ? '<span class="who">' + userLink(x.user) + ' rated</span>' : '') +
      '<b>' + esc(a.title) + '</b><span>' + esc(a.artist) + ' · ' + a.year + ' · ' + esc(a.genre) + ' · ' + esc(ago(x)) + '</span>' +
      starsHtml(x.r) + notesBlock(x, opts.shared) + '</div>' +
      '<div class="r">' + fmtR(x.r) + '<span class="muted">/5</span></div>' +
      '<div class="acts">' + acts.join('') + '</div></div>';
  }

  function personCard(p) {
    const initial = esc((p.username || '?').slice(0, 1).toUpperCase());
    const last = p.last ? ago({ at: p.last.endsWith('T00:00:00.000Z') ? '' : p.last, d: p.last.slice(0, 10) }) : 'nothing yet';
    return '<button type="button" class="person" data-user="' + esc(p.username) + '"><span class="avatar">' + initial + '</span>' +
      '<span class="pname">' + esc(p.username === me() ? 'You' : p.username) + '</span>' +
      '<span class="pmeta">' + p.rated + ' rated' + (p.avg != null ? ' · avg ' + p.avg.toFixed(1) : '') + '</span>' +
      '<span class="pmeta">last: ' + esc(last) + '</span></button>';
  }

  // Badge on the Feed tab: hearts I haven't seen yet
  async function checkHearts() {
    if (!_onHostedWeb || document.visibilityState !== 'visible') return;
    try {
      const r = await apiFetch('/api/notifications'); if (!r || !r.ok) return;
      setHeartDot((await r.json()).unseen);
    } catch (e) {}
  }
  function setHeartDot(n) { $('heartDot').hidden = !n; $('heartDot').textContent = n || ''; $('heartDot').setAttribute('aria-label', n + ' new hearts'); }
  function notificationsHtml(list) {
    if (!list.length) return '';
    return '<h2 style="font-size:22px;margin-bottom:4px">Hearts for you</h2><ul class="notifs">' + list.map(h => {
      const a = byId.get(h.id);
      return '<li' + (h.isNew ? ' class="new"' : '') + '>' + HEART + '<span>' + userLink(h.user) + ' hearted your rating of <b>' + esc(a ? a.title : 'an album') + '</b> <span class="muted">' + esc(ago(h)) + '</span></span></li>';
    }).join('') + '</ul>';
  }
  async function renderFeed() {
    const el = $('feed');
    el.innerHTML = '<p class="muted">Loading…</p>';
    const [fr, pr] = await Promise.all([apiFetch('/api/feed?limit=80'), apiFetch('/api/people')]).catch(() => []);
    if (!fr || !fr.ok || !pr || !pr.ok) { el.innerHTML = '<div class="status warn">Couldn’t load the feed. Check your connection and try again.</div>'; return; }
    const [items, people] = await Promise.all([fr.json(), pr.json()]);
    loadOthers();
    // Only marked as seen once the rest has loaded, so a failed load can't swallow them
    let notifs = [];
    try { const nr = await apiFetch('/api/notifications/open', { method: 'POST' }); if (nr && nr.ok) { notifs = await nr.json(); setHeartDot(0); } } catch (e) {}
    el.innerHTML = notificationsHtml(notifs) + '<h2 style="font-size:22px;margin-bottom:8px">People</h2>' +
      '<div class="people">' + people.map(personCard).join('') + '</div>' +
      '<h2 style="font-size:22px;margin:22px 0 4px">What everyone’s rating</h2>' +
      '<p class="muted" style="margin:0 0 6px">Newest first. Tap a name to see everything they’ve rated.</p>' +
      (items.length ? '<div class="list">' + items.map(x => feedItemHtml(x, { showUser: true, shared: 'n' in x ? true : false })).join('') + '</div>'
                    : '<p class="muted">No ratings yet.</p>');
  }

  // Profile: summary tiles + every rating, sortable and filterable by decade
  let profile = null, profSort = 'new', profDecade = null;
  async function renderProfile(name) {
    const el = $('feed');
    el.innerHTML = '<p class="muted">Loading…</p>';
    const r = await apiFetch('/api/profile/' + encodeURIComponent(name));
    if (!r || !r.ok) { el.innerHTML = '<div class="status warn">Couldn’t load ' + esc(name) + '’s profile.</div>'; return; }
    profile = await r.json(); profSort = 'new'; profDecade = null;
    drawProfile();
  }
  function drawProfile() {
    const el = $('feed'), p = profile;
    const rows = p.ratings.map(x => ({ x, a: byId.get(x.id) })).filter(y => y.a);
    const who = p.username === me() ? 'You' : p.username;
    const back = '<button class="linkbtn" data-back="1" style="justify-self:start">← Back to people and the feed</button>';
    if (!rows.length) { el.innerHTML = '<div style="display:grid;gap:12px">' + back + '<h2 style="font-size:26px">' + esc(who) + '</h2><p class="muted">No ratings yet.</p></div>'; return; }
    const avg = rows.reduce((t, y) => t + y.x.r, 0) / rows.length;
    const top = key => {
      const m = {};
      rows.forEach(y => { const k = key(y.a); (m[k] = m[k] || []).push(y.x.r); });
      return Object.entries(m).map(([k, v]) => ({ k, n: v.length, avg: v.reduce((s, z) => s + z, 0) / v.length }))
        .sort((p1, p2) => p2.n - p1.n || p2.avg - p1.avg)[0];
    };
    const plural = n => n + (n === 1 ? ' album' : ' albums');
    const g = top(a => a.genre), d = top(a => "'" + String(decadeOf(a)).slice(2) + 's');

    const decs = [1950, 1960, 1970, 1980, 1990, 2000, 2010, 2020];
    const chip = (dv, label, n) => '<button type="button" class="dchip' + ((dv === '' ? profDecade == null : profDecade === dv) ? ' on' : '') + (n ? '' : ' empty') + '" data-pdec="' + dv + '">' + label + ' <b>' + n + '</b></button>';
    const chips = chip('', 'All', rows.length) + decs.map(dv => chip(dv, '\'' + String(dv).slice(2) + 's', rows.filter(y => decadeOf(y.a) === dv).length)).join('');
    const sorters = { new: (p1, p2) => String(sortKey(p2.x)).localeCompare(String(sortKey(p1.x))) || String(p2.x.d).localeCompare(String(p1.x.d)),
                      high: (p1, p2) => p2.x.r - p1.x.r || String(sortKey(p2.x)).localeCompare(String(sortKey(p1.x))),
                      low: (p1, p2) => p1.x.r - p2.x.r || String(sortKey(p2.x)).localeCompare(String(sortKey(p1.x))) };
    const list = rows.filter(y => profDecade == null || decadeOf(y.a) === profDecade).sort(sorters[profSort]);
    const sortBtn = (k, label) => '<button type="button" class="dchip' + (profSort === k ? ' on' : '') + '" data-psort="' + k + '">' + label + '</button>';

    el.innerHTML = '<div style="display:grid;gap:16px">' + back +
      '<h2 style="font-size:26px">' + esc(who) + '</h2>' +
      '<div class="tiles">' +
        '<div class="tile"><b>' + rows.length + '</b><span>of ' + A.length.toLocaleString() + ' rated · ' + (rows.length / A.length * 100).toFixed(1) + '%</span></div>' +
        '<div class="tile"><b>' + avg.toFixed(2) + '</b><span>average rating out of 5</span></div>' +
        '<div class="tile"><b style="font-size:22px">' + esc(g.k) + '</b><span>most rated genre · ' + plural(g.n) + ', avg ' + g.avg.toFixed(1) + '</span></div>' +
        '<div class="tile"><b style="font-size:22px">' + esc(d.k) + '</b><span>most rated decade · ' + plural(d.n) + ', avg ' + d.avg.toFixed(1) + '</span></div>' +
      '</div>' +
      '<div class="panel"><h3>Everything ' + esc(who === 'You' ? 'you’ve' : who + ' has') + ' rated</h3>' +
        '<div class="stats">' + sortBtn('new', 'Newest') + sortBtn('high', 'Highest') + sortBtn('low', 'Lowest') + '</div>' +
        '<div class="stats">' + chips + '</div>' +
        (p.sharesNotes ? '' : '<p class="note">' + esc(p.username) + ' keeps their notes private, so only ratings are shown.</p>') +
        (list.length ? '<div class="list">' + list.map(y => feedItemHtml(y.x, { showUser: false, owner: p.username, shared: p.sharesNotes })).join('') + '</div>'
                     : '<p class="muted">Nothing rated from that decade yet.</p>') +
      '</div></div>';
  }
  const sortKey = x => x.at || (x.d ? x.d + 'T00:00:00.000Z' : '');

  $('view-feed').addEventListener('click', e => {
    const h = e.target.closest('[data-heart]'); if (h) { toggleHeart(h); return; }
    const u = e.target.closest('[data-user]'); if (u) { renderProfile(u.dataset.user); window.scrollTo(0, 0); return; }
    if (e.target.closest('[data-back]')) { renderFeed(); return; }
    const ps = e.target.closest('[data-psort]'); if (ps) { profSort = ps.dataset.psort; drawProfile(); return; }
    const pd = e.target.closest('[data-pdec]'); if (pd) { const v = pd.dataset.pdec === '' ? null : Number(pd.dataset.pdec); profDecade = profDecade === v ? null : v; drawProfile(); return; }
    const l = e.target.closest('[data-listen]'); if (l) { chosen = null; startListening(Number(l.dataset.listen)); show('spin'); }
  });

  // ---------- other people's ratings on album cards ----------
  let OTHERS = {};
  async function loadOthers() {
    if (!_onHostedWeb) return;
    try {
      const r = await apiFetch('/api/others');
      if (!r || !r.ok) return;
      OTHERS = await r.json();
      document.querySelectorAll('[data-others]').forEach(el => { el.removeAttribute('data-filled'); });
      fillOthers();
    } catch (e) {}
  }
  function othersHtml(a) { return _onHostedWeb ? '<div class="others" data-others="' + a.id + '"></div>' : ''; }
  function fillOthers() {
    document.querySelectorAll('[data-others]:not([data-filled])').forEach(el => {
      el.dataset.filled = '1';
      const list = (OTHERS[el.dataset.others] || []).slice().sort((p1, p2) => p2.r - p1.r);
      if (!list.length) { el.innerHTML = ''; return; }
      const summary = list.map(x => '<b>' + esc(x.user) + '</b> ' + fmtR(x.r) + '★').join(' · ');
      const detail = list.map(x => '<div class="other"><span>' + userLink(x.user) + ' ' + starsHtml(x.r) + ' <span class="muted">' + esc(ago(x)) + '</span></span>' +
        notesBlock(x, x.shared) + '</div>').join('');
      el.innerHTML = '<details><summary>' + summary + '</summary>' + detail + '</details>';
    });
  }
  // Fill these whenever any part of the page is redrawn (same trigger as the covers)
  new MutationObserver(() => { clearTimeout(fillOthers.t); fillOthers.t = setTimeout(fillOthers, 30); })
    .observe(document.body, { childList: true, subtree: true });
  // Names inside album cards open the profile in the Feed tab
  document.addEventListener('click', e => {
    const u = e.target.closest('.others [data-user]'); if (!u) return;
    e.preventDefault(); show('feed'); renderProfile(u.dataset.user); window.scrollTo(0, 0);
  });
  if (_onHostedWeb) {
    $('tab-feed').hidden = false; loadOthers(); checkHearts();
    setInterval(checkHearts, 2 * 60 * 1000);
    document.addEventListener('visibilitychange', checkHearts);
  }
  document.querySelector('.tabs').addEventListener('click', e => { const b = e.target.closest('button[data-view]'); if (b) show(b.dataset.view); });

  // Logo: back to the start — the album you're listening to, or the questions
  $('homeLink').addEventListener('click', e => {
    e.preventDefault();
    justSaved = null;
    $('pick').hidden = true;
    show('spin');
    renderNow(); renderRecent();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  $('goPick').onclick = () => { seen = new Set(); pick(); };

  // Android: open outside links in the Spotify app / browser
  if (native) document.addEventListener('click', e => {
    const l = e.target.closest('a[target="_blank"]'); if (!l) return;
    e.preventDefault(); native.openExternal(l.href);
  });

  function render() { renderHeader(); renderAsk(); renderNow(); renderLog(); renderRecent(); if (!S.now && $('pick').hidden) $('ask').hidden = false; }

  // ---------- boot ----------
  merge(lsGet());
  render();

  // Hosted-web: re-skin the Settings panel (the Apps Script URL/token fields are
  // no longer needed — your account owns the data). Add a Sign out button and,
  // for admins, a link to /admin.html.
  if (_onHostedWeb) {
    const sForm = $('settingsForm');
    if (sForm) {
      // Replace the entire form content with an account-oriented panel
      sForm.innerHTML = `
        <div class="field">
          <label>Signed in as</label>
          <div style="padding:10px 0;font-weight:600">${(localStorage.getItem('sn_username') || '').replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]))}</div>
        </div>
        <label class="switch" style="margin-bottom:6px"><input type="checkbox" id="shareNotes" checked> Show my notes, standout tracks, listening setup and place to other users in the Feed</label>
        <label class="switch" style="margin-bottom:6px"><input type="checkbox" id="heartEmails" checked> Email me a daily summary when someone hearts my ratings</label>
        <div class="actions" style="display:flex;gap:10px;flex-wrap:wrap">
          <button type="button" id="btnChangePw" class="btn">Change password</button>
          ${localStorage.getItem('sn_role') === 'admin' ? '<a href="/admin.html" class="btn">Manage users</a>' : ''}
          <button type="button" id="btnSignOut" class="btn">Sign out</button>
        </div>
        <div id="pwChange" hidden style="margin-top:14px;padding:14px;background:rgba(0,0,0,0.03);border-radius:6px">
          <div class="field"><label>Current password</label><input type="password" id="pwCur" autocomplete="current-password"></div>
          <div class="field"><label>New password (min 8 chars)</label><input type="password" id="pwNew" autocomplete="new-password"></div>
          <div class="actions" style="display:flex;gap:10px"><button type="button" id="pwSave" class="btn">Save</button><button type="button" id="pwCancel" class="btn">Cancel</button></div>
        </div>
        <div id="settingsStatus"></div>
      `;
      // Replace the Google Sheet intro and set-up steps with account wording
      const view = $('view-settings');
      const h2 = view && view.querySelector('h2'); if (h2) h2.textContent = 'Your account';
      const intro = h2 && h2.nextElementSibling; if (intro) intro.remove();
      if (view) view.querySelectorAll('h3, ol.steps').forEach(el => el.remove());
      $('btnSignOut').onclick = async () => {
        // Save anything not yet on the server before clearing this device's copy
        clearTimeout(apiSyncTimer); apiSyncTimer = null;
        try { await _syncUpApi(); } catch {}
        if (pending().length) {
          if (!confirm('Some ratings haven’t reached the server yet (are you offline?). Sign out anyway and lose them on this device?')) return;
        }
        Object.keys(localStorage).filter(k => k.startsWith('sn_')).forEach(k => localStorage.removeItem(k));
        try { localStorage.removeItem('spinnext.v1'); localStorage.removeItem('spinnext.owner'); } catch {}
        window.location.replace('/login.html');
      };
      $('btnChangePw').onclick = () => { $('pwChange').hidden = false; };
      $('pwCancel').onclick    = () => { $('pwChange').hidden = true; };
      $('pwSave').onclick      = async () => {
        const cur = $('pwCur').value, nw = $('pwNew').value;
        if (nw.length < 8) { setStatus('Password must be at least 8 characters', 'warn'); return; }
        const r = await apiFetch('/api/change-password', { method: 'POST', body: JSON.stringify({ currentPassword: cur, newPassword: nw }) });
        if (!r || !r.ok) { const d = r ? await r.json() : {}; setStatus(d.error || 'Failed', 'warn'); return; }
        $('pwChange').hidden = true; $('pwCur').value = ''; $('pwNew').value = '';
        setStatus('Password updated', 'ok');
      };
      apiFetch('/api/me').then(r => r && r.ok ? r.json() : null).then(m => { if (m) { $('shareNotes').checked = m.shareNotes !== false; $('heartEmails').checked = m.heartEmails !== false; } }).catch(() => {});
      $('heartEmails').onchange = async e => {
        const on = e.target.checked;
        const r = await apiFetch('/api/me', { method: 'PUT', body: JSON.stringify({ heartEmails: on }) }).catch(() => null);
        if (!r || !r.ok) { e.target.checked = !on; setStatus('Couldn’t save that setting. Try again.', 'warn'); return; }
        setStatus(on ? 'You’ll get an email on days when someone hearts your ratings.' : 'No more heart emails. You’ll still see hearts in the Feed.', 'ok');
      };
      $('shareNotes').onchange = async e => {
        const on = e.target.checked;
        const r = await apiFetch('/api/me', { method: 'PUT', body: JSON.stringify({ shareNotes: on }) }).catch(() => null);
        if (!r || !r.ok) { e.target.checked = !on; setStatus('Couldn’t save that setting. Try again.', 'warn'); return; }
        setStatus(on ? 'Your notes, setup and place are visible to other users.' : 'Your notes, setup and place are now private. Others see only your ratings.', 'ok');
      };
    }
    const envNote = $('envNote');
    if (envNote) envNote.textContent = 'Your ratings are stored on your account and sync across any device you sign in from.';
    const syncBtn = $('syncNow');
    if (syncBtn) syncBtn.hidden = false;
  }

  if (_onHostedWeb) {
    // Send a pending save straight away if the tab is closed or put in the background
    const flushNow = () => {
      if (!apiSyncTimer && !pending().length) return;
      clearTimeout(apiSyncTimer); apiSyncTimer = null;
      _syncUpApi({ keepalive: true }).catch(() => {});
    };
    window.addEventListener('pagehide', flushNow);
    // Retry anything that couldn't be sent while offline
    window.addEventListener('online', () => { syncAll().then(render).catch(() => {}); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushNow(); });
  }

  if (inArtifact && window.claude && typeof window.claude.use === 'function') connectDb();
  else if (_onHostedWeb) syncAll().then(render).catch(() => {});
  else if (configured()) syncAll().then(render).catch(() => {});

  if (ENV !== 'artifact') {
    let lastPull = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !configured() || Date.now() - lastPull < 60000) return;
      lastPull = Date.now();
      syncAll().then(render).catch(() => {});
    });
  }
  if (_onHostedWeb && location.hash === '#feed') { history.replaceState(null, '', location.pathname); show('feed'); }   // link from the email
  if (ENV === 'web' && 'serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
