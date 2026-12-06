// The equipment table: who took what, counted from the votes on the polls the watcher sends.
//
// Everything here is plain data handling (no WhatsApp, no files), so it can be tested by itself.
// bot.mjs keeps the data encrypted in the state branch (equipment.enc): it holds names and phone
// numbers, and the repository is public.
//
// data = {
//   polls:   { pollMessageId: { chat, date, title, options: [text], secret: base64, test: bool, sentAt } }
//   votes:   { pollMessageId: { personId: { options: [text], ts } } }       the last vote of each person
//   people:  { personId: { phone, lid, waName, contactName, tags: { chat: tag }, unknownNo } }
//   alias:   { anyWhatsAppIdOfThePerson: personId }
//   members: { chat: [personId] }                                           the group's member list
//   names:   { personId: "name typed in the sheet" }
//   published: { tab: { h, at } }                                           what the sheet was last given
//   attend:  { pollMessageId: { chat, date, options, secret, creators, at } }  the trainer's "who comes" polls
//   picks:   { date: [personId] }                                           unused since 2026-12-06: the page picks the 5 and keeps them
// }
// Votes on "who comes" polls sit in `votes` too, but only `polls` (the equipment polls) are counted
// as equipment.
// Every person has a running number (`no`): it is their row in the sheet's "שמות" tab.

export function emptyData() {
  return { polls: {}, votes: {}, people: {}, alias: {}, members: {}, names: {}, peopleSeq: 0, rowSeq: 0, leftoverTold: {}, published: {}, attend: {}, picks: {} };
}

export function normalise(data) {             // fills in parts an older file does not have
  return Object.assign(emptyData(), data || {});
}

// "972501234567:12@s.whatsapp.net" -> "972501234567@s.whatsapp.net" (the device part is dropped)
export const bare = (jid) => {
  if (!jid || typeof jid !== 'string' || !jid.includes('@')) return null;
  const [user, server] = jid.split('@');
  return `${user.split(':')[0]}@${server}`;
};
const isPhone = (j) => j.endsWith('@s.whatsapp.net');
const isLid = (j) => j.endsWith('@lid');

// One person can show up under a phone-number id and under a hidden id ("lid"). All the ids
// given together belong to the same person. Returns the person's key in data.people.
export function personId(data, ...jids) {
  const ids = [...new Set(jids.map(bare).filter(Boolean))].filter(j => isPhone(j) || isLid(j));
  if (!ids.length) return null;
  const known = [...new Set(ids.map(j => data.alias[j]).filter(Boolean))];
  let id = known[0];
  if (!id) id = ids.find(isPhone) || ids[0];
  for (const other of known.slice(1)) merge(data, id, other);
  const p = data.people[id] = data.people[id] || {};
  for (const j of ids) {
    data.alias[j] = id;
    if (isPhone(j)) p.phone = '+' + j.split('@')[0];
    if (isLid(j)) p.lid = j;
  }
  return id;
}

function merge(data, into, from) {             // two records turned out to be the same person
  if (into === from) return;
  const a = data.people[into] = data.people[into] || {}, b = data.people[from] || {};
  a.tags = { ...(b.tags || {}), ...(a.tags || {}) };
  for (const k of ['phone', 'lid', 'row']) if (a[k] == null && b[k] != null) a[k] = b[k];
  delete data.people[from];
  for (const [k, v] of Object.entries(data.alias)) if (v === from) data.alias[k] = into;
  for (const votes of Object.values(data.votes)) {
    if (votes[from] && (!votes[into] || votes[into].ts < votes[from].ts)) votes[into] = votes[from];
    delete votes[from];
  }
  for (const [chat, list] of Object.entries(data.members)) data.members[chat] = [...new Set(list.map(x => (x === from ? into : x)))];
  if (data.names[from] && !data.names[into]) data.names[into] = data.names[from];
  delete data.names[from];
}

export function setMembers(data, chat, participants) {
  const list = [];
  for (const p of participants || []) {
    const id = personId(data, p.id, p.phoneNumber, p.lid);
    if (id) list.push(id);
  }
  const before = JSON.stringify(data.members[chat] || []);
  data.members[chat] = [...new Set(list)];
  return before !== JSON.stringify(data.members[chat]);
}

// What a person is called: the name typed in the sheet, then their tag in that group, then the
// name the user saved in their contacts, then their own WhatsApp name, then "לא ידוע N" where N
// is the person's row number in the "שמות" tab.
// The row a person has in the sheet's names tab (the person on row n is on sheet line n + 1),
// or '' when they have none. Rows are given out by assignRows.
export const rowOf = (data, id) => (data.people[id] || {}).row || '';

export function nameOf(data, id, chat) {
  const p = data.people[id] || {};
  const typed = (data.names[id] || '').trim();
  if (typed) return typed;
  const tag = (p.tags && (p.tags[chat] || Object.values(p.tags)[0])) || '';
  if (tag.trim()) return tag.trim();
  const digits = String(p.phone || '').replace(/\D/g, '');     // told apart by the phone's last digits
  return digits ? `לא ידוע ${digits.slice(-4)}` : 'לא ידוע';
}

// What an answer counts as. Works on the answer's words, so emoji and wording changes are fine.
export function countsFor(options) {
  let pillows = 0, bag = 0;
  for (const o of options || []) {
    if (o.includes('שתי כריות')) pillows += 2;
    else if (o.includes('כרית')) pillows += 1;
    if (o.includes('תיק')) bag += 1;
  }
  return { pillows, bag, took: (options || []).length ? 1 : 0 };
}

// Reads one vote. `pu` is the message's pollUpdateMessage, `me` the watcher's own ids,
// `decrypt` the library's decryptPollVote and `sha256hex` a hash function (both passed in so this
// file stays plain). Returns null when the vote is on a poll that is not known: one of ours, or a
// trainer's "who comes" poll that was kept (their polls carry `creators`, the trainer's ids).
export function readVote(data, { key, pu, ts }, me, decrypt, sha256hex) {
  const pollId = pu?.pollCreationMessageKey?.id;
  const poll = pollId && (data.polls[pollId] || (data.attend || {})[pollId]);
  if (!poll) return null;
  const mine = me.map(bare).filter(Boolean);
  const voters = key.fromMe ? mine
    : [key.participant, key.participantAlt, key.remoteJidAlt, key.remoteJid].map(bare).filter(j => j && (isPhone(j) || isLid(j)));
  const creators = poll.creators && poll.creators.length ? poll.creators : mine;
  const secret = Uint8Array.from(atob(poll.secret), c => c.charCodeAt(0));
  let vote = null;
  // which of a person's two ids was used to lock the vote depends on the group: try them all
  outer: for (const creator of creators) for (const voter of voters) {
    try { vote = decrypt(pu.vote, { pollEncKey: secret, pollCreatorJid: creator, pollMsgId: pollId, voterJid: voter }); break outer; }
    catch { /* wrong pair of ids */ }
  }
  if (!vote) return { pollId, failed: true };
  const hashes = (vote.selectedOptions || []).map(b => Array.from(b, x => x.toString(16).padStart(2, '0')).join(''));
  const options = poll.options.filter(o => hashes.includes(sha256hex(o)));
  const id = personId(data, ...voters);
  const votes = data.votes[pollId] = data.votes[pollId] || {};
  if (votes[id] && votes[id].ts > ts) return { pollId, changed: false };
  const changed = !votes[id] || JSON.stringify(votes[id].options) !== JSON.stringify(options);
  votes[id] = { options, ts };
  return { pollId, changed, id };
}

// ---- the sheet -----------------------------------------------------------------------------
// The sheet is a plain Google Sheet. Each tab pulls its table with one formula from a private
// address, where the watcher leaves the table as one line of text: rows joined by "~", cells by "^".

const clean = (v) => String(v ?? '').replace(/[~^",\r\n]+/g, ' ').trim();
const bytes = (t) => new TextEncoder().encode(t).length;

export function encodeTable(rows, maxBytes = 3800) {   // one ntfy message holds 4096 bytes
  const out = [];
  let size = 0;
  for (const r of rows) {
    const line = r.map(clean).join('^');
    if (size + bytes(line) + 1 > maxBytes) { out.push('...'); break; }
    out.push(line);
    size += bytes(line) + 1;
  }
  return out.join('~');
}

// "+972521234567" -> "052-1234567" (kept as text: a bare number would lose its zero in the sheet)
export function phoneText(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('972') && d.length >= 11) return `0${d.slice(3, 5)}-${d.slice(5)}`;
  return `+${d.slice(0, 3)} ${d.slice(3)}`;
}

// The four tabs as rows: main ("ציוד"), test ("בדיקה"), detail ("פירוט"), names ("שמות").
// A table lists only people who took something, the one who took the most times first. Its first
// column is the person's number (their row in "שמות"): the sheet's formula uses it to show the
// name typed there, and drops it. A vote that was removed counts for nothing and is not listed.
export function sheetTabs(data, mainChat) {
  const chats = [...new Set([mainChat, ...Object.values(data.polls).map(p => p.chat)].filter(Boolean))];
  const phoneOf = (id) => phoneText((data.people[id] || {}).phone);
  const table = (chat) => {
    const totals = {};
    for (const [pollId, p] of Object.entries(data.polls)) {
      if (!chat || p.chat !== chat) continue;
      for (const [id, v] of Object.entries(data.votes[pollId] || {})) {
        const c = countsFor(v.options);
        if (!c.took) continue;
        const t = totals[id] = totals[id] || { pillows: 0, bag: 0, took: 0 };
        t.pillows += c.pillows; t.bag += c.bag; t.took += c.took;
      }
    }
    const rows = Object.entries(totals)
      .map(([id, t]) => [rowOf(data, id), nameOf(data, id, chat), phoneOf(id), t.pillows, t.bag, t.took])
      .sort((a, b) => b[5] - a[5] || b[3] - a[3] || b[4] - a[4] || String(a[1]).localeCompare(String(b[1]), 'he'));
    return [['#', 'שם', 'מספר', 'כריות', 'תיק', 'פעמים שלקח משהו'], ...rows];
  };

  const detail = [];
  for (const [pollId, p] of Object.entries(data.polls)) {
    for (const [id, v] of Object.entries(data.votes[pollId] || {})) {
      if (!(v.options || []).length) continue;
      const [y, m, d] = String(p.date).split('-');
      detail.push({ date: p.date, name: nameOf(data, id, p.chat),
        row: [rowOf(data, id), `${d}.${m}.${y}`, p.chat === mainChat ? 'אימון' : 'בדיקה', nameOf(data, id, p.chat), phoneOf(id), v.options.join(' + ')] });
    }
  }
  detail.sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name, 'he'));

  // The names tab: the people who are in the group now, each on the row assignRows gave them.
  // The person on row n is always on sheet line n + 1, because the names people type sit next to
  // the lines. An unused row in the middle is sent empty; unused rows at the end are not sent.
  const byRow = {};
  for (const id of data.members[mainChat] || []) {
    const row = rowOf(data, id);
    if (row) byRow[row] = [row, phoneOf(id), '', ''];
  }
  const last = Math.max(0, ...Object.keys(byRow).map(Number));
  const names = [];
  for (let n = 1; n <= last; n++) names.push(byRow[n] || ['', '', '', '']);

  return {
    main: table(mainChat),
    test: table(chats.find(c => c !== mainChat)),
    detail: [['#', 'תאריך', 'סוג', 'שם', 'מספר', 'תשובה'], ...detail.map(x => x.row)],
    names: [['מס׳', 'מספר', '', ''], ...names],
  };
}

// The table for the private page (it runs on AWS, see ClaudeNews\Phone app\equipment-page).
// Everybody who is in the watched group now, and everybody who ever took something. A person is
// known there by a key that `keyOf` makes from their phone number with a secret, so no phone
// number leaves the watcher: the page can check a number somebody types, but cannot list numbers.
// A person with no name of their own gets an empty name (the page asks them to type one).
export function pageData(data, mainChat, keyOf) {
  const members = new Set(data.members[mainChat] || []);
  const totals = {};
  const get = (id) => (totals[id] = totals[id] || { took: 0, pillows: 0, bag: 0, detail: [] });
  for (const [pollId, p] of Object.entries(data.polls)) {
    if (p.chat !== mainChat) continue;
    for (const [id, v] of Object.entries(data.votes[pollId] || {})) {
      const c = countsFor(v.options);
      if (!c.took) continue;
      const t = get(id);
      t.took += c.took; t.pillows += c.pillows; t.bag += c.bag;
      t.detail.push([String(p.date), v.options.join(' + ')]);
    }
  }
  for (const id of members) get(id);
  const people = [];
  for (const [id, t] of Object.entries(totals)) {
    const p = data.people[id] || {};
    const own = (data.names[id] || '').trim() || String((p.tags && (p.tags[mainChat] || Object.values(p.tags)[0])) || '').trim();
    t.detail.sort((a, b) => b[0].localeCompare(a[0]));
    people.push({ k: pageKeyOf(data, id, keyOf), name: own, named: !!own, member: members.has(id), ...t });
  }
  return people.sort((a, b) => a.k.localeCompare(b.k));     // a steady order: an unchanged table reads the same
}

// The key a person is known by on the page (see pageData).
export function pageKeyOf(data, id, keyOf) {
  const digits = String((data.people[id] || {}).phone || '').replace(/\D/g, '');
  return keyOf(digits ? `phone:${digits}` : `id:${id}`);
}

// ---- who takes the equipment ---------------------------------------------------------------
// The trainer asks "who comes" with a poll. Any answer counts as coming, except one that says
// no or maybe ("לא מגיע", "אולי").
export const isComing = (option) => !/לא|אולי/.test(String(option));

// The people who said they are coming, on the trainer's latest "who comes" poll for that date,
// or null when no such poll was kept.
export function comingTo(data, mainChat, date) {
  const polls = Object.entries(data.attend || {}).filter(([, p]) => p.chat === mainChat && p.date === date);
  if (!polls.length) return null;
  polls.sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
  return Object.entries(data.votes[polls[0][0]] || {})
    .filter(([, v]) => (v.options || []).some(isComing)).map(([id]) => id);
}

// The `n` people who take the equipment at that training: of those coming, the ones who took it
// the fewest times. A tie is decided by a lot that stays the same for that date (a hash), so the
// list does not jump around while it is shown. Null when nobody has said who comes.
export function pickTakers(data, mainChat, date, sha256hex, n = 5) {
  const coming = comingTo(data, mainChat, date);
  if (!coming) return null;
  const took = {};
  for (const [pollId, p] of Object.entries(data.polls)) {
    if (p.chat !== mainChat) continue;
    for (const [id, v] of Object.entries(data.votes[pollId] || {})) took[id] = (took[id] || 0) + countsFor(v.options).took;
  }
  return coming.map(id => ({ id, took: took[id] || 0, lot: sha256hex(`${date}:${id}`) }))
    .sort((a, b) => a.took - b.took || a.lot.localeCompare(b.lot))
    .slice(0, n).map(x => x.id);
}

// The names people typed in the sheet's "שמות" tab. `rows` is that tab read back: column A the
// phone number as the sheet shows it, column B the typed name. A person is matched by their phone
// number. Somebody with no row in the sheet (they left the group) keeps the last name typed for
// them. Returns true when something changed.
export function applyTypedNames(data, rows) {
  const byPhone = {};
  for (const [id, p] of Object.entries(data.people)) {
    const t = phoneText(p.phone);
    if (t) byPhone[t] = id;
  }
  const typed = { ...(data.names || {}) };
  for (const r of rows || []) {
    const id = byPhone[String(r[0] ?? '').trim()];
    if (!id) continue;
    const name = String(r[1] ?? '').trim();
    if (name) typed[id] = name; else delete typed[id];
  }
  const changed = JSON.stringify(typed) !== JSON.stringify(data.names || {});
  if (changed) data.names = typed;
  return changed;
}

export function parseCsv(text) {               // enough for Google's CSV export: quotes and commas
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// Takes every test out of the records: the polls sent to a group other than the watched one,
// the votes on them, those groups' member lists, and the people who are left in no list and
// have no vote (their phone numbers and names go too). Returns what was removed.
export function clearTests(data, mainChat) {
  const removed = { polls: 0, votes: 0, people: 0 };
  for (const [pollId, p] of Object.entries(data.polls)) {
    if (!p.test && p.chat === mainChat) continue;
    removed.votes += Object.keys(data.votes[pollId] || {}).length;
    delete data.votes[pollId];
    delete data.polls[pollId];
    removed.polls++;
  }
  for (const chat of Object.keys(data.members)) if (chat !== mainChat) delete data.members[chat];
  const keep = new Set(data.members[mainChat] || []);
  if (!keep.size) return removed;               // the watched group's list is not known: remove nobody
  for (const votes of Object.values(data.votes)) for (const id of Object.keys(votes)) keep.add(id);
  for (const id of Object.keys(data.people)) {
    if (keep.has(id)) continue;
    delete data.people[id];
    delete data.names[id];
    for (const [k, v] of Object.entries(data.alias)) if (v === id) delete data.alias[k];
    removed.people++;
  }
  return removed;
}

// Forgets the WhatsApp names and contact names that were collected. Returns how many people had one.
export function forgetLearnedNames(data) {
  let n = 0;
  for (const p of Object.values(data.people)) {
    if (p.waName != null || p.contactName != null) { delete p.waName; delete p.contactName; n++; }
  }
  return n;
}

// Gives every member of the watched group a row in the names tab, and takes the row back from
// somebody who left. A newcomer gets the first row that nobody is on AND whose name cell in the
// sheet is empty, so they never land next to a name somebody else typed. `namedRows` is the set
// of rows whose name cell holds text, as just read from the sheet; when the sheet could not be
// read (null) no old row is reused and newcomers go to the end. Returns true when rows changed.
export function assignRows(data, mainChat, namedRows) {
  const members = new Set(data.members[mainChat] || []);
  if (!members.size) return false;
  let changed = false;
  for (const [id, p] of Object.entries(data.people)) {
    if (members.has(id)) { if (!p.row && p.no) { p.row = p.no; changed = true; } }   // the old numbering
    else if (p.row) { delete p.row; changed = true; }
    if (p.no != null) { delete p.no; changed = true; }
  }
  const taken = new Set(Object.values(data.people).map(p => p.row).filter(Boolean));
  data.rowSeq = Math.max(data.rowSeq || 0, data.peopleSeq || 0, ...taken);
  for (const id of members) {
    const p = data.people[id];
    if (!p || p.row) continue;
    let n = 1;
    while (taken.has(n) || (namedRows ? namedRows.has(n) : n <= data.rowSeq)) n++;
    p.row = n;
    taken.add(n);
    data.rowSeq = Math.max(data.rowSeq, n);
    changed = true;
  }
  return changed;
}

// Rows of the names tab that hold a typed name although nobody is on them (the person left).
export function leftoverRows(data, mainChat, namedRows) {
  const taken = new Set((data.members[mainChat] || []).map(id => rowOf(data, id)).filter(Boolean));
  return [...(namedRows || [])].filter(n => !taken.has(n)).sort((a, b) => a - b);
}
