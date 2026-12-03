'use strict';

/* ==========================================================================
   校历站点服务端
   - 托管静态文件（index.html / css / js / 图片）
   - /api/stations  返回车站列表与 12306 当前预售期
   - /api/trains    代理 12306 余票查询并解析成结构化数据
   ========================================================================== */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 8000);
const HOST = '0.0.0.0';

const PRESALE_DAYS = 15;          // 12306 当前预售期（含当天）
const UPSTREAM_TIMEOUT_MS = 15000;
const CACHE_TTL_MS = 60 * 1000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const REFERER = 'https://kyfw.12306.cn/otn/leftTicket/init';

/* ---------------------------- 静态文件 ---------------------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/* ---------------------------- 车站数据 ---------------------------- */
let stations = [];
const stationByCode = new Map();
const stationByName = new Map();

try {
  const raw = fs.readFileSync(path.join(ROOT, 'data', 'stations.json'), 'utf8');
  stations = JSON.parse(raw);
  for (const s of stations) {
    if (s.c && !stationByCode.has(s.c)) stationByCode.set(s.c, s.n);
    if (s.n && !stationByName.has(s.n)) stationByName.set(s.n, s);
  }
} catch (err) {
  console.error('[stations] load failed:', err.message);
}

/* ---------------------------- 日期工具（北京时间） ---------------------------- */
function todayInShanghai() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDaysStr(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

function presaleRange() {
  const start = todayInShanghai();
  return { start, end: addDaysStr(start, PRESALE_DAYS - 1) };
}

/* ---------------------------- 12306 请求 ---------------------------- */
let cookieCache = { value: '', at: 0 };

async function getUpstreamCookie() {
  if (cookieCache.value && Date.now() - cookieCache.at < 5 * 60 * 1000) {
    return cookieCache.value;
  }
  const res = await fetch(REFERER, {
    headers: { 'User-Agent': UA, Referer: REFERER },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const list =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter(Boolean);
  const value = list.map((c) => c.split(';')[0]).join('; ');
  cookieCache = { value, at: Date.now() };
  return value;
}

async function queryUpstream(date, fromCode, toCode) {
  const url =
    'https://kyfw.12306.cn/otn/leftTicket/query' +
    '?leftTicketDTO.train_date=' + encodeURIComponent(date) +
    '&leftTicketDTO.from_station=' + encodeURIComponent(fromCode) +
    '&leftTicketDTO.to_station=' + encodeURIComponent(toCode) +
    '&purpose_codes=ADULT';

  const cookie = await getUpstreamCookie();
  const headers = {
    'User-Agent': UA,
    Referer: REFERER,
    Accept: 'application/json, text/javascript, */*; q=0.01',
    'X-Requested-With': 'XMLHttpRequest',
  };
  if (cookie) headers.Cookie = cookie;

  const res = await fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const text = await res.text();

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    const err = new Error('12306 返回了验证页面，请稍后重试');
    err.code = 'UPSTREAM_BLOCKED';
    throw err;
  }

  const list = json && json.data && json.data.result;
  if (!Array.isArray(list)) {
    const err = new Error('12306 未返回车次数据，请稍后重试');
    err.code = 'UPSTREAM_EMPTY';
    throw err;
  }
  return list;
}

function seatValue(v) {
  if (v === undefined || v === null || v === '') return '';
  if (v === '有') return '有';
  if (v === '无') return '无';
  if (/^\d+$/.test(v)) return v;
  return '';
}

function parseTrain(item) {
  const f = item.split('|');
  if (f.length < 33) return null;
  return {
    code: f[3],
    fromCode: f[6],
    toCode: f[7],
    fromStation: stationByCode.get(f[6]) || f[6],
    toStation: stationByCode.get(f[7]) || f[7],
    depart: f[8],
    arrive: f[9],
    duration: f[10],
    canBuy: f[11] === 'Y',
    seats: {
      ze: seatValue(f[30]),
      zy: seatValue(f[31]),
      swz: seatValue(f[32]),
      wz: seatValue(f[26]),
      yz: seatValue(f[29]),
      yw: seatValue(f[28]),
    },
  };
}

/* ---------------------------- 结果缓存 ---------------------------- */
const cache = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value) {
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 200) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
}

/* ---------------------------- HTTP 工具 ---------------------------- */
function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  let rel = decoded === '/' ? '/index.html' : decoded;
  const target = path.normalize(path.join(ROOT, rel));
  if (!target.startsWith(ROOT + path.sep) && target !== ROOT) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let filePath = target;
  try {
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
    }
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const isAsset = ['.jpg', '.jpeg', '.png', '.svg', '.ico'].includes(ext);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': isAsset ? 'public, max-age=604800' : 'no-cache',
    });
    res.end(buf);
  });
}

/* ---------------------------- API ---------------------------- */
async function handleStations(res) {
  const presale = presaleRange();
  sendJson(res, 200, { ok: true, stations, presale });
}

async function handleTrains(res, url) {
  const date = (url.searchParams.get('date') || '').trim();
  const from = (url.searchParams.get('from') || '').trim().toUpperCase();
  const to = (url.searchParams.get('to') || '').trim().toUpperCase();
  const presale = presaleRange();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    sendJson(res, 400, { ok: false, code: 'BAD_DATE', message: '日期格式不正确' });
    return;
  }
  if (!stationByCode.has(from) || !stationByCode.has(to)) {
    sendJson(res, 400, { ok: false, code: 'BAD_STATION', message: '车站不存在，请重新选择' });
    return;
  }
  if (from === to) {
    sendJson(res, 400, { ok: false, code: 'SAME_STATION', message: '出发站与到达站不能相同' });
    return;
  }
  if (date < presale.start) {
    sendJson(res, 200, {
      ok: false,
      code: 'DATE_PASSED',
      message: '该日期已过，无法查询',
      presale,
    });
    return;
  }
  if (date > presale.end) {
    sendJson(res, 200, {
      ok: false,
      code: 'OUT_OF_PRESALE',
      message: '该日期暂未开售',
      presale,
    });
    return;
  }

  const key = date + '|' + from + '|' + to;
  const cached = cacheGet(key);
  if (cached) {
    sendJson(res, 200, { ...cached, cached: true, presale });
    return;
  }

  try {
    const list = await queryUpstream(date, from, to);
    const trains = list.map(parseTrain).filter(Boolean);
    const result = {
      ok: true,
      date,
      from: { code: from, name: stationByCode.get(from) },
      to: { code: to, name: stationByCode.get(to) },
      count: trains.length,
      trains,
    };
    cacheSet(key, result);
    sendJson(res, 200, { ...result, presale });
  } catch (err) {
    const code = err.code || 'UPSTREAM_ERROR';
    const message =
      err.name === 'TimeoutError' || err.name === 'AbortError'
        ? '12306 响应超时，请稍后重试'
        : err.message || '查询失败，请稍后重试';
    console.error('[trains]', code, message);
    sendJson(res, 502, { ok: false, code, message, presale });
  }
}

/* ---------------------------- 启动 ---------------------------- */
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/api/stations') {
    handleStations(res).catch(() => sendJson(res, 500, { ok: false, message: '服务异常' }));
    return;
  }
  if (url.pathname === '/api/trains') {
    handleTrains(res, url).catch(() => sendJson(res, 500, { ok: false, message: '服务异常' }));
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    sendJson(res, 404, { ok: false, message: '接口不存在' });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end();
    return;
  }
  serveStatic(req, res, url.pathname);
});

server.listen(PORT, HOST, () => {
  console.log('server listening on http://' + HOST + ':' + PORT);
});
