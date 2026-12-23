// tools/smoke-live.mjs — живой smoke-прогон критических путей прода.
//
// Зачем: 1600+ юнит-тестов не подтверждают, что прод реально отвечает и что
// вебхуки ботов не остались привязаны к старому домену (именно так сломался
// переезд с dpdns.org). Скрипт только читает состояние, НИЧЕГО не меняет в БД
// и не отправляет сообщения пользователям.
//
// Запуск: node tools/smoke-live.mjs
// Токены тестовых ботов читаются из E:\secrets\bots.env (TEST_BOT_TOKEN*),
// в выводе и логах НЕ печатаются. Код выхода: 0 = все FAIL-проверки пройдены,
// 1 = есть сбой критического пути (WARN не роняет код выхода).

import { readFileSync } from 'node:fs';

const WEB = process.env.SMOKE_WEB_URL || 'https://bots-constructor-web.pages.dev';
const API = process.env.SMOKE_API_URL || 'https://bots-constructor.vinogradovilya4060.workers.dev';
const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const TIMEOUT_MS = 12_000;

function loadSecrets() {
  const env = {};
  const file = process.env.CLOUDFLARE_SECRETS_FILE || 'E:\\secrets\\bots.env';
  try {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch {
    /* файл отсутствует — проверяем только HTTP-пути */
  }
  return env;
}

const results = [];
function record(name, ok, detail, level = 'FAIL') {
  results.push({ name, ok, detail, level });
  const tag = ok ? 'ok  ' : level === 'WARN' ? 'WARN' : 'FAIL';
  console.log(`${tag} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function get(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text().catch(() => '');
  return { status: res.status, headers: res.headers, text };
}

async function check(name, fn) {
  try {
    const r = await fn();
    record(name, r.ok, r.detail, r.level);
  } catch (e) {
    record(name, false, e.message);
  }
}

async function main() {
  console.log(`smoke: WEB=${WEB} API=${API}`);

  await check('Pages: главная отдаётся', async () => {
    const r = await get(WEB + '/');
    const ok = r.status === 200 && /<!doctype html/i.test(r.text) && !r.text.includes('dpdns.org');
    return { ok, detail: `HTTP ${r.status}, ${r.text.length} байт${r.text.includes('dpdns.org') ? ', найден dpdns.org' : ''}` };
  });

  await check('Worker: корень отвечает', async () => {
    const r = await get(API + '/');
    const ok = r.status < 500;
    return { ok, detail: `HTTP ${r.status}` };
  });

  await check('API: /api/auth/me живой (401 без сессии)', async () => {
    const r = await get(API + '/api/auth/me');
    return { ok: r.status === 401, detail: `HTTP ${r.status}` };
  });

  await check('API: POST /p/:token живой (404 на несуществующий токен)', async () => {
    const r = await get(API + '/p/smoke-nonexistent-token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    return { ok: r.status === 404 && /not found/i.test(r.text), detail: `HTTP ${r.status}` };
  });

  await check('API: /m/ рантайм живой (404 на несуществующий апп)', async () => {
    const r = await get(API + '/m/smoke-nonexistent/smoke-nonexistent');
    return { ok: r.status === 404, detail: `HTTP ${r.status}` };
  });

  const secrets = loadSecrets();
  const tokens = Object.keys(secrets).filter((k) => /^TEST_BOT_TOKEN\d*$/.test(k));
  if (!tokens.length) {
    record('Telegram: привязка вебхуков тестовых ботов', true, 'нет TEST_BOT_TOKEN в secrets — пропущено', 'WARN');
  } else {
    for (const key of tokens) {
      await check(`Telegram: ${key} getMe + getWebhookInfo`, async () => {
        const token = secrets[key];
        const me = await get(`https://api.telegram.org/bot${token}/getMe`);
        const info = await get(`https://api.telegram.org/bot${token}/getWebhookInfo`);
        if (!me.text.startsWith('{') || !info.text.startsWith('{')) throw new Error('не JSON от Telegram API');
        const m = JSON.parse(me.text);
        const w = JSON.parse(info.text);
        if (!m.ok || !w.ok) throw new Error(m.description || w.description || 'Telegram API error');
        const url = w.result?.url || '';
        const err = w.result?.last_error_message || '';
        const drift = url && !url.startsWith(API + '/');
        const ok = !drift && !err;
        const detail = [
          `@${m.result?.username || '?'}`,
          url ? `webhook=${url.replace(API, '<API>')}` : 'webhook не задан',
          drift ? 'ЧУЖОЙ ОРИГИН (дрейф домена!)' : '',
          err ? `last_error=${err}` : '',
        ].filter(Boolean).join('; ');
        return { ok, detail, level: drift ? 'FAIL' : 'WARN' };
      });
    }
  }

  const failed = results.filter((r) => !r.ok && r.level === 'FAIL');
  const warns = results.filter((r) => !r.ok && r.level === 'WARN');
  console.log(`\nитог: ${results.length - failed.length - warns.length} ok, ${warns.length} warn, ${failed.length} fail`);
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error('FAIL smoke-live:', e.message);
  process.exit(1);
});
