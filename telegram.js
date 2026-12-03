// Lablook booking bot: Vercel serverless webhook for Telegram.
// Env vars (set in Vercel, never in code):
//   TELEGRAM_BOT_TOKEN  token from @BotFather
//   OWNER_CHAT_ID       numeric Telegram id of the person who receives leads
//   WEBHOOK_SECRET      random string, same value as secret_token in setWebhook
//   LEADS_SHEET_URL     Google Apps Script web app URL that appends a lead row

const SERVICES = [
  { id: 'cl', name: 'Классическое наращивание', price: '3 500 ₽' },
  { id: '15', name: '1.5D', price: '3 800 ₽' },
  { id: '2d', name: '2D', price: '4 000 ₽' },
  { id: '25', name: '2.5D', price: '4 500 ₽' },
  { id: '3d', name: '3D', price: '5 000 ₽' },
  { id: 'lm', name: 'Ламинирование бровей', price: '3 000 ₽' },
  { id: 'br', name: 'Коррекция и окрашивание бровей', price: '1 800 ₽' },
  { id: 'rm', name: 'Снятие наращенных ресниц', price: '500 ₽' },
];

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER = String(process.env.OWNER_CHAT_ID || '');
const SECRET = process.env.WEBHOOK_SECRET || '';
const SHEET_URL = process.env.LEADS_SHEET_URL || '';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function tg(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json();
}

const send = (chat_id, text, extra = {}) =>
  tg('sendMessage', { chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });

function servicesKeyboard() {
  return {
    inline_keyboard: SERVICES.map((s) => [
      { text: `${s.name} — ${s.price}`, callback_data: `s:${s.id}` },
    ]),
  };
}

function who(user) {
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || 'Без имени';
  const nick = user.username ? ` (@${user.username})` : '';
  return `${name}${nick}`;
}

function nowMoscow() {
  // "02.12.2026 20:15" in Europe/Moscow, independent of the server timezone.
  const parts = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.day}.${p.month}.${p.year} ${p.hour}:${p.minute}`;
}

function findPhone(text) {
  const s = String(text);
  // Full number with country code, then a bare 10-digit number without prefix.
  const full = s.match(/(?:\+7|8)[\s\-()]*\d{3}[\s\-()]*\d{3}[\s\-()]*\d{2}[\s\-()]*\d{2}/);
  if (full) return full[0].trim();
  const bare = s.match(/\b\d{3}[\s\-()]*\d{3}[\s\-()]*\d{2}[\s\-()]*\d{2}\b/);
  return bare ? bare[0].trim() : '';
}

async function saveLead(row) {
  if (!SHEET_URL) {
    console.warn('LEADS_SHEET_URL is not set, lead saved only in Telegram');
    return { status: 'no-sheet', row: null };
  }
  try {
    const r = await fetch(SHEET_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ row }),
    });
    if (!r.ok) throw new Error(`status ${r.status}`);
    const body = await r.json().catch(() => ({}));
    return { status: 'ok', row: body.row || null };
  } catch (e) {
    console.error('sheet error', e && e.message);
    return { status: 'error', row: null };
  }
}

async function showMenu(chatId) {
  await send(
    chatId,
    'Здравствуйте! Это студия <b>Lablook</b>, мастер Екатерина.\n\nВыберите услугу, и я передам заявку мастеру. Она подтвердит время лично.',
    { reply_markup: servicesKeyboard() }
  );
}

async function onCallback(cb) {
  const chatId = cb.message.chat.id;
  await tg('answerCallbackQuery', { callback_query_id: cb.id });
  const m = /^s:(\w+)$/.exec(cb.data || '');
  const svc = m && SERVICES.find((s) => s.id === m[1]);
  if (!svc) return;
  await send(
    chatId,
    `Вы выбрали: <b>${esc(svc.name)}</b> (${esc(svc.price)}).\n\nОтветьте на это сообщение одним текстом: имя, телефон и удобные дата и время.\nНапример: «Анна, +7 900 000-00-00, суббота после 12».`,
    { reply_markup: { force_reply: true, input_field_placeholder: 'Имя, телефон, дата и время' } }
  );
}

async function onClientMessage(msg) {
  const chatId = msg.chat.id;
  const text = msg.text || '';
  const replied = msg.reply_to_message && msg.reply_to_message.text;
  const picked = replied && /^Вы выбрали: (.+?) \(/.exec(replied);

  if (picked) {
    const svc = SERVICES.find((s) => s.name === picked[1]);
    const phone = findPhone(text);

    // Without a phone the lead is useless: ask to resend in the same reply thread.
    if (!phone) {
      await send(
        chatId,
        'Не вижу телефона в сообщении. Ответьте на это сообщение ещё раз и укажите номер, например:\n«Анна, +7 900 000-00-00, суббота после 12»'
      );
      return;
    }

    const saved = await saveLead([
      nowMoscow(),
      who(msg.from),
      phone,
      svc ? svc.name : picked[1],
      svc ? svc.price : '',
      text,
      msg.from.username ? `@${msg.from.username}` : '',
      String(chatId),
    ]);

    const sheetNote =
      saved.status === 'ok'
        ? `Запись в таблицу: строка ${saved.row || '—'}.`
        : 'ВНИМАНИЕ: в таблицу не записалось, заявка только здесь.';

    await send(
      OWNER,
      `<b>Новая заявка</b>\nКлиентка: ${esc(who(msg.from))}\nТелефон: ${esc(phone)}\nУслуга: ${esc(svc ? svc.name : picked[1])}${svc ? ` (${esc(svc.price)})` : ''}\nПожелания: ${esc(text)}\nВремя заявки: ${esc(nowMoscow())}\n\nID: ${chatId}\n<i>${sheetNote}</i>\n<i>Ответьте на это сообщение, и ответ уйдёт клиентке.</i>`
    );
    await send(chatId, 'Заявка передана мастеру. Екатерина свяжется с вами и подтвердит время. Спасибо!');
    return;
  }

  // Free-form question: forward to owner.
  await send(
    OWNER,
    `<b>Вопрос от клиентки</b>\n${esc(who(msg.from))}\n\n${esc(text)}\n\nID: ${chatId}\n<i>Ответьте на это сообщение, и ответ уйдёт клиентке.</i>`
  );
  await send(chatId, 'Передала мастеру, ответим здесь же. А записаться можно через меню: /start');
}

async function onNonText(msg) {
  const chatId = msg.chat.id;
  if (msg.contact && msg.contact.phone_number) {
    await send(chatId, 'Номер получила. Теперь напишите текстом: имя и удобные дату и время.');
    return;
  }
  await send(
    chatId,
    'Напишите, пожалуйста, текстом: имя, телефон и удобные дата и время.\nНапример: «Анна, +7 900 000-00-00, суббота после 12».'
  );
}

async function onOwnerMessage(msg) {
  const replied = msg.reply_to_message && msg.reply_to_message.text;
  const m = replied && /ID: (\d+)/.exec(replied);
  if (m && msg.text) {
    await send(m[1], esc(msg.text));
    await send(OWNER, 'Отправлено.');
    return;
  }
  if (msg.text === '/start') {
    await send(OWNER, 'Вы получаете заявки Lablook. Чтобы ответить клиентке, отвечайте (reply) на её сообщение.');
  }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(200).send('ok');
  if (!TOKEN || !OWNER) return res.status(500).send('not configured');
  if (SECRET && req.headers['x-telegram-bot-api-secret-token'] !== SECRET) {
    return res.status(401).send('forbidden');
  }

  try {
    const u = req.body || {};
    if (u.callback_query) {
      await onCallback(u.callback_query);
    } else if (u.message && u.message.chat.type === 'private') {
      const msg = u.message;
      const chatId = String(msg.chat.id);
      if (chatId === OWNER) {
        await onOwnerMessage(msg);
      } else if ((msg.text || '').startsWith('/start')) {
        await showMenu(msg.chat.id);
      } else if (msg.text) {
        await onClientMessage(msg);
      } else {
        await onNonText(msg);
      }
    }
  } catch (e) {
    console.error('bot error', e && e.message);
  }
  // Always 200 so Telegram does not retry the same update.
  return res.status(200).send('ok');
};
