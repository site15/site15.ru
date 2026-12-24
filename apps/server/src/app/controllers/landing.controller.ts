import { StatusResponse } from '@nestjs-mod/swagger';
import { ValidationError } from '@nestjs-mod/validation';
import { Body, BadRequestException, Controller, Get, HttpCode, Logger, Param, Post, Query, Req, Res, UnauthorizedException } from '@nestjs/common';
import { Request, Response } from 'express';
import { ApiBadRequestResponse, ApiOkResponse, ApiTags, refs } from '@nestjs/swagger';
import { InjectTranslateFunction, TranslateFunction } from 'nestjs-translates';

import { AllowEmptySsoUser, SkipSsoGuard } from '@site15/sso';
import { AppEnvironments } from '../app.environments';
import { MetricsDynamicService } from '../services/metrics-dynamic.service';
import { MusicAlbumsService } from '../services/music-albums.service';
import { VideoStatsService } from '../services/video-stats.service';
import { KnowledgeService } from '../services/knowledge.service';
import { ChatService } from '../services/chat.service';
import { TelegramEscalationService } from '../services/telegram-escalation.service';
import { ChatHistoryService, isUuid } from '../services/chat-history.service';
import { ChatQueueService } from '../services/chat-queue.service';
import { customFetch } from '../services/fetch-with-file-cache';
import {
  ChatAskDto,
  ChatAskQueuedResponse,
  ChatHistoryResponse,
  ChatListMessagesResponse,
  ChatMessageDto,
  ChatResponseDto,
  ChatSendMessageDto,
  LandingAllStatsResponse,
  LandingMetricHistoryResponse,
  LandingMusicAlbumsResponse,
  LandingSendMessageDto,
  LandingVideoStatsResponse,
  LandingVideosResponse,
} from '../services/type';

@ApiBadRequestResponse({
  schema: { allOf: refs(ValidationError) },
})
@ApiTags('Landing')
@Controller('/landing')
@AllowEmptySsoUser()
export class LandingController {
  private readonly logger = new Logger(LandingController.name);
  private static readonly DEFAULT_FLOW_CONTROLLER_TIMEOUT_MS = 15000;

  constructor(
    private readonly appEnvironments: AppEnvironments,
    private readonly metricsDynamicService: MetricsDynamicService,
    private readonly videoStatsService: VideoStatsService,
    private readonly musicAlbumsService: MusicAlbumsService,
    private readonly knowledgeService: KnowledgeService,
    private readonly chatService: ChatService,
    private readonly telegramEscalationService: TelegramEscalationService,
    private readonly chatHistoryService: ChatHistoryService,
    private readonly chatQueueService: ChatQueueService,
  ) {}

  private getFlowControllerRequestOptions<T extends Record<string, unknown>>(options: T): T & { timeout: number } {
    return {
      ...options,
      timeout:
        this.appEnvironments.flowControllerRequestTimeoutMs ?? LandingController.DEFAULT_FLOW_CONTROLLER_TIMEOUT_MS,
    };
  }

  private isValidChatSessionId(sessionId?: string): boolean {
    return !!sessionId && sessionId !== 'null' && sessionId !== 'undefined';
  }

  /**
   * Visitor id из виджета — стабильный uuid из localStorage. Принимать можно
   * только такой формат: поле приходит из тела запроса, и без фильтра в
   * VarChar(255) улетало что угодно, включая чужие userId.
   */
  private resolveChatUserId(value?: string): string | undefined {
    const raw = (value || '').trim();

    return /^[A-Za-z0-9_-]{6,64}$/.test(raw) ? raw : undefined;
  }

  /**
   * Публичные чтения лендинга идут мимо SsoGuard: guard на каждом запросе читает
   * tenant из Keyv(Redis), а при недоступном кэше/БД этот await не завершается
   * никогда — вся статистика страницы замирала в «Загрузка...». Пользователь для
   * этих эндпоинтов не используется, поэтому guard только мешал.
   */
  @SkipSsoGuard()
  @Get('stats')
  @ApiOkResponse({ type: LandingAllStatsResponse })
  async stats() {
    return { allStats: await this.metricsDynamicService.getAllSync() };
  }

  /**
   * Просмотры/лайки видео на YouTube / Rutube / VK Видео для лендинга.
   * Выборка с площадок, кэш на час и история-тренд — в VideoStatsService;
   * запросы к площадкам с TTL-гейтом, поэтому частыми не станут.
   * Любой канал без данных возвращает null — лендинг просто скрывает счётчик.
   */
  @SkipSsoGuard()
  @Get('video-stats')
  @ApiOkResponse({ type: LandingVideoStatsResponse })
  async videoStats(
    @Query('yt') yt?: string,
    @Query('rutube') rutube?: string,
    @Query('vk') vk?: string,
  ): Promise<LandingVideoStatsResponse> {
    return this.videoStatsService.getStats({ yt, rutube, vk });
  }

  /**
   * Все видео лендинга: ссылки, описания, ID-шники площадок + статистика
   * (просмотры/лайки) по каждой. Один запрос вместо N вызовов video-stats —
   * фронтенд получает всё разом и больше не хранит данные в коде.
   */
  @SkipSsoGuard()
  @Get('videos')
  @ApiOkResponse({ type: LandingVideosResponse })
  async videos(): Promise<LandingVideosResponse> {
    return this.videoStatsService.getAllVideosWithStats();
  }

  /**
   * Музыкальные релизы лендинга: метаданные альбома, iframe-плееры площадок,
   * ссылки на витрины и трек-лист. Только конфигурация — внешних запросов нет,
   * счётчики прослушиваний площадки публично не отдают.
   */
  @SkipSsoGuard()
  @Get('albums')
  @ApiOkResponse({ type: LandingMusicAlbumsResponse })
  albums(): LandingMusicAlbumsResponse {
    return this.musicAlbumsService.getAllAlbums();
  }

  /**
   * История значений метрик для лендинга: по ней рисуем тренд-бейджи (↑ рост,
   * ↓ спад, ★ без изменений) и модалку с последними значениями.
   * Ключи — `level1|level2|level3` через запятую (их отдаёт разметка бейджей).
   * Только чтение из metricsDynamicHistory, внешних запросов нет.
   */
  @SkipSsoGuard()
  @Get('metric-history')
  @ApiOkResponse({ type: LandingMetricHistoryResponse })
  async metricHistory(
    @Query('keys') keys?: string,
    @Query('limit') limit?: string,
  ): Promise<LandingMetricHistoryResponse> {
    return { items: await this.metricsDynamicService.getHistoryForKeys((keys ?? '').split(','), Number(limit)) };
  }

  @Post('send-message')
  @ApiOkResponse({ type: StatusResponse })
  async sendMessage(@Body() args: LandingSendMessageDto, @InjectTranslateFunction() getText: TranslateFunction) {
    if (!this.appEnvironments.landingBotToken || !this.appEnvironments.landingChatId) {
      this.logger.error('Landing bot token or chat ID is not set');
      throw new UnauthorizedException('Bot configuration is incomplete');
    }
    const url = `https://api.telegram.org/bot${this.appEnvironments.landingBotToken}/sendMessage`;
    const messageLines = ['<u>Сообщение с site15.ru</u>', `<b>Дата:</b> <i>${new Date().toLocaleString()}</i>`];
    if (args.name) {
      messageLines.push(`<b>Имя:</b> <i>${args.name}</i>`);
    }
    if (args.email) {
      let contact = args.email;
      if (contact.includes('@') && contact.split('@')[0]) {
        contact = `<pre>${contact}</pre>`;
      } else if (!contact.includes('@')) {
        contact = `@${contact}`;
      }
      messageLines.push(`<b>E-mail/Телеграм:</b> <i>${contact}</i>`);
    }
    messageLines.push(`<b>Сообщение:</b> <i>${args.message}</i>`);
    const response = await customFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      data: {
        chat_id: -1 * +this.appEnvironments.landingChatId,
        text: messageLines.join('\n'),
        parse_mode: 'HTML',
      },
    });

    const result = await response.json();
    // this.logger.debug({ sendMessageResult: result });
    return { message: getText('ok') };
  }

  @Post('chat/send-message')
  @ApiOkResponse({ type: ChatMessageDto })
  async chatSendMessage(@Body() args: ChatSendMessageDto): Promise<ChatMessageDto> {
    const flowControllerUrl = this.appEnvironments.flowControllerUrl;
    const apiKey = this.appEnvironments.flowControllerApiKey;

    // Check if API key is configured
    if (!apiKey) {
      this.logger.warn('Flow Controller API key not configured, using fallback responses');
      return this.getFallbackResponse(args);
    }

    try {
      // Send message to Flow Controller with API key authentication
      const url = `${flowControllerUrl}/flow/message/send`;
      //    this.logger.debug(
      //      `Sending message to Flow Controller with API key authentication ${url}, options: ${JSON.stringify({
      //        message: args.message,
      //        ...(args.sessionId ? { dialogId: args.sessionId } : {}), // Using sessionId as dialogId
      //      })}`,
      //    );
      const response = await customFetch(
        url,
        this.getFlowControllerRequestOptions({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
          },
          data: {
            message: args.message,
            ...(args.sessionId ? { dialogId: args.sessionId } : {}),
          },
        }),
      );
      const result = await response.json();

      if (!response.ok) {
        this.logger.error(`Flow Controller error: ${response.status} - ${response.statusText}`);
        return { ...this.getFallbackResponse(args), message: result.response, sessionId: result.dialogId };
      }

      // Return the bot's response
      const botMessage: ChatMessageDto = {
        id: result.messageId || this.generateMessageId(),
        sessionId: result.dialogId,
        message: result.answer,
        sender: 'bot',
        timestamp: result.answerSentAt ? new Date(result.answerSentAt) : null,
        name: 'Site Assistant',
        isProcessing: true,
        isError: false,
      };

      return botMessage;
    } catch (error) {
      this.logger.debug({ flowControllerResponse: { ...error } });
      this.logger.error('Error communicating with Flow Controller:', error);
      return this.getFallbackResponse(args);
    }
  }

  @Get('chat/list-messages/:sessionId')
  @ApiOkResponse({ type: ChatListMessagesResponse })
  async chatListMessages(@Param('sessionId') sessionId: string): Promise<ChatListMessagesResponse> {
    if (!this.isValidChatSessionId(sessionId)) {
      return { messages: [] };
    }

    const flowControllerUrl = this.appEnvironments.flowControllerUrl;
    const apiKey = this.appEnvironments.flowControllerApiKey;

    // Check if API key is configured
    if (!apiKey) {
      this.logger.warn('Flow Controller API key not configured, returning empty message list');
      return {
        messages: [],
      };
    }

    try {
      // Get dialog messages from Flow Controller with API key authentication
      const params = new URLSearchParams({
        dialogId: sessionId,
        showPrompts: 'true',
        curPage: '1',
        perPage: '50', // Get recent messages
      });

      const response = await customFetch(
        `${flowControllerUrl}/flow/dialog?${params}`,
        this.getFlowControllerRequestOptions({
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
          },
        }),
        true,
      );

      const result = await response.json();
      if (!response.ok) {
        this.logger.debug({ flowControllerResponse: result });
        this.logger.error(`Flow Controller error: ${response.status} - ${response.statusText}`);
        return {
          messages: [],
        };
      }

      // Convert Flow Controller format to our format
      // Each dialog item contains both user question and bot answer
      const messages: ChatMessageDto[] = [];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      result.items.forEach((item: any) => {
        // Add user message
        messages.push({
          id: `user_${item.id}`,
          sessionId: sessionId,
          message: item.question,
          sender: 'user',
          timestamp: item.questionReceivedAt ? new Date(item.questionReceivedAt) : null,
          name: 'User',
          isProcessing: false,
          isError: false,
        });

        // Add bot response
        messages.push({
          id: `bot_${item.id}`,
          sessionId: sessionId,
          message: item.answer,
          sender: 'bot',
          timestamp: item.answerSentAt ? new Date(item.answerSentAt) : null,
          name: 'Site Assistant',
          isProcessing: item.isProcessing,
          isError: false,
          info: item.info,
          prompts: item.prompts,
        });
      });

      return { messages };
    } catch (error) {
      this.logger.error('Error fetching dialog from Flow Controller:', error);
      return {
        messages: [],
      };
    }
  }

  private generateMessageId(): string {
    return Date.now().toString() + Math.random().toString(36).substr(2, 9);
  }

  private getFallbackResponse(args: ChatSendMessageDto): ChatMessageDto {
    const botGreetings = [
      'Извините, но чат временно недоступен. 🙏',
      'К сожалению, функция чата сейчас не работает. Попробуйте позже.',
      'Чат временно отключен. Мы работаем над исправлением.',
      'Извините за неудобства, чат находится на техническом обслуживании.',
      'Функция чата временно недоступна. Скоро всё заработает!',
      'Чат не работает в данный момент. Пожалуйста, попробуйте позже.',
      'К сожалению, чат сейчас недоступен. Мы уже решаем эту проблему.',
    ];

    const randomGreeting = botGreetings[Math.floor(Math.random() * botGreetings.length)];

    return {
      id: this.generateMessageId(),
      sessionId: args.sessionId || '',
      message: randomGreeting,
      sender: 'bot',
      timestamp: new Date(),
      name: 'Site Assistant',
      isProcessing: false,
      isError: true,
    };
  }

  /**
   * Агентный чат по сайту и видео-блогу.
   * Поддерживает SSE-стриминг для показа шагов агента в реальном времени.
   * Без Accept: text/event-stream вопрос ставится в очередь и возвращается
   * 202 — готовый ответ клиент читает из chat/history.
   */
  @SkipSsoGuard()
  @Post('chat/ask')
  @ApiOkResponse({ type: ChatAskQueuedResponse })
  async chatAsk(
    @Body() args: ChatAskDto,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`Chat question: ${args.question.substring(0, 100)}...`);

    // Идентичность посетителя — единственный ключ, по которому история
    // разкладывается по людям. Без неё персист выключаем: общая сессия на всех
    // означала бы, что следующий посетитель увидит чужой разговор.
    const visitorId = this.resolveChatUserId(args.userId);
    const userId = visitorId || req.ip || 'anonymous';
    let sessionId: string | undefined;

    try {
      if (visitorId) {
        const session = await this.chatHistoryService.resolveSession(
          visitorId,
          args.sessionId,
          !!args.newSession,
        );
        sessionId = session.id;
        this.logger.debug(`Using chat session: ${sessionId}`);
      }
    } catch (error) {
      this.logger.error('Error getting/creating chat session:', error);
      // Продолжаем без сессии если БД недоступна
    }

    // Проверяем нужен ли стриминг
    const acceptHeader = req.headers.accept || '';
    const useStream = acceptHeader.includes('text/event-stream');

    if (useStream) {
      // SSE-стриминг
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();

      try {
        // Отправляем начало стрима
        res.write(`data: ${JSON.stringify({ type: 'start', sessionId })}\n\n`);

        const result = await this.chatService.processQuestionStreamed(
          args.question,
          args.history,
          userId,
          (step) => {
            // Отправляем каждый шаг агента
            res.write(`data: ${JSON.stringify({ type: 'step', step })}\n\n`);
          },
          sessionId,
        );

        // Отправляем финальный ответ
        res.write(`data: ${JSON.stringify({ type: 'complete', result, sessionId })}\n\n`);
        res.end();
      } catch (error) {
        this.logger.error('SSE stream error:', error);
        res.write(`data: ${JSON.stringify({ type: 'error', message: 'Ошибка при обработке запроса' })}\n\n`);
        res.end();
      }
    } else {
      // Обычный JSON-ответ: вопрос ставится в очередь, ответ приходит отдельно
      // в chat/history. Так запрос не висит открытым десятки секунд, а реплика
      // пользователя попадает в БД до обращения к модели.
      if (!sessionId) {
        // Сессии нет (приватный режим, недоступная БД) — отслеживать нечего,
        // поэтому обрабатываем на месте, как до появления очереди
        const result = await this.chatService.processQuestion(args.question, args.history, userId);

        res.json({
          accepted: false,
          answer: result.answer,
          steps: result.steps,
          sources: result.sources,
          videoClips: result.videoClips,
          musicTracks: result.musicTracks,
        });
        return;
      }

      // Личный режим: реплика уходит человеку, ассистент её не читает и модель не
      // вызывает. Сообщение всё равно остаётся строкой чата - диалог не распадается.
      // Проверка идёт вместо precheck, а не вместе с ним: оба тратят токен лимита,
      // а фильтр промпт-инъекций здесь не нужен - текст читает человек.
      if (args.direct) {
        const directRejection = this.chatService.precheckDirect(args.question, userId);

        if (directRejection) {
          res.json({ accepted: false, answer: directRejection, steps: [], sources: [], sessionId });
          return;
        }

        const direct = await this.deliverDirectMessage(sessionId, args.question, userId);

        if (direct) {
          res
            .status(202)
            .json({
              accepted: true,
              messageId: direct.messageId,
              escalationId: direct.escalationId,
              sessionId,
              direct: true,
            });
          return;
        }
      }

      const rejection = this.chatService.precheck(args.question, userId);

      if (rejection) {
        res.json({ accepted: false, answer: rejection, steps: [], sources: [], sessionId });
        return;
      }

      try {
        const messageId = await this.chatQueueService.enqueue({
          sessionId,
          question: args.question,
          history: args.history || [],
          userId,
        });

        res.status(202).json({ accepted: true, messageId, sessionId });
        return;
      } catch (error) {
        // Очередь недоступна — уходим в синхронную обработку, чтобы чат работал
        this.logger.error('Chat queue error:', error);

        const result = await this.chatService.processQuestion(args.question, args.history, userId, sessionId);

        res.json({
          accepted: false,
          answer: result.answer,
          steps: result.steps,
          sources: result.sources,
          videoClips: result.videoClips,
          musicTracks: result.musicTracks,
          sessionId,
        });
      }
    }
  }

  /**
   * Личная реплика: пишем её в историю и передаём оператору. Строка сразу
   * закрывается как 'answered': вопрос к модели не ставится, а сборщик
   * осиротевших 'pending' закрыл бы сообщение, которого человек может ждать
   * часами. Ответ возвращается в ту же сессию тем же маршрутом, что и ответ на
   * эскалацию.
   *
   * null - история недоступна: личный ответ некуда возвращать, пусть вопрос
   * обработается обычным путём.
   */
  private async deliverDirectMessage(
    sessionId: string,
    text: string,
    userId: string,
  ): Promise<{ messageId: string; escalationId: string } | null> {
    try {
      const message = await this.chatHistoryService.saveMessage(sessionId, 'user', text.trim(), undefined, [
        { type: 'direct', description: 'Личное сообщение Ильшату' },
      ]);
      const record = this.telegramEscalationService.enqueueDirectMessage({
        userId,
        sessionId,
        text,
        timestamp: new Date(),
      });

      return { messageId: message.id, escalationId: record.id };
    } catch (error) {
      this.logger.error(`[direct] не удалось сохранить личную реплику: ${error}`);
      return null;
    }
  }

  /**
   * Восстановление диалога: клиент приносит visitor id (и, если помнит, id
   * сессии) и получает последние реплики. Метод ничего не создаёт, чтобы
   * обычный просмотр страницы не плодил пустые строки в ChatSession.
   */
  @SkipSsoGuard()
  @Get('chat/history')
  @ApiOkResponse({ type: ChatHistoryResponse })
  async chatHistory(
    @Query('sessionId') sessionId?: string,
    @Query('userId') userId?: string,
  ): Promise<ChatHistoryResponse> {
    const visitorId = this.resolveChatUserId(userId);

    if (!visitorId) {
      return { messages: [] };
    }

    try {
      let session = isUuid(sessionId) ? await this.chatHistoryService.findOwnedSession(sessionId, visitorId) : null;

      if (!session) {
        session = await this.chatHistoryService.findLatestSession(visitorId);
      }

      if (!session) {
        return { messages: [] };
      }

      const messages = await this.chatHistoryService.getSessionMessages(session.id, 50);

      return {
        sessionId: session.id,
        messages: messages.map((message) => ({
          id: message.id,
          role: message.role,
          content: message.content,
          sources: message.sources,
          // Плееры собираем на чтении: в БД лежат таймкоды кадров и слаги разделов,
          // а ids площадок и адреса витрин живут в конфиге и могут поменяться без
          // правки истории
          videoClips: this.chatService.buildVideoClips(message.sources || []),
          musicTracks: this.chatService.buildMusicTracks(message.sources || []),
          steps: message.steps,
          status: message.status,
          error: message.error ?? undefined,
          createdAt: new Date(message.createdAt).toISOString(),
        })),
      };
    } catch (error) {
      this.logger.error('Error loading chat history:', error);
      return { messages: [] };
    }
  }

  /**
   * Список всех частей видео для чата.
   */
  @SkipSsoGuard()
  @Get('chat/parts')
  async chatParts() {
    return {
      parts: this.knowledgeService.getAllParts(),
    };
  }

  /**
   * Эскалация вопроса для ручного ответа.
   *
   * Ответ отдаём сразу: отправка уходит в фон и может занять две попытки по 10 с,
   * а вешать на это HTTP-запрос - значит держать кнопку нажатой дольше, чем живёт
   * терпение посетителя. Итог (ушло/не ушло) клиент догоняет через
   * chat/escalate-status, а весь ход пишет лог TelegramEscalationService.
   */
  @SkipSsoGuard()
  @Post('chat/escalate')
  @HttpCode(202)
  async escalateQuestion(
    @Body() body: { question?: string; botAnswer?: string; userId?: string; sessionId?: string },
  ) {
    const question = (body?.question || '').trim();
    const botAnswer = (body?.botAnswer || '').trim();
    const userId = body?.userId || 'anonymous';

    if (!question) {
      this.logger.warn(`[escalation] отклонено: пустой вопрос от user=${userId}`);
      throw new BadRequestException('Нечего передавать: вопрос пустой');
    }

    // Переписку читаем из базы, а не из тела запроса: клиент может прислать что
    // угодно, а нужен реальный диалог, который вёл этот посетитель
    const sessionId = isUuid(body?.sessionId) ? body.sessionId : undefined;
    const transcript = await this.loadEscalationTranscript(sessionId, userId);

    const record = this.telegramEscalationService.enqueueEscalation({
      userId,
      question: question.slice(0, 2000),
      botAnswer: botAnswer.slice(0, 4000),
      timestamp: new Date(),
      // Ответ оператора возвращается в эту же сессию, поэтому виджету не нужно
      // угадывать, к какому диалогу он относится
      sessionId,
      transcript,
    });

    return {
      success: true,
      accepted: true,
      escalationId: record.id,
      message: 'Отправляю вопрос Ильшату…',
    };
  }

  /**
   * Отметка «ответ неправильный» под репликой бота. Наружу уходит не текст
   * жалобы, а выгрузка диалога из базы JSON-файлом: по одному нажатию непонятно,
   * где ассистент ушёл в сторону. Ход тот же, что у эскалации - 202 и догон
   * статуса через chat/escalate-status.
   */
  @SkipSsoGuard()
  @Post('chat/feedback')
  @HttpCode(202)
  async chatFeedback(
    @Body() body: { userId?: string; sessionId?: string; answer?: string; comment?: string },
  ) {
    const userId = this.resolveChatUserId(body?.userId) || 'anonymous';
    const sessionId = isUuid(body?.sessionId) ? body.sessionId : undefined;
    const answer = (body?.answer || '').trim().slice(0, 4000);
    const comment = (body?.comment || '').trim().slice(0, 500);

    const rejection = this.chatService.precheckFeedback(userId);

    if (rejection) {
      this.logger.warn(`[feedback] отклонено по частоте: user=${userId}`);
      throw new BadRequestException(rejection);
    }

    if (!sessionId && !answer && !comment) {
      this.logger.warn(`[feedback] отклонено: пустая отметка от user=${userId}`);
      throw new BadRequestException('Нечего передавать: отметка пустая');
    }

    // Диалог читаем из базы, а не из тела запроса: клиент присылает только
    // указатель на сессию и отмеченную реплику
    const transcript = await this.loadFeedbackTranscript(sessionId, userId);

    const record = this.telegramEscalationService.enqueueFeedback({
      userId,
      sessionId,
      answer,
      comment,
      timestamp: new Date(),
      transcript,
    });

    this.logger.log(
      `[feedback] user=${userId}, session=${sessionId || '-'}, реплик=${transcript.length}, ` +
        `комментарий=${comment ? 'да' : 'нет'}`,
    );

    return {
      success: true,
      accepted: true,
      escalationId: record.id,
      message: 'Передаю отметку…',
    };
  }

  /**
   * Реплики диалога для выгрузки жалобы. В отличие от эскалации сюда идут статус,
   * источники и шаги поиска: они и показывают, на что опёрся ассистент.
   */
  private async loadFeedbackTranscript(
    sessionId?: string,
    userId = 'anonymous',
  ): Promise<
    Array<{
      role: string;
      content: string;
      at: Date;
      status?: string;
      sources?: unknown[];
      steps?: unknown[];
      error?: string | null;
    }>
  > {
    if (!isUuid(sessionId)) {
      return [];
    }

    try {
      const owned = await this.chatHistoryService.findOwnedSession(sessionId, userId);

      if (!owned) {
        return [];
      }

      const messages = await this.chatHistoryService.getSessionMessages(sessionId, 200);

      return messages
        .filter((message) => message.status !== 'pending')
        .map((message) => ({
          role: message.role,
          content: message.content || '',
          at: message.createdAt,
          status: message.status,
          sources: message.sources,
          steps: message.steps,
          error: message.error,
        }));
    } catch (error) {
      this.logger.warn(`[feedback] не удалось прочитать переписку ${sessionId}: ${error}`);
      return [];
    }
  }

  /**
   * Реплики диалога для эскалации. Чужой sessionId ничего не отдаёт, а сбой
   * чтения не должен срывать отправку: без переписки вопрос всё равно
   * дойдёт, просто Ильшат увидит меньше контекста.
   */
  private async loadEscalationTranscript(
    sessionId?: string,
    userId = 'anonymous',
  ): Promise<Array<{ role: string; content: string; at: Date }>> {
    if (!isUuid(sessionId)) {
      return [];
    }

    try {
      const owned = await this.chatHistoryService.findOwnedSession(sessionId, userId);

      if (!owned) {
        return [];
      }

      const messages = await this.chatHistoryService.getSessionMessages(sessionId, 200);

      return messages
        .filter((message) => !!message.content && message.status !== 'pending')
        .map((message) => ({ role: message.role, content: message.content, at: message.createdAt }));
    } catch (error) {
      this.logger.warn(`[escalation] не удалось прочитать переписку ${sessionId}: ${error}`);
      return [];
    }
  }

  /**
   * Итог асинхронной отправки: 'queued' -> 'sent' | 'failed'. Чужой escalationId
   * ничего не отдаёт: в записи лежит первая строка вопроса другого посетителя.
   */
  @SkipSsoGuard()
  @Get('chat/escalate-status')
  escalateStatus(@Query('id') id?: string, @Query('userId') userId?: string) {
    const record = id && userId ? this.telegramEscalationService.getStatus(id, userId) : null;

    if (!record) {
      return { status: 'unknown', message: 'Эскалация не найдена.' };
    }

    const messages: Record<string, string> = {
      queued: 'Передаём вопрос…',
      sent: 'Вопрос передан Ильшату: ответит здесь, когда будет время.',
      failed: 'Не удалось передать вопрос. Попробуй позже.',
    };

    return {
      status: record.status,
      attempts: record.attempts,
      message: messages[record.status] || '',
    };
  }

  /**
   * Статистика эскалаций (для отладки). Раньше эндпоинт отдавал вопросы всех
   * посетителей любому, кто знал URL; теперь - только записи переданного userId.
   */
  @SkipSsoGuard()
  @Get('chat/escalations')
  async getEscalations(@Query('userId') userId?: string) {
    return this.telegramEscalationService.getStats(userId);
  }
}
