import type { IncomingMessage } from 'http';

/**
 * Тихий HTTP-лог.
 *
 * По умолчанию лог компактный: одна короткая строка на запрос api, а опрос
 * виджета (история, статус эскалации), health-check и статика лендинга в лог
 * не попадают вовсе. Прежний режим писал заголовки, query, params и ответ на
 * каждый запрос - на лендинге это десятки записей в минуту, в которых тонут
 * настоящие ошибки.
 *
 * Конфигурация модуля здесь не работает: @nestjs-mod/pino читает pinoHttp из
 * своей конфигурационной модели раньше, чем загрузчик наполняет её значениями
 * из forRoot (проверено на рабочем процессе - level и autoLogging игнорируются).
 * Поэтому подкручивается уже собранный экземпляр pino - тот же приём, что и в
 * logger-secrets-mask.ts.
 *
 * Флаги объявлены в AppEnvironments (SITE_15_ - префикс проекта):
 * - SITE_15_LOG_LEVEL=debug возвращает отладочные строки сервисов;
 * - SITE_15_LOG_HTTP_FULL=true включает прежний полный дамп каждого запроса;
 * - SITE_15_LOG_ENVS=true печатает окружение на старте.
 */

/** Pino знает только эти уровни: значение из env сверяется со списком, а не пишется как есть */
const KNOWN_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];
const DEFAULT_LEVEL = 'info';

/** Строки, которые пишет сам pino-http: их и фильтруем, чужие записи не трогаем */
const AUTO_LOG_MESSAGES = new Set(['incoming request', 'request completed', 'request aborted']);

/** Проверки живости и опрос виджетом: штатный фоновый трафик без признаков проблемы */
const QUIET_PATHS = ['/api/landing/chat/history', '/api/landing/chat/escalate-status', '/api/health', '/health', '/readiness', '/liveness'];

/** Минимальный набор полей запроса/ответа вместо дампа заголовков */
type PinoRecord = { req?: unknown; res?: unknown } & Record<string, unknown>;

type PinoLike = {
  level?: string;
  child?: (bindings?: Record<string, unknown>, opts?: Record<string, unknown>) => PinoLike;
} & Record<string, unknown>;

/** Пустая строка из compose-проброса («'${VAR:-}'») считается невыставленной */
function readFlag(value: string | undefined): boolean {
  return /^(1|true|yes)$/i.test((value || '').trim());
}

function isQuietPath(url: string): boolean {
  const path = url.split('?')[0];

  // Лендинг отдаётся этим же процессом, поэтому GET страниц и ассетов - это
  // трафик, который ничего не сообщает о работе чата
  if (QUIET_PATHS.some((prefix) => path.startsWith(prefix))) {
    return true;
  }

  return !path.startsWith('/api/') && !path.startsWith('/swagger');
}

/** Сырой запрос из биндинга pino-http: сериализация ещё не случилось */
function requestUrl(bindings?: Record<string, unknown>): string | null {
  const req = bindings?.req as IncomingMessage | undefined;

  return req && typeof req.url === 'string' ? req.url : null;
}

function compactRecord(record: unknown): unknown {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return record;
  }

  const value = record as PinoRecord;

  if (!value.req && !value.res) {
    return record;
  }

  const next: PinoRecord = { ...value };
  const req = value.req as { id?: string; method?: string; url?: string } | undefined;
  const res = value.res as { statusCode?: number } | undefined;

  if (req) {
    next.req = { id: req.id, method: req.method, url: req.url };
  }

  if (res) {
    next.res = { statusCode: res.statusCode };
  }

  return next;
}

/**
 * Обёрстка уровня логирования дочернего логгера запроса: тихие пути молчат,
 * остальным срезается дамп заголовков. Ошибки (level >= warn) не трогаем - там
 * детали нужнее тишины.
 */
function tuneChild(child: PinoLike, quiet: boolean): PinoLike {
  for (const level of ['info', 'debug', 'trace', 'warn']) {
    const original = child[level];

    if (typeof original !== 'function') {
      continue;
    }

    child[level] = (...args: unknown[]) => {
      const message = args.find((arg) => typeof arg === 'string') as string | undefined;

      if (quiet && message && AUTO_LOG_MESSAGES.has(message)) {
        return child;
      }

      return (original as (...inner: unknown[]) => unknown).apply(child, args.map(compactRecord));
    };
  }

  return child;
}

/** Вешается в preListen (main.ts): приложение собрано, рабочий трафик ещё не пошёл */
export function tuneHttpLogs(loggerService: unknown, env: NodeJS.ProcessEnv = process.env): void {
  const wrapper = loggerService as { logger?: PinoLike } | null;
  const root = wrapper?.logger;

  if (!root || typeof root.child !== 'function') {
    // Структура логгера изменилась - лучше оставить прежний подробный лог, чем
    // молча потерять запросы целиком
    return;
  }

  const configured = (env.SITE_15_LOG_LEVEL || '').trim().toLowerCase();

  if (KNOWN_LEVELS.includes(configured)) {
    root.level = configured;
  } else if (!configured) {
    root.level = DEFAULT_LEVEL;
  }

  if (readFlag(env.SITE_15_LOG_HTTP_FULL)) {
    return;
  }

  const originalChild = root.child.bind(root) as (bindings?: Record<string, unknown>, opts?: Record<string, unknown>) => PinoLike;

  root.child = (bindings, opts) => {
    const child = originalChild(bindings, opts);
    const url = requestUrl(bindings);

    return tuneChild(child, url ? isQuietPath(url) : false);
  };
}

/** Дамп окружения печатаем только по запросу: список переменных - сотни строк на рестарт */
export function shouldPrintApplicationEnvs(env: NodeJS.ProcessEnv = process.env): boolean {
  return readFlag(env.SITE_15_LOG_ENVS) || env.NODE_ENV !== 'production';
}
