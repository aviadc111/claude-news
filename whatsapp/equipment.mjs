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
// }
// Every person has a running number (`no`): it is their row in the sheet's "שמות" tab.

export function emptyData() {
  return { polls: {}, votes: {}, people: {}, alias: {}, members: {}, names: {}, peopleSeq: 0, published: {} };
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
  for (const k of ['phone', 'lid', 'waName', 'contactName', 'no']) if (a[k] == null && b[k] != null) a[k] = b[k];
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
export function numberOf(data, id) {
  const p = data.people[id] = data.people[id] || {};
  if (!p.no) { data.peopleSeq = (data.peopleSeq || 0) + 1; p.no = data.peopleSeq; }
  return p.no;
}

export function nameOf(data, id, chat) {
  const p = data.people[id] || {};
  const typed = (data.names[id] || '').trim();
  if (typed) return typed;
  const tag = (p.tags && (p.tags[chat] || Object.values(p.tags)[0])) || '';
  if (tag.trim()) return tag.trim();
  if ((p.contactName || '').trim()) return p.contactName.trim();
  if ((p.waName || '').trim()) return p.waName.trim();
  return `לא ידוע ${numberOf(data, id)}`;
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
// file stays plain). Returns null when the vote is on a poll that is not ours.
export function readVote(data, { key, pu, ts }, me, decrypt, sha256hex) {
  const pollId = pu?.pollCreationMessageKey?.id;
  const poll = pollId && data.polls[pollId];
  if (!poll) return null;
  const mine = me.map(bare).filter(Boolean);
  const voters = key.fromMe ? mine
    : [key.participant, key.participantAlt, key.remoteJidAlt, key.remoteJid].map(bare).filter(j => j && (isPhone(j) || isLid(j)));
  const secret = Uint8Array.from(atob(poll.secret), c => c.charCodeAt(0));
  let vote = null;
  // which of a person's two ids was used to lock the vote depends on the group: try them all
  outer: for (const creator of mine) for (const voter of voters) {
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

// The rows for the sheet. Every table row starts with the person's id and a fallback name; the
// sheet's script swaps in the name typed in the "שמות" tab and drops the id column.
export function sheetPayload(data, mainChat) {
  const chats = [...new Set([mainChat, ...Object.values(data.polls).map(p => p.chat)].filter(Boolean))];
  const tables = [];
  let testNo = 0;
  for (const chat of chats) {
    const polls = Object.entries(data.polls).filter(([, p]) => p.chat === chat);
    if (chat !== mainChat && !polls.length) continue;
    const totals = {};
    for (const id of data.members[chat] || []) totals[id] = { pillows: 0, bag: 0, took: 0 };
    for (const [pollId] of polls) {
      for (const [id, v] of Object.entries(data.votes[pollId] || {})) {
        const c = countsFor(v.options);
        const t = totals[id] = totals[id] || { pillows: 0, bag: 0, took: 0 };
        t.pillows += c.pillows; t.bag += c.bag; t.took += c.took;
      }
    }
    const rows = Object.entries(totals)
      .map(([id, t]) => [id, nameOf(data, id, chat), t.pillows, t.bag, t.took])
      .sort((a, b) => b[4] - a[4] || String(a[1]).localeCompare(String(b[1]), 'he'));
    tables.push({
      tab: chat === mainChat ? 'ציוד' : `בדיקה${++testNo > 1 ? ' ' + testNo : ''}`,
      header: ['שם', 'כריות', 'תיק', 'פעמים שלקח משהו'],
      rows, idCol: 0, nameCol: 1,
    });
  }
  const detail = [];
  for (const [pollId, p] of Object.entries(data.polls)) {
    for (const [id, v] of Object.entries(data.votes[pollId] || {})) {
      detail.push([id, p.date, p.chat === mainChat ? 'אימון' : 'בדיקה', nameOf(data, id, p.chat), (v.options || []).join(', ') || 'ביטל הצבעה']);
    }
  }
  detail.sort((a, b) => String(b[1]).localeCompare(String(a[1])) || String(a[3]).localeCompare(String(b[3]), 'he'));
  tables.push({ tab: 'פירוט', header: ['תאריך', 'סוג', 'שם', 'תשובה'], rows: detail, idCol: 0, nameCol: 3 });

  const inAnyChat = new Set(chats.flatMap(c => data.members[c] || []));
  for (const votes of Object.values(data.votes)) for (const id of Object.keys(votes)) inAnyChat.add(id);
  const people = [...inAnyChat].map(id => {
    const p = data.people[id] || {};
    return { id, phone: p.phone || '', waName: p.waName || '', contact: p.contactName || '',
             tag: (p.tags && (p.tags[mainChat] || Object.values(p.tags)[0])) || '' };
  }).sort((a, b) => a.id.localeCompare(b.id));
  return { tables, people };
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
export function sheetTabs(data, mainChat) {
  const { tables, people } = sheetPayload(data, mainChat);
  const rowsOf = (tab, header) => {
    const t = tables.find(x => x.tab === tab);
    return t ? [t.header, ...t.rows.map(r => r.filter((_, i) => i !== t.idCol))] : [header];
  };
  const header = ['שם', 'כריות', 'תיק', 'פעמים שלקח משהו'];
  const names = people.map(p => ({ ...p, no: numberOf(data, p.id) })).sort((a, b) => a.no - b.no)
    .map(p => [p.no, phoneText(p.phone), p.waName || p.contact, p.tag]);
  return {
    main: rowsOf('ציוד', header),
    test: rowsOf('בדיקה', header),
    detail: rowsOf('פירוט', ['תאריך', 'סוג', 'שם', 'תשובה']),
    names: [['מס׳', 'טלפון', 'שם בוואטסאפ', 'תג בקבוצה'], ...names],
  };
}

// The names the user typed in column E of the "שמות" tab. `rows` is that tab read back
// (A = the person's number, E = the typed name). Returns true when something changed.
export function applyTypedNames(data, rows) {
  const byNo = {};
  for (const [id, p] of Object.entries(data.people)) if (p.no) byNo[p.no] = id;
  const typed = {};
  for (const r of rows || []) {
    const no = Number(String(r[0] ?? '').trim());
    const name = String(r[4] ?? '').trim();
    if (no && byNo[no] && name) typed[byNo[no]] = name;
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
