import { Injectable, Logger } from '@nestjs/common';
import { AppEnvironments } from '../app.environments';
import { customFetchWithDirectFallback } from './fetch-with-file-cache';
import { ChatHistoryService } from './chat-history.service';

export interface EscalationRequest {
  userId: string;
  question: string;
  botAnswer: string;
  timestamp: Date;
  /** Диалог, из которого пришёл вопрос: сюда же вернётся ответ оператора */
  sessionId?: string;
  /** Вся переписка диалога, от первой реплики к последней */
  transcript?: Array<{ role: string; content: string; at?: string | Date }>;
}

/**
 * Личная реплика посетителя: ассистент её не обрабатывает, человек уже в диалоге,
 * поэтому вместо карточки вопроса уходит только само сообщение.
 */
export interface DirectMessageRequest {
  userId: string;
  sessionId?: string;
  text: string;
  timestamp: Date;
}

/**
 * Жалоба на ответ: кнопка «ответ неправильный» под репликой бота. Наружу уходит
 * не текст, а выгрузка диалога из базы файлом - по одной жалобе непонятно, где
 * ассистент ушёл в сторону и на что он опирался.
 */
export interface ChatFeedbackRequest {
  userId: string;
  sessionId?: string;
  /** Отмеченная реплика бота: она же попадает в шапку выгрузки */
  answer?: string;
  /** Комментарий посетителя, если он его добавил */
  comment?: string;
  timestamp: Date;
  /** Реплики диалога из базы: роль, статус, источники и шаги поиска */
  transcript?: Array<{
    role: string;
    content: string;
    at?: string | Date;
    status?: string;
    sources?: unknown[];
    steps?: unknown[];
    error?: string | null;
  }>;
}

/** Реплика, приведённая к виду, из которого собирается разметка сообщения */
interface DialogueLine {
  author: string;
  text: string;
  time: string;
}

export type EscalationStatus = 'queued' | 'sent' | 'failed';

/**
 * Ход одной эскалации. Отправка асинхронна, поэтому итог нельзя вернуть прямо из
 * HTTP-обработчика: клиент получает id и догоняет статус, а запись остаётся
 * прочитанной и после того, как ответ Telegram пришёл уже после ответа сервера.
 */
export interface EscalationRecord {
  id: string;
  userId: string;
  question: string;
  status: EscalationStatus;
  attempts: number;
  createdAt: Date;
  finishedAt?: Date;
  telegramMessageId?: number;
  /** Сессия чата: по ней ответ оператора возвращается посетителю */
  sessionId?: string;
  /** 'question' - вопрос из тупика, 'direct' - личная реплика, 'feedback' - жалоба на ответ */
  kind?: 'question' | 'direct' | 'feedback';
  /** Проставляется по факту доставки ответа в чат; сама запись остаётся в журнале */
  repliedAt?: Date;
  error?: string;
}

/**
 * Повторы отправки. Площадка отвечает за секунды, а сбой внешнего прокси почти
 * всегда одноточечный; больше двух попыток - значит держать вопрос посетителя
 * в подвешенном состоянии с минуту ради одного сообщения.
 */
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 3000;

/**
 * Потолок одной попытки изнутри: сетевой таймаут держится на активном сокете,
 * а зависший туннель прокси сокет не закрывает.
 */
const ATTEMPT_DEADLINE_MS = 25000;

/** Записей держим немного: это живой журнал, а не архив переписки */
const MAX_RECORDS = 200;

/**
 * Лимит старого plain-пути: одно sendMessage вмещает 4096 символов, и переписка
 * целиком в него не влезает, поэтому части уходят друг за другом.
 */
const MAX_CHUNK_CHARS = 3500;

/**
 * Rich-сообщение вмещает 32768 символов и до 500 блоков, поэтому вся переписка
 * уходит одним сообщением, а не простынёй из пяти. Запас оставляем на теги.
 */
const MAX_RICH_CHARS = 28000;
const MAX_DIALOGUE_LINES = 150;
const DIALOGUE_LINE_CHARS = 1500;
const HEAD_QUESTION_CHARS = 700;
const HEAD_ANSWER_CHARS = 1200;

/** Личная реплика короткая: потолок тот же, что проверяет controller */
const MAX_DIRECT_CHARS = 1500;

/**
 * Выгрузка жалобы: реплик немного, но каждая может нести полный ответ, а файл
 * всё равно читает человек - раздувать его до мегабайта смысла нет.
 */
const MAX_FEEDBACK_MESSAGES = 200;
const MAX_FEEDBACK_MESSAGE_CHARS = 4000;
const MAX_FEEDBACK_COMMENT_CHARS = 500;
const FEEDBACK_CAPTION_COMMENT_CHARS = 300;

@Injectable()
export class TelegramEscalationService {
  private readonly logger = new Logger(TelegramEscalationService.name);
  private readonly escalations = new Map<string, EscalationRecord>();
  /**
   * Последнее сообщение диалога в чате операторов: личные реплики одного
   * посетителя цепляются друг к другу ответом, иначе Ильшат получает поток
   * отдельных сообщений и не видит, что это продолжение разговора.
   */
  private readonly threads = new Map<string, number>();

  constructor(
    private readonly appEnvironments: AppEnvironments,
    private readonly chatHistoryService: ChatHistoryService,
  ) {}

  /**
   * Принимает вопрос и сразу отвечает: отправка в Telegram уходит в фон. Ждать
   * её в HTTP-запросе нельзя - 10 с таймаута плюс повторы вешают кнопку
   * «не помог ответ» на весь чат, а посетитель видит только крутящийся курсор.
   */
  enqueueEscalation(request: EscalationRequest): EscalationRecord {
    const record: EscalationRecord = {
      id: this.generateEscalationId(),
      userId: request.userId,
      question: request.question,
      status: 'queued',
      attempts: 0,
      createdAt: new Date(),
      sessionId: request.sessionId,
    };

    this.escalations.set(record.id, record);
    this.prune();

    this.logger.log(
      `[escalation ${record.id}] queued: user=${request.userId}, ` +
        `question="${record.question.substring(0, 80)}", реплик в переписке=${(request.transcript || []).length}`,
    );

    void this.deliver(record, () => this.send(request, record.id), `реплик=${(request.transcript || []).length}`);

    return record;
  }

  /**
   * Личная реплика: тот же маршрут доставки и тот же возврат ответа в сессию, но
   * без обращения к модели и без карточки вопроса - человек уже в диалоге.
   */
  enqueueDirectMessage(request: DirectMessageRequest): EscalationRecord {
    const record: EscalationRecord = {
      id: this.generateEscalationId(),
      userId: request.userId,
      question: request.text,
      kind: 'direct',
      status: 'queued',
      attempts: 0,
      createdAt: new Date(),
      sessionId: request.sessionId,
    };

    this.escalations.set(record.id, record);
    this.prune();

    this.logger.log(
      `[escalation ${record.id}] queued (лично): user=${request.userId}, ` +
        `session=${request.sessionId || '-'}, символов=${request.text.length}`,
    );

    void this.deliver(record, () => this.sendDirect(record, request), 'лично');

    return record;
  }

  /**
   * Жалоба на ответ: тот же маршрут доставки и тот же журнал, что у вопроса и
   * личной реплики, - статус клиент догоняет через chat/escalate-status.
   */
  enqueueFeedback(request: ChatFeedbackRequest): EscalationRecord {
    const comment = (request.comment || '').trim().slice(0, MAX_FEEDBACK_COMMENT_CHARS);

    const record: EscalationRecord = {
      id: this.generateEscalationId(),
      userId: request.userId,
      // В журнале видна суть жалобы: комментарий посетителя либо отметка о том,
      // что ответ помечен как неправильный
      question: comment || 'Ответ помечен как неправильный',
      kind: 'feedback',
      status: 'queued',
      attempts: 0,
      createdAt: new Date(),
      sessionId: request.sessionId,
    };

    this.escalations.set(record.id, record);
    this.prune();

    this.logger.log(
      `[escalation ${record.id}] queued (жалоба): user=${request.userId}, ` +
        `session=${request.sessionId || '-'}, реплик в переписке=${(request.transcript || []).length}`,
    );

    void this.deliver(record, () => this.sendFeedback(record, request), 'жалоба');

    return record;
  }

  /**
   * Статус по id - и только своему посетителю: сам id не секрет, а в записи
   * лежит первая строка чужого вопроса.
   */
  getStatus(id: string, userId: string): EscalationRecord | null {
    const record = this.escalations.get(id);

    return record && record.userId === userId ? record : null;
  }

  /**
   * Фон отправки: попытка, пауза, вторая попытка. Завершается обязательно либо
   * 'sent' с message_id, либо 'failed' с причиной - иначе запись навечно
   * останется 'queued', и клиент будет опрашивать её до своего таймаута.
   */
  private async deliver(
    record: EscalationRecord,
    send: () => Promise<number>,
    detail: string,
  ): Promise<void> {
    let reason = 'Неизвестная ошибка';

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      record.attempts = attempt;

      try {
        // Дедлайн ставим сами: timeout axios считает молчание уже после
        // соединения, а при незакрытом CONNECT прокси запрос висит вечно и
        // запись остаётся 'queued' даже после перезагрузки клиента
        const telegramMessageId = await this.withDeadline(
          send(),
          ATTEMPT_DEADLINE_MS,
          `Telegram не ответил за ${Math.round(ATTEMPT_DEADLINE_MS / 1000)} с`,
        );

        record.status = 'sent';
        record.telegramMessageId = telegramMessageId;
        record.finishedAt = new Date();
        record.error = undefined;
        this.rememberThread(record, telegramMessageId);

        this.logger.log(
          `[escalation ${record.id}] sent: user=${record.userId}, ` +
            `message_id=${telegramMessageId}, ${detail}, попытка ${attempt}/${MAX_ATTEMPTS}`,
        );

        return;
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
        this.logger.warn(`[escalation ${record.id}] попытка ${attempt}/${MAX_ATTEMPTS} не удалась: ${reason}`);

        if (attempt < MAX_ATTEMPTS) {
          await this.sleep(RETRY_DELAY_MS);
        }
      }
    }

    record.status = 'failed';
    record.error = reason.slice(0, 500);
    record.finishedAt = new Date();

    this.logger.error(`[escalation ${record.id}] failed: user=${record.userId}, ${record.error}`);
  }

  /**
   * Один вызов Bot API. Транспортную ошибку пробрасываем наверх - её лечит
   * deliver с повтором; отказ площадки возвращаем значением, потому что на нём
   * ещё можно выбрать другой формат сообщения.
   */
  private async callBotMethod(
    botToken: string,
    method: string,
    payload: Record<string, unknown>,
  ): Promise<{ messageId: number } | { rejected: string }> {
    // Напрямую, без SITE_15_HTTP_PROXY_URL: прокси нужен там, где хост недоступен
    // из сети сервера, а api.telegram.org достижим сам. Через прокси CONNECT висит
    // на незакрытом сокете, timeout axios там не считает, и под дедлайн попытки
    // попадала не только прокси-ветка - эскалация умирала, не дойдя до прямой
    // попытки, которая раньше спасала
    const response = await customFetchWithDirectFallback(
      `https://api.telegram.org/bot${botToken}/${method}`,
      {
        method: 'POST',
        timeout: 10000,
        proxy: false,
        headers: { 'Content-Type': 'application/json' },
        data: payload,
      },
      true,
    );

    const result = await response.json().catch(() => null);

    if (result?.ok && result.result?.message_id) {
      return { messageId: result.result.message_id };
    }

    return { rejected: result?.description || `HTTP ${response.status}` };
  }

  /** Якорь личной переписки живёт, пока жива сама сессия чата */
  private rememberThread(record: EscalationRecord, telegramMessageId: number): void {
    // Жалоба якорем не становится: ответ оператора должен цепляться к вопросу,
    // к которому он относится, а не к файлу с выгрузкой диалога
    if (!record.sessionId || record.kind === 'feedback') {
      return;
    }

    // Перезапись выталкивает ключ в конец: самый старый уходит первым
    this.threads.delete(record.sessionId);
    this.threads.set(record.sessionId, telegramMessageId);

    if (this.threads.size > MAX_RECORDS) {
      const oldest = this.threads.keys().next().value;

      if (oldest !== undefined) {
        this.threads.delete(oldest);
      }
    }
  }

  /**
   * Личная реплика оператору: только текст гостя и подписи, кто и когда. Карточка
   * вопроса здесь не нужна - Ильшат уже в этом диалоге, а предыдущее сообщение
   * этого же посетителя становится якорем, чтобы переписка читалась веткой.
   */
  private async sendDirect(record: EscalationRecord, request: DirectMessageRequest): Promise<number> {
    const botToken = this.appEnvironments.landingBotToken;
    const chatId = this.appEnvironments.landingChatId;

    if (!botToken || !chatId) {
      throw new Error('Telegram bot configuration incomplete: SITE_15_LANDING_BOT_TOKEN/SITE_15_LANDING_CHAT_ID');
    }

    const anchor = request.sessionId ? this.threads.get(request.sessionId) : undefined;
    const reply = anchor
      ? { reply_parameters: { message_id: anchor, allow_sending_without_reply: true } }
      : {};
    const text = this.clip(request.text.trim(), MAX_DIRECT_CHARS);
    const rich = await this.callBotMethod(botToken, 'sendRichMessage', {
      chat_id: -1 * +chatId,
      ...reply,
      rich_message: { html: this.buildDirectHtml(request, record.id, text) },
    });

    if ('messageId' in rich) {
      return rich.messageId;
    }

    if (!rich.rejected.startsWith('Bad Request')) {
      throw new Error(`Telegram API error: ${rich.rejected}`);
    }

    this.logger.warn(`[escalation ${record.id}] rich-разметка отвергнута (${rich.rejected}), отправляю обычным текстом`);

    const plain = await this.callBotMethod(botToken, 'sendMessage', {
      chat_id: -1 * +chatId,
      ...reply,
      text: [
        '💬 <b>Личное сообщение из чата</b>',
        `<b>Гость:</b> ${this.escapeHtml(request.userId)}`,
        `<b>Когда:</b> ${this.formatDateTime(request.timestamp)}`,
        '',
        this.escapeHtml(text),
      ].join('\n'),
      parse_mode: 'HTML',
    });

    if ('rejected' in plain) {
      throw new Error(`Telegram API error: ${plain.rejected}`);
    }

    return plain.messageId;
  }

  private buildDirectHtml(request: DirectMessageRequest, escalationId: string, text: string): string {
    return [
      '<h3>\ud83d\udcac Личное сообщение из чата</h3>',
      '<table compact>',
      `<tr><td><b>Гость</b></td><td><code>${this.escapeHtml(request.userId)}</code></td></tr>`,
      `<tr><td><b>Когда</b></td><td>${this.formatDateTime(request.timestamp)}</td></tr>`,
      `<tr><td><b>Номер</b></td><td><code>${this.escapeHtml(escalationId)}</code></td></tr>`,
      '</table>',
      `<blockquote>${this.escapeHtml(text)}</blockquote>`,
      '<footer>Ответь на это сообщение - оно уйдёт посетителю в этот же чат.</footer>',
    ].join('\n');
  }

  /**
   * Жалоба на ответ уходит файлом: диалог из базы вместе с источниками и шагами
   * поиска в подпись не влезает, а разбирать «почему ответ не тот» удобнее по
   * выгрузке, чем по строкам сообщения.
   */
  private async sendFeedback(record: EscalationRecord, request: ChatFeedbackRequest): Promise<number> {
    const botToken = this.appEnvironments.landingBotToken;
    const chatId = this.appEnvironments.landingChatId;

    if (!botToken || !chatId) {
      throw new Error('Telegram bot configuration incomplete: SITE_15_LANDING_BOT_TOKEN/SITE_15_LANDING_CHAT_ID');
    }

    const fileName = `chat-feedback-${record.id}.json`;

    return this.callBotForm(
      botToken,
      'sendDocument',
      [
        ['chat_id', String(-1 * +chatId)],
        ['caption', this.buildFeedbackCaption(record, request)],
      ],
      {
        name: 'document',
        filename: fileName,
        contentType: 'application/json',
        data: Buffer.from(this.buildFeedbackPayload(record, request), 'utf8'),
      },
    );
  }

  /** Тело выгрузки: кто, когда, какой ответ отметил и вся переписка с источниками */
  private buildFeedbackPayload(record: EscalationRecord, request: ChatFeedbackRequest): string {
    const messages = (request.transcript || [])
      .filter((message) => !!message.content && message.status !== 'pending')
      .slice(0, MAX_FEEDBACK_MESSAGES)
      .map((message) => ({
        role: message.role,
        status: message.status || null,
        at: this.isoDate(message.at),
        content: this.clip(String(message.content).trim(), MAX_FEEDBACK_MESSAGE_CHARS),
        sources: message.sources || null,
        steps: message.steps || null,
        error: message.error || null,
      }));

    return JSON.stringify(
      {
        kind: 'chat-feedback',
        version: 1,
        at: record.createdAt.toISOString(),
        escalationId: record.id,
        user: request.userId,
        sessionId: request.sessionId || null,
        comment: (request.comment || '').trim() || null,
        flaggedAnswer: this.clip((request.answer || '').trim(), MAX_FEEDBACK_MESSAGE_CHARS) || null,
        messageCount: messages.length,
        messages,
      },
      null,
      2,
    );
  }

  /** Подпись к файлу: короткая, чтобы жалобу было видно в ленте чата операторов */
  private buildFeedbackCaption(record: EscalationRecord, request: ChatFeedbackRequest): string {
    const comment = (request.comment || '').trim();
    const lines = [
      '👎 Жалоба на ответ в чате site15.ru',
      `Гость: ${request.userId}`,
      `Сессия: ${request.sessionId || '-'}`,
      `Реплик в выгрузке: ${(request.transcript || []).length}`,
      `Номер: ${record.id}`,
      `Когда: ${this.formatDateTime(request.timestamp)}`,
    ];

    if (comment) {
      lines.push(`Комментарий: ${this.clip(comment, FEEDBACK_CAPTION_COMMENT_CHARS)}`);
    }

    return lines.join('\n');
  }

  private isoDate(value?: string | Date | null): string | null {
    const date = value instanceof Date ? value : value ? new Date(value) : null;

    return date && !Number.isNaN(+date) ? date.toISOString() : null;
  }

  /**
   * Multipart-вызов Bot API: sendDocument не принимает JSON-тело, файл уходит
   * частями. Границу задаём сами и собираем тело одним буфером: ради одной
   * отправки тянуть в проект пакет form-data незачем.
   */
  private async callBotForm(
    botToken: string,
    method: string,
    fields: Array<[string, string]>,
    file: { name: string; filename: string; contentType: string; data: Buffer },
  ): Promise<number> {
    const boundary = `----site15${Date.now().toString(16)}`;
    const chunks: Buffer[] = [];

    const part = (head: string, value: Buffer | string) => {
      // После заголовков части обязательна пустая строка: без неё площадка
      // отвечает пустым 400, и причина в теле выглядит необъяснимой
      chunks.push(Buffer.from(`--${boundary}\r\n${head}\r\n\r\n`, 'utf8'));
      chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8'));
      chunks.push(Buffer.from('\r\n', 'utf8'));
    };

    for (const [name, value] of fields) {
      part(`Content-Disposition: form-data; name="${name}"`, value);
    }

    part(
      `Content-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\n` +
        `Content-Type: ${file.contentType}`,
      file.data,
    );

    chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));

    const body = Buffer.concat(chunks);
    const response = await customFetchWithDirectFallback(
      `https://api.telegram.org/bot${botToken}/${method}`,
      {
        method: 'POST',
        timeout: 10000,
        proxy: false,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length,
        },
        data: body,
      },
      true,
    );

    const result = await response.json().catch(() => null);

    if (!result?.ok) {
      throw new Error(`Telegram API error: ${result?.description || `HTTP ${response.status}`}`);
    }

    return result.result?.message_id ?? 0;
  }

  /**
   * Отправка оператору.
   *
   * Основной путь - sendRichMessage (Bot API 10.1): одна таблица, вопрос и ответ
   * в цитатах, вся переписка свёрнута в <details>. Rich вмещает 32768 символов,
   * поэтому диалог уходит одним сообщением, а не пятью подряд, как это было с
   * plain sendMessage. Отвергнутую разметку (400) не считаем гибелью: уходим на
   * обычные сообщения, чтобы вопрос не пропал из-за оформления.
   */
  private async send(request: EscalationRequest, escalationId: string): Promise<number> {
    const botToken = this.appEnvironments.landingBotToken;
    const chatId = this.appEnvironments.landingChatId;

    if (!botToken || !chatId) {
      throw new Error('Telegram bot configuration incomplete: SITE_15_LANDING_BOT_TOKEN/SITE_15_LANDING_CHAT_ID');
    }

    const lines = this.buildDialogue(request);
    const rich = await this.callBotMethod(botToken, 'sendRichMessage', {
      chat_id: -1 * +chatId,
      rich_message: { html: this.buildRichHtml(request, escalationId, lines) },
    });

    if ('messageId' in rich) {
      return rich.messageId;
    }

    if (!rich.rejected.startsWith('Bad Request')) {
      throw new Error(`Telegram API error: ${rich.rejected}`);
    }

    this.logger.warn(`[escalation ${escalationId}] rich-разметка отвергнута (${rich.rejected}), отправляю обычным текстом`);

    return this.sendPlain(botToken, chatId, request, escalationId, lines);
  }

  /** Запасной путь: обычные sendMessage, сцепленные реплаем на первую часть */
  private async sendPlain(
    botToken: string,
    chatId: string,
    request: EscalationRequest,
    escalationId: string,
    lines: DialogueLine[],
  ): Promise<number> {
    const chunks = this.buildChunks(request, escalationId, lines);
    let anchorId: number | null = null;

    for (let part = 0; part < chunks.length; part++) {
      const result = await this.callBotMethod(botToken, 'sendMessage', {
        chat_id: -1 * +chatId,
        text: chunks[part],
        parse_mode: 'HTML',
        // Bot API 7.0 заменила reply_to_message_id на reply_parameters: старый
        // параметр площадка больше не читает, и части шли отдельным потоком
        ...(anchorId ? { reply_parameters: { message_id: anchorId, allow_sending_without_reply: true } } : {}),
      });

      if ('rejected' in result) {
        throw new Error(`Telegram API error (часть ${part + 1}/${chunks.length}): ${result.rejected}`);
      }

      // Заякорённой остаётся первая часть: именно на неё отвечает оператор, а на
      // последней висел бы поиск реплая - и ответ уходил бы в никуда
      anchorId = anchorId ?? result.messageId;
    }

    return anchorId as number;
  }

  private buildDialogue(request: EscalationRequest): DialogueLine[] {
    return (request.transcript || [])
      .filter((message) => !!message.content)
      .slice(0, MAX_DIALOGUE_LINES)
      .map((message) => ({
        author: message.role === 'user' ? 'Гость' : 'Бот',
        text: this.clip(String(message.content).trim(), DIALOGUE_LINE_CHARS),
        time: this.timeLabel(message.at),
      }));
  }

  /**
   * Шапка с сутью вопроса плюс вся переписка целиком. Вопрос и ответ бота в
   * шапке подрезаны: полный текст лежит ниже в свёрнутом диалоге, а одна реплика
   * длиной в лимит площадки отрезала бы остальную переписку.
   */
  private buildRichHtml(request: EscalationRequest, escalationId: string, lines: DialogueLine[]): string {
    const head = [
      '<h2>Вопрос из чата на сайте</h2>',
      '<table compact>',
      `<tr><td><b>Гость</b></td><td><code>${this.escapeHtml(request.userId)}</code></td></tr>`,
      `<tr><td><b>Когда</b></td><td>${this.formatDateTime(request.timestamp)}</td></tr>`,
      `<tr><td><b>Реплик</b></td><td>${lines.length}</td></tr>`,
      `<tr><td><b>Номер</b></td><td><code>${this.escapeHtml(escalationId)}</code></td></tr>`,
      '</table>',
      '<h3>Вопрос</h3>',
      `<blockquote>${this.escapeHtml(this.clip(request.question, HEAD_QUESTION_CHARS))}</blockquote>`,
      '<h3>Ответ бота</h3>',
      `<blockquote>${this.escapeHtml(this.clip(request.botAnswer, HEAD_ANSWER_CHARS))}</blockquote>`,
    ];

    const blocks = [...head];
    let budget = MAX_RICH_CHARS - head.join('\n').length;

    if (lines.length) {
      const dialogue: string[] = [];
      let shown = 0;

      for (const line of lines) {
        // Тег <p> и время реплики: запас считаем по факту, а не по числу реплик
        const block = `<p><b>${line.author === 'Гость' ? '\ud83d\udc64' : '\ud83e\udd16'} ${line.author}${line.time ? ` · ${line.time}` : ''}</b><br>${this.escapeHtml(line.text)}</p>`;

        if (block.length + 200 > budget) {
          break;
        }

        dialogue.push(block);
        budget -= block.length;
        shown += 1;
      }

      if (shown < lines.length) {
        dialogue.push(`<p><i>Показаны ${shown} реплик из ${lines.length}, остальное - в истории чата на сайте</i></p>`);
      }

      blocks.push('<h3>Переписка</h3>', `<details><summary>Все реплики (${shown})</summary>\n${dialogue.join('\n')}\n</details>`);
    }

    blocks.push('<footer>Ответь на это сообщение - оно уйдёт посетителю в этот же чат.</footer>');

    return blocks.join('\n');
  }

  /**
   * Запасной вид, когда rich-разметка не прошла: те же sections обычным
   * текстом, разложенные по лимиту одного сообщения.
   */
  private buildChunks(request: EscalationRequest, escalationId: string, lines: DialogueLine[]): string[] {
    const head = [
      '🆘 <b>Вопрос из чата на сайте</b>',
      '',
      `<b>Гость:</b> ${this.escapeHtml(request.userId)}`,
      `<b>Когда:</b> ${this.formatDateTime(request.timestamp)}`,
      `<b>Номер:</b> <code>${escalationId}</code>`,
      '',
      '<b>Вопрос:</b>',
      this.escapeHtml(this.clip(request.question, HEAD_QUESTION_CHARS)),
      '',
      '<b>Ответ бота:</b>',
      this.escapeHtml(this.clip(request.botAnswer, HEAD_ANSWER_CHARS)),
      '',
      '💡 <i>Ответьте на это сообщение (reply), и оно уйдёт в чат на сайте</i>',
    ].join('\n');

    const chunks = [head];
    const dialogue = lines.map((line) => `${line.author === 'Гость' ? '👤' : '🤖'} ${line.time ? `${line.time} ` : ''}${this.escapeHtml(line.text)}`);

    if (!dialogue.length) {
      return chunks;
    }

    chunks.push(`<b>Вся переписка (${dialogue.length} реплик):</b>`);

    let current = '';

    for (const line of dialogue) {
      if (current && (current.length + line.length + 1) > MAX_CHUNK_CHARS) {
        chunks.push(current);
        current = line;
      } else {
        current = current ? `${current}\n${line}` : line;
      }
    }

    if (current) {
      chunks.push(current);
    }

    return chunks;
  }

  private clip(value: string, limit: number): string {
    return value.length > limit ? `${value.substring(0, limit)}...` : value;
  }

  private timeLabel(value?: string | Date): string {
    const date = value instanceof Date ? value : value ? new Date(value) : null;

    return date && !Number.isNaN(+date) ? date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '';
  }

  private formatDateTime(value: Date): string {
    const date = value instanceof Date && !Number.isNaN(+value) ? value : new Date();

    return date.toLocaleString('ru-RU');
  }

  /**
   * Ответ оператора доходит до посетителя: реплика вписывается в ту же сессию,
   * из которой пришёл вопрос, и виджет показывает её как обычный ответ бота.
   */
  async handleOperatorReply(telegramMessageId: number, replyText: string): Promise<boolean> {
    // Ищем именно ту эскалацию, на которую ответили: прежний вариант брал первую
    // попавшуюся запись и уводил ответ не тому посетителю
    const record = Array.from(this.escalations.values()).find(
      (item) => item.telegramMessageId === telegramMessageId,
    );

    if (!record) {
      this.logger.warn(`[escalation] нет записи для telegram message_id=${telegramMessageId}`);
      return false;
    }

    const text = (replyText || '').trim();

    if (!text) {
      this.logger.warn(`[escalation ${record.id}] пустой ответ оператора, в чат ничего не пишем`);
      return false;
    }

    if (!record.sessionId) {
      this.logger.warn(`[escalation ${record.id}] нет ссылки на сессию чата: ответ некуда вернуть`);
      return false;
    }

    try {
      // Роль остаётся 'assistant': виджет показывает реплику как ответ, а шаг с
      // type='operator' даёт ей подпись «ответил человек» вместо шагов поиска
      await this.chatHistoryService.saveMessage(record.sessionId, 'assistant', text, undefined, [
        { type: 'operator', description: 'Ответ из чата поддержки' },
      ]);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(`[escalation ${record.id}] ответ оператора не записан в чат: ${reason}`);
      return false;
    }

    record.repliedAt = new Date();

    this.logger.log(
      `[escalation ${record.id}] ответ оператора доставлен в чат: user=${record.userId}, ` +
        `session=${record.sessionId}, символов=${text.length}`,
    );

    return true;
  }

  /**
   * Получает статистику эскалаций. Без userId наружу не отдаём ничего: это
   * отладочный взгляд на чужие вопросы, а не публичный список.
   */
  getStats(userId?: string) {
    const records = userId
      ? Array.from(this.escalations.values()).filter((record) => record.userId === userId)
      : [];

    const count = (status: EscalationStatus) => records.filter((record) => record.status === status).length;

    return {
      total: records.length,
      queued: count('queued'),
      sent: count('sent'),
      failed: count('failed'),
      escalations: records.map((record) => ({
        id: record.id,
        userId: record.userId,
        kind: record.kind || 'question',
        status: record.status,
        attempts: record.attempts,
        question: record.question.substring(0, 100),
        error: record.error || null,
        createdAt: record.createdAt,
        finishedAt: record.finishedAt || null,
      })),
    };
  }

  /** Старьё уступаем место новым записям: завершённые уходят первыми */
  private prune(): void {
    if (this.escalations.size <= MAX_RECORDS) {
      return;
    }

    const finishedFirst = Array.from(this.escalations.values()).sort((a, b) => {
      const aDone = a.status === 'queued' ? 1 : 0;
      const bDone = b.status === 'queued' ? 1 : 0;

      return aDone - bDone || a.createdAt.getTime() - b.createdAt.getTime();
    });

    for (const record of finishedFirst.slice(0, this.escalations.size - MAX_RECORDS)) {
      this.escalations.delete(record.id);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      // Таймер не должен удерживать процесс от завершения
      timer.unref?.();
    });
  }

  /** Гонка с жестоким дедлайном: сеть может не отдать ни ответа, ни ошибки */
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

  private escapeHtml(value: string): string {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  private generateEscalationId(): string {
    return `esc_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }
}
