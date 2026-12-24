import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsOptional, IsString, IsNotEmpty, IsDefined, IsInt, IsIn } from 'class-validator';

export interface AllStats {
  githubStats: GithubStats;
  kaufmanbotStats: RepoStats;
  nestjsModStats: RepoStats;
  ngxDynamicFormBuilderStats: RepoStats;
  nestPermissionsSeedStats: RepoStats;
  typeGraphqlPrismaNestjsStats: RepoStats;
  classValidatorMultiLangStats: RepoStats;
  myDashboardStats: RepoStats;
  ragSystemStats: RepoStats;
  opworkStats: RepoStats;
  devToStats: DevToStats;
  telegramDataStats: TelegramChannelStats[];
  habrStats: HabrStats;
  npmNestjsModStats: NpmStats;
}

/* ---------------- GitHub ---------------- */

export interface GithubStats {
  rucken: {
    stars: number;
    commits: number;
  };
  user: {
    followers: number;
    repos: number;
    totalStars: number;
  };
  org: {
    repos: number;
    totalStars: number;
  };
  commitDuration: string; // "2 года 11 месяцев 26 дней"
}

/* ---------------- Репозитории ---------------- */

export interface RepoStats {
  stars: number;
  commits: number;
  duration: string; // человекочитаемая длительность
}

/* ---------------- Dev.to ---------------- */

export interface DevToStats {
  articles: number;
  followers: number;
  views: number;
  reactions: number;
}

/* ---------------- Telegram ---------------- */

export interface TelegramChannelStats {
  id: string;
  data: {
    members: string; // "3 013" (не number из-за пробелов)
    online: string; // "1 403" | "N/A"
  };
}

/* ---------------- Habr ---------------- */

export interface HabrStats {
  articles: string;
  followers: string;
  karma: string;
}

/* ---------------- NPM ---------------- */

export interface NpmStats {
  downloads: number;
}

////////////////////////// DTO /////////////////

export class GithubRepoStatsDto {
  @ApiProperty()
  stars!: number;

  @ApiProperty()
  commits!: number;
}

export class GithubUserStatsDto {
  @ApiProperty()
  followers!: number;

  @ApiProperty()
  repos!: number;

  @ApiProperty()
  totalStars!: number;
}

export class GithubOrgStatsDto {
  @ApiProperty()
  repos!: number;

  @ApiProperty()
  totalStars!: number;
}

export class GithubStatsDto {
  @ApiProperty({ type: () => GithubRepoStatsDto })
  rucken!: GithubRepoStatsDto;

  @ApiProperty({ type: () => GithubUserStatsDto })
  user!: GithubUserStatsDto;

  @ApiProperty({ type: () => GithubOrgStatsDto })
  org!: GithubOrgStatsDto;

  @ApiProperty({
    example: '2 года 11 месяцев 26 дней',
  })
  commitDuration!: string;
}

export class RepoStatsDto {
  @ApiProperty()
  stars!: number;

  @ApiProperty()
  commits!: number;

  @ApiProperty({
    example: '1 год 7 месяцев 15 дней',
  })
  duration!: string;
}

export class DevToStatsDto {
  @ApiProperty()
  articles!: number;

  @ApiProperty()
  followers!: number;

  @ApiProperty()
  views!: number;

  @ApiProperty()
  reactions!: number;
}

export class TelegramChannelDataDto {
  @ApiProperty({
    example: '3 013',
  })
  members!: string;

  @ApiProperty({
    example: '1 403',
  })
  online!: string;
}

export class TelegramChannelStatsDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ type: () => TelegramChannelDataDto })
  data!: TelegramChannelDataDto;
}

export class HabrStatsDto {
  @ApiProperty()
  articles!: string;

  @ApiProperty()
  followers!: string;

  @ApiProperty()
  karma!: string;
}

export class NpmStatsDto {
  @ApiProperty()
  downloads!: number;
}

export class LandingAllStatsDto {
  @ApiProperty({ type: () => GithubStatsDto })
  githubStats!: GithubStatsDto;

  @ApiProperty({ type: () => RepoStatsDto })
  kaufmanbotStats!: RepoStatsDto;

  @ApiProperty({ type: () => RepoStatsDto })
  nestjsModStats!: RepoStatsDto;

  @ApiProperty({ type: () => RepoStatsDto })
  ngxDynamicFormBuilderStats!: RepoStatsDto;

  @ApiProperty({ type: () => RepoStatsDto })
  nestPermissionsSeedStats!: RepoStatsDto;

  @ApiProperty({ type: () => RepoStatsDto })
  typeGraphqlPrismaNestjsStats!: RepoStatsDto;

  @ApiProperty({ type: () => RepoStatsDto })
  classValidatorMultiLangStats!: RepoStatsDto;

  @ApiProperty({ type: () => RepoStatsDto })
  myDashboardStats!: RepoStatsDto;

  @ApiProperty({ type: () => RepoStatsDto })
  ragSystemStats!: RepoStatsDto;

  @ApiProperty({ type: () => RepoStatsDto })
  opworkStats!: RepoStatsDto;

  @ApiProperty({ type: () => DevToStatsDto })
  devToStats!: DevToStatsDto;

  @ApiProperty({
    type: () => TelegramChannelStatsDto,
    isArray: true,
  })
  telegramDataStats!: TelegramChannelStatsDto[];

  @ApiProperty({ type: () => HabrStatsDto })
  habrStats!: HabrStatsDto;

  @ApiProperty({ type: () => NpmStatsDto })
  npmNestjsModStats!: NpmStatsDto;
}

export class LandingAllStatsResponse {
  @ApiProperty({
    type: () => LandingAllStatsDto,
  })
  allStats!: LandingAllStatsDto;
}

export class LandingSendMessageDto {
  @ApiPropertyOptional({
    type: 'string',
  })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({
    type: 'string',
  })
  @IsOptional()
  @IsString()
  email?: string;

  @ApiProperty({
    type: 'string',
  })
  @IsNotEmpty()
  @IsString()
  message!: string;
}

/* ---------------- Chat ---------------- */

export class DialogMessagePrompt {
  @ApiProperty({
    type: 'string',
  })
  @IsDefined()
  prompt!: string;

  @ApiProperty({
    type: 'string',
  })
  @IsDefined()
  result!: string;

  @ApiProperty({ type: 'number' })
  @IsDefined()
  @Type(() => Number)
  duration!: number;

  @ApiProperty({ type: 'string' })
  @IsString()
  info!: string;
}

export class ChatMessageDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  sessionId!: string;

  @ApiProperty()
  message!: string;

  @ApiProperty()
  sender!: 'user' | 'bot';

  @ApiProperty()
  timestamp!: Date | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  name?: string;

  @ApiProperty({
    type: 'boolean',
  })
  isProcessing!: boolean;

  @ApiProperty({
    type: 'boolean',
  })
  isError!: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  info?: string;

  @ApiPropertyOptional({ type: () => [DialogMessagePrompt] })
  @IsDefined()
  prompts?: DialogMessagePrompt[];
}

export class ChatSendMessageDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  sessionId?: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  message!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  name?: string;
}

export class ChatListMessagesResponse {
  @ApiProperty({
    type: () => ChatMessageDto,
    isArray: true,
  })
  messages!: ChatMessageDto[];
}

/* ---------------- Chat (Agentic RAG) ---------------- */

export class ChatAskDto {
  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  question!: string;

  @ApiPropertyOptional({ type: [Object] })
  @IsOptional()
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;

  @ApiPropertyOptional({ description: 'ID пользователя для rate limiting' })
  @IsOptional()
  @IsString()
  userId?: string;

  @ApiPropertyOptional({ description: 'UUID сессии из localStorage клиента' })
  @IsOptional()
  @IsString()
  sessionId?: string;

  @ApiPropertyOptional({ description: 'Начать новый диалог вместо продолжения последнего' })
  @IsOptional()
  newSession?: boolean;

  @ApiPropertyOptional({
    description: 'Личный режим: реплика уходит оператору, ассистент её не обрабатывает',
  })
  @IsOptional()
  direct?: boolean;
}

export class AgentStepDto {
  @ApiProperty({ enum: ['search', 'read', 'think'] })
  type!: 'search' | 'read' | 'think';

  @ApiPropertyOptional()
  @IsOptional()
  query?: string;

  @ApiPropertyOptional()
  @IsOptional()
  results?: Array<{
    partNum: number;
    time: string;
    text: string;
    score: number;
  }>;

  @ApiPropertyOptional()
  @IsOptional()
  content?: string;
}

/**
 * Релиз каталога «Музыка», чей фрагмент ушёл в ответ. Плеер поднимается на
 * клиенте по embeds: в корпусе страниц есть только слаг релиза, а адреса
 * витрин живут в конфиге музыки и могут поменяться без правки истории.
 */
export type ChatMusicTrackDto = {
  slug: string;
  title: string;
  artist: string;
  /** Тип в карточке: Альбом / Сингл / Плейлист */
  kind: string;
  detailUrl: string;
  coverUrl: string;
  embeds: Array<{ provider: string; label: string; embedUrl: string; href: string; height?: number | null }>;
};

/** Источник ответа: часть корпуса, таймкод и слаг страницы-раздела по нему */
export type ChatSourceDto = { partNum: number; time: string; label?: string; section?: string };

export class ChatResponseDto {
  @ApiProperty()
  answer!: string;

  @ApiProperty({ type: [AgentStepDto] })
  steps!: AgentStepDto[];

  @ApiProperty({ type: [Object] })
  sources!: ChatSourceDto[];

  @ApiPropertyOptional({
    type: [Object],
    description: 'Кадры из видео серии по найденным источникам: мини-плеер стартует с этого таймкода',
  })
  @IsOptional()
  videoClips?: Array<{
    partNum: number;
    time: string;
    seconds: number;
    youtubeId: string;
    rutubeId?: string;
    vkId?: string;
    title: string;
  }>;

  @ApiPropertyOptional({
    type: [Object],
    description: 'Релизы каталога «Музыка» по найденным разделам: под ответом встаёт их плеер',
  })
  @IsOptional()
  musicTracks?: ChatMusicTrackDto[];

  @ApiPropertyOptional({ description: 'UUID сессии, в которую сохранён диалог' })
  @IsOptional()
  @IsString()
  sessionId?: string;
}

export class ChatHistoryMessageDto {
  @ApiProperty({ description: 'UUID реплики — по нему клиент понимает, что ответ по вопросу пришёл' })
  @IsString()
  id!: string;

  @ApiProperty({ description: 'Роль автора реплики' })
  @IsString()
  role!: string;

  @ApiProperty()
  @IsString()
  content!: string;

  @ApiPropertyOptional({ type: [Object] })
  @IsOptional()
  sources?: ChatSourceDto[];

  @ApiPropertyOptional({
    type: [Object],
    description: 'Кадры из видео по источникам реплики: мини-плеер стартует с найденного таймкода',
  })
  @IsOptional()
  videoClips?: Array<{
    partNum: number;
    time: string;
    seconds: number;
    youtubeId: string;
    rutubeId?: string;
    vkId?: string;
    title: string;
  }>;

  @ApiPropertyOptional({
    type: [Object],
    description: 'Релизы каталога «Музыка» по источникам реплики: пересобираются на чтении истории',
  })
  @IsOptional()
  musicTracks?: ChatMusicTrackDto[];

  @ApiPropertyOptional({ type: [Object] })
  @IsOptional()
  steps?: any[];

  @ApiPropertyOptional({
    enum: ['pending', 'answered', 'failed'],
    description: 'pending — ответ ещё обрабатывается, failed — не состоялся (например, сервер перезапустился)',
  })
  @IsOptional()
  @IsString()
  status?: string;

  @ApiPropertyOptional({ description: 'Причина отказа, если status=failed' })
  @IsOptional()
  @IsString()
  error?: string;

  @ApiProperty({ description: 'ISO-время реплики — клиент показывает его вместо текущего' })
  @IsString()
  createdAt!: string;
}

export class ChatHistoryResponse {
  @ApiPropertyOptional({ description: 'UUID найденной сессии, отсутствует если диалогов не было' })
  @IsOptional()
  @IsString()
  sessionId?: string;

  @ApiProperty({ type: [ChatHistoryMessageDto] })
  messages!: ChatHistoryMessageDto[];
}

/**
 * Ответ POST chat/ask в асинхронном режиме: вопрос принят в очередь, ответ
 * придёт отдельной строкой в chat/history. Если visitor id нет и сессия не
 * заведена, сервер обрабатывает запрос на месте и отдаёт готовый ответ.
 */
export class ChatAskQueuedResponse {
  @ApiProperty({ description: 'true — вопрос в очереди, жди ответ в истории' })
  accepted!: boolean;

  @ApiPropertyOptional({ description: 'UUID строки вопроса, по нему отслеживается статус' })
  @IsOptional()
  @IsString()
  messageId?: string;

  @ApiPropertyOptional({ description: 'UUID сессии, в которую поставлен вопрос' })
  @IsOptional()
  @IsString()
  sessionId?: string;

  @ApiPropertyOptional({ description: 'Готовый ответ: приходит при отказе валидации или когда сессии нет' })
  @IsOptional()
  @IsString()
  answer?: string;

  @ApiPropertyOptional({ type: [Object] })
  @IsOptional()
  steps?: any[];

  @ApiPropertyOptional({ type: [Object] })
  @IsOptional()
  sources?: ChatSourceDto[];

  @ApiPropertyOptional({
    type: [Object],
    description: 'Кадры из видео по источникам ответа (только при синхронной обработке)',
  })
  @IsOptional()
  videoClips?: Array<{
    partNum: number;
    time: string;
    seconds: number;
    youtubeId: string;
    rutubeId?: string;
    vkId?: string;
    title: string;
  }>;

  @ApiPropertyOptional({
    type: [Object],
    description: 'Релизы каталога «Музыка» по источникам ответа (только при синхронной обработке)',
  })
  @IsOptional()
  musicTracks?: ChatMusicTrackDto[];
}

/* ---------------- Video stats (landing) ---------------- */

export class VideoChannelStatsDto {
  @ApiPropertyOptional({
    type: 'number',
    nullable: true,
    description: 'Количество просмотров (null — недоступно/не парсится)',
  })
  views?: number | null;

  @ApiPropertyOptional({
    type: 'number',
    nullable: true,
    description: 'Количество лайков (null — площадка не отдаёт лайки публично)',
  })
  likes?: number | null;
}

/** Конфигурация одного короткого видео (shorts/clips). */
export class LandingVideoShortDto {
  @ApiPropertyOptional({ description: 'YouTube Shorts video ID' })
  @IsOptional()
  @IsString()
  youtubeId?: string | null;

  @ApiPropertyOptional({ description: 'Rutube Shorts video hash' })
  @IsOptional()
  @IsString()
  rutubeId?: string | null;

  @ApiPropertyOptional({ description: 'VK Video clip id (oid_id формат)' })
  @IsOptional()
  @IsString()
  vkId?: string | null;

  @ApiProperty({ description: 'Заголовок short' })
  @IsString()
  title!: string;

  @ApiPropertyOptional({ description: 'Прямая ссылка на YouTube Shorts' })
  @IsOptional()
  @IsString()
  ytHref?: string | null;

  @ApiPropertyOptional({ description: 'Прямая ссылка на Rutube Shorts' })
  @IsOptional()
  @IsString()
  rutubeHref?: string | null;

  @ApiPropertyOptional({ description: 'Прямая ссылка на VK Video clip' })
  @IsOptional()
  @IsString()
  vkHref?: string | null;

  @ApiPropertyOptional({
    description: 'YouTube ID родительского видео (к которому относится этот short)',
  })
  @IsOptional()
  @IsString()
  parentYoutubeId?: string | null;
}

export class LandingVideoStatsResponse {
  @ApiPropertyOptional({ type: () => VideoChannelStatsDto, nullable: true })
  youtube?: VideoChannelStatsDto | null;

  @ApiPropertyOptional({ type: () => VideoChannelStatsDto, nullable: true })
  rutube?: VideoChannelStatsDto | null;

  @ApiPropertyOptional({ type: () => VideoChannelStatsDto, nullable: true })
  vk?: VideoChannelStatsDto | null;
}

/**
 * Цикл видео — группа выпусков одного формата. Циклы планируется вести
 * разные (от «Fullstack с AI» до будущих), поэтому формат и подача описаны
 * именно здесь, а не в каждом выпуске.
 */
export class LandingVideoCycleDto {
  @ApiProperty({ example: 'fullstack-ai', description: 'Ключ цикла; на него ссылается LandingVideoDto.cycleId' })
  @IsString()
  id!: string;

  @ApiProperty({ example: 'Fullstack с AI', description: 'Название цикла' })
  @IsString()
  title!: string;

  @ApiProperty({ description: 'Что внутри цикла и зачем он — одна строка' })
  @IsString()
  description!: string;

  @ApiProperty({ description: 'Формат выпусков: длительность, подача (у разных циклов разный)' })
  @IsString()
  format!: string;
}

/** Конфигурация одного видео лендинга (ID-шники площадок + ссылки + мета). */
export class LandingVideoDto {
  @ApiPropertyOptional({ description: 'YouTube video ID' })
  @IsOptional()
  @IsString()
  youtubeId?: string | null;

  @ApiPropertyOptional({ description: 'Rutube video hash' })
  @IsOptional()
  @IsString()
  rutubeId?: string | null;

  @ApiPropertyOptional({ description: 'VK Video id (oid_id формат)' })
  @IsOptional()
  @IsString()
  vkId?: string | null;

  @ApiProperty({ description: 'Метка в сайдбаре (напр. «Часть 1 · Видео»)' })
  @IsString()
  label!: string;

  @ApiProperty({ description: 'Короткое название части' })
  @IsString()
  shortTitle!: string;

  @ApiProperty({ example: 'fullstack-ai', description: 'Ключ цикла, к которому относится выпуск' })
  @IsString()
  cycleId!: string;

  @ApiProperty({ description: 'Стек/теги части' })
  @IsString()
  techTags!: string;

  @ApiProperty({ description: 'Заголовок видео' })
  @IsString()
  title!: string;

  @ApiProperty({ description: 'Описание видео' })
  @IsString()
  description!: string;

  @ApiProperty({ description: 'Ссылка на детальную страницу' })
  @IsString()
  detailUrl!: string;

  @ApiProperty({ description: 'Ссылка на репозиторий' })
  @IsString()
  repoUrl!: string;

  @ApiProperty({ description: 'Прямая ссылка на YouTube' })
  @IsString()
  ytHref!: string;

  @ApiProperty({ description: 'Прямая ссылка на Rutube' })
  @IsString()
  rutubeHref!: string;

  @ApiProperty({ description: 'Прямая ссылка на VK Видео' })
  @IsString()
  vkHref!: string;

  @ApiPropertyOptional({
    type: () => LandingVideoShortDto,
    isArray: true,
    description: 'Список коротких видео (shorts/clips), связанных с этим видео',
  })
  @IsOptional()
  shorts?: LandingVideoShortDto[] | null;
}

/** Видео лендинга вместе со статистикой по каждой площадке. */
export class LandingVideoWithStatsDto {
  @ApiProperty({ type: () => LandingVideoDto })
  video!: LandingVideoDto;

  @ApiPropertyOptional({ type: () => VideoChannelStatsDto, nullable: true })
  youtubeStats?: VideoChannelStatsDto | null;

  @ApiPropertyOptional({ type: () => VideoChannelStatsDto, nullable: true })
  rutubeStats?: VideoChannelStatsDto | null;

  @ApiPropertyOptional({ type: () => VideoChannelStatsDto, nullable: true })
  vkStats?: VideoChannelStatsDto | null;

  @ApiPropertyOptional({
    type: () => VideoChannelStatsDto,
    isArray: true,
    nullable: true,
    description: 'Статистика для каждого short (в том же порядке, что и video.shorts)',
  })
  shortsStats?: Array<{
    youtubeStats?: VideoChannelStatsDto | null;
    rutubeStats?: VideoChannelStatsDto | null;
    vkStats?: VideoChannelStatsDto | null;
  }> | null;
}

export class LandingVideosResponse {
  @ApiProperty({ type: () => LandingVideoWithStatsDto, isArray: true })
  videos!: LandingVideoWithStatsDto[];

  @ApiProperty({
    type: () => LandingVideoCycleDto,
    isArray: true,
    description: 'Циклы выпусков; порядок здесь = порядок показа на лендинге',
  })
  cycles!: LandingVideoCycleDto[];
}

/* ---------------- Metric history (landing trend badges) ---------------- */

/** Одна точка истории метрики: значение (строкой — как лежит в БД) и время записи. */
export class MetricPointDto {
  @ApiProperty({
    type: 'string',
    nullable: true,
    description: 'Значение метрики из metricsDynamicHistory',
  })
  value!: string | null;

  @ApiProperty({
    type: 'string',
    description: 'ISO-время появления значения (createdAt записи истории)',
  })
  createdAt!: string;
}

/** История одной метрики: ключ + последние N точек, самая свежая — первой. */
export class MetricHistoryItemDto {
  @ApiProperty({
    example: 'githubStats|rucken|stars',
    description: 'Ключ метрики: level1|level2|level3',
  })
  key!: string;

  @ApiProperty({ type: () => MetricPointDto, isArray: true })
  points!: MetricPointDto[];
}

export class LandingMetricHistoryResponse {
  @ApiProperty({ type: () => MetricHistoryItemDto, isArray: true })
  items!: MetricHistoryItemDto[];
}

/* ---------------- Music albums (landing) ---------------- */

/** Один трек альбома — для трек-листа на детальной странице. */
export class LandingMusicTrackDto {
  @ApiProperty({ description: 'Номер трека в релизе' })
  @IsInt()
  n!: number;

  @ApiProperty({ example: 'Golden Autumn Reprise' })
  @IsString()
  title!: string;

  @ApiProperty({ example: '3:49', description: 'Длительность по ffprobe, мм:сс' })
  @IsString()
  duration!: string;

  @ApiPropertyOptional({ description: 'Темп в BPM (замер каталога библиотеки)', nullable: true })
  @IsOptional()
  @IsInt()
  bpm?: number | null;
}

/** Ссылка на витрину, где альбом лежит, но iframe-плеера у нас нет. */
export class LandingMusicLinkDto {
  @ApiProperty({ example: 'VK Музыка' })
  @IsString()
  label!: string;

  @ApiProperty({ description: 'Прямая ссылка на релиз' })
  @IsString()
  href!: string;
}

/** Встраиваемый плеер площадки: iframe + прямая ссылка + комфортная высота. */
export class LandingMusicEmbedDto {
  @ApiProperty({ description: 'Ключ площадки: yandex | spotify | soundcloud' })
  @IsString()
  provider!: string;

  @ApiProperty({ example: 'Яндекс Музыка' })
  @IsString()
  label!: string;

  @ApiProperty({ description: 'Значение src для iframe' })
  @IsString()
  embedUrl!: string;

  @ApiProperty({ description: 'Прямая ссылка на релиз на этой площадке' })
  @IsString()
  href!: string;

  @ApiPropertyOptional({
    description: 'Рекомендуемая высота плеера в px (у площадок разная плотность разметки)',
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  height?: number | null;
}

/**
 * Тип релиза на лейбле. `single` — одна песня (у каждого сингла свой псевдоним),
 * `album` — сборник треков под одним именем.
 */
export type LandingMusicReleaseKind = 'album' | 'single';

/** Общий лейбл релизов — шапка секции «Музыка», а не конкретного релиза. */
export class LandingMusicLabelDto {
  @ApiProperty({ example: 'EndyKaufman', description: 'Название лейбла на витринах' })
  @IsString()
  name!: string;

  @ApiProperty({ description: 'Строка-подпись под шапкой секции «Музыка»' })
  @IsString()
  tagline!: string;

  @ApiProperty({ description: 'Как устроены релизы: сингл = свой псевдоним, часть — под своим именем' })
  @IsString()
  description!: string;
}

/** Конфигурация одного релиза лендинга: мета + плееры + ссылки + трек-лист. */
export class LandingMusicAlbumDto {
  @ApiProperty({
    example: 'autumn-exe',
    description:
      'slug — ключ релиза в адресе его детальной страницы (./music/<slug>.html) и папке обложки; у сингла строится от названия песни, у страницы группы свой ключ — artistSlug',
  })
  @IsString()
  slug!: string;

  @ApiProperty({ example: 'Альбом', description: 'Метка в списке релизов: тип релиза на витрине' })
  @IsString()
  label!: string;

  @ApiProperty({ example: 'Autumn Exe' })
  @IsString()
  shortTitle!: string;

  @ApiProperty({ example: 'Electronic · Downtempo', description: 'Строка жанра/мета для карточки' })
  @IsString()
  techTags!: string;

  @ApiProperty({ description: 'Заголовок релиза' })
  @IsString()
  title!: string;

  @ApiProperty({ example: 'EndyKaufman', description: 'Имя исполнителя, под которым релиз лежит на витринах' })
  @IsString()
  artist!: string;

  @ApiProperty({ enum: ['album', 'single'], description: 'Тип релиза: сингл или альбом' })
  @IsIn(['album', 'single'])
  releaseKind!: LandingMusicReleaseKind;

  @ApiProperty({ example: 'EndyKaufman', description: 'Общий лейбл релиза (импринт)' })
  @IsString()
  imprint!: string;

  @ApiPropertyOptional({
    description: 'Псевдоним, под которым вышел релиз; null — под своим именем',
    nullable: true,
  })
  @IsOptional()
  @IsString()
  projectAlias?: string | null;

  @ApiPropertyOptional({
    description: 'Концепция проекта — одна строка для карточки релиза',
    nullable: true,
  })
  @IsOptional()
  @IsString()
  projectNote?: string | null;

  @ApiPropertyOptional({
    description: 'Slug страницы группы на лендинге (./music/artists/<slug>.html); null — у релизов без группы',
    nullable: true,
    example: 'qanatsiz',
  })
  @IsOptional()
  @IsString()
  artistSlug?: string | null;

  @ApiProperty({ description: 'Описание релиза для карточки и детальной страницы' })
  @IsString()
  description!: string;

  @ApiProperty({ example: '14 треков · 49 минут', description: 'Короткая строка-факт' })
  @IsString()
  facts!: string;

  @ApiProperty({ example: '2026-11-01', description: 'Дата релиза в ISO; на витрине форматируется по-русски' })
  @IsString()
  releaseDate!: string;

  @ApiProperty({ description: 'Ссылка на обложку (относительная от корня лендинга)' })
  @IsString()
  coverUrl!: string;

  @ApiProperty({ description: 'Ссылка на детальную страницу альбома' })
  @IsString()
  detailUrl!: string;

  @ApiProperty({ type: () => LandingMusicEmbedDto, isArray: true, description: 'Встраиваемые плееры' })
  embeds!: LandingMusicEmbedDto[];

  @ApiPropertyOptional({
    type: () => LandingMusicLinkDto,
    isArray: true,
    description: 'Площадки без iframe — только ссылкой',
  })
  @IsOptional()
  links?: LandingMusicLinkDto[] | null;

  @ApiPropertyOptional({ type: () => LandingMusicTrackDto, isArray: true, description: 'Трек-лист' })
  @IsOptional()
  tracks?: LandingMusicTrackDto[] | null;

  @ApiPropertyOptional({ description: 'Подпись релиза; нет — берётся LABEL.tagline', nullable: true })
  @IsOptional()
  @IsString()
  tagline?: string | null;
}

/**
 * Позиция плейлиста: ссылка на уже выпущенный релиз из каталога `albums`.
 * Сам трек в плейлисте — это тот же сингл; здесь держим только то, что видно
 * в списку композиций на витрине (название, группа, длительность) плюс
 * `releaseSlug`, чтобы вести читателя на его детальную страницу.
 */
export class LandingMusicPlaylistEntryDto {
  @ApiProperty({ example: 'bure-yorage', description: 'Slug релиза в каталоге (./music/<slug>.html)' })
  @IsString()
  releaseSlug!: string;

  @ApiProperty({ example: 'Бүре йөрәге', description: 'Название, как оно читается в плейлисте' })
  @IsString()
  title!: string;

  @ApiProperty({ example: 'Канатсыз', description: 'Имя группы на витрине' })
  @IsString()
  artist!: string;

  @ApiProperty({ example: '4:19', description: 'Длительность мм:сс' })
  @IsString()
  duration!: string;
}

/**
 * Плейлист лендинга: набор уже выпущенных релизов, собранный на самой
 * площадке. Это НЕ релиз конвейера TuneCore — у него нет ни своего WAV-пака,
 * ни art-обложки, ни Content ID. Поэтому отдельный DTO и отдельная витрина:
 * здесь живут только адрес площадки, iframe-плеер и ссылки на страницы
 * релизов, из которых плейлист собран.
 */
export class LandingMusicPlaylistDto {
  @ApiProperty({ example: 'ii-pesni-hamitova-ilyshata', description: 'slug страницы плейлиста (./music/playlists/<slug>.html)' })
  @IsString()
  slug!: string;

  @ApiProperty({ example: 'Плейлист', description: 'Метка в сайдбаре' })
  @IsString()
  label!: string;

  @ApiProperty({ example: 'ИИ песни Хамитова Ильшата' })
  @IsString()
  shortTitle!: string;

  @ApiProperty({ description: 'Заголовок плейлиста' })
  @IsString()
  title!: string;

  @ApiProperty({ description: 'Описание плейлиста для карточки и детальной страницы' })
  @IsString()
  description!: string;

  @ApiProperty({ example: '4 трека · 16 минут · 5 площадок', description: 'Короткая строка-факт' })
  @IsString()
  facts!: string;

  @ApiProperty({ example: '2026-12-05', description: 'Дата, когда плейлист собрал все треки; ISO' })
  @IsString()
  releaseDate!: string;

  @ApiProperty({ description: 'Обложка плейлиста; пусто — показываем первую обложку состава' })
  @IsString()
  coverUrl!: string;

  @ApiProperty({ description: 'Ссылка на детальную страницу плейлиста' })
  @IsString()
  detailUrl!: string;

  @ApiProperty({ type: () => LandingMusicEmbedDto, isArray: true, description: 'Встраиваемые плееры плейлиста' })
  embeds!: LandingMusicEmbedDto[];

  @ApiPropertyOptional({
    type: () => LandingMusicLinkDto,
    isArray: true,
    description: 'Площадки без iframe — только ссылкой',
    nullable: true,
  })
  @IsOptional()
  links?: LandingMusicLinkDto[] | null;

  @ApiProperty({
    type: () => LandingMusicPlaylistEntryDto,
    isArray: true,
    description: 'Состав плейлиста; порядок = порядок треков на витрине',
  })
  entries!: LandingMusicPlaylistEntryDto[];
}

export class LandingMusicAlbumsResponse {
  @ApiProperty({ type: () => LandingMusicAlbumDto, isArray: true })
  albums!: LandingMusicAlbumDto[];

  @ApiProperty({ type: () => LandingMusicLabelDto, description: 'Общий лейбл — шапка секции' })
  label!: LandingMusicLabelDto;

  @ApiProperty({
    type: () => LandingMusicPlaylistDto,
    isArray: true,
    description: 'Плейлисты, собранные из релизов каталога',
  })
  playlists!: LandingMusicPlaylistDto[];
}
