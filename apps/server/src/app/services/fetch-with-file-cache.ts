/* eslint-disable @typescript-eslint/no-explicit-any */
import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { globalPrismaClient } from './global';
import { globalAppEnvironments } from './global';
import { maskSecrets } from './secrets-mask';

/**
 * ===== НАСТРОЙКИ =====
 */
const CACHE_TTL_MS = 1000 * 60 * 60 * 24; // 1 день

/**
 * Чтение кэша
 */
async function readCache(filePath: string) {
  try {
    const cached = await globalPrismaClient.metricsDynamicCache.findFirst({
      where: { url: filePath },
    });

    if (cached && Date.now() > +cached.createdAt + CACHE_TTL_MS) {
      return null;
    }

    // Раньше в кэш попадали и ошибки (403/404/5xx): отдавать их как валидный
    // ответ — значит снова получить 0 в метриках, поэтому считаем промахом.
    const status = +((cached as any)?.status ?? 0);
    if (cached && (status < 200 || status >= 300)) {
      return null;
    }

    return cached;
  } catch {
    return null;
  }
}

/**
 * Запись кэша
 */
async function writeCache(
  filePath: string,
  data: {
    status: number;
    headers: any;
    body: any;
  },
) {
  await globalPrismaClient.metricsDynamicCache.upsert({
    create: {
      url: filePath,
      body: data.body,
      headers: data.headers,
      status: String(data.status),
    },
    update: {
      body: data.body,
      headers: data.headers,
      status: String(data.status),
    },
    where: { url: filePath },
  });
}

/**
 * ===== HELPER FUNCTIONS =====
 */

/**
 * Get proxy agent if proxy is configured.
 *
 * Тип агента выбирается по схеме ЦЕЛЕВОГО url, а не прокси. HttpsProxyAgent
 * работает и с `http://`, и с `https://` прокси: он шлёт `CONNECT host:port`
 * и поднимает TLS уже внутри туннеля до цели. HttpProxyAgent на https-цели
 * отправляет абсолютную форму `GET http://host:443/…`, которую живые прокси
 * рвут без ответа (ECONNRESET); для plain-http цели наоборот нужен абсолютный
 * forward, а не CONNECT. Проверено на реальном прокси: CONNECT -> 200,
 * absolute-form -> socket hang up.
 */
function getProxyAgent(
  targetUrl: string,
): HttpProxyAgent<string> | HttpsProxyAgent<string> | SocksProxyAgent | undefined {
  const proxyUrl = globalAppEnvironments?.httpProxyUrl;
  if (!proxyUrl) {
    return undefined;
  }
  if (!/^(https?|socks\d?):\/\//i.test(proxyUrl)) {
    console.warn(`SITE_15_HTTP_PROXY_URL has unsupported scheme, proxy is ignored: ${maskSecrets(proxyUrl)}`);
    return undefined;
  }
  if (/^socks\d?:\/\//i.test(proxyUrl)) {
    return new SocksProxyAgent(proxyUrl);
  }
  if (/^https:\/\//i.test(targetUrl)) {
    return new HttpsProxyAgent(proxyUrl);
  }
  return new HttpProxyAgent(proxyUrl);
}

/**
 * Создание axios config с прокси
 *
 * `proxy: false` в options — явный отказ от прокси (то же значение понимает
 * сам axios). Нужно для площадок, которые доступны напрямую: после включения
 * SITE_15_HTTP_PROXY_URL они уехали бы на зарубежный IP и рискули бы отдать
 * 403/троттлинг вместо данных.
 */
function withProxyConfig(options?: AxiosRequestConfig): AxiosRequestConfig {
  if (options?.proxy === false) {
    return { ...options };
  }

  const agent = getProxyAgent(options?.url ?? '');

  return {
    ...options,
    ...(agent
      ? {
          httpAgent: agent,
          httpsAgent: agent,
        }
      : {}),
  };
}

/**
 * ===== AXIOS WRAPPER =====
 */
export const customFetch = async function cachedFetch(
  url: string,
  options?: AxiosRequestConfig,
  skipCache?: boolean,
): Promise<Response> {
  const method = (options?.method || 'GET').toUpperCase();

  const axiosConfig: AxiosRequestConfig = withProxyConfig({
    url,
    method: method as any,
    responseType: 'text', // важно: аналог response.text()
    validateStatus: () => true, // не бросаем на 4xx/5xx
    timeout: 30000, // дефолтный таймаут 30с, если не указан явно
    ...options,
  });

  // Кэшируем только GET
  if (method === 'GET' && !skipCache) {
    const cached = await readCache(url);

    if (cached) {
      return new Response(cached.body, {
        status: +(cached.status || 0),
        headers: cached.headers as any,
      });
    }
  }

  const response: AxiosResponse<string> = await axios(axiosConfig);

  // В кэш кладём только успешные ответы. Ответы 403/429/5xx (rate-limit
  // площадки, временный сбой) жили бы в кэше сутки и воспроизводили ошибку на
  // каждом цикле синхронизации: парсеры делают из тела ошибки 0, и в метрики
  // вместе с настоящими значениями ложатся обнуления и ложные падения.
  if (method === 'GET' && !skipCache && response.status >= 200 && response.status < 400) {
    await writeCache(url, {
      status: response.status,
      headers: response.headers,
      body: response.data,
    });
  }

  return new Response(response.data, {
    status: response.status,
    headers: response.headers as any,
  });
};

/**
 * Запрос через прокси с падением на прямое соединение.
 *
 * Прокси нужен там, где хост недостижим из сети сервера, но он внешний и лежит
 * целиком: таймаут CONNECT висит на 30 с и уносит ответ чата или эскалации,
 * хотя тот же запрос напрямую проходит за сотню миллисекунд. customFetch
 * бросает только сетевые ошибки (validateStatus пропускает 4xx/5xx), поэтому
 * любое исключение считаем отказом транспорта и пробуем без агента.
 *
 * Для POST это потенциальный дубль (запрос мог уйти и потеряться на ответе),
 * поэтому приём оправдан там, где повтор дешевле молчаливого mock-ответа.
 */
export const customFetchWithDirectFallback = async function cachedFetchWithDirectFallback(
  url: string,
  options?: AxiosRequestConfig,
  skipCache?: boolean,
): Promise<Response> {
  const proxyUrl = globalAppEnvironments?.httpProxyUrl;

  try {
    return await customFetch(url, options, skipCache);
  } catch (error) {
    if (!proxyUrl || options?.proxy === false) {
      throw error;
    }

    const reason = error instanceof Error ? error.message : String(error);
    // URL целиком masked: адрес Bot API несёт токен в пути, и в логе он лишний
    console.warn(`Proxy ${maskSecrets(proxyUrl)} failed for ${maskSecrets(url)} (${reason}), retrying without proxy`);

    return customFetch(url, { ...(options || {}), proxy: false }, skipCache);
  }
};

/**
 * Запрос напрямую с падением на прокси - обратный порядок к
 * customFetchWithDirectFallback. Для Bot API: прямой выход на api.telegram.org
 * из продающей сети отрезан, но отказ приходит мгновенно (~0.3 с), поэтому
 * прямой путь остаётся первым, а прокси подхватывает сетевой отказ.
 *
 * Двойной отправки здесь нет: запасной ход стартует только после сетевого
 * сбоя первой попытки, а не параллельно с ней.
 */
export const customFetchProxyFirst = async function cachedFetchProxyFirst(
  url: string,
  options?: AxiosRequestConfig,
  skipCache?: boolean,
): Promise<Response> {
  try {
    return await customFetch(url, { ...(options || {}), proxy: false }, skipCache);
  } catch (error) {
    const proxyUrl = globalAppEnvironments?.httpProxyUrl;

    if (!proxyUrl) {
      throw error;
    }

    // URL целиком masked: адрес Bot API несёт токен в пути, и в логе он лишний
    console.warn(`Direct connection failed for ${maskSecrets(url)} (${describeError(error)}), retrying via proxy`);

    // proxy принудительно снимаем: запасной ход имеет смысл, даже если вызывающий
    // код передаст proxy: false
    return customFetch(url, { ...(options || {}), proxy: undefined }, skipCache);
  }
};

/**
 * Текст ошибки для логов. У части сетевых сбоев message пустая (TLS-сброс,
 * AggregateError), и строка лога заканчивалась двоеточием без причины: без кода
 * ошибки и вложенных причин такой сбой неопознать.
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }

  const parts: string[] = [];

  if (error.message) {
    parts.push(error.message);
  }

  const code = (error as NodeJS.ErrnoException).code;

  if (code) {
    parts.push(String(code));
  }

  // AggregateError (несколько адресов хоста) несёт причины внутри
  const nested = (error as { errors?: unknown[] }).errors;

  if (Array.isArray(nested) && nested.length) {
    parts.push(...nested.map(describeError));
  }

  if (error.cause) {
    parts.push(describeError(error.cause));
  }

  return parts.length ? parts.join(' | ') : error.name;
}
