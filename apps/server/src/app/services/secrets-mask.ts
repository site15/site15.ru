import { getEnvModelMetadata } from '@nestjs-mod/common';
import { AppEnvironments } from '../app.environments';

/**
 * Консоль сервера не должна показывать значения переменных, помеченных
 * hideValueFromOutputs: они попадают в вывод напрямую (logger.debug с URL
 * прокси), внутрь чужих сообщений (axiosError.config.url с токеном бота) и в
 * объекты ошибок. Поэтому фильтруется весь вывод, а не отдельные места.
 */
const MASK = '***';
/** Короткие значения маскировать нельзя — они встретятся в любом тексте. */
const MIN_SECRET_LENGTH = 6;
/** Прокси и базы данных хранят пароль прямо в URL. */
const URL_CREDENTIALS = /\/\/([^/@:?\s]+):([^/@\s]{3,})@/g;
const MAX_WALK_DEPTH = 6;

/** Значения скрытых переменных, длинные вперёд: короткое может быть подстрокой длинного. */
let hiddenValues: string[] = [];

/** Имя переменной окружения собирается так же, как форматтер dotenv: PREFIX + SCREAMING_SNAKE. */
function toEnvName(originalName: string): string {
  return `SITE_15_${originalName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}`;
}

/**
 * Вызывается вместе с установкой окружения (setAppEnvironments) — до bootstrap
 * значений ещё нет, но секреты утекают только в рабочих логах.
 */
export function registerHiddenEnvValues(appEnvironments?: Partial<AppEnvironments> | null): void {
  const { modelPropertyOptions } = getEnvModelMetadata(AppEnvironments as never);
  const values: string[] = [];

  for (const option of modelPropertyOptions) {
    if (!option.hideValueFromOutputs || !option.originalName) {
      continue;
    }
    const fromEnvironment = appEnvironments?.[option.originalName as keyof AppEnvironments];
    const candidate = (typeof fromEnvironment === 'string' ? fromEnvironment : undefined) ?? process.env[toEnvName(option.originalName)];
    const value = typeof candidate === 'string' ? candidate.trim() : undefined;

    if (value && value.length >= MIN_SECRET_LENGTH) {
      values.push(value);
    }
  }

  hiddenValues = [...new Set(values)].sort((a, b) => b.length - a.length);
}

export function maskSecrets(value: string): string {
  let masked = value;

  // Сначала точные значения: если сначала вырезать пароль из URL, переменная
  // перестанет узнаваться и в выводе останутся хост с логином.
  for (const secret of hiddenValues) {
    masked = masked.split(secret).join(MASK);
  }

  return masked.replace(URL_CREDENTIALS, `//$1:${MASK}@`);
}

function walk(value: unknown, depth: number, seen: Set<unknown>): unknown {
  if (typeof value === 'string') {
    return maskSecrets(value);
  }
  if (value === null || typeof value !== 'object' || depth >= MAX_WALK_DEPTH || seen.has(value)) {
    return value;
  }
  seen.add(value);
  if (value instanceof Error) {
    return { name: value.name, message: maskSecrets(value.message), stack: value.stack ? maskSecrets(value.stack) : undefined };
  }
  if (Array.isArray(value)) {
    return value.map((item) => walk(item, depth + 1, seen));
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, walk(item, depth + 1, seen)])
  );
}

/**
 * Прямой обход аргумента лога: строки, вложенные поля и сообщения ошибок.
 * Нужен обёртке логгера (logger-secrets-mask.ts) и явным console-выводам.
 */
export function maskLogValue(value: unknown): unknown {
  return walk(value, 0, new Set());
}
