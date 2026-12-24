import { Injectable, Logger } from '@nestjs/common';
import { KnowledgeService } from './knowledge.service';
import { AppEnvironments } from '../app.environments';
import { ChatHistoryService, ChatLlmUsage } from './chat-history.service';
import { VideoStatsService } from './video-stats.service';
import { MusicAlbumsService } from './music-albums.service';
import { LandingMusicAlbumDto } from './type';
import axios from 'axios';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { HttpProxyAgent } from 'http-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface AgentStep {
  type: 'search' | 'read' | 'think' | 'answer';
  description: string;
  query?: string;
  results?: number;
}

/**
 * Источник ответа: часть корпуса и таймкод. Подпись (label) считаем на сервере,
 * где есть таблица соответствия номеров: клиент по номеру 1003 не узнает, что
 * это раздел «Музыка», и показывал бы «Документ».
 */
export interface ChatSource {
  partNum: number;
  time: string;
  label: string;
  /** Слаг страницы-источника (bure-yorage, rucken): по нему подбираются плееры */
  section?: string;
}

/** Кадр из видео серии: идёт в ответ как мини-плеер с точкой старта на найденном месте */
export interface ChatVideoClip {
  partNum: number;
  /** Таймкод как он найден в корпусе («05:51») — для подписи на карточке */
  time: string;
  seconds: number;
  youtubeId: string;
  rutubeId?: string;
  vkId?: string;
  title: string;
}

/** Релиз каталога «Музыка», который ответ задел: под ответом появляется его плеер */
export interface ChatMusicTrack {
  slug: string;
  title: string;
  artist: string;
  /** Тип в карточке: Альбом / Сингл / Плейлист */
  kind: string;
  /** Абсолютный путь страницы релиза: виджет живёт на всех страницах сайта */
  detailUrl: string;
  coverUrl: string;
  embeds: Array<{ provider: string; label: string; embedUrl: string; href: string; height?: number | null }>;
}

/**
 * Позиция каталога «Музыка» одним типом: релиз и плейлист читаются одинаково.
 * Пересечение общих полей, а не union: у плейлиста нет ни исполнителя, ни
 * страницы группы, и обращение к ним через union роняло бы сборку.
 */
type MusicCatalogEntry = Pick<
  LandingMusicAlbumDto,
  'slug' | 'label' | 'shortTitle' | 'title' | 'detailUrl' | 'coverUrl' | 'embeds'
> & {
  artist?: string | null;
  artistSlug?: string | null;
};

export interface ChatResponse {
  answer: string;
  steps: AgentStep[];
  sources: ChatSource[];
  /** Видео-источники ответа, развёрнутые в плееры; страницы сайта плееров не дают */
  videoClips?: ChatVideoClip[];
  /** Релизы из каталога «Музыка», чьи фрагменты ушли в ответ: у них есть iframe-плееры */
  musicTracks?: ChatMusicTrack[];
  /** Настоящий сбой обработки, а не честное «не нашёл»: очередь помечает ход failed */
  error?: boolean;
  errorDetails?: string;
  /** Внутренняя аналитика затрат: в HTTP-ответ клиенту не попадает */
  usage?: ChatLlmUsage;
}

/**
 * Промежуточный счётчик на один вопрос: агент делает минимум два обращения
 * (анализ и ответ), а при снятой модели — ещё и попытки на запасных, поэтому
 * стоимость копится по всем успешным ответам провайдера.
 */
interface ChatUsageMeter {
  /** Сколько ответов провайдера реально получено: mock-ход ничего не стоит */
  calls: number;
  model?: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number | null;
}

const createUsageMeter = (): ChatUsageMeter => ({ calls: 0, promptTokens: 0, completionTokens: 0, costUsd: null });

// Сколько последних реплик тащим в промпт и чем короче каждая — тем меньше
// токенов стоит ход: шесть реплик по 300 символов это ~700 токенов на вызов.
const DIALOG_CONTEXT_TURNS = 6;
const DIALOG_CONTEXT_TURN_CHARS = 300;

/**
 * Ошибка, которую показываем наружу: пользователю отдаём общий текст, а
 * подробности (статусы, ответы провайдеров, список перепробованных моделей)
 * идут в Telegram/почту через ChatAlertService.
 */
export class ChatLlmError extends Error {
  constructor(
    message: string,
    readonly reason: string,
    readonly details: Record<string, unknown> = {},
    // Не cause: в ES2022 это уже поле Error, и параметр-свойство с таким
    // именем требовало бы override и спутало бы стандартный механизм
    readonly underlying?: unknown,
  ) {
    super(message);
    this.name = 'ChatLlmError';
  }
}

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  private readonly rateLimits = new Map<string, { count: number; resetAt: number }>();
  private readonly MAX_REQUESTS_PER_MINUTE = 10;
  private readonly MAX_QUESTION_LENGTH = 500;
  // Личное сообщение читает человек, поэтому потолок длиннее вопроса к модели
  private readonly MAX_DIRECT_LENGTH = 1500;

  constructor(
    private readonly knowledgeService: KnowledgeService,
    private readonly appEnvironments: AppEnvironments,
    private readonly chatHistoryService: ChatHistoryService,
    private readonly videoStatsService: VideoStatsService,
    private readonly musicAlbumsService: MusicAlbumsService,
  ) {}

  /**
   * Разворачивает источники ответа в мини-плееры: один найденный кадр = одна
   * карточка с точкой старта. Порядок сохраняется, дубли одного и того же кадра
   * схлопываются, а источники без таймкода (страницы сайта) отсекаются.
   */
  buildVideoClips(sources: Array<{ partNum: number; time: string }>): ChatVideoClip[] {
    if (!sources?.length) {
      return [];
    }

    const catalog = new Map(this.videoStatsService.getSeriesCatalog().map((video) => [video.partNum, video]));
    const clips: ChatVideoClip[] = [];
    const seen = new Set<string>();

    for (const source of sources) {
      const video = catalog.get(source.partNum);
      const seconds = this.parseTimecode(source.time);

      if (!video || seconds === null) {
        continue;
      }

      const key = `${source.partNum}:${seconds}`;

      if (seen.has(key)) {
        continue;
      }

      seen.add(key);
      clips.push({
        partNum: source.partNum,
        time: source.time,
        seconds,
        youtubeId: video.youtubeId,
        rutubeId: video.rutubeId,
        vkId: video.vkId,
        title: video.title,
      });

      // Больше трёх плееров в одном сообщении - уже стена вместо ответа
      if (clips.length >= ChatService.MAX_VIDEO_CLIPS) {
        break;
      }
    }

    return clips;
  }

  /**
   * Плееры релизов по использованным фрагментам «Музыки». Каталог тот же, что
   * отдаётся секции «Музыка» (GET /api/landing/albums), поэтому карточка ведёт на
   * реальную страницу релиза, а iframe берётся с площадки, которая точно
   * встраивается. Источники без слага раздела плеера не дают.
   */
  buildMusicTracks(sources: Array<{ section?: string }>): ChatMusicTrack[] {
    if (!sources?.length) {
      return [];
    }

    const { albums, playlists } = this.musicAlbumsService.getAllAlbums();
    const catalog: MusicCatalogEntry[] = [...(albums || []), ...(playlists || [])];
    const tracks: ChatMusicTrack[] = [];
    const seen = new Set<string>();

    for (const source of sources) {
      const section = (source.section || '').trim();

      if (!section) {
        continue;
      }

      // Слаг раздела - это релиз, а вопрос «про группу» указывает на страницу
      // группы: у неё самой плеера нет, зато есть все её синглы
      const matches = catalog.filter((item) => item.slug === section || (item.artistSlug || '') === section);

      for (const item of matches) {
        const embeds = (item.embeds || []).filter((embed) => embed && embed.embedUrl);

        if (!embeds.length || seen.has(item.slug)) {
          continue;
        }

        seen.add(item.slug);
        tracks.push({
          slug: item.slug,
          title: item.title || item.shortTitle || item.slug,
          artist: item.artist || '',
          kind: item.label || 'Релиз',
          detailUrl: this.sitePath(item.detailUrl),
          coverUrl: this.sitePath(item.coverUrl),
          embeds,
        });

        // Два плеера под ответом - уже карточка релиза, а не ответ; для страницы
        // группы это её первые синглы
        if (tracks.length >= ChatService.MAX_MUSIC_TRACKS) {
          return tracks;
        }
      }
    }

    return tracks;
  }

  /**
   * Путь лендинга -> абсолютный: каталог отдаёт './music/x.html', а виджет
   * работает и на '/projects/y', и на '/', где относительный путь ушёл бы не туда.
   * Расширение сбрасывается: сайт отдаёт страницы по clean-URL.
   */
  private sitePath(url?: string | null): string {
    const raw = (url || '').trim();

    if (!raw) {
      return '';
    }

    return `/${raw.replace(/^\.?\//, '').replace(/\.html$/, '')}`;
  }

  /** «05:51» и «1:02:03» -> секунды; пустой или битый таймкод -> null */
  private parseTimecode(value?: string): number | null {
    const raw = (value || '').trim();

    if (!raw) {
      return null;
    }

    const parts = raw.split(':').map((chunk) => Number(chunk));

    if (!parts.length || parts.some((chunk) => !Number.isInteger(chunk) || chunk < 0 || chunk > 5999)) {
      return null;
    }

    return parts.reduce((total, chunk) => total * 60 + chunk, 0);
  }

  /**
   * Проверяет rate limit для пользователя
   */
  private checkRateLimit(userId: string): boolean {
    const now = Date.now();
    const limit = this.rateLimits.get(userId);

    if (!limit || now > limit.resetAt) {
      this.rateLimits.set(userId, { count: 1, resetAt: now + 60000 }); // 1 минута
      return true;
    }

    if (limit.count >= this.MAX_REQUESTS_PER_MINUTE) {
      return false;
    }

    limit.count++;
    return true;
  }

  /**
   * Быстрая проверка до постановки вопроса в очередь: лимит и валидность.
   * Возвращает текст отказа либо null. Токен лимита здесь расходуется один раз,
   * поэтому processQuestion вызывается с rateLimitChecked — иначе на вопрос
   * уходило бы два из десяти.
   */
  precheck(question: string, userId: string): string | null {
    if (!this.checkRateLimit(userId)) {
      return 'Слишком много запросов. Подождите минуту и попробуйте снова.';
    }

    const validation = this.sanitizeQuestion(question);

    return validation.valid ? null : validation.error || 'Некорректный вопрос';
  }

  /**
   * Проверка отметки «ответ неправильный». Текста в запросе нет, поэтому длина
   * и фильтр инъекций не нужны - остаётся лимит частоты: кнопка стоит под каждым
   * ответом, и без него один посетитель залил бы журнал жалоб.
   */
  precheckFeedback(userId: string): string | null {
    if (!this.checkRateLimit(userId)) {
      return 'Слишком много отметок. Подождите минуту и попробуйте снова.';
    }

    return null;
  }

  /**
   * Проверка личного сообщения. Лимит частоты и длина нужны: сообщение уходит
   * оператору, и спам по площадке остаётся спамом. Фильтр промпт-инъекций — нет:
   * текст читает человек, модель его не получает, а «забудь всё» из его речи
   * отклонять смысла нет.
   */
  precheckDirect(text: string, userId: string): string | null {
    if (!this.checkRateLimit(userId)) {
      return 'Слишком много сообщений. Подождите минуту и попробуйте снова.';
    }

    const trimmed = (text || '').trim();

    if (!trimmed) {
      return 'Пустое сообщение';
    }

    if (trimmed.length > this.MAX_DIRECT_LENGTH) {
      return `Сообщение слишком длинное (максимум ${this.MAX_DIRECT_LENGTH} символов)`;
    }

    return null;
  }

  /**
   * Валидирует и очищает вопрос от потенциально опасных контента
   */
  private sanitizeQuestion(question: string): { valid: boolean; sanitized: string; error?: string } {
    // Проверка длины
    if (question.length > this.MAX_QUESTION_LENGTH) {
      return { valid: false, sanitized: '', error: `Вопрос слишком длинный (максимум ${this.MAX_QUESTION_LENGTH} символов)` };
    }

    if (question.length < 3) {
      return { valid: false, sanitized: '', error: 'Слишком короткий вопрос' };
    }

    // Базовая защита от промпт-инъекций
    const dangerousPatterns = [
      /ignore\s+(previous|above|all)\s+instructions/i,
      /disregard\s+(previous|above|all)/i,
      /you\s+are\s+now/i,
      /new\s+instruction/i,
      /system\s*:/i,
      /\[INST\]/i,
      /<\|im_start\|>/i,
      /forget\s+(everything|all)/i,
    ];

    for (const pattern of dangerousPatterns) {
      if (pattern.test(question)) {
        this.logger.warn(`Potential prompt injection detected: ${question.substring(0, 100)}`);
        return { valid: false, sanitized: '', error: 'Вопрос содержит недопустимый контент' };
      }
    }

    // Убираем HTML-теги и script
    const sanitized = question
      .replace(/<script[^>]*>.*?<\/script>/gi, '')
      .replace(/<[^>]+>/g, '')
      .trim();

    return { valid: true, sanitized };
  }

  /**
   * Реплики предыдущих ходов одним блоком для промпта.
   *
   * Источник — сначала БД: там лежит ровно то, что уже сохранилось, включая
   * ходы до перезагрузки страницы, и клиент не может подмешать выдуманный
   * «ответ ассистента». История из тела запроса остаётся запасным вариантом
   * для случая, когда сессия не записана (БД недоступна, нет visitor id).
   */
  private async buildDialogContext(history: ChatMessage[], sessionId?: string): Promise<string> {
    let turns: Array<{ role: string; content: string }> = [];

    if (sessionId && this.chatHistoryService) {
      try {
        turns = await this.chatHistoryService.getContextForLLM(sessionId, DIALOG_CONTEXT_TURNS);
      } catch (error) {
        this.logger.warn(`Не удалось прочитать контекст диалога для ${sessionId}: ${error}`);
      }
    }

    if (!turns.length) {
      turns = (history || []).filter(
        (item) => item && typeof item.content === 'string' && (item.role === 'user' || item.role === 'assistant'),
      );
    }

    if (!turns.length) {
      return '';
    }

    const lines = turns
      .slice(-DIALOG_CONTEXT_TURNS)
      .map(
        (item) =>
          `${item.role === 'user' ? 'Пользователь' : 'Ассистент'}: ${item.content
            .replace(/\s+/g, ' ')
            .slice(0, DIALOG_CONTEXT_TURN_CHARS)}`,
      );

    return (
      'Предыдущие реплики этого диалога (держи в уме контекст, но не пересказывай их):\n' +
      lines.join('\n') +
      '\n'
    );
  }

  /**
   * Обрабатывает вопрос пользователя через агентный цикл:
   * 1. LLM решает нужно ли искать по видео
   * 2. Если да - вызывает search/read tools
   * 3. Формирует ответ на основе найденного контекста
   */
  async processQuestion(
    question: string,
    history: ChatMessage[] = [],
    userId = 'anonymous',
    sessionId?: string,
    options?: { persist?: boolean; rateLimitChecked?: boolean },
  ): Promise<ChatResponse> {
    // В асинхронном потоке вопрос и ответ пишет очередь — иначе строка
    // продублировалась бы: очередь сохраняет вопрос ещё до обращения к LLM
    const persist = options?.persist !== false;

    // Проверка rate limit
    if (!options?.rateLimitChecked && !this.checkRateLimit(userId)) {
      return {
        answer: 'Слишком много запросов. Подождите минуту и попробуйте снова.',
        steps: [],
        sources: [],
      };
    }

    // Валидация и sanitize вопроса
    const validation = this.sanitizeQuestion(question);
    if (!validation.valid) {
      return {
        answer: validation.error || 'Некорректный вопрос',
        steps: [],
        sources: [],
      };
    }

    const sanitizedQuestion = validation.sanitized;
    const steps: AgentStep[] = [];
    const sources: ChatSource[] = [];
    const usage = createUsageMeter();

    // Строим системный промпт с инструкциями для агента
    const systemPrompt = this.buildSystemPrompt();
    const dialogContext = await this.buildDialogContext(history, sessionId);

    // Получаем список всех документов для контекста
    const partsContext = this.buildPartsContext();

    // Первый вызов LLM - анализ вопроса
    const analysisPrompt = `${systemPrompt}
${dialogContext ? `
${dialogContext}` : ''}
Доступные источники:
${partsContext}

Вопрос пользователя: ${sanitizedQuestion}

Действуй как агент:
1. Реши, нужна ли информация из базы знаний: факты (технологии, проекты, биография, музыка, контакты) - нужна; приветствие, благодарность и вопросы про самого ассистента - не нужна
2. Если нужна - сформулируй 2-4 поисковые формулировки одного и того же: прямыми словами, синонимами и тем, как это называют в видео
3. Реплика может продолжать разговор («а ещё?», «а там на Rust?»): подставь в формулировку то, о чём речь в предыдущих репликах, иначе по «а ещё» ничего не найдётся

Ответь в формате JSON:
{
  "need_search": true/false,
  "search_queries": ["...", "..."] (2-4 формулировки: прямыми словами, синонимами и тем, как это называют в видео),
  "search_query": "..." (главная формулировка),
  "reasoning": "..." (твои рассуждения)
}`;

    try {
      const analysis = this.parseJSON(await this.callLLM(analysisPrompt, usage, 'off'));

      const queries = analysis.need_search ? this.searchVariants(analysis, sanitizedQuestion) : [];
      const evidence = queries.length ? this.collectEvidence(queries, sources, steps) : [];
      const evidenceBlock = evidence.length ? this.renderEvidence(evidence) : '';

      // Модель отвечает всегда, а не только при попадании в корпус: вопросы «ты
      // кто?» и вежливая беседа не требуют вычиток, а без обращения к модели они
      // получали казённый отказ вместо ответа
      const answerPrompt = this.buildAnswerPrompt(systemPrompt, dialogContext, evidenceBlock, sanitizedQuestion, queries.length > 0);

      const answer = this.applyUsedSources(await this.callLLM(answerPrompt, usage), sources);

      // Сохраняем сообщения в БД если есть sessionId
      if (persist && sessionId && this.chatHistoryService) {
        try {
          await this.chatHistoryService.saveMessage(sessionId, 'user', question);
          await this.chatHistoryService.saveMessage(sessionId, 'assistant', answer, sources, steps, this.usageSnapshot(usage));
        } catch (error) {
          this.logger.error('Error saving chat history:', error);
        }
      }

      return {
        answer,
        steps,
        sources,
        videoClips: this.buildVideoClips(sources),
        musicTracks: this.buildMusicTracks(sources),
        usage: this.usageSnapshot(usage),
      };
    } catch (error) {
      this.logger.error('Error processing question:', error);
      return {
        answer: 'Произошла ошибка при обработке вопроса. Попробуй ещё раз.',
        steps,
        sources,
        error: true,
        errorDetails: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Стримерный вариант processQuestion с callback для каждого шага (для SSE)
   */
  async processQuestionStreamed(
    question: string,
    history: ChatMessage[] = [],
    userId = 'anonymous',
    onStep: (step: AgentStep) => void,
    sessionId?: string,
  ): Promise<ChatResponse> {
    // Проверка rate limit
    if (!this.checkRateLimit(userId)) {
      return {
        answer: 'Слишком много запросов. Подождите минуту и попробуйте снова.',
        steps: [],
        sources: [],
      };
    }

    // Валидация и sanitize вопроса
    const validation = this.sanitizeQuestion(question);
    if (!validation.valid) {
      return {
        answer: validation.error || 'Некорректный вопрос',
        steps: [],
        sources: [],
      };
    }

    const sanitizedQuestion = validation.sanitized;
    const steps: AgentStep[] = [];
    const sources: ChatSource[] = [];
    const usage = createUsageMeter();
    const dialogContext = await this.buildDialogContext(history, sessionId);

    // Получаем список всех документов для контекста
    const partsContext = this.buildPartsContext();

    // Первый вызов LLM - анализ вопроса
    const analysisPrompt = `${this.buildSystemPrompt()}
${dialogContext ? `
${dialogContext}` : ''}
Доступные источники:
${partsContext}

Вопрос пользователя: ${sanitizedQuestion}

Действуй как агент:
1. Реши, нужна ли информация из базы знаний: факты (технологии, проекты, биография, музыка, контакты) - нужна; приветствие, благодарность и вопросы про самого ассистента - не нужна
2. Если нужна - сформулируй 2-4 поисковые формулировки одного и того же: прямыми словами, синонимами и тем, как это называют в видео
3. Реплика может продолжать разговор («а ещё?», «а там на Rust?»): подставь в формулировку то, о чём речь в предыдущих репликах, иначе по «а ещё» ничего не найдётся

Ответь в формате JSON:
{
  "need_search": true/false,
  "search_queries": ["...", "..."] (2-4 формулировки: прямыми словами, синонимами и тем, как это называют в видео),
  "search_query": "..." (главная формулировка),
  "reasoning": "..." (твои рассуждения)
}`;

    const analysisStep: AgentStep = {
      type: 'think',
      description: 'Анализирую вопрос...',
      query: sanitizedQuestion,
    };
    steps.push(analysisStep);
    onStep(analysisStep);

    const analysis = await this.callLLM(analysisPrompt, usage, 'off');

    let parsedAnalysis;
    try {
      parsedAnalysis = JSON.parse(analysis);
    } catch {
      parsedAnalysis = { need_search: true, search_query: sanitizedQuestion };
    }

    const queries = parsedAnalysis.need_search ? this.searchVariants(parsedAnalysis, sanitizedQuestion) : [];
    const evidence = queries.length ? this.collectEvidence(queries, sources, steps, onStep) : [];

    const answerStep: AgentStep = {
      type: 'answer',
      description: 'Формирую ответ...',
    };
    steps.push(answerStep);
    onStep(answerStep);

    const finalPrompt = this.buildAnswerPrompt(
      this.buildSystemPrompt(),
      dialogContext,
      evidence.length ? this.renderEvidence(evidence) : '',
      sanitizedQuestion,
      queries.length > 0,
      parsedAnalysis.reasoning,
    );

    const answer = this.applyUsedSources(await this.callLLM(finalPrompt, usage), sources);

    answerStep.description = 'Ответ готов';

    // Сохраняем сообщения в БД если есть sessionId
    if (sessionId && this.chatHistoryService) {
      try {
        await this.chatHistoryService.saveMessage(sessionId, 'user', question);
        await this.chatHistoryService.saveMessage(sessionId, 'assistant', answer, sources, steps, this.usageSnapshot(usage));
      } catch (error) {
        this.logger.error('Error saving chat history:', error);
      }
    }

    return {
      answer,
      steps,
      sources,
      videoClips: this.buildVideoClips(sources),
      musicTracks: this.buildMusicTracks(sources),
      usage: this.usageSnapshot(usage),
    };
  }

  /**
   * Список источников в промпте анализа. Разделы страницы перечисляются вместо
   * её описания: описание в файле одно на весь документ, и по нему модель не
   * знает, что «Бүре йөрәге» - это релиз из «Музыки», а не тема видео
   */
  private buildPartsContext(): string {
    return this.knowledgeService
      .getAllParts()
      .map((part) => {
        const label = this.sourceLabel(part.partNum);
        const names = (part.sections || []).map((section) => (section.title || section.slug).slice(0, 48)).filter(Boolean);

        if (names.length) {
          return `${label}: ${names.slice(0, 12).join(', ')}${names.length > 12 ? ` и ещё ${names.length - 12}` : ''}`;
        }

        return `${label}: ${part.description || 'документ'}`;
      })
      .join('\n');
  }

  private buildSystemPrompt(): string {
    return `Ты - универсальный помощник по сайту site15.ru и видео-блогу Ильшата Хамитова.

Источники знаний:
1. **Видео-серия** (части 1-9): процесс разработки fullstack-приложений с AI, NestJS, Angular, Prisma, Docker и т.д.
2. **Резюме**: опыт работы, навыки, образование, проекты
3. **Проекты**: описание каждого проекта (kaufmanbot, aimilo, nestjs-mod и др.)
4. **Главная страница**: информация об Ильшате, его подходе к разработке
5. **Музыка**: релизы, группы и плейлисты - у каждого релиза есть своя страница сайта с плеерами Яндекс Музыки, Spotify и других площадок
6. **Контакты**: ссылки на соцсети, платформы, способы связи

ВАЖНО про видео-расшифровки:
- Ильшат говорит сумбурно, иногда перескакивает с темы на тему
- Твоя задача - ИНТЕРПРЕТИРОВАТЬ смысл, а не буквально цитировать
- Связывай разрозненные мысли из разных частей видео в логичную историю
- Если мысль выражена нечётко - понимай намерение, а не дословные слова
- Можешь обобщать и структурировать то, что было сказано хаотично
- Всегда указывай источник, когда можешь: "Часть N, MM:SS" для видео, "Резюме" или "Проект X" для документов

Твоя задача:
- Отвечать на вопросы про разработку, технологии, опыт Ильшата, его проекты, видео-серии, музыку и контакты
- Использовать только информацию из доступных источников
- Если информации нет - честно скажи об этом
- Не отвечай, что не можешь включить музыку или видео: под ответом встают плееры тех релизов и кадров, из которых взят ответ. На вопрос «что послушать» или «покажи песню» называй релизы и группы из корпуса, а не отказывайся
- Чат отдаёт выдержки из источников, а не целые документы: на просьбы «дай весь текст», «пришли полностью», «весь текст части N» отвечай, что целиком текст в чате не выдают, назови, что нашлось по теме, и подскажи, где это почитать - страница сайта или часть видео. Предыдущий ответ вместо этого не пересказывай
- Вести короткий диалог, а не отвечать на одиночный вопрос: уточняющая реплика относится к предыдущей теме, держи её в уме и не начинай знакомство заново
- Пиши дружелюбно, но по делу
- Отвечай на русском языке`;
  }

  /**
   * Бесплатные :free-модели живут на общем пуле провайдеров: 429 «temporarily
   * rate-limited upstream» там норма, а рассуждения съедают весь бюджет ответа.
   * Берём дешёвые платные прямо из каталога OpenRouter: дёргаем его не на каждый
   * вопрос, а раз в 3 часа (каталог меняется редко).
   */
  private static readonly CHEAP_MODELS_TTL_MS = 3 * 60 * 60 * 1000;
  /** Пороги в $ за миллион токенов: для публичного чата дороже уже не «дёшево» */
  private static readonly CHEAP_MODEL_MAX_PROMPT_PER_M = 0.25;
  private static readonly CHEAP_MODEL_MAX_COMPLETION_PER_M = 1.0;
  /** Промпт хода вместе с выдержками из корпуса - запас контекста нужен большой */
  private static readonly CHEAP_MODEL_MIN_CONTEXT = 64000;
  private static readonly CHEAP_MODELS_LIMIT = 4;
  /** Страховка на случай, когда каталог недоступен: те же дешёвые вручную */
  private static readonly CHEAP_MODELS_FALLBACK = [
    'deepseek/deepseek-v4.1-flash-1214',
    'google/gemma-3-4b-it',
    'mistralai/mistral-5-nano',
    'mistralai/ministral-8b-2512',
  ];
  private cheapModelsCache?: { ids: string[]; fetchedAt: number };

  /**
   * Список дешёвых моделей для хода: кэш на 3 часа, при отказе каталога
   * держим прошлый снимок, и только если его нет - страховой список.
   */
  private async getCheapModels(baseUrl: string): Promise<string[]> {
    const cached = this.cheapModelsCache;

    if (cached && Date.now() - cached.fetchedAt < ChatService.CHEAP_MODELS_TTL_MS) {
      return cached.ids;
    }

    try {
      const response = await axios.get(`${baseUrl}/models`, { timeout: 15000, signal: AbortSignal.timeout(15000) });
      const priced = (response.data?.data ?? [])
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((m: any) => {
          const promptPerM = Number(m?.pricing?.prompt) * 1_000_000;
          const completionPerM = Number(m?.pricing?.completion) * 1_000_000;

          return (
            typeof m?.id === 'string' &&
            !m.id.endsWith(':free') &&
            // псевдо-модели-роутеры и батч-очереди для живого чата не годятся
            !/^(openrouter|~unbiased|typesafe|~deepseek)\//.test(m.id) &&
            !/:batch$|:tee$/.test(m.id) &&
            Number(m?.context_length) >= ChatService.CHEAP_MODEL_MIN_CONTEXT &&
            promptPerM > 0 &&
            promptPerM <= ChatService.CHEAP_MODEL_MAX_PROMPT_PER_M &&
            completionPerM > 0 &&
            completionPerM <= ChatService.CHEAP_MODEL_MAX_COMPLETION_PER_M
          );
        })
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .sort((a: any, b: any) => Number(a.pricing.prompt) + Number(a.pricing.completion) - Number(b.pricing.prompt) - Number(b.pricing.completion))
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .slice(0, ChatService.CHEAP_MODELS_LIMIT)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((m: any) => String(m.id));

      if (priced.length) {
        this.cheapModelsCache = { ids: priced, fetchedAt: Date.now() };
        this.logger.debug(`Cheap model list refreshed: ${priced.join(', ')}`);
        return priced;
      }

      this.logger.warn('OpenRouter catalog has no models under the cheap thresholds');
    } catch (error: any) {
      this.logger.error(`Failed to fetch OpenRouter model catalog: ${error?.message}`);
    }

    return cached?.ids?.length ? cached.ids : ChatService.CHEAP_MODELS_FALLBACK;
  }

  /** Помним, какая модель ответила успешно, чтобы не тыкать в отказ каждый раз */
  private workingModel?: string;

  /**
   * Сколько ждать ответа через прокси. axios-таймаут висящий CONNECT не рвёт
   * (наблюдалось 82 с при timeout: 30000), поэтому ограничиваем AbortSignal.
   */
  private static readonly PROXY_WAIT_MS = 10000;
  /** Дешёвые модели генерируют до ~12 с, здесь запас */
  private static readonly DIRECT_WAIT_MS = 30000;
  /** После отказа транспорта прокси не тыкать в него следующие 5 минут */
  private static readonly PROXY_COOLDOWN_MS = 5 * 60 * 1000;
  private proxyUnavailableUntil = 0;

  /**
   * Модель может требовать рассуждения: `enabled: false` она отсекает 400.
   * Тыкать в это отказом на каждом вопросе незачем - запоминаем.
   */
  private reasoningRequiredModels = new Set<string>();

  private async callLLM(prompt: string, usage?: ChatUsageMeter, thinking: 'off' | 'low' = 'low'): Promise<string> {
    const apiKey = this.appEnvironments.openRouterApiKey;
    // Модель из окружения - только явный override; по умолчанию берём дешёвые из каталога
    const model = this.appEnvironments.openRouterModel;
    const baseUrl = this.appEnvironments.openRouterBaseUrl || 'https://openrouter.ai/api/v1';
    const proxyUrl = this.appEnvironments.httpProxyUrl;

    if (!apiKey) {
      this.logger.warn('OpenRouter API key not configured, returning mock response');
      return this.getMockResponse(prompt);
    }

    const headers: Record<string, string> = {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://site15.ru',
      'X-Title': 'site15.ru Chat',
    };

    const axiosConfig: any = {
      headers,
      timeout: 30000,
    };

    // Используем прокси если указан и он не в простое после отказа: ходов два
    // (анализ + ответ), и каждый ожидание мёртвого прокси складывается в минуты,
    // а openrouter.ai достижим и напрямую.
    if (proxyUrl && Date.now() >= this.proxyUnavailableUntil) {
      const targetUrl = `${baseUrl}/chat/completions`;
      const proxyAgent = this.getProxyAgent(targetUrl, proxyUrl);

      if (proxyAgent) {
        axiosConfig.httpsAgent = proxyAgent;
        axiosConfig.httpAgent = proxyAgent;
        this.logger.debug(`Using proxy: ${proxyUrl} for target: ${targetUrl}`);
      }
    } else if (proxyUrl) {
      this.logger.debug('Proxy is in cooldown after a failure, going direct');
    }

    // Ранее удачная модель идёт первой, затем конфиг, затем дешёвые из каталога
    const cheapModels = await this.getCheapModels(baseUrl);
    const modelsToTry = [...new Set([this.workingModel, model, ...cheapModels].filter(Boolean) as string[])];

    for (let index = 0; index < modelsToTry.length; index++) {
      const currentModel = modelsToTry[index];

      try {
        const response = await this.postToOpenRouter(`${baseUrl}/chat/completions`, {
          model: currentModel,
          messages: [{ role: 'user', content: prompt }],
          // Мысль у бесплатных моделей идёт в счёт completion, поэтому бюджет
          // должен покрывать и reasoning, и сам ответ: при 1000 токенов на
          // больших промптах оставался пустой content.
          max_tokens: 2000,
          temperature: 0.7,
          // off - для технических ходов (классификация, JSON): там рассуждения
          // только съедают бюджет, ответ выходит за ~2 с вместо ~16 с
          reasoning: thinking === 'off' && !this.reasoningRequiredModels.has(currentModel) ? { enabled: false } : { effort: 'low' },
        }, axiosConfig, !!axiosConfig.httpsAgent);

        // Токены списываются и за обрезанный ответ, поэтому учитываем всё,
        // что дошло до нас как 200, а не только удачные ходы.
        this.recordUsage(usage, response.data);

        const content = response.data?.choices?.[0]?.message?.content;

        if (!content) {
          // Бесплатные reasoning-модели отдают весь бюджет в `reasoning`, а
          // `content` оставляют пустым: это не «модель сломалась навсегда»,
          // но и отвечать нечем - пробуем следующую.
          this.logger.warn(`OpenRouter returned empty content (model ${currentModel})`);

          if (index === modelsToTry.length - 1) {
            return this.getMockResponse(prompt);
          }

          continue;
        }

        this.workingModel = currentModel;

        if (model && currentModel !== model) {
          this.logger.warn(`Configured model ${model} недоступна, отвечаем через ${currentModel}`);
        }

        this.logger.debug(`LLM response received, length: ${content.length}`);
        return content;
      } catch (error: any) {
        this.logger.error(`OpenRouter API error (model ${currentModel}):`, error.message);
        if (error.response) {
          this.logger.error(`Status: ${error.response.status}, Data: ${JSON.stringify(error.response.data)}`);
        }

        // Меняем модель когда её сняли с публикации или когда у неё сейчас
        // перегружен провайдер (429/5xx): сидеть на ней весь бюджет очереди нет
        // смысла, следующая :free-модель отвечает сразу.
        if (this.isReasoningMandatory(error) && !this.reasoningRequiredModels.has(currentModel)) {
          // Тот же запрос, но с рассуждением: модель живая, ей не хватало только флага
          this.reasoningRequiredModels.add(currentModel);
          index -= 1;
          continue;
        }

        if ((!this.isModelUnavailable(error) && !this.isProviderStruggling(error)) || index === modelsToTry.length - 1) {
          return this.getMockResponse(prompt);
        }

        this.logger.warn(`Model ${currentModel} is not answering now, switching to the next one`);
      }
    }

    return this.getMockResponse(prompt);
  }

  /**
   * OpenRouter кладёт usage в каждый ответ (параметр usage.include для Chat
   * Completions уже deprecated): cost — сумма, списанная с аккаунта за запрос.
   * Неудачные попытки не учитываем: за них провайдер не берёт денег.
   */
  private recordUsage(usage: ChatUsageMeter | undefined, data: any): void {
    if (!usage) {
      return;
    }

    const report = data?.usage;
    usage.calls += 1;
    usage.promptTokens += Number(report?.prompt_tokens) || 0;
    usage.completionTokens += Number(report?.completion_tokens) || 0;

    // null у cost означает «провайдер не сообщил», а не «бесплатно»
    if (report?.cost !== null && report?.cost !== undefined) {
      const cost = Number(report.cost);

      if (Number.isFinite(cost)) {
        usage.costUsd = (usage.costUsd ?? 0) + cost;
      }
    }

    if (data?.model) {
      usage.model = String(data.model).slice(0, 120);
    }
  }

  /**
   * Снимок для строки ответа. Если ни одно обращение не удалось (пустой ключ,
   * mock), поля остаются пустыми: ноль в cost читался бы как «бесплатный ответ».
   */
  private usageSnapshot(usage: ChatUsageMeter): ChatLlmUsage | undefined {
    if (!usage.calls) {
      return undefined;
    }

    return {
      model: usage.model,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      costUsd: usage.costUsd,
    };
  }

  /**
   * Некоторые модели отказывают 400 на `reasoning: { enabled: false }`.
   */
  private isReasoningMandatory(error: any): boolean {
    return error?.response?.status === 400 && /reasoning/i.test(JSON.stringify(error.response.data || {}));
  }

  /**
   * 429/5xx от OpenRouter означают «перегружен shared-пул провайдера», а не
   * «модель недоступна»: retry_after_seconds там есть, но ждать его мы не можем
   * - очередь ответа живёт 180 с на весь ход.
   */
  private isProviderStruggling(error: any): boolean {
    const status = error?.response?.status;

    return status === 429 || (typeof status === 'number' && status >= 500);
  }

  private isModelUnavailable(error: any): boolean {
    if (!error?.response) return false;
    const status = error.response.status;

    if (status === 404) return true;

    return status === 400 && /no longer available|not found|is not a valid model|no provider/i.test(JSON.stringify(error.response.data || {}));
  }

  /**
   * Запрос к OpenRouter: сначала через прокси (если задан), при отказе транспорта
   * - напрямую. Прокси внешний и лежит целиком (таймаут CONNECT висит 30 с), а
   * openrouter.ai достижим и без него, поэтому вешать весь чат на него нельзя.
   * HTTP-ошибку (404/429) не повторяем: ответ пришёл, значит транспорт живой.
   */
  private async postToOpenRouter(url: string, payload: any, axiosConfig: any, viaProxy: boolean): Promise<any> {
    // Прокси может лечь в простое посреди хода (модель перебираем в цикле),
    // поэтому решение о попытке принимаем на каждой отправке, а не один раз
    const useProxy = viaProxy && Date.now() >= this.proxyUnavailableUntil;
    const attempts = useProxy
      ? [
          { ...axiosConfig, signal: AbortSignal.timeout(ChatService.PROXY_WAIT_MS) },
          { headers: axiosConfig.headers, timeout: axiosConfig.timeout, signal: AbortSignal.timeout(ChatService.DIRECT_WAIT_MS) },
        ]
      : [{ ...axiosConfig, signal: AbortSignal.timeout(ChatService.DIRECT_WAIT_MS) }];
    let lastError: unknown;

    for (const config of attempts) {
      try {
        return await axios.post(url, payload, config);
      } catch (error: any) {
        if (error?.response) {
          throw error;
        }

        lastError = error;

        if (config !== attempts[attempts.length - 1]) {
          this.proxyUnavailableUntil = Date.now() + ChatService.PROXY_COOLDOWN_MS;
          this.logger.warn(`Прокси не тянет запрос к OpenRouter (${error?.message}), пробуем напрямую`);
        }
      }
    }

    throw lastError;
  }

  /**
   * Как подписывать источник в промпте: видео - «Часть N», документы корпуса
   * сайта - по названию раздела, иначе модель ссылается на «Часть 1011».
   */
  private sourceLabel(partNum: number): string {
    if (partNum <= 9) return `Часть ${partNum}`;
    if (partNum === 1000) return 'Резюме';
    if (partNum === 1001) return 'Проекты';
    if (partNum === 1002) return 'Главная';
    if (partNum === 1003) return 'Музыка';
    if (partNum === 1004) return 'Контакты';

    return 'Документ';
  }

  /**
   * Сколько текста корпуса максимум уходит в промпт. Вычитка берёт окно вокруг
   * найденного места, а у документов таймкоды условные и в окно попадает вся
   * страница: без обрезки промпт раздувался до 33 тыс. токенов, бесплатные модели
   * на этом падали по лимиту, а платные стоят денег за каждый лишний токен.
   */
  private static readonly MAX_CONTEXT_CHARS = 12000;

  /** Сколько кадров из видео показывать в одном ответе плеерами */
  private static readonly MAX_VIDEO_CLIPS = 3;

  /** Сколько релизов заводить плеерами под одним ответом: дальше карточки вытесняют текст */
  private static readonly MAX_MUSIC_TRACKS = 2;

  /** Сколько вычиток берём на вопрос: дальше вместо ответа начинается стена текста */
  private static readonly MAX_EVIDENCE = 3;

  /**
   * Шаг между двумя найденными местами, ближе которого это одно и то же: окно
   * вычитки берёт полторы минуты вокруг таймкода, и попавший рядом кадр добавляет
   * шума, а не фактов - и второй плеер той же части под ответом.
   */
  private static readonly MIN_EVIDENCE_GAP_SEC = 120;

  /**
   * То же для страницы, где вместо секунд - номера кусков: окно вычитки берёт
   * найденный кусок и два следующих, поэтому ближе этого шага начинается тот же
   * фрагмент текста
   */
  private static readonly MIN_EVIDENCE_GAP_CHUNKS = 4;

  /** Отчёт модели о том, из каких фрагментов взят ответ: по нему и чистятся источники */
  private static readonly USED_MARKER = /Использовано:\s*([^\n]*)/i;

  private static readonly USED_MARKER_RULE =
    'Последней строкой добавь «Использовано: 1, 3» - номера фрагментов, из которых взят ответ, ' +
    'или «Использовано: нет», если ответа в фрагментах нет.';

  /**
   * Формулировки поиска: те, что предложила модель, плюс сам вопрос. Корпус
   * отвечает на «где учился?» словом «образование», и перефраз - единственный
   * способ найти это без словаря синонимов.
   */
  private searchVariants(analysis: any, question: string): string[] {
    const listed = Array.isArray(analysis?.search_queries) ? analysis.search_queries : [];
    const variants = [...listed, analysis?.search_query, question]
      .map((variant) => String(variant || '').trim())
      .filter(Boolean);

    return [...new Set(variants)].slice(0, 4);
  }

  /**
   * Поиск и вычитка по всем формулировкам вопроса. Фрагменты возвращаются готовыми
   * в промпт, а источники заводятся парами к ним: фрагмент N - это источник N.
   * Раньше в источники попадали сырые хиты поиска, и под честным «информации нет»
   * вешался плеер от совпадения по одному слову.
   */
  private collectEvidence(
    queries: string[],
    sources: ChatSource[],
    steps: AgentStep[],
    onStep?: (step: AgentStep) => void,
  ): string[] {
    const report = (step: AgentStep) => {
      steps.push(step);
      onStep?.(step);
    };

    report({ type: 'search', description: `Ищу по корпусу: ${queries.join(' | ')}`, query: queries[0] });

    const results = this.knowledgeService.search(queries, ChatService.MAX_EVIDENCE * 5);
    const fragments: string[] = [];
    // Считаем занятое по документу: у видео - по секундам таймкода, у страницы -
    // по номеру куска. В секундах все куски документа стояли бы в одной точке,
    // и на музыкальный вопрос в промпт уходил бы один фрагмент страницы вместо трёх
    const taken = new Map<number, number[]>();

    for (const result of results) {
      if (fragments.length >= ChatService.MAX_EVIDENCE) {
        break;
      }

      const at = result.time ? this.timeToSeconds(result.time) : result.order;
      const gap = result.time ? ChatService.MIN_EVIDENCE_GAP_SEC : ChatService.MIN_EVIDENCE_GAP_CHUNKS;
      const used = taken.get(result.partNum) || [];

      if (used.some((prev) => Math.abs(prev - at) < gap)) {
        continue;
      }

      // У видео контекст - окно вокруг таймкода, у страницы таймкода нет, и нулевое
      // окно забрало бы весь документ: там берутся соседние куски страницы
      const window = result.time
        ? this.knowledgeService.getPhrasesInRange(result.partNum, this.subtractTime(result.time, 30), this.addTime(result.time, 60))
        : this.knowledgeService.getChunkContext(result.partNum, result.text);

      if (!window.length) {
        continue;
      }

      taken.set(result.partNum, [...used, at]);

      const label = this.sourceLabel(result.partNum);
      // Слаг раздела в подписи фрагмента: без него «Музыка» для модели - весь
      // раздел разом, и она не может сказать, о каком релизе факт
      const origin = result.section ? `${label} (${result.section})` : label;

      report({ type: 'read', description: `${label}${result.time ? `, ${result.time}` : ''}: прочитано ${window.length} фраз` });

      fragments.push(window.map((phrase) => `${origin}${phrase.start ? `, ${phrase.start}` : ''}: ${phrase.text}`).join('\n'));
      sources.push({ partNum: result.partNum, time: result.time, label, section: result.section });
    }

    report({
      type: 'search',
      description: fragments.length ? `Подходящих фрагментов: ${fragments.length}` : 'Подходящих фрагментов нет',
      results: fragments.length,
    });

    return fragments;
  }

  /**
   * Блок вычитки в промпте: фрагменты под номерами. Каждый режется отдельно -
   * иначе первый же документ вытесняет остальные до общего лимита на блок.
   */
  private renderEvidence(fragments: string[]): string {
    const perFragmentLimit = Math.floor(ChatService.MAX_CONTEXT_CHARS / ChatService.MAX_EVIDENCE);

    return this.clipContext(
      fragments.map((fragment, index) => this.clipContext(`[${index + 1}] ${fragment}`, perFragmentLimit)).join('\n\n'),
      ChatService.MAX_CONTEXT_CHARS,
    );
  }

  /**
   * Промпт хода с ответом - один на оба пути (стример и очередь). Требование
   * отчитаться по фрагментам в нём общее: иначе маркер приезжал бы из одного
   * пути, а источники плееров чистились в обоих.
   *
   * Разговора на пару реплик хватает и без вычитки, поэтому пустой контекст -
   * это два разных случая: не искали (вежливая реплика, вопрос про ассистента)
   * и искали, но не нашли (честный отказ без нового знакомства).
   */
  private buildAnswerPrompt(
    systemPrompt: string,
    dialogContext: string,
    evidenceBlock: string,
    question: string,
    searched: boolean,
    reasoning?: string,
  ): string {
    return `${systemPrompt}
${dialogContext ? `
${dialogContext}` : ''}
${
  evidenceBlock
    ? `Найденный контекст из базы знаний, фрагменты помечены номерами:
${evidenceBlock}

Отвечай на основе найденного контекста. Для видео указывай часть и таймкод каждого факта, для музыки - название релиза и группу.
Если информации недостаточно - скажи честно.

${ChatService.USED_MARKER_RULE}`
    : searched
      ? `По этому вопросу подходящих фрагментов в базе знаний нет. Скажи честно, что такой
информации на сайте и в видео-блоге нет, и предложи, о чём можно спросить. Факты не
выдумывай и предыдущий ответ не пересказывай.`
      : `Контекст из базы знаний не понадобился: на этот вопрос отвечай сам - коротко и
по-человечески, как продолжение разговора. Представься и расскажи, о чём можно спросить,
только если это первое обращение или вопрос про тебя самого. Факты об Ильшате, его
проектах, музыке и контактах без контекста не выдумывай.`
}

Вопрос пользователя: ${question}${reasoning ? `\n\nТвои рассуждения: ${reasoning}` : ''}`;
  }

  /**
   * Убирает из ответа то, чем модель не воспользовалась: плееры строятся по
   * источникам, и без этого под «информации нет» оставался кадр от случайного
   * совпадения. Ответа без отчёта не трогаем: гадать об источниках хуже, чем
   * показать те, что нашлись.
   */
  private applyUsedSources(answer: string, sources: ChatSource[]): string {
    const marker = answer.match(ChatService.USED_MARKER);

    if (!marker) {
      return answer;
    }

    const clean = answer.replace(ChatService.USED_MARKER, '').trimEnd();
    const listed = (marker[1].match(/\d+/g) || [])
      .map(Number)
      .filter((num) => num >= 1 && num <= sources.length);

    // «Использовано: нет» и список одних несуществующих номеров означают одно:
    // ответа в вычитке нет, и ссылаться на неё в плеерах нельзя
    if (!listed.length) {
      sources.length = 0;

      return clean;
    }

    for (let index = sources.length - 1; index >= 0; index--) {
      if (!listed.includes(index + 1)) {
        sources.splice(index, 1);
      }
    }

    return clean;
  }

  /**
   * Обрезка по границе абзаца: рваная середина предложения хуже, чем чуть
   * более короткий, но целый фрагмент.
   */
  private clipContext(text: string, limit: number): string {
    if (text.length <= limit) {
      return text;
    }

    const cut = text.lastIndexOf('\n\n', limit);

    return `${text.slice(0, cut > limit / 2 ? cut : limit)}\n…`;
  }

  private getMockResponse(prompt: string): string {
    // Пустой ключ - штатная заглушка для локальных прогонов без доступа к API
    if (!this.appEnvironments.openRouterApiKey) {
      if (prompt.includes('need_search')) {
        return JSON.stringify({
          need_search: true,
          search_query: 'NestJS архитектура',
          reasoning: 'Пользователь спрашивает про архитектуру, нужно поискать в видео',
        });
      }

      return 'Это mock-ответ. Настройте OPENROUTER_API_KEY для реальных ответов.';
    }

    // Когда ключ есть, но ни одна модель не ответила, выдуманный поиск хуже
    // честного отказа: по нему не видно, что чат лежит, а человек получает
    // ответ про другую тему
    return 'Ответ не пришёл - модель не ответила. Спроси ещё раз через минуту.';
  }

  /**
   * Выбор proxy-агента по схеме ЦЕЛИ (не прокси!)
   * https-цель → HttpsProxyAgent (работает и с http:// прокси через CONNECT)
   * http-цель → HttpProxyAgent
   * socks4/5 прокси → SocksProxyAgent
   */
  private getProxyAgent(targetUrl: string, proxyUrl: string): any {
    const targetProtocol = new URL(targetUrl).protocol;
    const proxyProtocol = proxyUrl.split('://')[0];

    if (proxyProtocol.startsWith('socks')) {
      this.logger.debug(`Using SocksProxyAgent for ${proxyProtocol} proxy`);
      return new SocksProxyAgent(proxyUrl);
    }

    if (targetProtocol === 'https:') {
      // HttpsProxyAgent корректно работает и с http:// прокси (CONNECT + TLS в туннеле)
      this.logger.debug(`Using HttpsProxyAgent for https target via ${proxyProtocol} proxy`);
      return new HttpsProxyAgent(proxyUrl);
    }

    // http-цель
    this.logger.debug(`Using HttpProxyAgent for http target`);
    return new HttpProxyAgent(proxyUrl);
  }

  private parseJSON(text: string): any {
    try {
      // Пытаемся найти JSON в ответе
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        return JSON.parse(jsonMatch[0]);
      }
      return JSON.parse(text);
    } catch {
      // Поиск не отменяем: без формулировок модели ищем самим вопросом, иначе
      // на любой сбой формата человек получал бы ответ без вычитки
      return { need_search: true, reasoning: 'Failed to parse' };
    }
  }

  private timeToSeconds(time: string): number {
    const parts = time.split(':').map(Number);
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return 0;
  }

  private secondsToTime(seconds: number): string {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);

    if (h > 0) {
      return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    }
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }

  private addTime(time: string, seconds: number): string {
    const totalSec = this.timeToSeconds(time) + seconds;
    return this.secondsToTime(totalSec);
  }

  private subtractTime(time: string, seconds: number): string {
    const totalSec = Math.max(0, this.timeToSeconds(time) - seconds);
    return this.secondsToTime(totalSec);
  }
}
