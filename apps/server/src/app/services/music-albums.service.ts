import { Injectable } from '@nestjs/common';

import { LandingMusicAlbumDto, LandingMusicAlbumsResponse, LandingMusicLabelDto, LandingMusicPlaylistDto } from './type';

/**
 * Конфигурация музыкальных релизов лендинга.
 *
 * Архитектурно то же, что и `VIDEOS` в VideoStatsService: источник истины —
 * сервер, фронтенд получает список одним запросом и держит свой массив только
 * как fallback на случай недоступного бэкенда.
 *
 * Модель каталога: релизов будет много, и это не только альбомы. Каждый сингл
 * оформлен под отдельным псевдонимом (`projectAlias`), но все они сходят с одного
 * лейбла (`imprint` = `LABEL.name`); часть релизов выходит под своим именем —
 * тогда `projectAlias: null`, а `artist` совпадает с лейблом. Поэтому секция на
 * лендинге — список релизов с фильтром по исполнителям, который дозирован по
 * мере роста каталога: добавляется сингл = добавляется объект в массив, вёрстку
 * менять не нужно.
 *
 * У релизов, у которых есть своя сценическая группа, заполнен `artistSlug` —
 * по нему карточка ведёт на страницу группы (`./music/artists/<slug>.html`,
 * статическая страница лендинга). Альбом, вышедший под своим именем, такой
 * страницы не имеет: там `artistSlug: null`, и ссылка в карточке скрывается.
 *
 * Внешних запросов здесь нет и не планируется: счётчики прослушиваний площадки
 * публично не отдают (в отличие от видео, где RSS-фид YouTube даёт точные
 * просмотры), поэтому секция музыка — чистая раздача конфигурации.
 *
 * Площадки отобраны по признаку «реально встраивается iframe'ом»:
 *  - Яндекс Музыка — `music.yandex.ru/iframe/#/album/<id>` (фреймится, трек-лист подтягивается);
 *  - Spotify — `open.spotify.com/embed/album/<id>`;
 *  - SoundCloud — `w.soundcloud.com/player/?url=…/sets/<slug>` (там же открыто скачивание);
 *  - для сингла ожидаем те же три формата; у SoundCloud это может быть
 *    одиночный трек (`soundcloud.com/<user>/<title>`), а не сет — тогда в `embedUrl`
 *    меняется `%2Fsets%2F<slug>` на `%2F<title>` без правок плеера.
 * VK Музыка в список плееров не вошла: `vk.com/audio?...&embed=1` отдаёт
 * `X-Frame-Options: deny`, так что остаётся ссылкой (в `links`).
 */
@Injectable()
export class MusicAlbumsService {
  /** Общий лейбл всех релизов; `tagline` — подпись под шапкой секции «Музыка». */
  private static readonly LABEL: LandingMusicLabelDto = {
    name: 'EndyKaufman',
    tagline: 'Инструментальная электроника и лоу-фай: сгенерировано через ИИ, отобрано и собрано вручную.',
    description: 'Инструментальная электроника и лоу-фай: синглы выходят под псевдонимами, альбомы — под своим именем.',
  };

  private static readonly ALBUMS: LandingMusicAlbumDto[] = [
    {
      slug: 'autumn-exe',
      label: 'Альбом',
      shortTitle: 'Autumn Exe',
      techTags: 'Electronic · Downtempo · instrumental',
      title: 'Autumn Exe',
      artist: 'EndyKaufman',
      releaseKind: 'album',
      imprint: MusicAlbumsService.LABEL.name,
      projectAlias: null,
      projectNote: null,
      artistSlug: null,
      // BPM и тональности в видимых строках не показывают: по ним фон не выбирают.
      // Темп каждого трека остаётся в данных — tracks[].bpm.
      description:
        'Тёмный лоу-фай без пения: 14 инструментальных треков, 49 минут. Это музыка для долгих часов за клавиатурой — под неё пишут код, учатся и дочитывают вечер. Треки идут от медленных к подвижным.',
      facts: '14 треков · 49 минут',
      releaseDate: '2026-11-01',
      coverUrl: './music/autumn-exe/cover.jpg',
      detailUrl: './music/autumn-exe.html',
      embeds: [
        {
          provider: 'yandex',
          label: 'Яндекс Музыка',
          embedUrl: 'https://music.yandex.ru/iframe/#/album/44782986',
          href: 'https://music.yandex.ru/album/44782986',
          height: 560,
        },
        {
          provider: 'spotify',
          label: 'Spotify',
          embedUrl: 'https://open.spotify.com/embed/album/3lel7yF3XSAZ52yPaXLP9O',
          href: 'https://open.spotify.com/album/3lel7yF3XSAZ52yPaXLP9O',
          height: 560,
        },
        {
          provider: 'soundcloud',
          label: 'SoundCloud',
          embedUrl:
            'https://w.soundcloud.com/player/?url=https%3A%2F%2Fsoundcloud.com%2Fendykaufman%2Fsets%2Fautumn-exe' +
            '&color=%23ff5500&auto_play=false&hide_related=true&show_comments=false' +
            '&show_user=true&show_reposts=false&show_teaser=false',
          href: 'https://soundcloud.com/endykaufman/sets/autumn-exe',
          height: 540,
        },
      ],
      links: [
        { label: 'VK Музыка', href: 'https://vk.ru/music/album/-2000922681_29922681' },
        { label: 'Apple Music', href: 'https://music.apple.com/us/album/autumn-exe/6829883972' },
        { label: 'Deezer', href: 'https://www.deezer.com/album/1136724141' },
        { label: 'Звук', href: 'https://zvuk.com/release/53754548' },
        { label: 'MTS Music', href: 'https://music.mts.ru/artist/26871345/albums/44782986' },
        { label: 'Amazon Music', href: 'https://music.amazon.co.uk/albums/B0HQ54HF1R' },
        { label: 'Qobuz', href: 'https://www.qobuz.com/ca-en/album/autumn-exe-endykaufman/kdqwirz3pan0w' },
        { label: 'Все витрины (band.link)', href: 'https://band.link/AutumnExe' },
      ],
      // Длительности — ffprobe по WAV релиза, BPM — замер каталога библиотеки.
      tracks: [
        { n: 1, title: 'Golden Autumn Reprise', duration: '3:49', bpm: 53 },
        { n: 2, title: 'The Warmth', duration: '3:30', bpm: 55 },
        { n: 3, title: 'Daylight Warmth', duration: '3:34', bpm: 76 },
        { n: 4, title: 'Golden Autumn Woods', duration: '3:25', bpm: 78 },
        { n: 5, title: 'Stronger Current', duration: '3:30', bpm: 78 },
        { n: 6, title: 'Fading Warmth', duration: '3:19', bpm: 78 },
        { n: 7, title: 'Quiet Warmth', duration: '3:19', bpm: 85 },
        { n: 8, title: 'Note by Note', duration: '3:35', bpm: 85 },
        { n: 9, title: 'Deep Current', duration: '3:43', bpm: 85 },
        { n: 10, title: 'Autumn Nights', duration: '3:40', bpm: 152 },
        { n: 11, title: 'Volga Mist Reprise', duration: '3:18', bpm: 157 },
        { n: 12, title: 'Volga Mist', duration: '3:09', bpm: 157 },
        { n: 13, title: 'Evening Warmth', duration: '3:19', bpm: 157 },
        { n: 14, title: 'Restless Heart', duration: '4:05', bpm: 162 },
      ],
      tagline: MusicAlbumsService.LABEL.tagline,
    },
    {
      slug: 'bure-yorage',
      label: 'Сингл',
      shortTitle: 'Бүре йөрәге',
      techTags: 'Rock · Tatar vocal · 168 BPM',
      title: 'Бүре йөрәге',
      artist: 'Канатсыз',
      releaseKind: 'single',
      imprint: MusicAlbumsService.LABEL.name,
      projectAlias: 'Qanatsız',
      projectNote: 'Волк внутри — не метафора, а цена защиты.',
      artistSlug: 'qanatsiz',
      description:
        'Татарский J-rock про волка внутри: его приходится выпустить, чтобы защитить любимую. Спето прямо, без иронии.',
      facts: '4:19 · татарский J-rock',
      releaseDate: '2026-11-30',
      coverUrl: './music/bure-yorage/cover.jpg',
      detailUrl: './music/bure-yorage.html',
      embeds: [
        {
          provider: 'yandex',
          label: 'Яндекс Музыка',
          embedUrl: 'https://music.yandex.ru/iframe/#/album/45100711',
          href: 'https://music.yandex.ru/album/45100711',
          height: 280,
        },
        {
          provider: 'spotify',
          label: 'Spotify',
          embedUrl: 'https://open.spotify.com/embed/track/2CT0F8GHOGYC0hwtYzcmz7',
          href: 'https://open.spotify.com/track/2CT0F8GHOGYC0hwtYzcmz7',
          height: 152,
        },
        {
          provider: 'deezer',
          label: 'Deezer',
          embedUrl: 'https://widget.deezer.com/widget/dark/album/1151477171',
          href: 'https://www.deezer.com/album/1151477171',
          height: 400,
        },
        {
          provider: 'apple',
          label: 'Apple Music',
          embedUrl: 'https://embed.music.apple.com/us/album/6837577217',
          href: 'https://music.apple.com/us/album/6837577217',
          height: 400,
        },
      ],
      // В links — витрины, которые не встают плеером на страницу; embeds и links
      // не дублируют друг друга.
      links: [
        { label: 'VK Музыка', href: 'https://vk.ru/audio-2001173766_157173766' },
        { label: 'Звук', href: 'https://zvuk.com/track/191385412' },
        { label: 'Amazon Music', href: 'https://music.amazon.co.uk/tracks/B0HSBXYHC2/' },
        { label: 'Qobuz', href: 'https://www.qobuz.com/ca-en/album/-/hnu6jzmgo5xv7' },
        { label: 'MTS Music', href: 'https://music.mts.ru/artist/27023327/albums/45100711/158638538' },
        { label: 'YouTube Music', href: 'https://www.youtube.com/watch?v=B2p7oqmYRFU' },
        { label: 'Все витрины (band.link)', href: 'https://band.link/BureYorage' },
      ],
      tracks: [{ n: 1, title: 'Бүре йөрәге', duration: '4:19', bpm: 168 }],
      tagline: 'Татарская вокальная музыка: сгенерировано через ИИ, отобрано и собрано вручную.',
    },
    {
      slug: 'har-ken-matur',
      label: 'Сингл',
      shortTitle: 'Һәр Көн Матур',
      techTags: 'Alternative R&B · Tatar vocal · 86 BPM',
      title: 'Һәр Көн Матур',
      artist: 'Яз Җиле',
      releaseKind: 'single',
      imprint: MusicAlbumsService.LABEL.name,
      projectAlias: 'Yaz Cile',
      projectNote: 'Четыре сезона спорят, кто лучше; вывод — плохой погоды нет.',
      artistSlug: 'yaz-cile',
      description:
        'Татарский альт-R&B про четыре сезона: они спорят, чья пора лучше, а спор кончается выводом — плохой погоды не бывает.',
      facts: '4:16 · татарский альт-R&B',
      releaseDate: '2026-11-30',
      coverUrl: './music/har-ken-matur/cover.jpg',
      detailUrl: './music/har-ken-matur.html',
      embeds: [
        {
          provider: 'yandex',
          label: 'Яндекс Музыка',
          embedUrl: 'https://music.yandex.ru/iframe/#/album/45100674',
          href: 'https://music.yandex.ru/album/45100674',
          height: 280,
        },
        {
          provider: 'spotify',
          label: 'Spotify',
          embedUrl: 'https://open.spotify.com/embed/track/0Jdzmlv9nmpilsmidfvDOr',
          href: 'https://open.spotify.com/track/0Jdzmlv9nmpilsmidfvDOr',
          height: 152,
        },
        {
          provider: 'deezer',
          label: 'Deezer',
          embedUrl: 'https://widget.deezer.com/widget/dark/album/1151464401',
          href: 'https://www.deezer.com/album/1151464401',
          height: 400,
        },
        {
          provider: 'apple',
          label: 'Apple Music',
          embedUrl: 'https://embed.music.apple.com/us/album/6837576656',
          href: 'https://music.apple.com/us/album/6837576656',
          height: 400,
        },
      ],
      links: [
        { label: 'VK Музыка', href: 'https://vk.ru/audio-2001173712_157173712' },
        { label: 'Звук', href: 'https://zvuk.com/track/191385325' },
        { label: 'Amazon Music', href: 'https://music.amazon.co.uk/tracks/B0HSBTJ81Y/' },
        { label: 'Qobuz', href: 'https://www.qobuz.com/ca-en/album/-/zxa9skfpvehys' },
        { label: 'MTS Music', href: 'https://music.mts.ru/artist/27023326/albums/45100674/158638507' },
        { label: 'YouTube Music', href: 'https://www.youtube.com/watch?v=mRXe8cNdS7U' },
        { label: 'Все витрины (band.link)', href: 'https://band.link/HarKenMatur' },
      ],
      tracks: [{ n: 1, title: 'Һәр Көн Матур', duration: '4:16', bpm: 86 }],
      tagline: 'Татарская вокальная музыка: сгенерировано через ИИ, отобрано и собрано вручную.',
    },
    {
      slug: 'meng-tapqir-qaytam',
      label: 'Сингл',
      shortTitle: 'Мең тапкыр кайтам',
      techTags: 'Orchestral · Tatar vocal · 76 BPM',
      title: 'Мең тапкыр кайтам',
      artist: 'Йорт Кояшы',
      releaseKind: 'single',
      imprint: MusicAlbumsService.LABEL.name,
      projectAlias: 'Yort Qoyaşı',
      projectNote: 'Тысяча попыток вернуть её — не потому что легко.',
      artistSlug: 'yort-qoyasy',
      description:
        'Татарская оркестровая баллада: герой умеет вернуться во времени, чтобы уберечь её, и возвращается тысячу раз — не потому что легко, а потому что любовь настоящая.',
      facts: '4:52 · оркестровая баллада',
      releaseDate: '2026-11-30',
      coverUrl: './music/meng-tapqir-qaytam/cover.jpg',
      detailUrl: './music/meng-tapqir-qaytam.html',
      embeds: [
        {
          provider: 'yandex',
          label: 'Яндекс Музыка',
          embedUrl: 'https://music.yandex.ru/iframe/#/album/45125459',
          href: 'https://music.yandex.ru/album/45125459',
          height: 280,
        },
        {
          provider: 'spotify',
          label: 'Spotify',
          embedUrl: 'https://open.spotify.com/embed/track/4iSK20RgGxIC75KrAzacXc',
          href: 'https://open.spotify.com/track/4iSK20RgGxIC75KrAzacXc',
          height: 152,
        },
        {
          provider: 'deezer',
          label: 'Deezer',
          embedUrl: 'https://widget.deezer.com/widget/dark/album/1153006111',
          href: 'https://www.deezer.com/album/1153006111',
          height: 400,
        },
        {
          provider: 'apple',
          label: 'Apple Music',
          embedUrl: 'https://embed.music.apple.com/us/album/6838317558',
          href: 'https://music.apple.com/us/album/6838317558',
          height: 400,
        },
      ],
      links: [
        { label: 'VK Музыка', href: 'https://vk.ru/audio-2001268473_157268473' },
        { label: 'Звук', href: 'https://zvuk.com/track/191502126' },
        { label: 'Amazon Music', href: 'https://music.amazon.co.uk/tracks/B0HSLTZS22/' },
        { label: 'Qobuz', href: 'https://www.qobuz.com/ca-en/album/-/oihjxhl8t7kuy' },
        { label: 'MTS Music', href: 'https://music.mts.ru/artist/27033085/albums/45125459/158703781' },
        { label: 'YouTube Music', href: 'https://www.youtube.com/watch?v=upYrIiLXzQo' },
        { label: 'Все витрины (band.link)', href: 'https://band.link/MengTapqirQaytam' },
      ],
      tracks: [{ n: 1, title: 'Мең тапкыр кайтам', duration: '4:52', bpm: 76 }],
      tagline: 'Татарская вокальная музыка: сгенерировано через ИИ, отобрано и собрано вручную.',
    },
    {
      slug: 'bez-da-bar',
      label: 'Сингл',
      shortTitle: 'Без дә бар',
      techTags: 'Dance-pop · Tatar vocal · 122 BPM',
      title: 'Без дә бар',
      artist: 'Экран Арты',
      releaseKind: 'single',
      imprint: MusicAlbumsService.LABEL.name,
      projectAlias: 'Ekran Artı',
      projectNote: 'Поколение, которое живёт онлайн и хочет, чтобы его услышали.',
      artistSlug: 'ekran-arti',
      description:
        'Татарский dance-pop группы Экран Арты: улыбка на экране и непогода внутри, припев-кричалка «мы тоже здесь», который тянут много голосов.',
      facts: '3:07 · татарский dance-pop',
      // Дата релиза — 01.12.2026 (§Релиз листа); статус площадки — Live с того же дня.
      releaseDate: '2026-12-01',
      coverUrl: './music/bez-da-bar/cover.jpg',
      detailUrl: './music/bez-da-bar.html',
      embeds: [
        {
          provider: 'yandex',
          label: 'Яндекс Музыка',
          embedUrl: 'https://music.yandex.ru/iframe/#/album/45100598',
          href: 'https://music.yandex.ru/album/45100598',
          height: 280,
        },
        {
          provider: 'spotify',
          label: 'Spotify',
          embedUrl: 'https://open.spotify.com/embed/track/3oPG21U5oCRBLvwiLbI6CS',
          href: 'https://open.spotify.com/track/3oPG21U5oCRBLvwiLbI6CS',
          height: 152,
        },
        {
          provider: 'deezer',
          label: 'Deezer',
          embedUrl: 'https://widget.deezer.com/widget/dark/album/1151477231',
          href: 'https://www.deezer.com/album/1151477231',
          height: 400,
        },
        {
          provider: 'apple',
          label: 'Apple Music',
          embedUrl: 'https://embed.music.apple.com/us/album/6837577365',
          href: 'https://music.apple.com/us/album/6837577365',
          height: 400,
        },
      ],
      // Звук и Qobuz на 01.12 адреса не принесены — как появятся, лягут сюда же.
      links: [
        { label: 'VK Музыка', href: 'https://vk.ru/audio-2001173812_157173812_3ba1aa915747de3db5' },
        { label: 'Amazon Music', href: 'https://music.amazon.co.uk/tracks/B0HSBNZPYQ/' },
        { label: 'MTS Music', href: 'https://music.mts.ru/artist/27023323/albums/45100598/158638426' },
        { label: 'YouTube Music', href: 'https://www.youtube.com/watch?v=qhwJXhOpKGQ' },
        { label: 'Все витрины (band.link)', href: 'https://band.link/BezDaBar' },
      ],
      tracks: [{ n: 1, title: 'Без дә бар', duration: '3:07', bpm: 122 }],
      tagline: 'Татарская вокальная музыка: сгенерировано через ИИ, отобрано и собрано вручную.',
    },
    {
      slug: 'wake',
      label: 'Альбом',
      shortTitle: 'Wake',
      techTags: 'Lo-fi soul · Instrumental · Tatar folk',
      title: 'Wake',
      artist: 'EndyKaufman',
      releaseKind: 'album',
      imprint: MusicAlbumsService.LABEL.name,
      projectAlias: null,
      projectNote: null,
      artistSlug: null,
      // Темп и тональности остаются в tracks[].bpm: по ним фон не выбирают.
      description:
        'Лоу-фай soul без пения: 12 инструментальных треков, 26 минут. Электропиано, тёплый бас, мягкие ударные, а сверху татарский слой - курай ведёт припев, баян отвечает. Это музыка для долгих часов за клавиатурой: под неё пишут код, учатся и дочитывают вечер. Начало тихое, середина подвижная, финал снова стихает.',
      facts: '12 треков · 26 минут',
      releaseDate: '2026-12-29',
      coverUrl: './music/wake/cover.jpg',
      detailUrl: './music/wake.html',
      embeds: [
        {
          provider: 'yandex',
          label: 'Яндекс Музыка',
          embedUrl: 'https://music.yandex.ru/iframe/#/album/45746882',
          href: 'https://music.yandex.ru/album/45746882',
          height: 560,
        },
        {
          provider: 'spotify',
          label: 'Spotify',
          embedUrl: 'https://open.spotify.com/embed/album/7eIgsZ2YOCHxHUC3hAbowt',
          href: 'https://open.spotify.com/album/7eIgsZ2YOCHxHUC3hAbowt',
          height: 560,
        },
        {
          provider: 'soundcloud',
          label: 'SoundCloud',
          embedUrl:
            'https://w.soundcloud.com/player/?url=https%3A%2F%2Fsoundcloud.com%2Fendykaufman%2Fsets%2Fwake' +
            '&color=%23ff5500&auto_play=false&hide_related=true&show_comments=false' +
            '&show_user=true&show_reposts=false&show_teaser=false',
          href: 'https://soundcloud.com/endykaufman/sets/wake',
          height: 540,
        },
      ],
      // В links - витрины, которые не встают плеером; YouTube Music у этого
      // релиза адресом не подтверждена, поэтому её карточки нет.
      links: [
        { label: 'VK Музыка', href: 'https://vk.ru/music/album/-2000708561_30708561_f9c39e2adaab423935' },
        { label: 'Apple Music', href: 'https://music.apple.com/us/album/wake/6852982090' },
        { label: 'Deezer', href: 'https://www.deezer.com/ru/album/1179197091' },
        { label: 'Звук', href: 'https://zvuk.com/release/54699273' },
        { label: 'MTS Music', href: 'https://music.mts.ru/artist/26871345/albums/45746882' },
        { label: 'Amazon Music', href: 'https://music.amazon.co.uk/albums/B0HY25SCH4' },
        { label: 'Qobuz', href: 'https://www.qobuz.com/ca-en/album/wake-endykaufman/himo5l4pusxrs' },
        { label: 'Все витрины (band.link)', href: 'https://band.link/EKWake' },
      ],
      // Длительности - колонка «Длит.» листа music/wake/metadata.md (ffprobe по
      // WAV пакета), BPM - свёрнутый замер сайдкаров источника.
      tracks: [
        { n: 1, title: 'Soul Waking', duration: '2:32', bpm: 71 },
        { n: 2, title: 'Native Light', duration: '2:27', bpm: 75 },
        { n: 3, title: 'Open Sky', duration: '2:22', bpm: 77 },
        { n: 4, title: 'Steady Power', duration: '1:36', bpm: 83 },
        { n: 5, title: 'Come Dance', duration: '2:22', bpm: 89 },
        { n: 6, title: 'Tulips', duration: '3:25', bpm: 91 },
        { n: 7, title: 'Volga Soul', duration: '2:02', bpm: 96 },
        { n: 8, title: 'Sunward', duration: '1:53', bpm: 99 },
        { n: 9, title: 'Spark', duration: '1:22', bpm: 107 },
        { n: 10, title: 'Whole Heart', duration: '1:24', bpm: 92 },
        { n: 11, title: 'Calm', duration: '2:45', bpm: 76 },
        { n: 12, title: 'Wake Reprise', duration: '1:52', bpm: 72 },
      ],
      tagline: MusicAlbumsService.LABEL.tagline,
    },
    {
      slug: 'sine-kottam',
      label: 'Альбом',
      shortTitle: 'Сине көттем',
      techTags: 'Orchestral · Tatar vocal · ballads',
      title: 'Сине көттем',
      artist: 'Йорт Кояшы',
      releaseKind: 'album',
      imprint: MusicAlbumsService.LABEL.name,
      projectAlias: 'Yort Qoyaşı',
      projectNote: 'Пять баллад об одном расстоянии: кто-то его проходит, кто-то ждёт.',
      artistSlug: 'yort-qoyasy',
      // Описание - русский блок §«Тексты наружу» релизного листа, сокращённый до
      // карточки. Чужих витрин здесь нет и быть не может: релиз в них ещё не лежит.
      description:
        'Первый альбом группы Йорт Кояшы: пять татарских баллад, 25 минут, и все пять держатся одной дороги. Кто-то уходит с неба к своему, кто-то возвращается к той, которая помогла первой, двое идут друг к другу через испытания, двое бегут по чужой земле, а птица получает волю и летит на родину. Ждёт в каждой песне другой человек, идёт - один и тот же. Финал самый тихий: последняя песня тише той, с которой началась.',
      facts: '5 треков · 25 минут',
      // Дата из поля `Release Date/Time` листа (31.12.2026); фактическая выкладка
      // на площадках наступит позже - плееры и витрины встанут вместе с адресами.
      releaseDate: '2026-12-31',
      coverUrl: './music/sine-kottam/cover.jpg',
      detailUrl: './music/sine-kottam.html',
      // Адреса §Площадки листа от 31.12.2026: релиз `Live`, витрины подтверждены
      // пробой смены (Apple и Deezer - API, остальные - словом Endy). SoundCloud
      // в листе не заведён, поэтому сета нет ни здесь, ни на странице.
      embeds: [
        {
          provider: 'yandex',
          label: 'Яндекс Музыка',
          embedUrl: 'https://music.yandex.ru/iframe/#/album/45751625',
          href: 'https://music.yandex.ru/album/45751625',
          height: 560,
        },
        {
          provider: 'spotify',
          label: 'Spotify',
          embedUrl: 'https://open.spotify.com/embed/album/2ImFnpFwnmLGmyVS1Iw9TZ',
          href: 'https://open.spotify.com/album/2ImFnpFwnmLGmyVS1Iw9TZ',
          height: 560,
        },
        {
          provider: 'deezer',
          label: 'Deezer',
          embedUrl: 'https://widget.deezer.com/widget/dark/album/1179353681',
          href: 'https://www.deezer.com/album/1179353681',
          height: 400,
        },
        {
          provider: 'apple',
          label: 'Apple Music',
          embedUrl: 'https://embed.music.apple.com/us/album/6853066977',
          href: 'https://music.apple.com/us/album/6853066977',
          height: 400,
        },
      ],
      links: [
        { label: 'VK Музыка', href: 'https://vk.ru/music/album/-2000712838_30712838_e71f6018ff0e5cf189' },
        { label: 'Звук', href: 'https://zvuk.com/release/54704030' },
        { label: 'MTS Music', href: 'https://music.mts.ru/artist/27033085/albums/45751625' },
        { label: 'Qobuz', href: 'https://www.qobuz.com/ca-en/album/-/x5z0rc5d6aly7' },
        { label: 'Amazon Music', href: 'https://music.amazon.co.uk/albums/B0HY32WTB6' },
        {
          label: 'YouTube Music',
          href: 'https://www.youtube.com/playlist?list=OLAK5uy_lip8Zf73mNbCho2Plx-fSGi9BUstgEueo',
        },
        { label: 'Все витрины (band.link)', href: 'https://band.link/SineKottem' },
      ],
      // Длительности - колонка «Длит.» трек-листа листа (ffprobe по mp3 источника,
      // сумма 1544,304 с = 25:44). Колонок `BPM` и `Тональность` в листе нет.
      tracks: [
        { n: 1, title: 'Зөһрә йолдызы', duration: '5:48' },
        { n: 2, title: 'Тылсымлы боҗра', duration: '4:37' },
        { n: 3, title: 'Алпамша һәм Сандугач', duration: '4:59' },
        { n: 4, title: 'Етем һәм явыз хан', duration: '5:19' },
        { n: 5, title: 'Сандугач', duration: '5:01' },
      ],
      tagline: 'Татарская вокальная музыка: сгенерировано через ИИ, отобрано и собрано вручную.',
    },
  ];

  /**
   * Плейлисты лендинга: объекты, которые собраны на самих площадках из уже
   * выложенных синглов. Это НЕ релиз конвейера - у них нет WAV-пака, своего
   * арта и Content ID, поэтому здесь живут только адрес площадки, iframe и
   * ссылки на страницы релизов-источников. Источник истины по адресам -
   * `tmp/videoblog/songs/PLAYLISTS.md` §«Адреса 05.12.2026».
   *
   * Обложку плейлиста не выдумываем: коллажа из четырёх обложек в репозитории
   * нет, поэтому `coverUrl` остаётся пустым и фронтенд подставляет обложку
   * первого трека состава как визуальный якорь (не как подтверждённый арт).
   */
  private static readonly PLAYLISTS: LandingMusicPlaylistDto[] = [
    {
      slug: 'ii-pesni-hamitova-ilyshata',
      label: 'Плейлист',
      shortTitle: 'ИИ песни Хамитова Ильшата',
      title: 'ИИ песни Хамитова Ильшата',
      description:
        'Четыре татарские ИИ-песни в одном плейлисте: «Бүре йөрәге», «Һәр Көн Матур», «Мең тапкыр кайтам», «Без дә бар». Каждая выходила отдельным синглом под своей группой, стили разные; здесь они идут подряд.',
      facts: '4 трека · 16 минут · 5 площадок',
      // Плейлист собран 05.12.2026 после того, как четыре сингла легли на витрины.
      releaseDate: '2026-12-05',
      coverUrl: '',
      detailUrl: './music/playlists/ii-pesni-hamitova-ilyshata.html',
      // Фрейминг подтверждён замером на двух площадках: Яндекс отдаёт живой
      // плеер по адресу `iframe/playlists/<uuid>` (именно путь с uuid, а не
      // альбомный `iframe/#/album`), Spotify embed отдаёт и адрес, и 4 track-id.
      // Дефолт — Яндекс как первая позиция. VK/Звук/КИОН закрыты captcha или
      // оболочкой без названия, поэтому идут только в links.
      embeds: [
        {
          provider: 'yandex',
          label: 'Яндекс Музыка',
          embedUrl: 'https://music.yandex.ru/iframe/playlists/8f3ea167-f79d-baf5-8aa5-ce19e3d8b266',
          href: 'https://music.yandex.ru/playlists/8f3ea167-f79d-baf5-8aa5-ce19e3d8b266',
          height: 400,
        },
        {
          provider: 'spotify',
          label: 'Spotify',
          embedUrl: 'https://open.spotify.com/embed/playlist/1qONaUjH2ylH6AeYIW86LE',
          href: 'https://open.spotify.com/playlist/1qONaUjH2ylH6AeYIW86LE',
          height: 400,
        },
      ],
      links: [
        {
          label: 'VK Музыка',
          href: 'https://vk.ru/music/playlist/6199487_21262594_409bc9da8809b4f750',
        },
        { label: 'Звук', href: 'https://zvuk.com/playlist/16401244' },
        {
          label: 'КИОН Музыка',
          href: 'https://music.mts.ru/custom-playlist/2472747281/d08b9a0f-627e-8406-be44-e69663f0d317',
        },
      ],
      // Порядок = порядок треков в плейлисте; длительности сняты из §Площадки
      // соответствующих листов групп в tmp/videoblog/songs/.
      entries: [
        { releaseSlug: 'bure-yorage', title: 'Бүре йөрәге', artist: 'Канатсыз', duration: '4:19' },
        { releaseSlug: 'har-ken-matur', title: 'Һәр Көн Матур', artist: 'Яз Җиле', duration: '4:16' },
        { releaseSlug: 'meng-tapqir-qaytam', title: 'Мең тапкыр кайтам', artist: 'Йорт Кояшы', duration: '4:52' },
        { releaseSlug: 'bez-da-bar', title: 'Без дә бар', artist: 'Экран Арты', duration: '3:07' },
      ],
    },
  ];

  /** Просто конфигурация — без внешних ходов и кэшей. */
  getAllAlbums(): LandingMusicAlbumsResponse {
    return {
      albums: MusicAlbumsService.ALBUMS,
      label: MusicAlbumsService.LABEL,
      playlists: MusicAlbumsService.PLAYLISTS,
    };
  }
}
