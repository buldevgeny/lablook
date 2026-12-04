// Lablook leads automation: Google Apps Script for the "Lablook - заявки" spreadsheet.
//
// Script Properties (Project Settings -> Script Properties, never in code):
//   TELEGRAM_BOT_TOKEN  token from @BotFather
//   OWNER_CHAT_ID       numeric Telegram id of the studio owner
//
// Sheet columns: A Дата заявки | B Клиент | C Телефон | D Услуга | E Цена |
//                F Пожелания | G Telegram | H Chat ID | I Дата визита | J Статус | K Напоминание

const TZ = 'Europe/Moscow';
const SHEET_NAME = 'Заявки';
const STATUS_NEW = 'новая';

function props_() {
  return PropertiesService.getScriptProperties();
}

function sheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  return ss.getSheetByName(SHEET_NAME) || ss.getActiveSheet();
}

function tg_(method, payload) {
  const token = props_().getProperty('TELEGRAM_BOT_TOKEN');
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not set in Script Properties');
  const res = UrlFetchApp.fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });
  return JSON.parse(res.getContentText() || '{}');
}

// Sheets read a leading = + - @ as a formula, so force such values to plain text.
function asText_(v) {
  const s = (v === null || v === undefined) ? '' : String(v);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function pad_(n) {
  return (n < 10 ? '0' : '') + n;
}

// "03.12.2026 15:00" or "03.12 15:00" or a real date cell -> "03.12.2026".
function visitKey_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'dd.MM.yyyy');
  const t = String(v || '').trim();
  if (!t) return '';
  let m = t.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (m) return `${pad_(+m[1])}.${pad_(+m[2])}.${m[3]}`;
  m = t.match(/^(\d{1,2})\.(\d{1,2})(?!\d)/);
  if (m) return `${pad_(+m[1])}.${pad_(+m[2])}.${Utilities.formatDate(new Date(), TZ, 'yyyy')}`;
  return '';
}

function timeOf_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'HH:mm');
  const m = String(v || '').match(/(\d{1,2}):(\d{2})/);
  return m ? `${pad_(+m[1])}:${m[2]}` : '';
}

function dateKey_(offsetDays) {
  return Utilities.formatDate(new Date(Date.now() + offsetDays * 86400000), TZ, 'dd.MM.yyyy');
}

function json_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// Column I holds the confirmed visit ("05.12.2026 14:00"); K resets so the
// reminder fires again after a reschedule.
// Accepts: "05.12 14:00", "5.12.2026 14.00", "6.12", "05/12 9:30".
function setVisit_(data) {
  const sheet = sheet_();
  const row = Number(data.row) || 0;
  if (!row || row < 2 || row > sheet.getLastRow()) throw new Error('bad row: ' + row);

  const s = String(data.date || '').trim();
  const dm = s.match(/^(\d{1,2})[.\/](\d{1,2})(?:[.\/](\d{2,4}))?/);
  if (!dm) throw new Error('bad date: ' + s);

  const day = +dm[1];
  const month = +dm[2];
  if (day < 1 || day > 31 || month < 1 || month > 12) throw new Error('bad date: ' + s);

  let year = dm[3] ? +dm[3] : +Utilities.formatDate(new Date(), TZ, 'yyyy');
  if (year < 100) year += 2000;

  let key = `${pad_(day)}.${pad_(month)}.${year}`;
  // A bare "05.12" far in the past most likely means next year.
  if (!dm[3] && key < Utilities.formatDate(new Date(), TZ, 'dd.MM.yyyy')) {
    key = `${pad_(day)}.${pad_(month)}.${year + 1}`;
  }

  const tm = s.slice(dm[0].length).match(/(\d{1,2})[:.\- ](\d{2})/);
  let time = '';
  if (tm) {
    const h = +tm[1];
    const mi = +tm[2];
    if (h > 23 || mi > 59) throw new Error('bad time: ' + s);
    time = `${pad_(h)}:${pad_(mi)}`;
  }

  const visit = time ? `${key} ${time}` : key;
  sheet.getRange(row, 9).setValue(asText_(visit));
  sheet.getRange(row, 11).setValue('');
  return { row: row, visit: visit };
}

// ---- webhook from the bot: append a lead or store/read dialog session ----
function doPost(e) {
  const data = JSON.parse(e.postData.contents || '{}');
  const action = data.action || 'lead';

  if (action === 'set_visit') {
    try {
      return json_({ ok: true, visit: setVisit_(data).visit });
    } catch (err) {
      return json_({ ok: false, error: String(err) });
    }
  }

  if (action === 'reminders') {
    return json_({ ok: true, sent: sendReminders() });
  }

  if (action === 'session_get') {
    const key = 'sess_' + String(data.chatId || '');
    const raw = props_().getProperty(key);
    const session = raw ? JSON.parse(raw) : { service: '', time: '', phone: '', name: '', history: [] };
    return ContentService
      .createTextOutput(JSON.stringify({ ok: true, session: session }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  if (action === 'session_set') {
    const key = 'sess_' + String(data.chatId || '');
    props_().setProperty(key, JSON.stringify(data.session || {}));
    return ContentService
      .createTextOutput(JSON.stringify({ ok: true }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  if (action !== 'lead') {
    return json_({ ok: false, error: 'unknown action: ' + action });
  }

  const sheet = sheet_();
  const row = (data.row || []).map(asText_);
  while (row.length < 8) row.push('');
  sheet.appendRow(row.concat(['', STATUS_NEW, '']));
  const last = sheet.getLastRow();
  sheet.getRange(last, 3).setNumberFormat('@');
  return ContentService
    .createTextOutput(JSON.stringify({ ok: true, row: last }))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return ContentService.createTextOutput('alive');
}

// ---- daily 10:00: remind clients about tomorrow's visit ----
function sendReminders() {
  const sheet = sheet_();
  const rows = sheet.getDataRange().getValues();
  const tomorrow = dateKey_(1);
  let sent = 0;

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const visit = r[8];
    if (!visit) continue;
    if (visitKey_(r[8]) !== tomorrow) continue;

    const status = String(r[9] || '').toLowerCase();
    if (status.indexOf('отказ') >= 0 || status.indexOf('отмен') >= 0) continue;
    if (String(r[10] || '').toLowerCase() === 'да') continue;

    const chatId = String(r[7] || '').trim();
    if (!chatId) continue;

    const service = String(r[3] || '');
    const time = timeOf_(visit);
    const text =
      'Здравствуйте! Напоминаю о записи в студию <b>Lablook</b> завтра' +
      (time ? ` в <b>${time}</b>` : '') +
      (service ? ` — ${service}` : '') +
      '.\n\nПодтвердите, пожалуйста, что всё в силе. Если планы изменились, просто ответьте здесь.';

    try {
      tg_('sendMessage', { chat_id: chatId, text: text, parse_mode: 'HTML' });
      sheet.getRange(i + 1, 11).setValue('да');
      sent++;
    } catch (err) {
      console.error('reminder failed for row ' + (i + 1) + ': ' + err);
      sheet.getRange(i + 1, 11).setValue('ошибка');
    }
  }

  return sent;
}

// ---- weekly Monday 09:00: stats to the owner ----
function sendWeeklyReport() {
  const owner = String(props_().getProperty('OWNER_CHAT_ID') || '');
  if (!owner) throw new Error('OWNER_CHAT_ID is not set in Script Properties');

  const sheet = sheet_();
  const rows = sheet.getDataRange().getValues();

  const week = {};
  for (let i = 0; i < 7; i++) week[dateKey_(-i)] = true;

  const nextWeek = {};
  for (let i = 0; i < 7; i++) nextWeek[dateKey_(i)] = true;

  let total = 0, booked = 0, refused = 0, open = 0, upcoming = 0;
  const services = {};

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    // Sheets turns "03.12.2026 15:33" into a real Date, so parse both forms.
    const key = visitKey_(r[0]);
    if (!week[key]) continue;

    total++;
    const status = String(r[9] || '').toLowerCase();
    if (status.indexOf('запис') >= 0 || status.indexOf('подтв') >= 0) booked++;
    else if (status.indexOf('отказ') >= 0 || status.indexOf('отмен') >= 0) refused++;
    else open++;

    const svc = String(r[3] || '').trim() || 'не указана';
    services[svc] = (services[svc] || 0) + 1;

    const visit = visitKey_(r[8]);
    if (visit && nextWeek[visit] && status.indexOf('отказ') < 0) upcoming++;
  }

  const top = Object.keys(services)
    .sort((a, b) => services[b] - services[a])
    .slice(0, 3)
    .map((s) => `  • ${s}: ${services[s]}`)
    .join('\n');

  const text =
    `<b>Lablook — итоги недели</b>\n` +
    `Заявок: <b>${total}</b>\n` +
    `Записались: ${booked} · отказы: ${refused} · без статуса: ${open}\n` +
    `Записей на неделю вперёд: ${upcoming}\n\n` +
    (top ? `<b>Услуги</b>\n${top}\n\n` : '') +
    `<i>Статусы берутся из колонки J, даты визитов из колонки I.</i>`;

  tg_('sendMessage', { chat_id: owner, text: text, parse_mode: 'HTML' });
  return total;
}

// ---- run once to create both schedules ----
function setupTriggers() {
  ScriptApp.getProjectTriggers().forEach((t) => {
    const fn = t.getHandlerFunction();
    if (fn === 'sendReminders' || fn === 'sendWeeklyReport') ScriptApp.deleteTrigger(t);
  });

  ScriptApp.newTrigger('sendReminders')
    .timeBased().everyDays(1).atHour(10).inTimezone(TZ).create();

  ScriptApp.newTrigger('sendWeeklyReport')
    .timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(9).inTimezone(TZ).create();

  return 'triggers created';
}
