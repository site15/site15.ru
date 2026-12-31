import { Injectable, Logger } from '@nestjs/common';
import { KnowledgeService, SongSectionKind, SONG_SECTION_MARKERS } from './knowledge.service';
import { ProjectKnowledgeService } from './project-knowledge.service';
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
    private readonly projectKnowledgeService: ProjectKnowledgeService,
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

    // Короткие реплики ("да", "ок", "а ещё?") - нормальный ход диалога,
    // поэтому длина вопроса ограничена только сверху
    if (!question.trim()) {
      return { valid: false, sanitized: '', error: 'Пустой вопрос' };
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

    if (!sanitized) {
      return { valid: false, sanitized: '', error: 'Пустой вопрос' };
    }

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

    // «ты используешь LLM?» - детерминированный ответ без обращения к модели
    if (ChatService.SELF_LLM_RE.test(sanitizedQuestion)) {
      const answer = ChatService.SELF_LLM_ANSWER;
      if (persist && sessionId && this.chatHistoryService) {
        try {
          await this.chatHistoryService.saveMessage(sessionId, 'user', question);
          await this.chatHistoryService.saveMessage(sessionId, 'assistant', answer, [], [], this.usageSnapshot(usage));
        } catch (error) {
          this.logger.error('Error saving chat history:', error);
        }
      }
      return { answer, steps, sources, videoClips: [], musicTracks: [], usage: this.usageSnapshot(usage) };
    }

    // Строим системный промпт с инструкциями для агента
    const systemPrompt = this.buildSystemPrompt();
    const dialogContext = await this.buildDialogContext(history, sessionId);

    // Получаем список всех документов для контекста
    const partsContext = this.buildPartsContext();

    // Знания о самом проекте site15.ru - отдельный источник: в анализ идёт
    // короткий список документов, а полный текст прикладывается к ответу только
    // на вопросы о самом сайте/чате (см. SITE_PROJECT_RE)
    const projectDocs = this.projectKnowledgeService.getDocsList();
    const projectBlock = this.isSiteProjectQuestion(sanitizedQuestion) ? this.buildProjectContextBlock() : '';

    // Первый вызов LLM - анализ вопроса
    const analysisPrompt = this.buildAnalysisPrompt(systemPrompt, dialogContext, partsContext, projectDocs, sanitizedQuestion);

    try {
      // Вопросы про самого ассистента и вежливые реплики не несём в анализ и
      // поиск: ответ от идентичности или разговорный, без корпуса
      // (см. SELF_QUESTION_RE и SMALL_TALK_RE). Вопросы про сам сайт/чат тоже
      // без поиска по корпусу: на них отвечают знания проекта
      const conversational = this.isSelfQuestion(sanitizedQuestion) || this.isSmallTalk(sanitizedQuestion);
      const siteQuestion = !conversational && this.isSiteProjectQuestion(sanitizedQuestion) && Boolean(projectBlock);
      const noSearchQuestion = conversational || siteQuestion;
      const analysis = noSearchQuestion
        ? { need_search: false }
        : this.parseJSON(await this.callLLM(analysisPrompt, usage, 'off'));

      // Решение модели не доверяем полностью: на фактических вопросах слабый
      // анализ иногда ставит need_search=false, ответ уходит без вычитки и
      // факты выдумываются. Пропускаем поиск только для разговорных реплик,
      // вопросов про ассистента и про сам сайт/чат; в остальных ищем всегда
      const queries = noSearchQuestion ? [] : this.searchVariants(analysis, sanitizedQuestion);
      const evidence = queries.length ? this.collectEvidence(queries, sources, steps) : [];
      const evidenceBlock = evidence.length ? this.renderEvidence(evidence) : '';

      // Модель отвечает всегда, а не только при попадании в корпус: вопросы «ты
      // кто?» и вежливая беседа не требуют вычиток, а без обращения к модели они
      // получали казённый отказ вместо ответа
      const answerPrompt = this.buildAnswerPrompt(systemPrompt, dialogContext, evidenceBlock, sanitizedQuestion, queries.length > 0, projectBlock);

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

    // «ты используешь LLM?» - детерминированный ответ без обращения к модели
    if (ChatService.SELF_LLM_RE.test(sanitizedQuestion)) {
      const answer = ChatService.SELF_LLM_ANSWER;
      const answerStep: AgentStep = { type: 'answer', description: 'Формирую ответ...' };
      steps.push(answerStep);
      onStep(answerStep);
      answerStep.description = 'Ответ готов';
      if (sessionId && this.chatHistoryService) {
        try {
          await this.chatHistoryService.saveMessage(sessionId, 'user', question);
          await this.chatHistoryService.saveMessage(sessionId, 'assistant', answer, [], [], this.usageSnapshot(usage));
        } catch (error) {
          this.logger.error('Error saving chat history:', error);
        }
      }
      return { answer, steps, sources, videoClips: [], musicTracks: [], usage: this.usageSnapshot(usage) };
    }

    const systemPrompt = this.buildSystemPrompt();
    const dialogContext = await this.buildDialogContext(history, sessionId);

    // Получаем список всех документов для контекста
    const partsContext = this.buildPartsContext();

    // Знания о самом проекте site15.ru - отдельный источник: в анализ идёт
    // короткий список документов, а полный текст прикладывается к ответу только
    // на вопросы о самом сайте/чате (см. SITE_PROJECT_RE)
    const projectDocs = this.projectKnowledgeService.getDocsList();
    const projectBlock = this.isSiteProjectQuestion(sanitizedQuestion) ? this.buildProjectContextBlock() : '';

    // Первый вызов LLM - анализ вопроса
    const analysisPrompt = this.buildAnalysisPrompt(systemPrompt, dialogContext, partsContext, projectDocs, sanitizedQuestion);

    // Вопросы про самого ассистента не несём в анализ: дешёвые модели толкуют
    // «ты используешь LLM при разработке?» как вопрос про разработку, запускают
    // поиск и отвечают про Ильшата или выдумывают проекты. Отвечаем от
    // идентичности: без хода анализа и без корпуса (см. SELF_QUESTION_RE).
    // Вопросы про сам сайт/чат тоже без поиска по корпусу: ответ из знаний проекта
    const conversational = this.isSelfQuestion(sanitizedQuestion) || this.isSmallTalk(sanitizedQuestion);
    const siteQuestion = !conversational && this.isSiteProjectQuestion(sanitizedQuestion) && Boolean(projectBlock);
    const selfQuestion = conversational || siteQuestion;
    let parsedAnalysis: { need_search?: boolean; search_query?: string; reasoning?: string };

    if (selfQuestion) {
      parsedAnalysis = { need_search: false };
    } else {
      const analysisStep: AgentStep = {
        type: 'think',
        description: 'Анализирую вопрос...',
        query: sanitizedQuestion,
      };
      steps.push(analysisStep);
      onStep(analysisStep);

      const analysis = await this.callLLM(analysisPrompt, usage, 'off');

      try {
        parsedAnalysis = JSON.parse(analysis);
      } catch {
        parsedAnalysis = { need_search: true, search_query: sanitizedQuestion };
      }
    }

    // need_search от модели не решает за нас: на фактических вопросах ищем
    // всегда, чтобы ответ не строился без вычитки (см. processQuestion)
    const queries = selfQuestion ? [] : this.searchVariants(parsedAnalysis, sanitizedQuestion);
    const evidence = queries.length ? this.collectEvidence(queries, sources, steps, onStep) : [];

    const answerStep: AgentStep = {
      type: 'answer',
      description: 'Формирую ответ...',
    };
    steps.push(answerStep);
    onStep(answerStep);

    const finalPrompt = this.buildAnswerPrompt(
      systemPrompt,
      dialogContext,
      evidence.length ? this.renderEvidence(evidence) : '',
      sanitizedQuestion,
      queries.length > 0,
      projectBlock,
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

  /**
   * Знания о самом проекте: README, правила кода и документация из docs/.
   * Это не корпус (видео и страницы сайта), а материалы репозитория, поэтому
   * блок идёт в оба промпта (анализ и ответ) и не ищется по ключевым словам.
   * Пустая строка - на прод-сборке документов нет, и блок просто не появляется.
   */
  private buildProjectContextBlock(): string {
    const docs = this.projectKnowledgeService.getAllDocs();

    if (!docs.length) {
      return '';
    }

    return docs
      .map((doc) => `## ${doc.title}\n${doc.text}`)
      .join('\n\n');
  }

  private buildSystemPrompt(): string {
    const parts = this.knowledgeService.getAllParts();
    const videoPartDocs = parts.filter((part) => part.partNum > 0 && part.partNum < 1000);
    const videoParts = videoPartDocs.map((part) => part.partNum).sort((a, b) => a - b);
    const projects = this.knowledgeService.getSectionSummaries(1001);
    const projectSlugs = projects.map((project) => project.slug).filter(Boolean);

    const sources: string[] = [];

    if (videoParts.length) {
      const range =
        videoParts.length > 1 ? `части ${videoParts[0]}-${videoParts[videoParts.length - 1]}` : `часть ${videoParts[0]}`;
      // Подпись серии берём из описания части в корпусе, а не из списка технологий:
      // иначе список устаревает вместе с контентом и тянет модель к старым темам
      const tagline = (videoPartDocs.find((part) => part.description)?.description || '')
        .split(/\s+Часть\s+\d+/i)[0]
        .replace(/\s+/g, ' ')
        .trim();

      sources.push(
        `**Видео-серия** (${range}): ${tagline || 'видео-блог о разработке и технологиях'}`,
      );
    }

    sources.push('**Резюме**: опыт работы, навыки, образование, проекты');

    const projectsBullet = projects.length
      ? `**Проекты** (у каждого страница site15.ru/projects/<slug>):\n${projects
          .map((project) => `- ${project.slug}: ${project.summary || project.title}`)
          .join('\n')}\nКороткие описания взяты из корпуса; подробности, ссылки, годы и технологии проекта давай только по найденным фрагментам.`
      : projectSlugs.length
        ? `**Проекты**: ${projectSlugs.join(', ')} - у каждого своя страница site15.ru/projects/<slug> с описанием, ссылками и статьями. Это названия для поиска по корпусу, а не знание о проектах: описание проекта давай только по найденным фрагментам`
        : '**Проекты**: страницы site15.ru/projects/<slug> с описанием, ссылками и статьями';

    sources.push(projectsBullet);

    sources.push('**Главная страница**: информация об Ильшате и его подходе к разработке');
    sources.push(
      '**Музыка**: релизы, группы и плейлисты - у каждой песни своя страница site15.ru/music/<slug> с описанием "о чём песня", ключевыми строками, переводом на русский, полным текстом и плеерами площадок; страницы татарских народных сказок - site15.ru/music/skazki/<slug>',
    );
    sources.push('**Контакты**: ссылки на соцсети, платформы, способы связи');

    if (this.projectKnowledgeService.getAllDocs().length) {
      sources.push(
        '**Проект site15.ru**: README, правила разработки и документация репозитория, из которого работает этот чат - архитектура, конвенции, health-check, возможности чата',
      );
    }

    return `Ты - ИИ-ассистент сайта site15.ru и видео-блога Ильшата Хамитова.

Источники знаний:
${sources.map((line, index) => `${index + 1}. ${line}`).join('\n')}

Как работать с источниками:
- Видео-расшифровки сумбурные: Ильшат перескакивает с темы на тему и говорит нечётко. Интерпретируй смысл, связывай разрозненные мысли в логичную историю, обобщай - а не цитируй дословно.
- Отвечай только по найденному в базе знаний. Если информации нет - честно скажи об этом, не выдумывай.
- Названия и короткие описания проектов из списка источников взяты из корпуса: их можно называть. Подробности (ссылки, годы, технологии, детали) давай только по найденным фрагментам. Для релизов и разделов без фрагментов - только название.
- Конкретные детали (цифры, даты, имена, параметры, названия конференций и городов) приводи только если они есть во фрагментах - из общих знаний не добавляй и не достраивай.
- Когда называешь факт, указывай источник: "Часть N, MM:SS" для видео, название документа или раздела страницы для сайта, название документа для знаний о проекте.
- Адреса страниц бери только из контекста (строка "Страница релиза: ...") или из списка проектов выше. Не выдумывай слаги и пути.

Как отвечать:
- Если спрашивают про тебя самого, твои возможности или то, на чём ты работаешь - это вопросы про ассистента: отвечай от своего лица, ты работаешь на больших языковых моделях через OpenRouter. Не переводи такие вопросы на Ильшата и не отвечай, что он о тебе ничего не упоминает.
- Отвечай на вопросы об Ильшате, его опыте, проектах, видео, музыке, контактах и о самом сайте. На реплики не по теме отвечай коротко и дружелюбно, поддерживай разговор.
- Не отказывай рассказать о музыке и видео: под ответом встают плееры найденных релизов и кадров - называй релизы и группы из корпуса, если спрашивают, что послушать или посмотреть.
- Чат отдаёт выдержки из источников, а не целые документы: на просьбу прислать документ, расшифровку или текст целиком отвечай, что целиком в чате не выдают, назови, что нашлось по теме, и подскажи, где почитать - страница сайта или часть видео. Исключение - песни: их текст, перевод и описание того, о чём песня, лежат в корпусе целиком и приводятся в блоке с тройными кавычками без сокращений, отказ из-за длины здесь ошибка.
- Веди диалог, а не отвечай на одиночный вопрос: уточнения ("я имел в виду...", "а ещё?") и претензии к прошлому ответу ("не то", "не в тему") - продолжение разговора. Не здоровайся и не представляйся заново; если прошлый ответ был неточным - признай это.
- Реплики приходят с опечатками и обрывками - понимай намерение, а не буквальную форму. Неоднозначный вопрос толкуй по контексту предыдущих реплик; если два прочтения равновероятны - ответь кратко на наиболее вероятное и предложи уточнить.
- Не повторяйся: не пересказывай предыдущий ответ и не давай одну и ту же ссылку дважды.
- Большие связные тексты (текст песни, перевод, длинная цитата, полный список) оформляй блоком с тройными кавычками и заголовком, например \`\`\`Текст песни "Название". Внутри блока сохраняй переносы строк как в источнике, текст не сокращай. Короткие вставки бери в "кавычки" без блока.
- Пиши дружелюбно, по делу и не слишком длинно. Отвечай на русском языке.`;
  }

  /**
   * Вопросы про самого ассистента детектируем детерминированно, а не моделью
   * анализа: дешёвые модели толкуют такие вопросы как вопрос про разработку,
   * запускают поиск по корпусу и отвечают про Ильшата или выдумывают проекты.
   * Такие вопросы отвечаются от идентичности: без поиска и без хода анализа.
   */
  private static readonly SELF_QUESTION_RE =
    /(кто ты|ты кто|какая ты модель|модель под капотом|(?:\u0438\u0441\u043f\u043e\u043b\u044c\u0437\u0443\u0435\u0448\u044c\s+ли\s+ты|ты\s+\u0438\u0441\u043f\u043e\u043b\u044c\u0437\u0443\u0435\u0448\u044c)\s+(?:клода|claude|chatgpt|gpt|llm|ллм|языков[а-яё]*\s+модел[а-яё]*|нейросет[а-яё]*|ии)|ты\s*-{0,2}\s*ии|ты\s+нейросет[а-яё]*|ты бот|ты человек|ты жив|ты настоящ|ты построен|ты\s+(сам\s+)?языков(ой|ая)\s+модел|на [чш][её]м ты (работаешь|построен|написан)|на какой (модели|llm|ллм|нейросети) ты (работаешь|построен)|работаешь на языковой модел)/i;

  private isSelfQuestion(question: string): boolean {
    return ChatService.SELF_QUESTION_RE.test(question);
  }

  /**
   * Вежливые реплики ("привет", "спасибо", "как дела?") не несут фактов, но
   * слабый анализ иногда всё равно запускает поиск по корпусу и вешает под
   * приветствием чужие источники. Такие реплики отвечаются без поиска сразу.
   */
  private static readonly SMALL_TALK_RE =
    /^\s*(?:привет\w*|здравствуй(?:те)?|добр(?:ый|ое|ого)\s+(?:день|утро|вечер|ночи)|хай|hello|hi|спасибо|благодарю|пока|до\s+свидания|прощай|ок|окей|хорошо|понятно|ясно|да|нет|ага|угу|как\s+дела|как\s+ты|как\s+сам|что\s+делаешь|чем\s+занимаешься)(?:[\s,!.]*(?:как\s+дела|как\s+ты|как\s+сам))?[\s!.,?…)]*$/i;

  private isSmallTalk(question: string): boolean {
    return ChatService.SMALL_TALK_RE.test(question);
  }

  /**
   * Вопрос о самом сайте/чате/репозитории: только для них к ответу
   * прикладываются знания проекта (README, правила, docs/). На остальных
   * вопросах этот блок раздувал промпт до 28k токенов, и слабые модели
   * путали стек сайта (Prisma, RabbitMQ, PM2) с проектами Ильшата
   */
  private static readonly SITE_PROJECT_RE =
    /(site15|этот\s+сайт|наш\s+сайт|сайт\s+(?:устроен|сделан|написан|работает)|чат\s+на\s+сайте|ассистент|репозитор|исходник|health[- ]?check|хелсчек|qoder|readme|правил[а-яё]*\s+(?:разработки|кода)|как\s+(?:ты|этот\s+чат|сайт)\s+(?:устроен|сделан|написан|работает)|как\s+устроен\s+(?:сайт|чат)|что\s+(?:ты\s+)?(?:умеешь|можешь)|возможност[а-яё]*\s+чата)/i;

  private isSiteProjectQuestion(question: string): boolean {
    return ChatService.SITE_PROJECT_RE.test(question);
  }

  /**
   * Вопрос «используешь ли ты LLM?» и его варианты - единственный self-вопрос с
   * готовым ответом: дешёвые модели стабильно отвечают на него «нет» даже с
   * прямым правилом в промпте. Поэтому ответ детерминированный и без вызова LLM.
   */
  private static readonly SELF_LLM_RE =
    /((?:\u0438\u0441\u043f\u043e\u043b\u044c\u0437\u0443\u0435\u0448\u044c\s+ли\s+ты|ты\s+\u0438\u0441\u043f\u043e\u043b\u044c\u0437\u0443\u0435\u0448\u044c)\s+(?:клода|claude|chatgpt|gpt|llm|ллм|языков[а-яё]*\s+модел[а-яё]*|нейросет[а-яё]*|ии)|ты\s+(сам\s+)?языков(ой|ая)\s+модел|на [чш][её]м ты работаешь|на какой (модели|llm|ллм|нейросети) ты работаешь|работаешь на языковой модел)/i;

  private static readonly SELF_LLM_ANSWER =
    'Да - я сам работаю на языковой модели: этот чат Ильшат Хамитов построил на больших языковых моделях через OpenRouter. В разработке своих проектов он тоже использует LLM, в том числе как ассистента-кодера.';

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
          // Низкая температура: чат фактический, а слабые модели на 0.7
          // периодически срываются в выдумки и пересказ шаблона промпта
          temperature: 0.3,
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
   * Секция песни, в которую попал найденный фрагмент: по маркеру в префиксе
   * индексной строки. От неё зависят подпись источника и то, какой блок целиком
   * уйдёт в промпт (текст, перевод, описание или ключевые строки).
   */
  private songSectionKind(text: string): SongSectionKind {
    if (text.includes(SONG_SECTION_MARKERS.about)) return 'about';
    if (text.includes(SONG_SECTION_MARKERS.translation)) return 'translation';
    if (text.includes(SONG_SECTION_MARKERS.keys)) return 'keys';

    return 'lyrics';
  }

  /**
   * Как подписывать источник в промпте: видео - «Часть N», документы корпуса
   * сайта - по названию раздела, песни - по секции («Текст песни», «Перевод
   * песни», «О чём песня»), иначе модель ссылается на «Часть 1011».
   */
  private sourceLabel(partNum: number, kind: SongSectionKind = 'lyrics'): string {
    if (partNum > 0 && partNum < 1000) return `Часть ${partNum}`;
    if (partNum === 1000) return 'Резюме';
    if (partNum === 1001) return 'Проекты';
    if (partNum === 1002) return 'Главная';
    if (partNum === 1003) return 'Музыка';
    if (partNum === 1004) return 'Контакты';
    if (partNum >= 1100 && partNum < 1200) {
      if (kind === 'about') return 'О чём песня';
      if (kind === 'translation') return 'Перевод песни';
      if (kind === 'keys') return 'Ключевые строки';

      return 'Текст песни';
    }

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
    'Последней строкой добавь «Использовано: 1, 3» - номера фрагментов, чьи факты реально ' +
    'попали в ответ, или «Использовано: нет», если ответ в фрагментах не найден и ответ ' +
    'на них не опирался.';

  /**
   * Формулировки поиска: те, что предложила модель, плюс сам вопрос. Корпус
   * отвечает на «где учился?» словом «образование», и перефраз - единственный
   * способ найти это без словаря синонимов.
   */
  private searchVariants(analysis: any, question: string): string[] {
    const listed = Array.isArray(analysis?.search_queries) ? analysis.search_queries : [];
    // Сам вопрос идёт первым: он точно про нужную сущность, а перефразы
    // анализа бывают размытыми и не должны занимать все слоты вычитки
    const variants = [question, ...listed, analysis?.search_query]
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

    // Сначала читаем то, что нашлось по самому вопросу: он точно про нужную
    // сущность. Перефразы анализа бывают размытыми и про другую тему из контекста,
    // а на коротких вопросах сам вопрос может ничего не найти -
    // тогда свободные слоты вычитки добираются из перефразов по кругу
    const seenResults = new Set<string>();
    const perQuery = queries.map((query) => this.knowledgeService.search(query, ChatService.MAX_EVIDENCE));
    const results: ReturnType<KnowledgeService['search']> = [];
    const pushResult = (result?: ReturnType<KnowledgeService['search']>[number]) => {
      if (!result) return;

      const key = `${result.partNum}:${result.time}:${result.order}`;

      if (seenResults.has(key)) return;

      seenResults.add(key);
      results.push(result);
    };

    (perQuery[0] || []).forEach(pushResult);

    const depth = Math.max(0, ...perQuery.map((list) => list.length));

    for (let rank = 0; rank < depth; rank++) {
      for (const list of perQuery.slice(1)) {
        pushResult(list[rank]);
      }
    }

    const fragments: string[] = [];
    // Считаем занятое по документу: у видео - по секундам таймкода, у страницы -
    // по номеру куска. В секундах все куски документа стояли бы в одной точке,
    // и на музыкальный вопрос в промпт уходил бы один фрагмент страницы вместо трёх
    // Ключ - документ и раздел: без раздела общий вопрос о проектах набирал
    // три куска одной страницы вместо трёх разных
    const taken = new Map<string, number[]>();
    const takenKey = (partNum: number, section?: string) => `${partNum}:${section || ''}`;

    for (const result of results) {
      if (fragments.length >= ChatService.MAX_EVIDENCE) {
        break;
      }

      // Песня - особый случай: вместо окна вокруг строки в промпт идёт вся
      // секция (текст, перевод или описание), иначе модель обрывает песню на пол
      // строки и просит ещё
      if (result.partNum >= 1100 && result.partNum < 1200) {
        const kind = this.songSectionKind(result.text);
        const songText = this.knowledgeService.getSongText(result.partNum, kind);

        if (songText) {
          const label = this.sourceLabel(result.partNum, kind);
          const origin = `${label} (${result.section || result.partNum})`;
          // Точный адрес страницы релиза: без него модель выдумывает слаги
          // вместо «har-ken-matur» и ведёт пользователя в никуда
          const page = this.knowledgeService.getSongPage(result.partNum);

          report({ type: 'read', description: `${label}: ${songText.length} симв.` });

          fragments.push(`${origin}: ${songText}${page ? `\nСтраница релиза: ${page}` : ''}`);
          this.addSource(sources, { partNum: result.partNum, time: result.time, label, section: result.section });
          taken.set(takenKey(result.partNum, result.section), [result.order ?? 0]);

          continue;
        }
      }

      const at = result.time ? this.timeToSeconds(result.time) : result.order;
      const gap = result.time ? ChatService.MIN_EVIDENCE_GAP_SEC : ChatService.MIN_EVIDENCE_GAP_CHUNKS;
      const takenSlot = takenKey(result.partNum, result.section);
      const used = taken.get(takenSlot) || [];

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

      taken.set(takenSlot, [...used, at]);

      const label = this.sourceLabel(result.partNum);
      // Слаг раздела в подписи фрагмента: без него «Музыка» для модели - весь
      // раздел разом, и она не может сказать, о каком релизе факт
      const origin = result.section ? `${label} (${result.section})` : label;

      report({ type: 'read', description: `${label}${result.time ? `, ${result.time}` : ''}: прочитано ${window.length} фраз` });

      fragments.push(window.map((phrase) => `${origin}${phrase.start ? `, ${phrase.start}` : ''}: ${phrase.text}`).join('\n'));
      this.addSource(sources, { partNum: result.partNum, time: result.time, label, section: result.section });
    }

    report({
      type: 'search',
      description: fragments.length ? `Подходящих фрагментов: ${fragments.length}` : 'Подходящих фрагментов нет',
      results: fragments.length,
    });

    return fragments;
  }

  /**
   * Один и тот же источник одним элементом: у страницы без таймкода три куска
   * одного раздела давали в ответе три одинаковые ссылки
   */
  private addSource(sources: ChatSource[], source: ChatSource): void {
    const duplicate = sources.some(
      (item) =>
        item.partNum === source.partNum &&
        (item.section || '') === (source.section || '') &&
        (item.time || '') === (source.time || ''),
    );

    if (!duplicate) {
      sources.push(source);
    }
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
   * Промпт стадии анализа - один на оба пути (стример и очередь). Модель решает,
   * нужна ли база знаний, и если нужна - формулирует поисковые запросы.
   */
  private buildAnalysisPrompt(
    systemPrompt: string,
    dialogContext: string,
    partsContext: string,
    projectDocs: string,
    question: string,
  ): string {
    return `${systemPrompt}
${dialogContext ? `
${dialogContext}` : ''}
Доступные источники:
${partsContext}${projectDocs && projectDocs !== 'нет' ? `\nЗнания о проекте site15.ru (документы, приложены к ответу на вопросы о самом сайте): ${projectDocs}` : ''}

Вопрос пользователя: ${question}

Реши, нужна ли информация из базы знаний, и если нужна - сформулируй поисковые запросы. Правила:
1. Поиск нужен для вопросов о фактах: Ильшат, его опыт, проекты, технологии, видео, музыка, контакты, сайт. Для приветствий, благодарностей, реплик разговора и вопросов про самого ассистента поиск не нужен: need_search=false, даже если в вопросе есть слово "разработка".
2. Текущая реплика важнее предыдущей темы: если прошлый вопрос был о другом, а этот - про ассистента, ориентируйся на текущую реплику.
3. Опирайся на предыдущие реплики как на контекст разговора: если текущая реплика короткая, с местоимением или без явной темы, пойми по контексту, о чём этот разговор, и подставь тему в формулировки - иначе по реплике ничего не найдётся. Названия, инструменты и технологии из самой реплики сохраняй как есть: не заменяй их похожими по звучанию словами и не переводи на другую тему.
4. Если поиск нужен - дай 2-4 формулировки одного и того же разными словами: прямыми словами, синонимами и тем, как это называют в видео. Опечатки толкуй по намерению, а не по буквам.
5. Если вопрос про сам проект site15.ru (архитектура сайта, правила кода, документация, возможности чата) - поиск по корпусу видео и страниц не нужен: need_search=false, ответ даётся по знаниям проекта.

Ответь строго валидным JSON без пояснений:
{
  "need_search": true/false,
  "search_queries": ["...", "..."],
  "search_query": "...",
  "reasoning": "..."
}`;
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
    projectBlock?: string,
  ): string {
    const rules = evidenceBlock
      ? `Правила ответа:
- Отвечай на основе найденных фрагментов. Если ответа в них нет - скажи честно, что информации нет.
- Указывай, откуда взят факт: "Часть N, MM:SS" для видео, название релиза и группа для музыки, название проекта и страница site15.ru/projects/<slug> для проектов.
- Адреса страниц бери только из фрагментов (строка "Страница релиза: ...") или из списка проектов в системном промпте: не выдумывай слаги и пути. Если точного адреса нет - не давай ссылку.
- Конкретные детали (цифры, даты, имена, параметры, названия конференций и городов) приводи только если они есть во фрагментах - из общих знаний не добавляй и не достраивай. Если фрагменты дают лишь общее описание - отвечай обобщённо, детали не выдумывай.
- Не придумывай домены, адреса сайтов и описания проектов: ссылку и описание давай только если они есть во фрагментах.
- Не копируй в текст ответа служебные номера и подписи фрагментов вида "[1] ...:" - ссылайся на источник словами ("Часть N, MM:SS", название документа или раздела).
- Если спрашивают, какие есть проекты, релизы, группы или разделы ("какие проекты", "что есть", "список") - перечисли названия из списка источников в системном промпте, а подробно описывай только то, что есть во фрагментах; про остальные названия не выдумывай ни описаний, ни ссылок.
- У песен и релизов из фрагментов без описания "о чём песня" не придумывай сюжет и смысл: называй только то, что есть (название, группу, жанр, длительность).
- Слова, названия и термины из вопроса понимай по смыслу и по контексту разговора; не подменяй их похожими по звучанию и не отвечай про другое.
- Если вопрос проверяет конкретный факт, инструмент или слово, проверь все фрагменты на упоминание этого слова (в любых формах): если оно там есть в связи с Ильшатом или ассистентом - отвечай утвердительно и приведи цитату с источником. "Нет" говори только если фрагменты прямо противоречат, а если темы нет совсем - скажи, что таких сведений не нашлось.
- Если вопрос про самого ассистента - отвечай от своего лица, даже если нашлись фрагменты про Ильшата и его проекты.
- Если просили текст песни, перевод, описание "о чём песня" или другой большой связный фрагмент - приводи его целиком в блоке с тройными кавычками и заголовком (например: \`\`\`Текст песни "Название" или \`\`\`Перевод песни "Название"): переносы строк как в источнике, без сокращений и пересказа.
${ChatService.USED_MARKER_RULE}`
      : searched
        ? `По этому вопросу подходящих фрагментов в базе знаний нет. Скажи честно, что такой
информации на сайте и в видео-блоге нет, и предложи, о чём можно спросить. Факты не
выдумывай и предыдущий ответ не пересказывай.
- Исключение - вопрос о том, какие есть проекты или релизы: перечисли их названия и короткие описания из списка источников в системном промпте, без подробностей, ссылок и деталей.`
        : `Контекст из базы знаний не понадобился - ответь на реплику сам, коротко и по-человечески, как в разговоре.
- Если это первое обращение в диалоге - представься и коротко скажи, о чём можно спросить.
- Если разговор уже идёт - не здоровайся и не представляйся заново; уточнения и претензии к прошлому ответу разбирай в рамках текущей темы.
- Если спрашивают про тебя самого, твои возможности или то, на чём ты работаешь - отвечай от своего лица: ты ИИ-ассистент сайта site15.ru, тебя построил Ильшат Хамитов на больших языковых моделях через OpenRouter; да, ты сам работаешь на языковых моделях. Это вопрос про ассистента, а не про Ильшата.
- Факты об Ильшате, его проектах, музыке и контактах без контекста не выдумывай: если реплика просит фактов, а поиск не запускался - честно скажи, что не знаешь, и предложи спросить.
- Если спрашивают, какие есть проекты или релизы, - можно перечислить названия и короткие описания из списка источников в системном промпте, без подробностей, ссылок и деталей.`;

    return `${systemPrompt}
${dialogContext ? `
${dialogContext}` : ''}
${
  projectBlock
    ? `
Знания о проекте site15.ru (README, правила разработки, документация):
${projectBlock}

На вопросы про сам проект (архитектура, конвенции кода, health-check, возможности чата) отвечай на основе этих знаний.
Это документация репозитория самого сайта и чата site15.ru: не переноси его технологии и детали на проекты Ильшата из базы знаний.
`
    : ''
}${rules}
${evidenceBlock ? `
Найденные фрагменты базы знаний (пронумерованы; в каждом фрагменте сначала источник, потом текст):
${evidenceBlock}
` : ''}
${this.buildMatchHint(question, evidenceBlock)}Вопрос пользователя: ${question}

Главные правила (соблюдай строго):
- Сначала найди ответ в найденных фрагментах прямо выше: если там есть нужное слово или смысл - даже от первого лица, в другой форме слова или с опечаткой расшифровки - опирайся на них и цитируй источник.
- Названия, имена и инструменты пиши ровно так, как они написаны в вопросе и фрагментах; не переводи и не транслитерируй их по-своему.
- Опирайся только на найденные фрагменты и знания о проекте выше; чего в них нет - не выдумывай: ни описаний проектов, ни доменов и ссылок, ни дат, ни цифр, ни технологий.
- Названия проектов из списка источников перечислять можно, но описания к ним - только из фрагментов.
- Отвечай на русском языке.

Ответ:`;
  }

  /**
   * Подсказка для слабой модели: какие слова вопроса реально встречаются в
   * вычитке. Считается по тексту без списков слов: модель часто отвечает
   * «в фрагментах этого нет», хотя нужное слово там есть.
   */
  private buildMatchHint(question: string, evidenceBlock: string): string {
    if (!evidenceBlock) {
      return '';
    }

    const fragments = evidenceBlock.split(/\n\n(?=\[\d+\]\s)/);
    const lowerFragments = fragments.map((fragment) => fragment.toLowerCase());
    const words = [...new Set((question.toLowerCase().match(/[a-zа-яё0-9]{4,}/g) || []))].slice(0, 6);
    const matches: string[] = [];

    for (const word of words) {
      const probe = word.length > 6 ? word.slice(0, word.length - 2) : word;
      const found: number[] = [];

      lowerFragments.forEach((fragment, index) => {
        if (fragment.includes(probe)) {
          found.push(index + 1);
        }
      });

      if (found.length) {
        matches.push(`«${word}» - фрагмент ${found.map((num) => `[${num}]`).join(', ')}`);
      }
    }

    return matches.length
      ? `Слова вопроса, которые встречаются во фрагментах: ${matches.join('; ')}. ` +
          'Это ключ к ответу: если вопрос о них, отвечай по этим фрагментам и пиши эти слова так же, как в вопросе.\n'
      : '';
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
    // Пустой ключ - штатная заглушка для локальных прогонов без доступа к API.
    // Причина (ключ/модель/провайдер) живёт только в серверном логе: наружу
    // пользователь получает общий текст без деталей реализации
    if (!this.appEnvironments.openRouterApiKey) {
      if (prompt.includes('need_search')) {
        return JSON.stringify({
          need_search: true,
          search_query: 'NestJS архитектура',
          reasoning: 'Пользователь спрашивает про архитектуру, нужно поискать в видео',
        });
      }

      return 'Чат сейчас не может ответить. Попробуй ещё раз чуть позже.';
    }

    // Когда ключ есть, но ни одна модель не ответила, выдуманный поиск хуже
    // честного отказа: по нему не видно, что чат лежит, а человек получает
    // ответ про другую тему
    return 'Ответ не пришёл. Спроси ещё раз через минуту.';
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
