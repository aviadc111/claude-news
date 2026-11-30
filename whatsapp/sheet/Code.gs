// The Google Sheet side of the equipment table (Apps Script, lives inside the sheet).
//
// The WhatsApp watcher (GitHub job) posts the table here every few minutes and after every vote.
// Tabs:  "ציוד"   name | pillows | bag | times took something
//        "פירוט"  one row per vote
//        "בדיקה"  the same table for a test group, when there is one
//        "שמות"   one row per group member. Column E is yours: type the real name there once and
//                 it is used everywhere. The script never changes column E.
//
// Setup: Extensions > Apps Script, paste this file, then
// Deploy > New deployment > Web app > Execute as: Me, Who has access: Anyone > Deploy.
// The web app URL goes to the watcher as the secret SHEET_URL. No secret is written in this file:
// the first request that arrives registers its token (the watcher's SHEET_TOKEN), and from then
// on only requests with that token are accepted.

const NAMES_TAB = 'שמות';
const NAMES_HEADER = ['מזהה', 'טלפון', 'שם בוואטסאפ', 'תג בקבוצה', 'שם (אפשר לערוך)'];

function doPost(e) {
  let data;
  try { data = JSON.parse(e.postData.contents); } catch (err) { return out_({ ok: false, error: 'bad json' }); }
  if (!data || !tokenOk_(String(data.token || ''))) return out_({ ok: false, error: 'bad token' });
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const typed = updateNames_(ss, data.people || []);
    (data.tables || []).forEach(function (t) { writeTable_(ss, t, typed); });
    const first = ss.getSheetByName('גיליון1') || ss.getSheetByName('Sheet1');
    if (first && first.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(first);
    return out_({ ok: true, names: typed });
  } finally {
    lock.releaseLock();
  }
}

function tokenOk_(token) {
  if (token.length < 20) return false;
  const props = PropertiesService.getScriptProperties();
  const known = props.getProperty('TOKEN');
  if (!known) { props.setProperty('TOKEN', token); return true; }   // the first caller registers
  return known === token;
}

function doGet() {
  return out_({ ok: true, about: 'equipment table endpoint' });
}

// The names tab: existing rows stay where they are and keep column E; new people are added below.
function updateNames_(ss, people) {
  const sh = sheet_(ss, NAMES_TAB);
  sh.getRange('A:E').setNumberFormat('@');                       // text, so +972... stays as typed
  sh.getRange(1, 1, 1, NAMES_HEADER.length).setValues([NAMES_HEADER]).setFontWeight('bold');
  sh.setFrozenRows(1);
  const last = sh.getLastRow();
  const rows = last > 1 ? sh.getRange(2, 1, last - 1, 5).getValues() : [];
  const typed = {}, rowOf = {};
  rows.forEach(function (r, i) {
    const id = String(r[0] || '');
    if (!id) return;
    rowOf[id] = i;
    const name = String(r[4] || '').trim();
    if (name) typed[id] = name;
  });
  const add = [];
  people.forEach(function (p) {
    const info = [p.id, p.phone || '', p.waName || p.contact || '', p.tag || ''];
    if (p.id in rowOf) {
      const r = rows[rowOf[p.id]];
      if (String(r[1]) !== info[1] || String(r[2]) !== info[2] || String(r[3]) !== info[3]) {
        sh.getRange(rowOf[p.id] + 2, 1, 1, 4).setValues([info]);
      }
    } else {
      add.push(info.concat(['']));
    }
  });
  if (add.length) sh.getRange(sh.getLastRow() + 1, 1, add.length, 5).setValues(add);
  sh.hideColumns(1);
  return typed;
}

// A table tab is rewritten whole. The id column is dropped and the name is the typed one if any.
function writeTable_(ss, t, typed) {
  const sh = sheet_(ss, t.tab);
  const rows = (t.rows || []).map(function (r) {
    const id = String(r[t.idCol]);
    const row = r.slice();
    if (typed[id]) row[t.nameCol] = typed[id];
    row.splice(t.idCol, 1);
    return row;
  });
  sh.clearContents();
  sh.getRange(1, 1, 1, t.header.length).setValues([t.header]).setFontWeight('bold');
  if (rows.length) sh.getRange(2, 1, rows.length, t.header.length).setValues(rows);
  sh.setFrozenRows(1);
}

function sheet_(ss, name) {
  let sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); sh.setRightToLeft(true); }
  return sh;
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
