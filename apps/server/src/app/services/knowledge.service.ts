import { Injectable, Logger } from '@nestjs/common';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { appFolder } from '../../environments/environment';

export interface KnowledgePhrase {
  start: string; // "MM:SS" или "HH:MM:SS"
  end: string;
  text: string;
  partNum: number;
  source: 'video' | 'resume' | 'project' | 'index' | 'music' | 'contact' | 'song'; // Источник знаний
  /**
   * Слаг раздела страницы («bure-yorage» из «# Альбом: bure-yorage»): в одном файле
   * несколько сущностей, и без слага чат не знает, к какому релизу относится
   * кусок, то есть какой плеер под ним рисовать.
   */
  section?: string;
}

export interface KnowledgePart {
  partNum: number;
  description: string;
  chapters: Array<{ time: string; title: string }>;
  phrases: KnowledgePhrase[];
  source: 'video' | 'resume' | 'project' | 'index' | 'music' | 'contact' | 'song';
  /** Сущности страницы: по ним вопрос уходит в нужный раздел, а не в меню сайта */
  sections?: Array<{ slug: string; title: string }>;
}

/**
 * Секции файла корпуса песни: «Текст» (полный текст), «О чём песня» (описание),
 * «Ключевые строки» (татарская строка с переводом) и «Перевод на русский».
 * В каждой индексной строке стоит префикс-маркер секции: запрос «перевод песни
 * X» попадает в перевод, «о чём песня X» - в описание, а не в строки текста.
 * Маркеры полные («перевод песни:», «о чём песня:»), потому что одиночное
 * «перевод» весит мало (оно часто в других документах) и без слова «песни» в
 * маркере запрос «перевод песни X» связывался бы строками текста сильнее.
 */
export type SongSectionKind = 'lyrics' | 'about' | 'translation' | 'keys';

export const SONG_SECTION_MARKERS: Record<SongSectionKind, string> = {
  lyrics: 'текст песни:',
  about: 'о чём песня:',
  translation: 'перевод песни:',
  keys: 'ключевые строки:',
};

export interface SearchResult {
  partNum: number;
  time: string;
  text: string;
  score: number;
  /**
   * Доля значимых слов запроса, которую закрыла эта фраза (0..1). Именно она
   * решает, попадает ли кадр в ответ: сырое число совпадений всегда на стороне
   * длинных кусков текста, где встречается половину словаря.
   */
  coverage: number;
  /** Слаг раздела страницы; у видео и файлов без слага - пусто */
  section?: string;
  /** Номер куска в документе: у страницы таймкода нет, поэтому близость фрагментов меряется в кусках */
  order: number;
}

@Injectable()
export class KnowledgeService {
  private readonly logger = new Logger(KnowledgeService.name);
  private parts: Map<number, KnowledgePart> = new Map();
  /** Страницы релизов (partNum 1100-1199) в память не попадают: уходят в промпт отдельной строкой */
  private songPages: Map<number, string> = new Map();
  private loaded = false;
  private warnedAboutLoadFailure = false;

  /**
   * Номера документов корпуса сайта: видео занимают 1..9, документы получают
   * стабильный номер по имени, чтобы ссылка на источник в ответе не уплывала
   * при добавлении нового файла.
   */
  private static readonly DOC_PART_NUMS: Record<string, number> = {
    resume: 1000,
    projects: 1001,
    index: 1002,
    music: 1003,
    contact: 1004,
  };

  /**
   * Заголовок сущности страницы: «# Альбом: bure-yorage», «# Проект: rucken».
   * Формат задаёт генератор корпуса (tmp/build_site_knowledge.py); заголовки без
   * слага («# Контакты и ссылки») разделом не считаются.
   */
  private static readonly SECTION_HEADER = /^#\s+[^:\n]+:\s*([a-z][a-z0-9-]*)\s*$/;

  /**
   * Кусок страницы собираем из предложений до этого размера: скачанный HTML
   * отдаёт меню, футер и текст абзаца одной строкой в несколько тысяч символов,
   * и такая строка совпадает с любым вопросом, а в промпт успевает войти только
   * её начало - то есть шум вместо факта.
   */
  private static readonly MAX_CHUNK_CHARS = 320;

  /**
   * Порог покрытия запроса. Ниже него кадр считается совпавшим случайно: вопрос
   * «дата рождения Ильшата Хамитова» содержит имя, имя есть на десятке страниц,
   * но ни одна из них не про дату рождения.
   */
  private static readonly MIN_COVERAGE = 0.45;

  /**
   * Минимальный вес формулировки: сумма различительной силы её слов. Если она
   * ниже, искать нечем - остались слова, которые есть везде («кто такой»).
   */
  private static readonly MIN_QUERY_MASS = 1.0;

  /**
   * Вопросительные и служебные слова запроса: тема в них не содержится, а вес
   * у них немалый (корпус небольшой, df 9 из 18 уже даёт 0.64). На «на каких
   * языках пишешь» они давали видео фрагменту лишний matched, а резюме-чанк с
   * ответом опускался ниже порога покрытия. Отсеиваются до стемминга: формы
   * одного слова после отсечения последних двух букв расходятся.
   */
  private static readonly QUESTION_STOPWORDS = new Set([
    'какой',
    'какие',
    'каких',
    'каком',
    'какую',
    'расскажи',
    'пожалуйста',
    'можешь',
    'можно',
    'знаю',
    'знаешь',
    'знаете',
    'знают',
    'твой',
    'твоя',
    'твои',
    'твое',
    'есть',
    'этот',
    'если',
    'чтобы',
    'когда',
    'почему',
    'зачем',
    'сколько',
    'нужно',
    'надо',
    'будет',
    'буду',
    'будут',
    'может',
    'могут',
  ]);

  /**
   * Наивный стемминг режет две последних буквы: «языками» превращается в
   * «языка», а в резюме написано «Языки» - подстрочное совпадение не бьётся ни
   * с одной формой. Все падежные формы сводятся к «язык», которая есть
   * подстрокой в «языки».
   */
  private static readonly STEM_OVERRIDES: Record<string, string> = {
    языка: 'язык',
    языке: 'язык',
    языку: 'язык',
    языками: 'язык',
  };

  /** Фразы корпуса одним списком, уже в нижнем регистре - обход при поиске */
  private index: Array<{ partNum: number; time: string; text: string; lower: string; order: number; section?: string }> = [];

  /**
   * Текст каждого документа одной строкой: на нём меряется, в скольких документах
   * встречается слово запроса. Частотность считается подстрокой, как и само
   * совпадение, иначе «навык» оказался бы словом, которого в корпусе нет.
   */
  private docTexts: Array<{ lower: string }> = [];

  /** Короткие слова названий песен: кэшируется после первой загрузки корпуса */
  private songTitleWordsCache: Set<string> | null = null;

  /**
   * Каталог корпуса знаний лежит в apps/server/knowledge, то есть вне src,
   * поэтому webpack его в dist не копирует: путь через __dirname работал только
   * в исходниках. appFolder (environments) умеет разрешать и исходники, и dist
   * (в Docker это /app/apps/server), остальные варианты - на случай сборки,
   * которая копирует корпус как ассет рядом с main.js.
   */
  private resolveKnowledgeDir(): string | null {
    const candidates = [join(appFolder, 'knowledge'), join(__dirname, 'knowledge'), join(__dirname, '../../knowledge')];

    return candidates.find((dir) => existsSync(join(dir, 'videoblog'))) || null;
  }

  /**
   * Загружает корпус знаний из apps/server/knowledge/
   * - videoblog/ - расшифровки видео (part-1..9.md)
   * - site15/ - резюме, проекты, главная страница
   * Вызывается при первом обращении (lazy load).
   *
   * Пустой корпус не должен ронять чат: публика отвечает и без расшифровок,
   * поэтому ошибку только логируем (следующий запрос попробует снова).
   */
  private loadKnowledgeBase(): void {
    if (this.loaded) return;

    const kbBaseDir = this.resolveKnowledgeDir();

    if (!kbBaseDir) {
      this.warnOnce(`Knowledge base directory not found, tried: ${join(appFolder, 'knowledge')}, ${join(__dirname, 'knowledge')}`);
      return;
    }

    try {
      // Загружаем видео серии
      const videoDir = join(kbBaseDir, 'videoblog');
      const videoFiles = readdirSync(videoDir).filter(f => f.match(/^part-\d+\.md$/));

      for (const file of videoFiles) {
        const partNum = parseInt(file.match(/part-(\d+)\.md/)?.[1] || '0');
        if (!partNum) continue;

        const content = readFileSync(join(videoDir, file), 'utf-8');
        const part = this.parsePartMarkdown(content, partNum, 'video');
        this.parts.set(partNum, part);

        this.logger.log(`Loaded video part ${partNum}: ${part.phrases.length} phrases`);
      }

      // Загруаем корпус сайта (резюме, проекты, index)
      const siteDir = join(kbBaseDir, 'site15');
      if (readdirSync(siteDir, { withFileTypes: true }).length > 0) {
        const siteFiles = readdirSync(siteDir).filter(f => f.endsWith('.md'));

        // Номера документов фиксированы по имени файла: они уходят в промпт как
        // ссылка на источник, а «1000 + размер» уплывал при каждом новом файле -
        // в ответах появлялось «Часть 1011» вместо «Музыка»
        let extraDocNum = 1005;

        for (const file of siteFiles) {
          // Ключ таблицы - имя файла: «projects.md» даёт категорию «project»,
          // и по категории номер не нашёлся бы, а документ уехал бы на 1005
          const stem = file.replace('.md', '');
          const sourceType = (stem === 'projects' ? 'project' : stem) as 'resume' | 'project' | 'index' | 'music' | 'contact';
          const content = readFileSync(join(siteDir, file), 'utf-8');

          // Парсим как обычные документы без таймкодов
          const part = this.parseSiteMarkdown(content, KnowledgeService.DOC_PART_NUMS[stem] ?? extraDocNum++, sourceType);
          this.parts.set(part.partNum, part);

          this.logger.log(`Loaded site doc ${file}: ${part.phrases.length} chunks`);
        }
      }

      // Тексты песен: отдельный корпус, потому что на «пришли текст песни» нужен
      // весь текст сразу, а не куски страницы с обрезанным меню сайта
      const songDir = join(kbBaseDir, 'songs');

      if (existsSync(songDir)) {
        const songFiles = readdirSync(songDir).filter((f) => f.endsWith('.md'));
        let songNum = 1100;

        for (const file of songFiles) {
          const stem = file.replace('.md', '');
          const content = readFileSync(join(songDir, file), 'utf-8');
          const part = this.parseSongMarkdown(content, KnowledgeService.DOC_PART_NUMS[stem] ?? songNum++, 'song');
          this.parts.set(part.partNum, part);

          this.logger.log(`Loaded song doc ${file}: ${part.phrases.length} lines`);
        }
      }

      this.buildIndex();
      this.loaded = true;
      this.warnedAboutLoadFailure = false;
      this.logger.log(`Knowledge base loaded from ${kbBaseDir}: ${this.parts.size} documents`);
    } catch (error) {
      this.warnOnce(`Failed to load knowledge base from ${kbBaseDir}:`, error);
    }
  }

  /**
   * Ошибку загрузки повторяем в логе не чаще одного раза на период простоя,
   * чтобы каждый запрос чата не плодил одинаковый stack trace.
   */
  private warnOnce(message: string, error?: unknown): void {
    if (this.warnedAboutLoadFailure) return;
    this.warnedAboutLoadFailure = true;
    this.logger.error(error ? `${message}: ${error instanceof Error ? error.message : String(error)}` : message);
  }

  private parsePartMarkdown(content: string, partNum: number, source: 'video' | 'resume' | 'project' | 'index'): KnowledgePart {
    const lines = content.split('\n');
    let description = '';
    const chapters: Array<{ time: string; title: string }> = [];
    const phrases: KnowledgePhrase[] = [];

    let inDescription = false;
    let inChapters = false;
    let inPhrases = false;

    for (const line of lines) {
      if (line.startsWith('## Описание')) {
        inDescription = true;
        inChapters = false;
        inPhrases = false;
        continue;
      }

      if (line.startsWith('## Таймкоды')) {
        inDescription = false;
        inChapters = true;
        inPhrases = false;
        continue;
      }

      if (line.startsWith('## Расшифровка') || line.startsWith('## Содержимое') || line.startsWith('## Описание')) {
        inDescription = false;
        inChapters = false;
        inPhrases = true;
        continue;
      }

      if (inDescription && !line.startsWith('#')) {
        description += line.trim() + ' ';
      }

      if (inChapters && line.startsWith('- ')) {
        const match = line.match(/- (\d{2}:\d{2}(?::\d{2})?) - (.+)/);
        if (match) {
          chapters.push({ time: match[1], title: match[2] });
        }
      }

      if (inPhrases) {
        // Для видео - парсим таймкоды [MM:SS-MM:SS] текст
        if (line.startsWith('[')) {
          const match = line.match(/\[(\d{2}:\d{2}(?::\d{2})?)-(\d{2}:\d{2}(?::\d{2})?)\]\s*(.+)/);
          if (match) {
            phrases.push({
              start: match[1],
              end: match[2],
              text: match[3].trim(),
              partNum,
              source,
            });
          }
        } else if (line.trim() && !line.startsWith('_') && !line.startsWith('#')) {
          // Для документов сайта - каждый абзац как отдельная фраза без таймкода
          phrases.push({
            start: '',
            end: '',
            text: line.trim(),
            partNum,
            source,
          });
        }
      }
    }

    return {
      partNum,
      description: description.trim(),
      chapters,
      phrases,
      source,
    };
  }

  private parseSiteMarkdown(content: string, partNum: number, source: 'resume' | 'project' | 'index' | 'music' | 'contact'): KnowledgePart {
    const lines = content.split('\n');
    const phrases: KnowledgePhrase[] = [];
    const sections: Array<{ slug: string; title: string }> = [];
    let description = '';
    let section = '';

    const push = (text: string) => {
      for (const chunk of this.splitIntoChunks(text)) {
        phrases.push({ start: '', end: '', text: chunk, partNum, source, section: section || undefined });
      }
    };

    for (const line of lines) {
      const header = KnowledgeService.SECTION_HEADER.exec(line);

      if (header) {
        section = header[1];
        sections.push({ slug: section, title: '' });
        continue;
      }

      // Подраздел («## Информация», «## Описание») принадлежит той же сущности,
      // а заголовок без слага раздела не заводит
      if (line.startsWith('#')) continue;

      const current = sections.length ? sections[sections.length - 1] : null;

      if (line.startsWith('**Title:**')) {
        if (current && !current.title) {
          // Имя сущности до первой вертикальной черты: og-заголовок страницы
          // дотянут до конца («... | Ильшат Хамитов | Software Engineer | site15.ru»)
          current.title = line.replace('**Title:**', '').split('|')[0].trim();
        }
        continue;
      }

      if (line.startsWith('**Description:**')) {
        const summary = line.replace('**Description:**', '').trim();

        // Описание документа нужно одно: раньше его перезаписывала последняя
        // сущность файла, и в списке источников «Музыка» значилась одним синглом
        if (!description) description = summary;
        // Оно же идёт первым куском раздела: по нему вопрос «что за релиз» бьёт в
        // нужную сущность, а не в меню страницы, повторяемое на каждом файле
        push(summary);
        continue;
      }

      if (line.trim() && !line.startsWith('**')) push(line.trim());
    }

    return {
      partNum,
      description,
      chapters: [],
      phrases,
      source,
      sections: sections.length ? sections : undefined,
    };
  }

  /**
   * Файл песни - это документ целиком, а не выжимка: строки сохраняются как в
   * источнике (переносы важнее - в ответе они идут блоком), а заголовок «# Текст
   * песни: X» и метаданные Artist/Slug уходят в описание и section.
   * Секции «## О чём песня / ## Ключевые строки / ## Перевод на русский / ## Текст»
   * раскладываются по индексным строкам с маркерным префиксом секции, чтобы
   * вопросы «о чём песня» и «перевод» находили свой блок, а не строки текста.
   * Слаг здесь - имя группы (qanatsiz): по нему чат подписывает источник и может
   * сопоставить ответ с релизом каталога музыки.
   */
  private parseSongMarkdown(content: string, partNum: number, source: 'song'): KnowledgePart {
    const lines = content.split('\n');
    const phrases: KnowledgePhrase[] = [];
    const buckets: Record<SongSectionKind, string[]> = { lyrics: [], about: [], translation: [], keys: [] };
    let description = '';
    let section = '';
    let artist = '';
    let kind: SongSectionKind = 'lyrics';

    for (const line of lines) {
      const header = /^#\s+Текст песни:\s*(.+)$/i.exec(line.trim());

      if (header) {
        description = header[1].trim();
        continue;
      }

      if (line.startsWith('**Artist:**')) {
        artist = line.replace('**Artist:**', '').trim();
        continue;
      }

      if (line.startsWith('**Slug:**')) {
        section = line.replace('**Slug:**', '').trim();
        continue;
      }

      // Точный адрес страницы релиза: модель должна получать его из контекста,
      // иначе она выдумывает слаги вместо «har-ken-matur»
      if (line.startsWith('**Page:**')) {
        this.songPages.set(partNum, line.replace('**Page:**', '').trim());
        continue;
      }

      if (!line.trim() || line.startsWith('**')) {
        continue;
      }

      const heading = /^##\s+(.+)$/.exec(line.trim());

      if (heading) {
        if (/перевод/i.test(heading[1])) kind = 'translation';
        else if (/о чём/i.test(heading[1])) kind = 'about';
        else if (/ключев/i.test(heading[1])) kind = 'keys';
        else if (/текст/i.test(heading[1])) kind = 'lyrics';
        continue;
      }

      buckets[kind].push(line.trim());
    }

    // Название песни и маркер секции живут в каждой строке индекса: без них
    // запрос «текст песни Бүре йөрәге» не находит ни одной строки - в самих
    // строках нет ни названия, ни слова «текст», и покрытие падает до нуля
    for (const sectionKind of Object.keys(SONG_SECTION_MARKERS) as SongSectionKind[]) {
      const marker = SONG_SECTION_MARKERS[sectionKind];

      for (const line of buckets[sectionKind]) {
        const indexed = `${description}${artist ? ` - ${artist}` : ''} ${marker} ${line}`;

        phrases.push({ start: '', end: '', text: indexed, partNum, source, section: section || undefined });
      }
    }

    return {
      partNum,
      description: artist ? `${description} - ${artist}` : description,
      chapters: [],
      phrases,
      source,
      sections: section ? [{ slug: section, title: description }] : undefined,
    };
  }

  /**
   * Разбор строки страницы на куски по границам предложений. Разделитель - точка,
   * вопросительный или восклицательный знак плюс пробел, чтобы не резать «3.49»
   * и «т.д.». Короткие строки возвращаются как есть.
   */
  private splitIntoChunks(text: string): string[] {
    if (text.length <= KnowledgeService.MAX_CHUNK_CHARS) {
      return [text];
    }

    const chunks: string[] = [];
    let buffer = '';

    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      if ((`${buffer} ${sentence}`).trim().length > KnowledgeService.MAX_CHUNK_CHARS && buffer) {
        chunks.push(buffer.trim());
        buffer = sentence;
      } else {
        buffer = buffer ? `${buffer} ${sentence}` : sentence;
      }

      // Предложение само длиннее потолка (трек-лист, выкладки площадок) - режем по словам
      while (buffer.length > KnowledgeService.MAX_CHUNK_CHARS) {
        const cut = buffer.lastIndexOf(' ', KnowledgeService.MAX_CHUNK_CHARS);
        chunks.push(buffer.slice(0, cut > 0 ? cut : KnowledgeService.MAX_CHUNK_CHARS).trim());
        buffer = buffer.slice(cut > 0 ? cut + 1 : KnowledgeService.MAX_CHUNK_CHARS);
      }
    }

    if (buffer.trim().length > 20) {
      chunks.push(buffer.trim());
    }

    return chunks.filter((chunk) => chunk.length > 20);
  }

  /**
   * Основа слова: у длинных терминов отбрасываем до двух последних символов.
   * Русские падежные окончания обычно двухсоставные, поэтому «рождения» и
   * «рождение» сводятся к одному сравнению, а короткие слова остаются как есть.
   */
  private stem(term: string): string {
    const override = KnowledgeService.STEM_OVERRIDES[term];

    if (override) return override;

    return term.length >= 6 ? term.slice(0, term.length - 2) : term;
  }

  /**
   * Уникальные основы слов строки. Русские слова берутся от четырёх символов,
   * латинские термины - от трёх: «mcp», «e2e», «srt» - это точные названия из
   * корпуса, а трёхбуквенные «год», «лет», «как» подстрокой влезают в «город»,
   * «миллиметр», «никак», и ответ на таком совпадении выглядит галлюцинацией.
   * Татарские буквы (ә ө ү җ ң һ ç) добавлены в класс символов: без них слова
   * «Бүре йөрәге», «дә бар» отсекались на входе, и запрос «текст песни Бүре
   * йөрәге» сводился к «текст песни» - паразитным словам без веса.
   * Короткие слова (<=3), которые встречаются в названиях песен корпуса, тоже
   * проходят: «Без дә бар» целиком состоит из таких слов, и без них запрос
   * «текст песни Без дә бар» не находил бы саму песню даже по названию.
   */
  private terms(value: string): string[] {
    const songTitles = this.songTitleWords();

    return [...new Set(
      value
        .toLowerCase()
        .split(/[^a-zа-яёәөүҗңһç0-9]+/i)
        // Вопросительные слова отсеиваются до стемминга: они раздувают массу
        // запроса и дают болтливым фрагментам видео лишний вес - на «на каких
        // языках пишешь» резюме матчило только «язык» и выпадало из выдачи
        // порогом покрытия, а видео собирал «каких»+«язык» и побеждало
        .filter((word) => !KnowledgeService.QUESTION_STOPWORDS.has(word))
        .map((word) => this.stem(word))
        .filter((word) => {
          if (/^[a-z0-9]+$/.test(word)) {
            return word.length > 2 || songTitles.has(word);
          }

          return word.length > 3 || songTitles.has(word);
        }),
    )];
  }

  /**
   * Все короткие слова названий песен корпуса (после стемминга): по ним
   * terms() пропускает запросы вида «Без дә бар», где каждое слово короче
   * обычного порога, но точное название релиза - не галлюцинация, а факт.
   */
  private songTitleWords(): Set<string> {
    if (this.songTitleWordsCache) return this.songTitleWordsCache;

    const words = new Set<string>();

    for (const part of this.parts.values()) {
      if (part.partNum < 1100 || part.partNum >= 1200) continue;

      for (const word of (part.description || '').toLowerCase().split(/[^a-zа-яёәөүҗңһç0-9]+/i)) {
        if (!word) continue;

        const stem = this.stem(word);

        if (stem.length <= 3) words.add(stem);
      }
    }

    this.songTitleWordsCache = words;

    return words;
  }

  /**
   * Индекс корпуса: плоский список фраз плюс текст документов для частотности слов.
   * Частотность по документам, а не по фразам, - единственное, что отличает
   * слово-паразит от термина: «Source Навыки Связаться» повторено в шапке каждой
   * страницы, а «JetStream» живёт в двух документах.
   */
  private buildIndex(): void {
    const index: Array<{ partNum: number; time: string; text: string; lower: string; order: number; section?: string }> = [];
    const docTexts: Array<{ lower: string }> = [];

    for (const part of this.parts.values()) {
      const texts: string[] = [];

      part.phrases.forEach((phrase, order) => {
        const lower = phrase.text.toLowerCase();

        index.push({ partNum: part.partNum, time: phrase.start, text: phrase.text, lower, order, section: phrase.section });
        texts.push(lower);
      });

      docTexts.push({ lower: texts.join('\n') });
    }

    this.index = index;
    this.docTexts = docTexts;
  }

  /** В скольких документах корпуса встречается строка: во всех - различает ноль */
  private docsContaining(term: string): number {
    let count = 0;

    for (const doc of this.docTexts) {
      if (doc.lower.includes(term)) count++;
    }

    return count;
  }

  /**
   * Ищет по корпусу знаний.
   *
   * Принимает несколько формулировок одного вопроса: на «где ты учился?» корпус
   * отвечает словом «образование», и перефраз - единственный способ найти это
   * keyword-поиском без словаря синонимов. Формулировки - альтернативы, а не
   * список обязательных слов, поэтому покрытие считается для каждой своей мерой,
   * а кадр остаётся в выдаче, если закрыл одну из них.
   *
   * Вес слова - его редкость по документам, поэтому обращение к теме («Ильшат»,
   * «сайт») само по себе кадр не тащит: оно есть почти везде и весит около нуля.
   */
  search(query: string | string[], topN = 10): SearchResult[] {
    this.loadKnowledgeBase();

    const documents = this.parts.size;
    const best = new Map<string, SearchResult>();

    for (const variant of Array.isArray(query) ? query : [query]) {
      const keywords = this.terms(variant || '');

      if (!keywords.length) continue;

      const weights = new Map<string, number>();
      let mass = 0;

      for (const keyword of keywords) {
        const docs = this.docsContaining(keyword);

        // Слова, которых в корпусе нет, отбрасываем: найти они не могут ничего, но
        // вошли бы в знаменатель покрытия и уронили бы все настоящие совпадения
        if (!docs) continue;

        // log((D+1)/(1+df)): слово во всех документах весит ноль
        const weight = Math.log((documents + 1) / (1 + docs));
        weights.set(keyword, weight);
        mass += weight;
      }

      if (mass < KnowledgeService.MIN_QUERY_MASS) continue;

      for (const phrase of this.index) {
        let matched = 0;

        for (const keyword of keywords) {
          if (phrase.lower.includes(keyword)) {
            matched += weights.get(keyword) || 0;
          }
        }

        if (matched <= 0) continue;

        const coverage = matched / mass;

        if (coverage < KnowledgeService.MIN_COVERAGE) continue;

        const key = `${phrase.partNum}:${phrase.time}:${phrase.order}`;
        const prev = best.get(key);

        // При равном совпадении целый текст песни идёт раньше выжимки страницы:
        // на «пришли текст песни» выжимка не отвечает, а весь текст отвечает.
        // Бонус мал (0.01), чтобы не перекраивать порядок там, где веса реально различаются
        const songBonus = phrase.partNum >= 1100 && phrase.partNum < 1200 ? 0.01 : 0;

        // Точное совпадение с названием песни (оно в префиксе каждой индексной
        // строки) поднимает текст песни выше выжимки страницы: запрос «Без дә бар»
        // состоит из коротких слов, которые фильтр отбрасывает, и без этого бонуса
        // песня не находит себя даже по названию
        let titleBonus = 0;

        if (phrase.partNum >= 1100 && phrase.partNum < 1200) {
          const title = (this.parts.get(phrase.partNum)?.description || '').toLowerCase();

          if (title && keywords.some((keyword) => title.includes(keyword))) {
            titleBonus = 0.5;
          }
        }

        // Совпадение со слагом сущности (проект rucken, релиз bure-yorage) в
        // подписи фразы поднимает страницу самой сущности выше ссылок и упоминаний
        // в контактах и на главной: на «рucken» топ занимали github-ссылки из
        // контактов, а страница проекта оставалась ниже порога вычитки
        let sectionBonus = 0;

        if (phrase.section && keywords.some((keyword) => phrase.section!.toLowerCase().includes(keyword))) {
          sectionBonus = 0.5;
        }

        // Запрос «перевод песни X» или «о чём песня X» должен попадать в свою
        // секцию, а не в строки текста: у всех секций общий префикс с названием
        // и словом «песня», без бонуса они связываются и текст выигрывает по порядку.
        // Бонус «текста» выше (0.6): русские строки перевода попадают на глаголы
        // запроса («пришли текст» - «Пришла весна») и без него обгоняли оригинал
        let songSectionBonus = 0;

        if (phrase.partNum >= 1100 && phrase.partNum < 1200) {
          const lower = (variant || '').toLowerCase();
          const text = phrase.text.toLowerCase();

          if (lower.includes('перевод') && text.includes(SONG_SECTION_MARKERS.translation)) songSectionBonus = 0.3;
          else if (/о чём|описан/.test(lower) && text.includes(SONG_SECTION_MARKERS.about)) songSectionBonus = 0.3;
          else if (lower.includes('ключев') && text.includes(SONG_SECTION_MARKERS.keys)) songSectionBonus = 0.3;
          else if (lower.includes('текст') && text.includes(SONG_SECTION_MARKERS.lyrics)) songSectionBonus = 0.6;
        }

        // Вопросы об опыте и навыках - территория резюме: болтливый фрагмент
        // видео собирает те же слова вскользь («так он пишет», «по-русски»,
        // «опыт» в чужом контексте) и на «на каких языках пишешь» обгонял
        // структурированный ответ. Бонус перекрывает два таких случайных
        // совпадения (~1.5) и оставляет резюме первым источником
        let resumeBonus = 0;

        if (phrase.partNum === 1000 && /(язык|навык|стек|опыт|умеешь|пишешь|работал|образование|учил|резюме|компани|карьер)/.test((variant || '').toLowerCase())) {
          resumeBonus = 0.7;
        }

        best.set(key, {
          partNum: phrase.partNum,
          time: phrase.time,
          text: phrase.text,
          score: Math.max(matched + songBonus + titleBonus + sectionBonus + songSectionBonus + resumeBonus, prev?.score || 0),
          coverage: Math.max(coverage, prev?.coverage || 0),
          section: phrase.section,
          order: phrase.order,
        });
      }
    }

    // Порядок задаёт вес совпавших слов: покрытие измеряет полноту ответа на одну
    // формулировку, и редкое одиночное слово даёт ему 100% даже там, где ответа нет
    return [...best.values()]
      .sort((a, b) => b.score - a.score || b.coverage - a.coverage)
      .slice(0, topN);
  }

  /**
   * Куски страницы вокруг найденного: у документов сайта таймкода нет, поэтому
   * найденный кусок опознаётся по тексту, а контекстом к нему идут следующие
   * предложения того же документа. Факт в резюме занимает два-три куска, и по
   * одному куску модель его не соберёт.
   */
  getChunkContext(partNum: number, text: string, radius = 2): KnowledgePhrase[] {
    this.loadKnowledgeBase();

    const part = this.parts.get(partNum);

    if (!part) return [];

    const at = part.phrases.findIndex((phrase) => phrase.text === text);

    if (at < 0) return [];

    // Соседний кусок может относиться уже к другой сущности страницы: в окне он
    // был бы приписан к найденной, а по окну строятся и плееры ответа
    const window = [part.phrases[at]];
    const own = part.phrases[at].section || '';

    for (let i = at + 1; i < part.phrases.length && window.length <= radius; i++) {
      if ((part.phrases[i].section || '') !== own) break;
      window.push(part.phrases[i]);
    }

    return window;
  }

  /**
   * Секция песни целиком: на просьбу «пришли текст» или «перевод» нужен весь
   * блок сразу, а не окно вокруг найденной строки. Строки склеиваются с
   * переносами; индексный префикс («Название - Группа маркер:») отрезается:
   * в промпт идёт сам текст секции.
   */
  getSongText(partNum: number, kind: SongSectionKind = 'lyrics'): string | null {
    this.loadKnowledgeBase();

    const part = this.parts.get(partNum);

    if (!part || part.source !== 'song') return null;

    const marker = SONG_SECTION_MARKERS[kind];
    const lines = part.phrases
      .filter((phrase) => phrase.text.includes(marker))
      .map((phrase) => phrase.text.slice(phrase.text.indexOf(marker) + marker.length).trim());

    return lines.length ? lines.join('\n') : null;
  }

  /**
   * Адрес страницы релиза в корпусе. В промпт идёт рядом с секцией песни: без
   * него модель ссылается на страницу с выдуманным слагом.
   */
  getSongPage(partNum: number): string | null {
    this.loadKnowledgeBase();

    return this.songPages.get(partNum) ?? null;
  }

  /**
   * Возвращает фразы из конкретной части в диапазоне времени.
   */
  getPhrasesInRange(partNum: number, fromTime: string, toTime: string): KnowledgePhrase[] {
    this.loadKnowledgeBase();

    const part = this.parts.get(partNum);
    if (!part) return [];

    const fromSec = this.timeToSeconds(fromTime);
    const toSec = this.timeToSeconds(toTime);

    return part.phrases.filter(p => {
      const startSec = this.timeToSeconds(p.start);
      const endSec = this.timeToSeconds(p.end);
      return endSec >= fromSec && startSec <= toSec;
    });
  }

  /**
   * Возвращает список всех частей с описаниями.
   */
  getAllParts(): Array<{ partNum: number; description: string; chapterCount: number; sections?: Array<{ slug: string; title: string }> }> {
    this.loadKnowledgeBase();

    return Array.from(this.parts.values()).map(p => ({
      partNum: p.partNum,
      description: p.description,
      chapterCount: p.chapters.length,
      sections: p.sections,
    }));
  }

  /**
   * Короткие описания сущностей страницы (разделов документа). Первый абзац
   * раздела - это строка **Description:** из файла корпуса. Чат берёт их для
   * списка проектов в системном промпте, чтобы описания шли из корпуса, а не
   * выдумывались слабой моделью по одним названиям.
   */
  getSectionSummaries(partNum: number, limit = 140): Array<{ slug: string; title: string; summary: string }> {
    this.loadKnowledgeBase();

    const part = this.parts.get(partNum);

    if (!part) {
      return [];
    }

    const firstBySection = new Map<string, string>();

    for (const phrase of part.phrases) {
      if (phrase.section && !firstBySection.has(phrase.section)) {
        firstBySection.set(phrase.section, phrase.text);
      }
    }

    return (part.sections || []).map((section) => ({
      slug: section.slug,
      title: (section.title || section.slug).trim(),
      summary: (firstBySection.get(section.slug) || '').replace(/\s+/g, ' ').trim().slice(0, limit),
    }));
  }

    /**
   * Конвертирует "MM:SS" или "HH:MM:SS" в секунды
   */
  public timeToSeconds(time: string): number {
    const parts = time.split(':').map(Number);
    if (parts.length === 2) {
      return parts[0] * 60 + parts[1];
    }
    if (parts.length === 3) {
      return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    return 0;
  }
}
