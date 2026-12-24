import { Injectable, Logger } from '@nestjs/common';
import { execFileSync } from 'child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'fs';
import { hostname, tmpdir } from 'os';
import { join } from 'path';
import { AppEnvironments } from '../app.environments';
import { rootFolder } from '../../environments/environment';
import { customFetchProxyFirst, describeError } from './fetch-with-file-cache';

/**
 * Уведомление в чат поддержки о запуске сервера. Деплой и перезапуск снаружи
 * выглядят одинаково (сайт просто некоторое время недоступен), поэтому сигнал
 * уходит в Telegram сразу после того, как приложение начало слушать порт.
 */
@Injectable()
export class DeployNotificationService {
  private readonly logger = new Logger(DeployNotificationService.name);

  constructor(private readonly appEnvironments: AppEnvironments) {}

  /**
   * Вызывается из postListen основного приложения: к этому моменту порт уже
   * открыт, значит сайт действительно работает. Отправка в фоне - старт
   * сервера не должен ждать Telegram и тем более падать из-за него.
   */
  notifyDeploy(): void {
    // Локальный nx serve перезапускается на каждое изменение кода, и такие
    // запуски - не деплой: уведомляем только production-контейнер.
    if (process.env.NODE_ENV !== 'production') {
      this.logger.debug(
        `NODE_ENV=${process.env.NODE_ENV || 'не задано'}, уведомление о деплое отправляется только в production`,
      );
      return;
    }

    const botToken = this.appEnvironments.landingBotToken;
    const chatId = this.appEnvironments.landingChatId;

    if (!botToken || !chatId) {
      this.logger.debug('SITE_15_LANDING_BOT_TOKEN/SITE_15_LANDING_CHAT_ID не заданы, уведомление о деплое пропущено');
      return;
    }

    void this.send(botToken, chatId).catch((error) => {
      this.logger.warn(`Уведомление о деплое не отправлено: ${describeError(error)}`);
    });
  }

  private async send(botToken: string, chatId: string): Promise<void> {
    const startedAt = new Date();
    const builtAt = this.buildTime();
    const commit = this.commitLabel();
    // Один и тот же бандл (например, после аварийного рестарта контейнера)
    // не должен присылать повторное уведомление о деплое.
    const fingerprint = `${builtAt?.getTime() ?? 'unknown'}|${commit ?? ''}`;

    if (this.alreadyNotified(fingerprint)) {
      this.logger.debug('Уведомление о деплое для этой сборки уже отправлялось');
      return;
    }

    const response = await customFetchProxyFirst(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: 'POST',
        timeout: 10000,
        headers: { 'Content-Type': 'application/json' },
        data: {
          chat_id: -1 * +chatId,
          text: this.buildMessage(startedAt, builtAt, commit),
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        },
      },
      true,
    );

    const result = await response.json().catch(() => null);

    if (!result?.ok) {
      throw new Error(result?.description || `HTTP ${response.status}`);
    }

    this.markNotified(fingerprint);
    this.logger.log(`Уведомление о деплое отправлено в Telegram (chat ${chatId})`);
  }

  private alreadyNotified(fingerprint: string): boolean {
    try {
      return readFileSync(this.notifiedMarkerFile(), 'utf8').trim() === fingerprint;
    } catch {
      return false;
    }
  }

  private markNotified(fingerprint: string): void {
    try {
      writeFileSync(this.notifiedMarkerFile(), fingerprint);
    } catch (error) {
      this.logger.debug(`Не удалось сохранить отметку об уведомлении: ${describeError(error)}`);
    }
  }

  private notifiedMarkerFile(): string {
    return join(tmpdir(), 'site15-deploy-notified');
  }

  private buildMessage(startedAt: Date, builtAt: Date | null, commit: string | null): string {
    const lines = [
      '🚀 <b>site15.ru задеплоен и запущен</b>',
      '',
      `<b>Запуск:</b> ${this.formatMoscowTime(startedAt)} (МСК)`,
    ];

    if (builtAt) {
      lines.push(`<b>Сборка:</b> ${this.formatMoscowTime(builtAt)} (МСК)`);
    }

    if (commit) {
      lines.push(`<b>Коммит:</b> <code>${this.escapeHtml(commit)}</code>`);
    }

    lines.push(`<b>Окружение:</b> ${this.escapeHtml(process.env.NODE_ENV || 'не задано')}`);
    lines.push(`<b>Хост:</b> ${this.escapeHtml(hostname())}`);
    lines.push(`<b>Порт:</b> ${this.escapeHtml(process.env.SITE_15_PORT || '3000')}`);
    lines.push('', '<a href="https://site15.ru">Открыть сайт</a>');

    return lines.join('\n');
  }

  /** Время сборки бандла: по нему видно, что на сервер приехал именно новый код */
  private buildTime(): Date | null {
    try {
      const mainFile = join(__dirname, 'main.js');
      if (!existsSync(mainFile)) {
        return null;
      }
      const stats = statSync(mainFile);
      return stats.mtime > new Date(0) ? stats.mtime : null;
    } catch {
      return null;
    }
  }

  /**
   * Короткий хеш и заголовок последнего коммита: в собранном контейнере .git
   * может отсутствовать, поэтому ошибка чтения - штатная ситуация. Значение
   * можно задать и явно через SITE_15_DEPLOY_COMMIT.
   */
  private commitLabel(): string | null {
    const fromEnv = (process.env.SITE_15_DEPLOY_COMMIT || '').trim();
    if (fromEnv) {
      return fromEnv;
    }

    try {
      const output = execFileSync('git', ['log', '-1', '--format=%h %s'], {
        cwd: rootFolder,
        timeout: 1500,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return output || null;
    } catch {
      return null;
    }
  }

  private formatMoscowTime(date: Date): string {
    try {
      return date.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
    } catch {
      return date.toLocaleString('ru-RU');
    }
  }

  private escapeHtml(value: string): string {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
}
