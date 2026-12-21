/**
 * Spin Next backend — Node/Express.
 * Serves the existing static frontend (docs/) and adds a user-scoped state blob
 * endpoint + the same auth/invite/password-reset surface as the family-tree app.
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const db_module = require('./db');
const emailHelper = require('./email');
const digest = require('./digest');

const app = express();
const PORT = process.env.PORT || 3003;
const JWT_SECRET = process.env.JWT_SECRET || 'change-me-to-a-random-secret';

// nginx on the same machine passes on the visitor's address
app.set('trust proxy', 'loopback');
app.use(express.json({ limit: '2mb' }));

// Serve the login/invite/reset HTML pages first (public)
app.use(express.static(path.join(__dirname, 'public')));

// ── Token helpers ─────────────────────────────────────────────────────────
function makeToken() { return crypto.randomBytes(32).toString('base64url'); }
function hashToken(t) { return crypto.createHash('sha256').update(t).digest('hex'); }
function isoFromNow(ms) { return new Date(Date.now() + ms).toISOString().replace('T', ' ').slice(0, 19); }

// ── Auth middleware ───────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch { return res.status(401).json({ error: 'Invalid or expired token' }); }
}
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  next();
}

// ── Auth routes ───────────────────────────────────────────────────────────

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Username/email and password required' });
  const db = await db_module.getDb();
  const user = String(username).includes('@')
    ? db_module.getUserByEmail(db, username)
    : db_module.getUserByUsername(db, username);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  const token = jwt.sign(
    { userId: user.id, username: user.username, role: user.role || 'user' },
    JWT_SECRET, { expiresIn: '30d' }
  );
  res.json({ token, username: user.username, role: user.role || 'user' });
});

app.post('/api/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword || newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters' });
  }
  const db = await db_module.getDb();
  const user = db_module.getUserById(db, req.user.userId);
  if (!bcrypt.compareSync(currentPassword, user.password_hash)) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }
  db_module.updatePassword(db, user.id, bcrypt.hashSync(newPassword, 10));
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, async (req, res) => {
  const db = await db_module.getDb();
  const user = db_module.getUserById(db, req.user.userId);
  if (!user) return res.status(404).json({ error: 'Not found' });
  res.json({ id: user.id, username: user.username, email: user.email, role: user.role, shareNotes: user.share_notes !== 0, heartEmails: user.heart_emails !== 0 });
});

app.put('/api/me', requireAuth, async (req, res) => {
  const { shareNotes, heartEmails } = req.body || {};
  if (typeof shareNotes !== 'boolean' && typeof heartEmails !== 'boolean') return res.status(400).json({ error: 'Nothing to update' });
  const db = await db_module.getDb();
  if (typeof shareNotes === 'boolean') db_module.setShareNotes(db, req.user.userId, shareNotes);
  if (typeof heartEmails === 'boolean') db_module.setHeartEmails(db, req.user.userId, heartEmails);
  res.json({ ok: true });
});

// ── Feed + profiles (everyone signed in can see everyone's ratings) ───────

// A rating as other people see it: notes, standout tracks, setup and place only if that user shares them
function publicRating(id, r, shareNotes) {
  return { id: Number(id), r: r.r, d: r.d || '', at: r.at || '',
    // A tagged location is shown to others only as its town name, never the coordinates
    ...(shareNotes ? { n: r.n || '', t: r.t || '', g: r.g || '', gd: r.gd || '', p: r.p || '', sn: r.sn || '', gi: Array.isArray(r.gi) ? r.gi : [],
      ph: r.ph || '', pl: (r.lc && r.lc.label) || '' } : {}) };
}
// Swap the gear ids on each rating for the items themselves (name, kind, Amazon product)
function withGear(db, list) {
  const map = db_module.getGearByIds(db, [...new Set(list.flatMap(x => x.gi || []))]);
  for (const x of list) { if (x.gi) { x.gear = x.gi.map(id => map.get(Number(id))).filter(Boolean); delete x.gi; } }
  return list;
}

// ── Amazon affiliate settings + listening gear ────────────────────────────

// AMAZON_TAGS="com.au=yourtag-22,de=yourtag-21" — store suffix = Associates tracking id
const AMAZON_MARKETS = ['com', 'com.au', 'de', 'co.uk', 'ca', 'fr', 'it', 'es', 'nl'];
const AMAZON_TAGS = Object.fromEntries(String(process.env.AMAZON_TAGS || '').split(',').map(s => s.trim().split('='))
  .filter(([m, t]) => AMAZON_MARKETS.includes(m) && /^[\w-]{3,40}$/.test(t || '')));
app.get('/api/config', requireAuth, (req, res) => res.json({ amazonTags: AMAZON_TAGS }));

// Product id and store from a pasted Amazon product link
function parseAmazonLink(link) {
  let u; try { u = new URL(String(link).trim()); } catch { return { error: 'That isn’t a link.' }; }
  if (/^(a\.co|amzn\.to|amzn\.eu|amzn\.asia)$/.test(u.hostname)) return { error: 'Short Amazon links can’t be read. Open the link and copy the full address from the browser instead.' };
  const m = u.hostname.match(/(?:^|\.)amazon\.(com\.au|co\.uk|com|de|ca|fr|it|es|nl)$/);
  if (u.protocol !== 'https:' || !m) return { error: 'That isn’t an Amazon product link.' };
  const a = u.pathname.match(/\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/asin)\/([A-Z0-9]{10})(?:[/?]|$)/i);
  if (!a) return { error: 'Couldn’t find the product in that link. Use the link of the product page itself.' };
  return { asin: a[1].toUpperCase(), market: m[1] };
}

app.get('/api/gear', requireAuth, async (req, res) => {
  const kind = db_module.GEAR_KINDS.includes(req.query.kind) ? req.query.kind : null;
  const db = await db_module.getDb();
  res.json(db_module.searchGear(db, String(req.query.q || '').slice(0, 80), kind, 12));
});

app.post('/api/gear', requireAuth, async (req, res) => {
  const { kind, name, link } = req.body || {};
  const clean = String(name || '').replace(/\s+/g, ' ').trim();
  if (!db_module.GEAR_KINDS.includes(kind)) return res.status(400).json({ error: 'Pick what kind of gear it is.' });
  if (clean.length < 2 || clean.length > 80) return res.status(400).json({ error: 'Give the product name (2 to 80 characters).' });
  let amazon = {};
  if (link) { amazon = parseAmazonLink(link); if (amazon.error) return res.status(400).json({ error: amazon.error }); }
  const db = await db_module.getDb();
  res.json(db_module.addGear(db, { kind, name: clean, asin: amazon.asin, market: amazon.market, userId: req.user.userId }));
});

// My setups: [{ id, name, items: [gear id, ...] }], with the items spelled out
app.get('/api/setups', requireAuth, async (req, res) => {
  const db = await db_module.getDb();
  const setups = db_module.getSetups(db, req.user.userId);
  res.json({ setups, gear: [...db_module.getGearByIds(db, setups.flatMap(s => s.items)).values()] });
});

app.put('/api/setups', requireAuth, async (req, res) => {
  const list = (req.body || {}).setups;
  if (!Array.isArray(list) || list.length > 12) return res.status(400).json({ error: 'Up to 12 setups.' });
  const db = await db_module.getDb();
  const known = db_module.getGearByIds(db, list.flatMap(s => (s && Array.isArray(s.items)) ? s.items : []));
  const setups = [];
  for (const s of list) {
    const name = String((s && s.name) || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const id = String((s && s.id) || '').replace(/[^\w-]/g, '').slice(0, 20);
    if (!name || !id) return res.status(400).json({ error: 'Each setup needs a name.' });
    const items = [...new Set((s.items || []).map(Number))].filter(i => known.has(i)).slice(0, 12);
    setups.push({ id, name, items });
  }
  db_module.setSetups(db, req.user.userId, setups);
  res.json({ setups, gear: [...known.values()] });
});
const sortKey = x => x.at || (x.d ? x.d + 'T00:00:00.000Z' : '');

const heartsOf = (map, raterId, albumId) => map.get(raterId + ':' + albumId) || { hearts: 0, hearted: false };

// Heart (PUT) or un-heart (DELETE) someone else's rating
async function heartRoute(req, res) {
  const db = await db_module.getDb();
  const rater = db_module.getUserByUsername(db, req.params.username);
  const albumId = Number(req.params.albumId);
  const rating = rater && (db_module.getState(db, rater.id).ratings || {})[albumId];
  if (!rating || rating.r == null) return res.status(404).json({ error: 'No such rating' });
  if (rater.id === req.user.userId) return res.status(400).json({ error: 'You can’t heart your own rating' });
  if (!db_module.getUserById(db, req.user.userId)) return res.status(401).json({ error: 'Unauthorized' });
  db_module.setHeart(db, rater.id, albumId, req.user.userId, req.method === 'PUT');
  res.json(heartsOf(db_module.getHearts(db, req.user.userId), rater.id, albumId));
}
app.put('/api/hearts/:username/:albumId', requireAuth, heartRoute);
app.delete('/api/hearts/:username/:albumId', requireAuth, heartRoute);

// New hearts on my ratings: the count for the badge, and the list (which marks them as seen)
app.get('/api/notifications', requireAuth, async (req, res) => {
  const db = await db_module.getDb();
  res.json({ unseen: db_module.countUnseenHearts(db, req.user.userId) });
});
app.post('/api/notifications/open', requireAuth, async (req, res) => {
  const db = await db_module.getDb();
  res.json(db_module.openHeartNotifications(db, req.user.userId).map(h => ({
    user: h.username, id: h.album_id, at: h.created_at.replace(' ', 'T') + 'Z', isNew: !h.seen,
  })));
});

app.get('/api/feed', requireAuth, async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 60, 1), 200);
  const db = await db_module.getDb();
  const hearts = db_module.getHearts(db, req.user.userId);
  const items = [];
  for (const u of db_module.getAllUserStates(db)) {
    for (const [id, r] of Object.entries(u.state.ratings || {})) {
      if (r && r.r != null) items.push({ user: u.username, ...publicRating(id, r, u.shareNotes), ...heartsOf(hearts, u.id, id) });
    }
  }
  items.sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
  res.json(withGear(db, items.slice(0, limit)));
});

// Everyone on Spin Next, with a short summary for the People list
app.get('/api/people', requireAuth, async (req, res) => {
  const db = await db_module.getDb();
  const people = db_module.getAllUserStates(db).map(u => {
    const rs = Object.values(u.state.ratings || {}).filter(r => r && r.r != null);
    const last = rs.map(sortKey).sort().pop() || '';
    return {
      username: u.username,
      rated: rs.length,
      avg: rs.length ? rs.reduce((t, r) => t + r.r, 0) / rs.length : null,
      last,
    };
  }).filter(p => p.rated > 0 || p.username === req.user.username)
    .sort((a, b) => b.last.localeCompare(a.last) || b.rated - a.rated);
  res.json(people);
});

// Other users' ratings keyed by album id, so album cards can show "Lorenz 3★ · Philipp 4★"
app.get('/api/others', requireAuth, async (req, res) => {
  const db = await db_module.getDb();
  const byAlbum = {};
  for (const u of db_module.getAllUserStates(db)) {
    if (u.username === req.user.username) continue;
    for (const [id, r] of Object.entries(u.state.ratings || {})) {
      if (!r || r.r == null) continue;
      (byAlbum[id] = byAlbum[id] || []).push({ user: u.username, ...publicRating(id, r, u.shareNotes), shared: u.shareNotes });
    }
  }
  withGear(db, Object.values(byAlbum).flat());
  res.json(byAlbum);
});

app.get('/api/profile/:username', requireAuth, async (req, res) => {
  const db = await db_module.getDb();
  const u = db_module.getAllUserStates(db).find(x => x.username === req.params.username);
  if (!u) return res.status(404).json({ error: 'No such user' });
  const hearts = db_module.getHearts(db, req.user.userId);
  const ratings = Object.entries(u.state.ratings || {})
    .filter(([, r]) => r && r.r != null)
    .map(([id, r]) => ({ ...publicRating(id, r, u.shareNotes), ...heartsOf(hearts, u.id, id) }))
    .sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
  res.json({ username: u.username, sharesNotes: u.shareNotes, ratings: withGear(db, ratings) });
});

// ── Per-user state (the ratings/notes/prefs blob) ─────────────────────────

app.get('/api/state', requireAuth, async (req, res) => {
  const db = await db_module.getDb();
  res.json(db_module.getState(db, req.user.userId));
});

app.put('/api/state', requireAuth, async (req, res) => {
  const body = req.body || {};
  if (typeof body !== 'object') return res.status(400).json({ error: 'Body must be an object' });
  const db = await db_module.getDb();
  const merged = db_module.mergeState(db_module.getState(db, req.user.userId), body);
  db_module.setState(db, req.user.userId, merged);
  res.json({ ok: true, ratings: Object.keys(merged.ratings).length });
});

// ── Album covers (small copies of spun albums' artwork) ───────────────────

const COVER_DIR = path.join(path.dirname(path.resolve(process.env.DB_PATH || path.join(__dirname, 'server-data', 'spin.db'))), 'covers');
fs.mkdirSync(COVER_DIR, { recursive: true });

app.post('/api/covers/:id', requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || id > 5000) return res.status(400).json({ error: 'Bad album id' });
  const file = path.join(COVER_DIR, id + '.jpg');
  if (fs.existsSync(file)) return res.json({ ok: true, cached: true });

  let url;
  try { url = new URL(String((req.body || {}).url || '')); } catch { return res.status(400).json({ error: 'Bad url' }); }
  // Only Apple's artwork CDN — never fetch arbitrary addresses on the server's behalf
  if (url.protocol !== 'https:' || !/(^|\.)mzstatic\.com$/.test(url.hostname)) {
    return res.status(400).json({ error: 'Only iTunes artwork is accepted' });
  }
  try {
    const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
    const type = r.headers.get('content-type') || '';
    if (!r.ok || !/^image\/(jpeg|png|webp)/.test(type)) return res.status(502).json({ error: 'Not an image' });
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 300 * 1024) return res.status(502).json({ error: 'Image too large' });
    fs.writeFileSync(file, buf);
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: 'Could not fetch artwork' });
  }
});

// ── Photos people attach to a listen ──────────────────────────────────────
// The browser shrinks the photo and re-encodes it as JPEG (which drops GPS and camera data).
// Each file gets a long random name, so a photo can only be opened by someone shown its link.
const PHOTO_DIR = path.join(path.dirname(COVER_DIR), 'photos');
fs.mkdirSync(PHOTO_DIR, { recursive: true });

app.post('/api/photos', requireAuth, async (req, res) => {
  const m = String((req.body || {}).data || '').match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return res.status(400).json({ error: 'Send the photo as a JPEG.' });
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length < 100 || buf.length > 1400 * 1024 || buf[0] !== 0xff || buf[1] !== 0xd8) return res.status(400).json({ error: 'That photo couldn’t be read, or it’s too big.' });
  const db = await db_module.getDb();
  const id = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(PHOTO_DIR, id + '.jpg'), buf);
  db_module.addPhoto(db, id, req.user.userId);
  res.status(201).json({ id });
});
app.use('/photos', express.static(PHOTO_DIR, { maxAge: '30d', fallthrough: false }));

// Served without login: album art isn't private. 404s (no SPA fallback) so the app can fall back to Apple.
app.use('/covers', express.static(COVER_DIR, { maxAge: '30d', fallthrough: false }));

// ── User management (admin) ───────────────────────────────────────────────

app.get('/api/users', requireAuth, requireAdmin, async (req, res) => {
  const db = await db_module.getDb();
  res.json(db_module.getAllUsers(db));
});

app.post('/api/users', requireAuth, requireAdmin, async (req, res) => {
  const { username, email, password, role } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Invalid email' });
  const validRoles = ['admin', 'user'];
  if (role && !validRoles.includes(role)) return res.status(400).json({ error: 'Invalid role' });
  const db = await db_module.getDb();
  if (db_module.getUserByUsername(db, username)) return res.status(409).json({ error: 'Username already taken' });
  if (email && db_module.getUserByEmail(db, email)) return res.status(409).json({ error: 'Email already registered' });
  const user = db_module.createUser(db, username, bcrypt.hashSync(password, 10), role || 'user', email || null);
  res.status(201).json(user);
});

app.put('/api/users/:id', requireAuth, requireAdmin, async (req, res) => {
  const { password, role, email } = req.body || {};
  if (!password && role === undefined && email === undefined) {
    return res.status(400).json({ error: 'Nothing to update' });
  }
  const validRoles = ['admin', 'user'];
  if (role !== undefined && !validRoles.includes(role)) return res.status(400).json({ error: 'Invalid role' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Invalid email' });
  const db = await db_module.getDb();
  if (email) {
    const existing = db_module.getUserByEmail(db, email);
    if (existing && String(existing.id) !== String(req.params.id)) return res.status(409).json({ error: 'Email already in use' });
  }
  const updates = {};
  if (password) {
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    updates.passwordHash = bcrypt.hashSync(password, 10);
  }
  if (role !== undefined)  updates.role = role;
  if (email !== undefined) updates.email = email;
  db_module.updateUser(db, req.params.id, updates);
  res.json({ ok: true });
});

app.delete('/api/users/:id', requireAuth, requireAdmin, async (req, res) => {
  if (String(req.user.userId) === String(req.params.id)) {
    return res.status(400).json({ error: 'Cannot delete your own account' });
  }
  const db = await db_module.getDb();
  db_module.deleteUser(db, req.params.id);
  res.json({ ok: true });
});

// ── Invitations (email-based) ─────────────────────────────────────────────

app.post('/api/invitations', requireAuth, requireAdmin, async (req, res) => {
  if (!emailHelper.isConfigured()) return res.status(503).json({ error: 'Email not configured' });
  const { email, role } = req.body || {};
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Valid email required' });
  const validRoles = ['admin', 'user'];
  if (role && !validRoles.includes(role)) return res.status(400).json({ error: 'Invalid role' });
  const db = await db_module.getDb();
  if (db_module.getUserByEmail(db, email)) return res.status(409).json({ error: 'A user with that email already exists' });
  if (db_module.getPendingInvitationByEmail(db, email)) return res.status(409).json({ error: 'Invitation already pending' });

  const token = makeToken();
  const invite = db_module.createInvitation(db, {
    email, role: role || 'user',
    tokenHash: hashToken(token),
    invitedBy: req.user.username,
    expiresAt: isoFromNow(7 * 24 * 60 * 60 * 1000),
  });

  try {
    await emailHelper.sendInvitation({ to: email, inviterName: req.user.username, role: role || 'user', token });
  } catch (err) {
    db_module.deleteInvitation(db, invite.id);
    return res.status(502).json({ error: 'Failed to send email: ' + err.message });
  }
  res.status(201).json({ id: invite.id, email: invite.email, role: invite.role });
});

app.get('/api/invitations', requireAuth, requireAdmin, async (req, res) => {
  const db = await db_module.getDb();
  res.json(db_module.getAllPendingInvitations(db));
});

app.delete('/api/invitations/:id', requireAuth, requireAdmin, async (req, res) => {
  const db = await db_module.getDb();
  db_module.deleteInvitation(db, req.params.id);
  res.json({ ok: true });
});

app.get('/api/invitations/verify/:token', async (req, res) => {
  const db = await db_module.getDb();
  const invite = db_module.getInvitationByTokenHash(db, hashToken(req.params.token));
  if (!invite || invite.accepted_at) return res.status(404).json({ error: 'Invitation not found or already used' });
  if (new Date(invite.expires_at) < new Date()) return res.status(410).json({ error: 'Invitation has expired' });
  res.json({ email: invite.email, role: invite.role, invited_by: invite.invited_by });
});

app.post('/api/invitations/accept', async (req, res) => {
  const { token, username, password } = req.body || {};
  if (!token || !username || !password) return res.status(400).json({ error: 'token, username, password required' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  const db = await db_module.getDb();
  const invite = db_module.getInvitationByTokenHash(db, hashToken(token));
  if (!invite || invite.accepted_at) return res.status(404).json({ error: 'Invitation not found or already used' });
  if (new Date(invite.expires_at) < new Date()) return res.status(410).json({ error: 'Invitation has expired' });
  if (db_module.getUserByUsername(db, username)) return res.status(409).json({ error: 'Username already taken' });
  if (db_module.getUserByEmail(db, invite.email)) return res.status(409).json({ error: 'Email already registered' });

  const user = db_module.createUser(db, username, bcrypt.hashSync(password, 10), invite.role, invite.email);
  db_module.markInvitationAccepted(db, invite.id);
  const jwtToken = jwt.sign({ userId: user.id, username: user.username, role: user.role || 'user' }, JWT_SECRET, { expiresIn: '30d' });
  res.status(201).json({ token: jwtToken, username: user.username, role: user.role || 'user' });
});

// ── Open invitations (shareable setup links) ──────────────────────────────

app.post('/api/open-invitations', requireAuth, requireAdmin, async (req, res) => {
  const { role } = req.body || {};
  const validRoles = ['admin', 'user'];
  if (role && !validRoles.includes(role)) return res.status(400).json({ error: 'Invalid role' });
  const db = await db_module.getDb();
  const token = makeToken();
  const open = db_module.createOpenInvitation(db, {
    role: role || 'user',
    tokenHash: hashToken(token),
    invitedBy: req.user.username,
    expiresAt: isoFromNow(7 * 24 * 60 * 60 * 1000),
  });
  const baseUrl = (process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  res.status(201).json({
    id: open.id, role: open.role, expires_at: open.expires_at,
    link: `${baseUrl}/claim-invite.html?token=${token}`,
  });
});

app.get('/api/open-invitations', requireAuth, requireAdmin, async (req, res) => {
  const db = await db_module.getDb();
  res.json(db_module.getActiveOpenInvitations(db));
});

app.delete('/api/open-invitations/:id', requireAuth, requireAdmin, async (req, res) => {
  const db = await db_module.getDb();
  db_module.deleteOpenInvitation(db, req.params.id);
  res.json({ ok: true });
});

app.get('/api/open-invitations/verify/:token', async (req, res) => {
  const db = await db_module.getDb();
  const open = db_module.getOpenInvitationByTokenHash(db, hashToken(req.params.token));
  if (!open || open.used_at) return res.status(404).json({ error: 'Setup link not found or already used' });
  if (new Date(open.expires_at) < new Date()) return res.status(410).json({ error: 'Setup link has expired' });
  res.json({ role: open.role, invited_by: open.invited_by });
});

app.post('/api/open-invitations/claim', async (req, res) => {
  if (!emailHelper.isConfigured()) return res.status(503).json({ error: 'Email not configured' });
  const { token, email } = req.body || {};
  if (!token || !email) return res.status(400).json({ error: 'Token and email required' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Invalid email format' });

  const db = await db_module.getDb();
  const open = db_module.getOpenInvitationByTokenHash(db, hashToken(token));
  if (!open || open.used_at) return res.status(404).json({ error: 'Setup link not found or already used' });
  if (new Date(open.expires_at) < new Date()) return res.status(410).json({ error: 'Setup link has expired' });
  if (db_module.getUserByEmail(db, email)) return res.status(409).json({ error: 'A user with that email already exists' });
  if (db_module.getPendingInvitationByEmail(db, email)) return res.status(409).json({ error: 'An invitation is already pending for that email' });

  const inviteToken = makeToken();
  const invite = db_module.createInvitation(db, {
    email,
    role: open.role,
    tokenHash: hashToken(inviteToken),
    invitedBy: open.invited_by,
    expiresAt: isoFromNow(7 * 24 * 60 * 60 * 1000),
  });

  try {
    await emailHelper.sendInvitation({ to: email, inviterName: open.invited_by, role: open.role, token: inviteToken });
  } catch (err) {
    db_module.deleteInvitation(db, invite.id);
    return res.status(502).json({ error: 'Could not send setup email: ' + err.message });
  }
  db_module.markOpenInvitationUsed(db, open.id, email);
  res.json({ ok: true, message: `Setup email sent to ${email}` });
});

// ── Sign in with just an email address ────────────────────────────────────
// Existing accounts get a one-time sign-in link. Unknown addresses get a link to create an
// account, unless the admin has turned open sign-up off. The answer is the same either way,
// so nobody can use this to find out who has an account.

const linkLimits = new Map();   // ip or email -> recent send times
function tooMany(key, max, windowMs) {
  const now = Date.now(), list = (linkLimits.get(key) || []).filter(t => now - t < windowMs);
  if (list.length >= max) { linkLimits.set(key, list); return true; }
  list.push(now); linkLimits.set(key, list);
  if (linkLimits.size > 5000) linkLimits.clear();
  return false;
}
const openSignup = db => db_module.getMeta(db, 'open_signup') !== '0';

app.post('/api/email-link', async (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (!emailHelper.isConfigured()) return res.status(503).json({ error: 'Email isn’t set up on this server.' });
  if (tooMany('ip:' + req.ip, 10, 60 * 60 * 1000) || tooMany('em:' + email, 3, 15 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many links requested. Wait a few minutes and try again.' });
  }
  const ok = { ok: true, message: 'Check your inbox. If the email doesn’t arrive within a few minutes, look in your spam folder.' };
  const db = await db_module.getDb();
  const user = db_module.getUserByEmail(db, email);
  try {
    if (user) {
      const token = makeToken();
      db_module.createPasswordReset(db, { userId: user.id, tokenHash: hashToken(token), expiresAt: isoFromNow(30 * 60 * 1000) });
      await emailHelper.sendLoginLink({ to: user.email, username: user.username, token });
    } else if (openSignup(db)) {
      const old = db_module.getPendingInvitationByEmail(db, email);
      if (old) db_module.deleteInvitation(db, old.id);
      const token = makeToken();
      db_module.createInvitation(db, { email, role: 'user', tokenHash: hashToken(token), invitedBy: 'self-signup', expiresAt: isoFromNow(24 * 60 * 60 * 1000) });
      await emailHelper.sendSignupLink({ to: email, token });
    }
  } catch (err) {
    console.error('Email link failed:', err.message);
    return res.status(502).json({ error: 'The email couldn’t be sent just now. Try again in a minute.' });
  }
  res.json(ok);
});

// Opening the link signs you in. The token can only be used once.
app.post('/api/email-link/confirm', async (req, res) => {
  const token = String((req.body || {}).token || '');
  const db = await db_module.getDb();
  const row = token && db_module.getPasswordResetByTokenHash(db, hashToken(token));
  const user = row && db_module.getUserById(db, row.user_id);
  if (!user) return res.status(404).json({ error: 'This sign-in link has expired or was already used. Request a new one.' });
  db_module.markResetUsed(db, row.id);
  const jwtToken = jwt.sign({ userId: user.id, username: user.username, role: user.role || 'user', el: Date.now() }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token: jwtToken, username: user.username, role: user.role || 'user' });
});

// Right after signing in by email you may set a new password without the old one
app.post('/api/set-password', requireAuth, async (req, res) => {
  const { newPassword } = req.body || {};
  if (!req.user.el || Date.now() - req.user.el > 15 * 60 * 1000) return res.status(403).json({ error: 'Sign in with a new email link to set your password, or change it in Settings.' });
  if (!newPassword || newPassword.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  const db = await db_module.getDb();
  db_module.updatePassword(db, req.user.userId, bcrypt.hashSync(newPassword, 10));
  res.json({ ok: true });
});

app.get('/api/admin/settings', requireAuth, requireAdmin, async (req, res) => {
  const db = await db_module.getDb();
  res.json({ openSignup: openSignup(db) });
});
app.put('/api/admin/settings', requireAuth, requireAdmin, async (req, res) => {
  const { openSignup: on } = req.body || {};
  if (typeof on !== 'boolean') return res.status(400).json({ error: 'Nothing to update' });
  const db = await db_module.getDb();
  db_module.setMeta(db, 'open_signup', on ? '1' : '0');
  res.json({ openSignup: on });
});

// ── Password reset ────────────────────────────────────────────────────────

app.post('/api/password-reset/request', async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ error: 'Email required' });
  const db = await db_module.getDb();
  const user = db_module.getUserByEmail(db, email);
  if (user && emailHelper.isConfigured()) {
    const token = makeToken();
    db_module.createPasswordReset(db, {
      userId: user.id, tokenHash: hashToken(token),
      expiresAt: isoFromNow(60 * 60 * 1000),
    });
    try { await emailHelper.sendPasswordReset({ to: user.email, username: user.username, token }); }
    catch (err) { console.error('Reset email failed:', err.message); }
  }
  res.json({ ok: true, message: 'If an account exists for that email, a reset link has been sent.' });
});

app.get('/api/password-reset/verify/:token', async (req, res) => {
  const db = await db_module.getDb();
  const row = db_module.getPasswordResetByTokenHash(db, hashToken(req.params.token));
  if (!row) return res.status(404).json({ error: 'Reset link is invalid or has expired' });
  const user = db_module.getUserById(db, row.user_id);
  res.json({ ok: true, username: user ? user.username : null });
});

app.post('/api/password-reset/confirm', async (req, res) => {
  const { token, newPassword } = req.body || {};
  if (!token || !newPassword) return res.status(400).json({ error: 'token and newPassword required' });
  if (newPassword.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  const db = await db_module.getDb();
  const row = db_module.getPasswordResetByTokenHash(db, hashToken(token));
  if (!row) return res.status(404).json({ error: 'Reset link is invalid or has expired' });
  db_module.updatePassword(db, row.user_id, bcrypt.hashSync(newPassword, 10));
  db_module.markResetUsed(db, row.id);
  res.json({ ok: true });
});

// ── Static frontend (docs/ — the existing Spin Next app) ──────────────────
// Served AFTER public/ so /login.html etc. win when there's a conflict.
app.use(express.static(path.join(__dirname, 'docs')));

// SPA fallback: let the frontend route anything we didn't handle
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'docs', 'index.html'));
});

// ── Start ─────────────────────────────────────────────────────────────────

db_module.getDb().then(() => {
  app.listen(PORT, () => {
    console.log(`\n💿 Spin Next running at http://localhost:${PORT}\n`);
    digest.start();
  });
});
