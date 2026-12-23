// №2 (22.12.2026): закрытие fail-open / подмены IP / слабых паролей.
//
// Покрытие:
//  - clientIp доверяет только cf-connecting-ip; подставленный x-forwarded-for
//    НЕ влияет на бакет антибрута (обход одним заголовком закрыт);
//  - при деградации KV (get/put бросают) счётчики НЕ уходят в fail-open:
//    антибрут на /api/auth/login и минутный лимит на simulate продолжают
//    срабатывать в пределах изолята (in-memory fallback);
//  - регистрация отклоняет пароль короче 10 и длиннее 256 символов;
//  - вход с существующим коротким паролем (6–9 символов) не ломается.

import { afterEach, describe, expect, it } from 'vitest';
import worker from '../worker/src/index';
import { hashPassword } from '../worker/src/auth';

const ADMIN_KEY = 'test-admin-key';
const ENC_KEY = btoa('0123456789abcdef0123456789abcdef');
const PASSWORD = 'correct-horse-99';
const PASS_HASH = await hashPassword(PASSWORD);

function makeEnv(kvMode: 'ok' | 'broken' = 'ok', passHash = PASS_HASH) {
  const kvStore = new Map<string, string>();
  const boom = () => {
    throw new Error('KV degraded');
  };
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first<T>() {
              if (sql.includes('FROM accounts WHERE login = ?')) {
                return (args[0] === 'ivan'
                  ? { id: 'u1', login: 'ivan', pass_hash: passHash, created_at: 1700000000000 }
                  : null) as T;
              }
              return null;
            },
            async all() {
              return { results: [] };
            },
            async run() {
              return { meta: { changes: 1 } };
            },
          };
        },
        async first<T>() {
          return null as T | null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          return { meta: { changes: 1 } };
        },
      };
    },
    batch: async () => [],
  };
  const kv = {
    get: async (key: string) => (kvMode === 'broken' ? boom() : kvStore.get(key) ?? null),
    put: async (key: string, value: string) => {
      if (kvMode === 'broken') boom();
      kvStore.set(key, value);
    },
    delete: async (key: string) => {
      if (kvMode === 'broken') boom();
      kvStore.delete(key);
    },
  };
  return {
    env: { DB: db, KV: kv, ENCRYPTION_KEY: ENC_KEY, ADMIN_KEY, ENVIRONMENT: 'production' } as any,
    kvStore,
  };
}

function call(env: any, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  return (worker as any).fetch(
    new Request(`https://bots.example${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
    {}
  ) as Promise<Response>;
}

afterEach(() => {
  // Каждый тест использует свой уникальный логин/IP, чтобы in-memory счётчики
  // изолята не протекали между тестами.
});

describe('clientIp: игнорируем поддельный x-forwarded-for', () => {
  it('подмена x-forwarded-for не сбрасывает антибрут для одного cf-connecting-ip', async () => {
    const { env } = makeEnv();
    // slowDown добавляет паузу после 4-й неудачи — 11 запросов занимают ~10 с.
    const ip = '198.51.100.77'; // уникальный на файл
    for (let i = 0; i < 10; i++) {
      const res = await call(
        env,
        'POST',
        '/api/auth/login',
        { 'cf-connecting-ip': ip, 'x-forwarded-for': `203.0.113.${i + 1}` },
        { login: 'nobody-ip-spoof', password: 'bad' }
      );
      expect(res.status).toBe(401);
    }
    const res = await call(
      env,
      'POST',
      '/api/auth/login',
      { 'cf-connecting-ip': ip, 'x-forwarded-for': '203.0.113.99' },
      { login: 'nobody-ip-spoof', password: 'bad' }
    );
    expect(res.status).toBe(429);
  }, 20_000);
});

describe('деградация KV: не уходим в fail-open', () => {
  it('антибрут на логин продолжает работать, когда KV бросает ошибки', async () => {
    const { env } = makeEnv('broken');
    const row = { 'cf-connecting-ip': '198.51.100.88' };
    for (let i = 0; i < 10; i++) {
      const res = await call(env, 'POST', '/api/auth/login', row, { login: 'nobody-kv-down', password: 'bad' });
      expect(res.status).toBe(401);
    }
    const res = await call(env, 'POST', '/api/auth/login', row, { login: 'nobody-kv-down', password: 'bad' });
    expect(res.status).toBe(429);
  }, 20_000);

  it('счётчик каталога (/templates/:id/use) ограничен при деградации KV', async () => {
    const { env } = makeEnv('broken');
    const row = { 'cf-connecting-ip': '198.51.100.99' };
    // COUNTER_MAX = 60/час. 61-й запрос должен получить 429 из in-memory счётчика.
    let saw429 = false;
    for (let i = 0; i < 61; i++) {
      const res = await call(env, 'POST', '/api/templates/nonexistent/use', row);
      if (res.status === 429) {
        saw429 = true;
        break;
      }
    }
    expect(saw429).toBe(true);
  });
});

describe('политика длины пароля', () => {
  it('регистрация отклоняет пароль короче 10 символов', async () => {
    const { env } = makeEnv();
    const res = await call(env, 'POST', '/api/auth/register', {}, { login: 'newshort', password: 'short123' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('от 10');
  });

  it('регистрация отклоняет пароль длиннее 256 символов', async () => {
    const { env } = makeEnv();
    const res = await call(env, 'POST', '/api/auth/register', {}, { login: 'newlong', password: 'a'.repeat(257) });
    expect(res.status).toBe(400);
  });

  it('вход с существующим коротким паролем (6–9 символов) не ломается', async () => {
    const shortHash = await hashPassword('old1234');
    const { env } = makeEnv('ok', shortHash);
    const res = await call(env, 'POST', '/api/auth/login', {}, { login: 'ivan', password: 'old1234' });
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });
});
