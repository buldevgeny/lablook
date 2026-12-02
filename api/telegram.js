// Lablook booking bot: Vercel serverless webhook for Telegram.
// Env vars (set in Vercel, never in code):
//   TELEGRAM_BOT_TOKEN  token from @BotFather
//   OWNER_CHAT_ID       numeric Telegram id of the person who receives leads
//   WEBHOOK_SECRET      random string, same value as secret_token in setWebhook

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
    await send(
      OWNER,
      `<b>Новая заявка</b>\nКлиентка: ${esc(who(msg.from))}\nУслуга: ${esc(picked[1])}${svc ? ` (${esc(svc.price)})` : ''}\nСообщение: ${esc(text)}\n\nID: ${chatId}\n<i>Ответьте на это сообщение, и ответ уйдёт клиентке.</i>`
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
      }
    }
  } catch (e) {
    console.error('bot error', e && e.message);
  }
  // Always 200 so Telegram does not retry the same update.
  return res.status(200).send('ok');
};
