/**
 * Chat Widget - агентный чат по сайту и видео-блогу
 * Self-injecting widget с поддержкой стриминга и показом шагов поиска
 */

(function() {
  'use strict';

  const WIDGET_ID = 'chat-widget';
  const API_BASE = window.location.href.includes('localhost')
    ? 'http://localhost:3000/api'
    : 'https://site15.ru/api';

  // Ключи localStorage: visitor живёт между сессиями браузера и является
  // единственным доказательством, что диалог просит тот же человек.
  const VISITOR_KEY = 'chatVisitorId';
  const SESSION_KEY = 'chatSessionId';
  const FULLSCREEN_KEY = 'chatFullscreen';
  // Личный режим переживает перезагрузку: посетитель договорился с человеком и
  // не должен терять договорённость из-за F5
  const PERSONAL_KEY = 'chatPersonalMode';
  const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

  // Ответ приходит асинхронно: вопрос уходит в очередь, а клиент догоняет его
  // через chat/history. Серверный лимит одного хода — 180 с, отсюда запас.
  // Если клиент сдастся раньше, ответ не теряется: он допишется в БД и
  // появится при следующем открытии окна.
  const POLL_INTERVAL_MS = 1500;
  const POLL_TIMEOUT_MS = 300000;

  // Эскалация уходит оператору фоном: клиент дожидается итога своим опросом,
  // с запасом поверх двух серверных попыток по 10 с
  const ESCALATION_POLL_MS = 1200;
  const ESCALATION_TIMEOUT_MS = 45000;

  // Редкий опрос открытого окна: человек может ответить через час, и на этом
  // интервале он заметит ответ, не перезагружая страницу
  const REPLY_POLL_MS = 20000;

  // Состояние
  let isOpen = false;
  let messages = [];
  let isProcessing = false;
  let isFullscreen = false;
  // Ставится кнопкой «сброс»: без него сервер вернул бы последнюю сессию
  let forceNewSession = false;
  let pollTimer = null;
  let pendingQuestionId = null;
  let pendingQuestionText = '';
  // Ответ человека приходит не сразу и не из очереди этого вопроса: пока окно
  // открыто, периодически досматриваем историю
  let replyTimer = null;
  let lastSeenMessageId = null;
  // Личный режим: сообщения идут Ильшату, ассистент их не обрабатывает
  let personalMode = false;
  // Многострочный ввод: то же поле разворачивается в пять строк
  let multilineMode = false;
  // В разговоре появился человек: ответ не найден, реплика ушла лично или её
  // уже писал Ильшат. Только в этом случае под полем ввода нужна галка
  // «отправить лично», а под ответом - кнопка эскалации
  let personInChat = false;
  // Ожидаем ответ именно в личном режиме: он приходит репликой оператора, а не
  // ответом модели, и искать его надо по другому фильтру
  let pendingDirect = false;
  let pendingEscalationId = null;
  let pendingDeliveryChecked = false;

  // Ключ последней вручную выбранной площадки. Выбор «смотрю Rutube» относится к
  // посетителю, а не к одному ролику, поэтому следующий клип в чате стартует уже
  // на выбранной площадке. Ручной выбор конкретного ролика лежит в общем с
  // секцией «Видео» ключе «site15:video:<youtubeId>».
  const PROVIDER_PREF_KEY = 'site15:video-provider';
  // Плееры по id ответа: таймкод из текста должен переключать клип под этим же
  // ответом, а не под первым попавшимся в ленте
  const videoCards = new Map();
  let answerSeq = 0;
  // Площадки частей серии (номер части -> ids) из /landing/videos: нужны, чтобы
  // «Часть 7, 12:34» в тексте запускало плеер даже когда кадр не приложен
  let videoParts = null;
  let videoPartsLoading = null;
  const MULTILINE_ROWS = 5;
  // Лента держит низ только пока читатель сам у низа: клик по чипу площадки,
  // кнопке деталей или frame не должен швырять его из середины разговора вниз
  let stickToBottom = true;
  const NEAR_BOTTOM_PX = 80;

  function isChatAtBottom() {
    const el = document.getElementById('chat-messages');

    return !el || el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;
  }

  /** Прокручивает ленту вниз, если читатель и так смотрел в её конец */
  function scrollChatToBottom(force) {
    const el = document.getElementById('chat-messages');

    if (!el) return;

    if (force) stickToBottom = true;

    if (stickToBottom) el.scrollTop = el.scrollHeight;
  }

  // Создаём DOM виджета
  function createWidget() {
    if (document.getElementById(WIDGET_ID)) return;

    // В полноэкранном режиме на десктопе пузыри сообщений растягиваются минимум
    // на половину ленты: иначе текст прижимается к краю, а середина пустует.
    // Медиа-блоки (плееры видео и музыки) живут вне .chat-msg-bubble и не меняются
    const style = document.createElement('style');
    style.textContent = `
      @media (min-width: 768px) {
        #chat-panel.chat-fullscreen .chat-msg-bubble {
          /* 50% ленты плюс половина её p-4: пузырь не меньше половины панели */
          min-width: calc(50% + 16px);
          max-width: 80%;
        }
      }
    `;
    document.head.appendChild(style);

    personalMode = storeGet(PERSONAL_KEY) === '1';

    const widget = document.createElement('div');
    widget.id = WIDGET_ID;
    widget.innerHTML = `
      <!-- Кнопка открытия -->
      <button id="chat-open-btn" class="fixed bottom-6 right-6 w-14 h-14 bg-[#ffeb3b] border-2 border-black rounded-none shadow-[4px_4px_0px_0px_rgba(0,0,0,1)] hover:shadow-none hover:translate-x-[2px] hover:translate-y-[2px] transition-all z-50 flex items-center justify-center">
        <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
        </svg>
      </button>

      <!-- Модальное окно чата -->
      <div id="chat-modal" class="hidden fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
        <div id="chat-panel" class="bg-white border-2 border-black w-full max-w-2xl max-h-[80vh] flex flex-col shadow-[8px_8px_0px_0px_rgba(0,0,0,1)]">
          <!-- Заголовок -->
          <div class="bg-[#0a0a0a] text-white p-4 flex items-center justify-between">
            <div class="flex items-center gap-2">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
              </svg>
              <span class="font-bold">Спроси у Ильшата</span>
            </div>
            <div class="flex items-center gap-3">
              <button id="chat-reset-btn" class="text-xs font-mono opacity-70 hover:opacity-100 hover:text-[#ff7eb6]" title="Новый чат">сброс</button>
              <button id="chat-fullscreen-btn" class="hover:text-[#ff7eb6]" title="Во весь экран">
                <svg class="chat-icon-expand" xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M8 3H5a2 2 0 0 0-2 2v3"></path>
                  <path d="M16 3h3a2 2 0 0 1 2 2v3"></path>
                  <path d="M8 21H5a2 2 0 0 1-2-2v-3"></path>
                  <path d="M16 21h3a2 2 0 0 0 2-2v-3"></path>
                </svg>
                <svg class="chat-icon-compress hidden" xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M3 8h3a2 2 0 0 0 2-2V3"></path>
                  <path d="M21 8h-3a2 2 0 0 1-2-2V3"></path>
                  <path d="M3 16h3a2 2 0 0 1 2 2v3"></path>
                  <path d="M21 16h-3a2 2 0 0 0-2 2v3"></path>
                </svg>
              </button>
              <button id="chat-close-btn" class="hover:text-[#ff7eb6]">
                <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <line x1="18" y1="6" x2="6" y2="18"></line>
                  <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
              </button>
            </div>
          </div>

          <!-- Сообщения -->
          <div id="chat-messages" class="flex-1 overflow-y-auto p-4 bg-gray-50">
            <div class="mb-4"><div class="chat-msg-bubble bg-[#82caff] text-black p-3 rounded-lg inline-block max-w-xs" style="border: 3px solid #0a0a0a;">
              <p class="font-mono text-sm">Привет! 👋</p>
              <p class="font-mono text-sm">Я ваш ассистент по сайту site15.ru</p>
              <p class="font-mono text-sm">Чем могу помочь?</p>
            </div></div>
          </div>

          <!-- Ожидание: вопрос уже в очереди, ответ допишется фоном -->
          <div
            id="chat-wait"
            class="hidden px-4 py-2 text-xs text-gray-600 font-mono italic bg-gray-50 border-t border-gray-200"
          >
            Ассистент печатает…
          </div>

          <!-- Инпут -->
          <div class="p-4 border-t-2 border-black bg-white">
            <div class="flex items-start gap-2">
              <textarea
                id="chat-input"
                rows="1"
                placeholder="Напиши вопрос..."
                class="flex-1 px-3 py-2 border-2 border-black font-mono text-sm leading-snug resize-none focus:outline-none focus:ring-2 focus:ring-[#ffeb3b]"
              ></textarea>
              <button
                id="chat-send-btn"
                class="px-4 py-2 bg-[#7afc50] border-2 border-black font-bold hover:bg-[#ffeb3b] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                →
              </button>
            </div>
            <div class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono uppercase tracking-wide">
              <label
                id="chat-personal-wrap"
                style="display: none"
                title="Пока включено, сообщения уходят Ильшату, а ассистент их не обрабатывает"
                class="flex cursor-pointer select-none items-center gap-2"
              >
                <input type="checkbox" id="chat-personal-toggle" />
                <span>Отправить лично</span>
              </label>
              <label
                title="Пять строк: передать ошибку или кусок текста, а не одну фразу. Enter переводит строку, отправляет Ctrl/⌘+Enter"
                class="flex cursor-pointer select-none items-center gap-2"
              >
                <input type="checkbox" id="chat-multiline-toggle" />
                <span>Несколько строк</span>
              </label>
            </div>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(widget);

    makeRoomForWidget();

    // Обработчики
    document.getElementById('chat-open-btn').addEventListener('click', openChat);
    document.getElementById('chat-close-btn').addEventListener('click', closeChat);
    document.getElementById('chat-reset-btn').addEventListener('click', resetChat);
    document.getElementById('chat-fullscreen-btn').addEventListener('click', toggleFullscreen);
    document.getElementById('chat-send-btn').addEventListener('click', sendMessage);
    document.getElementById('chat-input').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      // В многострочном режиме Enter остаётся переводом строки: иначе нельзя
      // написать два предложения, не отправив половину
      if (multilineMode && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      sendMessage();
    });

    const personalBox = document.getElementById('chat-personal-toggle');

    personalBox.checked = personalMode;
    // Режим мог остаться включённым с прошлой страницы: галка обязана быть
    // видна, иначе её нечем выключить
    refreshPersonalToggle();
    personalBox.addEventListener('change', () => setPersonalMode(personalBox.checked));

    document.getElementById('chat-multiline-toggle').addEventListener('change', (e) => {
      setMultilineMode(e.target.checked);
    });

    // Закрытие по клику вне модалки
    document.getElementById('chat-modal').addEventListener('click', (e) => {
      if (e.target.id === 'chat-modal') closeChat();
    });

    // Esc сначала сворачивает полноэкранное окно и только потом закрывает чат
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !isOpen) return;
      if (isFullscreen) setFullscreen(false);
      else closeChat();
    });

    // Вызвать чат можно не только из плавающей кнопки: в блоке «Связь» на главной
    // стоит своя. Делегирование по документу, чтобы страница ставила кнопку без
    // обращения к внутренностям виджета
    document.addEventListener('click', (e) => {
      const trigger = e.target && e.target.closest ? e.target.closest('[data-chat-open]') : null;

      if (trigger) openChat();
    });

    // Клик по временной метке в тексте ответа. Метки вставляются HTML-строкой,
    // поэтому обработчик вешаем делегированием на ленту сообщений
    document.getElementById('chat-messages').addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-tc]') : null;

      if (!btn) return;

      const card = videoCards.get(Number(btn.dataset.tcAnswer));

      if (card) card.jumpTo(Number(btn.dataset.tc));
    });

    // Запоминаем, смотрит ли человек в конец ленты: прокрутку включаем только
    // для него, а не для каждого добавленного блока
    document.getElementById('chat-messages').addEventListener('scroll', () => {
      stickToBottom = isChatAtBottom();
    });

    if (storeGet(FULLSCREEN_KEY) === '1') setFullscreen(true);

    restoreHistory();
  }

  /**
   * Разворот окна во весь экран.
   *
   * Классы снимаются и ставятся парами (max-w-2xl/max-w-none, max-h-[80vh]/
   * h-full), иначе остаточный лимит ширины продолжил бы резать панель.
   * Позиция прокрутки сохраняется: иначе при переключении список улетает
   * вверх и последний ответ пропадает из вида.
   */
  function setFullscreen(on) {
    isFullscreen = !!on;

    const modal = document.getElementById('chat-modal');
    const panel = document.getElementById('chat-panel');

    if (!modal || !panel) return;

    const box = document.getElementById('chat-messages');
    const keepTop = box ? box.scrollTop : 0;

    modal.classList.toggle('p-0', isFullscreen);
    modal.classList.toggle('p-4', !isFullscreen);
    panel.classList.toggle('max-w-2xl', !isFullscreen);
    panel.classList.toggle('max-h-[80vh]', !isFullscreen);
    panel.classList.toggle('max-w-none', isFullscreen);
    panel.classList.toggle('h-full', isFullscreen);
    panel.classList.toggle('chat-fullscreen', isFullscreen);
    panel.classList.toggle('shadow-[8px_8px_0px_0px_rgba(0,0,0,1)]', !isFullscreen);

    const expand = document.querySelector('#chat-fullscreen-btn .chat-icon-expand');
    const compress = document.querySelector('#chat-fullscreen-btn .chat-icon-compress');
    if (expand) expand.classList.toggle('hidden', isFullscreen);
    if (compress) compress.classList.toggle('hidden', !isFullscreen);
    document.getElementById('chat-fullscreen-btn').title = isFullscreen ? 'Свернуть окно' : 'Во весь экран';

    storeSet(FULLSCREEN_KEY, isFullscreen ? '1' : '0');

    if (box) box.scrollTop = keepTop;
  }

  function toggleFullscreen() {
    setFullscreen(!isFullscreen);
  }

  /**
   * Кнопка «наверх» стоит ровно в том же углу (bottom-6 right-6, те же w-14
   * h-14), поэтому виджет ложился поверх неё и они «дёргались» при скролле.
   * Угол остаётся за чатом — он не прячется никогда, — а «наверх» съезжает
   * левее на свою ширину плюс зазор: right-24 = 96px = 24px отступа + 56px
   * кнопки + 16px зазора. Обе позиции фиксированные, поэтому показ и скрытие
   * «наверх» не сдвигают ничего вокруг.
   */
  function makeRoomForWidget() {
    const up = document.getElementById('scroll-to-top-btn');

    if (!up || !up.classList.contains('right-6') || up.classList.contains('right-24')) {
      return;
    }

    up.classList.remove('right-6');
    up.classList.add('right-24');
  }

  function storeGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      // Приватный режим и sandbox-iframe бросают на первом же обращении
      return null;
    }
  }

  function storeSet(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      /* не на чем хранить — диалог переживёт только эту загрузку страницы */
    }
  }

  function storeRemove(key) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      /* см. storeSet */
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }

    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function getVisitorId() {
    let id = storeGet(VISITOR_KEY);

    if (!id || !ID_RE.test(id)) {
      id = uuid();
      storeSet(VISITOR_KEY, id);
    }

    return id;
  }

  function getSessionId() {
    const id = storeGet(SESSION_KEY);

    return id && ID_RE.test(id) ? id : null;
  }

  /**
   * Достаём прежний диалог с сервера. Отдаём только visitor id: id сессии мог
   * и потеряться (чистка localStorage), тогда сервер вернёт последнюю.
   */
  async function restoreHistory() {
    const sessionId = getSessionId();

    try {
      const data = await fetchHistory();
      if (!data) return;

      if (data.sessionId && data.sessionId !== sessionId) {
        storeSet(SESSION_KEY, data.sessionId);
      }

      const list = Array.isArray(data.messages) ? data.messages : [];
      if (!list.length) return;

      lastSeenMessageId = null;

      // Каталог площадок ждут до отрисовки: метка части становится кнопкой
      // только если известно, где эта часть смотрится
      await loadVideoParts();

      // Пока шёл восстанов, человек мог уже начать разговор: живой вопрос и
      // ответ затёрлись бы старой историей, и диалог выглядел бы сломанным
      if (messages.length || isProcessing || pendingQuestionId) return;

      const messagesDiv = document.getElementById('chat-messages');
      messagesDiv.innerHTML = '';
      messages = [];
      videoCards.clear();

      let resumed = null;
      let lastQuestion = '';
      // Кнопка «написать Ильшату» нужна и после перезагрузки страницы: раньше её
      // ставил только живой поток ответа, и восстановленный диалог оставался без
      // выхода на человека. Ищем с конца и берём последний ответ ассистента:
      // реплика оператора, пришедшая позже, ответ модели не отменяет, а вся
      // история в колонку кнопок не превращается - одна под своим ответом
      let lastAnswerIndex = -1;

      for (let i = list.length - 1; i >= 0; i--) {
        const item = list[i];

        if (item && item.content && item.role !== 'user' && !isOperatorMessage(item.steps)) {
          lastAnswerIndex = i;
          break;
        }
      }

      // Личный режим без реплики человека бессмыслен: если Ильшат в этом диалоге
      // ещё не отвечал, включённый флажок только скрывал бы, что вопрос ушёл
      // ассистенту
      const operatorSeen = list.some((item) => item && isOperatorMessage(item.steps));
      // Посетитель мог уйти от ассистента к человеку и не ответить больше ничего:
      // смотрим не на весь диалог, а на его конец
      const personalTurn = lastTurnWasPersonal(list);

      if (!operatorSeen) {
        setPersonalMode(false);
      }

      // Ответ последнего вопроса, которому не на чем стоять: по нему же решаем,
      // нужен ли под лентой выход на человека
      let lastAnswerUngrounded = false;

      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!item) continue;

        if (item.id) lastSeenMessageId = item.id;

        if (item.role === 'user') {
          if (item.content) {
            addMessage(item.content, 'user', item.createdAt);
            lastQuestion = item.content;
          }

          // Вопрос без ответа: сервер мог перезаписаться, пока окна не было —
          // догоняем его тем же опросом, что и обычный запрос
          if (item.status === 'pending' && item.id) {
            resumed = item;
          } else if (item.status === 'failed') {
            addMessage(item.error || 'Ответ не пришёл. Спроси ещё раз.', 'bot', item.createdAt);
          }

          continue;
        }

        if (item.content) {
          // Ответ уже на экране. Сервер пишет строку ответа и статус вопроса
          // двумя запросами, поэтому перезагрузка могла поймать момент, когда
          // ответ есть, а вопрос ещё 'pending'. Оставить его на догоняющий
          // опрос нельзя: startPolling нарисовал бы тот же ответ вторым блоком.
          if (resumed) {
            resumed = null;
          }

          // Ответ человека из поддержки идёт без шагов поиска, но с подписью,
          // иначе он не отличим от того, что сгенерировала модель
          if (isOperatorMessage(item.steps)) {
            addOperatorReply(item.content, item.createdAt);
            continue;
          }

          const ctx = {
            id: ++answerSeq,
            clips: Array.isArray(item.videoClips) ? item.videoClips : [],
            tracks: Array.isArray(item.musicTracks) ? item.musicTracks : [],
          };

          addMessage(item.content, 'bot', item.createdAt, ctx);

          const escalate = i === lastAnswerIndex && !resumed && !isGroundedAnswer(item.steps, item.sources);

          if (escalate) {
            lastAnswerUngrounded = true;
          }

          // Кадры, релизы и мета возвращаются и при восстановлении диалога: без
          // них ответ после перезагрузки становится голым текстом. Порядок тот
          // же, что у живого ответа: сначала медиа, потом кнопки под ними
          if (ctx.clips.length) {
            addVideoClips(ctx.clips, ctx);
          }

          addMusicPlayers(ctx.tracks);

          const actionsRow = addAnswerActions(lastQuestion, item.content, escalate);

          addAnswerMeta(item.steps, item.sources, ctx, actionsRow);
        }
      }

      // Человек нужен в разговоре, если последняя реплика ушла ему, последний
      // ответ ассистента не оперся на корпус или вопрос остался без ответа
      personInChat =
        personalTurn ||
        lastAnswerUngrounded ||
        (lastAnswerIndex < 0 && !!lastQuestion) ||
        (!!resumed && isDirectMessage(resumed.steps));
      refreshPersonalToggle();

      if (resumed) {
        pendingQuestionId = resumed.id;
        pendingQuestionText = resumed.content || '';
        pendingDirect = isDirectMessage(resumed.steps);
        startPolling();
        return;
      }

      if (lastAnswerIndex < 0 && lastQuestion) {
        // Ответа ассистента в диалоге нет вовсе - вопрос упал в ошибку или его
        // не успели обработать. Выход на человека нужен именно здесь, но вешать
        // его не на что: ставим под ленту
        addEscalationButton(lastQuestion, '');
      }

      addProcessingStep({ type: 'think', description: '💬 Продолжаем предыдущий диалог' });
    } catch (error) {
      console.warn('Chat history restore failed:', error);
    }
  }

  async function fetchHistory() {
    const params = new URLSearchParams({ userId: getVisitorId() });
    const sessionId = getSessionId();

    if (sessionId) params.set('sessionId', sessionId);

    const response = await fetch(`${API_BASE}/landing/chat/history?${params.toString()}`);

    return response.ok ? response.json() : null;
  }

  function openChat() {
    isOpen = true;
    document.getElementById('chat-modal').classList.remove('hidden');
    document.getElementById('chat-input').focus();
    startReplyWatch();

    // Каталог площадок греется только пока окно открыто: метки частей становятся
    // кнопками внутри ответов, а на странице, где чат не открывали, запрос лишний
    loadVideoParts();

    // Если страница открыта с пустой историей, но сессия уже есть — подтянем
    if (!messages.length && getSessionId()) restoreHistory();
  }

  function closeChat() {
    isOpen = false;
    stopReplyWatch();
    document.getElementById('chat-modal').classList.add('hidden');
  }

  /** Ответ оператора помечается шагом type='operator' на стороне сервера */
  function isOperatorMessage(steps) {
    return Array.isArray(steps) && steps.some((step) => step && step.type === 'operator');
  }

  /** Реплика, отправленная в личном режиме, помечается шагом type='direct' */
  function isDirectMessage(steps) {
    return Array.isArray(steps) && steps.some((step) => step && step.type === 'direct');
  }

  function addOperatorReply(text, createdAt) {
    const messagesDiv = document.getElementById('chat-messages');
    const caption = document.createElement('div');

    caption.className = 'mb-1 text-[11px] font-mono uppercase tracking-wide opacity-70';
    caption.textContent = '👤 Ответил Ильшат';
    messagesDiv.appendChild(caption);

    addMessage(text, 'bot', createdAt);

    // Человек ответил - дальше с ним можно говорить напрямую, без ассистента
    personInChat = true;
    refreshPersonalToggle();
  }

  /**
   * Оперся ли ответ на корпус. Пустые источники сами по себе значат и вежливую
   * реплику, где человека звать не за чем, поэтому смотрим только на ход поиска:
   * «подходящих фрагментов нет» или «Использовано: нет» - это тупик ассистента.
   */
  function isGroundedAnswer(steps, sources) {
    const searched =
      Array.isArray(steps) && steps.some((step) => step && step.type === 'search' && typeof step.results === 'number');

    if (!searched) {
      return true;
    }

    return Array.isArray(sources) && sources.length > 0;
  }

  /**
   * Последняя реплика принадлежит человеку: её писал посетитель в личном режиме
   * или отвечал Ильшат. Дальше галка остаётся на виду - следующая реплика
   * пишется тому же адресату.
   */
  function lastTurnWasPersonal(list) {
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];

      if (!item || !item.content) {
        continue;
      }

      return isOperatorMessage(item.steps) || (item.role === 'user' && isDirectMessage(item.steps));
    }

    return false;
  }

  /**
   * Галка «отправить лично» живёт под полем ввода и показывается, когда дальше
   * может ответить только человек. Включённый режим не прячем никогда: снятая
   * галка - единственный способ из него выйти.
   */
  function refreshPersonalToggle() {
    const wrap = document.getElementById('chat-personal-wrap');

    if (wrap) {
      wrap.style.display = personInChat || personalMode ? 'flex' : 'none';
    }
  }

  /**
   * Одна и та же строка ввода: пять строк нужны не всегда, а постоянное поле
   * высотой в пять строк превращает нижнюю часть чата в пустой блок.
   */
  function setMultilineMode(on) {
    multilineMode = !!on;

    const input = document.getElementById('chat-input');

    if (!input) {
      return;
    }

    input.rows = multilineMode ? MULTILINE_ROWS : 1;

    if (multilineMode) {
      input.focus();
    }
  }

  function setPersonalMode(on) {
    personalMode = !!on;

    if (personalMode) {
      storeSet(PERSONAL_KEY, '1');
    } else {
      storeRemove(PERSONAL_KEY);
    }

    const box = document.getElementById('chat-personal-toggle');

    if (box) {
      box.checked = personalMode;
    }

    const input = document.getElementById('chat-input');

    if (input) input.placeholder = personalMode ? 'Написать Ильшату...' : 'Напиши вопрос...';

    const wait = document.getElementById('chat-wait');

    if (wait && isProcessing) {
      wait.textContent = personalMode ? 'Ждём ответа Ильшата…' : 'Ассистент печатает…';
    }

    refreshPersonalToggle();
  }

  /**
   * Пока окно открыто, раз в REPLY_POLL_MS смотрим, не добавился ли ответ
   * человека. Вопрос в работе не трогаем: его догоняет startPolling, и иначе две
   * петли рисовали бы один ответ дважды.
   */
  function startReplyWatch() {
    stopReplyWatch();
    replyTimer = setInterval(checkForOperatorReply, REPLY_POLL_MS);
  }

  function stopReplyWatch() {
    if (replyTimer) {
      clearInterval(replyTimer);
      replyTimer = null;
    }
  }

  async function checkForOperatorReply() {
    if (!isOpen || isProcessing || pendingQuestionId || !lastSeenMessageId) return;

    const data = await fetchHistory().catch(() => null);
    const list = data && Array.isArray(data.messages) ? data.messages : [];
    const index = list.findIndex((item) => item && item.id === lastSeenMessageId);
    const fresh = index >= 0 ? list.slice(index + 1) : [];

    for (const item of fresh) {
      if (!item || !item.id) continue;

      lastSeenMessageId = item.id;

      // Ответ бота на текущий вопрос рисует startPolling: иначе одна и та же
      // реплика появилась бы дважды. Здесь нужен только ответ человека
      if (item.role === 'user' || !item.content || !isOperatorMessage(item.steps)) continue;

      addOperatorReply(item.content, item.createdAt);
    }

    if (fresh.some((item) => item && isOperatorMessage(item.steps) && item.content)) {
      scrollChatToBottom();
    }
  }

  function addMessage(text, sender = 'bot', createdAt, ctx) {
    const messagesDiv = document.getElementById('chat-messages');
    const msgDiv = document.createElement('div');
    const stamp = createdAt ? new Date(createdAt) : new Date();
    const time = (isNaN(+stamp) ? new Date() : stamp).toLocaleTimeString();

    if (sender === 'user') {
      msgDiv.className = 'mb-4 flex justify-end';
      msgDiv.innerHTML = `
        <div class="chat-msg-bubble bg-[#7afc50] text-black p-3 rounded-lg inline-block max-w-xs" style="border: 3px solid #0a0a0a;">
          <p class="font-mono text-sm whitespace-pre-wrap">${escapeHtml(text)}</p>
          <p class="font-mono text-xs opacity-70 mt-1">${time}</p>
        </div>
      `;
    } else {
      msgDiv.className = 'mb-4';
      // Ответ бота рендерим по markdown, реплику пользователя — только текст.
      // Длинные блоки (тексты песен, цитаты) модель отдаёт в ```-ограждении,
      // и такие ответы рисуем шире обычными max-w-xs: текст не должен резаться
      const hasBlock = /```/.test(text || '');
      msgDiv.innerHTML = `
        <div class="chat-msg-bubble bg-[#82caff] text-black p-3 rounded-lg inline-block ${hasBlock ? 'max-w-md' : 'max-w-xs'}" style="border: 3px solid #0a0a0a;">
          <div class="font-mono text-sm">${renderMarkdown(text, ctx)}</div>
          <p class="font-mono text-xs opacity-70 mt-1">${time}</p>
        </div>
      `;
    }

    messagesDiv.appendChild(msgDiv);
    // Свою реплику всегда показываем внизу, чужую - только тем, кто там уже
    scrollChatToBottom(sender === 'user');
    messages.push({ role: sender === 'user' ? 'user' : 'assistant', content: text });
  }

  function resetChat() {
    stopPollingTimer();
    pendingQuestionId = null;
    pendingDirect = false;
    pendingEscalationId = null;
    pendingDeliveryChecked = false;
    setBusy(false);
    // Новый диалог: человека в нём ещё нет, а личный режим пережил бы сброс через
    // localStorage и тихо уводил вопросы не туда
    setPersonalMode(false);
    personInChat = false;
    refreshPersonalToggle();
    messages = [];
    forceNewSession = true;
    videoCards.clear();
    storeRemove(SESSION_KEY);
    const messagesDiv = document.getElementById('chat-messages');
    messagesDiv.innerHTML = `
      <div class="mb-4"><div class="chat-msg-bubble bg-[#82caff] text-black p-3 rounded-lg inline-block max-w-xs" style="border: 3px solid #0a0a0a;">
        <p class="font-mono text-sm">Привет! 👋</p>
        <p class="font-mono text-sm">Я ваш ассистент по сайту site15.ru</p>
        <p class="font-mono text-sm">Чем могу помочь?</p>
      </div></div>
    `;
    document.getElementById('chat-input').value = '';
    document.getElementById('chat-input').focus();
  }

  /**
   * Текст одного шага агента: одна формулировка и для живого ответа, и для
   * восстановленного из истории.
   */
  function formatStep(step) {
    if (!step) return '';

    if (step.type === 'search') {
      // Шаг бывает двух видов: с запросом («что ищем») и со счётчиком найденного.
      // Печатать кавычки там, где запроса нет, - значит показывать `Поиск: ""`
      if (step.query) {
        return `🔍 Поиск: "${step.query}"`;
      }

      if (typeof step.results === 'number') {
        return `🔍 ${step.description || `Найдено ${step.results} результатов`}`;
      }

      return `🔍 ${step.description || ''}`;
    }

    return step.description || '';
  }

  function addProcessingStep(step) {
    const messagesDiv = document.getElementById('chat-messages');
    const stepDiv = document.createElement('div');
    stepDiv.className = 'mb-2 text-xs text-gray-600 font-mono italic';

    stepDiv.textContent = formatStep(step);
    messagesDiv.appendChild(stepDiv);
    scrollChatToBottom();
  }

  /**
   * Служебная мета хода (шаги поиска, источники) есть у каждого ответа и живёт
   * столько же, сколько сам ответ: раньше она печаталась в ленте только при
   * живом получении и пропадала после перезагрузки. Теперь блок собирается из
   * истории всегда, но наружу показывается одна кнопка. Если передан ряд
   * действий (rowEl), кнопка деталей встаёт в него - в одну линию с отметкой
   * «Ответ неправильный», а раскрывающийся бокс идёт сразу за рядом и
   * повторяет его ширину.
   */
  function addAnswerMeta(steps, sources, ctx, rowEl) {
    const lines = [];

    for (const step of Array.isArray(steps) ? steps : []) {
      const text = formatStep(step);

      if (text) {
        lines.push(text);
      }
    }

    if (Array.isArray(sources) && sources.length) {
      lines.push(
        '💡 Источники: ' +
          sources
            .map((s) => {
              // Подпись приходит с сервера: по номеру 1003 клиент не знает, что
              // это «Музыка», и остаётся безликий «Документ»
              const name = s.label || (s.partNum <= 9 ? 'Часть ' + s.partNum : 'Документ');

              return name + (s.time ? ', ' + s.time : '');
            })
            .join(', '),
      );
    }

    if (!lines.length) {
      return;
    }

    const messagesDiv = document.getElementById('chat-messages');

    const btn = document.createElement('button');
    btn.type = 'button';
    // flex-1 и text-center: детали поиска делят строку с отметкой «ответ
    // неправильный» поровну, как и остальные кнопки ряда действий
    btn.className =
      'flex-1 text-center text-[10px] font-mono px-2 py-1 border-2 border-black bg-white hover:bg-[#ffeb3b] transition-colors';

    const box = document.createElement('div');
    // Бокс деталей повторяет ширину ряда кнопок: бокс на всю ленту рядом с узким
    // рядом выглядит чужим блоком
    const rowWidth = rowEl && rowEl.classList.contains('max-w-md') ? 'max-w-md' : 'max-w-xs';
    box.className = `hidden mt-1 mb-2 border-l-4 border-black bg-white/70 p-2 text-[11px] text-gray-700 font-mono ${rowWidth}`;

    for (const line of lines) {
      const row = document.createElement('div');
      row.className = 'mb-1 last:mb-0';
      // Таймкоды в деталях ведут себя так же, как в тексте ответа
      row.innerHTML = applyTimecodes(escapeHtml(line), ctx);
      box.appendChild(row);
    }

    const label = '🛈 Детали поиска (' + lines.length + ')';
    btn.textContent = label;

    btn.addEventListener('click', () => {
      const hidden = box.classList.toggle('hidden');
      btn.textContent = hidden ? label : '🛈 Скрыть детали';
      scrollChatToBottom();
    });

    if (rowEl) {
      rowEl.appendChild(btn);
      // Бокс кладём в ряд (order-1 + w-full) между отметками и «Написать
      // Ильшату»: детали раскрываются сразу под кнопкой деталей, а кнопка
      // выхода на человека остаётся нижней кромкой блока сообщения
      box.classList.add('order-1', 'w-full');
      rowEl.appendChild(box);
    } else {
      const wrap = document.createElement('div');
      wrap.className = 'mt-1 mb-2';
      wrap.appendChild(btn);
      wrap.appendChild(box);
      messagesDiv.appendChild(wrap);
    }

    scrollChatToBottom();
  }

  function setBusy(on) {
    isProcessing = on;

    const sendBtn = document.getElementById('chat-send-btn');
    if (sendBtn) sendBtn.disabled = on;

    const wait = document.getElementById('chat-wait');
    if (wait) {
      wait.classList.toggle('hidden', !on);

      if (on) {
        wait.textContent = personalMode ? 'Ждём ответа Ильшата…' : 'Ассистент печатает…';
      }
    }
  }

  /**
   * Один формат для готового ответа: и когда сервер ответил сразу, и когда
   * реплика досталась из истории после асинхронной обработки.
   */
  function renderAnswer(data, question) {
    const clips = Array.isArray(data.videoClips) ? data.videoClips : [];
    const tracks = Array.isArray(data.musicTracks) ? data.musicTracks : [];
    const grounded = isGroundedAnswer(data.steps, data.sources);
    const ctx = { id: ++answerSeq, clips, tracks };

    addMessage(data.answer, 'bot', data.createdAt, ctx);

    // Сначала медиа-блоки ответа, потом кнопки под ними: отметка о
    // неправильном ответе и детали поиска не должны разбивать связку
    // «пузырь - кадр - плеер"
    if (clips.length) {
      addVideoClips(clips, ctx);
    }

    addMusicPlayers(tracks);

    // Отметка о неправильном ответе стоит под каждым ответом бота, а выход на
    // человека - только там, где ассистент не нашёл ответа: под нормальным
    // ответом это лишняя кнопка, а не выход из тупика
    const actionsRow = addAnswerActions(question, data.answer, !grounded);

    // Мета встаёт в тот же ряд, что и отметка: кнопки деталей и «Ответ
    // неправильный» - одна линия, бокс деталей раскрывается сразу под ней
    addAnswerMeta(data.steps, data.sources, ctx, actionsRow);

    // Возврат к ассистенту закрывает участие человека: галка снова прячется,
    // пока следующий ответ не упрётся в корпус
    personInChat = !grounded;
    refreshPersonalToggle();
  }

  function stopPollingTimer() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  /**
   * Догоняем ответ: сервер уже вернул 202 и обрабатывает вопрос фоном, поэтому
   * просто читаем историю, пока строка вопроса не станет answered или failed.
   * Тот же цикл подхватывает вопрос, оставшийся 'pending' после перезагрузки.
   */
  function startPolling() {
    stopPollingTimer();
    setBusy(true);

    const deadline = Date.now() + POLL_TIMEOUT_MS;

    const finish = () => {
      pendingQuestionId = null;
      pendingDirect = false;
      pendingEscalationId = null;
      pendingDeliveryChecked = false;
      setBusy(false);
      const input = document.getElementById('chat-input');
      if (input && isOpen) input.focus();
    };

    const tick = async () => {
      pollTimer = null;

      let data = null;

      try {
        data = await fetchHistory();
      } catch (error) {
        // Один неудачный опрос — не повод сдаваться: следующий через тик
        console.warn('Chat poll failed:', error);
      }

      const list = data && Array.isArray(data.messages) ? data.messages : [];
      const index = list.findIndex((item) => item.id === pendingQuestionId);

      if (index >= 0) {
        const question = list[index];

        // Личный режим: доставка сообщения человеку подтверждается отдельным
        // статусом. Без него посетитель ждал бы ответа все пять минут, тогда как
        // отправка упала через секунду
        if (pendingDirect && pendingEscalationId && !pendingDeliveryChecked) {
          pendingDeliveryChecked = true;

          const status = await fetchEscalationStatus(pendingEscalationId);

          if (status === 'failed') {
            addMessage('Не удалось передать сообщение. Попробуй ещё раз чуть позже.', 'bot');
            finish();
            return;
          }
        }

        if (question.status === 'failed') {
          addMessage(question.error || 'Не удалось получить ответ. Попробуй ещё раз.', 'bot');

          // Ответа нет - выход на человека остаётся единственной опцией, и его
          // даёт кнопка, а не ожидание следующего ответа модели
          if (!pendingDirect && pendingQuestionText) {
            addEscalationButton(pendingQuestionText, '');
          }

          personInChat = true;
          refreshPersonalToggle();
          finish();
          return;
        }

        // Ответ — любая реплика ассистента после этого вопроса. Личный режим ждёт
        // ответ человека, обычный - ответ модели: иначе реплика Ильшата на
        // прежний вопрос подставилась бы вместо ответа ассистента, и наоборот
        const answers = list
          .slice(index + 1)
          .filter(
            (item) =>
              item.role === 'assistant' && !!item.content && isOperatorMessage(item.steps) === pendingDirect,
          );

        if (answers.length) {
          for (const item of answers) {
            if (pendingDirect) {
              addOperatorReply(item.content, item.createdAt);
              continue;
            }

            renderAnswer(
              {
                answer: item.content,
                steps: item.steps,
                sources: item.sources,
                videoClips: item.videoClips,
                musicTracks: item.musicTracks,
                createdAt: item.createdAt,
              },
              pendingQuestionText,
            );
          }

          // Метка «до сюда показано» обязана переехать на отрисованный ответ:
          // наблюдатель реплик оператора стартует сразу после finish() и иначе
          // рисовал бы тот же ответ вторым блоком
          const last = answers[answers.length - 1];
          if (last && last.id) lastSeenMessageId = last.id;

          finish();
          return;
        }
      }

      if (Date.now() >= deadline) {
        addMessage(
          pendingDirect
            ? 'Ильшат ещё не ответил. Сообщение сохранено - ответ появится здесь.'
            : 'Ответ задерживается. Вопрос сохранён - обнови страницу чуть позже.',
          'bot',
        );
        finish();
        return;
      }

      pollTimer = setTimeout(tick, POLL_INTERVAL_MS);
    };

    pollTimer = setTimeout(tick, POLL_INTERVAL_MS);
  }

  async function sendMessage() {
    const input = document.getElementById('chat-input');
    const question = input.value.trim();

    if (!question || isProcessing) return;

    setBusy(true);
    input.value = '';

    // Реплика ушла человеку: следующая пишется тому же адресату, и галка должна
    // остаться на виду
    if (personalMode) {
      personInChat = true;
      refreshPersonalToggle();
    }

    // Снимок истории до добавления вопроса: иначе текущий вопрос уйдёт дважды
    const history = messages.slice(-10);

    addMessage(question, 'user');

    try {
      const response = await fetch(`${API_BASE}/landing/chat/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question,
          history,
          userId: getVisitorId(),
          sessionId: getSessionId() || undefined,
          newSession: forceNewSession,
          // Включённый флажок меняет адресата: сообщение читает человек, а не
          // ассистент, и отвечать на него будет Ильшат
          direct: personalMode || undefined,
        }),
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = await response.json();

      // Сервер сам решает, какая сессия итоговая (могла не найтись наша)
      if (data.sessionId) {
        storeSet(SESSION_KEY, data.sessionId);
        forceNewSession = false;
      }

      if (data.accepted && data.messageId) {
        pendingQuestionId = data.messageId;
        pendingQuestionText = question;
        pendingDirect = !!data.direct;
        pendingEscalationId = data.escalationId || null;
        pendingDeliveryChecked = false;
        startPolling();
        return;
      }

      // Отказ валидации/лимита либо ответ без сессии — он уже готов
      renderAnswer(data, question);
      setBusy(false);
      input.focus();
    } catch (error) {
      console.error('Chat error:', error);
      addMessage('Извини, произошла ошибка. Попробуй ещё раз.', 'bot');
      setBusy(false);
      input.focus();
    }
  }

  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  /**
   * Ссылка считается своей, если ведёт на тот же хост или на site15.ru (включая
   * поддомены): свои ссылки открываются в той же вкладке, внешние - в новой.
   * Относительные пути (/projects/rucken) тоже свои: базой служит текущий origin.
   */
  function isOwnSiteUrl(href) {
    try {
      const url = new URL(href, window.location.origin);

      if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;

      const host = url.hostname;

      return host === window.location.hostname || host === 'site15.ru' || host.endsWith('.site15.ru');
    } catch {
      return false;
    }
  }

  /**
   * Минимальный markdown для ответов бота: LLM выдаёт **жирный**, списки,
   * `код` и ссылки, а без рендера пользователь видит голые звёздочки.
   * Работаем по уже экранированному тексту, поэтому HTML из ответа в DOM не
   * попадает; ссылки пропускаем только http(s), чтобы javascript: не стал href.
   * Одна замена покрывает и markdown-ссылки [текст](url), и голые URL: модель
   * чаще печатает адрес текстом, и без автолинковки он остаётся некликабельным.
   * Адреса site15.ru ловятся и без схемы («site15.ru/projects/rucken») - промпт
   * именно так и велит модели цитировать страницы.
   */
  function renderInline(text, ctx) {
    const LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s<>"']+|(?:www\.)?site15\.ru[^\s<>"']*)/g;
    const html = text
      .replace(/`([^`\n]+)`/g, '<code class="bg-black/10 px-1">$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
      .replace(LINK_RE, (match, label, mdUrl, bareUrl) => {
        const raw = mdUrl || bareUrl;
        // Хвостовая пунктуация предложения не принадлежит ссылке: «...на странице
        // site15.ru/projects/rucken.» - точка в адрес не входит
        const clean = label ? raw : raw.replace(/[.,;:!?)]+$/, '');
        const display = label || clean;
        // Без схемы адрес ведёт на http-страницу чужого домена: добавляем https://
        const href = /^https?:\/\//.test(clean) ? clean : `https://${clean}`;
        const attrs = isOwnSiteUrl(href) ? '' : ' target="_blank" rel="noopener noreferrer"';

        return `<a href="${href}"${attrs} class="underline decoration-2 break-all">${display}</a>`;
      });

    // Метки подставляем в последнюю очередь: к этому моменту теги уже собраны,
    // и замена правит только текст между ними
    return applyTimecodes(html, ctx);
  }

  /** «5:51» и «1:17:45» -> секунды; тот же разбор, что и parseTimecode на сервере */
  function timecodeToSeconds(raw) {
    const parts = String(raw).split(':').map(Number);

    if (!parts.length || parts.some((part) => !Number.isInteger(part) || part < 0)) {
      return null;
    }

    return parts.reduce((total, part) => total * 60 + part, 0);
  }

  /**
   * Каталог площадок серии - один запрос на загрузку страницы. Отрисовка
   * синхронная, поэтому её дожидаются перед выводом истории; живой ответ
   * приходит заведомо позже и попадает уже в готовый каталог.
   */
  function loadVideoParts() {
    if (videoParts) {
      return Promise.resolve(videoParts);
    }

    if (!videoPartsLoading) {
      videoPartsLoading = fetch(`${API_BASE}/landing/videos`)
        .then((response) => (response.ok ? response.json() : null))
        .then((data) => {
          const map = {};

          for (const item of Array.isArray(data && data.videos) ? data.videos : []) {
            const video = (item && item.video) || item;
            const match = video && String(video.detailUrl || video.shortTitle || '').match(/(\d{1,2})/);

            if (video && match) {
              map[Number(match[1])] = video;
            }
          }

          videoParts = map;

          return map;
        })
        .catch(() => {
          // Каталог недоступен - остаются метки, для которых кадр уже приложен
          videoPartsLoading = null;

          return null;
        });
    }

    return videoPartsLoading;
  }

  /**
   * Временные метки в ответе становятся кнопками: нажал «05:51» - плеер под этим
   * же ответом переключается на кадр и стартует с него. Кликабельной делаем любую
   * метку, для которой опознаётся часть серии: кадр может не лежать среди
   * приложенных к ответу, тогда он собирается по каталогу площадок.
   */
  function applyTimecodes(html, ctx) {
    if (!ctx || !Array.isArray(ctx.clips)) {
      return html;
    }

    return html
      .split(/(<[^>]+>)/)
      .map((chunk) => (chunk.startsWith('<') ? chunk : wrapTimecodes(chunk, ctx)))
      .join('');
  }

  function wrapTimecodes(text, ctx) {
    const re = /\d{1,2}(?::\d{2}){1,2}/g;
    let out = '';
    let last = 0;
    let match = re.exec(text);

    while (match) {
      const before = match.index > 0 ? text[match.index - 1] : '';
      const after = text[match.index + match[0].length] || '';
      const prefix = text.slice(0, match.index);
      // Конец диапазона «01:08:44–01:08:49» ведёт в то же место, что и начало:
      // отдельной кнопкой он только забивал бы список кадров
      const rangeEnd = /\d{1,2}(?::\d{2}){1,2}\s*[-–—]\s*$/.test(prefix);

      // Не рвём адреса вида «host:8080/01:23» и не режем длинные метки по частям
      if (!rangeEnd && !/[\d/:.\-]/.test(before) && !/[\d/:]/.test(after)) {
        const seconds = timecodeToSeconds(match[0]);
        const clip = resolveClip(ctx, match[0], seconds, mentionedPart(ctx, text.slice(0, match.index)));

        if (clip) {
          out += text.slice(last, match.index) + timecodeButton(match[0], ctx.clips.indexOf(clip), ctx);
          last = match.index + match[0].length;
        }
      }

      match = re.exec(text);
    }

    return out + text.slice(last);
  }

  /**
   * Часть, к которой относится метка: названная перед ней в этой же строке,
   * а иначе последняя названная в ответе - «В Части 7 ...» и ниже несколько
   * таймкодов без повтора названия это один и тот же ролик.
   */
  function mentionedPart(ctx, prefix) {
    const re = /част(?:ь|и)\s*№?\s*(\d{1,2})\b/gi;
    let num = null;
    let match = re.exec(prefix);

    while (match) {
      num = Number(match[1]);
      match = re.exec(prefix);
    }

    if (num !== null) {
      ctx.part = num;

      return num;
    }

    return typeof ctx.part === 'number' ? ctx.part : null;
  }

  /** Часть одна на весь ответ - уточнять её в тексте незачем */
  function onlyPart(clips) {
    if (!clips.length) {
      return null;
    }

    const num = Number(clips[0].partNum);

    return clips.every((clip) => Number(clip.partNum) === num) ? num : null;
  }

  /**
   * Кадр для метки: готовый клип ответа, а если метка ссылается на другое место
   * той же серии - кадр собирается по каталогу площадок и дописывается в тот же
   * массив, на который уже смотрит плеер ответа. Метка без опознаваемой части
   * остаётся текстом: мёртвая кнопка хуже некликабельного текста.
   */
  function resolveClip(ctx, raw, seconds, part) {
    if (seconds == null) {
      return null;
    }

    const num = part != null ? part : onlyPart(ctx.clips);
    const exact = ctx.clips.find(
      (clip) => Number(clip.seconds) === seconds && (num == null || Number(clip.partNum) === num),
    );

    if (exact) {
      return exact;
    }

    if (num == null) {
      return null;
    }

    const known = ctx.clips.find((clip) => Number(clip.partNum) === num);
    const video = known || (videoParts && videoParts[num]);

    if (!video || !(video.youtubeId || video.rutubeId || video.vkId)) {
      return null;
    }

    const clip = {
      partNum: num,
      time: raw,
      seconds,
      youtubeId: video.youtubeId,
      rutubeId: video.rutubeId,
      vkId: video.vkId,
      title: video.title || (known && known.title),
    };

    ctx.clips.push(clip);

    return clip;
  }

  function timecodeButton(raw, index, ctx) {
    return (
      '<button type="button" data-tc="' + index + '" data-tc-answer="' + ctx.id + '" ' +
      'title="Смотреть с ' + raw + '" class="font-bold underline decoration-2 ' +
      'decoration-dotted underline-offset-2 cursor-pointer hover:bg-[#ffeb3b]">' + raw + '</button>'
    );
  }

  function renderMarkdown(text, ctx) {
    const lines = escapeHtml(text || '').split('\n');
    const out = [];
    let list = null;
    let inCode = false;
    let codeLines = [];
    let codeTitle = '';

    const closeList = () => {
      if (list) {
        out.push(`</${list}>`);
        list = null;
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();

      if (line.startsWith('```')) {
        if (inCode) {
          // Блок с заголовком (```Текст песни) - не код, а большой текст для
          // ответа (текст песни, длинная цитата): рисуем выделенной карточкой
          const title = codeTitle || '';
          codeTitle = '';
          out.push(
            title
              ? `<div class="my-2 border-2 border-black bg-[#f5f5f5] p-3 whitespace-pre-wrap break-words text-[13px] leading-relaxed"><p class="font-bold mb-1">${escapeHtml(title)}</p>${codeLines.join('\n')}</div>`
              : `<pre class="my-2 bg-[#0a0a0a] text-white p-2 text-xs overflow-x-auto whitespace-pre">${codeLines.join('\n')}</pre>`,
          );
          codeLines = [];
          inCode = false;
        } else {
          closeList();
          inCode = true;
          codeTitle = line.slice(3).trim();
        }
        continue;
      }

      if (inCode) {
        codeLines.push(rawLine);
        continue;
      }

      if (!line) {
        closeList();
        continue;
      }

      const heading = line.match(/^#{1,4}\s+(.*)$/);
      if (heading) {
        closeList();
        out.push(`<p class="font-bold mt-2 mb-1">${renderInline(heading[1], ctx)}</p>`);
        continue;
      }

      const bullet = line.match(/^[-*\u2022]\s+(.*)$/);
      const numbered = line.match(/^\d{1,2}[.)]\s+(.*)$/);
      if (bullet || numbered) {
        const type = bullet ? 'ul' : 'ol';
        if (list !== type) {
          closeList();
          const cls = bullet ? 'list-disc' : 'list-decimal';
          out.push(`<${type} class="my-1 ml-5 ${cls}">`);
          list = type;
        }
        out.push(`<li class="mb-0.5">${renderInline((bullet || numbered)[1], ctx)}</li>`);
        continue;
      }

      closeList();
      out.push(`<p class="mb-1">${renderInline(line, ctx)}</p>`);
    }

    if (inCode && codeLines.length) {
      out.push(
        codeTitle
          ? `<div class="my-2 border-2 border-black bg-[#f5f5f5] p-3 whitespace-pre-wrap break-words text-[13px] leading-relaxed"><p class="font-bold mb-1">${escapeHtml(codeTitle)}</p>${codeLines.join('\n')}</div>`
          : `<pre class="my-2 bg-[#0a0a0a] text-white p-2 text-xs overflow-x-auto whitespace-pre">${codeLines.join('\n')}</pre>`,
      );
    }
    closeList();

    return out.join('');
  }

  /** Площадки те же, что в секции «Видео» лендинга, и в том же порядке */
  const VIDEO_PROVIDERS = [
    { key: 'youtube', label: 'YouTube' },
    { key: 'rutube', label: 'Rutube' },
    { key: 'vk', label: 'VK Видео' },
  ];

  function hasProvider(clip, provider) {
    if (provider === 'rutube') return !!clip.rutubeId;
    if (provider === 'vk') return !!clip.vkId;
    return !!clip.youtubeId;
  }

  /**
   * Выбор площадки общий с лендингом: тот же ключ localStorage
   * «site15:video:<youtubeId>», куда видео-секция пишет ручное переключение.
   * Если для этого ролика правила ещё нет, берём площадку, которую посетитель
   * выбирал на прошлом ролике: «смотрю Rutube» - про посетителя, а не про одну
   * часть серии, иначе каждый новый клип начинался бы с YouTube.
   */
  function pickVideoProvider(clip) {
    const stored = storeGet('site15:video:' + clip.youtubeId);

    if (stored && hasProvider(clip, stored)) {
      return stored;
    }

    const preferred = storeGet(PROVIDER_PREF_KEY);

    if (preferred && hasProvider(clip, preferred)) {
      return preferred;
    }

    return VIDEO_PROVIDERS.map((p) => p.key).find((key) => hasProvider(clip, key)) || 'youtube';
  }

  function rememberVideoProvider(clip, provider) {
    if (clip.youtubeId) {
      storeSet('site15:video:' + clip.youtubeId, provider);
    }

    storeSet(PROVIDER_PREF_KEY, provider);
  }

  /**
   * Точка старта ставится в URL плеера той площадки, которая играет: YouTube -
   * `start`, Rutube и VK - `t`, оба в секундах и оба проверены на живом плеере
   * (currentTime после загрузки равен запрошенному). Прежний `tid=ЧЧ:ММ:СС`
   * плеер VK не читает вовсе, а Rutube стартовал с нуля, поэтому клик по
   * таймкоду переключал кадр, но играл его с начала.
   *
   * Автозапуск - отдельный параметр, и площадки пишут его по-разному: Rutube
   * сверяет строку значения с «true» (`?autoplay=true`, «1» он игнорирует), VK
   * принимает `&autoplay=1`. Замерено на живых плеерах: без параметра кадр
   * встает на нужную секунду, но остаётся paused до клика по своей кнопке play.
   */
  function videoEmbedUrl(clip, provider) {
    const start = Math.max(0, Math.floor(Number(clip.seconds) || 0));

    if (provider === 'rutube') {
      return (
        'https://rutube.ru/play/embed/' + encodeURIComponent(clip.rutubeId) + '/' +
        (start ? '?t=' + start + '&autoplay=true' : '?autoplay=true')
      );
    }

    if (provider === 'vk') {
      const ids = String(clip.vkId || '').split('_');

      return (
        'https://vk.com/video_ext.php?oid=' + encodeURIComponent(ids[0]) +
        '&id=' + encodeURIComponent(ids[1] || '') + '&hd=2' +
        (start ? '&t=' + start : '') + '&autoplay=1'
      );
    }

    return (
      'https://www.youtube-nocookie.com/embed/' + encodeURIComponent(clip.youtubeId) +
      '?rel=0&modestbranding=1&autoplay=1&start=' + start
    );
  }

  /**
   * Кадры ответа - один компактный плеер с переключателем, как в секции «Видео»:
   * сверху чипы найденных кадров, снизу чипы площадок. Большие плееры в сообщение
   * не кладём - текст ответа должен оставаться читаемым.
   *
   * iframe появляется только после нажатия на превью: история отдаёт десятки
   * реплик, а каждый встроенный плеер грузит видео и сдвигает высоту блока.
   *
   * Тот же плеер управляет и таймкодами из текста ответа: ctx.id связывает метку
   * с карточкой, а jumpTo переключает кадр и запускает его с нужной секунды.
   */
  function addVideoClips(clips, ctx) {
    if (!Array.isArray(clips) || !clips.length) {
      return;
    }

    const messagesDiv = document.getElementById('chat-messages');
    const card = document.createElement('div');
    card.className = 'mt-2 w-full max-w-[320px] border-2 border-black bg-[#0a0a0a]';
    card.innerHTML =
      '<div class="flex flex-wrap gap-1 p-1" data-frames></div>' +
      '<div class="relative w-full bg-black" style="aspect-ratio:16/9" data-stage></div>' +
      '<div class="hidden flex-wrap gap-1 p-1" data-platforms></div>';

    const frames = card.querySelector('[data-frames]');
    const stage = card.querySelector('[data-stage]');
    const platforms = card.querySelector('[data-platforms]');

    let index = 0;
    let provider = pickVideoProvider(clips[0]);
    let playing = false;

    const chipClass = (active) =>
      'px-2 py-[2px] text-[10px] font-mono border-2 select-none ' +
      (active
        ? 'bg-[#ffeb3b] text-black border-black font-bold'
        : 'bg-transparent text-white border-white/50 hover:bg-white/10');

    const renderFrames = () => {
      frames.innerHTML = '';

      clips.forEach((clip, i) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = chipClass(i === index);
        btn.textContent = 'Часть ' + clip.partNum + (clip.time ? ' · ' + clip.time : '');
        btn.addEventListener('click', () => {
          index = i;
          provider = pickVideoProvider(clip);
          render();
        });
        frames.appendChild(btn);
      });
    };

    const renderPlatforms = () => {
      const available = VIDEO_PROVIDERS.filter((p) => hasProvider(clips[index], p.key));

      platforms.innerHTML = '';
      // До нажатия на превью переключатель не нужен: видео ещё не играет,
      // а три чипа над пустым кадром превращают карточку в панель настроек
      platforms.classList.toggle('hidden', !playing || available.length < 2);

      available.forEach((entry) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = chipClass(entry.key === provider);
        btn.textContent = '▶ ' + entry.label;
        btn.addEventListener('click', () => {
          provider = entry.key;
          rememberVideoProvider(clips[index], entry.key);
          render();
        });
        platforms.appendChild(btn);
      });
    };

    const renderStage = () => {
      const clip = clips[index];
      stage.innerHTML = '';

      if (!playing) {
        const cover = document.createElement('button');
        cover.type = 'button';
        cover.className = 'absolute inset-0 w-full overflow-hidden cursor-pointer bg-black';
        cover.innerHTML =
          '<img src="https://i.ytimg.com/vi/' + encodeURIComponent(clip.youtubeId) + '/mqdefault.jpg" alt="" ' +
          'class="absolute inset-0 w-full h-full object-cover" loading="lazy">' +
          '<span class="absolute inset-0 flex items-center justify-center">' +
          '<span class="w-9 h-9 rounded-full bg-black/70 border-2 border-white text-white flex items-center justify-center text-xs">▶</span>' +
          '</span>' +
          (clip.time
            ? '<span class="absolute bottom-1 right-1 px-1 text-[10px] font-mono bg-black/70 text-white">' +
              escapeHtml(clip.time) + '</span>'
            : '');
        cover.addEventListener('click', () => {
          playing = true;
          render();
        });
        stage.appendChild(cover);
        return;
      }

      const frame = document.createElement('iframe');
      frame.src = videoEmbedUrl(clip, provider);
      frame.title = clip.title || 'Часть ' + clip.partNum;
      frame.className = 'absolute inset-0 w-full h-full border-0';
      frame.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture';
      frame.setAttribute('allowfullscreen', '');
      stage.appendChild(frame);
    };

    function render(scroll = true) {
      renderFrames();
      renderPlatforms();
      renderStage();

      if (scroll) {
        scrollChatToBottom();
      }
    }

    /** Клик по временной метке: этот же плеер переходит на кадр и играет с него */
    const jumpTo = (clipIndex) => {
      const clip = clips[clipIndex];

      if (!clip) {
        return;
      }

      index = clipIndex;
      provider = pickVideoProvider(clip);
      // Нажали метку - второй раз подтверждать запуск через превью не нужно
      playing = true;
      render(false);

      try {
        card.scrollIntoView({ block: 'nearest' });
      } catch {
        /* старые движки без опций - прокрутим штатно */
      }
    };

    if (ctx) {
      videoCards.set(ctx.id, { jumpTo });
    }

    render();
    messagesDiv.appendChild(card);
  }

  /** Тот же ключ выбора площадки, что у витрины «Музыка»: site15:music:<slug> */
  const MUSIC_STORE_PREFIX = 'site15:music:';
  const MUSIC_DEFAULT_HEIGHT = 400;

  function musicAllowFor(provider) {
    return provider === 'spotify'
      ? 'autoplay; encrypted-media; clipboard-write; fullscreen'
      : 'autoplay; encrypted-media; fullscreen; picture-in-picture';
  }

  function findMusicEmbed(track, provider) {
    return (track.embeds || []).find((embed) => embed && embed.provider === provider) || null;
  }

  function pickMusicProvider(track) {
    const saved = storeGet(MUSIC_STORE_PREFIX + track.slug);

    if (saved && findMusicEmbed(track, saved)) {
      return saved;
    }

    return track.embeds && track.embeds.length ? track.embeds[0].provider : '';
  }

  /**
   * Релизы, чьи фрагменты ушли в ответ: карточка с обложкой и отложенным
   * iframe. Площадка запоминается тем же ключом, что и на странице релиза, -
   * ответ чата и секция «Музыка» держат один и тот же плеер.
   *
   * iframe ставится только после нажатия: история отдаёт десятки реплик, а
   * каждый встроенный плеер грузит страницу площадки и раздвигает блок.
   */
  function addMusicPlayers(tracks) {
    if (!Array.isArray(tracks) || !tracks.length) {
      return;
    }

    const messagesDiv = document.getElementById('chat-messages');

    tracks.forEach((track) => {
      const embeds = (track.embeds || []).filter((embed) => embed && embed.embedUrl);

      if (!embeds.length) {
        return;
      }

      const card = document.createElement('div');
      card.className = 'mt-2 w-full max-w-[320px] border-2 border-black bg-[#0a0a0a]';
      card.innerHTML =
        '<div class="flex items-center gap-2 p-2">' +
        (track.coverUrl
          ? '<img src="' + escapeHtml(track.coverUrl) + '" alt="" loading="lazy" ' +
            'class="w-10 h-10 shrink-0 object-cover border-2 border-white/40">'
          : '') +
        '<div class="min-w-0 flex-1">' +
        '<div class="font-mono text-xs font-bold text-white truncate">' + escapeHtml(track.title || track.slug) + '</div>' +
        '<div class="text-[10px] text-white/60 truncate">' +
        escapeHtml([track.kind, track.artist].filter(Boolean).join(' · ')) + '</div>' +
        '</div>' +
        (track.detailUrl
          ? '<a href="' + escapeHtml(track.detailUrl) + '" ' +
            'class="shrink-0 text-[10px] font-mono text-[#ffeb3b] underline">страница релиза</a>'
          : '') +
        '</div>' +
        '<div class="hidden flex-wrap gap-1 px-2 pb-1" data-chips></div>' +
        '<div class="relative w-full" data-slot></div>';

      const chips = card.querySelector('[data-chips]');
      const slot = card.querySelector('[data-slot]');
      let provider = pickMusicProvider(track);

      const renderChips = () => {
        chips.innerHTML = '';

        embeds.forEach((embed) => {
          const btn = document.createElement('button');
          const active = embed.provider === provider;

          btn.type = 'button';
          btn.className =
            'px-2 py-[2px] text-[10px] font-mono border-2 select-none ' +
            (active
              ? 'bg-[#ffeb3b] text-black border-black font-bold'
              : 'bg-transparent text-white border-white/50 hover:bg-white/10');
          btn.textContent = '\u266a ' + (embed.label || embed.provider);
          btn.addEventListener('click', () => {
            provider = embed.provider;
            storeSet(MUSIC_STORE_PREFIX + track.slug, provider);
            renderPlayer();
            renderChips();
          });
          chips.appendChild(btn);
        });
      };

      const renderPlayer = () => {
        const embed = findMusicEmbed(track, provider) || embeds[0];

        slot.innerHTML = '';
        slot.style.height = ((embed.height || MUSIC_DEFAULT_HEIGHT) + 'px');

        const frame = document.createElement('iframe');
        frame.src = embed.embedUrl;
        frame.title = (embed.label || embed.provider) + ' - ' + (track.title || track.slug);
        frame.className = 'absolute inset-0 w-full h-full border-0';
        frame.setAttribute('allow', musicAllowFor(embed.provider));
        frame.setAttribute('referrerpolicy', 'no-referrer-when-downgrade');
        slot.appendChild(frame);
      };

      // До нажатия - одна кнопка: чипы над пустым местом превращают ответ в
      // панель настроек, а плеер всё равно не грузится
      const play = document.createElement('button');
      play.type = 'button';
      play.className =
        'w-full px-2 py-2 text-[11px] font-mono text-black bg-[#ffeb3b] border-t-2 border-black hover:bg-white transition-colors';
      play.textContent = '\u25b6 Слушать';
      play.addEventListener('click', () => {
        play.remove();
        chips.classList.remove('hidden');
        renderChips();
        renderPlayer();
        scrollChatToBottom();
      });
      slot.appendChild(play);

      messagesDiv.appendChild(card);
    });

    scrollChatToBottom();
  }

  /**
   * Ряд действий под ответом. Отметка «ответ неправильный» стоит под каждым
   * ответом бота, а «Написать Ильшату» - только там, где ассистент не нашёл
   * ответа. Ряд живёт по ширине блока сообщения (пузырь и медиа-карточки -
   * max-w-xs/max-w-md), а не на всю ленту: две отметки заполняют свою строку
   * равномерно (flex-1), а «Написать Ильшату» через order-last + w-full встаёт
   * нижней строкой на всю ширину того же блока
   */
  function addAnswerActions(question, botAnswer, escalate) {
    const messagesDiv = document.getElementById('chat-messages');
    const wrap = document.createElement('div');
    // Под медиа-блоками ответа и по его левому краю: посередине ленты кнопка
    // выглядит как часть экрана, а не как продолжение конкретного ответа.
    // Отступ совпадает с mt-2 карточек кадров и плееров; ширина - как у пузыря
    // ответа: ответы с ```-блоком рисуются шире обычными max-w-xs
    const hasBlock = /```/.test(botAnswer || '');
    wrap.className = `mt-2 mb-4 flex flex-wrap gap-2 w-full ${hasBlock ? 'max-w-md' : 'max-w-xs'}`;

    const feedback = document.createElement('button');
    feedback.type = 'button';
    // Мелкая и нейтральная: это служебная отметка, а не призыв писать человеку.
    // flex-1 растягивает отметку и детали поиска на всю строку поровну
    feedback.className =
      'flex-1 text-center text-[10px] font-mono px-2 py-1 border-2 border-black bg-white hover:bg-[#ffeb3b] transition-colors';
    feedback.textContent = '👎 Ответ неправильный';
    feedback.addEventListener('click', () => sendFeedback(botAnswer, feedback));

    wrap.appendChild(feedback);

    if (escalate) {
      const btn = document.createElement('button');
      btn.type = 'button';
      // order-last отправляет её за отметки (детали поиска добавляются позже в тот же ряд),
      // w-full растягивает на всю ширину ленты - кнопка встаёт нижней строкой
      btn.className =
        'order-last w-full text-xs px-3 py-1.5 bg-[#ff7eb6] border-2 border-black hover:bg-[#ffeb3b] transition-colors';
      btn.textContent = '🙋 Написать Ильшату';
      // Кнопку собираем DOM'ом, а не строкой с onclick: вопрос и ответ бота идут в
      // атрибут, и одна кавычка в тексте ломала разметку всей реплики
      btn.addEventListener('click', () => escalateQuestion(question, botAnswer, btn));

      wrap.appendChild(btn);
    }

    messagesDiv.appendChild(wrap);
    scrollChatToBottom();

    // Ряд возвращается: кнопка деталей поиска встаёт в него и оказывается
    // в одну линию с отметкой «Ответ неправильный»
    return wrap;
  }

  /**
   * Отметка о неправильном ответе: сервер читает диалог из базы и отправляет
   * оператору выгрузку JSON-файлом. Кнопка гаснет после нажатия - дубль жалобы
   * хуже молчания, а итог догоняем тем же опросом статуса, что и у эскалации.
   */
  async function sendFeedback(answerText, btn) {
    const label = btn ? btn.textContent : '';
    const markBusy = () => {
      if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ Отправляю…';
      }
    };
    const markDone = (text) => {
      if (btn) {
        btn.disabled = true;
        btn.textContent = text;
      }
    };
    const markRetry = () => {
      if (btn) {
        btn.disabled = false;
        btn.textContent = label;
      }
    };

    markBusy();

    let escalationId = null;

    try {
      const response = await fetch(`${API_BASE}/landing/chat/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: getVisitorId(),
          // Всю переписку сервер читает из базы по сессии: в теле запроса только
          // указатель на диалог и отмеченная реплика
          sessionId: getSessionId(),
          answer: answerText,
        }),
      });

      const data = await response.json();

      if (!response.ok || !data.accepted || !data.escalationId) {
        throw new Error(data.message || 'Сервер не принял отметку');
      }

      escalationId = data.escalationId;
    } catch (error) {
      console.error('Feedback error:', error);
      markRetry();
      addMessage('Не удалось передать отметку. Попробуй чуть позже.', 'bot');
      return;
    }

    const deadline = Date.now() + ESCALATION_TIMEOUT_MS;

    while (Date.now() < deadline) {
      await sleep(ESCALATION_POLL_MS);

      const status = await fetchEscalationStatus(escalationId);

      if (status === 'sent') {
        markDone('✓ Передано');

        return;
      }

      if (status === 'failed') {
        markRetry();
        addMessage('Не удалось передать отметку. Попробуй позже.', 'bot');

        return;
      }
    }

    // Подтверждения нет: отметка принята, отправка ещё жива. Кнопку не возвращаем
    markDone('⏳ Уточняем статус…');
  }

  function addEscalationButton(question, botAnswer) {
    const messagesDiv = document.getElementById('chat-messages');
    const wrap = document.createElement('div');
    // Под пузырём ответа и по его левому краю: посередине ленты кнопка выглядит
    // как часть экрана, а не как продолжение конкретного ответа
    wrap.className = '-mt-2 mb-4';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'text-xs px-3 py-1 bg-[#ff7eb6] border-2 border-black hover:bg-[#ffeb3b] transition-colors';
    btn.textContent = '🙋 Написать Ильшату';
    // Кнопку собираем DOM'ом, а не строкой с onclick: вопрос и ответ бота идут в
    // атрибут, и одна кавычка в тексте ломала разметку всей реплики
    btn.addEventListener('click', () => escalateQuestion(question, botAnswer, btn));

    wrap.appendChild(btn);
    messagesDiv.appendChild(wrap);
    scrollChatToBottom();
  }

  /**
   * Эскалация асинхронна: сервер принимает вопрос и отправляет его оператору
   * фоном, поэтому итог узнаём опросом статуса. Кнопку держим занятой, пока ход
   * не закрылся, - иначе посетитель решит, что ничего не произошло, и нажмёт ещё
   * раз, а Ильшат получит дубль того же вопроса.
   *
   * Канал наружу не называем: их будет несколько, и текст не должен переписываться
   * при каждом новом.
   */
  async function escalateQuestion(question, botAnswer, btn) {
    const label = btn ? btn.textContent : '';
    const markBusy = () => {
      if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ Отправляю…';
      }
    };
    const markDone = (text) => {
      if (btn) {
        btn.disabled = true;
        btn.textContent = text;
      }
    };
    const markRetry = () => {
      if (btn) {
        btn.disabled = false;
        btn.textContent = label;
      }
    };

    markBusy();

    let escalationId = null;

    try {
      const response = await fetch(`${API_BASE}/landing/chat/escalate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question,
          botAnswer,
          userId: getVisitorId(),
          // Всю переписку сервер читает из базы по сессии: тело запроса своему
          // содержимому не доверяем, здесь только указатель на диалог
          sessionId: getSessionId(),
        }),
      });

      const data = await response.json();

      if (!response.ok || !data.accepted || !data.escalationId) {
        throw new Error(data.message || 'Сервер не принял вопрос');
      }

      escalationId = data.escalationId;
    } catch (error) {
      console.error('Escalation error:', error);
      markRetry();
      addMessage('Не удалось отправить вопрос. Попробуй ещё раз чуть позже.', 'bot');
      return;
    }

    // Сервер укладывается в две попытки по 10 с плюс пауза, т. е. ~23 с; свой
    // потолок берём с запасом, но не вечно: ответ нам нужен в этом окне чата
    const deadline = Date.now() + ESCALATION_TIMEOUT_MS;

    while (Date.now() < deadline) {
      await sleep(ESCALATION_POLL_MS);

      const status = await fetchEscalationStatus(escalationId);

      if (status === 'sent') {
        markDone('✓ Передано');
        addMessage('Передано Ильшату. Он ответит здесь, когда будет время.', 'bot');
        // Вопрос уже у человека: часто его надо дополнить, не дожидаясь ответа,
        // и дозаписывается той же дорогой личного сообщения
        personInChat = true;
        refreshPersonalToggle();

        return;
      }

      if (status === 'failed') {
        markRetry();
        addMessage('Не удалось передать вопрос. Попробуй позже.', 'bot');

        return;
      }
    }

    // Подтверждения нет: вопрос принят, но отправка ещё жива. Кнопку не
    // возвращаем - послать дубль хуже, чем немного подождать
    markDone('⏳ Уточняем статус…');
    addMessage('Вопрос передан, подтверждения пока нет. Нажимать ещё раз не нужно.', 'bot');
  }

  /** Разовый сбой опроса - не неудача отправки: трогать статус нечего */
  async function fetchEscalationStatus(id) {
    try {
      const params = new URLSearchParams({ id, userId: getVisitorId() });
      const response = await fetch(`${API_BASE}/landing/chat/escalate-status?${params.toString()}`);

      return response.ok ? (await response.json()).status : null;
    } catch {
      return null;
    }
  }

  // Наружу отдаём под обоими именами: старые инлайн-вызовы вне виджета живы
  window.escalateQuestion = escalateQuestion;
  window.escalateToTelegram = escalateQuestion;

  // Инициализация при загрузке DOM
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', createWidget);
  } else {
    createWidget();
  }
})();
