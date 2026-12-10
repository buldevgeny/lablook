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
//   STT_MODEL           (optional) speech-to-text model for voice messages
//                       (default: whisper-large-v3-turbo on Groq, whisper-1 on OpenAI)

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

// "вторник, 8 декабря 2026" for offsetDays from today, Moscow time.
function moscowDayLong(offsetDays) {
  const raw = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(Date.now() + (offsetDays || 0) * 86400000));
  return raw.replace(/\s*г\.?$/, '').replace(/\s+/g, ' ').trim();
}

function moscowDayShort(offsetDays) {
  const parts = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(new Date(Date.now() + (offsetDays || 0) * 86400000));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.day}.${p.month}.${p.year}`;
}

// Dates are computed here, never by the model: "завтра" for an LLM is a coin flip.
function dateHint() {
  return [
    'СЕГОДНЯ (Москва): ' + moscowDayLong(0) + ' (' + moscowDayShort(0) + ').',
    'ЗАВТРА: ' + moscowDayLong(1) + ' (' + moscowDayShort(1) + ').',
    'ПОСЛЕЗАВТРА: ' + moscowDayLong(2) + ' (' + moscowDayShort(2) + ').',
    'Дни недели бери только отсюда. Если клиентка говорит «завтра» — это ' +
      moscowDayLong(1) + ', а не любой другой день. Никогда не называй день недели, которого нет в этом блоке.',
    'Как называть дату: выбери ОДНУ форму — либо «завтра в 15:00», либо «среда, 9 декабря в 15:00». ' +
      'Не смешивай их: «завтра, 9 декабря 2026 в 15:00» — ошибка, так писать нельзя. Год не указывай, если он текущий.',
  ].join('\n');
}

// "79670866658" / "8 967 086-66-58" / "9670866658" -> "+7 967 086-66-58".
function normPhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  let n = d;
  if (n.length === 11 && (n[0] === '7' || n[0] === '8')) n = n.slice(1);
  if (n.length === 10) {
    return `+7 ${n.slice(0, 3)} ${n.slice(3, 6)}-${n.slice(6, 8)}-${n.slice(8)}`;
  }
  return String(raw || '').trim();
}

// Text without the phone number and stray separators — what belongs in the sheet.
function stripPhone(text) {
  return String(text || '')
    .replace(/(?:\+7|8|7)?[\s\-()]*9\d{2}[\s\-()]*\d{3}[\s\-()]*\d{2}[\s\-()]*\d{2}/g, ' ')
    .replace(/\b\d{10,11}\b/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/[,\-;:\s]+$/, '')
    .trim();
}

function findPhone(text) {
  const s = String(text || '');
  const full = s.match(/(?:\+7|8|7)[\s\-()]*9\d{2}[\s\-()]*\d{3}[\s\-()]*\d{2}[\s\-()]*\d{2}/);
  if (full) return normPhone(full[0]);
  const any11 = s.match(/(?:\+7|8)[\s\-()]*\d{3}[\s\-()]*\d{3}[\s\-()]*\d{2}[\s\-()]*\d{2}/);
  if (any11) return normPhone(any11[0]);
  const bare = s.match(/\b9\d{2}[\s\-()]*\d{3}[\s\-()]*\d{2}[\s\-()]*\d{2}\b/);
  return bare ? normPhone(bare[0]) : '';
}

// ---- Google Apps Script bridge: leads + lightweight per-chat memory ----
const memSessions = new Map();

async function sheetCall(payload) {
  if (!SHEET_URL) return null;
  try {
    const r = await fetch(SHEET_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await r.text().catch(() => '');
    if (!r.ok) {
      console.error('sheet status error', r.status, text.slice(0, 160));
      return { ok: false, error: `HTTP ${r.status}: ${text.slice(0, 120)}` };
    }
    try {
      return JSON.parse(text);
    } catch (_) {
      console.error('sheet answered non-json', text.slice(0, 160));
      return { ok: false, error: `ответ не JSON: ${text.slice(0, 120)}` };
    }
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
  if (!body) return { status: 'error', row: null, error: 'таблица не ответила' };
  if (body.ok === false) return { status: 'error', row: null, error: body.error || 'отказ таблицы' };
  // Without a row number the append did not really happen.
  if (!body.row) return { status: 'error', row: null, error: 'таблица не вернула номер строки' };
  return { status: 'ok', row: body.row };
}

async function getSession(chatId) {
  const key = String(chatId);
  const local = memSessions.get(key);
  const res = await sheetCall({ action: 'session_get', chatId: key });
  if (res && res.session && typeof res.session === 'object') {
    const merged = {
      service: res.session.service || (local && local.service) || '',
      time: res.session.time || (local && local.time) || '',
      phone: res.session.phone || (local && local.phone) || '',
      name: res.session.name || (local && local.name) || '',
      history: Array.isArray(res.session.history) && res.session.history.length
        ? res.session.history
        : (local && local.history) || [],
    };
    memSessions.set(key, merged);
    return merged;
  }
  return local || { service: '', time: '', phone: '', name: '', history: [] };
}

async function saveSession(chatId, session) {
  const key = String(chatId);
  memSessions.set(key, session);
  await sheetCall({ action: 'session_set', chatId: key, session });
}

// ---- AI provider auto-detection (Groq / Gemini / OpenRouter / OpenAI / ProxyAPI) ----
const GROQ_CANDIDATES = [
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'meta-llama/llama-4-maverick-17b-128e-instruct',
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'qwen/qwen3-32b',
  'llama-3.1-8b-instant',
  'llama-3.3-70b-versatile',
];

let cachedGroqModel = '';

async function pickGroqModel() {
  if (process.env.AI_MODEL) return process.env.AI_MODEL;
  if (cachedGroqModel) return cachedGroqModel;
  try {
    const r = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { authorization: `Bearer ${AI_KEY}` },
    });
    if (r.ok) {
      const data = await r.json();
      const ids = (data.data || [])
        .map((m) => m.id)
        .filter((id) => id && !/whisper|tts|guard|embed|vision|orpheus|playai/i.test(id));
      for (const pref of GROQ_CANDIDATES) {
        if (ids.includes(pref)) {
          cachedGroqModel = pref;
          return pref;
        }
      }
      if (ids.length > 0) {
        cachedGroqModel = ids[0];
        return ids[0];
      }
    }
  } catch (_) {
    // ignore and fall back
  }
  return GROQ_CANDIDATES[0];
}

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
      model: process.env.AI_MODEL || cachedGroqModel || 'auto-groq',
      isGroq: true,
    };
  }
  if (AI_KEY.startsWith('AIza')) {
    return {
      url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      model: process.env.AI_MODEL || 'gemini-2.0-flash',
    };
  }
  if (AI_KEY.startsWith('sk-or-')) {
    return {
      url: 'https://openrouter.ai/api/v1/chat/completions',
      model: process.env.AI_MODEL || 'google/gemini-2.0-flash-001',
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
- Атмосфера: уютный чистый кабинет, ортопедическая кушетка, без боли и жжения, многие клиентки спят во время процедуры. Носка 3–4 недели, коррекция через 3 недели.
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
- Первая консультация и подбор эффекта — бесплатно.

ПРАВИЛА ОБЩЕНИЯ:
1. Пиши коротко: 2–4 предложения, без канцелярита и навязчивости, на «вы».
2. Для записи нам нужны 3 вещи: УСЛУГА, УДОБНЫЕ ДЕНЬ/ВРЕМЯ и ТЕЛЕФОН клиентки. Спрашивай по одному шагу, не требуй всё одной анкетой.
3. Точное расписание окошек подтверждает мастер Екатерина лично, поэтому не обещай конкретный час как 100% свободный — говори, что передашь пожелание Екатерине и она подтвердит окошко.
4. Даты и дни недели не выдумывай: бери их только из блока «СЕГОДНЯ» ниже. «Завтра» — это ровно тот день, что указан в блоке. Если клиентка поправляет день — согласись с поправкой и назови правильный день из блока.
   Дату называй одной формой: «завтра в 15:00» ИЛИ «среда, 9 декабря в 15:00». Никогда не дублируй: «завтра, 9 декабря 2026» — так писать нельзя. Год не пиши, он текущий.
5. Если в блоке «Известно о клиентке» телефон уже указан — НЕ проси его снова и не проси нажать кнопку номера. Вместо этого подтверди, что запись принята, и скажи, что Екатерина подтвердит окошко.
6. Отвечай СТРОГО в JSON формате без markdown-обёртки:
{
  "reply": "текст ответа клиентке (можно использовать теги <b> и <i>)",
  "service": "название выбранной услуги или пустая строка",
  "time": "желаемая дата/время, если клиентка их назвала, или пустая строка",
  "phone": "номер телефона, если клиентка его назвала, или пустая строка",
  "ready_to_book": true или false (true ТОЛЬКО когда уже известны телефон И хотя бы услуга или время),
  "need_human": true или false (true если клиентка просит позвать мастера, сложный вопрос или жалоба)
}`;

function parseAiResponse(raw) {
  if (!raw) return null;
  const cleaned = String(raw).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed.reply === 'string' && parsed.reply.trim()) {
        return parsed;
      }
    } catch (_) {
      // Fall through to plain text handling
    }
  }
  return {
    reply: cleaned,
    service: '',
    time: '',
    phone: '',
    ready_to_book: false,
    need_human: false,
  };
}

async function askAi(session, userText, userName) {
  const ep = resolveAiEndpoint();
  if (!ep) return null;

  const stateHint = session.phone
    ? `Известно о клиентке (${userName}): услуга="${session.service || ''}", время="${session.time || ''}", телефон="${session.phone}". Все данные есть, можно подтверждать передачу заявки мастеру.`
    : `Известно о клиентке (${userName}): услуга="${session.service || ''}", время="${session.time || ''}", телефон НЕ УКАЗАН. ВАЖНО: пока телефон не указан, ЗАПИСЬ НЕ ЗАВЕРШЕНА — категорически нельзя писать «записали ваш запрос» или «передадим мастеру». Если услуга и время уже известны, обязательно попроси клиентку нажать кнопку «📱 Отправить мой номер телефона» внизу или написать номер цифрами.`;
  const history = Array.isArray(session.history) ? session.history.slice(-8) : [];

  const modelsToTry = ep.isGroq && !process.env.AI_MODEL
    ? [await pickGroqModel(), ...GROQ_CANDIDATES].filter((v, i, a) => v && a.indexOf(v) === i)
    : [ep.model];

  let lastErr = '';
  for (const model of modelsToTry) {
    try {
      const r = await fetch(ep.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${AI_KEY}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.5,
          max_tokens: 450,
          messages: [
            { role: 'system', content: `${SYSTEM_PROMPT}\n\n${dateHint()}\n\n${stateHint}` },
            ...history,
            { role: 'user', content: userText },
          ],
        }),
      });
      if (!r.ok) {
        const errBody = await r.text().catch(() => '');
        lastErr = `HTTP ${r.status} (${model}): ${errBody.slice(0, 120)}`;
        console.error('ai http error', lastErr);
        // If 404/400 model not found, try the next candidate
        if (r.status === 404 || r.status === 400) continue;
        return { _error: lastErr };
      }
      const data = await r.json();
      const raw = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      const parsed = parseAiResponse(raw);
      if (parsed) {
        cachedGroqModel = model;
        parsed._model = model;
        return parsed;
      }
    } catch (e) {
      lastErr = e && e.message ? e.message : 'unknown error';
      console.error('ai error', lastErr);
    }
  }
  return { _error: lastErr || 'no working model found' };
}

// ---- Rule-based smart fallback (works with 0 keys or if AI is unreachable) ----
function detectServiceInText(text) {
  const t = text.toLowerCase();
  if (/классик|один\s+к\s+одн|1\s*d/.test(t)) return SERVICES[0];
  if (/1[.,]5\s*d|полтора|полуторн/.test(t)) return SERVICES[1];
  if (/2[.,]5\s*d|два\s+с\s+полов/.test(t)) return SERVICES[3];
  if (/2\s*d|два\s*д|двойн/.test(t)) return SERVICES[2];
  if (/3\s*d|три\s*д|тройн/.test(t)) return SERVICES[4];
  if (/ламинир/.test(t)) return SERVICES[5];
  if (/коррекц|окраш/.test(t)) return SERVICES[6];
  if (/снят|сним/.test(t) && !/наращ|сдела|нов/.test(t)) return SERVICES[7];
  return null;
}

function pad2_(n) {
  return (n < 10 ? '0' : '') + n;
}

// Pull the wish out of a whole sentence: «Я хочу записаться на субботу на 2Д на
// 14.00» -> «в субботу в 14:00». Returns '' when nothing date-like is present.
// NB: JS \b is ASCII-only, so Cyrillic alternatives are anchored with (^|\s).
function composeWish(text) {
  const t = stripPhone(text).toLowerCase();
  let day = '';

  const monthDay = /(^|\s)(\d{1,2})\s*(янв|фев|мар|апр|ма[йя]|июн|июл|авг|сен|окт|ноя|дек)/.exec(t);
  if (monthDay) {
    const months = {
      янв: 'января', фев: 'февраля', мар: 'марта', апр: 'апреля', ма: 'мая',
      июн: 'июня', июл: 'июля', авг: 'августа', сен: 'сентября', окт: 'октября',
      ноя: 'ноября', дек: 'декабря',
    };
    day = `${+monthDay[2]} ${months[monthDay[3].slice(0, 3)] || monthDay[3]}`;
  }

  if (!day) {
    const dayMap = [
      [/понедельник|(?:^|\s)в\s+пн(?![\p{L}])/u, 'в понедельник'],
      [/вторник/, 'во вторник'],
      [/сред[ауы]/, 'в среду'],
      [/четверг/, 'в четверг'],
      [/пятниц/, 'в пятницу'],
      [/суббот/, 'в субботу'],
      [/воскресен/, 'в воскресенье'],
      [/послезавтра/, 'послезавтра'],
      [/завтра/, 'завтра'],
      [/сегодня/, 'сегодня'],
    ];
    for (const [re, val] of dayMap) {
      if (re.test(t)) {
        day = val;
        break;
      }
    }
  }

  const WORD_HOURS = {
    один: 1, одну: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6,
    семь: 7, восемь: 8, девять: 9, десять: 10, одиннадцать: 11, двенадцать: 12,
    тринадцать: 13, четырнадцать: 14, пятнадцать: 15, шестнадцать: 16,
    семнадцать: 17, восемнадцать: 18, девятнадцать: 19, двадцать: 20,
    // «к двум», «к семи» — dative forms people actually say
    часу: 1, двум: 2, трём: 3, трем: 3, четырём: 4, четырем: 4, пяти: 5,
    шести: 6, семи: 7, восьми: 8, девяти: 9, десяти: 10, одиннадцати: 11,
    двенадцати: 12,
  };

  let time = '';
  const after = /после\s*(\d{1,2})(?:[:.](\d{2}))?/.exec(t);
  const exact = /(?:^|[^\d])(\d{1,2})[:.](\d{2})(?!\d)(?!\s*[dд])/.exec(t);
  const bare = /(?:^|[\s,])(?:в|к|на|около)\s*(\d{1,2})(?!\d|[:.]\d)/.exec(t);
  if (after) time = `после ${pad2_(+after[1])}:${after[2] || '00'}`;
  else if (exact) time = `${pad2_(+exact[1])}:${exact[2]}`;
  else if (bare) time = `${pad2_(+bare[1])}:00`;
  else {
    const numWord = /(?:^|[\s,])(?:в|к|на|около)\s+([а-яё]+)/g;
    let m;
    while ((m = numWord.exec(t)) !== null) {
      const h = WORD_HOURS[m[1]];
      if (h) {
        time = `${pad2_(h)}:00`;
        break;
      }
    }
  }

  // The studio works daytime and evening: "в семь вечера" is 19:00, and a bare
  // "к двум" means 14:00, not 02:00.
  if (/^\d{2}:\d{2}$/.test(time)) {
    const shown = +time.slice(0, 2);
    let hour = shown;
    if (/вечера|вечер/.test(t) && hour < 12) hour += 12;
    else if (!/утр/.test(t) && hour >= 1 && hour <= 8) hour += 12;
    if (hour !== shown) time = `${pad2_(hour)}${time.slice(2)}`;
  }

  let part = '';
  if (/утр/.test(t)) part = 'утром';
  else if (/вечер/.test(t)) part = 'вечером';
  else if (/днём|днем/.test(t)) part = 'днём';

  // «в субботу 14:00» reads wrong; «в субботу в 14:00» is how people say it.
  const clock = time || part;
  const join = day && clock && !/^после/.test(clock) && !/^(утром|вечером|днём)$/.test(clock) ? `в ${clock}` : clock;
  return [day, join].filter(Boolean).join(' ');
}

function detectTimeInText(text) {
  // Drop the phone so the wish reads "завтра в 16:00", not "16 79670866658".
  const cleaned = stripPhone(text);
  const t = cleaned.toLowerCase();
  if (/(завтра|сегодня|послезавтра|понед|вторн|сред[ауы]|четв|пятн|субб|воскр|выходн|на\s+недел|утр|вечер|днём|днем|после\s*\d|к\s*\d{1,2}|\b\d{1,2}[.:]\d{2}\b|\b\d{1,2}\s*(числ|дек|янв|фев|мар|апр|мая|июн|июл|авг|сен|окт|ноя))/.test(t)) {
    return composeWish(cleaned) || cleaned;
  }
  return '';
}

function firstName(user) {
  const fn = user && user.first_name ? user.first_name.trim() : '';
  // Use first_name only if it looks like a real Cyrillic name (2..15 letters), not a nickname
  return /^[А-ЯЁа-яё]{2,15}$/.test(fn) ? fn : '';
}

function smartFallbackReply(session, text, user) {
  const t = text.toLowerCase();
  const name = firstName(user);
  const hi = name ? `${esc(name)}, з` : 'З';

  // 1) Conversational preferences ("естественно / как свои / первый раз" vs "поярче / погуще")
  if (/(естествен|натуральн|как\s+свои|не\s+ярк|первый\s+раз|никогда\s+не\s+дела)/.test(t) && !session.service) {
    return {
      reply:
        'Для нежного, естественного взгляда идеально подойдёт <b>Классика (3 500 ₽)</b> или <b>1.5D (3 800 ₽)</b> — реснички выглядят совсем как свои, только гуще и выразительнее, можно не красить тушью.\n\nКакой из этих двух вариантов запишем? Или напишите, в какой день вам удобно прийти:',
      customKeyboard: {
        inline_keyboard: [
          [{ text: '✅ Классическое — 3 500 ₽', callback_data: 's:cl' }],
          [{ text: '✅ 1.5D (лёгкий объём) — 3 800 ₽', callback_data: 's:15' }],
          [{ text: 'Посмотреть все услуги', callback_data: 'quiz:all' }],
        ],
      },
    };
  }

  if (/(погущ|поярч|пушист|объемн|объёмн|выразительн|заметн)/.test(t) && !session.service) {
    return {
      reply:
        'Если хочется выразительной густоты, чаще всего выбирают <b>2D (4 000 ₽)</b> — это золотая середина. А для максимально пушистого взгляда — <b>2.5D (4 500 ₽)</b> или <b>3D (5 000 ₽)</b>.\n\nЧто вам ближе?',
      customKeyboard: {
        inline_keyboard: [
          [{ text: '✅ 2D (выразительный) — 4 000 ₽', callback_data: 's:2d' }],
          [{ text: '✅ 2.5D (насыщенный) — 4 500 ₽', callback_data: 's:25' }],
          [{ text: '✅ 3D (пушистый) — 5 000 ₽', callback_data: 's:3d' }],
        ],
      },
    };
  }

  // 2) Effects (лисий, кукольный, лучики, аниме, мокрый, изгиб)
  if (/(лисий|кукольн|белич|лучик|аниме|мокрый|изгиб|коричнев|цветн|эффект)/.test(t)) {
    return {
      reply:
        'Любой эффект — лисий, натуральный, кукольный, беличий, «лучики/аниме» или мокрый — Екатерина подбирает прямо перед процедурой под форму ваших глаз. <b>Доплаты за эффект и изгиб нет</b>, цена зависит только от густоты (от 3 500 ₽ за классику до 5 000 ₽ за 3D).\n\nКакую густоту вы обычно носите и когда вам удобно прийти?',
      showMenu: !session.service,
    };
  }

  // 3) Removal question ("снять старые + нарастить" vs "просто снять")
  if (/(снят|сним|чужи[ех]|стары[ех])/.test(t)) {
    return {
      reply:
        'Бережное снятие ресниц занимает 15–20 минут (без жжения, специальным кремом-ремувером) и стоит <b>500 ₽</b>.\n\nВам нужно только снятие или снятие + новое наращивание?',
      showMenu: !session.service,
    };
  }

  // 4) Prices
  if (/(сколько\s+стоит|цен[аыу]|прайс|стоимост|почем|почём)/.test(t)) {
    const list = SERVICES.map((s) => `• ${s.name} — <b>${s.price}</b>`).join('\n');
    return {
      reply: `С удовольствием сориентирую по ценам студии <b>Lablook</b>:\n\n${list}\n\nПодбор эффекта и изгиба уже входит в стоимость. На какую процедуру вам присмотреть окошко?`,
      showMenu: true,
    };
  }

  // 5) Address / metro / parking
  if (/(где\s+наход|адрес|метро|как\s+дойт|как\s+доех|парковк|локац|куда\s+ехат|район)/.test(t)) {
    return {
      reply:
        'Мы находимся в уютном кабинете по адресу: <b>Москва, Шарикоподшипниковская улица, 22</b> (пешком от м. Дубровка или Волгоградский проспект).\n\nКогда запишетесь, пришлём подробный ориентир, как зайти и где парковка. На какой день вам посмотреть время?',
    };
  }

  // 6) Duration
  if (/(сколько\s+по\s+врем|сколько\s+длит|долго\s+ли|по\s+времени|занимает\s+врем)/.test(t)) {
    return {
      reply:
        'По времени процедура занимает:\n• Классика и 1.5D — около 1.5–2 часов\n• 2D–3D — 2–2.5 часа\n• Ламинирование или оформление бровей — 45–60 минут\n\nКушетка очень мягкая и удобная, многие клиентки у нас спят 😊 Какой объём вам хочется сделать?',
    };
  }

  // 7) Pain / allergy / safety
  if (/(больно|аллерг|чувствит|глаза\s+слез|щипл|беремен|линз)/.test(t)) {
    return {
      reply:
        'Процедура проходит совершенно комфортно — без жжения, склеек и слёз. Екатерина работает с правильным микро-отступом от века (опыт 9 лет). В контактных линзах приходить тоже можно.\n\nХотите записаться на процедуру?',
    };
  }

  // 8) Wear time / care
  if (/(сколько\s+нос|долго\s+держ|срок\s+носк|гарант|уход|мочит)/.test(t)) {
    return {
      reply:
        'Реснички носятся <b>3–4 недели</b>, затем коррекция (через 3 недели), отрастают плавно, без проплешин. После процедуры Екатерина подарит щёточку и расскажет, как ухаживать.\n\nПодберём удобный день для записи?',
    };
  }

  // 9) Help choosing
  if (/(не\s+знаю|помог\w+|какой\s+объем|какой\s+эффект|что\s+выбрать|посовет|подбер|консультац)/.test(t)) {
    return {
      reply:
        'Давайте подберём вместе! Скажите, какой результат вам ближе:\n\n1️⃣ <b>Естественный</b> — как свои, только гуще и темнее (Классика 3 500 ₽ или 1.5D 3 800 ₽)\n2️⃣ <b>Выразительный</b> — заметная густота без перегруза, самый популярный выбор (2D — 4 000 ₽)\n3️⃣ <b>Яркий пушистый объём</b> (2.5D — 4 500 ₽ или 3D — 5 000 ₽)\n\nМожете нажать кнопку ниже или просто написать своими словами:',
      customKeyboard: {
        inline_keyboard: [
          [{ text: '🌿 Естественный (Классика / 1.5D)', callback_data: 'quiz:nat' }],
          [{ text: '✨ Выразительный (2D)', callback_data: 'quiz:mid' }],
          [{ text: '🔥 Пушистый объём (2.5D / 3D)', callback_data: 'quiz:max' }],
          [{ text: '🤍 Брови', callback_data: 'quiz:brows' }],
        ],
      },
    };
  }

  // 10) Step-by-step booking progression when service or time is already captured
  if (session.service && !session.time && !session.phone) {
    return {
      reply: `Отлично, записала услугу: <b>${esc(session.service)}</b> ✨\n\nПодскажите, в какой день и время вам было бы удобно прийти? (Например: «в субботу после 14:00» или «завтра вечером»)`,
    };
  }

  if (session.service && session.time && !session.phone) {
    return {
      reply: `Поняла вас: <b>${esc(session.service)}</b>, по времени — <b>${esc(session.time)}</b>.\n\nОставьте, пожалуйста, ваш номер телефона (удобнее всего нажать кнопку <b>«📱 Отправить мой номер телефона»</b> внизу или просто написать цифрами), и Екатерина свяжется с вами подтвердить окошко.`,
      askContact: true,
    };
  }

  if (!session.service && session.time && !session.phone) {
    return {
      reply: `Пожелание по времени записала (<b>${esc(session.time)}</b>).\n\nУточните, пожалуйста, какую процедуру планируете сделать? Можно выбрать кнопкой или написать словами (например: «2D» или «классику»):`,
      showMenu: true,
    };
  }

  // 11) Greetings & general booking intent ("привет", "хочу записаться на ресницы", "есть окошки?")
  if (/(привет|здравствуй|добрый\s+(день|вечер|утро)|доброго|хочу\s+записат|записат\w*\s+на|хочу\s+на\s+ресниц|хочу\s+ресниц|сделать\s+ресниц|нарастит|окошк|свободн\w+\s+мест|запись)/.test(t)) {
    if (/бров/.test(t) && !/ресниц/.test(t)) {
      return {
        reply: `${hi}дравствуйте! С радостью запишем вас на бровки к Екатерине 🤍\n\nУ нас есть:\n• <b>Ламинирование бровей</b> — 3 000 ₽\n• <b>Коррекция и окрашивание</b> — 1 800 ₽\n\nЧто выбираете и в какой день вам удобно прийти?`,
        customKeyboard: {
          inline_keyboard: [
            [{ text: 'Ламинирование бровей — 3 000 ₽', callback_data: 's:lm' }],
            [{ text: 'Коррекция и окрашивание — 1 800 ₽', callback_data: 's:br' }],
          ],
        },
      };
    }

    return {
      reply: `${hi}дравствуйте! С удовольствием помогу записаться к мастеру Екатерине ✨\n\nПодскажите, какой объём ресничек вы хотите сделать (например, классику, 1.5D, 2D, 3D) и в какой день вам удобно? Если не уверены с объёмом — нажмите <b>«✨ Не знаю, помогите подобрать»</b> ниже, мы выберем за полминуты:`,
      showMenu: true,
    };
  }

  // 12) Thanks / bye
  if (/^(спасибо|благодарю|поняла|понял|хорошо|ок|окей|супер|отлично)[!.)\s]*$/i.test(t)) {
    return {
      reply: 'Всегда пожалуйста! Если появятся вопросы или захотите выбрать время — просто напишите мне 🤍',
    };
  }

  return null;
}

// The confirmation is a transactional message: keep it deterministic so the
// model cannot invent a different date, ask for the phone again, or write
// "завтра, 9 декабря 2026" twice.
function bookingConfirmText(session) {
  const svc = session.service ? `<b>${esc(session.service)}</b>` : 'запись';
  let when = String(session.time || '').trim();
  if (when) when = when.charAt(0).toLowerCase() + when.slice(1);
  const whenText = when ? ` — ${esc(when)}` : '';
  return `Записала: ${svc}${whenText}.
Мастер Екатерина подтвердит свободное окошко и напишет вам. Если что-то изменится — просто ответьте здесь.`;
}

function bookingSig(session) {
  return [session.service || '', session.time || '', session.phone || ''].join('|');
}

function alreadyBookedText(session) {
  const parts = [];
  if (session.service) parts.push(`<b>${esc(session.service)}</b>`);
  if (session.time) parts.push(`<b>${esc(session.time)}</b>`);
  return `Заявка уже принята: ${parts.join(' — ') || 'запись'}.
Телефон у меня записан, повторно присылать не нужно. Мастер Екатерина подтвердит свободное окошко и напишет вам.`;
}

async function finalizeBooking(msg, session, extraWish) {
  const chatId = msg.chat.id;
  const sig = bookingSig(session);
  const svcObj = SERVICES.find((s) => s.name === session.service);
  const serviceName = session.service || 'Консультация / подбор на месте';
  const servicePrice = svcObj ? svcObj.price : '';
  // "Пожелания" carries the wish once: the raw message is added only when it
  // says something the cleaned wish does not already contain.
  const wishTime = stripPhone(session.time);
  const extra = stripPhone(extraWish);
  // The message the client just sent is usually the wish itself, so it is added
  // only when it says something the wish does not already contain.
  const extraSame =
    !extra ||
    extra === wishTime ||
    composeWish(extra) === wishTime ||
    (wishTime && extra.toLowerCase().includes(wishTime.toLowerCase()));
  const wishes = [wishTime, extraSame ? '' : extra].filter(Boolean).join(' | ');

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
      ? `Запись в таблицу: строка ${saved.row}.`
      : `ВНИМАНИЕ: в таблицу не записалось (${saved.error || 'причина неизвестна'}), заявка только здесь.`;

  await notify(
    `<b>Новая заявка</b>\nКлиентка: ${esc(who(msg.from))}\nТелефон: ${esc(session.phone)}\nУслуга: ${esc(serviceName)}${servicePrice ? ` (${esc(servicePrice)})` : ''}\nПожелания: ${esc(wishes || '—')}\nВремя заявки: ${esc(nowMoscow())}\n\nID: ${chatId}\n<i>${sheetNote}</i>\n<i>Ответьте на это сообщение, и ответ уйдёт клиентке.</i>${
      saved.status === 'ok' ? '\n<i>Когда согласуете время визита — ответьте на это сообщение: /визит 05.12 14:00. Клиентка получит напоминание накануне в 10:00.</i>' : ''
    }`
  );

  // Clear booking draft but keep history; the signature blocks a duplicate lead
  // when the client repeats or corrects the same message.
  session.service = '';
  session.time = '';
  session.lastBooking = sig;
  await saveSession(chatId, session);
}

async function showMenu(chatId) {
  await send(
    chatId,
    'Здравствуйте! Я помощник студии ресниц и бровей <b>Lablook</b> (мастер Екатерина).\n\n🎁 Первая консультация и подбор эффекта — бесплатно.\n\nМожете выбрать услугу кнопкой ниже, написать вопрос или наговорить голосовым — я расшифрую и подскажу по ценам, эффектам, адресу, а также помогу записаться.',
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

// ---- client's answer to the visit reminder ("да" / "не смогу") ----
const REMINDER_CONFIRM =
  /^(да|да приду|да буду|да конечно|приду|буду|подтверждаю|все в силе|ок|окей|окэй|хорошо|супер|\+|👍|🤍)$/;
const REMINDER_CONFIRM_START = /^подтверждаю(?:\s|$)/;
const REMINDER_CANCEL_START =
  /^(нет|не приду|не смогу|не получится|не приеду|отмена|отменяю|отменить|перенести|перенесите|перенос|планы изменились)(?:\s|$)/;

function detectReminderAnswer(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 60) return '';
  if (/\?\s*$/.test(raw)) return ''; // a question is not an answer
  const t = raw
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[.,!;:…"«»()\-\u2013\u2014]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return '';
  if (REMINDER_CONFIRM.test(t) || (t.length <= 30 && REMINDER_CONFIRM_START.test(t))) {
    return 'confirm';
  }
  if (t.length <= 25 && REMINDER_CANCEL_START.test(t)) return 'cancel';
  return '';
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

  // 0) The client answers the reminder ("да" / "нет") — record it before any AI talk.
  //    A sheet lookup guards the text: without an upcoming visit the dialog goes on normally.
  const reminderAnswer = String(chatId) === OWNER ? '' : detectReminderAnswer(text);
  if (reminderAnswer) {
    const res = await sheetCall({
      action: 'client_reply',
      chatId: String(chatId),
      response: reminderAnswer,
    });
    if (res && res.ok) {
      await onVisitAnswer(chatId, msg, res, reminderAnswer);
      return;
    }
  }

  // 1) Try AI assistant if API key is configured
  const humanName = firstName(msg.from) || 'клиентка';
  const ai = await askAi(session, text, humanName);
  if (ai && ai.reply) {
    if (ai.service) session.service = ai.service;
    // Our own extraction beats the model's phrasing: it cannot invent a weekday.
    if (!detectedTime && ai.time) session.time = ai.time;
    if (ai.phone && findPhone(ai.phone)) session.phone = findPhone(ai.phone);

    // Also inspect AI reply text itself in case the model answered in plain text
    if (!session.service) {
      const svcInAi = detectServiceInText(ai.reply);
      if (svcInAi) session.service = svcInAi.name;
    }

    session.history = (session.history || []).slice(-6).concat([
      { role: 'user', content: text },
      { role: 'assistant', content: ai.reply },
    ]);

    const hasBookingData = Boolean(
      session.phone && (phoneInMsg || session.service || session.time || ai.ready_to_book)
    );
    if (hasBookingData) {
      if (session.lastBooking && session.lastBooking === bookingSig(session)) {
        await saveSession(chatId, session);
        await send(chatId, alreadyBookedText(session), { reply_markup: { remove_keyboard: true } });
        return;
      }
      const confirmText = bookingConfirmText(session);
      await finalizeBooking(msg, session, text);
      await send(chatId, confirmText, { reply_markup: { remove_keyboard: true } });
      return;
    }

    await saveSession(chatId, session);

    const needPhoneNow = Boolean((session.service || session.time) && !session.phone);
    let replyText = ai.reply;
    if (session.service && session.time && !session.phone && !/телефон|номер/i.test(replyText)) {
      replyText += '\n\nЧтобы закрепить запись, нажмите кнопку <b>«📱 Отправить мой номер телефона»</b> внизу или напишите ваш номер цифрами:';
    }
    await send(
      chatId,
      replyText,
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
    if (session.lastBooking && session.lastBooking === bookingSig(session)) {
      await saveSession(chatId, session);
      await send(chatId, alreadyBookedText(session), { reply_markup: { remove_keyboard: true } });
      return;
    }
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
  const smart = smartFallbackReply(session, text, msg.from);
  if (smart) {
    await saveSession(chatId, session);
    const extra = smart.customKeyboard
      ? { reply_markup: smart.customKeyboard }
      : smart.showMenu
      ? { reply_markup: servicesKeyboard() }
      : smart.askContact
      ? { reply_markup: contactReplyKeyboard() }
      : {};
    await send(chatId, smart.reply, extra);
    return;
  }

  // 5) Unknown free-form question -> forward to owner/group with a warm reply
  await saveSession(chatId, session);
  await notify(
    `<b>Вопрос от клиентки</b>\n${esc(who(msg.from))}\n\n${esc(text)}\n\nID: ${chatId}\n<i>Ответьте на это сообщение, и ответ уйдёт клиентке.</i>`
  );
  await send(
    chatId,
    'Я передала ваше сообщение мастеру Екатерине — она скоро ответит вам прямо здесь 🤍\n\nА пока, если хотите, можете присмотреть услугу или подобрать объём кнопками ниже:',
    { reply_markup: servicesKeyboard() }
  );
}

async function onVisitAnswer(chatId, msg, res, answer) {
  const when = [res.date, res.time].filter(Boolean).join(' ');
  const svc = res.service ? ` — <b>${esc(res.service)}</b>` : '';
  const whenText = when ? `<b>${esc(when)}</b>` : 'завтра';

  if (answer === 'cancel') {
    await notify(
      `<b>Клиентка отменила визит</b>\nКлиентка: ${esc(res.client || who(msg.from))}\nТелефон: ${esc(res.phone || '—')}\nВизит: ${esc(when || '—')}${svc}\nID: ${chatId}\n<i>Статус в таблице: отмена (строка ${res.row}). Ответьте на это сообщение, и ответ уйдёт клиентке.</i>`
    );
    await send(
      chatId,
      `Поняла, запись на ${whenText} отменила.\n\nПередала Екатерине — она свяжется с вами, чтобы подобрать новое удобное время 🤍`
    );
    return;
  }

  await send(
    chatId,
    `Спасибо! Визит подтверждён: ${whenText}${svc}. Ждём вас 🤍\n\nЕсли планы изменятся — просто ответьте «нет».`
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
    'Понимаю текст, голосовые и кнопку отправки номера. Напишите или наговорите вопрос — или начните заново через /start'
  );
}

async function onOwnerMessage(msg, where) {
  const back = where || GROUP || OWNER;
  const replied = msg.reply_to_message && msg.reply_to_message.text;
  const text = (msg.text || '').trim();

  const rowMatch = replied && /строк[аеу]\s+(\d+)/i.exec(replied);
  const visitCmd =
    /^\/(?:vis|visit|визит)\S*\s+(.+)$/i.exec(text);
  // A voice reply to a lead card already carries the date — no command needed.
  const visitArg = visitCmd ? visitCmd[1].trim() : msg._fromVoice && rowMatch ? text : '';
  if (visitArg) {
    if (!rowMatch) {
      await send(
        back,
        'Чтобы поставить дату визита, ответьте этой командой (reply) на карточку заявки — в ней указан номер строки.\nФормат: /визит 05.12 14:00'
      );
      return;
    }
    const res = await sheetCall({
      action: 'set_visit',
      row: Number(rowMatch[1]),
      date: visitArg,
    });
    if (res && res.ok) {
      await send(
        back,
        `✅ Дата визита записана: <b>${esc(res.visit || visitArg)}</b> (строка ${rowMatch[1]}).\nКлиентка получит напоминание накануне в 10:00.`
      );
    } else {
      await send(
        back,
        '⚠️ Не получилось записать дату в таблицу. Проверьте формат: <code>/визит 05.12 14:00</code>'
      );
    }
    return;
  }

  const m = replied && /ID: (\d+)/.exec(replied);
  if (m && msg.text) {
    await send(m[1], esc(msg.text));
    await send(back, 'Отправлено.');
    return;
  }
  if (msg.text === '/start') {
    await send(
      back,
      'Вы получаете заявки Lablook. Чтобы ответить клиентке, отвечайте (reply) на её сообщение.\nДата визита: reply на карточку + <code>/визит 05.12 14:00</code>.'
    );
  }
}

// ---- voice messages: transcribed, then handled exactly like typed text ----
// Groq and OpenAI expose a Whisper endpoint; Google keys go through native
// Gemini audio understanding, because its OpenAI-compatible layer has no /audio.
function sttKind() {
  if (!AI_KEY) return '';
  if (process.env.AI_BASE_URL) return 'compat';
  if (AI_KEY.startsWith('gsk_')) return 'groq';
  if (AI_KEY.startsWith('AIza')) return 'gemini';
  if (AI_KEY.startsWith('sk-or-')) return ''; // OpenRouter has no audio API
  return 'openai';
}

const STT_PROMPT =
  'Расшифруй аудио дословно на русском языке. Верни только текст расшифровки, без комментариев и пояснений.';

async function transcriptViaWhisper(buf, url, model, mime) {
  const ext = /mpeg|mp3/.test(mime) ? 'mp3' : /mp4|m4a|aac/.test(mime) ? 'm4a' : 'ogg';
  const form = new FormData();
  form.append('file', new Blob([buf], { type: mime }), `voice.${ext}`);
  form.append('model', model);
  form.append('language', 'ru');
  form.append('response_format', 'json');
  const r = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${AI_KEY}` },
    body: form,
  });
  const raw = await r.text();
  if (!r.ok) {
    console.error('stt error', r.status, raw.slice(0, 200));
    return { error: `⚠️ Не удалось расшифровать (HTTP ${r.status}). Попробуйте ещё раз или напишите текстом.` };
  }
  let data = {};
  try {
    data = JSON.parse(raw);
  } catch (_) {}
  return { text: String(data.text || '').trim() };
}

async function transcriptViaGemini(buf, model, mime) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(AI_KEY)}`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: STT_PROMPT },
            { inline_data: { mime_type: mime, data: buf.toString('base64') } },
          ],
        },
      ],
      generationConfig: { temperature: 0 },
    }),
  });
  const raw = await r.text();
  if (!r.ok) {
    console.error('stt gemini error', r.status, raw.slice(0, 200));
    return { error: `⚠️ Не удалось расшифровать (HTTP ${r.status}). Попробуйте ещё раз или напишите текстом.` };
  }
  let data = {};
  try {
    data = JSON.parse(raw);
  } catch (_) {}
  const parts =
    (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
  const text = parts
    .map((x) => x.text || '')
    .join(' ')
    .trim();
  return { text: text };
}

async function transcribeVoice(fileId, mimeIn) {
  const mime = mimeIn || 'audio/ogg';
  const kind = sttKind();
  if (!kind) {
    return {
      error:
        '⚠️ Голосовые пока не расшифровываются: нужен ключ Groq (<code>gsk_…</code>), OpenAI (<code>sk-…</code>) или Google (<code>AIza…</code>) в переменной <code>AI_API_KEY</code>. Напишите, пожалуйста, текстом.',
    };
  }

  const file = await tg('getFile', { file_id: fileId });
  const path = file && file.ok && file.result && file.result.file_path;
  if (!path) {
    console.error('stt getFile failed', JSON.stringify(file).slice(0, 200));
    return { error: '⚠️ Не получилось получить голосовое сообщение. Запишите ещё раз или напишите текстом.' };
  }

  const audio = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${path}`);
  if (!audio.ok) return { error: '⚠️ Файл голосового не скачался. Попробуйте ещё раз.' };
  const buf = Buffer.from(await audio.arrayBuffer());
  // Telegram's getFile refuses anything above 20 MB anyway.
  if (buf.byteLength > 20 * 1024 * 1024) {
    return { error: '⚠️ Голосовое слишком длинное. Запишите короче или напишите текстом.' };
  }

  let res;
  if (kind === 'gemini') {
    const models = [process.env.STT_MODEL || 'gemini-2.0-flash', 'gemini-flash-latest', 'gemini-2.5-flash'];
    for (const m of models) {
      res = await transcriptViaGemini(buf, m, mime);
      if (res.text || !/HTTP 4\d\d/.test(res.error || '')) break;
    }
  } else if (kind === 'groq') {
    res = await transcriptViaWhisper(
      buf,
      'https://api.groq.com/openai/v1/audio/transcriptions',
      process.env.STT_MODEL || 'whisper-large-v3-turbo',
      mime
    );
  } else if (kind === 'compat') {
    res = await transcriptViaWhisper(
      buf,
      `${process.env.AI_BASE_URL.replace(/\/$/, '')}/audio/transcriptions`,
      process.env.STT_MODEL || 'whisper-1',
      mime
    );
  } else {
    res = await transcriptViaWhisper(
      buf,
      'https://api.openai.com/v1/audio/transcriptions',
      process.env.STT_MODEL || 'whisper-1',
      mime
    );
  }

  const text = String((res && res.text) || '').trim();
  if (text) return { text: text };
  if (res && res.error) return { error: res.error };
  return { error: '⚠️ Не расслышала. Запишите, пожалуйста, ещё раз или напишите текстом.' };
}

async function dispatchMessage(msg) {
  const chatId = String(msg.chat.id);

  // A voice note is transcribed first and then travels the same path as text,
  // so a spoken "2D завтра в 14, 9670866658" becomes a normal lead row.
  const voice = msg.voice || msg.audio;
  if (!msg.text && voice) {
    const tr = await transcribeVoice(voice.file_id, voice.mime_type || 'audio/ogg');
    if (!tr.text) {
      await send(chatId, tr.error);
      return;
    }
    msg.text = tr.text;
    msg._fromVoice = true;
    await send(chatId, `🎤 <i>«${esc(tr.text)}»</i>`);
  }

  const text = msg.text || '';

      if (/^\/id(@\w+)?$/i.test(text.trim())) {
        await send(chatId, `chat id: <code>${chatId}</code>\ntype: ${msg.chat.type}`);
      } else if (/^\/ai(@\w+)?$/i.test(text.trim())) {
        const ep = resolveAiEndpoint();
        if (!ep) {
          await send(
            chatId,
            '⚠️ Переменная <code>AI_API_KEY</code> не видна боту. Проверьте в Vercel → Settings → Environment Variables, что имя точно <code>AI_API_KEY</code>, и после добавления был сделан коммит или Redeploy.'
          );
        } else {
          const probe = await askAi({ history: [] }, 'Привет! Скажи в 1 предложении кто ты.', 'Клиентка');
          if (probe && probe.reply) {
            await send(
              chatId,
              `✅ <b>ИИ подключён и работает!</b>\nМодель: <code>${esc(probe._model || ep.model)}</code>\nТестовый ответ: <i>${esc(probe.reply)}</i>`
            );
          } else {
            await send(
              chatId,
              `⚠️ Ключ найден (<code>${esc(ep.model)}</code>), но сервер ИИ вернул ошибку:\n<code>${esc((probe && probe._error) || 'пустой ответ')}</code>`
            );
          }
        }
      } else if (/^\/sheet(@\w+)?$/i.test(text.trim())) {
        if (!SHEET_URL) {
          await send(chatId, '⚠️ Переменная <code>LEADS_SHEET_URL</code> не задана в Vercel.');
        } else {
          const testSave = await saveLead([
            nowMoscow(),
            'ТЕСТ ПРОВЕРКИ',
            '+7 900 000-00-00',
            'Проверка связи',
            '0 ₽',
            'Тест команды /sheet',
            '',
            String(chatId),
          ]);
          if (testSave.status === 'ok') {
            await send(
              chatId,
              `✅ <b>Таблица подключена и записывает!</b>\nДобавлена тестовая строка № <code>${testSave.row || '—'}</code>.`
            );
          } else {
            await send(
              chatId,
              '⚠️ Запрос к таблице не прошёл. Проверьте в Google Apps Script: Начать развертывание → Управление развертываниями → карандаш → Новая версия → Развернуть (доступ: Все / Anyone).'
            );
          }
        }
      } else if (
        /^\/(?:remind|напомнить)(?:@\w+)?$/i.test(text.trim())
      ) {
        // Safe to open to any chat: the K flag in the sheet prevents doubles,
        // and with nothing due the call is a no-op.
        const res = await sheetCall({ action: 'reminders' });
        if (res && res.ok) {
          const skipped = Array.isArray(res.skipped) ? res.skipped : [];
          const list = skipped.length
            ? '\n\n<b>Пропущены:</b>\n' +
              skipped
                .slice(-8)
                .map((x) => `• строка ${esc(x.row)}${x.client ? ` (${esc(x.client)})` : ''} — ${esc(x.reason)}`)
                .join('\n')
            : '';
          await send(
            chatId,
            `✅ Напоминания отправлены: <b>${res.sent}</b>.${list}\n\n<i>Уходят клиенткам, у которых визит завтра и напоминание ещё не уходило. Ваш chat id: <code>${chatId}</code></i>`
          );
        } else {
          await send(
            chatId,
            '⚠️ Не удалось запустить напоминания. Проверьте, что в Apps Script задеплоена новая версия (Управление развертываниями → карандаш → Новая версия).'
          );
        }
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
      await dispatchMessage(u.message);
    }
  } catch (e) {
    console.error('bot error', e && e.message);
  }
  return res.status(200).send('ok');
};
