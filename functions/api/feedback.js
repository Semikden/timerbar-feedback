/**
 * Таймер-бар · книга отзывов
 * Cloudflare Pages Function: POST /api/feedback
 *
 * Что делает:
 *  1) принимает запросы только с того же адреса (чужой Origin → 403) и только
 *     POST (остальные методы → 405); лимит тела — 10 КБ;
 *  2) отсекает спам: ловушка-поле `website`, ловушка времени `formStartedAt`,
 *     частота (не больше 10 обращений за 10 минут с одного IP по хэшу),
 *     опционально Cloudflare Turnstile (если задан TURNSTILE_SECRET);
 *  3) проверяет поля на сервере (ошибки — в `details` по полям);
 *  4) сохраняет обращение в D1 (таблица feedback);
 *  5) отправляет уведомление в выбранный канал (none / email / max / telegram /
 *     webhook). Ошибка канала не ломает ответ гостю: обращение уже в базе.
 *
 * Переменные окружения (секреты — в настройках Cloudflare Pages, не в git):
 *   DB (привязка D1 в wrangler.toml, база timerbar-db),
 *   CHANNEL=none|email|max|telegram|webhook (по умолчанию none — только копим в D1),
 *   RESEND_API_KEY + EMAIL_TO + EMAIL_FROM (email; EMAIL_FROM по умолчанию onboarding@resend.dev),
 *   MAX_BOT_TOKEN + MAX_CHAT_ID (max),
 *   TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID (telegram),
 *   WEBHOOK_URL (webhook),
 *   TURNSTILE_SECRET (необязательно), IP_HASH_SALT (необязательно; иначе берём SESSION_SECRET).
 *
 * Персональные данные в логи не пишем: только id, статус, канал и короткий хэш IP.
 */

const MAX_BODY_BYTES = 10 * 1024; // 10 КБ
const MIN_FORM_TIME_MS = 3000; // форма заполнена быстрее 3 секунд — спам
const RATE_WINDOW_MS = 10 * 60 * 1000; // 10 минут
const RATE_LIMIT_MAX = 10; // не больше 10 обращений за 10 минут с одного IP

const LIMITS = {
  nameMin: 2,
  nameMax: 100,
  messageMin: 10,
  messageMax: 5000,
  phoneMinDigits: 10,
  phoneMaxDigits: 15
};

const TYPES = ['complaint', 'suggestion', 'gratitude', 'review'];
const TYPE_LABELS = {
  complaint: 'Жалоба',
  suggestion: 'Предложение',
  gratitude: 'Благодарность',
  review: 'Отзыв'
};

const MESSAGES = {
  method_not_allowed: 'Метод не поддерживается.',
  forbidden_origin: 'Запрос с чужого адреса отклонён.',
  payload_too_large: 'Слишком большой запрос.',
  invalid_json: 'Некорректный запрос. Попробуйте ещё раз.',
  validation: 'Проверьте заполнение полей формы.',
  name_too_short: 'Имя должно быть не короче 2 символов.',
  name_too_long: 'Имя слишком длинное (не больше 100 символов).',
  invalid_phone: 'Укажите телефон в российском или международном формате, например +7 918 499-01-01.',
  invalid_type: 'Выберите тип обращения.',
  message_too_short: 'Сообщение должно быть не короче 10 символов.',
  message_too_long: 'Сообщение слишком длинное (не больше 5000 символов).',
  consent_required: 'Нужно согласие на обработку персональных данных.',
  rate_limited: 'Слишком много обращений за короткое время. Попробуйте через 10 минут.',
  spam_detected: 'Обращение не принято. Обновите страницу и попробуйте снова.',
  turnstile_failed: 'Не удалось подтвердить, что вы не робот. Обновите страницу и попробуйте снова.',
  server_error: 'Не удалось сохранить обращение. Попробуйте позже.'
};

/* ---------------------------------------------------------------------------
   Ответы и служебные помощники
   --------------------------------------------------------------------------- */

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function errorResponse(status, code, message, extra) {
  return jsonResponse(
    Object.assign({ ok: false, error: code, message: message }, extra || {}),
    status
  );
}

function asString(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return '';
}

function cleanText(value) {
  // Убираем управляющие символы, кроме перевода строки и таба
  return asString(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function cleanSingleLine(value) {
  return cleanText(value).replace(/\s+/g, ' ').trim();
}

function cleanMessage(value) {
  return cleanText(value).trim();
}

/** Хост запроса: сравниваем Origin с адресом, на который пришёл запрос */
function isSameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true; // не браузерный запрос того же адреса — не трогаем
  let originHost;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch (e) {
    return false; // Origin: null или мусор
  }
  let requestHost = '';
  try {
    requestHost = new URL(request.url).host.toLowerCase();
  } catch (e) {
    requestHost = '';
  }
  const forwardedHost = (request.headers.get('x-forwarded-host') || '').trim().toLowerCase();
  return originHost === requestHost || (forwardedHost !== '' && originHost === forwardedHost);
}

/** Приводит телефон к виду +<цифры> (10–15 цифр) или возвращает '' */
function normalizePhone(raw) {
  let digits = asString(raw).replace(/\D/g, '');
  if (digits.length === 11 && digits[0] === '8') {
    digits = '7' + digits.slice(1);
  } else if (digits.length === 10 && /^[3489]/.test(digits)) {
    // российский номер без кода страны
    digits = '7' + digits;
  }
  if (digits.length < LIMITS.phoneMinDigits || digits.length > LIMITS.phoneMaxDigits) return '';
  if (digits[0] === '0') return '';
  return '+' + digits;
}

function typeLabel(type, clientLabel) {
  const label = cleanSingleLine(clientLabel);
  if (label) return label.slice(0, 60);
  return TYPE_LABELS[type] || type;
}

/** Текущие дата и время в Анапе (Europe/Moscow, UTC+3) */
function moscowDateTime(iso) {
  const date = iso ? new Date(iso) : new Date();
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Moscow',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const map = {};
  parts.forEach(function (part) {
    map[part.type] = part.value;
  });
  return {
    date: map.day + '.' + map.month + '.' + map.year,
    time: map.hour + ':' + map.minute
  };
}

function moscowDateTimeText(iso) {
  const dt = moscowDateTime(iso);
  return dt.date + ', ' + dt.time + ' (МСК)';
}

/* ---------------------------------------------------------------------------
   Валидация и антиспам
   --------------------------------------------------------------------------- */

/** Проверка полей; возвращает { details, fields } */
function validateFeedback(body) {
  const details = {};
  const fields = {};

  /* Имя */
  const name = cleanSingleLine(body.name);
  if (name.length < LIMITS.nameMin) {
    details.name = MESSAGES.name_too_short;
  } else if (name.length > LIMITS.nameMax) {
    details.name = MESSAGES.name_too_long;
  }
  fields.name = name.slice(0, LIMITS.nameMax + 20);

  /* Телефон */
  const phoneRaw = cleanSingleLine(body.phone);
  const phone = normalizePhone(phoneRaw);
  if (!phone) {
    details.phone = MESSAGES.invalid_phone;
  }
  fields.phone = phone || phoneRaw.slice(0, 40);

  /* Тип обращения */
  const type = cleanSingleLine(body.type);
  if (TYPES.indexOf(type) === -1) {
    details.type = MESSAGES.invalid_type;
  }
  fields.type = TYPES.indexOf(type) === -1 ? '' : type;
  fields.type_label = typeLabel(fields.type || type, body.typeLabel);

  /* Сообщение */
  const message = cleanMessage(body.message);
  if (message.length < LIMITS.messageMin) {
    details.message = MESSAGES.message_too_short;
  } else if (message.length > LIMITS.messageMax) {
    details.message = MESSAGES.message_too_long;
  }
  fields.message = message.slice(0, LIMITS.messageMax + 100);

  /* Согласие — строго true */
  const consent = body.consent === true;
  if (!consent) {
    details.consent = MESSAGES.consent_required;
  }
  fields.consent = consent ? 1 : 0;

  /* Источник (необязательный): url, referrer, ua, lang */
  const src = body.source && typeof body.source === 'object' && !Array.isArray(body.source) ? body.source : {};
  fields.source = {
    url: cleanSingleLine(src.url).slice(0, 500),
    referrer: cleanSingleLine(src.referrer).slice(0, 300),
    ua: cleanSingleLine(src.ua).slice(0, 300),
    lang: cleanSingleLine(src.lang).slice(0, 20)
  };

  return { details: details, fields: fields };
}

/** Проверка ловушек: поле-приманка и время заполнения формы */
function detectSpam(body, nowMs) {
  const reasons = [];

  // Ловушка-поле: человек его не видит и не заполняет
  const honeypot = asString(body.website);
  if (honeypot.trim() !== '') reasons.push('honeypot');

  // Ловушка времени: если метка передана числом и прошло меньше 3 секунд — спам
  const startedRaw = body.formStartedAt;
  const startedAt =
    typeof startedRaw === 'number'
      ? startedRaw
      : typeof startedRaw === 'string' && startedRaw.trim() !== '' && Number.isFinite(Number(startedRaw))
        ? Number(startedRaw)
        : NaN;
  if (Number.isFinite(startedAt) && startedAt > 0 && nowMs - startedAt < MIN_FORM_TIME_MS) {
    reasons.push('too_fast');
  }

  return reasons;
}

/* ---------------------------------------------------------------------------
   IP и Turnstile
   --------------------------------------------------------------------------- */

function getClientIp(request) {
  const cfIp = request.headers.get('cf-connecting-ip');
  if (cfIp && cfIp.trim()) return cfIp.trim();
  const xff = request.headers.get('x-forwarded-for');
  if (xff && xff.trim()) return xff.split(',')[0].trim();
  const realIp = request.headers.get('x-real-ip');
  if (realIp && realIp.trim()) return realIp.trim();
  return 'unknown';
}

async function hashIp(ip, salt) {
  const data = new TextEncoder().encode(String(salt || 'timerbar-feedback') + '|' + ip);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map(function (b) {
      return b.toString(16).padStart(2, '0');
    })
    .join('');
}

function shortHash(hash) {
  return String(hash || '').slice(0, 12);
}

function ipHashSalt(env) {
  return asString(env.IP_HASH_SALT).trim() || asString(env.SESSION_SECRET).trim() || 'timerbar-feedback';
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(function () {
    controller.abort();
  }, timeoutMs || 8000);
  try {
    const opts = Object.assign({}, options || {}, { signal: controller.signal });
    return await fetch(url, opts);
  } finally {
    clearTimeout(timer);
  }
}

/** Проверка Cloudflare Turnstile; если секрет не задан — пропускаем */
async function verifyTurnstile(env, body, request) {
  if (!env.TURNSTILE_SECRET) return { ok: true, skipped: true };
  const token = asString(body.turnstileToken) || asString(body['cf-turnstile-response']);
  if (!token) return { ok: false, error: 'turnstile_missing_token' };

  const form = new URLSearchParams();
  form.set('secret', env.TURNSTILE_SECRET);
  form.set('response', token);
  const ip = getClientIp(request);
  if (ip && ip !== 'unknown') form.set('remoteip', ip);

  try {
    const response = await fetchWithTimeout(
      'https://challenges.cloudflare.com/turnstile/v0/siteverify',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString()
      },
      7000
    );
    if (!response.ok) return { ok: false, error: 'turnstile_http_' + response.status };
    const data = await response.json();
    if (!data || data.success !== true) return { ok: false, error: 'turnstile_rejected' };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: 'turnstile_network_error' };
  }
}

/* ---------------------------------------------------------------------------
   Работа с D1
   --------------------------------------------------------------------------- */

async function insertFeedback(env, row) {
  const result = await env.DB.prepare(
    'INSERT INTO feedback ' +
      '(created_at, type, name, phone, message, consent, source, status, channel, sent_at, error, ip_hash) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      row.created_at,
      row.type,
      row.name,
      row.phone,
      row.message,
      row.consent,
      row.source,
      row.status,
      row.channel,
      row.sent_at,
      row.error,
      row.ip_hash
    )
    .run();
  return result && result.meta ? result.meta.last_row_id : null;
}

async function updateFeedbackStatus(env, id, status, channel, sentAt, error) {
  await env.DB.prepare(
    'UPDATE feedback SET status = ?, channel = ?, sent_at = ?, error = ? WHERE id = ?'
  )
    .bind(status, channel, sentAt, error, id)
    .run();
}

/* ---------------------------------------------------------------------------
   Каналы уведомлений
   --------------------------------------------------------------------------- */

function getChannel(env) {
  const raw = asString(env.CHANNEL).trim().toLowerCase();
  if (raw === 'email' || raw === 'max' || raw === 'telegram' || raw === 'webhook') return raw;
  if (raw === '' || raw === 'none') return 'none';
  // Неизвестное значение не должно ломать приём обращения — просто копим в D1
  return 'none';
}

function safeError(code) {
  return String(code || 'channel_error').slice(0, 180);
}

function buildFeedbackText(fb) {
  const lines = [
    'Новое обращение в книгу отзывов — Таймер-бар',
    'Тип: ' + typeLabel(fb.type, fb.type_label),
    'Имя: ' + fb.name,
    'Телефон: ' + fb.phone,
    'Когда: ' + moscowDateTimeText(fb.created_at),
    '',
    'Сообщение:',
    fb.message
  ];
  const url = fb.source && fb.source.url ? String(fb.source.url) : '';
  const referrer = fb.source && fb.source.referrer ? String(fb.source.referrer) : '';
  if (url || referrer) {
    lines.push('');
    lines.push('Источник: ' + (url || referrer));
    if (url && referrer && referrer !== url) lines.push('Пришёл с: ' + referrer);
  }
  return lines.join('\n');
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Отправляет уведомление в канал.
 * Возвращает { configured, ok, error }. Никогда не бросает наружу.
 */
async function sendToChannel(channel, env, fb, text) {
  if (channel === 'none') {
    return { configured: false, ok: false, error: null };
  }

  try {
    if (channel === 'max') {
      const token = asString(env.MAX_BOT_TOKEN).trim();
      const chatId = asString(env.MAX_CHAT_ID).trim();
      if (!token || !chatId) {
        return { configured: false, ok: false, error: 'channel_not_configured' };
      }
      // Как на новом сайте (site/functions/_lib/channels.js): Bot API MAX, sendMessage.
      const url = new URL('https://botapi.max.ru/messages');
      url.searchParams.set('access_token', token);
      url.searchParams.set('chat_id', chatId);
      const response = await fetchWithTimeout(url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: text })
      });
      if (!response.ok) {
        return { configured: true, ok: false, error: safeError('max_http_' + response.status) };
      }
      return { configured: true, ok: true };
    }

    if (channel === 'telegram') {
      const token = asString(env.TELEGRAM_BOT_TOKEN).trim();
      const chatId = asString(env.TELEGRAM_CHAT_ID).trim();
      if (!token || !chatId) {
        return { configured: false, ok: false, error: 'channel_not_configured' };
      }
      const response = await fetchWithTimeout(
        'https://api.telegram.org/bot' + token + '/sendMessage',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: text,
            disable_web_page_preview: true
          })
        }
      );
      if (!response.ok) {
        return { configured: true, ok: false, error: safeError('telegram_http_' + response.status) };
      }
      let data = null;
      try {
        data = await response.json();
      } catch (e) {
        data = null;
      }
      if (!data || data.ok !== true) {
        return { configured: true, ok: false, error: 'telegram_api_error' };
      }
      return { configured: true, ok: true };
    }

    if (channel === 'email') {
      const apiKey = asString(env.RESEND_API_KEY).trim();
      const toRaw = asString(env.EMAIL_TO).trim();
      const from = asString(env.EMAIL_FROM).trim() || 'onboarding@resend.dev';
      if (!apiKey || !toRaw) {
        return { configured: false, ok: false, error: 'channel_not_configured' };
      }
      const to = toRaw
        .split(',')
        .map(function (item) {
          return item.trim();
        })
        .filter(Boolean);
      const subject = '[' + typeLabel(fb.type, fb.type_label) + '] Книга отзывов — ' + fb.name;
      const html =
        '<h2>Новое обращение в книгу отзывов — Таймер-бар</h2>' +
        '<p><b>Тип:</b> ' + escapeHtml(typeLabel(fb.type, fb.type_label)) + '<br>' +
        '<b>Имя:</b> ' + escapeHtml(fb.name) + '<br>' +
        '<b>Телефон:</b> ' + escapeHtml(fb.phone) + '<br>' +
        '<b>Когда:</b> ' + escapeHtml(moscowDateTimeText(fb.created_at)) + '</p>' +
        '<p><b>Сообщение:</b><br>' + escapeHtml(fb.message).replace(/\n/g, '<br>') + '</p>';
      const response = await fetchWithTimeout('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + apiKey
        },
        body: JSON.stringify({ from: from, to: to, subject: subject, text: text, html: html })
      });
      if (!response.ok) {
        return { configured: true, ok: false, error: safeError('email_http_' + response.status) };
      }
      return { configured: true, ok: true };
    }

    if (channel === 'webhook') {
      const webhookUrl = asString(env.WEBHOOK_URL).trim();
      if (!webhookUrl) {
        return { configured: false, ok: false, error: 'channel_not_configured' };
      }
      const response = await fetchWithTimeout(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'feedback.created',
          text: text,
          feedback: {
            id: fb.id,
            created_at: fb.created_at,
            type: fb.type,
            typeLabel: typeLabel(fb.type, fb.type_label),
            name: fb.name,
            phone: fb.phone,
            message: fb.message,
            consent: true,
            source: fb.source
          }
        })
      });
      if (!response.ok) {
        return { configured: true, ok: false, error: safeError('webhook_http_' + response.status) };
      }
      return { configured: true, ok: true };
    }
  } catch (error) {
    const name = error && error.name === 'AbortError' ? 'timeout' : 'network_error';
    return { configured: true, ok: false, error: channel + '_' + name };
  }

  return { configured: false, ok: false, error: 'channel_not_configured' };
}

/* ---------------------------------------------------------------------------
   Основной обработчик
   --------------------------------------------------------------------------- */

async function handleFeedback(context) {
  const { request, env } = context;
  const nowMs = Date.now();

  /* Только тот же адрес: чужой Origin отклоняем */
  if (!isSameOrigin(request)) {
    return errorResponse(403, 'forbidden_origin', MESSAGES.forbidden_origin);
  }

  /* Размер тела запроса (10 КБ) */
  const contentLength = request.headers.get('content-length');
  if (contentLength && Number(contentLength) > MAX_BODY_BYTES) {
    return errorResponse(413, 'payload_too_large', MESSAGES.payload_too_large);
  }

  let raw;
  try {
    raw = await request.text();
  } catch (e) {
    return errorResponse(400, 'invalid_json', MESSAGES.invalid_json);
  }
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return errorResponse(413, 'payload_too_large', MESSAGES.payload_too_large);
  }

  let body;
  try {
    body = JSON.parse(raw);
  } catch (e) {
    return errorResponse(400, 'invalid_json', MESSAGES.invalid_json);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return errorResponse(400, 'invalid_json', MESSAGES.invalid_json);
  }

  if (!env.DB) {
    console.error('[feedback] D1 binding DB is missing');
    return errorResponse(500, 'server_error', MESSAGES.server_error);
  }

  /* Хэш IP (сам IP нигде не сохраняем и не логируем) */
  const ip = getClientIp(request);
  let ipHash;
  try {
    ipHash = await hashIp(ip, ipHashSalt(env));
  } catch (e) {
    ipHash = 'unknown';
  }

  /* Ограничение частоты: считаем принятые обращения с этим хэшем за 10 минут
     (спам-строки в лимит не входят, чтобы ловушка не блокировала живых гостей) */
  const cutoff = new Date(nowMs - RATE_WINDOW_MS).toISOString();
  let recentCount = 0;
  try {
    const countRow = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM feedback WHERE ip_hash = ? AND created_at >= ? AND status != 'spam'"
    )
      .bind(ipHash, cutoff)
      .first();
    recentCount = countRow ? Number(countRow.count) : 0;
  } catch (error) {
    console.error('[feedback] db count error: ' + safeError(error && error.message));
    return errorResponse(500, 'server_error', MESSAGES.server_error);
  }

  if (recentCount >= RATE_LIMIT_MAX) {
    console.warn('[feedback] rate_limited ip_hash=' + shortHash(ipHash));
    return errorResponse(429, 'rate_limited', MESSAGES.rate_limited);
  }

  /* Спам: ловушка-поле и ловушка времени */
  const spamReasons = detectSpam(body, nowMs);
  if (spamReasons.length) {
    // Сохраняем как spam (видно в админке), в канал не шлём, гостю — 400.
    const spamFields = validateFeedback(body).fields;
    let spamId = null;
    try {
      spamId = await insertFeedback(env, {
        created_at: new Date(nowMs).toISOString(),
        type: spamFields.type || '',
        name: spamFields.name || '',
        phone: spamFields.phone || '',
        message: spamFields.message || '',
        consent: spamFields.consent || 0,
        source: JSON.stringify(spamFields.source || {}),
        status: 'spam',
        channel: '',
        sent_at: null,
        error: 'spam: ' + spamReasons.join(','),
        ip_hash: ipHash
      });
    } catch (error) {
      console.error('[feedback] db spam insert error: ' + safeError(error && error.message));
    }
    console.warn(
      '[feedback] spam id=' + (spamId === null ? 'none' : spamId) +
        ' reasons=' + spamReasons.join(',') +
        ' ip_hash=' + shortHash(ipHash)
    );
    return errorResponse(400, 'spam_detected', MESSAGES.spam_detected);
  }

  /* Необязательная проверка Turnstile */
  const turnstile = await verifyTurnstile(env, body, request);
  if (!turnstile.ok) {
    console.warn('[feedback] turnstile_failed reason=' + turnstile.error + ' ip_hash=' + shortHash(ipHash));
    return errorResponse(400, 'turnstile_failed', MESSAGES.turnstile_failed);
  }

  /* Проверка полей */
  const checked = validateFeedback(body);
  if (Object.keys(checked.details).length) {
    return errorResponse(400, 'validation', MESSAGES.validation, { details: checked.details });
  }

  const fields = checked.fields;
  const createdAt = new Date(nowMs).toISOString();
  const channel = getChannel(env);

  /* Сохраняем обращение до отправки в канал — оно не должно теряться */
  let feedbackId = null;
  try {
    feedbackId = await insertFeedback(env, {
      created_at: createdAt,
      type: fields.type,
      name: fields.name,
      phone: fields.phone,
      message: fields.message,
      consent: fields.consent,
      source: JSON.stringify(fields.source),
      status: 'pending',
      channel: channel,
      sent_at: null,
      error: null,
      ip_hash: ipHash
    });
  } catch (error) {
    console.error('[feedback] db insert error: ' + safeError(error && error.message));
    return errorResponse(500, 'server_error', MESSAGES.server_error);
  }

  const feedback = {
    id: feedbackId,
    created_at: createdAt,
    type: fields.type,
    type_label: fields.type_label,
    name: fields.name,
    phone: fields.phone,
    message: fields.message,
    source: fields.source
  };

  let finalStatus = 'pending';
  let finalError = null;
  let sentAt = null;

  if (channel !== 'none') {
    const text = buildFeedbackText(feedback);
    const delivery = await sendToChannel(channel, env, feedback, text);
    if (delivery.ok) {
      finalStatus = 'sent';
      sentAt = new Date().toISOString();
    } else if (delivery.configured) {
      finalStatus = 'failed';
      finalError = safeError(delivery.error);
    } else {
      finalStatus = 'pending';
      finalError = safeError(delivery.error || 'channel_not_configured');
    }
    try {
      await updateFeedbackStatus(env, feedbackId, finalStatus, channel, sentAt, finalError);
    } catch (error) {
      console.error('[feedback] db update error: ' + safeError(error && error.message));
    }
  }

  console.log(
    '[feedback] id=' + feedbackId +
      ' status=' + finalStatus +
      ' channel=' + channel +
      ' ip_hash=' + shortHash(ipHash)
  );

  return jsonResponse({
    ok: true,
    status: 'accepted',
    message: 'Спасибо! Обращение принято.'
  });
}

/* ---------------------------------------------------------------------------
   Единая точка входа: POST — приём обращения, OPTIONS — без CORS для чужих,
   все остальные методы — 405.
   --------------------------------------------------------------------------- */

export async function onRequest(context) {
  const method = context.request.method;

  if (method === 'OPTIONS') {
    if (!isSameOrigin(context.request)) {
      return errorResponse(403, 'forbidden_origin', MESSAGES.forbidden_origin);
    }
    return new Response(null, {
      status: 204,
      headers: {
        'Allow': 'POST, OPTIONS',
        'Cache-Control': 'no-store'
      }
    });
  }

  if (method !== 'POST') {
    return errorResponse(405, 'method_not_allowed', MESSAGES.method_not_allowed);
  }

  try {
    return await handleFeedback(context);
  } catch (error) {
    console.error('[feedback] unhandled error: ' + safeError(error && error.message));
    return errorResponse(500, 'server_error', MESSAGES.server_error);
  }
}
