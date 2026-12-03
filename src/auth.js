const crypto = require('crypto');
const { q } = require('./db');
const T = require('./time');

const SECRET = process.env.SESSION_SECRET
  || (process.env.NODE_ENV === 'production' ? null : 'dev-only-secret-do-not-use-in-production');
if (!SECRET) throw new Error('SESSION_SECRET must be set in production');

const COOKIE = 'dc_s';
const SESSION_DAYS = 90;
const MAX_DEVICES = 3;

const newToken = () => crypto.randomBytes(32).toString('base64url');
const digest = t => crypto.createHmac('sha256', SECRET).update(String(t)).digest('hex');
const csrfFor = sd => crypto.createHmac('sha256', SECRET).update('csrf:' + sd).digest('base64url');
const publicOrigin = () => (process.env.PUBLIC_ORIGIN || 'http://localhost:3000').replace(/\/$/, '');
const secureCookies = () => publicOrigin().startsWith('https://');

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

// Issue a fresh invite, revoking any earlier unused ones for this reader.
async function issueInvite(readerId) {
  const token = newToken();
  await q('update invitation set revoked_at=now() where reader_id=$1 and used_at is null and revoked_at is null', [readerId]);
  // Links don't time out: they last until the paper closes. They still work only once.
  await q('insert into invitation(reader_id, digest, expires_at) values ($1,$2,$3)', [readerId, digest(token), T.CLOSE_AT]);
  return `${publicOrigin()}/welcome#${token}`;
}

// Atomically consume an invite and create a session. Returns session token or null.
// Returns { session } or { error } where error is empty | used | replaced | unknown.
// A known link that fails is noted on the reader so the editor can see who needs a new one.
async function redeemInvite(token) {
  token = String(token || '').trim();
  if (!token) return { error: 'empty' };
  if (token.length > 100) return { error: 'unknown' };
  const d = digest(token);
  const r = await q(`update invitation set uses = uses + 1, used_at = coalesce(used_at, now())
      where digest=$1 and uses < $2 and revoked_at is null and expires_at > now()
      returning reader_id`, [d, MAX_DEVICES]);
  if (!r.rowCount) {
    const known = (await q('select reader_id, uses, revoked_at from invitation where digest=$1', [d])).rows[0];
    if (!known) return { error: 'unknown' };
    const error = known.revoked_at ? 'replaced' : 'used';
    await q('update reader set signin_problem=$2, signin_problem_at=now() where id=$1', [known.reader_id, error]);
    return { error };
  }
  const readerId = r.rows[0].reader_id;
  const active = await q('select 1 from reader where id=$1 and active', [readerId]);
  if (!active.rowCount) return { error: 'unknown' };
  await q('update reader set signin_problem=null, signin_problem_at=null where id=$1', [readerId]);
  const s = newToken();
  await q("insert into session(reader_id, digest, expires_at) values ($1,$2, greatest(now() + ($3 || ' days')::interval, $4))",
    [readerId, digest(s), String(SESSION_DAYS), T.CLOSE_AT]);
  return { session: s };
}

function setSessionCookie(res, token) {
  res.cookie(COOKIE, token, {
    httpOnly: true, sameSite: 'lax', secure: secureCookies(), path: '/',
    maxAge: SESSION_DAYS * 86400000,
  });
}

async function loadSession(req, res, next) {
  try {
    const t = readCookie(req, COOKIE);
    if (t && t.length < 100) {
      const d = digest(t);
      const r = await q(`select r.* from session s join reader r on r.id=s.reader_id
          where s.digest=$1 and s.revoked_at is null and s.expires_at > now() and r.active`, [d]);
      if (r.rowCount) {
        req.reader = r.rows[0];
        req.sessionDigest = d;
        req.csrf = csrfFor(d);
      }
    }
    next();
  } catch (e) { next(e); }
}

function checkOrigin(req) {
  const o = req.get('origin');
  if (!o) return true;
  return o.replace(/\/$/, '') === publicOrigin();
}

function csrfOk(req) {
  if (!checkOrigin(req)) return false;
  if (!req.sessionDigest) return false;
  const given = String((req.body && req.body._csrf) || '');
  const want = req.csrf;
  return given.length === want.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want));
}

module.exports = {
  MAX_DEVICES,
  COOKIE, newToken, digest, issueInvite, redeemInvite, setSessionCookie, loadSession,
  csrfOk, checkOrigin, publicOrigin,
};
