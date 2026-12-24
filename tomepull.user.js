// ==UserScript==
// @name         TomePull — Universal WebNovel to TXT
// @namespace    tomepull
// @version      1.0.0
// @description  Web romanı ve hikâye sitelerinde bölümleri sırayla çekip reklamsız, temiz tek bir .txt dosyası olarak indirir.
// @match        *://*/*
// @grant        GM.getValue
// @grant        GM.setValue
// @inject-into  content
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const HOST_ID = 'tomepull-host';
  const OPEN_HASH = '#tomepull'; // adresin sonuna yazılınca panel her sitede zorla açılır

  if (window.top !== window.self || !document.body || document.contentType !== 'text/html') return;
  if (document.documentElement.hasAttribute('data-tomepull')) return;
  document.documentElement.setAttribute('data-tomepull', '');

  const CONFIG = {
    delayMs: 1200, // istekler arası varsayılan bekleme
    minDelayMs: 300,
    maxDelayMs: 60000,
    jitterMs: 400, // isteğe bağlı rastgele ek bekleme: 0..400 ms
    timeoutMs: 30000, // tek bir isteğin azami süresi
    backoffMs: [3000, 6000], // yeniden deneme beklemeleri (en fazla 2 kez)
    maxRetryAfterMs: 60000, // sunucunun Retry-After isteğine uyulacak üst sınır
    minContentChars: 200, // bir kapsayıcının "yeterli" sayılması için gereken metin
    minStoryChars: 1500, // otomatik görünürlük için "uzun hikâye metni" eşiği
    minListLinks: 5, // otomatik algılanan bölüm listesi için alt sınır
    previewChars: 500,
    revokeMs: 10000, // blob URL'sini serbest bırakma gecikmesi
    pauseAfterFailures: 3, // liste modunda art arda bu kadar geçici hata olursa duraklat
    crawlDefault: 50
  };

  /* ======================================================================
   * 1. SİTE ADAPTÖRLERİ
   *
   * Yeni site eklemek için diziye bir nesne eklemek yeterlidir. Alanlar:
   *   name          Panelde görünen ad
   *   hosts         Alan adı deseni (varsa)
   *   fingerprint   Alan adından bağımsız tema izi: CSS seçicisi (varsa)
   *   toc           İçindekiler sayfasını tanıyan CSS seçicisi veya (doc, url) => boolean
   *   list          Bölüm bağlantısı seçicileri (sonuç veren ilki kullanılır)
   *   openToc       Liste ancak bir sekmeye dokununca yükleniyorsa o sekmenin seçicisi
   *   strictList    true: list sonuç vermezse otomatik algılamaya geçilmez
   *   collect       list yerine özel toplayıcı: (doc, url) => [{ href, title }]
   *   label         Bağlantının içindeki başlık öğesi
   *   titleAttr     true: label yoksa önce title="" özniteliği okunur
   *   reading       "Kaldığım yer" işaretini taşıyan liste öğesi seçicisi
   *   readingId     (doc) => kaldığım bölümün data-chapter-id değeri
   *   paged         Liste birden çok sayfaya bölünmüşse sayfalama öğesinin seçicisi
   *   serverToc     true: site listeyi JS ile kısaltır; tam liste sunucudan yeniden okunur
   *   bookTitle / chapterTitle / content / next / remove   İlgili öğelerin seçicileri
   *   slug          (doc, url) => dosya adı kökü
   * Eksik kalan her alan için otomatik algılama devreye girer.
   * ==================================================================== */

  const ADAPTERS = [
    {
      name: 'NovelPing',
      hosts: /(?:^|\.)novelping\.com$/i,
      toc: (doc, url) => /^\/(?:book|novel)\/[^/]+\/?$/.test(url.pathname),
      // querySelectorAll, <template> içeriğine girmez; şablon öğeleri listeye karışmaz.
      list: ['#tab-chapters #list-chapter [data-chapter-archive-grid] li[data-chapter-item] a[href]'],
      strictList: true,
      // Sekme açılmadan sayfada yalnızca ilk 30 bölüm vardır (data-first-chapters-grid).
      openToc: '#novel-detail-tabs a[href="#tab-chapters"]',
      label: '.chapter-title',
      titleAttr: true,
      reading: '.chapter-list-item--reading',
      readingId: (doc) => {
        const list = doc.querySelector('#list-chapter[data-continue-chapter-id]');
        return list ? list.getAttribute('data-continue-chapter-id') : '';
      },
      bookTitle: [
        '.col-info-desc [itemprop="name"]', '.col-info-desc h3.title', '.col-info-desc h1',
        'a.novel-link', 'a.novel-title', '.novel-title'
      ],
      slug: (doc, url) => {
        const modal = doc.querySelector('#novel-feedback-modal[data-novel-id]');
        const path = /^\/(?:book|novel)\/([^/]+)/.exec(url.pathname);
        return (modal && modal.getAttribute('data-novel-id')) || (path ? path[1] : '');
      },
      chapterTitle: ['.chr-title .chr-text', '.chr-title', '.chapter-title'],
      content: ['#chr-content', '.chr-c'],
      next: ['a[data-chapter-nav="next"]', '#next_chap'],
      remove: ['.js-ad-slot', '.unlock-buttons']
    },
    {
      name: 'RoyalRoad',
      hosts: /(?:^|\.)royalroad\.com$/i,
      toc: '#chapters tbody tr td:first-child a',
      list: ['#chapters tbody tr td:first-child a'],
      serverToc: true,
      bookTitle: ['.fic-title h1', 'h1[property="name"]', '.fic-header h2'],
      chapterTitle: ['.fic-header h1', 'h1.font-white'],
      content: ['.chapter-inner.chapter-content', '.chapter-content']
    },
    {
      name: 'ScribbleHub',
      hosts: /(?:^|\.)scribblehub\.com$/i,
      toc: '.toc_ol',
      list: ['.toc_ol li.toc_w a'],
      paged: '#pagination-mesh-toc, .pagination',
      bookTitle: ['.fic_title', '.chp_byauthor a'],
      chapterTitle: ['.chapter-title'],
      content: ['#chp_raw'],
      next: ['a.btn-next', '.btn-next']
    },
    {
      name: 'AO3',
      hosts: /(?:^|\.)archiveofourown\.(?:org|com|net)$/i,
      toc: '#chapter_index, ol.chapter.index, #chapters .userstuff',
      // AO3'te bölüm listesi bağlantı değil, #chapter_index içindeki açılır menünün seçenekleridir.
      collect: (doc, url) => {
        const work = /\/works\/(\d+)/.exec(url.pathname);
        if (!work) return [];
        const base = `/works/${work[1]}`;
        const tidy = (text) => text.replace(/^\s*\d+\.\s*/, '');
        const options = Array.from(doc.querySelectorAll('#chapter_index option[value]'));
        if (options.length) {
          return options.map((o) => ({ href: `${base}/chapters/${o.value}`, title: tidy(o.textContent) }));
        }
        const links = Array.from(doc.querySelectorAll('ol.chapter.index li a, #chapter_index li a[href*="/chapters/"]'));
        if (links.length) return links.map((a) => ({ href: a.getAttribute('href'), title: tidy(a.textContent) }));
        const heading = doc.querySelector('h2.title.heading');
        return doc.querySelector('#chapters .userstuff')
          ? [{ href: base, title: heading ? heading.textContent : '' }]
          : [];
      },
      bookTitle: ['h2.title.heading', 'h2.heading a[href*="/works/"]'],
      chapterTitle: ['#chapters .chapter.preface h3.title', '#chapters h3.title'],
      content: ['#chapters [role="article"]', '#chapters .userstuff'],
      next: ['li.chapter.next a'],
      remove: ['.landmark']
    },
    {
      name: 'WordPress Madara / LightNovel',
      fingerprint:
        '.wp-manga-chapter, #manga-chapters-holder, .reading-content, body[class*="wp-manga"], .eplister, .epcontent',
      toc: '.wp-manga-chapter, #manga-chapters-holder, .eplister',
      list: ['.wp-manga-chapter a', '.eplister li a'],
      label: '.epl-title',
      bookTitle: ['.post-title h1', '.post-title h3', '.breadcrumb li:nth-last-child(2) a', '.allc a'],
      chapterTitle: ['#chapter-heading', '.epheader .entry-title', '.breadcrumb li.active'],
      content: ['.reading-content .text-left', '.reading-content', '.epcontent', '.text-left'],
      next: ['a.next_page', '.nav-next a', '.naveps a[rel="next"]'],
      remove: ['#text-chapter-toolbar', '.wp-manga-nav', '.chapter-warning', '.manga-title-badges']
    },
    {
      name: 'NovelBin / NovelFull / BoxNovel',
      hosts:
        /(?:^|\.)(?:novel-?bin|allnovelbin|novelfull?|all-?novelfull|readnovelfull|topnovelfull|boxnovelfull|boxnovel|allnovel|novel-?next|novelnextz|novlove|novelusb|novelarrow|noveltrust|novelmax)\.[a-z.]+$/i,
      fingerprint: '#list-chapter, ul.list-chapter, #chr-content, .chr-c, #chapter-content + .chapter-nav, #next_chap',
      toc: '#list-chapter, .list-chapter',
      list: ['#list-chapter .list-chapter a', '.list-chapter a', '#list-chapter a'],
      openToc: '#novel-detail-tabs a[href="#tab-chapters"], #tab-chapters-title',
      label: '.chapter-title, .nchr-text, .chapter-text',
      titleAttr: true,
      paged: '#list-chapter .pagination, ul.pagination',
      bookTitle: ['.col-info-desc h3.title', '.books h3.title', 'h3.title', 'a.novel-link', 'a.novel-title', '.novel-title', 'a.truyen-title', '.truyen-title'],
      chapterTitle: ['.chr-title .chr-text', '.chr-title', '.chapter-title'],
      content: ['#chr-content', '.chr-c', '#chapter-content', '.chapter-c'],
      next: ['#next_chap', 'a[data-chapter-nav="next"]'],
      remove: ['.unlock-buttons', '.novel_online']
    }
  ];

  /* ======================================================================
   * 2. Küçük yardımcılar
   * ==================================================================== */

  /** Görünmez karakterleri atar, tüm boşlukları tek boşluğa indirir. */
  function cleanInline(text) {
    return String(text == null ? '' : text)
      .replace(/[\u200B\u2060\uFEFF\u00AD]/g, '')
      .replace(/([a-z])[\u200C\u200D]+(?=[a-z])/gi, '$1') // Latin harfleri arasına gizlenenler
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** Başlık karşılaştırması için: küçük harf, düz tırnak, sondaki ":" ve "." yok. */
  function comparable(text) {
    return cleanInline(text)
      .toLowerCase()
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2013\u2014]/g, '-')
      .replace(/[\s.:]+$/, '');
  }

  function textLength(node) {
    return cleanInline(node.textContent).length;
  }

  function safeDecode(text) {
    try {
      return decodeURIComponent(text);
    } catch (_) {
      return text;
    }
  }

  function slugify(text) {
    return cleanInline(text)
      .replace(/[\u0130\u0131]/g, 'i') // Türkçe İ ve ı
      .normalize('NFKD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase()
      .replace(/['\u2019]/g, '')
      .replace(/[^\p{L}\p{N}_]+/gu, '-')
      .slice(0, 80)
      .replace(/^-+|-+$/g, '');
  }

  /** Geçersiz bir seçici (ör. kullanıcı kuralı) sayfayı çökertmesin. */
  function queryAll(scope, selector) {
    try {
      return Array.from(scope.querySelectorAll(selector));
    } catch (_) {
      return [];
    }
  }

  function baseUrlOf(doc, pageUrl) {
    const base = doc.querySelector('base[href]');
    try {
      return base ? new URL(base.getAttribute('href'), pageUrl).href : pageUrl;
    } catch (_) {
      return pageUrl;
    }
  }

  /** Mutlak, #parçasız adres döndürür; gezinilemeyen bağlantılarda null. */
  function normalizeUrl(href, base) {
    if (!href || /^\s*(?:#|javascript:|mailto:)/i.test(href)) return null;
    try {
      const url = new URL(href.trim(), base);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
      // http:// veya www. farkı yüzünden istek engellenmesin: aynı siteyse origin'i eşitle.
      const bare = (host) => host.replace(/^www\./, '');
      if (bare(url.hostname) === bare(location.hostname)) {
        url.protocol = location.protocol;
        url.host = location.host;
      }
      url.hash = '';
      return url.href;
    } catch (_) {
      return null;
    }
  }

  /** İptal edildiğinde hata fırlatmadan hemen dönen bekleme. */
  function sleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      signal.addEventListener('abort', finish);
    });
  }

  /** Sayfa arka plandaysa öne gelene kadar (veya iptale kadar) bekler. */
  function waitUntilVisible(signal) {
    return new Promise((resolve) => {
      if (!document.hidden || signal.aborted) {
        resolve();
        return;
      }
      const check = () => {
        if (document.hidden && !signal.aborted) return;
        document.removeEventListener('visibilitychange', check);
        signal.removeEventListener('abort', check);
        resolve();
      };
      document.addEventListener('visibilitychange', check);
      signal.addEventListener('abort', check);
    });
  }

  const pad2 = (n) => String(n).padStart(2, '0');
  const formatNumber = (n) => n.toLocaleString('tr-TR');

  function formatDuration(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (hours) return `${hours} sa ${pad2(minutes)} dk`;
    if (minutes) return `${minutes} dk ${pad2(seconds)} sn`;
    return `${seconds} sn`;
  }

  function formatDate(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
      `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  }

  /** Stil ekler, geri alma işlevi döndürür. CSP'den etkilenmeyen yöntem önce denenir. */
  function mountStyle(target, css) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      target.adoptedStyleSheets = [...target.adoptedStyleSheets, sheet];
      return () => {
        target.adoptedStyleSheets = Array.from(target.adoptedStyleSheets).filter((item) => item !== sheet);
      };
    } catch (_) {
      const style = document.createElement('style'); // iPadOS 16.4 öncesi
      style.textContent = css;
      (target.head || target).appendChild(style);
      return () => style.remove();
    }
  }

  /* ======================================================================
   * 3. Site hafızası (alan adı başına localStorage) ve genel ayar (GM deposu)
   * ==================================================================== */

  const site = {
    key: `tomepull:${location.hostname}`,
    data: { hidden: false, list: '', content: '' },
    load() {
      try {
        const saved = JSON.parse(localStorage.getItem(this.key) || '{}');
        this.data.hidden = saved.hidden === true;
        this.data.list = typeof saved.list === 'string' ? saved.list : '';
        this.data.content = typeof saved.content === 'string' ? saved.content : '';
      } catch (_) {
        // Depolama kapalı ya da kayıt bozuk: varsayılanlarla devam.
      }
    },
    /** Kayıt kalıcı olduysa true döner; olmadıysa kural yalnızca bu sayfada geçerlidir. */
    save(changes) {
      Object.assign(this.data, changes);
      try {
        if (this.data.hidden || this.hasRules()) localStorage.setItem(this.key, JSON.stringify(this.data));
        else localStorage.removeItem(this.key);
        return true;
      } catch (_) {
        return false;
      }
    },
    hasRules() {
      return Boolean(this.data.list || this.data.content);
    }
  };

  // localStorage her sitede ayrıdır; "her sitede göster" ayarı bu yüzden eklentinin
  // kendi deposunda durur. Depo yoksa ya da yanıt vermezse ayar kapalı kabul edilir.
  const everywhere = {
    available: typeof GM !== 'undefined' && Boolean(GM) && typeof GM.getValue === 'function' && typeof GM.setValue === 'function',
    on: false,
    async load() {
      if (!this.available) return;
      try {
        const timeout = new Promise((resolve) => setTimeout(() => resolve(false), 3000));
        this.on = (await Promise.race([GM.getValue('showEverywhere', false), timeout])) === true;
      } catch (_) {
        this.on = false;
      }
    },
    async save(on) {
      this.on = on;
      await GM.setValue('showEverywhere', on);
    }
  };

  /* ======================================================================
   * 4. Metin ayıklama
   * ==================================================================== */

  // Adaptör ya da kayıtlı kural sonuç vermezse denenen yaygın kapsayıcılar.
  const CONTENT_SELECTORS = [
    '#chr-content', '.chr-c', '#chapter-content', '.chapter-content', '.chapter-c', '.reading-content',
    '[data-chapter-content]', 'article .content', 'main article', '#chaptercontent', '#chapter-container',
    '.chapter-body', '.chapter-text', '.entry-content', '.epcontent'
  ];

  // Kesin arayüz/reklam öğeleri: koşulsuz silinir.
  const NOISE_SELECTOR = [
    'script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed', 'link', 'meta',
    'button', 'form', 'input', 'select', 'textarea', 'svg', 'canvas', 'video', 'audio',
    'nav', 'footer', 'aside', 'ins.adsbygoogle',
    '.ads', '.adsbygoogle', '.js-ad-slot', '.unlock-buttons', '.novel_online',
    '.chapter-nav', '.chr-nav', '.chapter-navigation', '.nav-chapter', '.nav-buttons', '.btn-group',
    '.pagination', '.breadcrumb', '.modal', '.toolbar',
    '.share', '.share-buttons', '.social-share', '.sharedaddy', '.jp-relatedposts', '.addtoany_share_save_container',
    '#comments', '.comments', '.comment-list', '.fb-comments', '#disqus_thread',
    '.report', '.report-chapter', '.chapter-report', '.rating'
  ].join(',');

  // Sınıf/kimlik adının tire veya alt çizgiyle ayrılmış PARÇASINA bakılır. Düz [class*="ad-"]
  // seçicisi "read-content", "head-line", "thread-1" gibi masum adları da silerdi.
  const NOISE_NAME = new RegExp(
    '(?:^|[-_])(?:ads?|ad(?:sense|slot|unit|zone|box|space|block|container|wrapper|banner)s?|advert\\w*|sponsor\\w*|share|sharing|social|comments?|' +
      'disqus|report|feedback|related|recommend\\w*|newsletter|pagination|breadcrumbs?|popup)(?:[-_]|$)',
    'i'
  );
  const NOISE_CAMEL = /^ads?(?:[A-Z0-9]|$)/;

  // Hem style="" özniteliğinde hem de <style> kurallarının gövdesinde aranır.
  const HIDDEN_CSS = new RegExp(
    '(?:^|;)\\s*(?:display\\s*:\\s*none|visibility\\s*:\\s*(?:hidden|collapse)|' +
      'opacity\\s*:\\s*0(?:\\.0+)?\\s*(?:;|!|$)|font-size\\s*:\\s*0(?:px|em|rem|%)?\\s*(?:;|!|$)|' +
      '(?:left|top|text-indent)\\s*:\\s*-\\d{3,})',
    'i'
  );
  const HIDDEN_CLASSES = ['hidden', 'hide', 'invisible', 'd-none', 'sr-only', 'visually-hidden'];

  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'BLOCKQUOTE', 'CENTER', 'DD', 'DETAILS', 'DIV', 'DL', 'DT', 'FIGCAPTION',
    'FIGURE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'LI', 'MAIN', 'OL', 'P', 'PRE',
    'SECTION', 'SUMMARY', 'TABLE', 'TBODY', 'TFOOT', 'THEAD', 'TR', 'UL'
  ]);

  // Tek başına bir paragraf oluşturan arayüz kalıntıları (paragrafın TAMAMI eşleşmeli).
  const JUNK_PARAGRAPHS = [
    /^advertisements?$/i,
    /^sponsored(?: content)?$/i,
    /^(?:prev(?:ious)?|next)(?: chapter)?$/i,
    /^(?:önceki|sonraki) bölüm$/i,
    /^prev(?:ious)?(?: chapter)?[\s|/\u2022-]+next(?: chapter)?$/i,
    /^report (?:this )?chapter$/i,
    /^if you find any errors\b.*\b(?:report|let us know)\b.*$/i,
    /^tip:\s*you can use left, right\b.*$/i
  ];
  // Filigran cümleleri ("This chapter was copied from novelping(.)com …") hikâye paragrafının İÇİNE
  // gömülür ve her istekte değişir: "novelping dot com", Kiril harfiyle benzer harfli ya da görünmez karakterli
  // adlar … Algılama, benzer harfleri düzeltilmiş bir kopya üzerinde yapılır.
  const DOT = '\\s?(?:\\.|dot|[(\\[]\\s?(?:\\.|dot)\\s?[)\\]])\\s?';
  const DOMAIN_END = `${DOT}(?:c[o0]m|net|org|me|io|co)(?!\\w)`;
  const SITE_NAMES = [
    'novel\\W{0,3}ping', 'novel\\W{0,3}bin', 'novel\\W{0,3}arrow', 'readnovelfull', 'novelfull', 'novelnext',
    'freewebnovel', 'lightnovelpub', 'boxnovel',
    location.hostname.split('.').slice(-2).map((part) => part.replace(/[^\w-]/g, '')).join(DOT) // açık sitenin adresi
  ];
  // Site adı tek başına yetmez; cümlede bir tanıtım sözcüğü ya da ".com" da bulunmalıdır.
  const PROMO_SITE = new RegExp(`(^|[^\\w])(?:https?://)?(?:www\\.)?(?:${SITE_NAMES.join('|')})(?:${DOMAIN_END})?(?!\\w)`, 'i');
  const PROMO_WORD = new RegExp(
    `${DOMAIN_END}|\\b(?:visit|source|updates?|updated|published|latest|newest|follow|chapters?|story|hosted|read(?:ing)?)\\b`,
    'i'
  );
  // Site adı tanınmayacak kadar bozulsa da ("n0velb!n") yeterli sayılan kalıplar.
  const PROMO_PHRASE =
    /(^|[\s"”])(?:the source of this (?:chapter|content) is|get faster updates (?:on|at)|follow (?:the )?(?:current|new|newest) (?:novels|episodes|chapters) (?:on|at)|(?:new|latest) (?:novel )?chapters (?:are|is) published (?:on|at)|this (?:chapter|content) (?:is|was) (?:updated|first published|taken|copied) (?:by|on|from|first at)|(?:read|find) (?:the )?latest chapters (?:on|at))(?!\w)/i;
  // Tanıtım cümlesinin başlangıcı. Büyük harf şarttır: "she read the letter" eşleşmez.
  const PROMO_OPENER =
    /(?:The source of this (?:chapter|content|story)|This (?:chapter|story|novel|content) (?:is|was)|You(?:’|'| a)re reading|Enjoying (?:the|this) (?:story|novel|chapter)|Read (?:this|the|more|on|at|latest)|Follow (?:the|current|new|us)|Find (?:the|this|more)|Get (?:faster|the latest)|New (?:novel )?chapters|Latest chapters|For (?:more|the latest)|Support|Visit|Go to|Check out)(?!\w)/g;

  const LOOKALIKES = {
    '\u0430': 'a', '\u0435': 'e', '\u043E': 'o', '\u0440': 'p', '\u0441': 'c', '\u0445': 'x', '\u0443': 'y', '\u0456': 'i',
    '\u0455': 's', '\u0458': 'j', '\u0501': 'd', '\u04CF': 'l', '\u0578': 'n', '\u0261': 'g', '\u03BD': 'v', '\u03BF': 'o',
    '\u03C1': 'p', '\u03B1': 'a', '\u03B9': 'i', '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041C': 'M', '\u041D': 'N',
    '\u041E': 'O', '\u0420': 'P', '\u0421': 'C', '\u0422': 'T', '\u0406': 'I', '\u039D': 'N', '\u039F': 'O', '\u03A1': 'P'
  };
  /** Kiril/Yunan benzer harfleri Latin karşılığına çevirir; metnin uzunluğu değişmez. */
  const foldLookalikes = (text) => text.replace(/[\u0261\u0370-\u058F]/g, (char) => LOOKALIKES[char] || char);

  /** Sayfadaki <style> bloklarında gizlenen basit sınıf/kimlik seçicilerini bulur. */
  function findHiddenSelectors(doc) {
    const found = new Set();
    for (const style of doc.querySelectorAll('style')) {
      const css = style.textContent.replace(/\/\*[\s\S]*?\*\//g, '');
      let depth = 0;
      let start = 0;
      let prelude = '';
      for (let i = 0; i < css.length; i++) {
        if (css[i] === '{') {
          if (depth === 0) {
            prelude = css.slice(start, i).split(';').pop().trim();
            start = i + 1;
          }
          depth++;
        } else if (css[i] === '}' && depth > 0) {
          depth--;
          if (depth > 0) continue;
          const body = css.slice(start, i);
          start = i + 1;
          // @media/@supports blokları koşulludur, dikkate alınmaz.
          if (prelude.startsWith('@') || body.includes('{') || !HIDDEN_CSS.test(body)) continue;
          for (const part of prelude.split(',')) {
            const selector = part.trim();
            if (/^[\w\s.#>-]+$/.test(selector) && /[.#][\w-]+$/.test(selector)) found.add(selector);
          }
        }
      }
    }
    return Array.from(found);
  }

  /** NovelFull ailesinin, sayfa betiğiyle sonradan sildiği filigran metinleri. */
  function findWatermarks(doc) {
    const found = [];
    const pattern = /original\w*Content\.replace\(\s*(["'])((?:\\.|(?!\1)[^\\])+)\1/g;
    for (const script of doc.querySelectorAll('script:not([src])')) {
      for (const match of script.textContent.matchAll(pattern)) {
        const text = cleanInline(match[2].replace(/\\(["'\\/])/g, '$1'));
        if (text.length >= 8 && text.length <= 300) found.push(text);
      }
    }
    return found;
  }

  /** Cloudflare'in "[email protected]" diye maskelediği metni geri çözer. */
  function restoreMaskedEmails(root) {
    for (const el of root.querySelectorAll('[data-cfemail]')) {
      const hex = el.getAttribute('data-cfemail') || '';
      if (!/^(?:[0-9a-f]{2}){2,}$/i.test(hex)) continue;
      const bytes = hex.match(/../g).map((pair) => parseInt(pair, 16));
      const encoded = bytes.slice(1).map((b) => '%' + (b ^ bytes[0]).toString(16).padStart(2, '0'));
      el.textContent = safeDecode(encoded.join(''));
    }
  }

  /** Canlı sayfada, tarayıcının gerçekten gizlediği öğeleri dışarıda bırakan kopya. */
  function cloneVisible(element) {
    const clone = element.cloneNode(true);
    if (element.ownerDocument !== document || !element.isConnected) return clone;
    const copies = clone.querySelectorAll('*');
    element.querySelectorAll('*').forEach((original, i) => {
      const style = getComputedStyle(original);
      if (style.display === 'none' || style.visibility === 'hidden') copies[i].remove();
    });
    return clone;
  }

  function hasNoiseName(el) {
    const names = `${el.getAttribute('class') || ''} ${el.id || ''}`.split(/\s+/);
    return names.some((name) => name && (NOISE_NAME.test(name) || NOISE_CAMEL.test(name)));
  }

  function isHiddenElement(el) {
    if (el.hasAttribute('hidden')) return true;
    if (HIDDEN_CLASSES.some((name) => el.classList.contains(name))) return true;
    const style = el.getAttribute('style');
    return Boolean(style) && HIDDEN_CSS.test(style);
  }

  /**
   * Sezgisel eşleşmeleri siler; ama metnin `maxShare` oranından fazlası gidecekse dokunmaz.
   * (Ör. tüm hikâyeyi saran "ad-wrapper" ya da JS ile sonradan görünür yapılan içerik.)
   */
  function removeGuarded(root, elements, maxShare) {
    const limit = textLength(root) * maxShare;
    const targets = new Set(elements.filter((el) => el !== root && textLength(el) <= limit));
    const outermost = Array.from(targets).filter((el) => {
      for (let up = el.parentNode; up && up !== root; up = up.parentNode) {
        if (targets.has(up)) return false;
      }
      return true;
    });
    const total = outermost.reduce((sum, el) => sum + textLength(el), 0);
    if (total <= limit) outermost.forEach((el) => el.remove());
  }

  function stripNoise(root, page) {
    root.querySelectorAll(NOISE_SELECTOR).forEach((el) => el.remove());
    page.remove.forEach((selector) => queryAll(root, selector).forEach((el) => el.remove()));
    // Uzun <sub> metinleri filigrandır; "H2O" gibi kısa alt simgeler korunur.
    root.querySelectorAll('sub').forEach((el) => {
      if (textLength(el) > 20) el.remove();
    });

    const hidden = Array.from(root.querySelectorAll('*')).filter(
      (el) => isHiddenElement(el) || page.hiddenSelectors.some((selector) => el.matches(selector))
    );
    removeGuarded(root, hidden, 0.8);
    removeGuarded(root, Array.from(root.querySelectorAll('*')).filter(hasNoiseName), 0.5);
  }

  /** Blok öğeleri ve <br> sınırlarında bölerek paragraf listesi üretir. */
  function toParagraphs(root) {
    const paragraphs = [];
    let buffer = '';
    const flush = () => {
      const text = cleanInline(buffer);
      if (text) paragraphs.push(text);
      buffer = '';
    };
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          buffer += child.data;
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          const tag = child.tagName;
          if (tag === 'BR' || tag === 'HR') {
            flush();
          } else if (BLOCK_TAGS.has(tag)) {
            flush();
            walk(child);
            flush();
          } else {
            walk(child);
            if ((tag === 'TD' || tag === 'TH') && child.nextElementSibling && cleanInline(buffer)) {
              buffer += ' | ';
            }
          }
        }
      }
    };
    walk(root);
    flush();

    // Etiketsiz, yalnızca boş satırlarla ayrılmış düz metin.
    if (paragraphs.length === 1) {
      const parts = root.textContent.split(/\n\s*\n/).map(cleanInline).filter(Boolean);
      if (parts.length > 1) return parts;
    }
    return paragraphs;
  }

  /** Tamamı tanıtım cümlesi olan satır içi öğeleri siler; çevresindeki hikâyeye dokunmaz. */
  function removePromoElements(root) {
    for (const el of root.querySelectorAll('span,em,i,b,strong,small,font,sub,sup,u')) {
      const text = foldLookalikes(cleanInline(el.textContent));
      if (text.length > 200 || text.split(' ').length < 3) continue;
      if (PROMO_PHRASE.test(text) || (PROMO_SITE.test(text) && PROMO_WORD.test(text))) el.replaceWith(' ');
    }
  }

  /** Düz metne gömülmüş tanıtım cümlelerini siler; sınırından emin olamadığı metni bırakır. */
  function stripPromo(text) {
    for (const [pattern, needsPromoWord] of [[PROMO_SITE, true], [PROMO_PHRASE, false]]) {
      let from = 0;
      for (;;) {
        const view = foldLookalikes(text);
        const match = pattern.exec(view.slice(from));
        if (!match) break;
        const matchStart = from + match.index + match[1].length;
        const matchEnd = from + match.index + match[0].length;

        // Başlangıç: önceki noktalama/tırnak; noktalama eksikse bilinen son açılış kalıbı.
        let start = Math.max(...['.', '!', '?', '…', '"', '”', '“'].map((mark) => view.lastIndexOf(mark, matchStart - 1))) + 1;
        const openers = Array.from(view.slice(start, matchEnd).matchAll(PROMO_OPENER));
        if (openers.length) start += openers[openers.length - 1].index;

        const tail = /[.!?…]+(?=[\s"”'’]|$)/.exec(view.slice(matchEnd));
        let end = tail ? matchEnd + tail.index + tail[0].length : text.length;
        const domain = /^\s*(?:c[o0]m|net|org)(?!\w)[.!?]*/i.exec(view.slice(end)); // "site . com"
        if (domain) end += domain[0].length;

        const sentence = view.slice(start, end);
        if (sentence.length <= (openers.length ? 200 : 120) && (!needsPromoWord || PROMO_WORD.test(sentence))) {
          text = text.slice(0, start) + ' ' + text.slice(end);
          from = start;
        } else {
          from = matchEnd;
        }
      }
    }
    return text;
  }

  /** Kapsayıcıyı kopyalar, temizler ve paragraflarını döndürür. */
  function readContainer(element, page) {
    const clone = cloneVisible(element);
    restoreMaskedEmails(clone);
    stripNoise(clone, page);
    removePromoElements(clone);
    const paragraphs = toParagraphs(clone)
      .map((text) => cleanInline(stripPromo(page.watermarks.reduce((acc, mark) => acc.split(mark).join(''), text))))
      .filter((text) => text && !JUNK_PARAGRAPHS.some((pattern) => pattern.test(text)));
    return { paragraphs, chars: paragraphs.reduce((sum, text) => sum + text.length, 0) };
  }

  function linkDensity(el) {
    const total = textLength(el);
    if (!total) return 0;
    return Array.from(el.querySelectorAll('a')).reduce((sum, a) => sum + textLength(a), 0) / total;
  }

  const NEGATIVE_NAME = /comment|disqus|sidebar|side-bar|footer|related|recommend|widget|menu|promo|sponsor|share|popup|modal|breadcrumb/i;
  const POSITIVE_NAME = /chapter|content|story|text|reading|reader|entry|article|post-body/i;

  /**
   * Readability benzeri puanlama. Her paragraf; uzunluğu ve düşük bağlantı yoğunluğuyla
   * puan üretir, puan üst öğelere azalarak dağılır. En yüksek puanlı kapsayıcı seçilir;
   * hikâye reklamlarla kardeş bloklara bölünmüşse ortak üst öğeye genişletilir.
   */
  function findStoryContainer(doc) {
    if (!doc.body) return null;
    const body = cloneVisible(doc.body);
    body
      .querySelectorAll(
        'script,style,noscript,template,iframe,svg,header,footer,nav,aside,form,button,select,' +
          '.sidebar,#sidebar,.modal,#comments,.comments,.comment-list,#disqus_thread,.fb-comments'
      )
      .forEach((el) => el.remove());

    const scores = new Map();
    const credit = (el, points) => {
      let target = el;
      for (const factor of [1, 0.6, 0.3]) {
        if (!target || target === body.parentNode) return;
        scores.set(target, (scores.get(target) || 0) + points * factor);
        target = target.parentElement;
      }
    };
    for (const el of [body, ...body.querySelectorAll('*')]) {
      if (el.tagName === 'P') {
        const chars = textLength(el);
        if (chars) credit(el.parentElement, chars * (1 - Math.min(1, linkDensity(el))) + (chars >= 25 ? 30 : 0));
      } else if (el.tagName !== 'A' && !el.closest('p,a')) {
        // <p> kullanmayan siteler: <br> ile bölünmüş düz metin ya da satır başına bir <div>.
        for (const child of el.childNodes) {
          if (child.nodeType !== Node.TEXT_NODE) continue;
          const chars = cleanInline(child.data).length;
          if (chars >= 25) credit(el, chars + 30);
        }
      }
    }

    const rate = (el) => {
      const name = `${el.getAttribute('class') || ''} ${el.id || ''}`;
      const bias = NEGATIVE_NAME.test(name) ? 0.3 : POSITIVE_NAME.test(name) ? 1.25 : 1;
      return scores.get(el) * bias * (1 - Math.min(1, linkDensity(el)));
    };
    let best = null;
    let bestScore = 0;
    for (const el of scores.keys()) {
      const score = rate(el);
      if (score > bestScore) {
        best = el;
        bestScore = score;
      }
    }
    if (!best) return null;
    while (best !== body && best.parentElement) {
      const split = Array.from(best.parentElement.children).some(
        (sibling) => sibling !== best && scores.has(sibling) && rate(sibling) >= bestScore * 0.2
      );
      if (!split) break;
      best = best.parentElement;
      bestScore = Math.max(bestScore, scores.has(best) ? rate(best) : 0);
    }
    return best;
  }

  function describeElement(el) {
    const classes = Array.from(el.classList).slice(0, 2).map((name) => `.${name}`).join('');
    return el.tagName.toLowerCase() + (el.id ? `#${el.id}` : '') + classes;
  }

  /** Sıra: kayıtlı kural → adaptör → yaygın seçiciler → puanlama. */
  function extractContent(doc, adapter) {
    const live = doc === document; // canlı sayfada gizlilik getComputedStyle ile anlaşılır
    const page = {
      hiddenSelectors: live ? [] : findHiddenSelectors(doc),
      watermarks: findWatermarks(doc),
      remove: (adapter && adapter.remove) || []
    };
    const sources = [
      ...(site.data.content ? [{ selector: site.data.content, note: ' (kayıtlı kural)' }] : []),
      ...((adapter && adapter.content) || []).map((selector) => ({ selector, note: '' })),
      ...CONTENT_SELECTORS.map((selector) => ({ selector, note: '' }))
    ];
    let short = null; // bilinen kapsayıcıda bulunan ama eşiğin altında kalan metin

    for (const { selector, note } of sources) {
      let best = null;
      for (const el of queryAll(doc, selector)) {
        const candidate = readContainer(el, page);
        if (!best || candidate.chars > best.chars) best = candidate;
      }
      if (!best || !best.chars) continue;
      best.selector = selector + note;
      if (best.chars > CONFIG.minContentChars) return best;
      if (!short || best.chars > short.chars) short = best;
    }

    const container = findStoryContainer(doc);
    if (container) {
      const smart = readContainer(container, page);
      if (smart.chars > CONFIG.minContentChars) {
        smart.selector = `otomatik: ${describeElement(container)}`;
        return smart;
      }
    }
    if (short) short.selector += ' (kısa metin)';
    return short;
  }

  /* ======================================================================
   * 5. Kitap ve bölüm başlıkları
   * ==================================================================== */

  const UI_HEADINGS =
    /^(?:notifications?|comments?|menu|settings?|log ?in|sign ?(?:in|up)|search|chapters?|table of contents|chapter list|bookmarks?|report(?: chapter)?|share|error|home|index|contents|back|novel info|story info|yorumlar|bildirimler|bölümler|içindekiler|ana ?sayfa|geri)$/i;
  const CHAPTER_WORDS =
    /(?:^|[^\p{L}])(?:chapter|chap\.?\s*\d|ch\.?\s*\d|episode|ep\.?\s*\d|prologue|epilogue|interlude|afterword|volume|vol\.?\s*\d|part\s+\d|side story|b[öo]l[üu]m|k[ıi]s[ıi]m|[öo]ns[öo]z|sons[öo]z)(?![\p{L}])/iu;

  /** Rozetleri (HOT, NEW…) saymadan öğenin görünen metni. */
  function readLabel(el) {
    const copy = el.cloneNode(true);
    copy.querySelectorAll('.manga-title-badges,.badge,script,style').forEach((item) => item.remove());
    return cleanInline(copy.textContent) || cleanInline(el.getAttribute('content')) || cleanInline(el.getAttribute('title'));
  }

  function firstLabel(doc, selectors, accept) {
    for (const selector of selectors || []) {
      for (const el of queryAll(doc, selector)) {
        const text = accept(el);
        if (text) return text;
      }
    }
    return '';
  }

  /** "Bölüm 5 - Kitap | Site" gibi sayfa başlığının son (site adı) parçasını atar. */
  function documentTitle(doc) {
    const title = cleanInline(doc.title);
    const trimmed = title.replace(/\s+[|\u2013\u2014\u00BB-]\s+[^|\u2013\u2014\u00BB]*$/, '');
    return trimmed.length >= 3 ? trimmed : title;
  }

  function readBook(doc, pageUrl, adapter, isReader) {
    const url = new URL(pageUrl);
    const usable = (el) => {
      if (el.closest('[itemprop="author"]')) return '';
      const text = readLabel(el);
      return text.length <= 250 && !UI_HEADINGS.test(text) ? text : '';
    };
    let title = firstLabel(doc, adapter && adapter.bookTitle, usable);
    if (!title && isReader) {
      // Bölüm sayfasında kitap adı genellikle üst adrese (/kitap/<ad>) giden bağlantıdır.
      const path = url.pathname.replace(/\/$/, '');
      let deepest = 0;
      for (const link of doc.querySelectorAll('a[href]')) {
        const target = normalizeUrl(link.getAttribute('href'), baseUrlOf(doc, pageUrl));
        if (!target) continue;
        const parent = new URL(target).pathname.replace(/\/$/, '');
        if (parent.length <= deepest || !path.startsWith(parent + '/')) continue;
        const text = usable(link);
        if (text.length > 2 && !CHAPTER_WORDS.test(text)) {
          title = text;
          deepest = parent.length;
        }
      }
    }
    if (!title && !isReader) title = firstLabel(doc, ['main h1', 'h1'], usable);
    if (!title) title = documentTitle(doc) || location.hostname;

    const slug = slugify(safeDecode((adapter && adapter.slug && adapter.slug(doc, url)) || '')) || slugify(title) || 'roman';
    return { title, slug, url: url.origin + url.pathname.replace(/\/$/, '') + url.search };
  }

  /** Bölüm içi başlık; güvenilir bir şey yoksa listedeki başlık. */
  function findPageTitle(doc, chapter, bookTitle, adapter) {
    const book = comparable(bookTitle);
    const listTitle = comparable(chapter.title);

    const read = (el) => {
      if (el.closest('li:not(.active),nav,aside,footer,.modal,#comments')) return '';
      let text = readLabel(el);
      if (book && text.toLowerCase().startsWith(bookTitle.toLowerCase())) {
        text = text.slice(bookTitle.length).replace(/^[\s:|\u2013\u2014-]+/, '');
      }
      return text && text.length <= 200 && !UI_HEADINGS.test(text) && comparable(text) !== book ? text : '';
    };

    const known = firstLabel(
      doc,
      [...((adapter && adapter.chapterTitle) || []), '.chr-title .chr-text', '.chr-title', '.chapter-title'],
      read
    );
    if (known) return known;

    // h1/h2 bazen "Notifications" gibi bir arayüz başlığıdır; bu yüzden yalnızca listedeki
    // başlıkla örtüşen ya da bölüm adına benzeyen metin kabul edilir.
    const headings = [...doc.querySelectorAll('h1'), ...doc.querySelectorAll('h2')].map(read).filter(Boolean);
    const matching = headings.find((text) => {
      const value = comparable(text);
      if (CHAPTER_WORDS.test(text)) return true;
      return listTitle.length > 2 && value.length > 2 && (value.includes(listTitle) || listTitle.includes(value));
    });
    return matching || chapter.title || headings[0] || documentTitle(doc) || `Bölüm ${chapter.index}`;
  }

  /* ======================================================================
   * 6. Algılama: adaptör, bölüm listesi, sonraki bölüm bağlantısı
   * ==================================================================== */

  // Adreste: /chapter-12, /bolum/3, /ep-4 … ("ch", "ep", "part" yalnızca rakamla birlikte sayılır)
  const URL_HINT =
    /(?:^|[/_.=?&-])(?:(?:chapter|chap|b[oö]l[uü]m|k[iı]s[iı]m|episode|prologue|epilogue|interlude|[oö]ns[oö]z|sons[oö]z)(?=[/_.=-]|\d|$)|(?:chapters|episodes)(?=\/\d)|(?:part|ch|ep)[-_/=]?\d+)/iu;
  // Metinde: "Chapter 12", "12. Bölüm", "Ep 4", "Prologue" …
  const TEXT_HINT =
    /(?:^|[^\p{L}])(?:chapter|chap|b[oö]l[uü]m|k[ıi]s[ıi]m|episode|part|ch|ep)[\s.:#-]*\d+|^\s*\d+\s*\.?\s*(?:b[oö]l[uü]m|k[ıi]s[ıi]m)(?![\p{L}])|^(?:prologue|epilogue|[oö]ns[oö]z|sons[oö]z)(?![\p{L}])/iu;
  const NOVEL_CONTEXT = /novel|roman|hikaye|hikâye|story|stories|fiction|fanfic|chapter|b[oö]l[uü]m|k[iı]tap|\bbooks?\b/iu;
  const PAGER_URL = /[?&](?:page|paged|p|sayfa)=\d+|\/(?:page|sayfa)[-/]?\d+/i;

  function findAdapter(doc, url) {
    return (
      ADAPTERS.find((adapter) => adapter.hosts && adapter.hosts.test(url.hostname)) ||
      ADAPTERS.find((adapter) => adapter.fingerprint && doc.querySelector(adapter.fingerprint)) ||
      null
    );
  }

  function isTocPage(doc, url, adapter) {
    if (!adapter) return false;
    return typeof adapter.toc === 'function' ? adapter.toc(doc, url) : Boolean(doc.querySelector(adapter.toc));
  }

  /** Bölüm numarası: önce başlıktan, yoksa adresten; bulunamazsa null. */
  function numberFromTitle(title) {
    const named = /(?:^|[^\p{L}])(?:chapter|chap|ch|b[oö]l[uü]m|k[ıi]s[ıi]m|episode|ep|part)[\s.:#-]*(\d+(?:\.\d+)?)/iu.exec(title);
    const leading = named || /^\D{0,3}(\d+(?:\.\d+)?)/.exec(title);
    return leading ? Number(leading[1]) : null;
  }

  function numberFromUrl(href) {
    const url = new URL(href);
    const path = safeDecode(url.pathname + url.search);
    const named = /(?:chapter|chap|b[oö]l[uü]m|k[iı]s[iı]m|episode|part|ch|ep)[-_/=]?(\d+)/iu.exec(path);
    const last = named || /(\d+)(?:\.\w{2,5})?\/?$/.exec(path);
    return last ? Number(last[1]) : null;
  }

  function chapterNumbers(chapters) {
    const fromTitles = chapters.map((chapter) => numberFromTitle(chapter.title));
    if (fromTitles.filter((n) => n !== null).length >= chapters.length * 0.6) return fromTitles;
    return chapters.map((chapter) => numberFromUrl(chapter.url));
  }

  /** Numara dizisinin yönü, tutarlılığı ve en uzun ardışık (±1) parçası. */
  function sequenceInfo(numbers) {
    let up = 0;
    let down = 0;
    let run = 1;
    let longestRun = numbers.length ? 1 : 0;
    for (let i = 1; i < numbers.length; i++) {
      const previous = numbers[i - 1];
      const current = numbers[i];
      const step = previous === null || current === null ? NaN : current - previous;
      if (step > 0) up++;
      else if (step < 0 && current > 1) down++; // 1'e dönüş yeni cilt demektir, düşüş sayılmaz
      run = step !== 0 && Math.abs(step) <= 1 ? run + 1 : 1;
      longestRun = Math.max(longestRun, run);
    }
    const steps = up + down;
    return { longestRun, consistency: steps ? Math.max(up, down) / steps : 1, descending: down >= 2 && down > up * 2 };
  }

  /**
   * Bir bağlantının bölüm bağlantısı olup olmadığını ve hangi kitaba ("key") ait olduğunu söyler.
   * Key, adresin bölüm işaretinden önceki kısmıdır: /book/x/chapter-8 → /book/x
   */
  function classifyLink(link, base) {
    const href = normalizeUrl(link.getAttribute('href'), base);
    if (!href) return null;
    const url = new URL(href);
    if (url.host !== location.host) return null;
    const path = safeDecode(url.pathname + url.search);
    const text = cleanInline(link.textContent).slice(0, 160);
    const tidy = (key) => key.replace(/\/\d{4}\/\d{1,2}(?:\/\d{1,2})?(?=\/|$)/, '/#').replace(/[-_/.?&=]+$/, '');

    const hint = URL_HINT.exec(path);
    if (hint) {
      // "part-12", "ch-3", "ep-4" tek başına zayıf kanıttır (ör. yedek parça mağazası): ardışıklık aranır.
      const kind = /^[^\p{L}]*(?:part|ch|ep)[-_/=]?\d/iu.test(hint[0]) ? 'text' : 'url';
      return { link, url: href, title: text, kind, key: tidy(path.slice(0, hint.index)) };
    }
    if (PAGER_URL.test(path)) return null;
    if (TEXT_HINT.test(text)) {
      return { link, url: href, title: text, kind: 'text', key: tidy(path.replace(/[^/]*\/?$/, '')) };
    }
    const numeric = /(?:^|[/_=-])\d+(?:\.\w{2,5})?\/?$/.exec(path);
    if (numeric && text) return { link, url: href, title: text, kind: 'numeric', key: tidy(path.slice(0, numeric.index)) };
    return null;
  }

  const countUrls = (items) => new Set(items.map((item) => item.url)).size;

  /** Bağlantının üç üst öğesinin etiketleri: aynı listedeki bağlantılar aynı imzayı taşır. */
  function structureOf(link) {
    const tags = [];
    for (let up = link.parentElement; up && tags.length < 3; up = up.parentElement) tags.push(up.tagName);
    return tags.join('<');
  }

  function dominantStructure(items) {
    const counts = new Map();
    for (const item of items) {
      const key = structureOf(item.link);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return Array.from(counts).sort((a, b) => b[1] - a[1])[0][0];
  }

  /**
   * Grubun ortak kapsayıcısından başlayıp asıl listeye iner. Böylece "Son bölümler" kutusu ve
   * "İlk bölümü oku" gibi listenin dışındaki tekrarlar elenir; ciltlere bölünmüş liste korunur.
   */
  function narrowToList(group) {
    let items = group;
    let container = items[0].link.parentElement;
    while (container && !items.every((item) => container.contains(item.link))) container = container.parentElement;

    for (;;) {
      const branches = new Map();
      for (const item of items) {
        let branch = item.link;
        while (branch.parentElement !== container) branch = branch.parentElement;
        if (!branches.has(branch)) branches.set(branch, []);
        branches.get(branch).push(item);
      }
      const total = countUrls(items);
      const consistency = sequenceInfo(chapterNumbers(items)).consistency;
      let next = null;
      for (const [branch, inside] of branches) {
        const share = countUrls(inside) / total;
        if (inside.length < 2 || share < 0.6) continue;
        const structure = dominantStructure(inside);
        const strays = !items.some((item) => !branch.contains(item.link) && structureOf(item.link) === structure);
        if (share === 1 || strays || sequenceInfo(chapterNumbers(inside)).consistency > consistency) {
          next = [branch, inside];
          break;
        }
      }
      if (!next) return { container, items };
      [container, items] = next;
    }
  }

  /** Bilinmeyen sitede en büyük bölüm bağlantısı grubunu bulur. */
  function detectChapterList(doc, base) {
    const groups = new Map();
    for (const link of doc.querySelectorAll('a[href]')) {
      const info = classifyLink(link, base);
      if (!info || link.closest('footer')) continue;
      if (!groups.has(info.key)) groups.set(info.key, []);
      groups.get(info.key).push(info);
    }

    let best = null;
    for (const [key, group] of groups) {
      if (countUrls(group) < CONFIG.minListLinks) continue;
      const list = narrowToList(group);
      const size = countUrls(list.items);
      if (size >= CONFIG.minListLinks && (!best || size > best.size)) best = { ...list, key, size };
    }
    if (!best) return null;

    // Listenin içindeki, kalıba uymayan ama aynı yapıdaki bölümleri (ör. "Side Story") de al.
    const known = new Set(best.items.map((item) => item.link));
    const structure = dominantStructure(best.items);
    const folder = (href) => new URL(href).pathname.replace(/[^/]*\/?$/, '');
    const folders = new Set(best.items.map((item) => folder(item.url)));
    const links = Array.from(best.container.querySelectorAll('a[href]')).filter((link) => {
      if (known.has(link)) return true;
      const href = normalizeUrl(link.getAttribute('href'), base);
      return Boolean(href) && new URL(href).host === location.host &&
        structureOf(link) === structure && folders.size === 1 && folders.has(folder(href));
    });

    const { longestRun } = sequenceInfo(chapterNumbers(best.items));
    const named = best.items.filter((item) => item.kind === 'url').length >= CONFIG.minListLinks;
    const onlyNumeric = best.items.every((item) => item.kind === 'numeric');
    return {
      links,
      // Butonu kendiliğinden göstermeye yetecek kadar güvenilir mi?
      strong:
        (named && best.key !== '') ||
        (longestRun >= CONFIG.minListLinks && (!onlyNumeric || NOVEL_CONTEXT.test(location.href + ' ' + doc.title)))
    };
  }

  function toChapters(entries, base) {
    const seen = new Set();
    const chapters = [];
    for (const entry of entries) {
      const url = normalizeUrl(entry.href, base);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const index = chapters.length + 1;
      chapters.push({
        index,
        url,
        id: entry.id || '',
        reading: Boolean(entry.reading),
        title: cleanInline(entry.title) || `Bölüm ${index}`
      });
    }
    return chapters;
  }

  function linkToEntry(link, adapter) {
    const item = link.closest('li,tr');
    const label = adapter && adapter.label ? link.querySelector(adapter.label) : null;
    const attribute = cleanInline(link.getAttribute('title'));
    const text = cleanInline(link.textContent);
    return {
      href: link.getAttribute('href'),
      title: cleanInline(label && label.textContent) || (adapter && adapter.titleAttr ? attribute || text : text || attribute),
      id: item ? item.getAttribute('data-chapter-id') : '',
      reading: Boolean(item && adapter && adapter.reading && item.matches(adapter.reading))
    };
  }

  /** Bölümleri DOM sırasıyla toplar; numara adresten değil liste sırasından gelir. */
  function collectChapters(doc, pageUrl, adapter) {
    const base = baseUrlOf(doc, pageUrl);
    if (site.data.list) {
      const links = queryAll(doc, site.data.list).map((el) => el.closest('a[href]')).filter(Boolean);
      const chapters = toChapters(links.map((link) => linkToEntry(link, adapter)), base);
      if (chapters.length) return { chapters, via: 'kayıtlı kural', strong: true };
    }
    if (adapter) {
      if (adapter.collect) {
        const chapters = toChapters(adapter.collect(doc, new URL(pageUrl)), base);
        if (chapters.length) return { chapters, via: adapter.name, strong: true };
      }
      for (const selector of adapter.list || []) {
        const links = queryAll(doc, selector).filter((el) => el.matches('a[href]'));
        const chapters = toChapters(links.map((link) => linkToEntry(link, adapter)), base);
        if (chapters.length) return { chapters, via: adapter.name, strong: true };
      }
      if (adapter.strictList && isTocPage(doc, new URL(pageUrl), adapter)) {
        return { chapters: [], via: adapter.name, strong: false };
      }
    }
    const found = detectChapterList(doc, base);
    if (!found) return { chapters: [], via: adapter ? adapter.name : '', strong: false };
    return {
      chapters: toChapters(found.links.map((link) => linkToEntry(link, adapter)), base),
      via: 'otomatik algılama',
      strong: found.strong
    };
  }

  const NEXT_SELECTORS = [
    '#next_chap', '#next-chapter', '#nextChapter', 'a.next_page', '.next_page a', 'a.next-chapter', '.next-chapter a',
    'a.next_chapter', 'a.chapter-next', '.nav-next a', 'a.btn-next', 'a[rel~="next"]'
  ];
  const NEXT_STRONG =
    /^(?:next\s+(?:chapter|chap|ch|part|episode)|(?:sonrak[iİ]|s[ıiIİ]radak[iİ])\s+(?:b[öo]l[üu]m|k[ıi]s[ıi]m))(?![\p{L}])/iu;
  const NEXT_WEAK = /^(?:next(?:\s+page)?|sonrak[iİ](?:\s+sayfa)?|[iİ]ler[iİ])$/iu;

  /**
   * Sonraki bölüm bağlantısı. Kapalı düğmeler, sayfanın kendisi ve kitabın ana sayfasına dönen
   * "Next" (son bölümde yaygındır) sayılmaz. Bulunamazsa `issue` nedenini açıklar.
   */
  function findNextLink(doc, pageUrl, adapter) {
    const base = baseUrlOf(doc, pageUrl);
    const current = new URL(normalizeUrl(pageUrl, pageUrl));
    const currentPath = current.pathname.replace(/\/$/, '');
    const onChapterPage = URL_HINT.test(safeDecode(current.pathname + current.search)) || CHAPTER_WORDS.test(doc.title);
    let issue = 'Sonraki bölüm bağlantısı bulunamadı';

    const labelOf = (el) =>
      cleanInline(el.textContent) || cleanInline(el.getAttribute('aria-label')) || cleanInline(el.getAttribute('title'));
    const words = (el) => labelOf(el).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

    const resolve = (el) => {
      const link = el.matches('a,link') ? el : el.querySelector('a[href]') || el.closest('a[href]');
      if (!link || link.closest('#comments,.comments,.comment-list,.disabled,[aria-disabled="true"]') || link.hasAttribute('disabled')) {
        return null;
      }
      const href = normalizeUrl(link.getAttribute('href'), base);
      if (!href || href === current.href) return null;
      const url = new URL(href);
      if (url.origin !== location.origin) {
        issue = `Sonraki bölüm başka bir alan adında (${url.hostname})`;
        return null;
      }
      const path = url.pathname.replace(/\/$/, '');
      if (currentPath.startsWith(path + '/') && !url.search) return null; // kitap sayfasına dönüş
      const names = `${labelOf(link)} ${link.id} ${link.getAttribute('class') || ''} ${safeDecode(url.pathname)}`;
      return { url: href, text: labelOf(link), chapterLike: onChapterPage || CHAPTER_WORDS.test(names) || URL_HINT.test(names) };
    };

    const firstOf = (elements) => {
      for (const el of elements) {
        const link = resolve(el);
        if (link) return link;
      }
      return null;
    };
    for (const selector of [...((adapter && adapter.next) || []), ...NEXT_SELECTORS]) {
      const link = firstOf(queryAll(doc, selector));
      if (link) return { link, issue: '' };
    }
    const anchors = Array.from(doc.querySelectorAll('a[href]')).filter((a) => a.textContent.length < 200);
    const link =
      firstOf(anchors.filter((a) => NEXT_STRONG.test(words(a)))) ||
      firstOf(anchors.filter((a) => NEXT_WEAK.test(words(a)))) ||
      firstOf(doc.querySelectorAll('link[rel~="next"]'));
    return link ? { link, issue: '' } : { link: null, issue };
  }

  /** Sayfadaki hikâye metninin kabaca uzunluğu (görünürlük kararı için, ucuz ölçüm). */
  function estimateStoryLength(doc, adapter) {
    const plainLength = (el) => Math.round(textLength(el) * (1 - Math.min(1, linkDensity(el))));
    let best = 0;
    for (const selector of [site.data.content, ...((adapter && adapter.content) || []), ...CONTENT_SELECTORS]) {
      if (selector) queryAll(doc, selector).forEach((el) => { best = Math.max(best, plainLength(el)); });
    }
    if (best >= CONFIG.minStoryChars) return best;

    const outside = 'header,footer,nav,aside,#comments,.comments,.comment-list';
    let paragraphs = 0;
    for (const p of doc.querySelectorAll('p')) {
      if (!p.closest(outside)) paragraphs += plainLength(p);
    }
    const breaks = new Map();
    for (const br of doc.querySelectorAll('br')) breaks.set(br.parentElement, (breaks.get(br.parentElement) || 0) + 1);
    for (const [el, count] of breaks) {
      if (count >= 5 && el && el !== doc.body && !el.closest(outside)) best = Math.max(best, plainLength(el));
    }
    return Math.max(best, paragraphs);
  }

  function analyzePage() {
    const url = new URL(location.href);
    const adapter = findAdapter(document, url);
    const isToc = isTocPage(document, url, adapter);
    // Tanınan sitede kısa bölümler de bölümdür; bilinmeyen sitede "uzun metin" aranır.
    const enough = adapter || site.data.content ? CONFIG.minContentChars : CONFIG.minStoryChars;
    const isReader = !isToc && estimateStoryLength(document, adapter) >= enough;
    return { adapter, isToc, isReader };
  }

  /** Yüzen buton bu sayfada kendiliğinden görünmeli mi? */
  function shouldShowButton() {
    if (site.hasRules()) return true;
    const { adapter, isToc, isReader } = analyzePage();
    if (adapter && (isToc || (adapter.content || []).some((selector) => document.querySelector(selector)))) return true;
    if (collectChapters(document, location.href, adapter).strong) return true;
    if (!isReader) return false;
    const { link } = findNextLink(document, location.href, adapter);
    return Boolean(link && link.chapterLike);
  }

  /* ======================================================================
   * 7. Ağ katmanı: tek istek, hata sınıflandırma, yeniden deneme
   * ==================================================================== */

  /** kind: 'transient' (yeniden denenir) | 'permanent' | 'cloudflare' | 'aborted' */
  class ChapterError extends Error {
    constructor(kind, message, extra) {
      super(message);
      this.kind = kind;
      this.network = false;
      this.retryAfterMs = 0;
      this.next = null; // metin alınamasa da bulunan sonraki bölüm bağlantısı
      Object.assign(this, extra);
    }
  }

  async function requestPage(url, signal) {
    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, CONFIG.timeoutMs);
    signal.addEventListener('abort', forwardAbort);
    if (signal.aborted) controller.abort();

    try {
      const response = await fetch(url, { credentials: 'include', signal: controller.signal });
      const html = await response.text();
      return {
        html,
        ok: response.ok,
        status: response.status,
        finalUrl: response.url || url,
        redirected: response.redirected,
        retryAfter: response.headers.get('retry-after'),
        cfMitigated: response.headers.get('cf-mitigated')
      };
    } catch (_) {
      if (signal.aborted) throw new ChapterError('aborted', 'İptal edildi');
      const reason = timedOut ? `Zaman aşımı (${CONFIG.timeoutMs / 1000} sn)` : 'Ağ hatası (bağlantı kurulamadı)';
      throw new ChapterError('transient', reason, { network: true });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', forwardAbort);
    }
  }

  /**
   * "Just a moment..." ifadesi yalnızca <title> içinde aranır: hikâye metninde de geçebilir.
   * "challenge-platform" ise bilerek kullanılmaz; Cloudflare onu normal sayfalara da ekler.
   */
  function isCloudflareChallenge(page) {
    if (page.cfMitigated === 'challenge') return true;
    if (/_cf_chl_opt|cf-browser-verification|id=["']challenge-(?:form|running|stage)["']/i.test(page.html)) {
      return true;
    }
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(page.html);
    return Boolean(title) && /^\s*(?:just a moment|attention required!? \| cloudflare|checking your browser)/i.test(title[1]);
  }

  function parseRetryAfter(value) {
    if (!value) return 0;
    const ms = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), CONFIG.maxRetryAfterMs) : 0;
  }

  /** Bir belgeden (canlı sayfa ya da çekilen HTML) bölümü çıkarır. context: { adapter, book } */
  function extractChapter(doc, pageUrl, chapter, context) {
    const content = extractContent(doc, context.adapter);
    const title = findPageTitle(doc, chapter, context.book.title, context.adapter);
    const next = findNextLink(doc, pageUrl, context.adapter);
    const paragraphs = content ? content.paragraphs.slice() : [];

    // İlk paragraf başlığın tekrarıysa at (sayfa başlığı ve liste başlığı ayrı ayrı tekrarlanabilir).
    const headings = [comparable(title), comparable(chapter.title)].filter(Boolean);
    for (let i = 0; i < 2 && paragraphs.length && headings.includes(comparable(paragraphs[0])); i++) {
      paragraphs.shift();
    }
    if (!paragraphs.length) {
      throw new ChapterError(
        'permanent',
        'Bölüm metni bulunamadı (sayfa kilitli, boş veya yapısı farklı olabilir)',
        { next: next.link }
      );
    }
    return {
      title,
      text: paragraphs.join('\n\n').normalize('NFC'),
      paragraphCount: paragraphs.length,
      selector: content.selector,
      next: next.link,
      nextIssue: next.issue
    };
  }

  function parseChapterPage(page, chapter, context) {
    if (isCloudflareChallenge(page)) {
      throw new ChapterError('cloudflare', 'Cloudflare doğrulaması istendi');
    }
    if (page.status === 429 || page.status >= 500) {
      const reason = page.status === 429 ? 'HTTP 429 (çok fazla istek)' : `HTTP ${page.status} (sunucu hatası)`;
      throw new ChapterError('transient', reason, { retryAfterMs: parseRetryAfter(page.retryAfter) });
    }
    if (!page.ok) throw new ChapterError('permanent', `HTTP ${page.status}`);
    if (page.redirected) {
      const path = new URL(page.finalUrl).pathname.replace(/\/$/, '');
      const bookPath = new URL(context.book.url).pathname.replace(/\/$/, '');
      const asked = new URL(chapter.url).pathname.replace(/\/$/, '');
      if (path !== asked && (!path || path === bookPath || /\/(?:login|signin|sign-in|auth)\b/i.test(path))) {
        throw new ChapterError('permanent', `Bölüm yerine başka bir sayfaya yönlendirildi (${path || '/'})`);
      }
    }
    const doc = new DOMParser().parseFromString(page.html, 'text/html');
    return extractChapter(doc, page.finalUrl, chapter, context);
  }

  /** Bölümü çeker; geçici hatalarda en fazla 2 kez, üstel beklemeyle yeniden dener. */
  async function loadChapter(chapter, context, signal, onRetry) {
    let retries = 0;
    for (;;) {
      try {
        return parseChapterPage(await requestPage(chapter.url, signal), chapter, context);
      } catch (error) {
        if (error.kind !== 'transient') throw error;
        if (error.network && document.hidden) {
          // iPadOS arka plana alınan sekmenin isteğini keser: bu, hak kaybı sayılmaz.
          await waitUntilVisible(signal);
          await sleep(1000, signal);
          continue;
        }
        if (retries >= CONFIG.backoffMs.length) throw error;
        const wait = Math.max(CONFIG.backoffMs[retries], error.retryAfterMs);
        retries++;
        onRetry(`${error.message}. ${Math.round(wait / 1000)} sn sonra yeniden denenecek (${retries}/${CONFIG.backoffMs.length})`);
        await sleep(wait, signal);
      }
    }
  }

  /* ======================================================================
   * 8. TXT çıktısı, indirme, pano, ekran kilidi
   * ==================================================================== */

  const RULE = '='.repeat(60);

  function section(heading, body) {
    return `${RULE}\n${heading}\n${RULE}\n\n${body}`;
  }

  /** Dosya adındaki aralık: listede sıra numarası, takip modunda bulunabiliyorsa bölüm numarası. */
  function fileRange(run, first, last) {
    if (run.mode === 'crawl') {
      const [from, to] = chapterNumbers([first, last]);
      if (from !== null && to !== null && from <= to) return `${from}-${to}`;
    }
    return `${first.index}-${last.index}`;
  }

  function buildOutput(run) {
    const count = run.results.length;
    const chapters = run.chapters.slice(0, count);
    const first = chapters[0];
    const last = chapters[count - 1];
    const titleOf = (i) => run.results[i].title || chapters[i].title || `Bölüm ${chapters[i].index}`;
    const failures = chapters.map((_, i) => i).filter((i) => run.results[i].error);
    const total = run.bookChapterCount ? `; kitaptaki toplam: ${run.bookChapterCount}` : '';

    const header = [
      `Kitap Adı: ${run.context.book.title}`,
      `Kaynak URL: ${run.context.book.url}`,
      `İndirilen Aralık: ${first.index}-${last.index} (${titleOf(0)} → ${titleOf(count - 1)})`,
      `Tarih: ${formatDate(new Date())}`,
      `Toplam Bölüm Sayısı: ${count} (başarılı: ${count - failures.length}, başarısız: ${failures.length}${total})`
    ];
    if (run.outcome !== 'completed' && count < run.limit) {
      header.push(`Not: İndirme erken durduruldu${Number.isFinite(run.limit) ? ` (hedef: ${run.limit} bölüm)` : ''}`);
    }

    const parts = [header.join('\n')];
    chapters.forEach((chapter, i) => {
      const result = run.results[i];
      parts.push(
        section(
          `[${chapter.index}] ${titleOf(i)}`,
          result.error ? `[HATA: Bölüm indirilemedi - ${chapter.url} - ${result.error}]` : result.text
        )
      );
    });
    if (failures.length) {
      const lines = failures.map((i) => `[${chapters[i].index}] ${titleOf(i)} - ${chapters[i].url} - ${run.results[i].error}`);
      parts.push(section('ÖZET RAPOR', `İndirilemeyen bölüm sayısı: ${failures.length}\n\n${lines.join('\n')}`));
    }

    const named = (i) => ({ index: chapters[i].index, url: chapters[i].url, title: titleOf(i) });
    return {
      text: parts.join('\n\n') + '\n',
      filename: `${run.context.book.slug}_${fileRange(run, named(0), named(count - 1))}.txt`,
      successCount: count - failures.length
    };
  }

  function downloadText(output, parent) {
    const blob = new Blob([output.text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = output.filename;
    link.hidden = true;
    parent.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), CONFIG.revokeMs);
  }

  async function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {
        // İzin verilmedi: aşağıdaki eski yöntem denenir.
      }
    }
    const area = document.createElement('textarea');
    area.value = text;
    area.readOnly = true;
    area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px;';
    document.body.appendChild(area);
    try {
      area.focus({ preventScroll: true });
      area.setSelectionRange(0, text.length);
      return document.execCommand('copy');
    } catch (_) {
      return false;
    } finally {
      area.remove();
    }
  }

  /** Desteklenmiyorsa ya da reddedilirse sessizce atlanır. */
  const screenLock = {
    wanted: false,
    sentinel: null,
    async acquire() {
      this.wanted = true;
      if (!navigator.wakeLock || this.sentinel || document.hidden) return;
      try {
        const sentinel = await navigator.wakeLock.request('screen');
        if (!this.wanted || this.sentinel) {
          await sentinel.release();
          return;
        }
        this.sentinel = sentinel;
        sentinel.addEventListener('release', () => {
          if (this.sentinel === sentinel) this.sentinel = null;
        });
      } catch (_) {
        // Düşük güç modu vb.: indirme kilitsiz sürer.
      }
    },
    release() {
      this.wanted = false;
      const sentinel = this.sentinel;
      this.sentinel = null;
      if (sentinel) sentinel.release().catch(() => {});
    }
  };
  // Sekme arka plana gidince kilit düşer; geri dönülünce yeniden alınır.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && screenLock.wanted) screenLock.acquire();
  });

  /* ======================================================================
   * 9. Arayüz (Shadow DOM)
   * ==================================================================== */

  // :host üzerindeki !important kurallar, sayfanın ve Noir'ın dışarıdan verdiği
  // (hatta !important olan) kurallara karşı da önceliklidir.
  const PANEL_CSS = `
    :host {
      all: initial !important;
      display: block !important;
      position: fixed !important;
      top: 0 !important;
      left: 0 !important;
      width: 0 !important;
      height: 0 !important;
      z-index: 2147483647 !important;
      color-scheme: dark !important;
    }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }

    .fab, .overlay, .picker {
      font: 400 16px/1.45 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
      color: #f4f4f5;
      -webkit-text-size-adjust: 100%;
      -webkit-tap-highlight-color: transparent;
    }
    button, select, input, a { font: inherit; color: inherit; touch-action: manipulation; }
    button { cursor: pointer; -webkit-appearance: none; appearance: none; margin: 0; }
    button:disabled { opacity: .38; cursor: default; }
    :focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
    svg { display: block; flex: none; }

    .fab {
      position: fixed;
      right: calc(18px + env(safe-area-inset-right, 0px));
      bottom: calc(22px + env(safe-area-inset-bottom, 0px));
      display: inline-flex;
      align-items: center;
      gap: 9px;
      min-height: 48px;
      padding: 0 19px 0 16px;
      border: 1px solid #45454b;
      border-radius: 999px;
      background: #09090a;
      box-shadow: 0 8px 28px rgba(0, 0, 0, .6);
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .fab:active { background: #1f1f22; }

    .overlay {
      position: fixed;
      top: 0; right: 0; bottom: 0; left: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding:
        calc(14px + env(safe-area-inset-top, 0px)) calc(14px + env(safe-area-inset-right, 0px))
        calc(14px + env(safe-area-inset-bottom, 0px)) calc(14px + env(safe-area-inset-left, 0px));
      background: rgba(0, 0, 0, .76);
    }
    .panel {
      display: flex;
      flex-direction: column;
      width: 100%;
      max-width: 660px;
      max-height: 100%;
      overflow: hidden;
      border: 1px solid #2c2c30;
      border-radius: 18px;
      background: #050506;
      box-shadow: 0 24px 80px rgba(0, 0, 0, .8);
      outline: none;
    }
    .head { display: flex; align-items: center; gap: 6px; padding: 14px 10px 10px 20px; }
    .head-text { flex: 1; min-width: 0; }
    .title {
      margin: 0;
      font-size: 19px;
      font-weight: 650;
      line-height: 1.3;
      overflow-wrap: anywhere;
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      overflow: hidden;
    }
    .muted { margin: 0; color: #a5a5ad; font-size: 14px; }
    .icon {
      display: grid;
      place-items: center;
      flex: none;
      width: 44px;
      height: 44px;
      padding: 0;
      border: 0;
      border-radius: 12px;
      background: transparent;
      color: #d4d4d8;
    }
    .icon:active { background: #1f1f22; }

    .tabs { display: grid; grid-template-columns: 1fr 1fr; padding: 0 20px; border-bottom: 1px solid #232327; }
    .tab {
      min-height: 46px;
      padding: 6px 8px;
      border: 0;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: #a5a5ad;
      font-weight: 600;
      line-height: 1.2;
    }
    .tab[aria-selected="true"] { border-bottom-color: #fff; color: #fff; }

    .body {
      display: flex;
      flex-direction: column;
      gap: 18px;
      min-height: 0;
      padding: 18px 20px 22px;
      overflow-y: auto;
      overscroll-behavior: contain;
      -webkit-overflow-scrolling: touch;
    }
    .body > * { flex: none; }
    .group { display: flex; flex-direction: column; gap: 10px; }
    .two { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; }
    .field { display: flex; flex-direction: column; gap: 6px; min-width: 0; font-size: 14px; color: #a5a5ad; }

    select, input[type="number"] {
      -webkit-appearance: none;
      appearance: none;
      width: 100%;
      min-height: 46px;
      margin: 0;
      padding: 0 14px;
      border: 1px solid #3a3a40;
      border-radius: 12px;
      background-color: #121214;
      color: #f4f4f5;
      font-size: 16px;
      text-overflow: ellipsis;
    }
    select {
      padding-right: 38px;
      background-image:
        linear-gradient(45deg, transparent 50%, #a5a5ad 50%),
        linear-gradient(135deg, #a5a5ad 50%, transparent 50%);
      background-position: right 20px center, right 14px center;
      background-size: 6px 6px;
      background-repeat: no-repeat;
    }
    select:disabled, input:disabled { opacity: .5; }
    option { background: #121214; color: #f4f4f5; }

    .check {
      display: flex;
      align-items: center;
      gap: 10px;
      min-height: 46px;
      align-self: end;
      font-size: 15px;
      color: #e4e4e7;
      cursor: pointer;
    }
    .group > .check { align-self: start; }
    .check input { flex: none; width: 22px; height: 22px; margin: 0; accent-color: #fff; }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 48px;
      padding: 8px 18px;
      border: 1px solid #45454b;
      border-radius: 12px;
      background: #17171a;
      color: #f4f4f5;
      font-size: 16px;
      font-weight: 600;
      line-height: 1.25;
      text-align: center;
      text-decoration: none;
    }
    .btn:not(:disabled):active { background: #2a2a2f; }
    .btn.primary { border-color: #fff; background: #fff; color: #000; }
    .btn.primary:not(:disabled):active { background: #d4d4d8; }
    .btn.stop { border-color: #ff8a80; color: #ffb4ab; background: #1d0d0c; }
    .btn.chip { flex: 1 1 auto; min-height: 44px; padding: 6px 14px; font-size: 15px; font-weight: 500; }
    .btn.hint { border-color: #f5b942; color: #ffd88a; }

    .card {
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 14px 16px;
      border: 1px solid #2c2c30;
      border-radius: 14px;
      background: #0d0d0f;
    }
    .card.warn { border-color: #b7791f; background: #171003; }
    .card.error { border-color: #a63d36; background: #1a0a09; }
    .card h3 { margin: 0; font-size: 16px; font-weight: 650; overflow-wrap: anywhere; }
    .card p { margin: 0; overflow-wrap: anywhere; }
    .excerpt {
      max-height: 260px;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding-top: 10px;
      border-top: 1px solid #2c2c30;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      color: #dcdce0;
      -webkit-user-select: text;
      user-select: text;
    }
    code { font: 14px ui-monospace, Menlo, monospace; color: #fff; overflow-wrap: anywhere; }

    .track { height: 10px; overflow: hidden; border-radius: 999px; background: #232327; }
    .bar { width: 0; height: 100%; border-radius: inherit; background: #fff; transition: width .25s ease; }
    .bar.open-ended { width: 100%; opacity: .45; }
    .stats {
      display: flex;
      flex-wrap: wrap;
      gap: 4px 18px;
      color: #a5a5ad;
      font-size: 14px;
      font-variant-numeric: tabular-nums;
    }
    .stats .bad { color: #ffb4ab; }
    .failures { margin: 0; padding: 0; list-style: none; max-height: 180px; overflow-y: auto; font-size: 14px; }
    .failures li { padding: 6px 0; border-top: 1px solid #2c2c30; overflow-wrap: anywhere; }

    details { border-top: 1px solid #232327; }
    summary {
      display: flex;
      align-items: center;
      min-height: 48px;
      color: #d4d4d8;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
      list-style: none;
    }
    summary::-webkit-details-marker { display: none; }
    summary::after { content: "+"; margin-left: auto; font-size: 22px; font-weight: 400; }
    details[open] summary::after { content: "\\2212"; }

    .picker {
      position: fixed;
      left: 50%;
      bottom: calc(16px + env(safe-area-inset-bottom, 0px));
      display: flex;
      flex-direction: column;
      gap: 10px;
      width: min(620px, calc(100vw - 28px));
      padding: 14px 16px;
      transform: translateX(-50%);
      border: 1px solid #ffd60a;
      border-radius: 16px;
      background: #050506;
      box-shadow: 0 16px 60px rgba(0, 0, 0, .8);
    }
    .picker p { margin: 0; overflow-wrap: anywhere; }

    @media (max-width: 520px) {
      .two { grid-template-columns: minmax(0, 1fr); }
      .check { align-self: start; }
      .head { padding-left: 16px; }
      .tabs { padding-left: 16px; padding-right: 16px; }
      .body { padding-left: 16px; padding-right: 16px; }
    }
    @media (prefers-reduced-motion: reduce) { .bar { transition: none; } }
  `;

  /** Küçük DOM kurucu; innerHTML kullanılmaz (CSP / Trusted Types güvenli). */
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (key === 'class') el.className = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else if (key in el && !key.includes('-')) el[key] = value;
      else el.setAttribute(key, value);
    }
    el.append(...children);
    return el;
  }

  function icon(path) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const attributes = {
      viewBox: '0 0 24 24', width: '20', height: '20', fill: 'none', stroke: 'currentColor',
      'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true'
    };
    for (const [name, value] of Object.entries(attributes)) svg.setAttribute(name, value);
    const shape = document.createElementNS(ns, 'path');
    shape.setAttribute('d', path);
    svg.appendChild(shape);
    return svg;
  }

  const button = (label, onclick, kind) => h('button', { class: `btn ${kind || ''}`.trim(), type: 'button', onclick }, label);

  const state = {
    mode: 'list', // 'list' (İçindekiler) | 'crawl' (Sonraki Bölüm)
    adapter: null,
    book: null,
    chapters: [],
    via: '',
    reversed: false,
    serverToc: null, // { url, chapters }: sunucudan yeniden okunan tam liste
    loadingToc: false,
    openingToc: false, // sitenin bölüm sekmesi az önce açıldı, liste bekleniyor
    page: null, // takip modunda, açık sayfanın çözümlenmiş hâli
    testing: false,
    run: null, // etkin veya son tamamlanan indirme
    output: null // son oluşturulan TXT
  };

  const ui = {};
  let host = null;
  let root = null;
  let ticker = 0;
  let rescanTimer = 0;
  let linkCount = 0;

  const isRunning = () => Boolean(state.run) && !state.run.finished;
  const isBusy = () => isRunning() || state.testing;

  /** Arayüz yalnızca ilk kez gerektiğinde kurulur; ilgisiz sitelere hiçbir öğe eklenmez. */
  function buildUi() {
    if (host) return;
    host = document.createElement('div');
    host.id = HOST_ID;
    root = host.attachShadow({ mode: 'open' });
    mountStyle(root, PANEL_CSS);

    ui.fabLabel = h('span', {}, 'TXT İndir');
    ui.fab = h(
      'button',
      { class: 'fab', type: 'button', 'aria-haspopup': 'dialog', onclick: () => openPanel() },
      icon('M12 3v12m0 0 5-5m-5 5-5-5M4 20h16'),
      ui.fabLabel
    );

    ui.title = h('h2', { class: 'title', id: 'tp-title' });
    ui.count = h('p', { class: 'muted', role: 'status' });
    ui.refresh = h(
      'button',
      { class: 'icon', type: 'button', title: 'Listeyi Yenile', 'aria-label': 'Listeyi Yenile', onclick: () => scan(true) },
      icon('M20 11a8 8 0 1 0-.6 4M20 4v7h-7')
    );
    ui.close = h(
      'button',
      { class: 'icon', type: 'button', title: 'Kapat', 'aria-label': 'Kapat', onclick: closePanel },
      icon('M6 6l12 12M18 6 6 18')
    );

    const tab = (mode, label) =>
      h('button', { class: 'tab', type: 'button', role: 'tab', onclick: () => setMode(mode) }, label);
    ui.tabList = tab('list', 'İçindekiler');
    ui.tabCrawl = tab('crawl', 'Sonraki Bölüm Takibi');

    // İçindekiler modu
    ui.start = h('select', {
      onchange: () => selectRange(ui.start.selectedIndex, Math.max(ui.start.selectedIndex, ui.end.selectedIndex))
    });
    ui.end = h('select', {
      onchange: () => selectRange(Math.min(ui.start.selectedIndex, ui.end.selectedIndex), ui.end.selectedIndex)
    });
    const last = () => state.chapters.length - 1;
    ui.chipAll = button('Tümü', () => selectRange(0, last()), 'chip');
    ui.chipFirst = button('İlk 20', () => selectRange(0, Math.min(19, last())), 'chip');
    ui.chipLast = button('Son 20', () => selectRange(Math.max(0, last() - 19), last()), 'chip');
    ui.chipReading = button('Kaldığım Yerden', () => selectRange(findReadingPosition(), last()), 'chip');
    ui.reverse = button('Sırayı Ters Çevir', reverseList, 'chip');
    ui.listHint = h('p', { class: 'muted', hidden: true });
    ui.selection = h('p', { class: 'muted' });
    ui.listPane = h(
      'div',
      { class: 'group', role: 'tabpanel' },
      h(
        'div',
        { class: 'two' },
        h('label', { class: 'field' }, 'Başlangıç', ui.start),
        h('label', { class: 'field' }, 'Bitiş', ui.end)
      ),
      h('div', { class: 'row' }, ui.chipAll, ui.chipFirst, ui.chipLast, ui.chipReading, ui.reverse),
      ui.listHint,
      ui.selection
    );

    // Sonraki Bölüm modu
    ui.crawlFrom = h('p', {});
    ui.crawlNext = h('p', { class: 'muted' });
    ui.crawlCount = h('input', {
      type: 'number', inputMode: 'numeric', min: '1', max: '10000', step: '1', value: String(CONFIG.crawlDefault),
      onchange: () => {
        ui.crawlCount.value = String(readCrawlCount());
      }
    });
    ui.crawlAll = h('input', { type: 'checkbox', onchange: render });
    ui.crawlPane = h(
      'div',
      { class: 'group', role: 'tabpanel' },
      h('div', { class: 'card' }, ui.crawlFrom, ui.crawlNext),
      h(
        'div',
        { class: 'two' },
        h('label', { class: 'field' }, 'Kaç bölüm alınsın? (bu bölüm dahil)', ui.crawlCount),
        h('label', { class: 'check' }, ui.crawlAll, 'Sona kadar')
      )
    );

    // Ortak: bekleme, önizleme, indirme
    ui.delay = h('input', {
      type: 'number', inputMode: 'numeric', min: String(CONFIG.minDelayMs), max: String(CONFIG.maxDelayMs),
      step: '100', value: String(CONFIG.delayMs),
      onchange: () => {
        ui.delay.value = String(readDelay());
        renderSelection();
      }
    });
    ui.jitter = h('input', { type: 'checkbox', checked: true, onchange: renderSelection });
    ui.test = button('1 Bölüm Test Et (Önizle)', testChapter);
    ui.begin = button('İndirmeyi Başlat', startDownload, 'primary');
    ui.stop = button('Durdur ve Şimdiye Kadarkileri Kaydet', () => finishRun(state.run, 'stopped'), 'stop');

    ui.preview = h('div', { class: 'card', role: 'status', hidden: true });
    ui.notice = h('div', { class: 'card warn', role: 'alert', hidden: true });

    ui.bar = h('div', { class: 'bar' });
    ui.track = h(
      'div',
      { class: 'track', role: 'progressbar', 'aria-label': 'İndirme ilerlemesi', 'aria-valuemin': '0', 'aria-valuemax': '100' },
      ui.bar
    );
    ui.status = h('p', { role: 'status' });
    ui.elapsed = h('span');
    ui.remaining = h('span');
    ui.failed = h('span');
    ui.failures = h('ul', { class: 'failures', hidden: true });
    ui.progress = h(
      'div',
      { class: 'card', hidden: true },
      ui.track, ui.status, h('div', { class: 'stats' }, ui.elapsed, ui.remaining, ui.failed), ui.failures
    );
    ui.save = button('TXT İndir', () => saveOutput(false));
    ui.copy = button('Panoya Kopyala', copyOutput);
    ui.feedback = h('p', { class: 'muted', role: 'status', hidden: true });

    // Algılama ve ayarlar
    ui.engine = h('p', { class: 'muted' });
    ui.rules = h('p', { class: 'muted' });
    ui.pickLink = button('Ekrandan Bölüm Linki Seç', () => startPicker('list'));
    ui.pickContent = button('Ekrandan Metin Alanı Seç', () => startPicker('content'));
    ui.forget = button('Kayıtlı Kuralları Sil', () => {
      site.save({ list: '', content: '' });
      refreshPanel();
      showFeedback('Bu siteye ait kayıtlı kurallar silindi.');
    });
    ui.hide = button('Bu Sitede Gizle', toggleHidden);
    ui.everywhere = h('input', {
      type: 'checkbox',
      onchange: () => {
        everywhere.save(ui.everywhere.checked).catch(() => {
          ui.everywhere.checked = everywhere.on = false;
          showFeedback('Ayar kaydedilemedi: eklentinin deposuna erişilemiyor.');
        });
      }
    });
    ui.everywhereRow = h(
      'label',
      { class: 'check', hidden: !everywhere.available },
      ui.everywhere,
      'Butonu her sitede göster (bölüm algılanmasa da)'
    );
    ui.settings = h(
      'details',
      {},
      h('summary', {}, 'Algılama ve ayarlar'),
      h(
        'div',
        { class: 'group' },
        ui.engine,
        h('p', { class: 'muted' }, 'Liste ya da metin yanlış algılanıyorsa ekranda göstererek öğretin. Bölüm linkini ' +
          'içindekiler sayfasında, metin alanını bir bölüm sayfasında seçin.'),
        h('div', { class: 'two' }, ui.pickLink, ui.pickContent),
        ui.rules,
        ui.forget,
        ui.everywhereRow,
        ui.hide,
        h('p', { class: 'muted' }, 'Butonun görünmediği bir sitede paneli açmak için adresin sonuna ', h('code', {}, OPEN_HASH), ' yazın.')
      )
    );

    ui.panel = h(
      'div',
      { class: 'panel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'tp-title', tabIndex: -1 },
      h('div', { class: 'head' }, h('div', { class: 'head-text' }, ui.title, ui.count), ui.refresh, ui.close),
      h('div', { class: 'tabs', role: 'tablist' }, ui.tabList, ui.tabCrawl),
      h(
        'div',
        { class: 'body' },
        ui.listPane,
        ui.crawlPane,
        h(
          'div',
          { class: 'two' },
          h('label', { class: 'field' }, 'İstekler arası bekleme (ms)', ui.delay),
          h('label', { class: 'check' }, ui.jitter, `Rastgele ek bekleme (+0–${CONFIG.jitterMs} ms)`)
        ),
        h('div', { class: 'two' }, ui.test, ui.begin),
        ui.preview,
        ui.notice,
        ui.progress,
        ui.stop,
        h('div', { class: 'group' }, h('div', { class: 'two' }, ui.save, ui.copy), ui.feedback),
        ui.settings
      )
    );
    ui.overlay = h(
      'div',
      {
        class: 'overlay',
        hidden: true,
        onclick: (event) => {
          if (event.target === ui.overlay) closePanel();
        }
      },
      ui.panel
    );

    // Dokunarak öğretme çubuğu
    ui.pickText = h('p', {});
    ui.pickCode = h('code', {});
    ui.pickNarrow = button('Daralt', () => shiftPicker(-1), 'chip');
    ui.pickWiden = button('Genişlet', () => shiftPicker(1), 'chip');
    ui.pickSave = button('Kaydet', savePicker, 'chip primary');
    ui.pickCancel = button('Vazgeç', () => stopPicker(true), 'chip');
    ui.picker = h(
      'div',
      { class: 'picker', role: 'dialog', 'aria-label': 'Ekrandan seçim', hidden: true },
      ui.pickText,
      ui.pickCode,
      h('div', { class: 'row' }, ui.pickNarrow, ui.pickWiden, ui.pickSave, ui.pickCancel)
    );

    root.append(ui.fab, ui.overlay, ui.picker);

    // Karartılmış alana sürükleyince arkadaki sayfa kaymasın.
    ui.overlay.addEventListener(
      'touchmove',
      (event) => {
        if (event.target === ui.overlay) event.preventDefault();
      },
      { passive: false }
    );

    // Klavye: Escape kapatır, Tab panelin içinde döner.
    root.addEventListener('keydown', (event) => {
      if (ui.overlay.hidden) return;
      if (event.key === 'Escape') {
        closePanel();
      } else if (event.key === 'Tab') {
        const focusable = Array.from(ui.panel.querySelectorAll('button,select,input,a[href],summary')).filter(
          (el) => !el.disabled && el.getClientRects().length
        );
        const edge = event.shiftKey ? focusable[0] : focusable[focusable.length - 1];
        if (root.activeElement === edge || (event.shiftKey && root.activeElement === ui.panel)) {
          event.preventDefault();
          focusable[event.shiftKey ? focusable.length - 1 : 0].focus();
        }
      }
    });

    // Dokunuş ve tuşlar sitenin document düzeyindeki dinleyicilerine (kısayol, pop-up reklam) sızmasın.
    const isolated = [
      'click', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'keydown', 'keyup', 'keypress'
    ];
    for (const type of isolated) {
      root.addEventListener(type, (event) => event.stopPropagation(), { passive: true });
    }

    document.body.appendChild(host);
    // Paylaşılan stil sayfası bu ortamda sessizce uygulanmadıysa klasik <style> öğesine dön.
    if (getComputedStyle(host).position !== 'fixed') root.prepend(h('style', { textContent: PANEL_CSS }));
  }

  /* ======================================================================
   * 10. Panel davranışı: tarama, aralık seçimi, önizleme
   * ==================================================================== */

  // Liste site tarafından geç/parça parça doldurulursa panel açıkken kendini günceller.
  const listObserver = new MutationObserver(() => {
    if (document.links.length === linkCount && state.chapters.length) return;
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => scan(false), 400);
  });

  function openPanel(mode) {
    buildUi();
    ui.overlay.hidden = false;
    ui.fab.hidden = true;
    if (!isBusy()) refreshPanel(mode);
    listObserver.observe(document.body, { childList: true, subtree: true });
    ui.panel.focus({ preventScroll: true });
  }

  function closePanel() {
    listObserver.disconnect();
    clearTimeout(rescanTimer);
    ui.overlay.hidden = true;
    ui.fab.hidden = false;
    ui.fab.focus({ preventScroll: true });
  }

  /** Bölüm listesi sekmesi kapalıysa sitenin kendi sekmesini açar; gelen listeyi gözlemci yakalar. */
  function openTocTab(adapter) {
    const tab = adapter.openToc && document.querySelector(adapter.openToc);
    if (!tab || tab.closest('li.active') || tab.classList.contains('active')) return;
    state.openingToc = true;
    tab.click();
    setTimeout(() => {
      state.openingToc = false;
      render();
    }, 8000);
  }

  /** Sayfayı baştan çözümler ve uygun sekmeyi seçer. */
  function refreshPanel(mode) {
    const { adapter, isToc, isReader } = analyzePage();
    state.adapter = adapter;
    if (isToc) openTocTab(adapter);
    scan(false);
    if (!mode) mode = !isToc && isReader ? 'crawl' : 'list';
    setMode(mode);
    // Hiçbir şey bulunamadıysa öğretme düğmeleri göz önünde olsun.
    ui.settings.open = mode === 'list' ? !state.chapters.length && !state.openingToc : !state.page || !state.page.result;
  }

  function setMode(mode) {
    if (isBusy()) return;
    state.mode = mode;
    if (mode === 'crawl') inspectCurrentPage();
    render();
  }

  /** Bölüm listesini yeniden tarar; kullanıcının seçtiği aralığı mümkünse korur. */
  function scan(manual) {
    if (isBusy()) return;
    linkCount = document.links.length;
    const found = collectChapters(document, location.href, state.adapter);
    const server = state.serverToc && state.serverToc.url === location.href ? state.serverToc.chapters : [];
    if (server.length > found.chapters.length) found.chapters = server;
    if (state.reversed) found.chapters = renumber(found.chapters.slice().reverse());
    applyChapters(found);
    if (manual) ui.count.textContent += ' · yenilendi';
    if (state.adapter && state.adapter.serverToc && (manual || !server.length)) loadServerToc();
  }

  const renumber = (chapters) => chapters.map((chapter, i) => ({ ...chapter, index: i + 1 }));

  function applyChapters({ chapters, via }) {
    const old = state.chapters;
    const changed =
      chapters.length !== old.length ||
      chapters.some((chapter, i) => chapter.url !== old[i].url || chapter.title !== old[i].title);
    if (changed) {
      const oldStart = old[ui.start.selectedIndex];
      const oldEnd = old[ui.end.selectedIndex];
      const endWasLast = !oldEnd || ui.end.selectedIndex === old.length - 1;
      for (const select of [ui.start, ui.end]) {
        select.replaceChildren(...chapters.map((chapter) => h('option', {}, `${chapter.index}. ${chapter.title.slice(0, 120)}`)));
      }
      const position = (chapter, fallback) => {
        const index = chapter ? chapters.findIndex((item) => item.url === chapter.url) : -1;
        return index >= 0 ? index : fallback;
      };
      const last = chapters.length - 1;
      const start = position(oldStart, 0);
      ui.start.selectedIndex = start;
      ui.end.selectedIndex = Math.max(start, endWasLast ? last : position(oldEnd, last));
    }
    state.chapters = chapters;
    state.via = via;
    state.book = readBook(document, location.href, state.adapter, !chapters.length);
    render();
  }

  /** RoyalRoad gibi siteler tabloyu JS ile sayfalara böler; ham HTML'de listenin tamamı vardır. */
  async function loadServerToc() {
    const url = location.href;
    if (state.loadingToc) return;
    state.loadingToc = true;
    render();
    try {
      const page = await requestPage(url, new AbortController().signal);
      if (page.ok && location.href === url) {
        const doc = new DOMParser().parseFromString(page.html, 'text/html');
        state.serverToc = { url, chapters: collectChapters(doc, url, state.adapter).chapters };
      }
    } catch (_) {
      // Tam liste alınamadı: ekrandaki bağlantılarla devam edilir.
    }
    state.loadingToc = false;
    if (!isBusy() && state.serverToc && state.serverToc.url === url && state.serverToc.chapters.length > state.chapters.length) {
      const chapters = state.serverToc.chapters;
      applyChapters({ chapters: state.reversed ? renumber(chapters.slice().reverse()) : chapters, via: state.via });
    }
    render();
  }

  function reverseList() {
    state.reversed = !state.reversed;
    const last = state.chapters.length - 1;
    const [start, end] = [last - ui.end.selectedIndex, last - ui.start.selectedIndex];
    applyChapters({ chapters: renumber(state.chapters.slice().reverse()), via: state.via });
    selectRange(start, end);
  }

  function findReadingPosition() {
    const marked = state.chapters.findIndex((chapter) => chapter.reading);
    if (marked >= 0) return marked;
    const id = state.adapter && state.adapter.readingId ? state.adapter.readingId(document) : '';
    return id ? state.chapters.findIndex((chapter) => chapter.id === id) : -1;
  }

  function selectRange(start, end) {
    ui.start.selectedIndex = start;
    ui.end.selectedIndex = end;
    renderSelection();
  }

  function clampInput(input, fallback) {
    const value = Math.round(Number(input.value));
    if (!input.value || !Number.isFinite(value)) return fallback;
    return Math.min(Number(input.max), Math.max(Number(input.min), value));
  }
  const readDelay = () => clampInput(ui.delay, CONFIG.delayMs);
  const readCrawlCount = () => clampInput(ui.crawlCount, CONFIG.crawlDefault);
  const nextDelay = () => readDelay() + (ui.jitter.checked ? Math.random() * CONFIG.jitterMs : 0);

  /** Takip modu: açık sayfanın metnini ve sonraki bölüm bağlantısını çözümler. */
  function inspectCurrentPage() {
    const book = readBook(document, location.href, state.adapter, true);
    const chapter = { index: 1, url: normalizeUrl(location.href, location.href), title: '' };
    try {
      const result = extractChapter(document, location.href, chapter, { adapter: state.adapter, book });
      state.page = { book, chapter: { ...chapter, title: result.title }, result, error: '' };
    } catch (error) {
      state.page = { book, chapter, result: null, error: error.message };
    }
  }

  function renderSelection() {
    if (!state.chapters.length) {
      ui.selection.textContent = '';
      return;
    }
    const start = ui.start.selectedIndex;
    const end = ui.end.selectedIndex;
    const count = end - start + 1;
    const average = readDelay() + (ui.jitter.checked ? CONFIG.jitterMs / 2 : 0) + 600; // ~600 ms sayfa yükü
    ui.selection.textContent =
      `${count} bölüm seçili · yaklaşık ${formatDuration(count * average)} · ${state.book.slug}_${start + 1}-${end + 1}.txt`;
  }

  /** Arayüzün tamamını duruma göre günceller (tek doğruluk noktası). */
  function render() {
    if (!host) return;
    const running = isRunning();
    const busy = isBusy();
    const listMode = state.mode === 'list';
    const chapters = state.chapters;
    const page = state.page;
    const book = running ? state.run.context.book : listMode ? state.book : page && page.book;

    ui.title.textContent = book ? book.title : 'TomePull';
    if (listMode) {
      ui.count.textContent = chapters.length
        ? `${chapters.length} bölüm bulundu · ${state.via}${state.loadingToc ? ' · tam liste alınıyor…' : ''}`
        : state.openingToc ? 'Bölüm listesi yükleniyor…' : 'Bu sayfada bölüm listesi bulunamadı.';
    } else {
      ui.count.textContent = 'Açık bölümden başlayıp “Sonraki” bağlantısını izler.';
    }

    ui.tabList.setAttribute('aria-selected', String(listMode));
    ui.tabCrawl.setAttribute('aria-selected', String(!listMode));
    ui.tabList.disabled = ui.tabCrawl.disabled = busy;
    ui.listPane.hidden = !listMode;
    ui.crawlPane.hidden = listMode;
    ui.refresh.hidden = !listMode;
    ui.refresh.disabled = busy;

    // İçindekiler modu
    const noList = busy || !chapters.length;
    for (const el of [ui.start, ui.end, ui.chipAll, ui.chipFirst, ui.chipLast, ui.chipReading, ui.reverse]) el.disabled = noList;
    ui.chipReading.hidden = findReadingPosition() < 0;
    const descending = sequenceInfo(chapterNumbers(chapters)).descending;
    const paged = Boolean(
      chapters.length && state.adapter && state.adapter.paged && document.querySelector(state.adapter.paged)
    );
    ui.reverse.classList.toggle('hint', descending);
    ui.listHint.textContent = !chapters.length
      ? state.openingToc ? '' : 'Sitedeki bölüm listesini açıp yenileyin; olmazsa aşağıdan bölüm linkini ekranda gösterin.'
      : descending
        ? 'Liste en yeni bölümden başlıyor görünüyor. Hikâye sırası için Sırayı Ters Çevir’e dokunun.'
        : paged
          ? 'Bu site listeyi sayfalara bölüyor; burada yalnızca açık sayfadaki bölümler var. Hepsi için ilk bölümü açıp Sonraki Bölüm Takibi’ni kullanın.'
          : '';
    ui.listHint.hidden = !ui.listHint.textContent;
    renderSelection();

    // Sonraki Bölüm modu
    if (page && page.result) {
      ui.crawlFrom.textContent = `Başlangıç: ${page.result.title} (${formatNumber(page.result.text.length)} karakter)`;
      ui.crawlNext.textContent = page.result.next
        ? `Sonraki: ${page.result.next.text || page.result.next.url}`
        : `${page.result.nextIssue}. Yalnızca bu bölüm alınabilir.`;
    } else {
      ui.crawlFrom.textContent = 'Bu sayfada bölüm metni bulunamadı.';
      ui.crawlNext.textContent = 'Bir bölüm sayfası açın ya da aşağıdan metin alanını ekranda gösterin.';
    }
    ui.crawlAll.disabled = busy;
    ui.crawlCount.disabled = busy || ui.crawlAll.checked;

    // Ortak düğmeler
    const ready = listMode ? chapters.length > 0 : Boolean(page && page.result);
    ui.test.disabled = ui.begin.disabled = busy || !ready;
    ui.test.textContent = state.testing ? 'Bölüm çekiliyor…' : '1 Bölüm Test Et (Önizle)';
    ui.stop.hidden = !running;
    ui.save.disabled = ui.copy.disabled = running || !state.output;

    // Algılama ve ayarlar
    ui.engine.textContent = `Algılanan site yapısı: ${state.adapter ? state.adapter.name : 'bilinmiyor (otomatik algılama)'}`;
    const { list, content, hidden } = site.data;
    ui.rules.textContent = `Bu siteye kayıtlı kurallar — ${[list && `liste: ${list}`, content && `metin: ${content}`].filter(Boolean).join(' · ')}`;
    ui.rules.hidden = ui.forget.hidden = !site.hasRules();
    ui.hide.textContent = hidden ? 'Bu Sitede Yeniden Göster' : 'Bu Sitede Gizle';
    ui.everywhere.checked = everywhere.on;
    for (const el of [ui.pickLink, ui.pickContent, ui.forget, ui.hide]) el.disabled = busy;

    const run = state.run;
    ui.fabLabel.textContent = !running
      ? 'TXT İndir'
      : `${run.paused ? 'Duraklatıldı ' : ''}${run.results.length}${Number.isFinite(run.limit) ? '/' + run.limit : ' bölüm'}`;
  }

  function toggleHidden() {
    const hidden = !site.data.hidden;
    const saved = site.save({ hidden });
    render();
    if (!hidden) {
      showFeedback('Buton bu sitede yeniden gösterilecek.');
    } else if (saved) {
      closePanel();
      ui.fab.hidden = true;
    } else {
      showFeedback('Ayar kaydedilemedi: site depolamaya izin vermiyor.');
    }
  }

  function showFeedback(message) {
    ui.feedback.textContent = message;
    ui.feedback.hidden = false;
  }

  function challengeLink(chapter) {
    return h('a', { class: 'btn', href: chapter.url, target: '_blank', rel: 'noopener' }, 'Doğrulama Sayfasını Aç');
  }

  async function testChapter() {
    const crawl = state.mode === 'crawl';
    const chapter = crawl ? state.page && state.page.chapter : state.chapters[ui.start.selectedIndex];
    if (!chapter || isBusy()) return;
    const context = { adapter: state.adapter, book: crawl ? state.page.book : state.book };
    state.testing = true;
    ui.preview.className = 'card';
    ui.preview.replaceChildren(h('p', {}, `[${chapter.index}] ${chapter.title} çekiliyor…`));
    ui.preview.hidden = false;
    render();

    try {
      const result = crawl
        ? extractChapter(document, location.href, chapter, context)
        : await loadChapter(chapter, context, new AbortController().signal, (message) => {
            ui.preview.replaceChildren(h('p', {}, message));
          });
      const excerpt = result.text.slice(0, CONFIG.previewChars);
      ui.preview.replaceChildren(
        h('h3', {}, `[${chapter.index}] ${result.title}`),
        h('p', { class: 'muted' }, `${formatNumber(result.text.length)} karakter · ${formatNumber(result.paragraphCount)} paragraf`),
        h('p', { class: 'muted' }, 'Yakalayan seçici: ', h('code', {}, result.selector)),
        ...(crawl ? [h('p', { class: 'muted' }, 'Sonraki bağlantı: ', result.next ? h('code', {}, result.next.url) : result.nextIssue)] : []),
        h('div', { class: 'excerpt' }, excerpt + (result.text.length > excerpt.length ? '…' : ''))
      );
    } catch (error) {
      const blocked = error.kind === 'cloudflare';
      ui.preview.className = 'card error';
      ui.preview.replaceChildren(
        h('h3', {}, 'Önizleme alınamadı'),
        h('p', {}, blocked
          ? 'Site Cloudflare doğrulaması istiyor. Bölümü yeni sekmede açıp doğrulamayı tamamlayın, sonra testi tekrarlayın.'
          : error.message),
        ...(blocked ? [challengeLink(chapter)] : [])
      );
    } finally {
      state.testing = false;
      render();
    }
  }

  /* ======================================================================
   * 11. Dokunarak öğretme (ekrandan seçim)
   * ==================================================================== */

  const PICK_EVENTS = [
    'pointerdown', 'pointerup', 'pointercancel', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'click', 'keydown'
  ];
  const picker = { kind: '', levels: [], position: 0, press: null, clearHighlight: null };

  /** Başka sayfalarda da geçerli kalacak ad mı? (rakamlı, üretilmiş ve durum bildiren adlar elenir) */
  function isStableName(name) {
    return (
      /^[a-z][a-z_-]{1,39}$/i.test(name) &&
      !/^(?:active|current|selected|visited|read|unread|reading|open|show|in|odd|even|first|last|hover|focus|fade)$/i.test(name) &&
      !/^(?:css|sc|jsx|svelte)-/i.test(name)
    );
  }

  function simpleSelector(el) {
    if (el === document.body) return 'body';
    if (el.id && isStableName(el.id)) return `#${CSS.escape(el.id)}`;
    const classes = Array.from(el.classList).filter(isStableName).slice(0, 2);
    return el.tagName.toLowerCase() + classes.map((name) => `.${CSS.escape(name)}`).join('');
  }

  /** Gerekirse üst öğelerle daraltarak, sayfada tek öğeye karşılık gelen genel seçici üretir. */
  function stableSelector(el) {
    let selector = simpleSelector(el);
    let up = el.parentElement;
    for (let depth = 0; depth < 5 && up && up !== document.body && queryAll(document, selector).length > 1; depth++) {
      const wider = `${simpleSelector(up)} ${selector}`;
      if (queryAll(document, wider).length < queryAll(document, selector).length) selector = wider;
      up = up.parentElement;
    }
    return selector;
  }

  /** Dokunulan bağlantıdan yukarı çıkarak "aynı yapıdaki tüm bağlantılar" seçenekleri. */
  function linkLevels(link) {
    const family = (a) => {
      const info = classifyLink(a, location.href);
      if (info) return info.key;
      const href = normalizeUrl(a.getAttribute('href'), location.href);
      return href ? new URL(href).pathname.replace(/\/?[^/]*\/?$/, '') : null;
    };
    const own = family(link);
    const levels = [];
    let path = 'a';
    for (let up = link.parentElement; up && up !== document.documentElement; up = up.parentElement) {
      const selector = `${stableSelector(up)} > ${path}`;
      const links = queryAll(document, selector).filter((a) => a.hasAttribute('href'));
      const count = new Set(links.map((a) => a.getAttribute('href'))).size;
      const pure = links.filter((a) => family(a) === own).length >= links.length * 0.8;
      if (count && (!levels.length || count > levels[levels.length - 1].count)) {
        levels.push({ selector, count, pure, summary: `${count} bağlantı seçildi` });
      }
      path = `${up.tagName.toLowerCase()} > ${path}`;
    }
    let position = 0;
    levels.forEach((level, i) => {
      if (level.pure) position = i;
    });
    return { levels, position };
  }

  /** Dokunulan paragraftan yukarı çıkarak metin kapsayıcısı seçenekleri. */
  function contentLevels(target) {
    const levels = [];
    let el = target.closest('p,li,blockquote,h1,h2,h3,h4') || target;
    if (el !== document.body && textLength(el) < 1000 && el.parentElement) el = el.parentElement;
    for (; el && el !== document.documentElement; el = el.parentElement) {
      const chars = textLength(cloneWithoutScripts(el));
      if (!chars || (levels.length && chars <= levels[levels.length - 1].chars * 1.02)) continue;
      levels.push({
        selector: stableSelector(el),
        chars,
        dense: linkDensity(el) > 0.2,
        summary: `${formatNumber(chars)} karakterlik alan seçildi`
      });
    }
    // Metin belirgin biçimde (>= %30) artarken yüksel; menü/bağlantı ağırlıklı alanlara çıkma.
    let position = 0;
    while (
      position + 1 < levels.length && !levels[position + 1].dense &&
      levels[position + 1].selector !== 'body' && levels[position + 1].chars >= levels[position].chars * 1.3
    ) {
      position++;
    }
    return { levels, position };
  }

  function cloneWithoutScripts(el) {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('script,style,noscript,template').forEach((item) => item.remove());
    return clone;
  }

  function startPicker(kind) {
    if (isBusy()) return;
    closePanel();
    ui.fab.hidden = true;
    ui.picker.hidden = false;
    Object.assign(picker, { kind, levels: [], position: 0, press: null });
    renderPicker(kind === 'list'
      ? 'Listedeki herhangi bir bölüm linkine dokunun. Sayfayı kaydırabilirsiniz.'
      : 'Hikâye metnindeki herhangi bir paragrafa dokunun. Sayfayı kaydırabilirsiniz.');
    for (const type of PICK_EVENTS) window.addEventListener(type, onPickEvent, { capture: true, passive: false });
  }

  function stopPicker(reopen) {
    for (const type of PICK_EVENTS) window.removeEventListener(type, onPickEvent, { capture: true });
    if (picker.clearHighlight) picker.clearHighlight();
    picker.clearHighlight = null;
    ui.picker.hidden = true;
    ui.fab.hidden = false;
    if (reopen) openPanel(picker.kind === 'content' ? 'crawl' : 'list');
  }

  /**
   * iPadOS, tıklanabilir olmayan öğelerde (ör. düz paragraf) "click" üretmez; bu yüzden seçim
   * pointerup ile yapılır, sonradan gelen "click" ise linkin açılmaması için engellenir.
   */
  function onPickEvent(event) {
    if (event.target === host) return; // kendi düğmelerimiz
    if (event.type === 'keydown') {
      if (event.key === 'Escape') stopPicker(true);
      return;
    }
    event.stopImmediatePropagation();
    if (event.type === 'click') event.preventDefault();
    if (event.type === 'pointerdown') {
      picker.press = { x: event.clientX, y: event.clientY, at: Date.now() };
    } else if (event.type === 'pointercancel') {
      picker.press = null; // kaydırma başladı
    } else if (event.type === 'pointerup' && picker.press) {
      const { x, y, at } = picker.press;
      picker.press = null;
      const isTap = Math.hypot(event.clientX - x, event.clientY - y) < 12 && Date.now() - at < 800;
      if (isTap && event.target instanceof Element) pick(event.target);
    }
  }

  function pick(target) {
    if (picker.kind === 'list') {
      const row = target.closest('li,tr');
      const link = target.closest('a[href]') || (row && row.querySelector('a[href]'));
      if (!link) {
        renderPicker('Dokunduğunuz yerde link yok. Bir bölüm linkine dokunun.');
        return;
      }
      Object.assign(picker, linkLevels(link));
    } else {
      Object.assign(picker, contentLevels(target));
    }
    renderPicker(picker.levels.length ? '' : 'Burada seçilebilecek bir şey yok. Başka bir yere dokunun.');
  }

  function shiftPicker(step) {
    picker.position = Math.min(picker.levels.length - 1, Math.max(0, picker.position + step));
    renderPicker('');
  }

  function renderPicker(message) {
    const level = picker.levels[picker.position];
    if (picker.clearHighlight) picker.clearHighlight();
    picker.clearHighlight = level
      ? mountStyle(document, `${level.selector} {
          outline: 3px solid #ffd60a !important;
          outline-offset: 2px !important;
          background-color: rgba(255, 214, 10, .2) !important;
        }`)
      : null;
    ui.pickText.textContent = message || `${level.summary}. Doğruysa Kaydet’e dokunun; değilse genişletin ya da başka yere dokunun.`;
    ui.pickCode.textContent = level ? level.selector : '';
    ui.pickCode.hidden = !level;
    ui.pickSave.disabled = !level;
    ui.pickNarrow.disabled = !level || picker.position === 0;
    ui.pickWiden.disabled = !level || picker.position === picker.levels.length - 1;
  }

  function savePicker() {
    const level = picker.levels[picker.position];
    if (!level) return;
    const saved = site.save({ [picker.kind]: level.selector });
    stopPicker(true);
    showFeedback(saved
      ? `Kural kaydedildi; ${location.hostname} adresinde artık otomatik kullanılacak.`
      : 'Site depolamaya izin vermiyor: kural yalnızca bu sayfa açıkken geçerli.');
  }

  /* ======================================================================
   * 12. Toplu indirme
   * ==================================================================== */

  function startDownload() {
    if (isBusy()) return;
    const crawl = state.mode === 'crawl';
    if (crawl) inspectCurrentPage();
    if (crawl ? !state.page.result : !state.chapters.length) {
      render();
      return;
    }
    const queue = crawl ? [state.page.chapter] : state.chapters.slice(ui.start.selectedIndex, ui.end.selectedIndex + 1);
    const run = {
      mode: state.mode,
      context: { adapter: state.adapter, book: crawl ? state.page.book : state.book },
      chapters: queue, // takip modunda her bölümden sonra bir öğe eklenir
      limit: crawl ? (ui.crawlAll.checked ? Infinity : readCrawlCount()) : queue.length,
      bookChapterCount: crawl ? 0 : state.chapters.length,
      results: [], // i. sonuç = chapters[i]; { title, text } veya { error }
      controller: new AbortController(),
      startedAt: Date.now(),
      pausedAt: 0,
      pausedMs: 0,
      paused: false,
      resume: null,
      finished: false,
      outcome: '',
      endNote: ''
    };
    state.run = run;
    state.output = null;
    ui.preview.hidden = true;
    ui.notice.hidden = true;
    ui.feedback.hidden = true;
    ui.failures.hidden = true;
    ui.progress.hidden = false;
    ticker = setInterval(renderProgress, 1000);
    screenLock.acquire();
    render();
    renderProgress();
    ui.progress.scrollIntoView({ block: 'nearest' });

    downloadAll(run).catch((error) => {
      // Beklenmeyen bir hata olsa bile o ana kadar çekilenler kaydedilir.
      console.error('[TomePull]', error);
      finishRun(run, 'crashed');
    });
  }

  const progressLabel = (run, i) =>
    `${i + 1}${Number.isFinite(run.limit) ? ` / ${run.limit}` : ''} — ${run.chapters[i].title || 'sonraki bölüm'}`;

  async function downloadAll(run) {
    const { chapters, results, context } = run;
    const { signal } = run.controller;
    const crawl = run.mode === 'crawl';
    let streak = 0; // art arda geçici hata sayısı
    let streakFloor = 0; // bu konumdan öncekiler bir kez geri sarıldı, yeniden sayılmaz

    for (let i = 0; i < chapters.length; i++) {
      const chapter = chapters[i];
      const label = progressLabel(run, i);
      ui.status.textContent = `${label} çekiliyor...`;

      let failure = null;
      let result;
      try {
        result = crawl && i === 0
          ? extractChapter(document, location.href, chapter, context) // açık sayfa yeniden çekilmez
          : await loadChapter(chapter, context, signal, (message) => {
              ui.status.textContent = `${label}: ${message}`;
            });
      } catch (error) {
        if (run.finished) return;
        failure = error;
        result = { error: error.message || String(error) };
      }
      if (run.finished) return;

      if (failure && failure.kind === 'cloudflare') {
        await pauseRun(
          run,
          'Cloudflare doğrulaması gerekiyor',
          'Site, tarayıcı doğrulaması istedi. Aşağıdaki düğmeyle bölümü yeni sekmede açın, doğrulamayı ' +
            'tamamlayıp bu sekmeye dönün ve Devam Et’e dokunun. Çekilen bölümler korunuyor.',
          chapter
        );
        if (run.finished) return;
        i--; // aynı bölümü yeniden dene
        continue;
      }
      if (crawl && failure && failure.kind === 'transient') {
        // Bu bölüm açılmadan sonrakinin adresi bilinemez; atlamak yerine duraklatılır.
        await pauseRun(run, 'Sıradaki bölüm alınamadı', `${result.error}. Bağlantınızı kontrol edip Devam Et’e dokunun.`, null);
        if (run.finished) return;
        i--;
        continue;
      }
      if (crawl && i > 0 && !failure && result.text === results[i - 1].text) {
        run.endNote = 'Site aynı bölümü yeniden döndürdü, takip burada bitti.';
        break;
      }

      results[i] = result;
      streak = failure && failure.kind === 'transient' && i >= streakFloor ? streak + 1 : 0;

      if (crawl && chapters.length < run.limit) {
        const next = failure ? failure.next : result.next;
        if (next && !chapters.some((item) => item.url === next.url)) {
          chapters.push({ index: chapters.length + 1, url: next.url, title: '' });
        } else {
          run.endNote = next
            ? 'Sonraki bağlantı daha önce alınan bir bölüme dönüyor.'
            : `${failure ? 'Sonraki bölüm bağlantısı alınamadı' : result.nextIssue}.`;
        }
      }
      render();
      renderProgress();

      const isLast = i === chapters.length - 1;
      if (streak >= CONFIG.pauseAfterFailures && !isLast) {
        await pauseRun(
          run,
          `Art arda ${streak} bölüm alınamadı`,
          `Son hata: ${result.error}. Bağlantınızı kontrol edip Devam Et’e dokunun; bu bölümler yeniden denenecek.`,
          null
        );
        if (run.finished) return;
        streakFloor = i + 1;
        i -= streak;
        results.length = i + 1;
        streak = 0;
        continue;
      }
      if (!isLast) {
        await sleep(nextDelay(), signal);
        if (run.finished) return;
      }
    }
    finishRun(run, 'completed');
  }

  /** Devam Et'e basılana ya da indirme durdurulana kadar bekler. */
  function pauseRun(run, heading, message, chapter) {
    return new Promise((resolve) => {
      run.paused = true;
      run.pausedAt = Date.now();
      ui.status.textContent = `${progressLabel(run, Math.min(run.results.length, run.chapters.length - 1))}: duraklatıldı`;
      run.resume = () => {
        run.paused = false;
        run.pausedMs += Date.now() - run.pausedAt;
        run.resume = null;
        ui.notice.hidden = true;
        render();
        renderProgress();
        resolve();
      };
      ui.notice.replaceChildren(
        h('h3', {}, heading),
        h('p', {}, message),
        h(
          'div',
          { class: 'row' },
          ...(chapter ? [challengeLink(chapter)] : []),
          button('Devam Et', () => run.resume && run.resume(), 'primary')
        )
      );
      ui.notice.hidden = false;
      render();
      renderProgress();
      ui.notice.scrollIntoView({ block: 'nearest' });
    });
  }

  /**
   * İndirmeyi sonlandırır ve TXT'yi kaydeder. "Durdur" dokunuşunda eşzamanlı çalışır;
   * böylece Safari indirmeyi kullanıcı hareketine bağlı sayar.
   */
  function finishRun(run, outcome) {
    if (!run || run.finished) return;
    run.finished = true;
    run.outcome = outcome;
    if (run.resume) run.resume();
    run.controller.abort();
    clearInterval(ticker);
    screenLock.release();

    const output = run.results.length ? buildOutput(run) : null;
    state.output = output;
    renderProgress();
    renderFailures(run);

    const prefix = {
      completed: 'Tamamlandı',
      stopped: 'Durduruldu',
      crashed: 'Beklenmeyen bir hata nedeniyle durdu'
    }[outcome];
    const goal = Number.isFinite(run.limit) ? `${run.limit} bölümden ${output ? output.successCount : 0} tanesi` : `${output ? output.successCount : 0} bölüm`;
    ui.status.textContent = output
      ? `${prefix}: ${goal} alındı. ${run.endNote}`.trim()
      : `${prefix}: henüz hiç bölüm çekilmemişti, kaydedilecek metin yok.`;
    render();
    if (output && output.successCount) saveOutput(true);
  }

  function renderProgress() {
    const run = state.run;
    if (!run) return;
    const done = run.results.length;
    const bounded = Number.isFinite(run.limit);
    const failed = run.results.filter((result) => result.error).length;
    const percent = run.finished && run.outcome === 'completed' ? 100 : bounded ? Math.round((done / run.limit) * 100) : 0;
    const pausedNow = run.paused ? Date.now() - run.pausedAt : 0;
    const elapsed = Date.now() - run.startedAt - run.pausedMs - pausedNow;

    ui.bar.classList.toggle('open-ended', !bounded && !run.finished);
    ui.bar.style.width = bounded || run.finished ? `${percent}%` : '';
    if (bounded || run.finished) ui.track.setAttribute('aria-valuenow', String(percent));
    else ui.track.removeAttribute('aria-valuenow');
    ui.elapsed.textContent = `Geçen: ${formatDuration(elapsed)}`;
    ui.remaining.hidden = run.finished || !bounded;
    ui.remaining.textContent = `Kalan: ${done ? '~' + formatDuration((elapsed / done) * (run.limit - done)) : 'hesaplanıyor'}`;
    ui.failed.textContent = `Başarısız: ${failed}`;
    ui.failed.className = failed ? 'bad' : '';
  }

  function renderFailures(run) {
    const rows = [];
    run.results.forEach((result, i) => {
      if (result.error) rows.push(h('li', {}, `[${run.chapters[i].index}] ${run.chapters[i].title || run.chapters[i].url} — ${result.error}`));
    });
    ui.failures.replaceChildren(...rows);
    ui.failures.hidden = !rows.length;
  }

  function saveOutput(automatic) {
    if (!state.output) return;
    downloadText(state.output, root);
    showFeedback(
      `${state.output.filename} hazır.` +
        (automatic ? ' Safari indirme penceresini açmadıysa TXT İndir düğmesine dokunun.' : '')
    );
  }

  async function copyOutput() {
    if (!state.output) return;
    const { text } = state.output;
    showFeedback(
      (await copyText(text))
        ? `Metnin tamamı panoya kopyalandı (${formatNumber(text.length)} karakter).`
        : 'Panoya kopyalanamadı. TXT İndir düğmesini kullanın.'
    );
  }

  /* ======================================================================
   * 13. Başlatma ve akıllı görünürlük
   * ==================================================================== */

  let lastUrl = location.href;

  /** Butonu yalnızca gerekli sayfalarda gösterir; açık panele ve süren işe dokunmaz. */
  function updateVisibility() {
    if (host && (isBusy() || !ui.overlay.hidden || !ui.picker.hidden)) return;
    const visible = !site.data.hidden && (everywhere.on || shouldShowButton());
    if (visible) buildUi();
    if (host) ui.fab.hidden = !visible;
  }

  function openFromHash() {
    if (location.hash.toLowerCase() !== OPEN_HASH) return false;
    if (!host || ui.overlay.hidden) openPanel();
    return true;
  }

  function onPossibleNavigation() {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    if (openFromHash()) return;
    state.reversed = false;
    updateVisibility();
    setTimeout(updateVisibility, 2500);
  }

  site.load();
  window.addEventListener('hashchange', onPossibleNavigation);
  window.addEventListener('popstate', onPossibleNavigation);
  // Sayfayı yenilemeden gezinen siteler: bağlantıya dokunulduktan sonra adres değişti mi?
  document.addEventListener('click', () => setTimeout(onPossibleNavigation, 1500), { capture: true, passive: true });

  if (!openFromHash()) {
    updateVisibility();
    // İçeriği sonradan yükleyen siteler için iki kez daha bak.
    setTimeout(updateVisibility, 2500);
    setTimeout(updateVisibility, 7000);
  }
  everywhere.load().then(() => {
    if (everywhere.on) updateVisibility();
    if (host) render();
  });
})();
