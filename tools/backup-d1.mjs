// tools/backup-d1.mjs — ежедневный бэкап продовой D1 bots_constructor.
//
// Зачем: D1 time travel включён платформой, но глубина зависит от тарифа CF,
// а полный откат (time_travel/restore) разрушающий. Экспорт SQL-дампа через
// официальный Cloudflare REST API даёт независимую копию, которую можно
// восстановить даже при смене аккаунта/блокировке зоны.
//
// Запуск (токен и account_id читаем из E:\secrets\bots.env, в репо не кладём):
//   node tools/backup-d1.mjs
// Результат: backups/d1-YYYY-MM-DDTHH-MM-SS.sql + ротация (держать последние KEEP).
// Требует: Node 18+ (global fetch), CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID.
// Дополнительно: проверяет, что дамп не пустой и содержит CREATE TABLE.

import { readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const OUT_DIR = join(ROOT, 'backups');
const KEEP = Number(process.env.BACKUP_KEEP ?? 14);
const DB = process.env.D1_DATABASE ?? 'bots_constructor';

function loadSecrets() {
  const env = {};
  // Формат E:\secrets\bots.env: KEY=VALUE по строке (допустимы комментарии #).
  const candidates = [process.env.CLOUDFLARE_SECRETS_FILE, 'E:\\secrets\\bots.env'].filter(Boolean);
  for (const file of candidates) {
    try {
      for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$/);
        if (m && !env[m[1]]) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    } catch {
      /* файл отсутствует — берём из process.env */
    }
  }
  return env;
}

function loadWranglerAccountId() {
  try {
    const toml = readFileSync(join(ROOT, 'worker', 'wrangler.toml'), 'utf8');
    return toml.match(/^\s*account_id\s*=\s*"([^"]+)"/m)?.[1] ?? '';
  } catch {
    return '';
  }
}

const secrets = loadSecrets();
const token = process.env.CLOUDFLARE_API_TOKEN || secrets.CLOUDFLARE_API_TOKEN;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || secrets.CLOUDFLARE_ACCOUNT_ID || loadWranglerAccountId();
if (!token || !accountId) {
  console.error('Нет CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID (ни в env, ни в E:\\secrets\\bots.env)');
  process.exit(1);
}

const api = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database`;
const headers = { Authorization: `Bearer ${token}` };

async function main() {
  // 1. Узнаём database_id по имени.
  const listRes = await fetch(api, { headers });
  const list = await listRes.json();
  if (!list.success) throw new Error(`список D1: ${JSON.stringify(list.errors)}`);
  const db = (list.result ?? []).find((d) => d.name === DB);
  if (!db) throw new Error(`БД ${DB} не найдена в аккаунте ${accountId}`);

  // 2. Экспорт дампа: CF D1 API работает в режиме polling —
  //    POST /export с {"output_format":"polling"} → 202 + at_bookmark,
  //    затем повторяем POST с current_bookmark, пока не придёт 200 complete
  //    с signed_url (https://developers.cloudflare.com/api/d1/methods/export/).
  //    Экспорт на время блокирует D1, поэтому polling обязателен (иначе CF
  //    автоматически отменит задачу).
  const exportUrl = `${api}/${db.uuid}/export`;
  const postExport = async (body) => {
    const r = await fetch(exportUrl, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!j.success) throw new Error(`экспорт HTTP ${r.status}: ${JSON.stringify(j.errors)}`);
    return { status: r.status, result: j.result || {} };
  };
  let step = await postExport({ output_format: 'polling' });
  const started = Date.now();
  const POLL_MS = 2000;
  const MAX_WAIT_MS = 5 * 60_000;
  while (step.status === 202 || step.result.status === 'active') {
    if (Date.now() - started > MAX_WAIT_MS) throw new Error('экспорт D1 не завершился за 5 минут');
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    step = await postExport({ output_format: 'polling', current_bookmark: step.result.at_bookmark });
  }
  if (step.result.status !== 'complete' || !step.result.result?.signed_url) {
    throw new Error(`экспорт завершился не успешно: ${step.result.error || step.result.status}`);
  }
  const dl = await fetch(step.result.result.signed_url, { signal: AbortSignal.timeout(60_000) });
  if (!dl.ok) throw new Error(`скачивание дампа HTTP ${dl.status}`);
  const sql = await dl.text();
  if (sql.length < 100 || !/CREATE TABLE/i.test(sql)) {
    throw new Error(`дамп подозрительно мал или без CREATE TABLE (${sql.length} байт) — не перезаписываем архив`);
  }

  // 3. Пишем файл с меткой времени.
  mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = join(OUT_DIR, `d1-${stamp}.sql`);
  writeFileSync(file, sql, 'utf8');
  console.log(`ok   ${file} (${(statSync(file).size / 1024).toFixed(1)} КБ)`);

  // 4. Ротация: оставляем последние KEEP дампов.
  const files = readdirSync(OUT_DIR)
    .filter((f) => /^d1-.*\.sql$/.test(f))
    .sort()
    .reverse();
  for (const old of files.slice(KEEP)) {
    unlinkSync(join(OUT_DIR, old));
    console.log(`drop ${old} (ротация > ${KEEP})`);
  }
}

main().catch((e) => {
  console.error('FAIL backup-d1:', e.message);
  process.exit(1);
});
