// WhatsApp training watcher. Runs on GitHub (whatsapp.yml), no PC needed.
//
// It is logged in to WhatsApp as a linked device (like WhatsApp Web). The login is kept
// encrypted in the `whatsapp-state` branch (auth.enc), next to the schedule (state.json).
//
//   MODE=login   pair this GitHub job with the phone: WhatsApp > Linked devices > Link a device
//                > "Link with phone number instead". The 8-letter code is pushed to the phone
//                through Claude News (never printed: the job's log is public).
//   MODE=watch   stay connected for up to MAX_HOURS, read what the group says, and send:
//                  - CONFIG.reminderText, reminderMinutesBefore the training
//                  - the equipment poll, pollMinutesAfter the training starts
//                A newer run that GitHub starts waits; this run sees it and hands over.
//
// A training is announced by a group message that contains the word "מחר" (tomorrow) and a
// time (17:00, 17.00, בשעה 17, ב-17). "מחרתיים" means the day after tomorrow.
//
// Nothing the group writes is printed to the log: it is public.

import * as baileysModule from '@whiskeysockets/baileys';
import pino from 'pino';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const baileys = baileysModule.default?.default ? baileysModule.default : baileysModule;
const makeWASocket = baileys.default ?? baileys.makeWASocket;
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers,
        makeCacheableSignalKeyStore, jidNormalizedUser, decryptPollVote } = baileys;
import { normalise, bare, personId, setMembers, readVote, sheetTabs, encodeTable, applyTypedNames, parseCsv, clearTests, forgetLearnedNames, assignRows, leftoverRows, pageData, pageKeyOf, comingTo, pickTakers } from './equipment.mjs';

// ----------------------------------------------------------------------------- settings
const CONFIG = {
  group: 'כושר קרבי ח ט רעננה🏆👑💥',           // the group to watch (its exact name)
  triggerWord: 'מחר',                             // a message with this word and a time = a training tomorrow
  reminderText: 'תזכורת להביא ציוד!',
  reminderMinutesBefore: 30,
  pollMinutesAfter: 60,                           // an hour after the training starts
  pollTitle: (t) => { const [, m, d] = t.date.split('-'); return `ציוד ${d}/${m}`; },   // "ציוד 30/11"
  pollOptions: ['כרית🥊', 'שתי כריות🥊💥', 'תיק🧳', 'כרית ותיק🥊🧳'],
  sendTo: 'group',                                // 'group': into the group (since 2026-11-29). 'me': to your own chat (for testing)
  tellClaudeNews: true,                           // also tell the phone (Claude News) about every training noted and every send
  reportMisses: false,                            // true: a group message mentioning אימון that was not understood is pushed to the phone (private). Off since 2026-12-03: the phone hears only about changes
  timeZone: 'Asia/Jerusalem',
  pollLateHours: 3,                               // a poll more than this late is not sent
  messageMaxAgeHours: 36,                         // older group messages are ignored (history, not news)
  testGroup: 'מייקי עם רישיון',                   // the workflow's test "test-group-poll" sends the poll here once
  namesTabGid: '353289631',                       // the id of the sheet's names tab (the gid in its address)
  sheetEveryMinutes: 10,                          // the equipment table goes to the Google Sheet this often, and after every vote
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const STATE_DIR = path.resolve(process.env.STATE_DIR || path.join(ROOT, 'state'));
const AUTH_FILE = path.join(STATE_DIR, 'auth.enc');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const LOGIN_NEEDED = path.join(STATE_DIR, 'LOGIN_NEEDED');
const EQUIP_FILE = path.join(STATE_DIR, 'equipment.enc');        // votes, names and phone numbers: encrypted
const AUTH_DIR = path.join(process.env.RUNNER_TEMP || HERE, 'wa-auth');
const MODE = process.env.MODE || 'watch';
const MAX_HOURS = Number(process.env.MAX_HOURS || 5.5);
const DRY = process.env.DRY === '1';
const MIN = 60_000;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pad = (n) => String(n).padStart(2, '0');

// ----------------------------------------------------------------------------- Israel time
function zoned(ms) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: CONFIG.timeZone, year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, hh: +p.hour % 24, mm: +p.minute };
}

function instant(y, m, d, hh, mm) {           // Israel wall-clock time -> ms since epoch
  const want = Date.UTC(y, m - 1, d, hh, mm);
  let guess = want;
  for (let i = 0; i < 3; i++) {
    const z = zoned(guess);
    guess += want - Date.UTC(z.y, z.m - 1, z.d, z.hh, z.mm);
  }
  return guess;
}

// ----------------------------------------------------------------------------- reading a message
const HEB_DAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
const CANCEL_WORDS = /(מבוטל|בוטל|מתבטל|ביטול|אין אימון|לא יהיה אימון|לא יתקיים|נדחה לשבוע הבא)/;
// a whole Hebrew word, allowing one attached prefix letter (למחר, והיום): \b does not know Hebrew
const heb = (word) => new RegExp(`(^|[^א-ת])[ולבהמשכ]?${word}([^א-ת]|$)`);

// Reads one group message. Returns null when it says nothing about a training day, otherwise
//   { date, display, time, at, cancel, noTime }
// The day: an explicit date (26.11, 26/11, 26.11.2026), "יום שלישי" (the coming one), "מחרתיים",
// "מחר", or "היום"/"הערב". The time: 17:00, 17.00, בשעה 17, ב-17. Questions (with "?") are ignored:
// "מחר ב-17:00?" is somebody asking, not the trainer announcing.
// cancel: the message cancels that day's training. noTime: a day and the word "אימון" but no time.
export function parseTraining(text, sentMs, { isPoll = false } = {}) {
  const t = String(text || '').trim();
  if (!t) return null;
  // "מחר ב-17:00?" is a question. "אימון מחר ב-17:00 במגרש, מי מגיע?" is an announcement with a question
  // at its end, and a poll's question ("מי מגיע לאימון מחר ב-17:00?") is how the trainer announces.
  if (!isPoll && t.includes('?') && (t.length < 60 || !t.includes('אימון'))) return null;
  const z = zoned(sentMs);
  const todayUTC = Date.UTC(z.y, z.m - 1, z.d);
  const weekdayToday = new Date(todayUTC).getUTCDay();          // 0 = Sunday = ראשון

  // the time, first with a colon
  let hh, mm;
  let m = t.match(/(?<!\d)(\d{1,2}):(\d{2})(?!\d)/);
  if (m) { hh = +m[1]; mm = +m[2]; }

  // the day
  let dayUTC = null;
  for (const d of t.matchAll(/(?<![\d.\/:])(\d{1,2})([.\/])(\d{1,2})(?:[.\/](\d{4}))?(?![\d:])/g)) {
    const a = +d[1], b = +d[3], sep = d[2];
    const before = t.slice(Math.max(0, d.index - 8), d.index);
    // "17.30" with a dot is a time unless a colon time exists elsewhere, it says בתאריך, or it cannot be a time
    const isDate = sep === '/' || hh !== undefined || /בתאריך/.test(before) || a > 23 || d[3].length === 1 || d[4];
    if (isDate && a >= 1 && a <= 31 && b >= 1 && b <= 12) {
      let y = d[4] ? +d[4] : z.y;
      let u = Date.UTC(y, b - 1, a);
      if (!d[4] && u < todayUTC - 2 * 86400_000) u = Date.UTC(y + 1, b - 1, a);   // a date that passed means next year
      dayUTC = u;
      break;
    }
  }
  if (dayUTC === null) {
    m = t.match(/(?:ביום|יום)\s*(ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת)/);
    if (m) dayUTC = todayUTC + ((HEB_DAYS.indexOf(m[1]) - weekdayToday + 7) % 7) * 86400_000;
    else if (/מחרתיים/.test(t)) dayUTC = todayUTC + 2 * 86400_000;
    else if (heb(CONFIG.triggerWord).test(t)) dayUTC = todayUTC + 86400_000;
    else if (heb('היום').test(t) || heb('הערב').test(t)) dayUTC = todayUTC;
  }
  if (dayUTC === null) return null;

  // the time without a colon
  if (hh === undefined) {
    m = t.match(/(?<![\d.])(\d{1,2})\.(\d{2})(?![\d.])/);          // 17.30
    if (m && +m[1] <= 23) { hh = +m[1]; mm = +m[2]; }
    else {
      m = t.match(/(?:בשעה|ב-|ב)\s*(\d{1,2})(?![\d:.])/);         // בשעה 17, ב-17, ב17
      if (m) { hh = +m[1]; mm = 0; }
    }
  }
  const cancel = CANCEL_WORDS.test(t);
  const lecture = /הרצאה|הרצאת/.test(t);                        // a lecture instead of a workout: nothing to bring
  const hasTime = hh !== undefined && hh <= 23 && mm <= 59;
  if (!hasTime && !cancel && !lecture && !t.includes('אימון')) return null;   // לאימון, האימון, אימונים all count

  const day = new Date(dayUTC);
  const y = day.getUTCFullYear(), mo = day.getUTCMonth() + 1, d = day.getUTCDate();
  return {
    date: `${y}-${pad(mo)}-${pad(d)}`,
    display: `${d}.${mo}.${y}`,
    time: hasTime ? `${pad(hh)}:${pad(mm)}` : null,
    at: hasTime ? instant(y, mo, d, hh, mm) : null,
    cancel,
    lecture,
    noTime: !hasTime,
  };
}

function unwrap(message) {
  let m = message;
  for (let i = 0; i < 4 && m; i++) {
    const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.viewOnceMessageV2?.message
      || m.documentWithCaptionMessage?.message || m.editedMessage?.message?.protocolMessage?.editedMessage;
    if (!inner) break;
    m = inner;
  }
  return m || {};
}

function pollOf(msg) {                        // a poll: its question and its options
  const m = unwrap(msg.message);
  return m.pollCreationMessage || m.pollCreationMessageV2 || m.pollCreationMessageV3 || m.pollCreationMessageV4 || m.pollCreationMessageV5 || null;
}

function textOf(msg) {
  const m = unwrap(msg.message);
  const poll = pollOf(msg);
  if (poll) return poll.name || '';             // the question only: options like "17:00 / 18:00" would be a vote, not a time
  return m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '';
}

const toNum = (v) => (typeof v === 'object' && v !== null ? (v.toNumber ? v.toNumber() : Number(v.low)) : Number(v));

function timestampMs(msg) {
  return (toNum(msg.messageTimestamp) || Math.floor(Date.now() / 1000)) * 1000;
}

// A WhatsApp "event" (the calendar-like card a group can post): it carries its own date and time.
function eventOf(msg) {
  const e = unwrap(msg.message).eventMessage;
  if (!e || !e.startTime) return null;
  const startMs = toNum(e.startTime) * 1000;
  const title = `${e.name || ''} ${e.description || ''}`;
  const z = zoned(startMs);
  return {
    date: `${z.y}-${pad(z.m)}-${pad(z.d)}`,
    display: `${z.d}.${z.m}.${z.y}`,
    time: `${pad(z.hh)}:${pad(z.mm)}`,
    at: startMs,
    cancel: !!e.isCanceled,
    lecture: /הרצאה|הרצאת/.test(title),          // the title itself is not kept: state.json is public
    noTime: false,
  };
}

// ----------------------------------------------------------------------------- encrypted login
function key() {
  const secret = process.env.WA_AUTH_KEY;
  if (!secret) throw new Error('WA_AUTH_KEY is not set');
  return crypto.scryptSync(secret, 'claude-news-whatsapp', 32);
}

function encryptDir(dir) {
  const files = {};
  for (const f of fs.readdirSync(dir)) files[f] = fs.readFileSync(path.join(dir, f), 'utf8');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(Buffer.from(JSON.stringify(files))), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64') + '\n';
}

function encryptText(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(Buffer.from(text)), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64') + '\n';
}

function decryptText(b64) {
  const buf = Buffer.from(b64.trim(), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString();
}

const sha256hex = (text) => crypto.createHash('sha256').update(Buffer.from(text)).digest('hex');

function decryptToDir(b64, dir) {
  const buf = Buffer.from(b64.trim(), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  const files = JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString());
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
  return Object.keys(files).length;
}

// ----------------------------------------------------------------------------- state branch
function git(...args) {
  return execFileSync('git', args, { cwd: STATE_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// The branch holds ONE commit. Every save makes a commit with no parent and pushes it over the
// old one (like the `live` branch of the stock checks), so old copies are not kept. The login
// file is rewritten about 320 times a day and, being encrypted, does not compress: kept as
// history it added about 275 MB a day to the repository (2.2 GB in nine days, Nov-Dec 2026).
// Only one run works at a time (the workflow's concurrency group), so nothing else writes here.
let committing = Promise.resolve();
let unpushed = false;
function commitState(message) {
  committing = committing.then(async () => {
    try {
      git('add', '-A');
      if (git('status', '--porcelain') !== '') {
        const commit = git('-c', 'user.name=whatsapp-watcher', '-c', 'user.email=whatsapp-watcher@users.noreply.github.com',
                           'commit-tree', git('write-tree'), '-m', message);
        git('update-ref', 'HEAD', commit);
        unpushed = true;
      }
    } catch (e) { log('could not commit the state:', e.message.slice(-200)); return; }
    if (!unpushed) return;
    for (let i = 0; i < 3; i++) {
      try { git('push', '-q', '-f', 'origin', 'HEAD:refs/heads/whatsapp-state'); unpushed = false; log('saved:', message); return; }
      catch (e) { await sleep(5000); }
    }
    log('could not push the state; the next save tries again');
  });
  return committing;
}

// Take the files the last run saved. The branch is replaced on every save, so this is a fetch and
// a jump to the new commit, not a pull (a pull would try to join two unrelated commits).
function refreshState() {
  git('fetch', '-q', '--depth=1', 'origin', 'whatsapp-state');
  git('reset', '-q', '--hard', 'FETCH_HEAD');
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { return { groupId: null, trainings: [], seen: [] }; }
}

function saveState(state, message) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
  return commitState(message);
}

let authTimer = null;
function saveAuth(reason, now = false) {
  const write = () => {
    authTimer = null;
    try { fs.writeFileSync(AUTH_FILE, encryptDir(AUTH_DIR)); } catch (e) { log('could not encrypt the login:', e.message); return; }
    return commitState(`login: ${reason}`);
  };
  if (now) { if (authTimer) clearTimeout(authTimer); return write(); }
  if (!authTimer) authTimer = setTimeout(write, 20_000);          // WhatsApp rotates keys often: save in batches
}

// ----------------------------------------------------------------------------- the phone
function tellPhone(title, body, priv = false) {
  return new Promise((resolve) => {
    const args = [path.join(HERE, 'notify.py'), title, body, ...(priv ? ['--private'] : [])];
    const p = spawn('python', args, { stdio: ['ignore', 'pipe', 'inherit'] });   // stdout swallowed: it echoes the text
    p.stdout.on('data', () => {});
    p.on('close', (code) => resolve(code === 0));
    p.on('error', () => resolve(false));
  });
}

// ----------------------------------------------------------------------------- GitHub
async function otherRuns() {                   // the unfinished runs of this workflow, other than this one
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_NUMBER: mine, GITHUB_TOKEN: token, GITHUB_WORKFLOW_REF: ref = '' } = process.env;
  if (!repo || !mine) return [];
  const workflow = ref.includes('/workflows/') ? ref.split('@')[0].split('/').pop() : 'whatsapp.yml';
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?per_page=10`, {
      headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) return [];
    return ((await r.json()).workflow_runs || []).filter(run => run.run_number !== Number(mine) && run.status !== 'completed');
  } catch (e) { log('could not ask GitHub about other runs:', e.name); return []; }
}
const newerRunWaiting = async () => (await otherRuns()).some(run => run.run_number > Number(process.env.GITHUB_RUN_NUMBER));
const olderRunRunning = async () => (await otherRuns()).some(run => run.run_number < Number(process.env.GITHUB_RUN_NUMBER));

// ----------------------------------------------------------------------------- WhatsApp
// The WhatsApp Web version the watcher says it is. WhatsApp refuses an old one: the connection
// then closes at once with code 405. It is read from WhatsApp's own site; the library's list is
// only the second choice (on 2026-12-06 that list vanished, the built-in number was too old, and
// the watcher was shut out for half a day), and the library's built-in number the last.
let versionSaid = '';
async function waVersion() {
  let found = null;
  try {
    const r = await fetch('https://web.whatsapp.com/sw.js', {
      headers: { 'sec-fetch-site': 'none', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
      signal: AbortSignal.timeout(15_000),
    });
    const m = r.ok && (await r.text()).match(/\\?"client_revision\\?":\s*(\d+)/);
    if (m) found = { version: [2, 3000, Number(m[1])], from: 'WhatsApp itself' };
  } catch { /* the second choice follows */ }
  if (!found) {
    try {
      const v = await fetchLatestBaileysVersion();
      if (v?.version && v.isLatest) found = { version: v.version, from: 'the library\'s list' };
    } catch { /* the last choice follows */ }
  }
  if (!found) found = { version: undefined, from: 'the library\'s built-in number (may be too old)' };
  const said = `${found.version ? found.version.join('.') : 'default'} from ${found.from}`;
  if (said !== versionSaid) { versionSaid = said; log('WhatsApp version:', said); }
  return found.version;
}

async function connect(onUpdate, onMessages, wire) {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  // While pairing, the library's own log helps to see where linking fails. The job's log is
  // public, so every long run of digits (phone numbers, ids) is masked before it is written.
  const masked = { write: (s) => process.stdout.write(String(s).replace(/\d{7,}/g, '***')) };
  // While watching, the library stays silent: its error lines carry message ids and phone numbers.
  const logger = MODE.startsWith('login') ? pino({ level: 'info', base: null }, masked) : pino({ level: 'silent' });
  const version = await waVersion();
  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore ? makeCacheableSignalKeyStore(state.keys, logger) : state.keys },
    logger,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,          // otherwise the phone stops showing WhatsApp notifications
    // pairing code: keep the code valid for a while instead of dropping the link after 2.5 minutes.
    // QR: a fresh one every 45 seconds, like WhatsApp Web (the server's refs do not live long)
    qrTimeout: MODE === 'login-qr' ? 45_000 : 10 * MIN,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
  });
  let wasRegistered = !!state.creds.registered;
  sock.ev.on('creds.update', async () => {
    await saveCreds();
    if (state.creds.registered && !wasRegistered) { wasRegistered = true; log('paired with the phone; waiting for WhatsApp to confirm'); }
    if (state.creds.registered) saveAuth('keys updated');
  });
  sock.ev.on('connection.update', (u) => onUpdate(sock, u));
  if (onMessages) sock.ev.on('messages.upsert', (u) => onMessages(sock, u));
  if (wire) wire(sock);
  return sock;
}

// The equipment table and the Google Sheet. The sheet is a plain sheet; each of its tabs pulls
// its table with one formula from a private ntfy address (the secret SHEET_TOPIC plus the tab's
// name), where the table is left as one line of text. Nothing here needs a Google login.
async function publishTable(tab, text) {
  const base = process.env.SHEET_TOPIC;
  if (!base) return false;
  const cfg = appChannel();
  const r = await fetch(`${cfg.ntfy.replace(/\/$/, '')}/${base}-${tab}`, {
    method: 'POST', body: text, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    signal: AbortSignal.timeout(30_000),
  });
  return r.ok;
}

// The private page (on AWS, behind a phone-number door). The watcher leaves it the newest table,
// signed with a key only the two of them have (secret EQUIP_KEY; the address is secret EQUIP_URL).
// The same key turns a phone number into the key a person is known by on the page, so the page
// never holds a phone number.
const isoDaysAgo = (n) => new Date(Date.now() - n * 24 * 3600_000).toISOString().slice(0, 10);
const pageKey = (text) => crypto.createHmac('sha256', Buffer.from(process.env.EQUIP_KEY || '', 'hex')).update(text).digest('hex').slice(0, 32);
// The next training the watcher knows of (it may be going on now), for the top of the page:
// its day and time, when the reminder and the poll go out, and whether it is a lecture or cancelled.
function nextTraining(trainings) {
  const hhmm = (ms) => new Intl.DateTimeFormat('en-GB', { timeZone: CONFIG.timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(ms);
  const t = (trainings || []).filter(t => t.at && t.at > Date.now() - 90 * 60_000).sort((a, b) => a.at - b.at)[0];
  if (!t) return null;
  return { at: t.at, date: t.date, time: t.time, remind: hhmm(t.at - CONFIG.reminderMinutesBefore * 60_000),
    poll: hhmm(t.at + CONFIG.pollMinutesAfter * 60_000), lecture: !!t.lecture, cancelled: !t.lecture && t.poll === 'cancelled' };
}
async function publishPage(people, next, owner) {
  const url = process.env.EQUIP_URL, key = process.env.EQUIP_KEY;
  if (!url || !key) return false;
  const body = JSON.stringify({ at: Date.now(), people, next, owner });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac('sha256', Buffer.from(key, 'hex')).update(`${ts}.${body}`).digest('hex');
  const r = await fetch(`${url.replace(/\/$/, '')}/api/ingest`, {
    method: 'POST', body, headers: { 'Content-Type': 'application/json', 'x-ts': ts, 'x-sig': sig },
    signal: AbortSignal.timeout(30_000),
  });
  return r.ok;
}

// The sheet's "שמות" tab, line by line (empty lines included, so line n + 1 is row n): column A the
// phone number, column B the name somebody typed. It can be read without a login because the
// sheet is shared by link. Returns rows [phone, name] starting with the heading line, or null.
async function readNamesTab() {
  const id = process.env.SHEET_ID;
  if (!id) return null;
  const url = `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${CONFIG.namesTabGid}`;
  const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  if (!r.ok || !(r.headers.get('content-type') || '').includes('csv')) return null;   // not shared: a login page
  return parseCsv(await r.text()).map(r => [r[0], r[1]]);
}

function closeReason(update) {
  return update.lastDisconnect?.error?.output?.statusCode;
}

async function findGroup(sock, name = CONFIG.group, what = 'the watched group') {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const groups = await sock.groupFetchAllParticipating();
  const list = Object.values(groups);
  const hit = list.find(g => norm(g.subject) === norm(name))
    || list.find(g => norm(g.subject).startsWith(norm(name).replace(/[^֐-׿\w ]+$/, '').trim()));
  log(`groups on this account: ${list.length}; ${what} was ${hit ? '' : 'NOT '}found`);
  return hit?.id || null;
}

// ----------------------------------------------------------------------------- login
function appChannel() {                       // the app's ntfy server and topic, from config.js
  const text = fs.readFileSync(path.join(ROOT, 'config.js'), 'utf8');
  return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
}

async function publishQR(qr) {
  const cfg = appChannel();
  const r = await fetch(`${cfg.ntfy.replace(/\/$/, '')}/${cfg.topic}-qr`, {
    method: 'POST', body: qr, headers: { Title: 'WhatsApp login QR', Priority: 'low' }, signal: AbortSignal.timeout(20_000),
  });
  return r.ok;
}

async function login() {
  const QR = MODE === 'login-qr';
  const phone = (process.env.WA_PHONE || '').replace(/\D/g, '');
  if (!QR && !phone) { console.error('WA_PHONE (the WhatsApp number, digits only, with country code) is not set'); process.exit(1); }
  for (const f of [AUTH_FILE, LOGIN_NEEDED]) if (fs.existsSync(f)) fs.rmSync(f);   // a new login replaces the old one
  await commitState('login: replacing the login');
  const fresh = () => { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); fs.mkdirSync(AUTH_DIR, { recursive: true }); };
  fresh();
  let asked = false, done = false, codes = 0, paired = false;
  const MAX_CODES = 2;
  const deadline = Date.now() + 22 * MIN;

  let qrs = 0;
  const run = () => connect(async (sock, u) => {
    if (u.qr && QR) {                                           // every new or refreshed QR goes to the app's channel
      qrs++;
      try { log((await publishQR(u.qr)) ? `QR ${qrs} published to the channel; scan it with the phone` : `could not publish QR ${qrs}`); }
      catch (e) { log('could not publish the QR:', e.message); }
    } else if (u.qr && !asked) {
      asked = true;
      if (++codes > MAX_CODES) { log('three codes were sent and none was typed in; giving up'); process.exit(1); }
      try {
        const code = await sock.requestPairingCode(phone);
        const pretty = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
        const ok = await tellPhone(`WhatsApp code: ${pretty}`,
          `Type it within 10 minutes in WhatsApp > Linked devices > Link a device > Link with phone number. Older codes no longer work.${codes > 1 ? ` (code ${codes} of ${MAX_CODES})` : ''}`);
        log(ok ? `pairing code ${codes} sent to the phone; waiting for it to be typed in` : 'could not send the pairing code to the phone');
      } catch (e) { log('could not get a pairing code:', e.message); process.exit(1); }
    }
    if (u.isNewLogin || sock.authState?.creds?.registered) paired = true;
    if (u.connection === 'open') {
      log('logged in');
      await sleep(8000);                                        // let the first key exchange settle
      if (fs.existsSync(LOGIN_NEEDED)) fs.rmSync(LOGIN_NEEDED);
      await saveAuth('paired', true);
      done = true;
      await tellPhone('WhatsApp connected', 'The training watcher is logged in. It starts watching the group on its next run.');
      process.exit(0);
    }
    if (u.connection === 'close' && !done) {
      const code = closeReason(u);
      if (code === DisconnectReason.restartRequired || paired) { log('reconnecting after pairing (code', code, ')'); await sleep(2000); run(); return; }
      if (Date.now() > deadline) { log('login timed out'); process.exit(1); }
      // the pairing was dropped (nobody typed the code or scanned in time): start over
      log('connection closed while pairing (code', code, QR ? '); new QRs follow' : '); asking for a new code');
      if (!QR || code === DisconnectReason.loggedOut) fresh();   // a QR session keeps its keys; the server just hands out new refs
      asked = false;
      await sleep(3000); run();
    }
  });
  await run();
  setTimeout(() => { if (!done) { log('nobody typed a code in time'); process.exit(1); } }, 22 * MIN);
}

// ----------------------------------------------------------------------------- watch
async function watch() {
  // One run at a time on the WhatsApp login. Two connected at once split the messages between
  // them and lose encryption keys (the other one then cannot read the group: "No session found").
  // The older run quits when it sees this one; wait for it, then take its freshly saved files.
  for (let i = 0; i < 28 && await olderRunRunning(); i++) {
    if (i === 0) log('an older run is still connected; waiting for it to end');
    await sleep(15_000);
  }
  try { refreshState(); } catch (e) { log('could not refresh the saved files:', e.message.slice(-200)); }

  if (fs.existsSync(LOGIN_NEEDED) || !fs.existsSync(AUTH_FILE)) {
    log('not logged in to WhatsApp: run this workflow by hand with mode = login-qr');
    return process.exit(0);
  }
  decryptToDir(fs.readFileSync(AUTH_FILE, 'utf8'), AUTH_DIR);
  const state = loadState();
  const started = Date.now();
  let sock = null, open = false, busy = false, closing = false, reconnects = 0;
  let received = 0, unreadable = 0;              // group messages this run (counts only; the log is public)
  let testSent = false;
  const ownSent = new Set();                     // ids of the messages this run sent

  // ---- the equipment table (equipment.mjs): votes on our polls, names, and the Google Sheet
  let data = normalise(null);
  try { if (fs.existsSync(EQUIP_FILE)) data = normalise(JSON.parse(decryptText(fs.readFileSync(EQUIP_FILE, 'utf8')))); }
  catch (e) { log('could not read the equipment data:', e.message); }
  let votesRead = 0, votesFailed = 0, dataTimer = null, sheetTimer = null, sheetBusy = false, sheetOk = null, pageOk = null;
  const saveData = (now = false) => {
    const write = () => {
      dataTimer = null;
      try { fs.writeFileSync(EQUIP_FILE, encryptText(JSON.stringify(data))); }
      catch (e) { log('could not save the equipment data:', e.message); return; }
      return commitState('equipment: saved');
    };
    if (now) { if (dataTimer) clearTimeout(dataTimer); return write(); }
    if (!dataTimer) dataTimer = setTimeout(write, 15_000);
  };
  const syncSheet = async () => {
    if (!process.env.SHEET_TOPIC || sheetBusy || closing || !state.groupId) return;
    sheetBusy = true;
    try {
      let changed = false;
      const sheet = await readNamesTab().catch(() => null);
      if (sheet && applyTypedNames(data, sheet)) changed = true;
      // rows whose name cell holds text: a newcomer is never put on one of those
      const named = sheet ? new Set(sheet.map((r, i) => (i > 0 && String(r[1] || '').trim() ? i : 0)).filter(Boolean)) : null;
      if (assignRows(data, state.groupId, named)) changed = true;
      if (named) {                               // a name left behind by somebody who left: say so once
        const left = leftoverRows(data, state.groupId, named);
        for (const n of left) {
          if (data.leftoverTold[n]) continue;
          data.leftoverTold[n] = Date.now(); changed = true;
          tellPhone('WhatsApp watcher', `A name is left on line ${n + 1} of the names tab, but that person is no longer in the group. Delete the name so the next person who joins can take the line.`).catch(() => {});
        }
        for (const n of Object.keys(data.leftoverTold)) if (!left.includes(Number(n))) { delete data.leftoverTold[n]; changed = true; }
      }
      // a tab is sent when it changed, and again every 6 hours (the address forgets after 12)
      for (const [tab, rows] of Object.entries(sheetTabs(data, state.groupId))) {
        const text = encodeTable(rows), h = sha256hex(text), last = data.published[tab];
        if (last && last.h === h && Date.now() - last.at < 6 * 3600_000) continue;
        if (await publishTable(tab, text)) { data.published[tab] = { h, at: Date.now() }; changed = true; }
        else { if (sheetOk !== false) log('could not publish a table for the sheet'); sheetOk = false; }
      }
      // the private page gets the table when it changed, and once a day anyway
      if (process.env.EQUIP_URL && process.env.EQUIP_KEY) {
        const people = pageData(data, state.groupId, pageKey);
        const { at: nextAt, ...next } = nextTraining(state.trainings) || {};
        if (next.date && !next.lecture && !next.cancelled) {
          // who takes the equipment: the page gets everybody who said they come on the trainer's
          // "who comes" poll, the ones who took the least first. The page itself picks the 5, only
          // from people who already got into it, and keeps the list as it is once the training starts.
          const order = pickTakers(data, state.groupId, next.date, sha256hex, Infinity);
          next.at = nextAt;
          next.fixed = Date.now() >= nextAt;
          next.order = order ? order.map(id => pageKeyOf(data, id, pageKey)) : null;
          next.coming = order ? order.length : null;
        }
        // the person this watcher runs for: the only one who can take people off the list on the page
        const mine = String(sock?.user?.id || '').split('@')[0].split(':')[0].replace(/\D/g, '');
        const owner = mine ? pageKey(`phone:${mine}`) : null;
        for (const d of Object.keys(data.picks)) if (d < isoDaysAgo(60)) { delete data.picks[d]; changed = true; }
        for (const [id, p] of Object.entries(data.attend)) {      // old "who comes" polls and their votes go
          if (p.date < isoDaysAgo(60)) { delete data.attend[id]; delete data.votes[id]; changed = true; }
        }
        const h = sha256hex(JSON.stringify([people, next, owner])), last = data.published.page;
        if (!last || last.h !== h || Date.now() - last.at > 24 * 3600_000) {
          const sent = await publishPage(people, next.date ? next : null, owner).catch(() => false);
          if (sent) { data.published.page = { h, at: Date.now() }; changed = true; }
          if (pageOk !== sent) log(sent ? 'the table for the page is sent' : 'could not send the table to the page');
          pageOk = sent;
        }
      }
      if (changed && sheetOk !== true) { log('the tables for the sheet are published'); sheetOk = true; }
      if (changed) saveData();
    } catch (e) { if (sheetOk !== false) log('could not update the sheet:', e.name); sheetOk = false; }
    finally { sheetBusy = false; }
  };
  const sheetSoon = () => { if (!sheetTimer) sheetTimer = setTimeout(() => { sheetTimer = null; syncSheet(); }, 8_000); };
  const dataChanged = () => { saveData(); sheetSoon(); };
  const myIds = () => [sock?.user?.id, sock?.user?.lid].map(bare).filter(Boolean);
  const trackedChats = () => new Set([state.groupId, ...Object.values(data.polls).map(p => p.chat)].filter(Boolean));
  const rememberPoll = (sent, chat, date, title, test = false) => {
    const secret = sent?.message?.messageContextInfo?.messageSecret;
    if (!sent?.key?.id || !secret) { log('the poll was sent but its key was not kept: its votes cannot be read'); return; }
    data.polls[sent.key.id] = { chat, date, title, options: [...CONFIG.pollOptions],
      secret: Buffer.from(secret).toString('base64'), test, sentAt: Date.now() };
    dataChanged();
  };
  // the trainer's "who comes" poll: its key travels with it to everyone in the group, so it is kept
  // and the votes on it can be read like the votes on our own polls
  const rememberAttend = (msg, poll, date) => {
    const secret = msg.message?.messageContextInfo?.messageSecret || unwrap(msg.message)?.messageContextInfo?.messageSecret;
    if (!msg.key?.id || data.attend[msg.key.id]) return;
    if (!secret) { log('a "who comes" poll came without its key: its votes cannot be read'); return; }
    const creators = msg.key.fromMe ? myIds() : [msg.key.participant, msg.key.participantAlt].map(bare).filter(Boolean);
    data.attend[msg.key.id] = { chat: msg.key.remoteJid, date, options: (poll.options || []).map(o => String(o.optionName || '')),
      secret: Buffer.from(secret).toString('base64'), creators, at: timestampMs(msg) };
    log('kept a "who comes" poll for', date);
    dataChanged();
  };
  const seedMembers = async () => {              // the member lists of the groups we count in
    for (const chat of trackedChats()) {
      try { if (setMembers(data, chat, (await sock.groupMetadata(chat)).participants)) dataChanged(); }
      catch (e) { log('could not read a group\'s member list:', String(e.message).slice(0, 60)); }
    }
    personId(data, ...myIds());
    if (forgetLearnedNames(data)) dataChanged();   // WhatsApp names are not kept (asked 2026-12-02)
  };
  const tagOf = (msg) => {                       // the sender's tag in this group travels with their messages
    for (const v of Object.values(unwrap(msg.message))) {
      const label = v?.contextInfo?.memberLabel?.label;
      if (label) return String(label).slice(0, 60);
    }
    return '';
  };
  const learn = (msg) => {                       // a person's tag in the group (their WhatsApp name is not kept)
    if (msg.key?.fromMe) return;
    const chat = msg.key.remoteJid;
    const id = personId(data, msg.key.participant, msg.key.participantAlt);
    if (!id) return;
    const p = data.people[id];
    let changed = false;
    const tag = tagOf(msg);
    if (tag && p.tags?.[chat] !== tag) { p.tags = { ...(p.tags || {}), [chat]: tag }; changed = true; }
    if (changed) dataChanged();
  };
  const wire = (s) => {
    s.ev.on('group.member-tag.update', (u) => {  // somebody set or changed their tag in a group
      if (!trackedChats().has(u.groupId) || !u.label) return;
      const id = personId(data, u.participant, u.participantAlt);
      if (!id) return;
      const p = data.people[id], tag = String(u.label).slice(0, 60);
      if (p.tags?.[u.groupId] !== tag) { p.tags = { ...(p.tags || {}), [u.groupId]: tag }; dataChanged(); }
    });
    // somebody joined, left or was removed: read the member list again, so the names tab follows
    s.ev.on('group-participants.update', (u) => {
      if (!trackedChats().has(u?.id)) return;
      seedMembers().then(sheetSoon).catch(() => {});
    });
  };

  const targetJid = () => CONFIG.sendTo === 'me' ? jidNormalizedUser(sock.user.id) : state.groupId;

  const send = async (content, what) => {
    if (DRY) { log('DRY: would send', what); return true; }
    if (!open || !targetJid()) { log('cannot send', what, '(not connected or no target)'); return false; }
    const sent = await sock.sendMessage(targetJid(), content);
    if (sent?.key?.id) ownSent.add(sent.key.id);
    log('sent', what);
    if (CONFIG.tellClaudeNews) {
      tellPhone('WhatsApp watcher', `Sent ${what} to ${CONFIG.sendTo === 'me' ? 'your own chat' : 'the group'}.`).catch(() => {});
    }
    return sent || true;
  };

  const nextDue = () => {
    let soonest = Infinity;
    for (const t of state.trainings) {
      if (t.reminder === 'pending') soonest = Math.min(soonest, t.at - CONFIG.reminderMinutesBefore * MIN);
      if (t.poll === 'pending') soonest = Math.min(soonest, t.at + CONFIG.pollMinutesAfter * MIN);
    }
    return soonest;
  };

  const tick = async () => {
    if (busy || closing) return;
    busy = true;
    try {
      const now = Date.now();
      let changed = false;
      for (const t of state.trainings) {
        const remAt = t.at - CONFIG.reminderMinutesBefore * MIN;
        const pollAt = t.at + CONFIG.pollMinutesAfter * MIN;
        if (t.reminder === 'pending') {
          if (now >= remAt && now <= t.at) {
            if (await send({ text: CONFIG.reminderText }, `the reminder for ${t.date} ${t.time}`)) { t.reminder = 'sent'; changed = true; }
          } else if (now > t.at) { t.reminder = 'skipped'; changed = true; log('reminder for', t.date, 'is too late, skipped'); }
        }
        if (t.poll === 'pending') {
          if (now >= pollAt && now <= pollAt + CONFIG.pollLateHours * 3600_000) {
            const poll = { name: CONFIG.pollTitle(t), values: CONFIG.pollOptions, selectableCount: 1 };
            const sent = await send({ poll }, `the poll for ${t.date}`);
            if (sent) {
              t.poll = 'sent'; changed = true;
              if (sent !== true) rememberPoll(sent, targetJid(), t.date, poll.name);   // so its votes can be read
            }
          } else if (now > pollAt + CONFIG.pollLateHours * 3600_000) { t.poll = 'skipped'; changed = true; log('poll for', t.date, 'is too late, skipped'); }
        }
      }
      const before = state.trainings.length;
      state.trainings = state.trainings.filter(t => t.at > now - 2 * 24 * 3600_000);
      if (state.trainings.length !== before) changed = true;
      if (changed) { await saveState(state, 'schedule: sent / cleaned'); sheetSoon(); }
    } catch (e) { log('tick failed:', e.message); }
    finally { busy = false; }
  };

  const onMessages = async (_sock, { messages, type }) => {
    // 'notify' = arrived live; 'append' = arrived while this device was disconnected (the minute
    // between two runs, or a longer break). Both are read; the age limit and the seen list
    // keep old or repeated ones out.
    if ((type !== 'notify' && type !== 'append') || !state.groupId) return;
    let changed = false;
    for (const msg of messages) {
      // a vote on one of our own polls (in the group or in a test group)
      const pu = msg.message && unwrap(msg.message).pollUpdateMessage;
      if (pu) {
        try {
          const r = readVote(data, { key: msg.key, pu, ts: toNum(pu.senderTimestampMs) || timestampMs(msg) },
                             myIds(), decryptPollVote, sha256hex);
          if (r?.failed) votesFailed++;
          else if (r) { votesRead++; learn(msg); if (r.changed) dataChanged(); }
        } catch (e) { votesFailed++; }
        continue;
      }
      if (msg.key?.id && ownSent.has(msg.key.id)) continue;           // what the watcher itself sent
      if (msg.key?.fromMe && msg.message) {                           // ...also when an earlier run sent it
        const own = textOf(msg);
        if (own === CONFIG.reminderText || /^ציוד \d/.test(own)) continue;
      }
      if (msg.message && trackedChats().has(msg.key?.remoteJid)) learn(msg);
      if (msg.key?.remoteJid !== state.groupId || !msg.key?.id) continue;
      received++;
      if (!msg.message || msg.messageStubType) { unreadable++; continue; }   // could not be decrypted (yet): WhatsApp re-sends it
      if (state.seen.includes(msg.key.id)) continue;
      state.seen.push(msg.key.id);
      if (state.seen.length > 300) state.seen = state.seen.slice(-300);
      changed = true;
      const sentMs = timestampMs(msg);
      if (Date.now() - sentMs > CONFIG.messageMaxAgeHours * 3600_000) continue;
      const text = textOf(msg);
      const poll = pollOf(msg);
      const found = eventOf(msg) || parseTraining(text, sentMs, { isPoll: !!poll });
      if (!found) {
        // trial period: a message that talks about a training but was not understood goes to the phone
        // (push only, not in the feed) so the wording can be taught
        if (CONFIG.reportMisses && /אימון|הרצאה/.test(text)) {
          const options = poll ? ' | options: ' + (poll.options || []).map(o => o.optionName).join(', ') : '';
          tellPhone(`WhatsApp watcher: ${poll ? 'poll' : 'message'} not understood`, (text + options).slice(0, 400), true).catch(() => {});
        }
        continue;
      }
      if (poll && found.date && !found.cancel && !found.lecture) rememberAttend(msg, poll, found.date);
      const same = state.trainings.find(t => t.date === found.date);
      let note = null;
      if (found.lecture) {                                       // a lecture, not a workout: no reminder, no poll
        if (same && same.poll !== 'sent') {
          same.reminder = same.reminder === 'sent' ? 'sent' : 'cancelled';
          same.poll = 'cancelled';
          same.lecture = true;
          log('the meeting on', found.date, 'is a lecture: nothing will be sent');
          note = `The meeting on ${found.display} is a lecture: no reminder and no poll will be sent.`;
        } else if (!same) {
          const [y, mo, d] = found.date.split('-').map(Number);   // kept (at noon if no time) so a later time does not turn it into a workout
          state.trainings.push({ ...found, at: found.at ?? instant(y, mo, d, 12, 0), msgId: msg.key.id, reminder: 'cancelled', poll: 'cancelled' });
          note = `Lecture on ${found.display}${found.time ? ` at ${found.time}` : ''}: nothing will be sent for it.`;
        }
      } else if (found.cancel) {                                 // the trainer cancelled that day
        if (same && same.poll !== 'sent') {
          same.reminder = same.reminder === 'sent' ? 'sent' : 'cancelled';
          same.poll = 'cancelled';
          log('training on', found.date, 'cancelled');
          note = `The training on ${found.display} was cancelled: nothing more will be sent for it.`;
        } else if (!same) {
          note = null;                                           // nothing was scheduled for that day: nothing changes
        }
      } else if (same?.lecture) {                                // that day is a lecture: a time does not make it a workout
        note = null;                                             // still a lecture: nothing changes
      } else if (found.noTime) {                                 // a day and "אימון" but no time: just tell the phone
        note = null;                                             // nothing can be scheduled without a time: nothing changes
      } else if (same && same.time === found.time) {
        if (same.poll === 'cancelled' && same.at > Date.now()) { same.reminder = 'pending'; same.poll = 'pending'; note = `The training on ${found.display} at ${found.time} is on again.`; }
      } else if (same && same.poll !== 'sent') {                  // moved: a later time arms the reminder again
        const movedLater = found.at > same.at;
        Object.assign(same, found, { msgId: msg.key.id, poll: 'pending',
          reminder: same.reminder === 'sent' && !movedLater ? 'sent' : 'pending' });
        log('training on', found.date, 'moved to', found.time);
        note = `The training on ${found.display} moved to ${found.time}.`;
      } else if (!same) {
        state.trainings.push({ ...found, msgId: msg.key.id, reminder: 'pending', poll: 'pending' });
        log('training announced for', found.date, 'at', found.time);
        note = `Training noted: ${found.display} at ${found.time}. Reminder ${CONFIG.reminderMinutesBefore} min before, poll ${CONFIG.pollMinutesAfter} min after.`;
      }
      if (note && CONFIG.tellClaudeNews) tellPhone('WhatsApp watcher', note).catch(() => {});
    }
    if (changed) { await saveState(state, 'schedule: group read'); sheetSoon(); }   // the page shows the next training
  };

  const finish = async (why, code = 0) => {
    if (closing) return;
    closing = true;
    log('ending:', why, `(group messages this run: ${received}, unreadable: ${unreadable}; votes read: ${votesRead}, votes unreadable: ${votesFailed})`);
    clearInterval(tickTimer); clearInterval(handTimer); clearInterval(sheetEvery);
    try { await saveData(true); } catch {}
    try { await saveAuth('run ended', true); } catch {}
    await committing;
    try { sock?.end?.(); } catch {}
    process.exit(code);
  };

  const onUpdate = async (_sock, u) => {
    if (u.connection === 'open') {
      open = true; reconnects = 0;
      log('connected to WhatsApp');
      if (!state.groupId) {
        state.groupId = await findGroup(sock);
        if (state.groupId) await saveState(state, 'schedule: group found');
        else log('the group was not found: check CONFIG.group against the exact group name');
      }
      // TEST_SEND=me (a workflow input): once, right after connecting, send the reminder and the
      // poll to the user's own chat so they can see the wording. The group gets nothing from this.
      if (process.env.TEST_SEND === 'me' && !testSent) {
        testSent = true;
        try {
          const me = jidNormalizedUser(sock.user.id);
          const z = zoned(Date.now());
          const sample = { date: `${z.y}-${pad(z.m)}-${pad(z.d)}` };
          await sock.sendMessage(me, { text: CONFIG.reminderText });
          await sleep(1500);
          await sock.sendMessage(me, { poll: { name: CONFIG.pollTitle(sample), values: CONFIG.pollOptions, selectableCount: 1 } });
          log('test: the reminder and the poll were sent to the user\'s own chat');
          tellPhone('WhatsApp watcher', 'Test: the reminder and the poll were sent to your own WhatsApp chat.').catch(() => {});
        } catch (e) { log('test send failed:', e.message); }
      }
      // TEST_SEND=test-group: once, send the equipment poll to CONFIG.testGroup and count its votes
      // in the sheet's "בדיקה" tab. The watched group gets nothing from this.
      if (process.env.TEST_SEND === 'test-group' && !testSent) {
        testSent = true;
        try {
          const chat = await findGroup(sock, CONFIG.testGroup, 'the test group');
          if (!chat) {
            tellPhone('WhatsApp watcher', 'Test: the test group was not found, so no poll was sent.').catch(() => {});
          } else {
            const z = zoned(Date.now());
            const date = `${z.y}-${pad(z.m)}-${pad(z.d)}`;
            const name = CONFIG.pollTitle({ date });
            const sent = await sock.sendMessage(chat, { poll: { name, values: CONFIG.pollOptions, selectableCount: 1 } });
            if (sent?.key?.id) ownSent.add(sent.key.id);
            rememberPoll(sent, chat, date, name, true);
            log('test: the poll was sent to the test group');
            tellPhone('WhatsApp watcher', 'Test: the poll was sent to the test group. Votes on it are counted in the sheet.').catch(() => {});
          }
        } catch (e) { log('test send failed:', e.message); }
      }
      // TEST_SEND=clear-tests: once, take every test out of the records (test polls, their votes,
      // the test group's people), so the sheet shows the watched group only.
      if (process.env.TEST_SEND === 'clear-tests' && !testSent && state.groupId) {
        testSent = true;
        const r = clearTests(data, state.groupId);
        log(`tests cleared: ${r.polls} polls, ${r.votes} votes, ${r.people} people`);
        dataChanged();
        tellPhone('WhatsApp watcher', `Tests cleared from the sheet: ${r.polls} test polls and their ${r.votes} votes.`).catch(() => {});
      }
      await seedMembers();
      sheetSoon();
    }
    if (u.connection === 'close') {
      open = false;
      const code = closeReason(u);
      if (code === DisconnectReason.loggedOut) {
        log('WhatsApp logged this device out: a new login is needed');
        fs.writeFileSync(LOGIN_NEEDED, new Date().toISOString() + '\n');
        try { fs.rmSync(AUTH_FILE); } catch {}
        await commitState('login: logged out by WhatsApp');
        await tellPhone('WhatsApp watcher logged out', 'WhatsApp disconnected the training watcher. Run the WhatsApp workflow with mode = login to connect it again.');
        return finish('logged out', 2);
      }
      if (closing) return;
      if (++reconnects > 8) return finish('could not stay connected', 1);
      log('connection closed (code', code, '); reconnecting in a moment');
      await sleep(Math.min(60_000, 3000 * reconnects));
      if (!closing) sock = await connect(onUpdate, onMessages, wire);
    }
  };

  sock = await connect(onUpdate, onMessages, wire);
  const tickTimer = setInterval(tick, 20_000);
  const sheetEvery = setInterval(syncSheet, CONFIG.sheetEveryMinutes * MIN);   // also picks up names typed in the sheet
  // encryption keys for the group arrive without a creds.update: save the whole key folder regularly
  const keysTimer = setInterval(() => { if (!closing) saveAuth('keys saved'); }, 5 * MIN);
  process.on('exit', () => clearInterval(keysTimer));
  const handTimer = setInterval(async () => {
    const soon = nextDue() - Date.now() < 6 * MIN;              // never hand over right before a send
    if (soon) return;
    if (Date.now() - started > MAX_HOURS * 3600_000) return finish('time is up; a newer run takes over');
    if (await newerRunWaiting()) return finish('a newer run is waiting: handing over to it');
  }, 2 * MIN);
  process.on('SIGTERM', () => finish('stopped by GitHub'));
}

// ----------------------------------------------------------------------------- go
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'parse') {                            // node bot.mjs parse "מחר ב-17:00"  (a test)
    console.log(parseTraining(process.argv[3], Date.now()));
  } else if (MODE === 'login' || MODE === 'login-qr') login().catch(e => { console.error(e); process.exit(1); });
  else watch().catch(e => { console.error(e); process.exit(1); });
}
