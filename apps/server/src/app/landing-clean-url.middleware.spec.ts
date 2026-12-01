import { Request, Response } from 'express';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { landingCleanUrlMiddleware } from './landing-clean-url.middleware';

describe('landingCleanUrlMiddleware', () => {
  let clientPath: string;
  let middleware: ReturnType<typeof landingCleanUrlMiddleware>;

  beforeAll(() => {
    // Мини-копия структуры лендинга: папка обложек существует рядом с одноимённой страницей
    clientPath = join(tmpdir(), `site15-clean-url-${Date.now()}`);
    mkdirSync(join(clientPath, 'music/bez-da-bar'), { recursive: true });
    mkdirSync(join(clientPath, 'music/artists'), { recursive: true });
    mkdirSync(join(clientPath, 'videos'), { recursive: true });
    mkdirSync(join(clientPath, 'api/landing'), { recursive: true });
    writeFileSync(join(clientPath, 'index.html'), '');
    writeFileSync(join(clientPath, 'music/bez-da-bar.html'), '');
    writeFileSync(join(clientPath, 'music/bez-da-bar/cover.jpg'), '');
    writeFileSync(join(clientPath, 'music/artists/qanatsiz.html'), '');
    writeFileSync(join(clientPath, 'videos/part-7.html'), '');
    writeFileSync(join(clientPath, 'api/landing/albums.html'), '');
    middleware = landingCleanUrlMiddleware(clientPath);
  });

  afterAll(() => rmSync(clientPath, { recursive: true, force: true }));

  const run = (method: string, path: string, url = path) => {
    const req = { method, url, path } as unknown as Request;
    const next = jest.fn();
    middleware(req, {} as Response, next);
    return { nextCalled: next.mock.calls.length > 0, url: req.url, rewritten: req.url !== url };
  };

  it('переписывает путь без расширения на .html, хотя рядом существует папка обложек', () => {
    const result = run('GET', '/music/bez-da-bar');
    expect(result.rewritten).toBe(true);
    expect(result.url).toBe('/music/bez-da-bar.html');
    expect(result.nextCalled).toBe(true);
  });

  it('переписывает путь со слэшем на конце', () => {
    const result = run('GET', '/music/bez-da-bar/');
    expect(result.url).toBe('/music/bez-da-bar.html');
  });

  it('сохраняет query при переписывании', () => {
    const result = run('GET', '/music/bez-da-bar', '/music/bez-da-bar?share=1');
    expect(result.url).toBe('/music/bez-da-bar.html?share=1');
  });

  it('переписывает вложенный путь (страница группы)', () => {
    const result = run('GET', '/music/artists/qanatsiz');
    expect(result.url).toBe('/music/artists/qanatsiz.html');
  });

  it('не трогает путь с расширением', () => {
    const result = run('GET', '/music/bez-da-bar.html');
    expect(result.rewritten).toBe(false);
    expect(result.url).toBe('/music/bez-da-bar.html');
    expect(result.nextCalled).toBe(true);
  });

  it('не трогает /api, даже если файл с таким именем существует в clientPath', () => {
    expect(existsSync(join(clientPath, 'api/landing/albums.html'))).toBe(true);
    const result = run('GET', '/api/landing/albums');
    expect(result.rewritten).toBe(false);
    expect(result.nextCalled).toBe(true);
  });

  it('не трогает корень', () => {
    const result = run('GET', '/');
    expect(result.rewritten).toBe(false);
    expect(result.nextCalled).toBe(true);
  });

  it('не переписывает путь без существующего .html (SPA-fallback сохраняется)', () => {
    const result = run('GET', '/music/no-such-page');
    expect(result.rewritten).toBe(false);
    expect(result.url).toBe('/music/no-such-page');
    expect(result.nextCalled).toBe(true);
  });

  it('не переписывает путь с выходом за корень', () => {
    const result = run('GET', '/../etc/passwd');
    expect(result.rewritten).toBe(false);
    expect(result.nextCalled).toBe(true);
  });

  it('не трогает не-GET/HEAD методы', () => {
    const result = run('POST', '/music/bez-da-bar');
    expect(result.rewritten).toBe(false);
    expect(result.url).toBe('/music/bez-da-bar');
    expect(result.nextCalled).toBe(true);
  });

  it('HEAD переписывает так же, как GET', () => {
    const result = run('HEAD', '/music/bez-da-bar');
    expect(result.url).toBe('/music/bez-da-bar.html');
  });
});
