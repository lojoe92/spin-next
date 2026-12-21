/**
 * Spin Next database layer — sql.js (pure WASM SQLite, no native deps).
 * Users + a per-user state blob (ratings, skipped, history, prefs as JSON).
 * Auth tables are near-identical to family-tree so the two apps share a mental model.
 */
const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');

// Keep the runtime SQLite file in server-data/ so it never collides with the
// build inputs under data/ (albums.json, tags.json etc.).
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'server-data', 'spin.db');

let _db = null;

async function getDb() {
  if (_db) return _db;
  const SQL = await initSqlJs();
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

  _db = fs.existsSync(DB_PATH)
    ? new SQL.Database(fs.readFileSync(DB_PATH))
    : new SQL.Database();

  initSchema(_db);
  return _db;
}

function persist(db) {
  const data = db.export();
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  fs.writeFileSync(DB_PATH, Buffer.from(data));
}

function initSchema(db) {
  db.run(`PRAGMA foreign_keys = ON;`);
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      email TEXT,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'user',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS spin_state (
      user_id INTEGER PRIMARY KEY,
      data TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS invitations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      token_hash TEXT NOT NULL,
      invited_by TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      accepted_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS open_invitations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      role TEXT NOT NULL DEFAULT 'user',
      token_hash TEXT NOT NULL,
      invited_by TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      used_for_email TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS hearts (
      rater_id INTEGER NOT NULL,
      album_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (rater_id, album_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS photos (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS gear (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      asin TEXT,
      market TEXT,
      added_by INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE (kind, name_key)
    );
    CREATE TABLE IF NOT EXISTS password_resets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // Migrations
  for (const col of [
    'ALTER TABLE users ADD COLUMN share_notes INTEGER DEFAULT 1',
    'ALTER TABLE users ADD COLUMN heart_emails INTEGER DEFAULT 1',
    'ALTER TABLE hearts ADD COLUMN seen INTEGER DEFAULT 0',
    'ALTER TABLE hearts ADD COLUMN emailed INTEGER DEFAULT 0',
    "ALTER TABLE users ADD COLUMN setups TEXT DEFAULT '[]'",
  ]) {
    try { db.run(col); } catch (_) { /* already there */ }
  }

  // Popular gear so the shared list is useful from the start
  if (!queryOne(db, 'SELECT id FROM gear LIMIT 1')) {
    const seedFile = path.join(__dirname, 'data', 'gear-seed.json');
    if (fs.existsSync(seedFile)) {
      const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
      for (const [kind, names] of Object.entries(seed)) {
        for (const name of names) db.run('INSERT OR IGNORE INTO gear (kind, name, name_key) VALUES (?, ?, ?)', [kind, name, gearKey(name)]);
      }
      persist(db);
    }
  }

  // Default admin if no users exist
  const rows = db.exec('SELECT COUNT(*) AS c FROM users');
  const count = rows[0]?.values[0][0] || 0;
  if (count === 0) {
    const defaultPassword = process.env.ADMIN_PASSWORD || 'change-me-please';
    const username = process.env.ADMIN_USERNAME || 'admin';
    const email = process.env.ADMIN_EMAIL || null;
    const hash = bcrypt.hashSync(defaultPassword, 10);
    db.run('INSERT INTO users (username, email, password_hash, role) VALUES (?, ?, ?, ?)',
      [username, email, hash, 'admin']);
    persist(db);
    console.log(`Default admin created: username="${username}" (password from ADMIN_PASSWORD)`);
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

function queryAll(db, sql, params = []) {
  const res = db.exec(sql, params);
  if (!res.length) return [];
  const { columns, values } = res[0];
  return values.map(row => Object.fromEntries(columns.map((c, i) => [c, row[i]])));
}
function queryOne(db, sql, params = []) { return queryAll(db, sql, params)[0] || null; }

// ── Users ──────────────────────────────────────────────────────────────────

function getUserByUsername(db, username) {
  return queryOne(db, 'SELECT * FROM users WHERE username = ?', [username]);
}
function getUserByEmail(db, email) {
  return queryOne(db, 'SELECT * FROM users WHERE LOWER(email) = LOWER(?)', [email]);
}
function getUserById(db, id) {
  return queryOne(db, 'SELECT * FROM users WHERE id = ?', [id]);
}
function getAllUsers(db) {
  return queryAll(db, 'SELECT id, username, email, role, created_at FROM users ORDER BY id');
}
function createUser(db, username, passwordHash, role, email) {
  db.run('INSERT INTO users (username, email, password_hash, role) VALUES (?, ?, ?, ?)',
    [username, email || null, passwordHash, role || 'user']);
  persist(db);
  return queryOne(db, 'SELECT id, username, email, role FROM users WHERE username = ?', [username]);
}
function updateUser(db, id, { passwordHash, role, email }) {
  if (passwordHash !== undefined) db.run('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, id]);
  if (role !== undefined)         db.run('UPDATE users SET role = ? WHERE id = ?', [role, id]);
  if (email !== undefined)        db.run('UPDATE users SET email = ? WHERE id = ?', [email || null, id]);
  persist(db);
}
function updatePassword(db, userId, newHash) {
  db.run('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, userId]);
  persist(db);
}
function deleteUser(db, id) {
  db.run('DELETE FROM spin_state WHERE user_id = ?', [id]);
  db.run('DELETE FROM hearts WHERE user_id = ? OR rater_id = ?', [id, id]);
  db.run('DELETE FROM users WHERE id = ?', [id]);
  persist(db);
}

// ── Per-user state blob ────────────────────────────────────────────────────

function getState(db, userId) {
  const row = queryOne(db, 'SELECT data FROM spin_state WHERE user_id = ?', [userId]);
  if (!row) return {};
  try { return JSON.parse(row.data); } catch { return {}; }
}
// Merge a device's copy into the stored state so no device can wipe another's data.
// Ratings are only ever added or updated (the app has no "unrate"), skips only grow,
// and a rating without notes never blanks notes saved from another device.
function mergeState(cur, inc) {
  cur = cur || {}; inc = inc || {};
  const out = Object.assign({}, cur);
  const ratings = Object.assign({}, cur.ratings || {});
  const now = new Date().toISOString();
  for (const [id, r] of Object.entries(inc.ratings || {})) {
    if (!r) continue;
    // Devices send every rating they hold; s === 1 means "unchanged since the last sync",
    // so it must not overwrite an edit made meanwhile on another device.
    // A synced rating the server no longer has was deleted here, so don't bring it back.
    if (r.s === 1) continue;
    const old = ratings[id] || {};
    // Stamp the exact time a rating is first saved or changed (drives the feed)
    const changed = !ratings[id] || old.r !== r.r || (r.n && r.n !== old.n) || (r.t && r.t !== old.t);
    ratings[id] = Object.assign({}, old, r, {
      n: r.n || old.n || '',
      t: r.t || old.t || '',
      s: 1,
      at: changed ? now : (old.at || r.at || ''),
    });
  }
  out.ratings = ratings;
  out.skipped = Array.from(new Set([...(cur.skipped || []), ...(inc.skipped || [])]));
  const hist = new Map();
  for (const h of [...(cur.history || []), ...(inc.history || [])]) {
    if (!h || h.id == null) continue;
    const prev = hist.get(h.id);
    if (!prev || String(h.d || '') > String(prev.d || '')) hist.set(h.id, h);
  }
  out.history = [...hist.values()].sort((a, b) => String(b.d || '').localeCompare(String(a.d || ''))).slice(0, 60);
  for (const k of ['prefs', 'now', 'nowSince', 'draft']) if (k in inc) out[k] = inc[k];
  return out;
}

// Every user with their state — for the feed and profiles
function getAllUserStates(db) {
  return queryAll(db, `SELECT u.id, u.username, COALESCE(u.share_notes, 1) AS share_notes, s.data
                       FROM users u LEFT JOIN spin_state s ON s.user_id = u.id`)
    .map(row => {
      let state = {};
      try { state = JSON.parse(row.data || '{}'); } catch (_) {}
      return { id: row.id, username: row.username, shareNotes: !!row.share_notes, state };
    });
}

// ── Hearts on other people's ratings (the primary key allows one per person) ──

function setHeart(db, raterId, albumId, userId, on) {
  if (on) db.run('INSERT OR IGNORE INTO hearts (rater_id, album_id, user_id) VALUES (?, ?, ?)', [raterId, albumId, userId]);
  else db.run('DELETE FROM hearts WHERE rater_id = ? AND album_id = ? AND user_id = ?', [raterId, albumId, userId]);
  persist(db);
}

// Map of "raterId:albumId" -> { hearts, hearted } as seen by one user
function getHearts(db, viewerId) {
  return new Map(queryAll(db,
    `SELECT rater_id, album_id, COUNT(*) AS n, MAX(user_id = ?) AS mine FROM hearts GROUP BY rater_id, album_id`, [viewerId])
    .map(h => [h.rater_id + ':' + h.album_id, { hearts: h.n, hearted: !!h.mine }]));
}

// ── Telling people about their hearts ──────────────────────────────────────

function countUnseenHearts(db, raterId) {
  return queryOne(db, 'SELECT COUNT(*) AS n FROM hearts WHERE rater_id = ? AND seen = 0', [raterId]).n;
}
// Everything new plus the few most recent, then marks it all as seen
function openHeartNotifications(db, raterId) {
  const rows = queryAll(db,
    `SELECT h.album_id, h.created_at, h.seen, u.username FROM hearts h JOIN users u ON u.id = h.user_id
     WHERE h.rater_id = ? ORDER BY h.created_at DESC, h.rowid DESC`, [raterId]);
  if (rows.some(h => !h.seen)) {
    db.run('UPDATE hearts SET seen = 1 WHERE rater_id = ?', [raterId]);
    persist(db);
  }
  return rows.filter((h, i) => !h.seen || i < 5);
}
function getUnemailedHearts(db) {
  return queryAll(db,
    `SELECT h.rater_id, h.album_id, h.user_id, u.username FROM hearts h JOIN users u ON u.id = h.user_id
     WHERE h.emailed = 0 ORDER BY h.created_at, h.rowid`);
}
function markHeartsEmailed(db, hearts) {
  for (const h of hearts) {
    db.run('UPDATE hearts SET emailed = 1 WHERE rater_id = ? AND album_id = ? AND user_id = ?', [h.rater_id, h.album_id, h.user_id]);
  }
  persist(db);
}
function setHeartEmails(db, userId, on) {
  db.run('UPDATE users SET heart_emails = ? WHERE id = ?', [on ? 1 : 0, userId]);
  persist(db);
}
function getMeta(db, key) {
  const row = queryOne(db, 'SELECT value FROM meta WHERE key = ?', [key]);
  return row ? row.value : null;
}
function setMeta(db, key, value) {
  db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
  persist(db);
}

// ── Listening gear (one shared list) and each person's setups ──────────────

const GEAR_KINDS = ['headphones', 'speakers', 'amp', 'turntable', 'source', 'other'];
function gearKey(name) { return String(name).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, ''); }
const gearRow = g => g && { id: g.id, kind: g.kind, name: g.name, asin: g.asin || '', market: g.market || '' };

function searchGear(db, q, kind, limit) {
  const key = gearKey(q || '');
  const rows = queryAll(db, `SELECT * FROM gear WHERE name_key LIKE ? ${kind ? 'AND kind = ?' : ''} ORDER BY (name_key LIKE ?) DESC, name LIMIT ?`,
    ['%' + key + '%'].concat(kind ? [kind] : [], [key + '%', limit || 12]));
  return rows.map(gearRow);
}
function getGearByIds(db, ids) {
  ids = (ids || []).map(Number).filter(Number.isInteger);
  if (!ids.length) return new Map();
  return new Map(queryAll(db, `SELECT * FROM gear WHERE id IN (${ids.map(() => '?').join(',')})`, ids).map(g => [g.id, gearRow(g)]));
}
// Adds an item, or returns the existing one with the same name. An Amazon link fills in a missing one.
function addGear(db, { kind, name, asin, market, userId }) {
  const key = gearKey(name);
  let g = queryOne(db, 'SELECT * FROM gear WHERE kind = ? AND name_key = ?', [kind, key]);
  if (!g) {
    db.run('INSERT INTO gear (kind, name, name_key, asin, market, added_by) VALUES (?, ?, ?, ?, ?, ?)', [kind, name, key, asin || null, market || null, userId]);
  } else if (asin && !g.asin) {
    db.run('UPDATE gear SET asin = ?, market = ? WHERE id = ?', [asin, market || null, g.id]);
  } else {
    return gearRow(g);
  }
  persist(db);
  return gearRow(queryOne(db, 'SELECT * FROM gear WHERE kind = ? AND name_key = ?', [kind, key]));
}
function getSetups(db, userId) {
  const row = queryOne(db, 'SELECT setups FROM users WHERE id = ?', [userId]);
  try { return JSON.parse((row && row.setups) || '[]'); } catch { return []; }
}
function setSetups(db, userId, setups) {
  db.run('UPDATE users SET setups = ? WHERE id = ?', [JSON.stringify(setups), userId]);
  persist(db);
}

function addPhoto(db, id, userId) {
  db.run('INSERT INTO photos (id, user_id) VALUES (?, ?)', [id, userId]);
  persist(db);
}

function setShareNotes(db, userId, on) {
  db.run('UPDATE users SET share_notes = ? WHERE id = ?', [on ? 1 : 0, userId]);
  persist(db);
}

function setState(db, userId, obj) {
  const json = JSON.stringify(obj || {});
  db.run(
    `INSERT INTO spin_state (user_id, data, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = datetime('now')`,
    [userId, json]
  );
  persist(db);
}

// ── Invitations (email-based) ──────────────────────────────────────────────

function createInvitation(db, { email, role, tokenHash, invitedBy, expiresAt }) {
  db.run(
    `INSERT INTO invitations (email, role, token_hash, invited_by, expires_at) VALUES (?, ?, ?, ?, ?)`,
    [email.toLowerCase(), role, tokenHash, invitedBy, expiresAt]
  );
  persist(db);
  return queryOne(db, 'SELECT * FROM invitations WHERE token_hash = ?', [tokenHash]);
}
function getInvitationByTokenHash(db, hash) {
  return queryOne(db, 'SELECT * FROM invitations WHERE token_hash = ?', [hash]);
}
function getPendingInvitationByEmail(db, email) {
  return queryOne(db,
    `SELECT * FROM invitations WHERE LOWER(email) = LOWER(?) AND accepted_at IS NULL AND expires_at > datetime('now')`,
    [email]);
}
function getAllPendingInvitations(db) {
  return queryAll(db,
    `SELECT id, email, role, invited_by, expires_at, created_at FROM invitations
     WHERE accepted_at IS NULL AND expires_at > datetime('now') ORDER BY created_at DESC`);
}
function markInvitationAccepted(db, id) {
  db.run(`UPDATE invitations SET accepted_at = datetime('now') WHERE id = ?`, [id]);
  persist(db);
}
function deleteInvitation(db, id) {
  db.run('DELETE FROM invitations WHERE id = ?', [id]);
  persist(db);
}

// ── Open invitations (shareable links) ────────────────────────────────────

function createOpenInvitation(db, { role, tokenHash, invitedBy, expiresAt }) {
  db.run(
    `INSERT INTO open_invitations (role, token_hash, invited_by, expires_at) VALUES (?, ?, ?, ?)`,
    [role, tokenHash, invitedBy, expiresAt]
  );
  persist(db);
  return queryOne(db, 'SELECT * FROM open_invitations WHERE token_hash = ?', [tokenHash]);
}
function getOpenInvitationByTokenHash(db, hash) {
  return queryOne(db, 'SELECT * FROM open_invitations WHERE token_hash = ?', [hash]);
}
function getActiveOpenInvitations(db) {
  return queryAll(db,
    `SELECT id, role, invited_by, expires_at, created_at FROM open_invitations
     WHERE used_at IS NULL AND expires_at > datetime('now') ORDER BY created_at DESC`);
}
function markOpenInvitationUsed(db, id, email) {
  db.run(`UPDATE open_invitations SET used_at = datetime('now'), used_for_email = ? WHERE id = ?`, [email, id]);
  persist(db);
}
function deleteOpenInvitation(db, id) {
  db.run('DELETE FROM open_invitations WHERE id = ?', [id]);
  persist(db);
}

// ── Password resets ────────────────────────────────────────────────────────

function createPasswordReset(db, { userId, tokenHash, expiresAt }) {
  db.run(`INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, ?)`,
    [userId, tokenHash, expiresAt]);
  persist(db);
  return queryOne(db, 'SELECT * FROM password_resets WHERE token_hash = ?', [tokenHash]);
}
function getPasswordResetByTokenHash(db, hash) {
  return queryOne(db,
    `SELECT * FROM password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > datetime('now')`,
    [hash]);
}
function markResetUsed(db, id) {
  db.run(`UPDATE password_resets SET used_at = datetime('now') WHERE id = ?`, [id]);
  persist(db);
}

module.exports = {
  getDb,
  getUserByUsername, getUserByEmail, getUserById, getAllUsers,
  createUser, updateUser, updatePassword, deleteUser,
  getState, setState, mergeState, getAllUserStates, setShareNotes, setHeart, getHearts,
  countUnseenHearts, openHeartNotifications, getUnemailedHearts, markHeartsEmailed, setHeartEmails,
  getMeta, setMeta,
  GEAR_KINDS, searchGear, addPhoto, getGearByIds, addGear, getSetups, setSetups,
  createInvitation, getInvitationByTokenHash, getPendingInvitationByEmail,
  getAllPendingInvitations, markInvitationAccepted, deleteInvitation,
  createOpenInvitation, getOpenInvitationByTokenHash, getActiveOpenInvitations,
  markOpenInvitationUsed, deleteOpenInvitation,
  createPasswordReset, getPasswordResetByTokenHash, markResetUsed,
};
