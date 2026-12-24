import { INestApplication, LoggerService } from '@nestjs/common';
import { Logger } from 'nestjs-pino';
import { maskLogValue, maskSecrets } from './services/secrets-mask';

const LOG_METHODS = ['log', 'error', 'warn', 'debug', 'verbose'] as const;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function maskArgument(arg: any): any {
  return typeof arg === 'string' ? maskSecrets(arg) : maskLogValue(arg);
}

/**
 * pino решает, что маскировать, в момент создания логгера, а @nestjs-mod/pino не
 * передаёт в него конфигурацию из forRoot (проверено на рабочем экземпляре:
 * level: 'silent' из configuration игнорируется), поэтому оборачивается уже
 * собранный логгер — тот же объект, который модуль ставит в app.useLogger().
 * Автологи pino-http (req/res) идут мимо маскировки: значений переменных
 * окружения в них нет.
 */
export function applySecretsMaskingToLogger(loggerService: LoggerService): void {
  const logger = loggerService as unknown as Record<(typeof LOG_METHODS)[number], (...args: unknown[]) => unknown>;

  for (const level of LOG_METHODS) {
    const original = logger?.[level];
    if (typeof original !== 'function') {
      continue;
    }
    logger[level] = (...args: unknown[]) => original.apply(logger, args.map(maskArgument));
  }
}

/**
 * Подключается в preListen (main.ts): приложение уже собрано, но рабочий трафик
 * ещё не пошёл.
 */
export function maskSecretsInApplicationLogs(app: INestApplication): void {
  applySecretsMaskingToLogger(app.get(Logger));
}
