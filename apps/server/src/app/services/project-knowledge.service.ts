import { Injectable, Logger } from '@nestjs/common';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { rootFolder } from '../../environments/environment';

export interface ProjectDoc {
  name: string;
  title: string;
  text: string;
}

/**
 * Знания о самом проекте site15.ru: README, правила кода (QODER_RULES*) и
 * документация в docs/. Загружаются один раз и живут в памяти, как корпус
 * KnowledgeService, но это другой источник: не расшифровки видео и страницы
 * сайта, а материалы репозитория, из которого работает чат.
 *
 * В образ файлы попадают через asset-glob "*.md" сборки server и COPY в
 * .docker/server.Dockerfile, но загрузка всё равно мягкая: без документов чат
 * просто отвечает без знаний о проекте (warnOnce).
 */
@Injectable()
export class ProjectKnowledgeService {
  private readonly logger = new Logger(ProjectKnowledgeService.name);
  private docs: ProjectDoc[] = [];
  private loaded = false;
  private warnedAboutLoadFailure = false;

  /** Файлы в корне монорепо: имя -> заголовок документа */
  private static readonly ROOT_DOCS: Array<{ name: string; title: string }> = [
    { name: 'README.md', title: 'README' },
    { name: 'QODER_RULES.md', title: 'Правила разработки (QODER_RULES)' },
    { name: 'QODER_RULES_RU.md', title: 'Правила разработки (RU)' },
    { name: 'QODER_RULES_BY_CODE.md', title: 'Правила разработки по коду' },
    { name: 'QODER_RULES_BY_CODE_RU.md', title: 'Правила разработки по коду (RU)' },
    { name: 'PATTERNS_DISCUSSED.md', title: 'Обсуждённые паттерны' },
    { name: 'PATTERNS_DISCUSSED_EN.md', title: 'Обсуждённые паттерны (EN)' },
    { name: 'NEW_PROJECT_CREATION_GUIDE.md', title: 'Гид создания нового проекта' },
  ];

  /** Документы в docs/: заголовок берём из первой строки файла */
  private static readonly DOC_FILES = [
    'docs/HEALTH_CHECK_DOCUMENTATION.md',
    'docs/chat-capabilities.md',
    'docs/patterns/correct-code-insertions.md',
  ];

  /** Потолок на документ в промпте: правила длинные, а бюджет хода ограничен */
  private static readonly MAX_DOC_CHARS = 4000;

  private resolveRepoRoot(): string | null {
    // rootFolder вычисляется в environments: исходники и dist. Корень репы
    // нужен, потому что документы лежат рядом с apps/ и packages/, а не внутри apps/server
    return existsSync(join(rootFolder, 'README.md')) ? rootFolder : null;
  }

  private loadDocs(): void {
    if (this.loaded) return;

    const repoRoot = this.resolveRepoRoot();

    if (!repoRoot) {
      this.warnOnce('Корень репозитория не найден, знания о проекте недоступны');
      return;
    }

    try {
      const docs: ProjectDoc[] = [];

      for (const { name, title } of ProjectKnowledgeService.ROOT_DOCS) {
        const path = join(repoRoot, name);

        if (existsSync(path)) {
          docs.push({ name: title, title, text: this.clip(readFileSync(path, 'utf-8')) });
        }
      }

      for (const relative of ProjectKnowledgeService.DOC_FILES) {
        const path = join(repoRoot, relative);

        if (existsSync(path)) {
          const text = readFileSync(path, 'utf-8');
          const firstHeading = text.split('\n').find((line) => line.startsWith('# '));
          docs.push({
            name: relative.replace(/^docs\//, '').replace(/\.md$/, ''),
            title: (firstHeading || relative).replace(/^#\s*/, '').trim(),
            text: this.clip(text),
          });
        }
      }

      this.docs = docs;
      this.loaded = true;
      this.warnedAboutLoadFailure = false;
      this.logger.log(`Project knowledge loaded: ${docs.length} documents`);
    } catch (error) {
      this.warnOnce(`Failed to load project knowledge from ${repoRoot}:`, error);
    }
  }

  private warnOnce(message: string, error?: unknown): void {
    if (this.warnedAboutLoadFailure) return;
    this.warnedAboutLoadFailure = true;
    this.logger.error(error ? `${message}: ${error instanceof Error ? error.message : String(error)}` : message);
  }

  private clip(text: string): string {
    return text.length > ProjectKnowledgeService.MAX_DOC_CHARS ? `${text.slice(0, ProjectKnowledgeService.MAX_DOC_CHARS)}\n…` : text;
  }

  /** Все документы знаний о проекте: идут в системный промпт хода */
  getAllDocs(): ProjectDoc[] {
    this.loadDocs();

    return this.docs;
  }

  /**
   * Короткий список документов для промпта анализа: модель должна видеть, что
   * про проект есть отдельный источник, и уметь решить искать ли по нему.
   */
  getDocsList(): string {
    this.loadDocs();

    return this.docs.map((doc) => doc.title).join(', ') || 'нет';
  }
}
