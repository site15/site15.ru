import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AppEnvironments } from '../app.environments';
import { customFetchWithDirectFallback } from './fetch-with-file-cache';
import { TelegramEscalationService } from './telegram-escalation.service';

/**
 * Telegram отдаёт сообщения бота в виде обновлений, и снимает их очереди только
 * тогда, когда их забрали. Держим offset последнего обработанного update_id:
 * перезапуск вернёт неотобранные, а не начнёт историю с нуля.
 */
const LONG_POLL_TIMEOUT_S = 25;
/** Пауза после сбоя: без неё error-лог разрастётся за минуту */
const ERROR_BACKOFF_MS = 5000;
/** Сколько update_id помнить: защита от повтора при падении между выборкой и ack */
const SEEN_LIMIT = 500;

interface TelegramUser {
  id?: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

interface TelegramMessage {
  message_id?: number;
  chat?: { id?: number };
  from?: TelegramUser;
  text?: string;
  caption?: string;
  reply_to_message?: { message_id?: number };
}

interface TelegramUpdate {
  update_id?: number;
  message?: TelegramMessage;
}

/**
 * Обратный ход эскалации: ответы оператора из чата поддержки возвращаются
 * посетителю в виджет на сайте.
 *
 * Долгий опрос getUpdates, а не webhook: инстанс сервера один, публичного HTTPS
 * эндпоинта для локального запуска нет, а настройка webhook вырезала бы очередь
 * для всех остальных потребителей. Второй экземпляр сервиса на этом же боте
 * ломает доставку - при переходе на несколько процессов опрос надо оставить за
 * одним (или перевести приём на webhook).
 */
@Injectable()
export class TelegramUpdatesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelegramUpdatesService.name);
  private offset = 0;
  private running = false;
  private wake: (() => void) | null = null;
  private readonly seen = new Set<number>();

  constructor(
    private readonly appEnvironments: AppEnvironments,
    private readonly telegramEscalationService: TelegramEscalationService,
  ) {}

  onModuleInit(): void {
    const botToken = this.appEnvironments.landingBotToken;
    const chatId = this.appEnvironments.landingChatId;

    if (!botToken || !chatId) {
      this.logger.warn('SITE_15_LANDING_BOT_TOKEN/SITE_15_LANDING_CHAT_ID не заданы, приём ответов оператора выключен');
      return;
    }

    this.running = true;
    void this.loop();
    this.logger.log(`Приём ответов оператора включён (chat ${chatId})`);
  }

  onModuleDestroy(): void {
    this.running = false;
    this.wake?.();
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        await this.pollOnce();
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.logger.warn(`[telegram] getUpdates не отработал: ${reason}`);
        await this.sleep(ERROR_BACKOFF_MS);
      }
    }
  }

  /**
   * Одна итерация опроса. Дожидаться ответа сервера нельзя: update приходит в
   * течение LONG_POLL_TIMEOUT_S, а остановка процесса должна быть быстрой.
   */
  private async pollOnce(): Promise<void> {
    const botToken = this.appEnvironments.landingBotToken;
    const chatId = this.appEnvironments.landingChatId;
    const abort = new AbortController();
    const stopEarly = () => abort.abort();

    this.wake = stopEarly;

    try {
      const response = await this.withDeadline(
        customFetchWithDirectFallback(
          `https://api.telegram.org/bot${botToken}/getUpdates`,
          {
            method: 'POST',
            // Немного поверх серверного ожидания: иначе нормальный таймаут
            // площадки выглядит как сетевой сбой и дерёт лог
            timeout: (LONG_POLL_TIMEOUT_S + 10) * 1000,
            signal: abort.signal,
            // Напрямую: api.telegram.org достижим из сети сервера, а прокси держит
            // незакрытый CONNECT, на котором timeout axios не считает - опрос
            // залипал навсегда и ответы оператора просто не доходили
            proxy: false,
            headers: { 'Content-Type': 'application/json' },
            data: {
              offset: this.offset || undefined,
              timeout: LONG_POLL_TIMEOUT_S,
              allowed_updates: ['message'],
            },
          },
          true,
        ),
        LONG_POLL_TIMEOUT_S * 1000 + 20000,
        'getUpdates не ответил за отведённое время',
      );

      const result = await response.json();

      if (!result.ok) {
        // 409 означает, что очередь уже читает webhook или второй инстанс:
        // крутиться на месте бессмысленно, подождём и попробуем снова
        throw new Error(result.description || `HTTP ${response.status}`);
      }

      const updates: TelegramUpdate[] = Array.isArray(result.result) ? result.result : [];

      for (const update of updates) {
        if (update.update_id) {
          if (this.seen.has(update.update_id)) {
            continue;
          }

          this.seen.add(update.update_id);

          if (this.seen.size > SEEN_LIMIT) {
            this.seen.delete(Math.min(...this.seen));
          }
        }

        this.handleUpdate(update, Number(chatId));

        if (update.update_id && update.update_id >= this.offset) {
          this.offset = update.update_id + 1;
        }
      }
    } finally {
      if (this.wake === stopEarly) {
        this.wake = null;
      }
    }
  }

  /**
   * Реплай приходят в общий чат поддержки, поэтому берём только ответы на
   * сообщения бота в этом чате: остальные реплики - переписка операторов, и в
   * чат посетителя ей ходить нечего.
   */
  private handleUpdate(update: TelegramUpdate, supportChatId: number): void {
    const message = update.message;
    const repliedTo = message?.reply_to_message?.message_id;

    if (!message || !repliedTo) {
      return;
    }

    if (message.chat?.id !== -Math.abs(supportChatId)) {
      return;
    }

    if (message.from?.is_bot) {
      return;
    }

    const text = (message.text || message.caption || '').trim();
    const author = message.from?.first_name || message.from?.username || `user ${message.from?.id}`;

    if (!text) {
      this.logger.log(`[telegram] ответ от ${author} без текста (вложение) - пропускаем`);
      return;
    }

    // Очередь Telegram на время записи в базу не вешаем: итог пишем по факту,
    // а сбой логируем, не прерывая цикл опроса
    this.telegramEscalationService
      .handleOperatorReply(repliedTo, text)
      .then((ok) => {
        if (!ok) {
          this.logger.warn(`[telegram] ответ от ${author} на message_id=${repliedTo} не доставлен в чат`);
        }
      })
      .catch((error) => {
        const reason = error instanceof Error ? error.message : String(error);
        this.logger.error(`[telegram] обработка ответа от ${author} сорвалась: ${reason}`);
      });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
  }

  /** Гонка с дедлайном: зависший сокет не обязан отдать ни ответа, ни ошибки */
  private async withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;

    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(message)), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }
}
