import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ChatHistoryService } from './chat-history.service';
import { ChatService } from './chat.service';

/**
 * Сколько ждём один ход агента. Дальше считаем его зависшим и закрываем ошибку:
 * без таймаута одного молчаливого сокета хватило бы, чтобы клиент опрашивал
 * историю бесконечно.
 *
 * Запас большой намеренно: агент делает два обращения к модели, а каждый из них
 * при недоступном прокси повторяется напрямую (30 с + 30 с по axios-таймауту).
 */
const JOB_TIMEOUT_MS = 180_000;

/**
 * 'pending' моложе этого срока ещё может быть живым — его обрабатывает этот же
 * или другой инстанс на общей базе. Инвариант: строго больше JOB_TIMEOUT_MS,
 * иначе сборщик догонит собственный ещё не завершившийся запрос.
 */
const ORPHAN_GRACE_MS = 210_000;

/** Периодическая проверка: job мог упасть, а процесс остаться жив */
const SWEEP_INTERVAL_MS = 60_000;

const ORPHAN_REASON = 'Сервер перезапустился, пока готовился ответ. Спроси ещё раз.';

export interface ChatQueuedQuestion {
  sessionId: string;
  question: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  userId: string;
}

/**
 * Очередь обработки вопросов чата.
 *
 * Смысл сдвига: HTTP-запрос больше не держится всё время работы агента (два
 * последовательных обращения к модели — это десятки секунд). Вопрос сразу
 * попадает в БД со статусом 'pending', ответ дописывается фоном, а клиент
 * догоняет его через chat/history. Заодно переписку перестаёт съедать
 * перезапуск сервера: реплика пользователя записана до обращения к модели, а
 * осиротевший 'pending' при старте превращается в 'failed' с внятной причиной.
 */
@Injectable()
export class ChatQueueService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ChatQueueService.name);

  /**
   * Цепочка обработки на сессию. Ответы одного диалога должны появляться в
   * порядке вопросов: контекст для LLM читается из БД, и перестановка хода
   * местами исказила бы следующий ответ.
   */
  private readonly chains = new Map<string, Promise<void>>();

  private sweeper?: NodeJS.Timeout;

  constructor(
    private readonly chatService: ChatService,
    private readonly chatHistoryService: ChatHistoryService,
  ) {}

  /**
   * Всё, что осталось 'pending' после прошлого процесса, уже никто не ждёт:
   * у этого инстанса своих задач ещё нет, поэтому на старте закрываем такие
   * строки сразу, не дожидаясь grace-окна. Дальше по интервалу работаем мягко —
   * там 'pending' может принадлежать ещё не завершившемуся ходу.
   */
  onApplicationBootstrap(): void {
    void this.sweep('на старте сервера', 0);

    this.sweeper = setInterval(() => void this.sweep('по интервалу', ORPHAN_GRACE_MS), SWEEP_INTERVAL_MS);
    // Таймер не должен удерживать процесс от завершения
    this.sweeper.unref?.();
  }

  onModuleDestroy(): void {
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
  }

  /**
   * Ставит вопрос в очередь и сразу возвращает id строки — обработчик работает
   * параллельно с ответом на HTTP-запрос.
   */
  async enqueue(params: ChatQueuedQuestion): Promise<string> {
    const message = await this.chatHistoryService.enqueueQuestion(params.sessionId, params.question);

    const previous = this.chains.get(params.sessionId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.process(message.id, params));

    this.chains.set(params.sessionId, run);

    void run.finally(() => {
      if (this.chains.get(params.sessionId) === run) {
        this.chains.delete(params.sessionId);
      }
    });

    return message.id;
  }

  private async process(questionId: string, params: ChatQueuedQuestion): Promise<void> {
    try {
      const result = await this.withTimeout(
        this.chatService.processQuestion(params.question, params.history, params.userId, params.sessionId, {
          persist: false,
          rateLimitChecked: true,
        }),
      );

      if (result.error) {
        // Наружу - общий текст: поле error виджет показывает пользователю,
        // а детали (errorDetails) остаются в серверном логе выше
        await this.chatHistoryService.markFailed(
          questionId,
          params.sessionId,
          'Не удалось получить ответ. Попробуй ещё раз.',
        );
        return;
      }

      await this.chatHistoryService.markAnswered(
        questionId,
        params.sessionId,
        result.answer,
        result.sources,
        result.steps,
        result.usage,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);

      this.logger.error(`Chat question ${questionId} failed: ${reason}`);

      try {
        // В историю (её читает виджет) пишем общий текст - reason уже ушёл в лог
        await this.chatHistoryService.markFailed(
          questionId,
          params.sessionId,
          'Не удалось получить ответ. Попробуй ещё раз.',
        );
      } catch (markError) {
        this.logger.error(`Could not mark chat question ${questionId} as failed: ${markError}`);
      }
    }
  }

  /**
   * Превышение таймаута помечает вопрос failed, но уже отправленный запрос к
   * модели живёт до своего таймаута — ответ на сторону просто перестанет быть
   * нужен. Своим axios-таймаутом это не отменяется.
   */
  private withTimeout<T>(task: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;

    const guard = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Модель не ответила за отведённое время')), JOB_TIMEOUT_MS);
      timer.unref?.();
    });

    return Promise.race([task, guard]).finally(() => {
      if (timer) {
        clearTimeout(timer);
      }
    }) as Promise<T>;
  }

  private async sweep(where: string, graceMs: number): Promise<void> {
    try {
      await this.chatHistoryService.failOrphanedPending(graceMs, ORPHAN_REASON);
    } catch (error) {
      this.logger.warn(`Не удалось пометить осиротевшие вопросы ${where}: ${error}`);
    }
  }
}
