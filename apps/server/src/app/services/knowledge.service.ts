import { Injectable, Logger } from '@nestjs/common';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { appFolder } from '../../environments/environment';

export interface KnowledgePhrase {
  start: string; // "MM:SS" или "HH:MM:SS"
  end: string;
  text: string;
  partNum: number;
  source: 'video' | 'resume' | 'project' | 'index' | 'music' | 'contact'; // Источник знаний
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
  source: 'video' | 'resume' | 'project' | 'index' | 'music' | 'contact';
  /** Сущности страницы: по ним вопрос уходит в нужный раздел, а не в меню сайта */
  sections?: Array<{ slug: string; title: string }>;
}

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

  /** Фразы корпуса одним списком, уже в нижнем регистре - обход при поиске */
  private index: Array<{ partNum: number; time: string; text: string; lower: string; order: number; section?: string }> = [];

  /**
   * Текст каждого документа одной строкой: на нём меряется, в скольких документах
   * встречается слово запроса. Частотность считается подстрокой, как и само
   * совпадение, иначе «навык» оказался бы словом, которого в корпусе нет.
   */
  private docTexts: Array<{ lower: string }> = [];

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
    return term.length >= 6 ? term.slice(0, term.length - 2) : term;
  }

  /**
   * Уникальные основы слов строки. Русские слова берутся от четырёх символов,
   * латинские термины - от трёх: «mcp», «e2e», «srt» - это точные названия из
   * корпуса, а трёхбуквенные «год», «лет», «как» подстрокой влезают в «город»,
   * «миллиметр», «никак», и ответ на таком совпадении выглядит галлюцинацией.
   */
  private terms(value: string): string[] {
    return [...new Set(
      value
        .toLowerCase()
        .split(/[^a-zа-яё0-9]+/i)
        .map((word) => this.stem(word))
        .filter((word) => (/^[a-z0-9]+$/.test(word) ? word.length > 2 : word.length > 3)),
    )];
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

        best.set(key, {
          partNum: phrase.partNum,
          time: phrase.time,
          text: phrase.text,
          score: Math.max(matched, prev?.score || 0),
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
