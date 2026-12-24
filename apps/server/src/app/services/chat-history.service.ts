import { Injectable, Logger } from '@nestjs/common';
import { InjectPrismaClient } from '@nestjs-mod/prisma';
import { SSO_FEATURE, SsoPrismaSdk } from '@site15/sso';

export type ChatMessageStatus = 'pending' | 'answered' | 'failed';

/**
 * Источник реплики в БД: часть корпуса, таймкод и слаг страницы-раздела. По
 * последнему на чтении истории подбираются плееры релизов «Музыки».
 */
export type ChatMessageSource = { partNum: number; time: string; label?: string; section?: string };

/**
 * Стоимость ответа для внутренней аналитики: суммирует все обращения к модели,
 * которые понадобились на вопрос. Клиенту эти поля не отдаём.
 */
export interface ChatLlmUsage {
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  /** USD; null — провайдер не вернул стоимость (отличаем от «бесплатно» = 0) */
  costUsd?: number | null;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  sources?: ChatMessageSource[];
  steps?: any[];
  status?: ChatMessageStatus;
  error?: string | null;
  createdAt: Date;
}

export interface ChatSession {
  id: string;
  userId: string;
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
  messages?: ChatMessage[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const isUuid = (value?: string | null): value is string => !!value && UUID_RE.test(value);

@Injectable()
export class ChatHistoryService {
  private readonly logger = new Logger(ChatHistoryService.name);

  constructor(
    @InjectPrismaClient(SSO_FEATURE) private readonly prisma: any, // TODO: заменить на SsoPrismaSdk.PrismaClient после prisma generate
  ) {}

  /**
   * Возвращает сессию, которую просит клиент, либо новую.
   *
   * Порядок именно такой: чужую сессию отдавать нельзя, поэтому сверяем userId —
   * иначе любой посетитель по чужому uuid получил бы чужой диалог. Если клиент
   * просит newSession (кнопка «сброс»), старую переписку не поднимаем, иначе
   * сброс возвращал бы ту же самую последнюю сессию пользователя.
   */
  async resolveSession(userId: string, sessionId?: string, newSession = false): Promise<ChatSession> {
    if (!newSession && isUuid(sessionId)) {
      const owned = await this.findOwnedSession(sessionId, userId);

      if (owned) {
        return owned;
      }
    }

    if (!newSession) {
      const last = await this.findLatestSession(userId);
      if (last) {
        return last;
      }
    }

    const session = await this.prisma.chatSession.create({
      data: {
        userId,
      },
    });

    return session as ChatSession;
  }

  /**
   * Последняя сессия пользователя — используется при восстановлении истории,
   * когда localStorage уже чист, а visitor-идентификатор ещё жив.
   */
  async findLatestSession(userId: string): Promise<ChatSession | null> {
    const existing = await this.prisma.chatSession.findFirst({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
    });

    return (existing as ChatSession) || null;
  }

  /**
   * Сессия по id, но только если она принадлежит этому пользователю.
   */
  async findOwnedSession(sessionId: string, userId: string): Promise<ChatSession | null> {
    if (!isUuid(sessionId)) {
      return null;
    }

    const session = await this.prisma.chatSession.findFirst({
      where: { id: sessionId, userId },
    });

    if (!session) {
      this.logger.warn(`Chat session ${sessionId} does not belong to user ${userId}`);
      return null;
    }

    return session as ChatSession;
  }

  /**
   * Сохраняет сообщение в сессию
   */
  async saveMessage(
    sessionId: string,
    role: 'user' | 'assistant' | 'system',
    content: string,
    sources?: ChatMessageSource[],
    steps?: any[],
    usage?: ChatLlmUsage,
  ): Promise<ChatMessage> {
    const message = await this.prisma.chatMessage.create({
      data: {
        sessionId,
        role,
        content,
        sources: sources ? (sources as any) : undefined,
        steps: steps ? (steps as any) : undefined,
        status: 'answered',
        ...this.usageData(usage),
      },
    });

    await this.touchSession(sessionId);

    return message as ChatMessage;
  }

  /**
   * Ставит вопрос в очередь: строка появляется в БД до обращения к LLM. Пока
   * она в статусе 'pending', клиент опрашивает историю, а перезапуск сервера
   * превращает её в 'failed' — вопрос всё равно остаётся прочитанным.
   */
  async enqueueQuestion(sessionId: string, content: string): Promise<ChatMessage> {
    const message = await this.prisma.chatMessage.create({
      data: {
        sessionId,
        role: 'user',
        content,
        status: 'pending',
      },
    });

    await this.touchSession(sessionId);

    return message as ChatMessage;
  }

  /**
   * Ответ записан — вопрос можно считать закрытым.
   */
  async markAnswered(
    questionId: string,
    sessionId: string,
    answer: string,
    sources?: ChatMessageSource[],
    steps?: any[],
    usage?: ChatLlmUsage,
  ): Promise<ChatMessage> {
    const message = await this.prisma.chatMessage.create({
      data: {
        sessionId,
        role: 'assistant',
        content: answer,
        sources: sources ? (sources as any) : undefined,
        steps: steps ? (steps as any) : undefined,
        status: 'answered',
        ...this.usageData(usage),
      },
    });

    await this.prisma.chatMessage.update({
      where: { id: questionId },
      data: { status: 'answered', error: null },
    });

    await this.touchSession(sessionId);

    return message as ChatMessage;
  }

  /**
   * Ответ не состоялся: оставляем вопрос и причину, чтобы человек видел,
   * что его спросили, а не потеряли.
   */
  async markFailed(questionId: string, sessionId: string, reason: string): Promise<void> {
    await this.prisma.chatMessage.update({
      where: { id: questionId },
      data: { status: 'failed', error: reason.slice(0, 500) },
    });

    await this.touchSession(sessionId);
  }

  /**
   * Осиротевшие 'pending' — те, чья обработка оборвалась вместе с процессом.
   * Свежесть важна: при нескольких инстансах на общей базе чужой ещё живой
   * запрос убивать нельзя, поэтому трогаем только постаревшие.
   */
  async failOrphanedPending(graceMs: number, reason: string): Promise<number> {
    const cutoff = new Date(Date.now() - graceMs);

    const result = await this.prisma.chatMessage.updateMany({
      where: {
        status: 'pending',
        createdAt: { lt: cutoff },
      },
      data: { status: 'failed', error: reason.slice(0, 500) },
    });

    if (result.count) {
      this.logger.log(`Marked ${result.count} orphaned chat questions as failed`);
    }

    return result.count;
  }

  /**
   * Данные обращения к модели для строки ответа. Пустой usage не превращается в
   * нули: аналитика должна отличать «не считали» от «вышло бесплатно».
   */
  private usageData(usage?: ChatLlmUsage): Record<string, unknown> {
    if (!usage) {
      return {};
    }

    return {
      llmModel: usage.model,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      costUsd: usage.costUsd ?? undefined,
    };
  }

  private async touchSession(sessionId: string): Promise<void> {
    // Обновляем updatedAt сессии: по нему выбирается последняя переписка
    await this.prisma.chatSession.update({
      where: { id: sessionId },
      data: { updatedAt: new Date() },
    });
  }

  /**
   * Получает историю сообщений для сессии
   */
  async getSessionMessages(sessionId: string, limit = 50): Promise<ChatMessage[]> {
    // Берём последние N и разворачиваем: order asc + take отдал бы самые старые
    // сообщения, и длинный диалог при восстановлении обрезался бы с конца.
    const messages = await this.prisma.chatMessage.findMany({
      where: { sessionId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    return (messages as ChatMessage[]).reverse();
  }

  /**
   * Получает контекст для LLM (последние N сообщений).
   *
   * Текущий вопрос сюда не попадает: в асинхронном потоке он уже лежит в БД
   * строкой 'pending', а в промпт уходит отдельным блоком — иначе модель
   * читала бы его дважды и вытесненным оказался бы самый старый ход.
   */
  async getContextForLLM(sessionId: string, maxMessages = 10): Promise<Array<{ role: string; content: string }>> {
    const messages = await this.prisma.chatMessage.findMany({
      where: { sessionId, status: { not: 'pending' } },
      orderBy: { createdAt: 'desc' },
      take: maxMessages,
    });

    // Разворачиваем в обратном порядке (старые -> новые)
    return messages.reverse().map((m: any) => ({
      role: m.role,
      content: m.content,
    }));
  }

  /**
   * Удаляет старую сессию (если не активна давно)
   */
  async cleanupOldSessions(daysOld = 30): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - daysOld);

    const result = await this.prisma.chatSession.deleteMany({
      where: {
        updatedAt: {
          lt: cutoffDate,
        },
      },
    });

    this.logger.log(`Cleaned up ${result.count} old chat sessions`);
    return result.count;
  }
}
