/**
 * Переключатель алфавитов текста песни на страницах релизов.
 *
 * У татарских синглов один и тот же текст живёт в трёх видах: кириллица
 * (именно она ушла в поле `Lyrics` релиза), латиница Zamanälif (слой, которым
 * имя и текст сверяются) и русский перевод (рабочая версия, в форму не идёт).
 * На странице это три вкладки; панели лежат в HTML разом - без JS посетитель
 * видит все три блока подряд, поисковик индексирует текст в любом написании,
 * а JS только прячет неактивные.
 *
 * Разметка: контейнер `[data-lyrics]` c `data-lyrics-slug`, кнопки
 * `[data-lyrics-tab]` и панели `[data-lyrics-panel]` с одинаковыми значениями.
 * Выбор запоминается на весь сайт (один ключ на все страницы), а не на релиз:
 * набрав один раз латиницу, посетитель читает песни в ней. Поэтому клик
 * переключает все блоки страницы, а не тот, по которому кликнули: на странице
 * альбома блоков пять, и половина текстов осталась бы в старом написании.
 */
(function () {
    'use strict';

    var STORAGE_KEY = 'site15:lyrics-alphabet';
    var FALLBACK_TAB = 'cyr';

    function storageGet(key) {
        try { return window.localStorage.getItem(key); } catch (e) { return null; }
    }
    function storageSet(key, value) {
        try { window.localStorage.setItem(key, value); } catch (e) { /* quota / private mode */ }
    }

    function panelsOf(box) {
        return Array.prototype.slice.call(box.querySelectorAll('[data-lyrics-panel]'));
    }
    function tabsOf(box) {
        return Array.prototype.slice.call(box.querySelectorAll('[data-lyrics-tab]'));
    }

    function show(box, name) {
        var panels = panelsOf(box);
        var found = panels.some(function (p) { return p.getAttribute('data-lyrics-panel') === name; });
        if (!found) name = FALLBACK_TAB;

        panels.forEach(function (panel) {
            panel.classList.toggle('hidden', panel.getAttribute('data-lyrics-panel') !== name);
        });
        tabsOf(box).forEach(function (tab) {
            var active = tab.getAttribute('data-lyrics-tab') === name;
            tab.classList.toggle('ring-4', active);
            tab.classList.toggle('ring-neo-black', active);
            tab.classList.toggle('bg-neo-yellow', active);
            tab.classList.toggle('bg-white', !active);
            tab.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        box.setAttribute('data-lyrics-active', name);
    }

    function initBox(box) {
        var tabs = tabsOf(box);
        if (!tabs.length || box._lyricsBound) return;
        box._lyricsBound = true;

        tabs.forEach(function (tab) {
            tab.addEventListener('click', function () {
                var name = tab.getAttribute('data-lyrics-tab');
                storageSet(STORAGE_KEY, name);
                showAll(name);
            });
        });

        var stored = storageGet(STORAGE_KEY);
        show(box, stored && tabs.some(function (t) { return t.getAttribute('data-lyrics-tab') === stored; })
            ? stored
            : (tabs[0].getAttribute('data-lyrics-tab') || FALLBACK_TAB));
    }

    function init() {
        Array.prototype.forEach.call(document.querySelectorAll('[data-lyrics]'), initBox);
    }

    /** Применяет вкладку ко всем блокам текста на странице. */
    function showAll(name) {
        Array.prototype.forEach.call(document.querySelectorAll('[data-lyrics]'), function (box) {
            show(box, name);
        });
    }

    window.__lyricsTabs = { init: init, show: show, showAll: showAll };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
