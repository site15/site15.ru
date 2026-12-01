import { NextFunction, Request, Response } from 'express';
import { existsSync } from 'fs';
import { extname, join } from 'path';

/**
 * Clean-URL для статического лендинга в dist/apps/client: /music/bez-da-bar и
 * /music/bez-da-bar/ отдают содержимое bez-da-bar.html.
 *
 * Без него express.static из ServeStaticModule перехватывает запрос раньше:
 * music/bez-da-bar — это существующая папка обложек, поэтому путь без расширения
 * уводится в 301 на слэш, а путь со слэшем — в SPA-fallback (index.html главной)
 * вместо страницы сингла. Middleware подключается в preListen (main.ts) до
 * инициализации статики и делает одно: если рядом с путём лежит <path>.html,
 * переписать req.url на него. Файлы с расширением, /api и /swagger не трогает —
 * остальное поведение (SPA-fallback, раздача папок обложек) сохраняется.
 */
export function landingCleanUrlMiddleware(clientPath: string) {
  const cache = new Map<string, boolean>();

  const hasHtmlSibling = (path: string): boolean => {
    const cached = cache.get(path);
    if (cached !== undefined) {
      return cached;
    }
    const exists = existsSync(join(clientPath, `${path}.html`));
    if (cache.size < 1000) {
      cache.set(path, exists);
    }
    return exists;
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return next();
    }
    let path = req.path;
    if (path.length > 1 && path.endsWith('/')) {
      path = path.slice(0, -1);
    }
    if (path === '/' || extname(path) || path.startsWith('/api') || path.startsWith('/swagger')) {
      return next();
    }
    if (!hasHtmlSibling(path)) {
      return next();
    }
    const searchIndex = req.url.indexOf('?');
    req.url = `${path}.html${searchIndex === -1 ? '' : req.url.slice(searchIndex)}`;
    return next();
  };
}
