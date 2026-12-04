// Lablook booking bot: Vercel serverless webhook for Telegram with AI conversational assistant.
// Env vars (set in Vercel, never in code):
//   TELEGRAM_BOT_TOKEN  token from @BotFather
//   OWNER_CHAT_ID       numeric Telegram id of the person who receives leads
//   GROUP_CHAT_ID       (optional) numeric Telegram id of the internal staff group
//   WEBHOOK_SECRET      random string, same value as secret_token in setWebhook
//   LEADS_SHEET_URL     Google Apps Script web app URL (stores leads & dialog memory)
//   AI_API_KEY          (optional) Groq (gsk_...), OpenAI (sk-...), DeepSeek, or OpenRouter key
//   AI_BASE_URL         (optional) custom OpenAI-compatible base URL
//   AI_MODEL            (optional) custom model id

const SERVICES = [
  { id: 'cl', name: 'Классическое наращивание', price: '3 500 ₽', desc: 'одна ресница на одну, естественный эффект, ~1.5–2 часа' },
  { id: '15', name: '1.5D', price: '3 800 ₽', desc: 'лёгкий объём с мягкой густотой, ~2 часа' },
  { id: '2d', name: '2D', price: '4 000 ₽', desc: 'заметная густота и выразительный взгляд, ~2–2.5 часа' },
  { id: '25', name: '2.5D', price: '4 500 ₽', desc: 'насыщенный объём, ~2.5 часа' },
  { id: '3d', name: '3D', price: '5 000 ₽', desc: 'максимальная пушистость, ~2.5–3 часа' },
  { id: 'lm', name: 'Ламинирование бровей', price: '3 000 ₽', desc: 'укладка, форма и уход, ~1 час' },
  { id: 'br', name: 'Коррекция и окрашивание бровей', price: '1 800 ₽', desc: 'форма и стойкое окрашивание, ~45 мин' },
  { id: 'rm', name: 'Снятие наращенных ресниц', price: '500 ₽', desc: 'бережное снятие без последующего наращивания, ~20–30 мин' },
];

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER = String(process.env.OWNER_CHAT_ID || '');
const GROUP = String(process.env.GROUP_CHAT_ID || '');
const SECRET = process.env.WEBHOOK_SECRET || '';
const SHEET_URL = process.env.LEADS_SHEET_URL || '';
const AI_KEY = (process.env.AI_API_KEY || '').trim();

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

// Leads go to the team group when it is configured, otherwise to the owner's DM.
const notify = (text, extra = {}) => send(GROUP || OWNER, text, extra);

function servicesKeyboard() {
  return {
    inline_keyboard: [
      ...SERVICES.map((s) => [{ text: `${s.name} — ${s.price}`, callback_data: `s:${s.id}` }]),
      [{ text: '✨ Не знаю, помогите подобрать', callback_data: 'quiz:start' }],
      [{ text: '📍 Адрес и как добраться', callback_data: 'info:addr' }],
    ],
  };
}

function contactReplyKeyboard() {
  return {
    keyboard: [[{ text: '📱 Отправить мой номер телефона', request_contact: true }]],
    resize_keyboard: true,
    one_time_keyboard: true,
  };
}

function who(user) {
  const name = [user && user.first_name, user && user.last_name].filter(Boolean).join(' ') || 'Без имени';
  const nick = user && user.username ? ` (@${user.username})` : '';
  return `${name}${nick}`;
}

function nowMoscow() {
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
  const s = String(text || '');
  const full = s.match(/(?:\+7|8)[\s\-()]*\d{3}[\s\-()]*\d{3}[\s\-()]*\d{2}[\s\-()]*\d{2}/);
  if (full) return full[0].trim();
  const bare = s.match(/\b9\d{2}[\s\-()]*\d{3}[\s\-()]*\d{2}[\s\-()]*\d{2}\b/);
  return bare ? `+7 ${bare[0].trim()}` : '';
}

// ---- Google Apps Script bridge: leads + lightweight per-chat memory ----
async function sheetCall(payload) {
  if (!SHEET_URL) return null;
  try {
    const r = await fetch(SHEET_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!r.ok) throw new Error(`status ${r.status}`);
    return await r.json().catch(() => ({}));
  } catch (e) {
    console.error('sheet error', e && e.message);
    return null;
  }
}

async function saveLead(row) {
  if (!SHEET_URL) {
    console.warn('LEADS_SHEET_URL is not set, lead saved only in Telegram');
    return { status: 'no-sheet', row: null };
  }
  const body = await sheetCall({ action: 'lead', row });
  if (!body) return { status: 'error', row: null };
  return { status: 'ok', row: body.row || null };
}

async function getSession(chatId) {
  const res = await sheetCall({ action: 'session_get', chatId: String(chatId) });
  if (res && res.session && typeof res.session === 'object') return res.session;
  return { service: '', time: '', phone: '', name: '', history: [] };
}

async function saveSession(chatId, session) {
  await sheetCall({ action: 'session_set', chatId: String(chatId), session });
}

// ---- AI provider auto-detection (Groq / OpenAI / DeepSeek / ProxyAPI / OpenRouter) ----
function resolveAiEndpoint() {
  if (!AI_KEY) return null;
  if (process.env.AI_BASE_URL) {
    return {
      url: `${process.env.AI_BASE_URL.replace(/\/$/, '')}/chat/completions`,
      model: process.env.AI_MODEL || 'gpt-4o-mini',
    };
  }
  if (AI_KEY.startsWith('gsk_')) {
    return {
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: process.env.AI_MODEL || 'llama-3.3-70b-versatile',
    };
  }
  if (AI_KEY.startsWith('sk-or-')) {
    return {
      url: 'https://openrouter.ai/api/v1/chat/completions',
      model: process.env.AI_MODEL || 'openai/gpt-4o-mini',
    };
  }
  return {
    url: 'https://api.openai.com/v1/chat/completions',
    model: process.env.AI_MODEL || 'gpt-4o-mini',
  };
}

const SYSTEM_PROMPT = `Ты — вежливый, тёплый и лаконичный администратор студии наращивания ресниц и оформления бровей Lablook в Москве.
Твоя задача: по-человечески отвечать на вопросы клиентки, помогать с выбором услуги и мягко доводить до записи.

ФАКТЫ О СТУДИИ (не выдумывай ничего сверх этого):
- Мастер: Екатерина, 9 лет опыта, призёр международного конкурса Lash Fest (Санкт-Петербург), мастер-технолог с правом преподавания.
- Атмосфера: уютный чистый кабинет, ортопедическая кушетка, без боли и жжения, многие клиентки спят во время процедуры. Носка 4–6 недель.
- Адрес: Москва, Шарикоподшипниковская улица, 22 (пешком от м. Дубровка или Волгоградский проспект). Телефон: +7 926 576-69-92. Приём по предварительной записи.
- Услуги и цены:
  • Классическое наращивание (1 на 1, естественный эффект, ~1.5–2 ч) — 3 500 ₽
  • 1.5D (лёгкий объём, ~2 ч) — 3 800 ₽
  • 2D (выразительная густота, ~2–2.5 ч) — 4 000 ₽
  • 2.5D (насыщенный объём, ~2.5 ч) — 4 500 ₽
  • 3D (максимальная пушистость, ~2.5–3 ч) — 5 000 ₽
  • Ламинирование бровей (~1 ч) — 3 000 ₽
  • Коррекция и окрашивание бровей (~45 мин) — 1 800 ₽
  • Снятие наращенных ресниц без последующего наращивания — 500 ₽
- Эффекты: натуральный, лисий, кукольный, беличий, лучики / аниме, мокрый эффект — подбираем под разрез глаз на месте перед процедурой, доплаты за эффект нет.

ПРАВИЛА ОБЩЕНИЯ:
1. Пиши коротко: 2–4 предложения, без канцелярита и навязчивости, на «вы».
2. Для записи нам нужны 3 вещи: УСЛУГА, УДОБНЫЕ ДЕНЬ/ВРЕМЯ и ТЕЛЕФОН клиентки. Спрашивай по одному шагу, не требуй всё одной анкетой.
3. Точное расписание окошек подтверждает мастер Екатерина лично, поэтому не обещай конкретный час как 100% свободный — говори, что передашь пожелание Екатерине и она подтвердит окошко.
4. Отвечай СТРОГО в JSON формате без markdown-обёртки:
{
  "reply": "текст ответа клиентке (можно использовать теги <b> и <i>)",
  "service": "название выбранной услуги или пустая строка",
  "time": "желаемая дата/время, если клиентка их назвала, или пустая строка",
  "phone": "номер телефона, если клиентка его назвала, или пустая строка",
  "ready_to_book": true или false (true ТОЛЬКО когда уже известны телефон И хотя бы услуга или время),
  "need_human": true или false (true если клиентка просит позвать мастера, сложный вопрос или жалоба)
}`;

async function askAi(session, userText, userName) {
  const ep = resolveAiEndpoint();
  if (!ep) return null;

  const stateHint = `Известно о клиентке (${userName}): услуга="${session.service || ''}", время="${session.time || ''}", телефон="${session.phone || ''}".`;
  const history = Array.isArray(session.history) ? session.history.slice(-8) : [];

  try {
    const r = await fetch(ep.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${AI_KEY}`,
      },
      body: JSON.stringify({
        model: ep.model,
        temperature: 0.4,
        max_tokens: 450,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: `${SYSTEM_PROMPT}\n\n${stateHint}` },
          ...history,
          { role: 'user', content: userText },
        ],
      }),
    });
    if (!r.ok) throw new Error(`AI status ${r.status}`);
    const data = await r.json();
    const raw = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    console.error('ai error', e && e.message);
    return null;
  }
}

// ---- Rule-based smart fallback (works with 0 keys or if AI is unreachable) ----
function detectServiceInText(text) {
  const t = text.toLowerCase();
  if (/классик/.test(t)) return SERVICES[0];
  if (/1[.,]5\s*d|полтора/.test(t)) return SERVICES[1];
  if (/2[.,]5\s*d/.test(t)) return SERVICES[3];
  if (/2\s*d|два\s*д|двойн/.test(t)) return SERVICES[2];
  if (/3\s*d|три\s*д|тройн/.test(t)) return SERVICES[4];
  if (/ламинир/.test(t)) return SERVICES[5];
  if (/бров|окраш|коррекц/.test(t)) return SERVICES[6];
  if (/снят|сним/.test(t)) return SERVICES[7];
  return null;
}

function detectTimeInText(text) {
  const t = text.toLowerCase();
  if (/(завтра|сегодня|послезавтра|понед|вторн|сред|четв|пятн|субб|воскр|выходн|утр|вечер|днём|днем|после\s*\d|\b\d{1,2}[.:]\d{2}\b|\b\d{1,2}\s*(числ|дек|янв|фев|мар|апр|мая|июн|июл|авг|сен|окт|ноя))/.test(t)) {
    return text.trim();
  }
  return '';
}

function smartFallbackReply(session, text) {
  const t = text.toLowerCase();

  if (/(сколько\s+стоит|цен[аы]|прайс|стоимост)/.test(t)) {
    const list = SERVICES.map((s) => `• ${s.name} — <b>${s.price}</b>`).join('\n');
    return {
      reply: `Актуальный прайс студии <b>Lablook</b>:\n\n${list}\n\nПодбор изгиба и эффекта (натуральный, лисий, кукольный, лучики) входит в стоимость. На какую процедуру хотите записаться?`,
      showMenu: true,
    };
  }

  if (/(где\s+наход|адрес|метро|как\s+дойт|как\s+доех|парковк|локац)/.test(t)) {
    return {
      reply:
        'Мы находимся по адресу: <b>Москва, Шарикоподшипниковская улица, 22</b> (удобно пешком от м. Дубровка или Волгоградский проспект).\n\nПриём по предварительной записи. Перед визитом пришлём подробную схему входа и парковки. Записать вас?',
    };
  }

  if (/(сколько\s+по\s+врем|сколько\s+длит|долго\s+ли|по\s+времени)/.test(t)) {
    return {
      reply:
        'По времени процедура занимает:\n• Классика и 1.5D — около 1.5–2 часов\n• 2D–3D — 2–2.5 часа\n• Ламинирование или оформление бровей — 45–60 минут\n\nКушетка мягкая и удобная, многие клиентки засыпают. Какой объём вам ближе?',
    };
  }

  if (/(больно|аллерг|чувствит|глаза\s+слез|щипл)/.test(t)) {
    return {
      reply:
        'Процедура проходит совершенно безболезненно — без жжения и слёз. Екатерина работает аккуратно с отступом от века, опыт 9 лет. Если глаза чувствительные, предупредите — подберём максимально щадящие материалы.',
    };
  }

  if (/(сколько\s+нос|долго\s+держ|срок\s+носк|гарант)/.test(t)) {
    return {
      reply:
        'Ресницы носятся <b>4–6 недель</b> и отрастают плавно, без проплешин. После процедуры Екатерина даст щёточку и расскажет, как ухаживать.',
    };
  }

  if (/(не\s+знаю|помог\w+\s+выбр|какой\s+объем|какой\s+эффект|что\s+выбрать|посовет)/.test(t)) {
    return {
      reply:
        'С удовольствием подскажу! Скажите, какой результат вам ближе:\n\n1️⃣ <b>Естественный</b> — как свои, только гуще и темнее (Классика 3 500 ₽ или 1.5D 3 800 ₽)\n2️⃣ <b>Выразительный</b> — заметная густота без перегруза, самый популярный выбор (2D — 4 000 ₽)\n3️⃣ <b>Яркий пушистый объём</b> (2.5D — 4 500 ₽ или 3D — 5 000 ₽)\n\nА изгиб и эффект (лисий, натуральный, кукольный, аниме) Екатерина подберёт под форму ваших глаз перед процедурой.',
    };
  }

  // Step-by-step booking progression
  if (session.service && !session.time && !session.phone) {
    return {
      reply: `Отлично, записала услугу: <b>${esc(session.service)}</b>.\n\nВ какой день и время вам было бы удобно прийти? (Например: «в субботу после 14:00» или «завтра вечером»)`,
    };
  }

  if (session.service && session.time && !session.phone) {
    return {
      reply: `Поняла, ориентируемся на: <b>${esc(session.time)}</b>.\n\nОставьте, пожалуйста, ваш номер телефона (можно нажать кнопку <b>«📱 Отправить мой номер телефона»</b> внизу экрана или написать цифрами), и Екатерина подтвердит окошко.`,
      askContact: true,
    };
  }

  if (!session.service && session.time && !session.phone) {
    return {
      reply: `Записала пожелание по времени (${esc(session.time)}). А какую услугу выбираете? Можно нажать на кнопку ниже или написать словами.`,
      showMenu: true,
    };
  }

  return null;
}

async function finalizeBooking(msg, session, extraWish) {
  const chatId = msg.chat.id;
  const svcObj = SERVICES.find((s) => s.name === session.service);
  const serviceName = session.service || 'Консультация / подбор на месте';
  const servicePrice = svcObj ? svcObj.price : '';
  const wishes = [session.time, extraWish].filter(Boolean).join(' | ');

  const saved = await saveLead([
    nowMoscow(),
    who(msg.from),
    session.phone,
    serviceName,
    servicePrice,
    wishes || 'через диалог с ботом',
    msg.from && msg.from.username ? `@${msg.from.username}` : '',
    String(chatId),
  ]);

  const sheetNote =
    saved.status === 'ok'
      ? `Запись в таблицу: строка ${saved.row || '—'}.`
      : 'ВНИМАНИЕ: в таблицу не записалось, заявка только здесь.';

  await notify(
    `<b>Новая заявка</b>\nКлиентка: ${esc(who(msg.from))}\nТелефон: ${esc(session.phone)}\nУслуга: ${esc(serviceName)}${servicePrice ? ` (${esc(servicePrice)})` : ''}\nПожелания: ${esc(wishes || '—')}\nВремя заявки: ${esc(nowMoscow())}\n\nID: ${chatId}\n<i>${sheetNote}</i>\n<i>Ответьте на это сообщение, и ответ уйдёт клиентке.</i>`
  );

  // Clear booking draft but keep history
  session.service = '';
  session.time = '';
  await saveSession(chatId, session);
}

async function showMenu(chatId) {
  await send(
    chatId,
    'Здравствуйте! Я помощник студии ресниц и бровей <b>Lablook</b> (мастер Екатерина).\n\nМожете выбрать услугу кнопкой ниже или просто написать вопрос в свободной форме — я подскажу по ценам, эффектам, адресу и помогу записаться.',
    { reply_markup: servicesKeyboard() }
  );
}

async function onCallback(cb) {
  const chatId = cb.message.chat.id;
  await tg('answerCallbackQuery', { callback_query_id: cb.id });
  const data = cb.data || '';

  if (data === 'info:addr') {
    await send(
      chatId,
      '📍 <b>Адрес студии Lablook:</b>\nМосква, Шарикоподшипниковская улица, 22 (рядом м. Дубровка и Волгоградский проспект).\nТелефон: +7 926 576-69-92\n\nПриём по предварительной записи. На какую процедуру и день подобрать окошко?'
    );
    return;
  }

  if (data === 'quiz:start') {
    await send(
      chatId,
      'Давайте подберём! Какой эффект вам хочется получить?',
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🌿 Естественный (как свои, но выразительнее)', callback_data: 'quiz:nat' }],
            [{ text: '✨ Заметная густота (золотая середина)', callback_data: 'quiz:mid' }],
            [{ text: '🔥 Яркий пушистый объём', callback_data: 'quiz:max' }],
            [{ text: '🤍 Оформление / ламинирование бровей', callback_data: 'quiz:brows' }],
          ],
        },
      }
    );
    return;
  }

  if (data === 'quiz:all') {
    await showMenu(chatId);
    return;
  }

  if (data.startsWith('quiz:')) {
    const kind = data.split(':')[1];
    let buttons = [];
    let text = '';
    if (kind === 'nat') {
      text = 'Для естественного, но заметного взгляда лучше всего подходит <b>Классика (3 500 ₽)</b> или <b>1.5D (3 800 ₽)</b> — реснички выглядят как свои, только гуще и без туши.';
      buttons = [
        [{ text: '✅ Выбрать: Классическое (3 500 ₽)', callback_data: 's:cl' }],
        [{ text: '✅ Выбрать: 1.5D (3 800 ₽)', callback_data: 's:15' }],
      ];
    } else if (kind === 'mid') {
      text = 'Самый любимый объём наших клиенток — <b>2D (4 000 ₽)</b>. Взгляд становится выразительным, но ресницы остаются лёгкими и мягкими.';
      buttons = [
        [{ text: '✅ Выбрать: 2D (4 000 ₽)', callback_data: 's:2d' }],
      ];
    } else if (kind === 'max') {
      text = 'Для яркого, пушистого эффекта рекомендуем <b>2.5D (4 500 ₽)</b> или <b>3D (5 000 ₽)</b>. Точный изгиб (лисий, кукольный, лучики) Екатерина подберёт перед процедурой.';
      buttons = [
        [{ text: '✅ Выбрать: 2.5D (4 500 ₽)', callback_data: 's:25' }],
        [{ text: '✅ Выбрать: 3D (5 000 ₽)', callback_data: 's:3d' }],
      ];
    } else if (kind === 'brows') {
      text = 'Для бровей у нас есть <b>Ламинирование (3 000 ₽)</b> — долговременная укладка + уход, и <b>Коррекция с окрашиванием (1 800 ₽)</b>.';
      buttons = [
        [{ text: '✅ Выбрать: Ламинирование бровей (3 000 ₽)', callback_data: 's:lm' }],
        [{ text: '✅ Выбрать: Коррекция и окрашивание (1 800 ₽)', callback_data: 's:br' }],
      ];
    }
    await send(chatId, `${text}\n\nВыберите подходящий вариант или напишите удобный день:`, {
      reply_markup: {
        inline_keyboard: [
          ...buttons,
          [{ text: '← Посмотреть все услуги', callback_data: 'quiz:all' }],
        ],
      },
    });
    return;
  }

  const m = /^s:(\w+)$/.exec(data);
  const svc = m && SERVICES.find((s) => s.id === m[1]);
  if (!svc) return;

  const session = await getSession(chatId);
  session.service = svc.name;
  session.history = (session.history || []).slice(-6).concat([
    { role: 'user', content: `Выбираю услугу: ${svc.name} (${svc.price})` },
  ]);
  await saveSession(chatId, session);

  await send(
    chatId,
    `Вы выбрали: <b>${esc(svc.name)}</b> (${esc(svc.price)}).\n\nНапишите, в какой день и время вам удобно прийти (например: «в субботу после 12» или «завтра вечером»), или сразу оставьте телефон — кнопка <b>«📱 Отправить мой номер телефона»</b> появилась внизу.`,
    { reply_markup: contactReplyKeyboard() }
  );
}

async function onClientMessage(msg) {
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();
  const phoneInMsg = findPhone(text);

  // Load current session memory
  const session = await getSession(chatId);
  if (phoneInMsg) session.phone = phoneInMsg;

  const detectedSvc = detectServiceInText(text);
  if (detectedSvc) session.service = detectedSvc.name;

  const detectedTime = detectTimeInText(text);
  if (detectedTime) session.time = detectedTime;

  // Legacy reply compatibility ("Вы выбрали: ...")
  const replied = msg.reply_to_message && msg.reply_to_message.text;
  const picked = replied && /^Вы выбрали: (.+?) \(/.exec(replied);
  if (picked && !session.service) {
    session.service = picked[1];
  }

  // 1) Try AI assistant if API key is configured
  const ai = await askAi(session, text, who(msg.from));
  if (ai && ai.reply) {
    if (ai.service) session.service = ai.service;
    if (ai.time) session.time = ai.time;
    if (ai.phone && findPhone(ai.phone)) session.phone = findPhone(ai.phone);

    session.history = (session.history || []).slice(-6).concat([
      { role: 'user', content: text },
      { role: 'assistant', content: ai.reply },
    ]);

    const hasBookingData = Boolean(session.phone && (session.service || session.time || ai.ready_to_book));
    if (hasBookingData) {
      await finalizeBooking(msg, session, text);
      await send(chatId, ai.reply, { reply_markup: { remove_keyboard: true } });
      return;
    }

    await saveSession(chatId, session);

    const needPhoneNow = Boolean(session.service && session.time && !session.phone);
    await send(
      chatId,
      ai.reply,
      needPhoneNow ? { reply_markup: contactReplyKeyboard() } : {}
    );

    if (ai.need_human) {
      await notify(
        `<b>Вопрос от клиентки (ИИ просит подключиться)</b>\n${esc(who(msg.from))}\n\nСообщение: ${esc(text)}\nОтвет бота: <i>${esc(ai.reply)}</i>\n\nID: ${chatId}\n<i>Ответьте на это сообщение, и ответ уйдёт клиентке.</i>`
      );
    }
    return;
  }

  // 2) If we already have phone + (service or time or legacy reply), complete booking immediately
  if (session.phone && (session.service || session.time || picked)) {
    await finalizeBooking(msg, session, text);
    await send(
      chatId,
      'Спасибо! Передала заявку Екатерине — она свяжется с вами и подтвердит точное время визита.',
      { reply_markup: { remove_keyboard: true } }
    );
    return;
  }

  // 3) If client gave a phone first, ask what service & time they want
  if (phoneInMsg && !session.service && !session.time) {
    await saveSession(chatId, session);
    await send(
      chatId,
      'Номер записала, спасибо! Подскажите, на какую процедуру и в какой день/время хотите записаться?',
      { reply_markup: servicesKeyboard() }
    );
    return;
  }

  // 4) Rule-based smart dialogue & FAQ
  const smart = smartFallbackReply(session, text);
  if (smart) {
    await saveSession(chatId, session);
    const extra = smart.showMenu
      ? { reply_markup: servicesKeyboard() }
      : smart.askContact
      ? { reply_markup: contactReplyKeyboard() }
      : {};
    await send(chatId, smart.reply, extra);
    return;
  }

  // 5) Unknown free-form question -> forward to owner/group
  await saveSession(chatId, session);
  await notify(
    `<b>Вопрос от клиентки</b>\n${esc(who(msg.from))}\n\n${esc(text)}\n\nID: ${chatId}\n<i>Ответьте на это сообщение, и ответ уйдёт клиентке.</i>`
  );
  await send(
    chatId,
    'Передала ваш вопрос мастеру Екатерине — ответим здесь же в ближайшее время. Если хотите посмотреть услуги и цены, нажмите /start'
  );
}

async function onNonText(msg) {
  const chatId = msg.chat.id;
  if (msg.contact && msg.contact.phone_number) {
    const session = await getSession(chatId);
    session.phone = msg.contact.phone_number;

    if (session.service || session.time) {
      await finalizeBooking(msg, session, 'Контакт отправлен кнопкой');
      await send(
        chatId,
        'Номер получила и передала заявку Екатерине! Она свяжется с вами и подтвердит время. Спасибо!',
        { reply_markup: { remove_keyboard: true } }
      );
      return;
    }

    await saveSession(chatId, session);
    await send(
      chatId,
      'Номер получила! Теперь выберите услугу или напишите, в какой день и время вам удобно прийти:',
      { reply_markup: servicesKeyboard() }
    );
    return;
  }

  await send(
    chatId,
    'Я понимаю текстовые сообщения и кнопку отправки номера. Напишите ваш вопрос или выберите услугу через /start'
  );
}

async function onOwnerMessage(msg, where) {
  const back = where || GROUP || OWNER;
  const replied = msg.reply_to_message && msg.reply_to_message.text;
  const m = replied && /ID: (\d+)/.exec(replied);
  if (m && msg.text) {
    await send(m[1], esc(msg.text));
    await send(back, 'Отправлено.');
    return;
  }
  if (msg.text === '/start') {
    await send(back, 'Вы получаете заявки Lablook. Чтобы ответить клиентке, отвечайте (reply) на её сообщение.');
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
    } else if (u.message) {
      const msg = u.message;
      const chatId = String(msg.chat.id);
      const text = msg.text || '';

      if (/^\/id(@\w+)?$/i.test(text.trim())) {
        await send(chatId, `chat id: <code>${chatId}</code>\ntype: ${msg.chat.type}`);
      } else if (msg.chat.type === 'private') {
        const replied = msg.reply_to_message && msg.reply_to_message.text;
        const isOwnerReplyToLead = chatId === OWNER && replied && /ID: (\d+)/.test(replied);

        if (isOwnerReplyToLead) {
          await onOwnerMessage(msg, chatId);
        } else if (text.startsWith('/start')) {
          await showMenu(msg.chat.id);
        } else if (text) {
          await onClientMessage(msg);
        } else {
          await onNonText(msg);
        }
      } else if (GROUP && chatId === GROUP) {
        await onOwnerMessage(msg, chatId);
      }
    }
  } catch (e) {
    console.error('bot error', e && e.message);
  }
  return res.status(200).send('ok');
};
