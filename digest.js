/**
 * Daily "hearts on your ratings" email. Once a day, at DIGEST_HOUR in DIGEST_TZ,
 * each user with at least one heart not yet emailed gets one summary.
 */
const path = require('path');
const db_module = require('./db');
const emailHelper = require('./email');

const HOUR = Number(process.env.DIGEST_HOUR || 18);
const TZ = process.env.DIGEST_TZ || 'Australia/Melbourne';

const ALBUMS = new Map(require(path.join(__dirname, 'data', 'albums.json')).map(r => [r[0], { artist: r[1], title: r[2] }]));

function localNow(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

async function sendDigests() {
  const db = await db_module.getDb();
  const byUser = new Map();
  for (const h of db_module.getUnemailedHearts(db)) {
    if (!byUser.has(h.rater_id)) byUser.set(h.rater_id, []);
    byUser.get(h.rater_id).push(h);
  }
  let sent = 0;
  for (const [userId, hearts] of byUser) {
    const u = db_module.getUserById(db, userId);
    if (u && u.email && u.heart_emails !== 0) {
      try {
        await emailHelper.sendHeartDigest({
          to: u.email, username: u.username,
          hearts: hearts.map(h => ({ from: h.username, ...(ALBUMS.get(h.album_id) || { artist: '', title: 'an album' }) })),
        });
        sent++;
      } catch (err) {
        console.error('Heart summary failed for user', userId, err.message);
        continue;   // stays unsent, so it is included in the next day's summary
      }
    }
    // Opted out or no address: drop them too, so switching emails on later doesn't send a backlog
    db_module.markHeartsEmailed(db, hearts);
  }
  return sent;
}

let running = false;
async function tick(date = new Date()) {
  if (running || !emailHelper.isConfigured()) return null;
  const { day, hour } = localNow(date);
  const db = await db_module.getDb();
  if (hour < HOUR || db_module.getMeta(db, 'last_digest') === day) return null;
  running = true;
  try {
    db_module.setMeta(db, 'last_digest', day);
    const sent = await sendDigests();
    console.log(`Heart summary ${day}: ${sent} email(s) sent`);
    return sent;
  } finally { running = false; }
}

function start() {
  const run = () => tick().catch(err => console.error('Heart summary error:', err.message));
  setInterval(run, 5 * 60 * 1000);
  run();
}

module.exports = { start, tick };
