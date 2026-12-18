'use strict';

// Local server for the Quote Order Management UI.
// Serves ./public and proxies GET /api/records/:entity to NocoDB. The NocoDB token never
// leaves this process. The only writes allowed are creating (POST /api/quotes) and editing
// (PATCH /api/quotes/:id) orders, limited to the fields listed in QUOTE_FIELDS; nothing can
// be deleted.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {
  TOKEN, TABLES, UpstreamError, fetchAllRecords, getRecord, createRecord, updateRecord, changeLinks, describeNetworkError,
} = require('./nocodb');

const PUBLIC_DIR = path.join(__dirname, 'public');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 5180;
const CACHE_TTL_MS = 5 * 60 * 1000;

// Payment confirmations for an order arrive at the webhook.site URL stored in the order's
// Quote_Webhook field, as query parameters, form fields or a JSON body. Both formats in use
// are understood: orderNumber / amount / date / paymentConfirmed, and order_number /
// payment_amount / payment_method / payer (a payment notice without an explicit flag).
// Only webhook.site URLs are read: the server never fetches arbitrary addresses.
const PAYMENTS_MAX_PAGES = 20;
const WEBHOOK_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'",
};

const MAX_BODY_BYTES = 64 * 1024;
const PAYMENT_STATUS_VALUES = ['Waiting for payment', 'Paid', 'Canceled'];
const PRODUCTS_LINK_FIELD = 'cd6s62ka0jmbaj4'; // Quotes.Products (many-to-many)
// Одиночні зв'язки Quotes. NocoDB ігнорує { поле: null } у PATCH, тому їх знімаємо через links API.
const SINGLE_LINK_FIELDS = { Company: 'cm2uejehlgx6d0p', Contact: 'c858wri1e28m9ms', Opportunity: 'cxtmefpoonkw4kl' };

const cache = new Map(); // entity -> { at, pending, promise }
const lastGood = new Map(); // entity -> last successful payload, served if a refresh fails

function getRecords(entity, refresh) {
  const hit = cache.get(entity);
  if (hit && (hit.pending || (!refresh && Date.now() - hit.at < CACHE_TTL_MS))) return hit.promise;

  const entry = { at: Date.now(), pending: true };
  entry.promise = fetchAllRecords(entity).then(
    (records) => {
      entry.pending = false;
      entry.at = Date.now();
      const payload = { entity, records, fetchedAt: new Date(entry.at).toISOString() };
      lastGood.set(entity, payload);
      return payload;
    },
    (err) => {
      if (cache.get(entity) === entry) cache.delete(entity);
      const previous = lastGood.get(entity);
      if (previous) {
        console.warn(`[nocodb] refresh of ${entity} failed, serving data from ${previous.fetchedAt}`);
        return { ...previous, stale: true };
      }
      throw err;
    },
  );
  cache.set(entity, entry);
  return entry.promise;
}

// Помилка читання веб-хука з повідомленням для користувача.
class WebhookError extends Error {}

// Повертає токен webhook.site з адреси на кшталт https://webhook.site/<uuid>,
// https://webhook.site/#!/view/<uuid> або https://<uuid>.webhook.site; інакше null.
function webhookSiteToken(address) {
  let u;
  try {
    u = new URL(String(address).trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (host !== 'webhook.site' && !host.endsWith('.webhook.site')) return null;
  return `${u.hostname}${u.pathname}${u.hash}`.match(WEBHOOK_UUID)?.[0].toLowerCase() || null;
}

async function fetchWebhookRequests(token) {
  const all = [];
  for (let page = 1; page <= PAYMENTS_MAX_PAGES; page++) {
    const url = `https://webhook.site/token/${encodeURIComponent(token)}/requests?sorting=newest&per_page=100&page=${page}`;
    let res;
    try {
      res = await fetch(url, { headers: { accept: 'application/json' } });
    } catch {
      throw new WebhookError('Не вдалося з’єднатися з webhook.site. Перевірте підключення до інтернету й спробуйте ще раз.');
    }
    if (res.status === 404) throw new WebhookError('Веб-хук, вказаний у замовленні, не знайдено на webhook.site: можливо, його видалено або минув термін його дії. Перевірте поле «Веб-хук замовлення».');
    if (res.status === 401 || res.status === 403) throw new WebhookError('webhook.site не дозволяє читати цей веб-хук (доступ закрито паролем або обмежено).');
    if (res.status === 429) throw new WebhookError('webhook.site тимчасово обмежив кількість запитів. Спробуйте за хвилину.');
    if (!res.ok) throw new WebhookError(`webhook.site повернув помилку ${res.status}. Спробуйте ще раз пізніше.`);
    const body = await res.json().catch(() => null);
    if (!body) throw new WebhookError('webhook.site повернув незрозумілу відповідь. Спробуйте ще раз пізніше.');
    const data = body.data || [];
    all.push(...data);
    if (body.is_last_page !== false || !data.length) break;
  }
  return all;
}

// webhook.site reports created_at as "YYYY-MM-DD HH:mm:ss" in UTC.
function webhookTimeToIso(value) {
  const d = new Date(`${String(value).replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// Розбирає тіло запиту: звичайний JSON або, якщо JSON зламаний (буває в ручних тестах),
// пари "ключ": значення, витягнуті з тексту.
function parseBody(content) {
  if (!content || typeof content !== 'string') return {};
  try {
    const v = JSON.parse(content);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    const out = {};
    for (const m of content.matchAll(/"([A-Za-z_][\w-]*)"\s*:\s*(?:"([^"]*)"|(-?\d+(?:\.\d+)?|true|false))/g)) {
      out[m[1]] = m[2] ?? m[3];
    }
    return out;
  }
}

// Параметри запиту (JSON-тіло, поля форми, параметри адреси — останні мають пріоритет)
// з ключами без регістру й підкреслень: order_number і orderNumber → ordernumber.
function requestParams(r) {
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const params = {};
  for (const source of [parseBody(r.content), obj(r.request), obj(r.query)]) {
    for (const [k, v] of Object.entries(source)) params[k.toLowerCase().replace(/[_\-\s]/g, '')] = v;
  }
  return params;
}

const pick = (params, ...keys) => keys.map((k) => params[k]).find((v) => v !== undefined && v !== null && v !== '');

// Чи підтверджує запис оплату. Явні поля (paymentConfirmed, status) мають пріоритет;
// якщо їх немає, саме повідомлення про оплату із сумою вважаємо підтвердженням.
function isConfirmed(params, amount) {
  const flag = pick(params, 'paymentconfirmed', 'confirmed', 'paid');
  if (flag !== undefined) return ['true', '1', 'yes', 'так'].includes(String(flag).trim().toLowerCase());
  const status = pick(params, 'status', 'paymentstatus');
  if (status !== undefined) return ['paid', 'success', 'succeeded', 'confirmed', 'completed', 'оплачено'].includes(String(status).trim().toLowerCase());
  return amount !== undefined;
}

async function findPayments(token, orderNumber) {
  const wanted = orderNumber.trim().toLowerCase();
  const requests = await fetchWebhookRequests(token);
  return requests
    .map((r) => ({ r, params: requestParams(r) }))
    .filter(({ params }) => String(pick(params, 'ordernumber', 'orderid', 'order', 'quoteid') ?? '').trim().toLowerCase() === wanted)
    .map(({ r, params }) => {
      const amount = pick(params, 'amount', 'paymentamount', 'sum');
      return {
        receivedAt: webhookTimeToIso(r.created_at),
        amount: amount ?? null,
        date: pick(params, 'date', 'paymentdate', 'paidat') ?? null,
        payer: pick(params, 'payer', 'payername', 'name') ?? null,
        method: pick(params, 'paymentmethod', 'method') ?? null,
        confirmed: isConfirmed(params, amount),
      };
    });
}

const isWaitingStatus = (v) => {
  const s = String(v ?? '').trim().toLowerCase();
  return s === '' || s === 'waiting for payment';
};
const isPaidStatus = (v) => String(v ?? '').trim().toLowerCase() === 'paid';

// Read-only payment check: the server reads the quote from NocoDB and looks for a
// confirmed payment on the quote's own webhook. Nothing is written anywhere.
async function checkPayment(id) {
  const quote = await getRecord('quotes', id);
  const { Quote_ID: orderNumber, Amount: amount, Payment_Status: status, Quote_Webhook: webhook } = quote.fields;
  if (isPaidStatus(status)) return { outcome: 'already-paid', status: 'Paid' };
  if (!isWaitingStatus(status)) return { outcome: 'not-waiting', status };
  if (!orderNumber || !String(orderNumber).trim()) return { outcome: 'no-number' };
  if (!webhook || !String(webhook).trim()) return { outcome: 'no-webhook' };
  const token = webhookSiteToken(webhook);
  if (!token) return { outcome: 'bad-webhook' };

  const matches = await findPayments(token, String(orderNumber));
  const base = { orderNumber: String(orderNumber), matches };
  const confirmed = matches.filter((m) => m.confirmed);
  if (!confirmed.length) return { outcome: 'not-found', ...base };

  const sameAmount = (m) => {
    const paid = Number(String(m.amount ?? '').replace(',', '.'));
    return typeof amount === 'number' && Number.isFinite(paid) && Math.abs(paid - amount) < 0.005;
  };
  const payment = confirmed.find(sameAmount);
  if (!payment) return { outcome: 'amount-mismatch', ...base, amount };
  return { outcome: 'found', payment, ...base };
}

async function handleCheckPayment(res, rawId) {
  if (!TOKEN) return sendJson(res, 500, { error: 'NOCODB_TOKEN не задано у файлі .env' });
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) return sendJson(res, 400, { error: 'Некоректний номер замовлення' });
  try {
    return sendJson(res, 200, { id, checkedAt: new Date().toISOString(), ...(await checkPayment(id)) });
  } catch (err) {
    if (err instanceof WebhookError) return sendJson(res, 502, { error: err.message });
    if (err instanceof UpstreamError) {
      console.error(`[payments] NocoDB ${err.message}: ${err.detail}`);
      return sendJson(res, 502, { error: err.status === 404 ? 'Замовлення не знайдено в NocoDB.' : describeNetworkError(err) });
    }
    console.error('[payments]', err.message || err);
    return sendJson(res, 502, { error: 'Не вдалося перевірити оплату через несподівану помилку. Спробуйте ще раз.' });
  }
}

/* ---------- Створення та редагування замовлень ---------- */

class InputError extends Error {}

const textField = (max) => (v, label) => {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw new InputError(`Поле «${label}» має бути текстом.`);
  const t = v.trim();
  if (t.length > max) throw new InputError(`Поле «${label}» задовге (максимум ${max} символів).`);
  return t || null;
};

const linkField = (v, label) => {
  if (v === null || v === undefined || v === '') return null;
  const id = Number(v);
  if (!Number.isInteger(id) || id <= 0) throw new InputError(`Некоректне значення поля «${label}».`);
  return { id };
};

// Поля, які інтерфейс може змінювати. Shipment_Status сюди свідомо не входить.
const QUOTE_FIELDS = {
  Quote_ID: { label: 'Номер замовлення', parse: textField(100) },
  'Date/Time': {
    label: 'Дата',
    parse: (v, label) => {
      if (v === null || v === undefined || v === '') return null;
      const ok = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
      if (!ok) throw new InputError(`Поле «${label}» має бути датою у форматі РРРР-ММ-ДД.`);
      return v;
    },
  },
  Amount: {
    label: 'Сума',
    parse: (v, label) => {
      if (v === null || v === undefined || v === '') return null;
      const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
      if (!Number.isFinite(n) || n < 0 || n > 1e12) throw new InputError(`Поле «${label}» має бути невід’ємним числом.`);
      return Math.round(n * 100) / 100;
    },
  },
  Author: { label: 'Автор', parse: textField(200) },
  Notes: { label: 'Примітки', parse: textField(5000) },
  Payment_Status: {
    label: 'Оплата',
    parse: (v, label) => {
      if (v === null || v === undefined || v === '') return null;
      if (!PAYMENT_STATUS_VALUES.includes(v)) throw new InputError(`Невідоме значення поля «${label}».`);
      return v;
    },
  },
  Quote_Webhook: {
    label: 'Веб-хук',
    parse: (v, label) => {
      const t = textField(2000)(v, label);
      if (t === null) return null;
      let u;
      try {
        u = new URL(t);
      } catch {
        throw new InputError(`Поле «${label}» має бути повною адресою, наприклад https://…`);
      }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new InputError(`Поле «${label}» має починатися з https:// або http://.`);
      return t;
    },
  },
  Company: { label: 'Компанія', parse: linkField },
  Contact: { label: 'Контакт', parse: linkField },
  Opportunity: { label: 'Лід', parse: linkField },
};

function parseQuoteInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('Некоректні дані форми.');
  const fields = {};
  for (const [name, spec] of Object.entries(QUOTE_FIELDS)) {
    if (Object.hasOwn(input, name)) fields[name] = spec.parse(input[name], spec.label);
  }
  let products = null;
  if (Object.hasOwn(input, 'Products')) {
    if (!Array.isArray(input.Products) || input.Products.length > 500) throw new InputError('Некоректний список продуктів.');
    products = [...new Set(input.Products.map((v) => linkField(v, 'Продукти').id))];
  }
  return { fields, products };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      return reject(new InputError('Очікується JSON (Content-Type: application/json).'));
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new InputError('Забагато даних у запиті.'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new InputError('Некоректний JSON.'));
      }
    });
    req.on('error', reject);
  });
}

// Записувати можна лише зі сторінки самого застосунку: браузер додає Origin до POST/PATCH,
// а чужі сайти не пройдуть ні цю перевірку, ні CORS-preflight для application/json.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // не браузер (curl тощо) — доступ і так лише з цього комп'ютера
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

const linkIds = (v) => (Array.isArray(v) ? v : v ? [v] : []).map((l) => Number(l.id)).filter(Number.isInteger);

async function syncProducts(id, wanted, current) {
  const have = new Set(current);
  const want = new Set(wanted);
  const add = wanted.filter((p) => !have.has(p));
  const remove = current.filter((p) => !want.has(p));
  if (add.length) await changeLinks('quotes', PRODUCTS_LINK_FIELD, id, add, 'POST');
  if (remove.length) await changeLinks('quotes', PRODUCTS_LINK_FIELD, id, remove, 'DELETE');
}

async function saveQuote(id, input, ctx) {
  const { fields, products } = parseQuoteInput(input);
  if (id === null) {
    if (!fields.Quote_ID) throw new InputError('Вкажіть номер замовлення.');
    const newId = await createRecord('quotes', fields);
    ctx.createdId = newId;
    if (products?.length) await changeLinks('quotes', PRODUCTS_LINK_FIELD, newId, products, 'POST');
    return newId;
  }
  if (Object.hasOwn(fields, 'Quote_ID') && !fields.Quote_ID) throw new InputError('Номер замовлення не може бути порожнім.');
  const expected = typeof input.expectedUpdatedAt === 'string' ? { UpdatedAt: input.expectedUpdatedAt } : undefined;
  const cleared = Object.keys(SINGLE_LINK_FIELDS).filter((name) => Object.hasOwn(fields, name) && fields[name] === null);
  for (const name of cleared) delete fields[name];
  if (Object.keys(fields).length || expected) await updateRecord('quotes', id, fields, expected);
  if (products || cleared.length) {
    const current = await getRecord('quotes', id);
    for (const name of cleared) {
      const linked = linkIds(current.fields[name]);
      if (linked.length) await changeLinks('quotes', SINGLE_LINK_FIELDS[name], id, linked, 'DELETE');
    }
    if (products) await syncProducts(id, products, linkIds(current.fields.Products));
  }
  return id;
}

async function handleSaveQuote(req, res, rawId) {
  if (!TOKEN) return sendJson(res, 500, { error: 'NOCODB_TOKEN не задано у файлі .env' });
  if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Запис дозволено лише зі сторінки застосунку.' });
  const id = rawId === null ? null : Number(rawId);
  if (id !== null && (!Number.isInteger(id) || id <= 0)) return sendJson(res, 400, { error: 'Некоректний номер замовлення' });

  const ctx = { createdId: null };
  try {
    const savedId = await saveQuote(id, await readJsonBody(req), ctx);
    const record = await getRecord('quotes', savedId);
    return sendJson(res, id === null ? 201 : 200, { record });
  } catch (err) {
    if (err instanceof InputError) return sendJson(res, 400, { error: err.message });
    if (err instanceof UpstreamError) {
      console.error(`[quotes] NocoDB ${err.message}: ${err.detail}`);
      const message =
        err.status === 409
          ? 'Замовлення щойно змінили в NocoDB. Оновіть дані й внесіть зміни ще раз.'
          : err.status === 404
            ? 'Замовлення не знайдено в NocoDB.'
            : err.status === 400 || err.status === 422
              ? `NocoDB не прийняв дані: ${err.detail}`
              : describeNetworkError(err);
      // Якщо замовлення вже створено, але далі сталася помилка, повідомляємо його id,
      // щоб інтерфейс відкрив його, а не пропонував створити ще одне.
      return sendJson(res, err.status === 409 ? 409 : 502, { error: message, createdId: ctx.createdId });
    }
    console.error('[quotes]', err);
    return sendJson(res, 502, { error: describeNetworkError(err) });
  } finally {
    // Зв'язки замовлень впливають на всі розділи, тож наступне читання візьме свіжі дані.
    for (const entity of Object.keys(TABLES)) cache.delete(entity);
  }
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function serveStatic(pathname, res) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return sendJson(res, 400, { error: 'Некоректна адреса' });
  }
  if (rel === '/') rel = '/index.html';

  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 403, { error: 'Доступ заборонено' });

  fs.readFile(file, (err, buf) => {
    if (err) return sendJson(res, 404, { error: 'Не знайдено' });
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'POST' && url.pathname === '/api/quotes') return handleSaveQuote(req, res, null);
  const quotePatch = req.method === 'PATCH' && url.pathname.match(/^\/api\/quotes\/([^/]+)$/);
  if (quotePatch) return handleSaveQuote(req, res, quotePatch[1]);

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return sendJson(res, 405, { error: 'Цей метод не підтримується: дозволено лише перегляд, створення й редагування замовлень.' });
  }

  try {
    if (url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, configured: Boolean(TOKEN), entities: Object.keys(TABLES) });
    }

    const match = url.pathname.match(/^\/api\/records\/([a-z]+)$/);
    if (match) {
      const entity = match[1];
      if (!Object.hasOwn(TABLES, entity)) return sendJson(res, 404, { error: 'Невідомий розділ' });
      if (!TOKEN) return sendJson(res, 500, { error: 'NOCODB_TOKEN не задано у файлі .env' });
      return sendJson(res, 200, await getRecords(entity, url.searchParams.has('refresh')));
    }

    const paymentCheck = url.pathname.match(/^\/api\/quotes\/([^/]+)\/payment$/);
    if (paymentCheck) return handleCheckPayment(res, paymentCheck[1]);

    if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Не знайдено' });
    return serveStatic(url.pathname, res);
  } catch (err) {
    if (err instanceof UpstreamError) console.error(`[nocodb] ${err.message}: ${err.detail}`);
    else console.error(err);
    return sendJson(res, 502, { error: describeNetworkError(err) });
  }
});

server.on('error', (err) => {
  if (err.code !== 'EADDRINUSE') throw err;
  console.error(
    `Port ${PORT} is already in use: the UI is probably already running at http://${HOST}:${PORT}.\n` +
      'Stop the other copy (Ctrl+C in its terminal) or start this one on another port, e.g. PORT=5181 in .env.',
  );
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`Quote Order Management UI: http://${HOST}:${PORT}`);
  if (!TOKEN) console.warn('Warning: NOCODB_TOKEN is not set in .env — data requests will fail.');
});
