/* PRIMUM PWA — логика приложения.
 * Настройка: API_URL (URL веб-приложения Apps Script) и тот же SHARED_TOKEN, что в свойствах Apps Script. */

const CONFIG = {
  API_URL: 'PASTE_API_URL',
  SHARED_TOKEN: 'PASTE_SHARED_TOKEN',
  APP_VERSION: '2.9.0',
  SERVICE_CENTERS: ['Минск', 'Челябинск', 'Улан-Удэ', 'Алматы']
  // Список сотрудников и автопарк грузятся с сервера (листы Employees и Fleet)
  // и кэшируются в IndexedDB. Пароли на клиент не передаются никогда.
};

/* Сколько живёт сохранённая сессия. Окно скользящее: отсчёт обновляется при
   каждом запуске, поэтому у того, кто пользуется приложением регулярно,
   пароль не спрашивается, а забытый на неделю телефон доступа не даёт. */
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/* Приём/сдача ТС: сколько снимков разрешено на один отчёт. */
const HO_MAX_PHOTOS = 10;

/* ---------- IndexedDB ---------- */
const SHELL_CACHE = 'primum-shell-v30';
const DB_NAME = 'primum';
const DB_VER = 3;   // v2 — отчёты о приёме/сдаче ТС, v3 — снимки документов
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('queue')) db.createObjectStore('queue', { keyPath: 'client_id' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('handover')) db.createObjectStore('handover', { keyPath: 'client_id' });
      if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
    };
    r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); res(r.result); };
    r.onerror = () => rej(r.error);
  });
}
async function idbPut(store, value, key) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite');
    db.close(); // Открытая транзакция завершится до закрытия.
    tx.objectStore(store).put(value, key);
    tx.oncomplete = res; tx.onabort = () => rej(tx.error);
  });
}
async function idbGet(store, key) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(store, 'readonly');
    db.close(); // Открытая транзакция завершится до закрытия.
    const rq = tx.objectStore(store).get(key);
    rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error);
  });
}
async function idbAll(store) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(store, 'readonly');
    db.close(); // Открытая транзакция завершится до закрытия.
    const rq = tx.objectStore(store).getAll();
    rq.onsuccess = () => res(rq.result || []); rq.onerror = () => rej(rq.error);
  });
}
async function idbDel(store, key) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite');
    db.close(); // Открытая транзакция завершится до закрытия.
    tx.objectStore(store).delete(key);
    tx.oncomplete = res; tx.onabort = () => rej(tx.error);
  });
}

/* ---------- Хеширование пароля ----------
   Пароль не уходит в открытом виде: считаем SHA-256 и отправляем хеш.
   Иначе пароль попадал бы в журналы Apps Script и историю браузера. */
async function sha256hex(text) {
  if (!(window.crypto && window.crypto.subtle)) throw new Error('no_crypto');
  const buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ---------- Транспорт запросов к серверу ----------
   Apps Script на GET отвечает редиректом на script.googleusercontent.com.
   Safari на iPhone блокирует такой перенаправленный кросс-доменный запрос,
   тогда как Chrome его пропускает — отсюда «работает на ПК, не работает на телефоне».
   Поэтому: сначала обычный fetch (быстро и с понятными ошибками), а при отказе —
   загрузка через <script> (JSONP), на которую правила CORS не распространяются. */

/* Действующий адрес сервера. По умолчанию берётся из CONFIG, но его можно
   переопределить на экране диагностики — это позволяет проверить правильное
   развёртывание прямо с телефона, не перезаливая файлы на хостинг. */
let apiUrlOverride = '';
function apiUrl() { return apiUrlOverride || CONFIG.API_URL; }

function buildQuery(params) {
  return Object.keys(params)
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
    .join('&');
}

function jsonpGet(params, timeoutMs) {
  return new Promise((resolve, reject) => {
    const cb = 'primumCb' + Date.now().toString(36) + Math.floor(Math.random() * 1e6);
    const script = document.createElement('script');
    let finished = false;
    const cleanup = () => {
      try { delete window[cb]; } catch (e) { window[cb] = undefined; }
      if (script.parentNode) script.parentNode.removeChild(script);
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      if (!finished) { finished = true; cleanup(); reject(new Error('jsonp: превышено время ожидания')); }
    }, timeoutMs || 15000);
    window[cb] = (data) => { finished = true; cleanup(); resolve(data); };
    script.onerror = () => {
      if (!finished) { finished = true; cleanup(); reject(new Error('jsonp: запрос не выполнен')); }
    };
    script.src = apiUrl() + '?' + buildQuery(params) + '&callback=' + cb + '&t=' + Date.now();
    document.head.appendChild(script);
  });
}

/** fetch с ограничением по времени: без этого зависшее соединение (частый
 *  случай, когда устройство долго было без сети и ещё восстанавливает Wi-Fi/DNS)
 *  держит запрос десятками секунд, прежде чем браузер сам его оборвёт. */
function fetchWithTimeout(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

/** GET к серверу: fetch с тайм-аутом, при неудаче — JSONP. Возвращает разобранный ответ. */
async function apiGet(params, opts) {
  const o = opts || {};
  const url = apiUrl() + '?' + buildQuery(params) + '&t=' + Date.now();
  try {
    const res = await fetchWithTimeout(url, o.fetchTimeout || 7000);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } catch (e) {
    if (o.noFallback) throw e;
    const reason = e.name === 'AbortError' ? 'таймаут 7с' : e.message;
    console.warn('[PRIMUM] Прямой запрос не прошёл (' + reason + '), пробуем JSONP');
    return await jsonpGet(params, o.timeout || 12000);
  }
}

/* ---------- Состояние ---------- */
const state = {
  employees: [],            // ФИО тех, кто может входить (без паролей)
  engineers: [],            // ФИО ведущих инженеров
  topics: [],               // пункты обращения (источник истины — Code.gs)
  fleet: { tractors: [], trailers: [] },
  /* Какие разделы показывать. Управляется листом Settings в таблице:
     отключённый раздел исчезает из приложения целиком, без объяснений. */
  features: { rating: true, inbox: true, eco: true, newbie: true, handover: true,
              docs: true, name_hints: true },
  bootLoaded: false,
  bootLoading: false,       // идёт первая загрузка справочников без кэша
  lastBootError: '',        // причина последнего сбоя загрузки — для диагностики
  serverVersion: '',        // версия серверной части, если сообщена
  serverOutdated: false,    // адрес ведёт на устаревшее развёртывание
  session: null,            // { fio }
  // опрос по ремонту
  tractor: '', trailer: '', service: '', rating: null, comment: '',
  // номера подставлены из закрепления, а не введены водителем
  vehicleAssigned: false,
  surveyDots: 0, surveyOf: 0,
  // обращение
  vehicle: '', topic: '', topicCustom: '', message: '',
  // приём/сдача ТС
  handover: { kind: '', tractor: '', trailer: '', notes: '', photos: [] }
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

/* Элементы, которых не оказалось в разметке. Заполняется при инициализации:
   если index.html и app.js разных версий, приложение обязано сообщить об этом,
   а не молча перестать работать. */
const missingEls = [];

/** Привязка обработчика, устойчивая к отсутствию элемента. */
function on(sel, event, handler) {
  const node = $(sel);
  if (!node) { missingEls.push(sel); return false; }
  node.addEventListener(event, handler);
  return true;
}

/** Сообщение о рассинхроне версий файлов + кнопка полного сброса. */
function showVersionWarning() {
  if (document.getElementById('ver-warn')) return;
  const bar = document.createElement('div');
  bar.id = 'ver-warn';
  bar.style.cssText =
    'position:fixed;left:0;right:0;bottom:0;z-index:200;background:#A5202B;color:#fff;' +
    'font-family:"Golos Text",sans-serif;font-size:14px;line-height:1.45;padding:13px 16px;' +
    'display:flex;gap:12px;align-items:center;justify-content:space-between';
  bar.innerHTML =
    '<span>Файлы приложения разных версий. Нужно обновить.</span>' +
    '<button id="ver-fix" style="border:0;background:#fff;color:#A5202B;font-weight:600;' +
    'padding:8px 14px;border-radius:8px;cursor:pointer;flex-shrink:0">Обновить</button>';
  document.body.appendChild(bar);
  const btn = document.getElementById('ver-fix');
  if (btn) btn.addEventListener('click', hardReset);
}

// Обновляем только файлы приложения. При недоступной сети сохраняем офлайн-копию.
async function hardReset() {
  try {
    const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
    if (reg) await reg.update();
    const cache = await caches.open(SHELL_CACHE);
    const files = ['./', './index.html', './app.js', './content.js', './manifest.webmanifest'];
    await cache.addAll(files.map(path => new Request(path, { cache: 'reload' })));
    location.reload();
  } catch (_) {
    window.alert('Обновить приложение не удалось. Проверьте подключение и повторите попытку. Данные сохранены.');
  }
}

const CYR_TO_LAT = { 'А':'A','В':'B','С':'C','Е':'E','Н':'H','К':'K','М':'M',
                     'О':'O','Р':'P','Т':'T','У':'Y','Х':'X','І':'I' };
/** Номер ТС: латиница, без пробелов и дефисов. */
function normPlate(s) {
  return String(s).toUpperCase()
    .replace(/[А-ЯЁІ]/g, (ch) => CYR_TO_LAT[ch] || ch)
    .replace(/[^A-Z0-9]/g, '');
}
/** ФИО: верхний регистр, ё→е, одиночные пробелы. */
function normName(s) {
  return String(s).toUpperCase().replace(/Ё/g, 'Е').replace(/\s+/g, ' ').trim();
}

/**
 * Пароль: убираем то, что подставляют мобильные клавиатуры.
 * «Умная пунктуация» iOS меняет дефис на тире и кавычки на типографские,
 * автозамена вставляет неразрывные и нулевой ширины пробелы. На ПК этого нет,
 * поэтому один и тот же пароль давал разный хеш на телефоне и компьютере.
 * Точно такая же нормализация выполняется на сервере — иначе хеши не совпадут.
 */
function normPassword(s) {
  return String(s)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')      // нулевой ширины
    .replace(/\u00A0/g, ' ')                     // неразрывный пробел
    .replace(/[\u2010-\u2015\u2212]/g, '-')      // тире разных видов → дефис
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'") // типографские апострофы
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"') // типографские кавычки
    .trim();
}

/* ---------- Навигация ---------- */
const SCREENS = {
  'view-boot':    { sub: '',                back: null,           dots: 0 },
  // На входе и главной подпись не нужна: экран сам говорит, где пользователь.
  'view-login':   { sub: '',                back: null,           dots: 0 },
  'view-home':    { sub: '',                back: null,           dots: 0 },
  'view-appeal':  { sub: 'Ящик обращений',  back: 'view-home',    dots: 0 },
  'view-diag':    { sub: 'Диагностика',     back: 'view-login',   dots: 0 },
  'view-eco':     { sub: 'Советы по эко-вождению',    back: 'view-home',    dots: 0 },
  'view-eco-media': { sub: 'Советы по эко-вождению',  back: 'view-eco',     dots: 0 },
  'view-eco-text':  { sub: 'Советы по эко-вождению',  back: 'view-eco',     dots: 0 },
  'view-vehicle': { sub: 'Оценка качества ремонта',  back: 'view-home',    dots: 1, of: 3 },
  'view-rating':  { sub: 'Оценка качества ремонта',  back: 'view-vehicle', dots: 2, of: 3 },
  'view-thanks':  { sub: 'Оценка качества ремонта',  back: null,           dots: 0, of: 0 },
  'view-newbie':      { sub: 'Информация', back: 'view-home',   dots: 0 },
  'view-newbie-item': { sub: 'Информация', back: 'view-newbie', dots: 0 },
  'view-handover':    { sub: 'Прием/сдача ТС',    back: 'view-home',   dots: 0 },
  'view-docs':        { sub: 'Документы',          back: 'view-home',   dots: 0 },
  'view-doc-result':  { sub: 'Документы',          back: 'view-docs',   dots: 0 },
  'view-doc-corners': { sub: 'Границы документа',  back: 'view-doc-result', dots: 0 }
};

function goTo(id) {
  const meta = SCREENS[id] || {};
  if (!$('#' + id)) { console.error('[PRIMUM] Нет экрана', id); showVersionWarning(); return; }
  // Приложение может быть открыто с утра до вечера — приветствие обновляем.
  if (id === 'view-home' && state.session) paintGreeting();
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === id));
  const sub = $('#head-sub');
  if (sub) sub.textContent = meta.sub || '';
  const back = $('#btn-head-back');
  if (back) { back.hidden = !meta.back; back.dataset.target = meta.back || ''; }
  const dots = $('#navdots');
  if (!dots) return;
  if (meta.dots) {
    dots.hidden = false;
    // Шагов может быть три (номера вводятся вручную) или два (ТС закреплено).
    const total = meta.of || 3;
    dots.querySelectorAll('i').forEach((d, i) => {
      d.hidden = i >= total;
      d.classList.toggle('on', i === meta.dots - 1);
    });
  } else {
    dots.hidden = true;
  }
  window.scrollTo(0, 0);
}

/* ---------- Загрузка справочников ---------- */
async function loadBootstrap() {
  const cached = await idbGet('kv', 'bootstrap').catch(() => null);
  if (cached && Array.isArray(cached.employees) && cached.fleet) {
    state.employees = cached.employees;
    state.engineers = cached.engineers || [];
    state.topics = cached.topics || [];
    state.fleet = cached.fleet || { tractors: [], trailers: [] };
    if (cached.features) state.features = Object.assign({}, state.features, cached.features);
    state.bootLoaded = true;
    applyFeatures();
  }
  // navigator.onLine здесь НЕ используется как условие: при холодном старте
  // установленного приложения он часто ещё false, хотя сеть есть. Пробуем всегда,
  // а неудачу трактуем как отсутствие связи.
  if (!apiUrl().startsWith('PASTE')) {
    const attempts = state.bootLoaded ? 1 : 3;   // без кэша настойчивее
    if (!state.bootLoaded) { state.bootLoading = true; updateBootStatus(); }
    for (let a = 1; a <= attempts; a++) {
      try {
        const data = await apiGet({ token: CONFIG.SHARED_TOKEN });
        state.serverVersion = data.api_version || '';
        // Ответ без поля employees приходит от развёртывания версии 1.x —
        // значит адрес ведёт на старую копию скрипта.
        if (data.ok && !Array.isArray(data.employees)) {
          state.lastBootError = 'сервер устарел: развёртывание не знает про сотрудников' +
                                (data.api_version ? ' (версия ' + data.api_version + ')' : ' (версия 1.x)');
          state.serverOutdated = true;
          console.error('[PRIMUM]', state.lastBootError);
          break;
        }
        state.serverOutdated = false;
        if (data.ok && Array.isArray(data.employees)) {
          state.employees = data.employees;
          state.engineers = data.engineers || [];
          state.topics = data.topics || [];
          state.fleet = { tractors: data.tractors || [], trailers: data.trailers || [] };
          if (data.features) state.features = Object.assign({}, state.features, data.features);
          state.bootLoaded = true;
          state.lastBootError = '';
          applyFeatures();
          await idbPut('kv', {
            employees: state.employees, engineers: state.engineers,
            topics: state.topics, fleet: state.fleet, features: state.features
          }, 'bootstrap').catch(() => {});
          fillTopics();
          console.info('[PRIMUM] Справочники: сотрудников', state.employees.length,
                       ', инженеров', state.engineers.length,
                       ', тягачей', state.fleet.tractors.length,
                       ', пунктов обращения', state.topics.length);
          break;                                  // успех — выходим из цикла
        }
        state.lastBootError = data.error === 'unauthorized'
          ? 'unauthorized: токен не совпадает с Code.gs'
          : 'сервер вернул ошибку: ' + data.error;
        console.error('[PRIMUM]', state.lastBootError);
        break;                                    // сервер ответил — повторять смысла нет
      } catch (e) {
        state.lastBootError = 'сеть: ' + e.message;
        console.warn('[PRIMUM] Попытка', a, 'из', attempts, '— сервер недоступен:', e.message);
        if (a < attempts) await new Promise((r) => setTimeout(r, 800 * a));
      }
    }
    state.bootLoading = false;
  }
  updateBootStatus();
  updateFleetStatus();
  updateHandoverStatus();
}

/* Плитки главной по ключам разделов. */
const FEATURE_TILES = {
  rating: '#tile-rating', inbox: '#tile-inbox', eco: '#tile-eco',
  newbie: '#tile-newbie', handover: '#tile-handover', docs: '#tile-docs'
};

/**
 * Прячет отключённые администратором разделы. Именно прячет: водитель не
 * должен видеть ни плитку, ни сообщение о недоступности — раздела для него
 * просто нет.
 */
function applyFeatures() {
  Object.keys(FEATURE_TILES).forEach((key) => {
    const el = $(FEATURE_TILES[key]);
    if (el) el.hidden = state.features[key] === false;
  });
}

/** Раздел включён? Проверяется и перед открытием — на случай, если настройка
 *  изменилась, пока приложение было открыто. */
function featureOn(key) { return state.features[key] !== false; }

/** Состояние экрана входа: без списка сотрудников войти нельзя. */
function updateBootStatus() {
  const banner = $('#boot-status');
  const fio = $('#in-fio'), pwd = $('#in-pwd');
  if (!banner || !fio || !pwd) return;
  // Список сотрудников на экране входа не нужен: ФИО вводится целиком,
  // а правильность проверяет сервер. Достаточно, чтобы загрузились справочники.
  const ready = state.bootLoaded;
  fio.disabled = !ready;
  pwd.disabled = !ready;
  if (ready) { banner.hidden = true; }
  else if (state.bootLoading) {
    banner.hidden = false;
    banner.classList.add('banner-info');
    banner.innerHTML = '<span>Подключаемся к серверу...</span>';
  } else {
    banner.hidden = false;
    banner.classList.remove('banner-info');
    banner.innerHTML =
      '<span>' + (state.serverOutdated
        ? 'Серверная часть устарела: по адресу скрипта работает старая версия. ' +
          'Нужно обновить Code.gs и создать новую версию развёртывания, ' +
          'либо указать правильный адрес на экране «Диагностика».'
        : 'Не удалось связаться с сервером. Для первого входа нужен интернет.') + '</span>' +
      '<button type="button" class="banner-btn" id="boot-retry">Повторить</button>';
    const btn = $('#boot-retry');
    if (btn) btn.addEventListener('click', () => {
      btn.textContent = 'Загрузка...';
      loadBootstrap();
    });
  }
  validateLogin();
}

/** Пункты обращения приходят с сервера — заполняем выпадающий список. */
function fillTopics() {
  const sel = $('#in-topic');
  if (!sel) return;
  const current = sel.value;
  sel.querySelectorAll('option:not([disabled])').forEach((o) => o.remove());
  state.topics.forEach((t) => {
    const o = document.createElement('option');
    o.value = t; o.textContent = t; sel.appendChild(o);
  });
  if (current && state.topics.indexOf(current) !== -1) sel.value = current;
}

/** Состояние экрана обращений: нужны автопарк и пункты. */
function updateAppealStatus() {
  const banner = $('#appeal-status');
  if (!banner || !$('#in-topic')) return;
  const problems = [];
  // Автопарк нужен только тогда, когда номер вводится вручную.
  if (!state.fleet.tractors.length && !state.vehicleAssigned) problems.push('автопарк');
  if (!state.topics.length) problems.push('пункты обращения');
  const ready = problems.length === 0;
  $('#in-vehicle').disabled = !ready;
  $('#in-topic').disabled = !ready;
  $('#in-message').disabled = !ready;
  if (ready) { banner.hidden = true; }
  else {
    banner.hidden = false;
    banner.textContent = navigator.onLine
      ? 'Не удалось загрузить: ' + problems.join(', ') + '. Обновите страницу.'
      : 'Нет связи. Справочники загрузятся при подключении к интернету.';
  }
}

/** Состояние экрана ТС: без автопарка опрос невозможен. */
function updateFleetStatus() {
  const banner = $('#fleet-status');
  const tr = $('#in-tractor'), tl = $('#in-trailer');
  if (!banner || !tr || !tl) return;
  const ready = state.fleet.tractors.length > 0;
  tr.disabled = !ready;
  tl.disabled = !ready;
  if (ready) { banner.hidden = true; }
  else {
    banner.hidden = false;
    banner.textContent = navigator.onLine
      ? 'Не удалось загрузить список автопарка. Проверьте подключение и обновите страницу.'
      : 'Нет связи. Список автопарка загрузится при подключении к интернету.';
  }
}

/** Состояние экрана приёма/сдачи: без автопарка номера выбрать нельзя. */
function updateHandoverStatus() {
  const banner = $('#handover-status');
  const tr = $('#in-ho-tractor'), tl = $('#in-ho-trailer');
  if (!banner || !tr || !tl) return;
  const ready = state.fleet.tractors.length > 0;
  tr.disabled = !ready;
  tl.disabled = !ready;
  if (ready) { banner.hidden = true; }
  else {
    banner.hidden = false;
    banner.textContent = navigator.onLine
      ? 'Не удалось загрузить список автопарка. Проверьте подключение и обновите страницу.'
      : 'Нет связи. Список автопарка загрузится при подключении к интернету.';
  }
}

/* ---------- Ошибки полей ---------- */
function setFieldError(inputSel, errSel, message) {
  const err = $(errSel), input = $(inputSel);
  if (!err || !input) return;
  const wrap = input.closest('.plate, .tf, .pwd');
  if (message) {
    err.textContent = message; err.hidden = false;
    if (wrap) wrap.classList.add('bad');
  } else {
    err.hidden = true;
    if (wrap) wrap.classList.remove('bad');
  }
}

/* ---------- Автокомплит ---------- */
function setupAutocomplete(inputSel, listSel, kind) {
  const input = $(inputSel);
  const list = $(listSel);
  if (!input || !list) { missingEls.push(inputSel + '/' + listSel); return; }
  let active = -1;

  const isPlate = kind !== 'employee';
  const norm = isPlate ? normPlate : normName;

  function source() {
    if (kind === 'tractor' || kind === 'vehicle' || kind === 'ho-tractor') return state.fleet.tractors;
    if (kind === 'trailer' || kind === 'ho-trailer') return state.fleet.trailers;
    return state.employees;
  }

  function render(items) {
    if (!items.length) { list.hidden = true; list.innerHTML = ''; return; }
    // Экранирование обязательно: подсказки приходят из таблицы, а её содержимое —
    // это данные, а не разметка. Иначе строка вида <img onerror=...> в ФИО
    // или номере превратилась бы в исполняемый код на экране водителя.
    list.innerHTML = items.map((n, i) =>
      `<li role="option" data-val="${escapeHtml(n)}" ${i === active ? 'aria-selected="true" class="on"' : ''}>${escapeHtml(n)}</li>`
    ).join('');
    list.hidden = false;
  }

  function filter() {
    const q = norm(input.value);
    active = -1;
    // Пока ничего не введено — подсказки не показываем.
    if (!q) { list.hidden = true; list.innerHTML = ''; return; }
    const starts = [], contains = [];
    for (const n of source()) {
      const nn = norm(n);
      if (nn.startsWith(q)) starts.push(n);
      else if (nn.includes(q)) contains.push(n);
    }
    render(starts.concat(contains).slice(0, 8));
  }

  function commit(val) {
    if (kind === 'tractor') state.tractor = val;
    else if (kind === 'trailer') state.trailer = val;
    else if (kind === 'vehicle') state.vehicle = val;
    else if (kind === 'ho-tractor') state.handover.tractor = val;
    else if (kind === 'ho-trailer') state.handover.trailer = val;
  }

  /** Какую проверку запускать после изменения этого поля. */
  function revalidate() {
    if (kind === 'tractor' || kind === 'trailer') validateAuthVehicle();
    else if (kind === 'vehicle') validateAppeal();
    else if (kind === 'ho-tractor' || kind === 'ho-trailer') validateHandover();
    else validateLogin();
  }

  function choose(val) {
    input.value = val;
    commit(val);
    list.hidden = true;
    revalidate();
  }

  input.addEventListener('input', () => {
    commit(input.value.trim());
    // Во время набора ошибку не показываем — только снимаем.
    if (kind === 'tractor') setFieldError('#in-tractor', '#err-tractor', '');
    else if (kind === 'trailer') setFieldError('#in-trailer', '#err-trailer', '');
    else if (kind === 'vehicle') setFieldError('#in-vehicle', '#err-vehicle', '');
    else if (kind === 'ho-tractor') setFieldError('#in-ho-tractor', '#err-ho-tractor', '');
    else if (kind === 'ho-trailer') setFieldError('#in-ho-trailer', '#err-ho-trailer', '');
    else setFieldError('#in-fio', '#err-login', '');
    filter();
    revalidate();
  });

  input.addEventListener('keydown', (e) => {
    const items = Array.from(list.querySelectorAll('li'));
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, items.length - 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); choose(items[active].dataset.val); return; }
    else if (e.key === 'Escape') { list.hidden = true; return; }
    else return;
    items.forEach((li, i) => li.classList.toggle('on', i === active));
  });

  list.addEventListener('mousedown', (e) => {
    const li = e.target.closest('li'); if (li) choose(li.dataset.val);
  });

  input.addEventListener('blur', () => {
    setTimeout(() => {
      list.hidden = true;
      // Ошибку показываем при уходе с поля, а не во время набора.
      if (kind === 'tractor' || kind === 'trailer') validateAuthVehicle();
      else if (kind === 'ho-tractor' || kind === 'ho-trailer') validateHandover();
      else if (kind === 'vehicle') validateAppeal(true);
    }, 150);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest(inputSel) && !e.target.closest(listSel)) list.hidden = true;
  });
}

/* ---------- Поиск в справочниках ---------- */
function matchPlate(value, kind) {
  const q = normPlate(value);
  if (!q) return null;
  const list = kind === 'tractor' ? state.fleet.tractors : state.fleet.trailers;
  for (const n of list) if (normPlate(n) === q) return n;
  return null;
}
function matchVehicle(value) {
  const q = normPlate(value);
  if (!q) return null;
  for (const n of state.fleet.tractors) if (normPlate(n) === q) return n;
  return null;
}
function matchEmployee(value) {
  const q = normName(value);
  if (!q) return null;
  for (const n of state.employees) if (normName(n) === q) return n;
  return null;
}

/* ---------- Валидация ---------- */
function validateLogin() {
  const fio = ($('#in-fio').value || '').trim();
  const pwd = $('#in-pwd').value || '';
  const ready = state.bootLoaded;
  // Совпадение со справочником не требуем: иначе кнопка молча оставалась бы
  // заблокированной при малейшем расхождении, а подсказать нечем.
  // Правильность ФИО проверяет сервер и отвечает общим «неверные ФИО или пароль».
  $('#btn-login').disabled = !(ready && fio.length >= 5 && pwd.length > 0);
}

function validateAuthVehicle() {
  const tRaw = state.tractor.trim();
  const trRaw = state.trailer.trim();
  const tOk = !!matchPlate(tRaw, 'tractor');
  const trOk = !trRaw || !!matchPlate(trRaw, 'trailer');
  setFieldError('#in-tractor', '#err-tractor', tRaw && !tOk ? 'Номер не найден в автопарке' : '');
  setFieldError('#in-trailer', '#err-trailer', trRaw && !trOk ? 'Номер не найден в автопарке' : '');
  $('#btn-next').disabled = !(tOk && trOk);
}

/** Проверка формы обращения. showErrors — показывать ли подписи об ошибках. */
function validateAppeal(showErrors) {
  const vehRaw = state.vehicle.trim();
  // Закреплённый номер сверять с автопарком незачем: его выдал сервер, а
  // список автопарка на устройстве может быть ещё не загружен.
  const vehOk = state.vehicleAssigned ? !!vehRaw : !!matchVehicle(vehRaw);
  if (showErrors && !state.vehicleAssigned) {
    setFieldError('#in-vehicle', '#err-vehicle', vehRaw && !vehOk ? 'Номер не найден в автопарке' : '');
  }
  const customNeeded = state.topic === 'Свой вариант';
  const customOk = !customNeeded || state.topicCustom.trim().length > 0;
  const ok = vehOk && state.topic && customOk && state.message.trim();
  $('#btn-appeal-send').disabled = !ok;
}

/**
 * Отчёт готов к отправке, если выбрана операция, известен тягач и отмечены все
 * строки проверки. Незаполненная строка делает отчёт двусмысленным: непонятно,
 * то ли всё в порядке, то ли водитель до неё не дошёл.
 */
function validateHandover() {
  const btn = $('#btn-ho-send');
  if (!btn) return;
  const h = state.handover;
  const tRaw = h.tractor.trim(), trRaw = h.trailer.trim();
  // Закреплённые номера с автопарком не сверяем: их выдал сервер, а список
  // на устройстве может быть ещё не загружен.
  const tOk = h.same ? !!tRaw : !!matchPlate(tRaw, 'tractor');
  const trOk = h.same || !trRaw || !!matchPlate(trRaw, 'trailer');
  if (!h.same) {
    setFieldError('#in-ho-tractor', '#err-ho-tractor', tRaw && !tOk ? 'Номер не найден в автопарке' : '');
    setFieldError('#in-ho-trailer', '#err-ho-trailer', trRaw && !trOk ? 'Номер не найден в автопарке' : '');
  }
  const missing = checksMissing();
  const hint = $('#ho-checks-hint');
  if (hint) {
    hint.textContent = missing.length
      ? 'Осталось отметить: ' + missing.join(', ')
      : 'Все строки отмечены.';
  }
  btn.disabled = !(h.kind && tOk && trOk && !missing.length);
}

function validateRating() {
  const ok = state.service && state.rating !== null && state.comment.trim();
  $('#btn-submit').disabled = !ok;
}

/* ---------- Закреплённые за водителем ТС ----------
   Номера задаются в таблице (лист Employees, колонки tractor и trailer) и
   приходят при входе. Водитель их не вводит: приложение подставляет само. */

function assignedTractor() { return (state.session && state.session.tractor) || ''; }
function assignedTrailer() { return (state.session && state.session.trailer) || ''; }

/** Госномер в виде таблички (класс .lp в index.html). */
function plateHtml(n) {
  return '<span class="lp">' + escapeHtml(n) + '</span>';
}

/** Номера на главной: подписи «Тягач» и «Прицеп» над табличками. */
function paintAssignment() {
  const box = $('#home-plate');
  if (!box) return;
  const t = assignedTractor(), tr = assignedTrailer();
  if (!t && !tr) {
    // Сотруднику ТС не закреплено — номера он вводит вручную, как раньше.
    box.innerHTML = '<span class="none">ТС не закреплено</span>';
    box.hidden = false;
    return;
  }
  box.innerHTML = '<span class="veh"><span class="veh-l">Тягач</span>' + plateHtml(t || '—') + '</span>' +
                  (tr ? '<span class="veh"><span class="veh-l">Прицеп</span>' + plateHtml(tr) + '</span>' : '');
  box.hidden = false;
}

/**
 * Обновление закрепления при запуске: машину могли поменять в таблице, и
 * повторный вход ради этого требовать незачем. Пароль для запроса не нужен —
 * возвращаются только номера.
 */
async function refreshAssignment() {
  if (!state.session || !navigator.onLine) return;
  try {
    const current = state.session;
    const data = await apiGet({ token: CONFIG.SHARED_TOKEN, assign: state.session.fio,
                                session: state.session.key || '' });
    if (state.session !== current) return;
    if (data && data.error === 'bad_session') {
      await doLogout();
      setFieldError('#in-pwd', '#err-login', 'Срок сеанса истёк. Войдите снова.');
      return;
    }
    // Развёртывание старой версии не знает про assign и отвечает справочниками —
    // такой ответ распознаём по отсутствию fio и оставляем закрепление как есть.
    if (!data || !data.ok || data.fio !== current.fio || typeof data.tractor !== 'string') return;
    state.session.tractor = data.tractor;
    state.session.trailer = data.trailer || '';
    if (data.features) { state.features = Object.assign({}, state.features, data.features); applyFeatures(); }
    if (state.session.remember) await idbPut('kv', state.session, 'session').catch(() => {});
    paintAssignment();
  } catch (e) {
    console.warn('[PRIMUM] Закрепление ТС не обновлено:', e.message);
  }
}

/* ---------- Вход ---------- */
async function doLogin() {
  const btn = $('#btn-login');
  const fioRaw = ($('#in-fio').value || '').trim();
  // Нормализация обязательна: мобильные клавиатуры искажают символы.
  const pwd = normPassword($('#in-pwd').value || '');
  // matchEmployee приводит ФИО к виду из таблицы, если справочник загружен;
  // иначе отправляем как введено — сервер сам нормализует регистр, «ё» и пробелы.
  const fio = matchEmployee(fioRaw) || fioRaw;
  if (fio.length < 5) { setFieldError('#in-fio', '#err-login', 'Введите ФИО полностью'); return; }

  if (!navigator.onLine) {
    setFieldError('#in-pwd', '#err-login', 'Для входа нужен интернет');
    return;
  }

  const rememberBox = $('#in-remember');
  const remember = !!(rememberBox && rememberBox.checked);

  btn.disabled = true;
  btn.textContent = 'Проверка...';
  try {
    const hash = await sha256hex(pwd);
    const data = await apiGet({ token: CONFIG.SHARED_TOKEN, login: fio, pwd: hash }, { timeout: 30000 });
    if (data.ok && data.authorized) {
      // key — подписанный сервером сеансовый ключ: им подтверждается право
      // записывать данные. Общего токена из кода страницы для этого мало.
      state.session = { fio: data.fio || fio, at: Date.now(), remember: remember,
                        tractor: data.tractor || '', trailer: data.trailer || '',
                        key: data.session || '' };
      if (data.features) { state.features = Object.assign({}, state.features, data.features); applyFeatures(); }
      // Без галочки сессия живёт только в памяти: закрыли приложение — нужен пароль.
      if (remember) await idbPut('kv', state.session, 'session').catch(() => {});
      else await idbDel('kv', 'session').catch(() => {});
      $('#in-pwd').value = '';
      setFieldError('#in-pwd', '#err-login', '');
      enterHome();
      flushQueue();
    } else if (data.error === 'too_many_attempts') {
      setFieldError('#in-pwd', '#err-login',
        'Слишком много попыток. Подождите 15 минут и попробуйте снова.');
    } else {
      // Один текст и на неизвестное ФИО, и на неверный пароль: по разным
      // сообщениям можно было бы выяснять, кто работает в компании.
      setFieldError('#in-pwd', '#err-login', 'Неверные ФИО или пароль');
    }
  } catch (e) {
    console.error('[PRIMUM] Ошибка входа:', e);
    setFieldError('#in-pwd', '#err-login', e.message === 'no_crypto'
      ? 'Требуется HTTPS-подключение'
      : 'Сервер недоступен, попробуйте позже');
  } finally {
    btn.textContent = 'Войти';
    validateLogin();
  }
}

function enterHome() {
  paintAssignment();
  goTo('view-home');
}

/** Приветствие по времени суток. */
function dayGreeting(hour) {
  if (hour >= 5 && hour < 12) return 'Доброе утро';
  if (hour >= 12 && hour < 18) return 'Добрый день';
  if (hour >= 18 && hour < 23) return 'Добрый вечер';
  return 'Доброй ночи';
}

/** Шапка главной: «Добрый день,» / имя и отчество / «Суббота, 4 октября». */
function paintGreeting() {
  const name = shortName(state.session.fio);
  const hi = $('#greet-hi');
  if (!hi) { $('#greet').textContent = 'Здравствуйте, ' + name; return; }
  const now = new Date();
  hi.textContent = dayGreeting(now.getHours()) + ',';
  $('#greet').textContent = name;
  const date = $('#greet-date');
  if (date) {
    const s = now.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });
    date.textContent = s.charAt(0).toUpperCase() + s.slice(1);
  }
}

/** «Иванов Иван Иванович» → «Иван Иванович» (обращение по имени). */
function shortName(fio) {
  const parts = String(fio).trim().split(/\s+/);
  return parts.length >= 2 ? parts.slice(1).join(' ') : fio;
}

async function doLogout() {
  state.session = null;
  docDraft = docCorners = null;
  closeZoom();
  $('#doc-list').replaceChildren();
  $('#doc-preview-img').removeAttribute('src');
  $('#doc-edit-img').removeAttribute('src');
  $('#pending').hidden = true;
  await idbDel('kv', 'session').catch(() => window.alert('Не удалось удалить сохранённый вход. Проверьте хранилище устройства.'));
  $('#in-fio').value = '';
  $('#in-pwd').value = '';
  const rememberBox = $('#in-remember');
  if (rememberBox) rememberBox.checked = false;
  setFieldError('#in-fio', '#err-login', '');
  validateLogin();
  goTo('view-login');
}

/* ---------- Шкала оценки ---------- */

/** Словами рядом с числом — сразу видно, что выбрано именно то, что хотели. */
function ratingWord(n) {
  if (n <= 2) return 'Очень плохо';
  if (n <= 4) return 'Плохо';
  if (n <= 6) return 'Удовлетворительно';
  if (n <= 8) return 'Хорошо';
  return 'Отлично';
}

function buildScale() {
  const scale = $('#scale');
  if (!scale) { missingEls.push('#scale'); return; }
  scale.innerHTML = '';
  for (let i = 0; i <= 10; i++) {
    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = 'dot';
    dot.textContent = i;
    dot.setAttribute('aria-label', 'Оценка ' + i);
    dot.addEventListener('click', () => {
      state.rating = i;
      $('#rating-val').innerHTML = i + '<small>/10</small>';
      const word = $('#rating-word');
      if (word) word.textContent = ratingWord(i);
      $$('#scale .dot').forEach((d, idx) => {
        d.classList.toggle('on', idx < i);
        d.classList.toggle('pick', idx === i);
      });
      validateRating();
    });
    scale.appendChild(dot);
  }
}

/* ---------- Отправка ---------- */
function uuid() {
  return 'r-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

async function sendPayload(payload) {
  // Apps Script на POST отвечает редиректом на script.googleusercontent.com без
  // CORS-заголовков, поэтому ответ прочитать нельзя — шлём в no-cors.
  // apiUrl(), а не CONFIG.API_URL: иначе при адресе, заданном через «Диагностику»,
  // запись уходила бы на старый сервер, а подтверждение спрашивалось у нового —
  // и каждая отправка заканчивалась бы «сервер не подтвердил запись».
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  await fetch(apiUrl(), {
    signal: ctrl.signal,
    method: 'POST',
    mode: 'no-cors',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(payload)
  }).finally(() => clearTimeout(timer));
  // Доставку подтверждаем отдельным GET: он проходит CORS нормально.
  await new Promise((r) => setTimeout(r, 1200));
  const data = await apiGet({ token: CONFIG.SHARED_TOKEN, check_id: payload.client_id },
    { noFallback: typeof document === 'undefined' });
  if (!data.ok || !data.delivered) throw new Error('not_delivered');
  return { ok: true };
}

// Страница и Service Worker используют одну реализацию доставки.
// Между вкладками и worker повторную запись исключает appendUnique на сервере.
const sending = new Map();
function deliver(item) {
  const id = item.client_id;
  if (sending.has(id)) return sending.get(id);
  const work = (async () => {
    await sendPayload(item);
    await idbDel('queue', id).catch(() => {});
    await idbPut('kv', Date.now(), 'lastDelivery').catch(() => {});
  })().finally(() => sending.delete(id));
  sending.set(id, work);
  return work;
}

function requestSync() {
  if (navigator.serviceWorker && 'SyncManager' in window) {
    navigator.serviceWorker.ready.then(reg => reg.sync.register('primum-flush')).catch(() => {});
  }
}

async function submitRecord(payload, btn) {
  if (btn.dataset.busy) return;
  const current = state.session;
  if (!current || !current.fio) { btn.disabled = false; return; }
  // Если подтверждение и локальная запись одновременно не удались,
  // повтор той же формы должен использовать прежний client_id.
  const signature = JSON.stringify({ ...payload, token: null, session: null, client_id: null });
  if (btn.retry && btn.retry.signature === signature) payload.client_id = btn.retry.id;
  btn.retry = null;
  const label = btn.textContent;
  btn.dataset.busy = '1';
  btn.textContent = 'Отправляем…';
  let saved = false;
  const appeal = payload.kind === 'appeal';
  const steps = appeal ? [] : [state.surveyDots, state.surveyOf];
  try {
    try {
      await idbPut('queue', payload);
      saved = true;
    } catch (_) { /* Попробуем доставить сразу. */ }
    if (!navigator.onLine) throw new Error('offline');
    await deliver(payload);
    if (state.session === current) {
      if (appeal) showThanks('Обращение<br>отправлено', 'Ваше обращение передано в отдел контроля.');
      else showThanks('Спасибо<br>за ваш отзыв!', 'Ваша оценка передана в службу контроля качества.', ...steps);
    }
  } catch (e) {
    if (saved) {
      requestSync();
      if (state.session === current) showThanks(appeal ? 'Обращение<br>сохранено' : 'Ответ<br>сохранён', queueMessage(e), ...steps);
    } else {
      btn.retry = { signature, id: payload.client_id };
      btn.disabled = false;
      window.alert('Сохранить на устройстве не удалось. Доставка не подтверждена. Проверьте связь и свободное место. Форма оставлена открытой.');
    }
  } finally {
    delete btn.dataset.busy;
    btn.textContent = label;
    updatePending();
  }
}

async function drainQueue(current) {
  const items = await idbAll('queue');
  let failed = 0;
  for (const item of items) {
    if (current) {
      if (current !== state.session) break;
      if (!current.fio || item.employee !== current.fio) continue;
      if (current.key) item.session = current.key;
    }
    // В фоне отправляем только записи с собственным ключом.
    if (!item.session || !item.employee) { if (current) failed++; continue; }
    try { await deliver(item); }
    catch (_) { failed++; }
  }
  return failed;
}

let flushing = false;
async function flushQueue(manual = false) {
  if (flushing || !state.session) return;
  if (!navigator.onLine) {
    updatePending();
    if (manual) window.alert('Нет подключения к интернету.');
    return;
  }
  flushing = true;
  try {
    if (await drainQueue(state.session)) {
      requestSync();
      if (manual) window.alert('Не все записи подтверждены. Попробуйте позже или войдите заново.');
    }
  } catch (_) {
    if (manual) window.alert('Не удалось прочитать очередь.');
  } finally {
    flushing = false;
    updatePending();
  }
}

async function updatePending() {
  const badge = $('#pending');
  if (!badge) return;
  const items = await idbAll('queue').catch(() => null);
  const user = state.session && state.session.fio;
  const count = items && items.filter(p => p.employee === user).length;
  badge.hidden = !user || count === 0;
  badge.textContent = items ? 'Не отправлено: ' + count + ' · Повторить' : 'Очередь недоступна · Повторить';
}

async function submit() {
  const btn = $('#btn-submit');
  btn.disabled = true;
  const payload = {
    token: CONFIG.SHARED_TOKEN,
    // Ключ кладётся в саму запись: она может уйти в очередь и отправиться
    // через несколько дней, когда сессия в приложении уже закончится.
    session: (state.session && state.session.key) || '',
    client_id: uuid(),
    employee: state.session ? state.session.fio : '',
    tractor: state.tractor.trim(),
    trailer: state.trailer.trim(),
    service_center: state.service,
    rating: state.rating,
    comment: state.comment.trim(),
    app_version: CONFIG.APP_VERSION
  };

  await submitRecord(payload, btn);
}

/* ---------- Диагностика ----------
   На телефоне нет консоли разработчика, поэтому причину сбоя нужно показывать
   в самом приложении — иначе диагностика превращается в перебор догадок. */

function isStandalone() {
  return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
         window.navigator.standalone === true;
}

async function renderDiag() {
  const rows = [];
  const add = (k, v, status) => rows.push({ k: k, v: v, s: status || '' });

  add('Версия приложения', CONFIG.APP_VERSION);
  add('Режим запуска', isStandalone() ? 'установленное приложение' : 'браузер');
  add('Защищённое соединение', window.isSecureContext ? 'да' : 'нет — нужен HTTPS',
      window.isSecureContext ? 'good' : 'bad');
  const hasCrypto = !!(window.crypto && window.crypto.subtle);
  add('Шифрование пароля', hasCrypto ? 'доступно' : 'недоступно', hasCrypto ? 'good' : 'bad');
  add('Сеть (по данным браузера)', navigator.onLine ? 'есть' : 'нет');

  let cacheName = 'нет';
  try {
    const keys = await caches.keys();
    cacheName = keys.length ? keys.join(', ') : 'пусто';
  } catch (e) { cacheName = 'недоступно'; }
  add('Версия кэша', cacheName);
  add('Service worker', navigator.serviceWorker && navigator.serviceWorker.controller
      ? 'активен' : 'не активен');

  add('Адрес сервера', apiUrl().replace('https://script.google.com/macros/s/', '...').slice(0, 28),
      apiUrlOverride ? 'good' : '');
  // Признак исправности — загруженные справочники, а не поле api_version:
  // рабочее развёртывание может его не сообщать, и красная строка сбивала с толку.
  add('Версия серверной части', state.serverVersion || 'не сообщена', state.serverVersion ? 'good' : '');
  if (state.serverOutdated) add('ВНИМАНИЕ', 'развёртывание устарело', 'bad');

  const ok = state.bootLoaded;
  add('Справочники', ok
      ? state.employees.length + ' сотр., ' + state.engineers.length + ' инж., ' +
        state.fleet.tractors.length + ' тягачей'
      : 'не загружены', ok ? 'good' : 'bad');
  if (state.lastBootError) add('Последняя ошибка', state.lastBootError, 'bad');

  try {
    const last = await idbGet('kv', 'lastDelivery');
    add('Последняя доставка', last ? new Date(last).toLocaleString('ru-RU') : 'нет данных');
    for (const [store, label] of [['docs', 'Страниц документов'], ['handover', 'Отчётов о ТС']]) {
      const db = await openDB();
      const tx = db.transaction(store, 'readonly');
      db.close();
      const count = await new Promise((resolve, reject) => {
        const request = tx.objectStore(store).count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      add(label + ' на устройстве', String(count));
    }
  } catch (_) { add('Хранилище', 'недоступно', 'bad'); }
  try {
    const { quota, usage } = await navigator.storage.estimate();
    if (Number.isFinite(quota - usage)) add('Доступно приложению', '≈ ' + Math.floor((quota - usage) / 1048576) + ' МБ');
  } catch (_) { /* браузер не предоставляет оценку */ }
  const queued = await idbAll('queue').catch(() => null);
  add('Неотправленных записей', queued ? String(queued.length) : 'неизвестно', !queued || queued.length ? 'bad' : 'good');
  add('Сессия', state.session ? state.session.fio : 'не выполнен вход');

  $('#diag-list').innerHTML = rows.map((r) =>
    '<div class="drow"><span class="dk">' + escapeHtml(r.k) + '</span>' +
    '<span class="dv ' + r.s + '">' + escapeHtml(r.v) + '</span></div>'
  ).join('');
}

function diagOut(text) {
  const box = $('#diag-out');
  box.hidden = false;
  box.textContent = text;
}

/** Сохраняет введённый адрес скрипта и сразу пробует загрузить справочники. */
async function diagSaveUrl() {
  const field = $('#diag-url');
  if (!field) return;
  const val = (field.value || '').trim();
  // Адрес ограничен развёртыванием Apps Script. Иначе достаточно было бы
  // подсунуть водителю ссылку на чужой сервер, чтобы уводить туда отправляемые
  // данные; тот же список адресов задан и в политике безопасности страницы.
  if (val && !/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(val)) {
    diagOut('Адрес должен быть вида\nhttps://script.google.com/macros/s/.../exec');
    return;
  }
  if (val) {
    apiUrlOverride = val;
    await idbPut('kv', val, 'api_url').catch(() => {});
    diagOut('Адрес сохранён. Проверяю...');
  } else {
    apiUrlOverride = '';
    await idbDel('kv', 'api_url').catch(() => {});
    diagOut('Адрес сброшен на встроенный. Проверяю...');
  }
  state.bootLoaded = false;
  state.employees = [];
  await loadBootstrap();
  await renderDiag();
  const ok = state.bootLoaded && !state.lastBootError;
  diagOut(ok
    ? 'УСПЕХ: сотрудников загружено ' + state.employees.length +
      ', инженеров ' + state.engineers.length +
      '.\nВерсия серверной части: ' + (state.serverVersion || 'не сообщена') +
      '\n\nВернитесь на экран входа — теперь можно войти.'
    : 'НЕ ПОЛУЧИЛОСЬ: ' + (state.lastBootError || 'сервер не вернул список сотрудников'));
}

async function diagCheckServer() {
  diagOut('Проверка...');
  const lines = [];
  const params = { token: CONFIG.SHARED_TOKEN };

  // Канал 1 — обычный запрос
  let t0 = Date.now();
  try {
    const res = await fetch(apiUrl() + '?' + buildQuery(params) + '&t=' + Date.now());
    const text = await res.text();
    lines.push('Прямой запрос: HTTP ' + res.status + ' за ' + (Date.now() - t0) + ' мс');
    lines.push(text.slice(0, 300));
  } catch (e) {
    lines.push('Прямой запрос: НЕ ПРОШЁЛ (' + e.message + ') за ' + (Date.now() - t0) + ' мс');
    lines.push('Так ведёт себя Safari на iPhone — сработает запасной канал.');
  }

  // Канал 2 — JSONP
  lines.push('');
  t0 = Date.now();
  try {
    const data = await jsonpGet(params, 15000);
    lines.push('Запасной канал (JSONP): ОК за ' + (Date.now() - t0) + ' мс');
    lines.push('сотрудников: ' + ((data.employees || []).length) +
               ', инженеров: ' + ((data.engineers || []).length) +
               ', тягачей: ' + ((data.tractors || []).length));
    if (data.error) lines.push('ошибка сервера: ' + data.error);
  } catch (e) {
    lines.push('Запасной канал (JSONP): НЕ ПРОШЁЛ (' + e.message + ')');
    lines.push('Проверьте, что Code.gs обновлён и создана НОВАЯ версия развёртывания.');
  }
  diagOut(lines.join('\n'));
}

/** Показывает сырой ответ сервера на введённые ФИО и пароль — видно,
 *  отвергнут пароль или дело в другом (не найден сотрудник, нет доступа). */
async function diagCheckLogin() {
  const fioRaw = ($('#in-fio').value || '').trim();
  const pwdRaw = $('#in-pwd').value || '';
  if (!fioRaw || !pwdRaw) {
    diagOut('Сначала введите ФИО и пароль на экране входа, затем вернитесь сюда.');
    return;
  }
  const pwd = normPassword(pwdRaw);
  const changed = pwd !== pwdRaw.trim();
  diagOut('Проверка...');
  try {
    const hash = await sha256hex(pwd);
    const fio = matchEmployee(fioRaw) || fioRaw;
    const data = await apiGet({ token: CONFIG.SHARED_TOKEN, login: fio, pwd: hash }, { timeout: 30000 });
    // Ни пароль, ни его хеш на экран не выводим: экран диагностики может
    // оказаться на виду у посторонних.
    diagOut('ФИО передано: ' + fio +
            '\nДлина пароля: ' + pwd.length + ' символов' +
            (changed ? '\nВНИМАНИЕ: клавиатура подставила спецсимволы, они исправлены' : '') +
            '\nФИО найдено в списке: ' + (matchEmployee(fioRaw) ? 'да' : 'НЕТ') +
            '\n\nОтвет сервера: ' +
            (data.authorized ? 'вход разрешён' : 'вход отклонён (' + (data.error || 'без причины') + ')'));
  } catch (e) {
    diagOut('Ошибка: ' + e.message);
  }
}

/** Полный сброс: снимает service worker, чистит кэш и хранилище. */
async function diagReset() {
  diagOut('Проверяем обновления…');
  await hardReset();
}

/* ---------- Масштаб при вводе ----------
   Основное лекарство от «экран приблизился и сам не отдалился» — размер шрифта
   полей не меньше 16px (в CSS). На части устройств Safari приближает всё равно,
   поэтому на время ввода запрещаем масштабирование, а после ввода возвращаем:
   схемы в полноэкранном просмотре по-прежнему приближаются двумя пальцами. */
function setupNoZoomOnFocus() {
  const meta = document.querySelector('meta[name="viewport"]');
  if (!meta) return;
  const base = meta.getAttribute('content');
  const locked = base + ',maximum-scale=1,user-scalable=no';
  const isField = (el) => !!el && /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName);
  document.addEventListener('focusin', (e) => {
    if (isField(e.target)) meta.setAttribute('content', locked);
  });
  document.addEventListener('focusout', (e) => {
    if (!isField(e.target)) return;
    // Небольшая пауза: при переходе между полями фокус на миг уходит в body.
    setTimeout(() => {
      if (!isField(document.activeElement)) meta.setAttribute('content', base);
    }, 80);
  });
}

/* ---------- Карусели ---------- */

/**
 * Горизонтальная карусель на CSS scroll-snap: свайп работает нативно,
 * JS нужен только для счётчика и кнопок.
 */
function setupCarousel(trackSel, prevSel, nextSel, countSel, onChange) {
  const track = $(trackSel);
  const prev = $(prevSel), next = $(nextSel), count = $(countSel);
  if (!track || !prev || !next || !count) {
    missingEls.push(trackSel);
    return { update: function () {}, reset: function () {} };
  }
  let timer = null;
  let idx = 0;   // текущий/целевой слайд

  function total() { return track.children.length; }
  function paint() {
    const n = total();
    if (!n) { count.textContent = '0 / 0'; prev.disabled = next.disabled = true; return; }
    count.textContent = (idx + 1) + ' / ' + n;
    prev.disabled = idx <= 0;
    next.disabled = idx >= n - 1;
    if (onChange) onChange(idx);
  }
  /** Переход к слайду по номеру — считаем от целевого индекса, а не от
   *  текущей позиции прокрутки, иначе быстрые нажатия пропускают слайды. */
  function show(i) {
    const n = total();
    idx = Math.max(0, Math.min(i, n - 1));
    track.scrollTo({ left: idx * track.clientWidth, behavior: 'smooth' });
    paint();
  }
  // Свайп пальцем: подхватываем позицию после остановки прокрутки.
  track.addEventListener('scroll', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const w = track.clientWidth || 1;
      idx = Math.max(0, Math.min(Math.round(track.scrollLeft / w), total() - 1));
      paint();
    }, 90);
  });
  prev.addEventListener('click', () => show(idx - 1));
  next.addEventListener('click', () => show(idx + 1));

  return {
    update: paint,
    reset: function () { idx = 0; track.scrollLeft = 0; paint(); }
  };
}

let carMedia = null, carText = null, carNewbie = null;

/* ---------- Раздел «Советы по эко-вождению» ---------- */

function openEcoMenu() {
  if (!featureOn('eco')) return;
  const c = window.ECO_CONTENT || {};
  if (c.what) $('#eco-what-sub').textContent = c.what.subtitle || '';
  if (c.tips) $('#eco-tips-sub').textContent = c.tips.subtitle || '';
  if (c.instruction) $('#eco-instruction-sub').textContent = c.instruction.subtitle || '';
  goTo('view-eco');
}

/** Карусель изображений: используется и для «Что такое экодрайвинг», и для «Общих советов». */
function openEcoMedia(key) {
  const item = (window.ECO_CONTENT || {})[key];
  if (!item || !item.images) return;
  const track = $('#media-track');
  track.innerHTML = item.images.map(function (src, i) {
    return '<div class="cslide"><img src="' + src + '" alt="' +
           item.title + ', слайд ' + (i + 1) + '" loading="' +
           (i === 0 ? 'eager' : 'lazy') + '"></div>';
  }).join('');
  SCREENS['view-eco-media'].sub = item.title;
  goTo('view-eco-media');
  carMedia.reset();
}

/** Разметка слайдов текстовой карусели эко-вождения.
 *  Памятки раздела «Информация» рисует renderInfoSlides. */
function renderTextSlides(track, slides) {
  track.innerHTML = slides.map(function (sl, i) {
    const items = sl.items.map(function (t) { return '<li>' + escapeHtml(t) + '</li>'; }).join('');
    return '<div class="cslide"><div class="tcard">' +
           '<span class="tnum">' + (i + 1) + ' / ' + slides.length + '</span>' +
           '<div class="ttitle">' + escapeHtml(sl.title) + '</div>' +
           '<ul class="tlist">' + items + '</ul></div></div>';
  }).join('');
}

/** Текстовая карусель инструкции. */
function openEcoText() {
  const item = (window.ECO_CONTENT || {}).instruction;
  if (!item || !item.slides) return;
  renderTextSlides($('#text-track'), item.slides);
  SCREENS['view-eco-text'].sub = item.title;
  goTo('view-eco-text');
  carText.reset();
}

/* ---------- Раздел «Информация» ---------- */

const INFO_ICONS = {
  barrier:  '<path d="M4 21V9M20 21V9"/><rect x="2" y="5" width="20" height="4" rx="1"/><path d="M6 5l4 4M12 5l4 4"/>',
  pin:      '<path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  passport: '<rect x="5" y="3" width="14" height="18" rx="2"/><circle cx="12" cy="10" r="3"/><path d="M9 17h6"/>',
  fuel:     '<path d="M4 21V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v16M3 21h12M4 11h10"/><path d="M14 8h2a2 2 0 0 1 2 2v6a1.5 1.5 0 0 0 3 0V9l-3-3"/>',
  doc:      '<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 13h7M9 17h5"/>',
  road:     '<path d="M8 3L4 21M16 3l4 18M12 4v3M12 11v3M12 18v2"/>',
  signal:   '<path d="M4 20v-3M9 20v-7M14 20V9M19 20V4"/>',
  location: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="8"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2"/>'
};
function infoIcon(name) {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
         'stroke-linecap="round" stroke-linejoin="round">' + (INFO_ICONS[name] || INFO_ICONS.doc) + '</svg>';
}

/** Пункты меню с заполненными слайдами. Пустые (slides: null) не показываем вовсе. */
function infoItems() {
  return (window.NEWBIE_CONTENT || []).filter(function (it) { return it.slides && it.slides.length; });
}

function slidesWord(n) {
  const d = n % 10, h = n % 100;
  if (d === 1 && h !== 11) return n + ' слайд';
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return n + ' слайда';
  return n + ' слайдов';
}

/** Меню раздела строится из content.js — добавить пункт можно без правок app.js. */
function openNewbieMenu() {
  if (!featureOn('newbie')) return;
  const box = $('#newbie-menu');
  if (!box) return;
  box.innerHTML = infoItems().map(function (it, i) {
    return '<button class="mrow" type="button" data-i="' + i + '">' +
           '<span class="mrow-ic">' + infoIcon(it.icon) + '</span>' +
           '<span class="mrow-txt"><span class="mrow-t">' + escapeHtml(it.title) + '</span>' +
           '<span class="mrow-s">' + slidesWord(it.slides.length) + '</span></span>' +
           '<span class="mrow-arrow">&#8594;</span></button>';
  }).join('');
  goTo('view-newbie');
}

/**
 * Разметка внутри текстов памяток: [b] [i] [u], ссылки [a], телефоны [tel], \n.
 * Сначала экранируем весь текст, потом превращаем в теги только известные
 * метки — так произвольный HTML из content.js на экран не попадёт.
 */
function infoInline(t) {
  let s = escapeHtml(t);
  s = s.replace(/\[(\/?)(b|i|u)\]/g, function (m, close, tag) {
    return '<' + close + (tag === 'b' ? 'strong' : tag === 'i' ? 'em' : 'u') + '>';
  });
  s = s.replace(/\[a=(https:\/\/[^\]\s]+)\]([\s\S]*?)\[\/a\]/g,
    '<a href="$1" target="_blank" rel="noopener">$2</a>');
  s = s.replace(/\[a\](https:\/\/[^\[\s]+)\[\/a\]/g,
    '<a href="$1" target="_blank" rel="noopener">$1</a>');
  s = s.replace(/\[tel\]([+\d][\d\s()-]*)\[\/tel\]/g, function (m, num) {
    return '<a href="tel:' + num.replace(/[^\d+]/g, '') + '">' + num + '</a>';
  });
  return s.replace(/\n/g, '<br>');
}

function infoList(cls, items, start) {
  const tag = cls === 'ol' ? 'ol' : 'ul';
  const st = start && start > 1 ? ' start="' + start + '" style="counter-reset:ist ' + (start - 1) + '"' : '';
  return '<' + tag + ' class="il il-' + cls + '"' + st + '>' +
         items.map(function (t) { return '<li>' + infoInline(t) + '</li>'; }).join('') +
         '</' + tag + '>';
}

function infoBlock(b) {
  if (b.h) return '<div class="ih">' + infoInline(b.h) + '</div>';
  if (b.p) return '<p class="ip">' + infoInline(b.p) + '</p>';
  if (b.ul) return infoList('ul', b.ul);
  if (b.ol) return infoList('ol', b.ol, b.start);
  if (b.pins) return infoList('pins', b.pins);
  if (b.no) return infoList('no', b.no);
  if (b.check) return infoList('check', b.check);
  if (b.note) return '<div class="inote inote-' + (b.tone || 'info') + '">' + infoInline(b.note) + '</div>';
  if (b.quote) return '<div class="iquote">' + infoInline(b.quote) + '</div>';
  if (b.big) return '<div class="ibig">' + infoInline(b.big) + '</div>';
  if (b.chips) return '<div class="ichips">' +
    b.chips.map(function (c) { return '<span>' + escapeHtml(c) + '</span>'; }).join('') + '</div>';
  if (b.phones) return '<div class="iphones">' +
    b.phones.map(function (n) { return infoInline('[tel]' + n + '[/tel]'); }).join('') + '</div>';
  if (b.img) return '<figure class="ifig"><img src="' + escapeHtml(b.img) + '" alt="" loading="lazy">' +
    (b.cap ? '<figcaption>' + infoInline(b.cap) + '</figcaption>' : '') + '</figure>';
  if (b.shot) return '<div class="ishot"><img src="' + escapeHtml(b.shot) + '" alt="" loading="lazy"></div>';
  if (b.shots) return '<div class="ishot ishot-2">' +
    b.shots.map(function (s) { return '<img src="' + escapeHtml(s) + '" alt="" loading="lazy">'; }).join('') + '</div>';
  return '';
}

/** Слайды памятки: карточки в стиле карусели Instagram. */
function renderInfoSlides(track, slides) {
  track.innerHTML = slides.map(function (sl) {
    const onlyShot = sl.blocks.length === 1 && (sl.blocks[0].shot || sl.blocks[0].shots);
    const cls = 'icard' + (sl.cover ? ' icard-cover' : '') + (onlyShot ? ' icard-shot' : '') +
                (sl.layout === 'side' ? ' icard-side' : '');
    const head =
      (sl.kicker ? '<div class="ikick">' + infoInline(sl.kicker) + '</div>' : '') +
      (sl.num || sl.title ? '<div class="ititle">' +
        (sl.num ? '<span class="inum">' + escapeHtml(sl.num) + '</span>' : '') +
        (sl.title ? '<span>' + infoInline(sl.title) + '</span>' : '') + '</div>' : '');
    return '<div class="cslide"><div class="' + cls + '">' + head +
           sl.blocks.map(infoBlock).join('') + '</div></div>';
  }).join('');
}

/** Полоски прогресса над каруселью и высота ленты по текущему слайду:
 *  иначе короткий слайд тянулся бы до высоты самого длинного. */
let infoIdx = -1;
function paintInfoProgress(idx) {
  const track = $('#nb-track'), bar = $('#nb-prog');
  if (!track || !bar) return;
  const n = track.children.length;
  if (bar.children.length !== n) bar.innerHTML = '<i></i>'.repeat(n);
  Array.prototype.forEach.call(bar.children, function (el, i) { el.classList.toggle('on', i <= idx); });
  // Пока лента едет к слайду, высоту не трогаем: любое изменение размеров
  // заставляет scroll-snap вернуть ленту к прежнему слайду. Карусель вызовет
  // нас ещё раз, когда прокрутка остановится.
  if (Math.abs(track.scrollLeft - idx * track.clientWidth) > 2) return;
  const cur = track.children[idx];
  if (cur) track.style.height = cur.firstChild.offsetHeight + 'px';
  if (idx === infoIdx) return;
  infoIdx = idx;
  // Новый слайд должен начинаться с верха, даже если предыдущий пролистали вниз.
  // Шапка закреплена сверху и перекрывает начало ленты — учитываем её высоту.
  const head = $('.app-head');
  const top = track.getBoundingClientRect().top - (head ? head.offsetHeight : 0);
  if (top < 0) window.scrollBy({ top: top - 70, behavior: 'smooth' });
}

function openNewbieItem(i) {
  const item = infoItems()[i];
  if (!item) return;
  $('#newbie-title').textContent = item.title;
  const track = $('#nb-track');
  track.style.height = '';
  renderInfoSlides(track, item.slides);
  $('#nb-prog').innerHTML = '';
  infoIdx = -1;
  goTo('view-newbie-item');
  carNewbie.reset();
  // Картинки грузятся лениво — после загрузки высота слайда меняется.
  track.querySelectorAll('img').forEach(function (img) {
    img.addEventListener('load', carNewbie.update, { once: true });
  });
}

/** Экранирование для вставки в разметку — и в текст, и в значение атрибута. */
function escapeHtml(t) {
  return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
                  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* ---------- Полноэкранный просмотр изображения ---------- */

function openZoom(src, alt) {
  const img = $('#zoom-img');
  img.src = src;
  img.alt = alt || '';
  // Ширину подбираем по пропорциям: широкую схему нужно приближать сильнее.
  img.onload = function () {
    const wide = img.naturalWidth > img.naturalHeight;
    // Скриншот телефона и так вытянут по высоте — достаточно ширины экрана.
    const phone = img.naturalHeight > img.naturalWidth * 1.6;
    img.style.width = wide ? '300%' : phone ? '100%' : '170%';
    const box = $('#zoom-scroll');
    // Начинаем с левого верхнего угла, чтобы было видно начало схемы.
    box.scrollLeft = 0; box.scrollTop = 0;
  };
  $('#zoom').hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeZoom() {
  $('#zoom').hidden = true;
  $('#zoom-img').removeAttribute('src');
  document.body.style.overflow = '';
}

/* ---------- Обращение: отправка ---------- */

async function submitAppeal() {
  const btn = $('#btn-appeal-send');
  btn.disabled = true;
  const payload = {
    token: CONFIG.SHARED_TOKEN,
    session: (state.session && state.session.key) || '',
    kind: 'appeal',
    client_id: uuid(),
    employee: state.session ? state.session.fio : '',
    vehicle: state.vehicle.trim(),
    topic: state.topic,
    topic_custom: state.topic === 'Свой вариант' ? state.topicCustom.trim() : '',
    message: state.message.trim(),
    app_version: CONFIG.APP_VERSION
  };

  await submitRecord(payload, btn);
}

function showThanks(heading, note, dots, of) {
  $('#thanks-h').innerHTML = heading;
  $('#thanks-note').textContent = note;
  SCREENS['view-thanks'].dots = dots || 0;
  SCREENS['view-thanks'].of = of || 0;
  goTo('view-thanks');
}

/** Текст для случаев, когда запись осталась в очереди. */
function queueMessage(e) {
  const m = String(e && e.message);
  if (m === 'not_configured') return 'Приложение не настроено: не указан адрес сервера. Обратитесь к администратору.';
  if (m === 'not_delivered') return 'Сервер не подтвердил запись. Данные сохранены и будут отправлены повторно автоматически.';
  if (!navigator.onLine) return 'Нет связи — данные сохранены и будут отправлены автоматически, когда появится интернет.';
  return 'Сервер недоступен. Данные сохранены и будут отправлены повторно автоматически.';
}

/* ---------- Обращение: старт и сброс ---------- */

function startAppeal() {
  $('#btn-appeal-send').retry = null;
  if (!featureOn('inbox')) return;
  state.vehicle = state.topic = state.topicCustom = state.message = '';
  $('#in-vehicle').value = '';

  // Закреплённый тягач подставляется вместо поля ввода.
  const t = assignedTractor();
  state.vehicleAssigned = !!t;
  state.vehicle = t;
  $('#appeal-vehicle').hidden = !t;
  $('#wrap-vehicle').hidden = !!t;
  if (t) $('#appeal-vehicle-t').innerHTML = plateHtml(t);

  $('#in-topic').value = '';
  $('#in-topic-custom').value = '';
  $('#in-message').value = '';
  $('#wrap-topic-custom').hidden = true;
  setFieldError('#in-vehicle', '#err-vehicle', '');
  fillTopics();
  updateAppealStatus();
  validateAppeal(false);
  goTo('view-appeal');
}

/* ---------- Приём/сдача ТС ---------- */

/* Строки проверки в отчёте. Добавить новую — достаточно дописать сюда. */
const HO_CHECKS = [
  { key: 'adr',           title: 'Комплект АДР' },
  { key: 'tmc',           title: 'Комплект ТМЦ' },
  { key: 'tires_tractor', title: 'Состояние шин тягач' },
  { key: 'tires_trailer', title: 'Состояние шин прицеп' }
];

const CHECK_ICONS = {
  ok:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
        'stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
        'stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M9.1 9.2a3 3 0 1 1 3.9 2.9c-.9.3-1.4 1-1.4 1.9v.5"/>' +
        '<circle cx="11.6" cy="17.6" r="1.05" fill="currentColor" stroke="none"/></svg>',
  bad:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
        'stroke-linecap="round" stroke-linejoin="round"><path d="M12 6.4v7.2"/>' +
        '<circle cx="12" cy="17.6" r="1.05" fill="currentColor" stroke="none"/></svg>'
};

const CHECK_LABELS = { ok: 'Всё в порядке', warn: 'Есть замечания', bad: 'Неисправно' };

function emptyChecks() {
  const out = {};
  HO_CHECKS.forEach((c) => { out[c.key] = { status: '', comment: '' }; });
  return out;
}

/** Разметка строк проверки. Строится один раз при открытии раздела:
 *  перерисовка на каждое нажатие сбивала бы курсор в поле комментария. */
function renderChecks() {
  const box = $('#ho-checks');
  if (!box) return;
  box.innerHTML = HO_CHECKS.map((c) => {
    const btns = ['ok', 'warn', 'bad'].map((st) =>
      '<button type="button" class="cb" data-st="' + st + '" data-key="' + c.key + '"' +
      ' aria-pressed="false" aria-label="' + CHECK_LABELS[st] + '">' + CHECK_ICONS[st] + '</button>'
    ).join('');
    return '<div class="crow" data-key="' + c.key + '">' +
           '<div class="crow-head"><span class="crow-t">' + escapeHtml(c.title) + '</span>' +
           '<span class="crow-btns">' + btns + '</span></div>' +
           '<textarea class="textarea crow-note" data-key="' + c.key + '" maxlength="500" hidden ' +
           'placeholder="Опишите замечания"></textarea></div>';
  }).join('');
}

/** Отметка состояния. Повторное нажатие на ту же кнопку снимает отметку. */
function setCheckStatus(key, status) {
  const c = state.handover.checks[key];
  if (!c) return;
  c.status = (c.status === status) ? '' : status;
  const row = $('#ho-checks .crow[data-key="' + key + '"]');
  if (!row) return;
  row.querySelectorAll('.cb').forEach((b) => {
    const on = b.dataset.st === c.status;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const note = row.querySelector('.crow-note');
  const needNote = c.status === 'warn' || c.status === 'bad';
  note.hidden = !needNote;
  note.placeholder = c.status === 'bad' ? 'Опишите неисправность' : 'Опишите замечания';
  if (!needNote) { note.value = ''; c.comment = ''; }
  validateHandover();
}

/** Строки, из-за которых отчёт пока нельзя отправить. */
function checksMissing() {
  const out = [];
  HO_CHECKS.forEach((c) => {
    const st = state.handover.checks[c.key] || {};
    if (!st.status) out.push(c.title);
    else if ((st.status === 'warn' || st.status === 'bad') && !st.comment.trim()) {
      out.push(c.title + ' (нужен комментарий)');
    }
  });
  return out;
}

/** Номера как на главной — водителю не нужно вводить их руками. */
function applyHandoverSame() {
  const box = $('#ho-same');
  const same = !!(box && !$('#ho-same-wrap').hidden && box.checked);
  state.handover.same = same;
  $('#ho-plates').hidden = same;
  if (same) {
    state.handover.tractor = assignedTractor();
    state.handover.trailer = assignedTrailer();
    $('#in-ho-tractor').value = state.handover.tractor;
    $('#in-ho-trailer').value = state.handover.trailer;
    setFieldError('#in-ho-tractor', '#err-ho-tractor', '');
    setFieldError('#in-ho-trailer', '#err-ho-trailer', '');
  }
  validateHandover();
}


/**
 * Снимок с камеры весит 3–5 МБ, десяток таких не поместится ни в память,
 * ни в хранилище устройства. Ужимаем до разумного размера, сохраняя читаемость
 * повреждений на фото.
 */
function shrinkImage(file, maxSide, quality) {
  return new Promise(function (resolve, reject) {
    const reader = new FileReader();
    reader.onerror = function () { reject(new Error('read')); };
    reader.onload = function () {
      const img = new Image();
      img.onerror = function () { reject(new Error('decode')); };
      img.onload = function () {
        const k = Math.min(1, maxSide / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * k));
        const h = Math.max(1, Math.round(img.height * k));
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        try { resolve(c.toDataURL('image/jpeg', quality)); }
        catch (e) { reject(e); }
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function renderPhotos() {
  const box = $('#ho-photos'), btn = $('#ho-shot'), count = $('#ho-count');
  if (!box || !btn || !count) return;
  const photos = state.handover.photos;
  box.innerHTML = photos.map(function (src, i) {
    return '<div class="ph"><img src="' + src + '" alt="Фото ' + (i + 1) + '">' +
           '<button type="button" class="ph-del" data-i="' + i + '" ' +
           'aria-label="Удалить фото ' + (i + 1) + '">&#10005;</button></div>';
  }).join('');
  count.textContent = photos.length + ' / ' + HO_MAX_PHOTOS;
  btn.disabled = photos.length >= HO_MAX_PHOTOS;
  btn.textContent = photos.length ? 'Добавить фото' : 'Сделать фото';
}

async function addPhotos(files) {
  const photos = state.handover.photos;
  const room = HO_MAX_PHOTOS - photos.length;
  // Длину запоминаем сразу: поле выбора файлов очищается сразу после вызова,
  // и к концу обработки FileList уже пуст.
  const picked = (files && files.length) || 0;
  const list = Array.prototype.slice.call(files || [], 0, Math.max(0, room));
  const hint = $('#ho-hint');
  if (!list.length) return;
  const btn = $('#ho-shot');
  btn.disabled = true;
  btn.textContent = 'Обработка...';
  let failed = 0;
  for (const f of list) {
    try { photos.push(await shrinkImage(f, 1600, 0.7)); }
    catch (e) { failed++; console.error('[PRIMUM] Снимок не обработан:', e); }
  }
  renderPhotos();
  if (hint) {
    if (failed) hint.textContent = 'Не удалось добавить снимков: ' + failed + '. Попробуйте ещё раз.';
    else if (picked > list.length) hint.textContent = 'Добавлены не все снимки: больше ' + HO_MAX_PHOTOS + ' на один отчёт нельзя.';
    else hint.textContent = 'До 10 снимков тягача и полуприцепа. Нажмите на снимок, чтобы увеличить, крестик — удалить.';
  }
  validateHandover();
}

function removePhoto(i) {
  state.handover.photos.splice(i, 1);
  renderPhotos();
  validateHandover();
}

function setHandoverKind(kind) {
  state.handover.kind = kind;
  $$('#ho-kind .seg-btn').forEach(function (b) {
    b.classList.toggle('on', b.dataset.kind === kind);
  });
  validateHandover();
}

/** Отчёт о приёме/сдаче. Отправка механику (Telegram) появится позже —
 *  пока отчёт сохраняется на устройстве, чтобы данные водителя не терялись. */
async function submitHandover() {
  const btn = $('#btn-ho-send');
  btn.disabled = true;
  const h = state.handover;
  const report = {
    client_id: uuid(),
    kind: 'handover',
    operation: h.kind,
    employee: state.session ? state.session.fio : '',
    tractor: h.tractor.trim(),
    trailer: h.trailer.trim(),
    notes: h.notes.trim(),
    checks: HO_CHECKS.map((c) => ({
      key: c.key,
      title: c.title,
      status: h.checks[c.key].status,
      status_text: CHECK_LABELS[h.checks[c.key].status] || '',
      comment: h.checks[c.key].comment.trim()
    })),
    photos: h.photos.slice(),
    created_at: new Date().toISOString(),
    app_version: CONFIG.APP_VERSION
  };
  try {
    await idbPut('handover', report);
    showThanks(h.kind === 'Сдача' ? 'Отчёт<br>о сдаче ТС' : 'Отчёт<br>о приёме ТС',
      'Отчёт сохранён на устройстве: снимков — ' + h.photos.length +
      '. Передача механику будет подключена позже.');
  } catch (e) {
    console.error('[PRIMUM] Отчёт не сохранён:', e);
    showThanks('Не удалось<br>сохранить отчёт',
      'На устройстве не хватило места. Удалите часть снимков и попробуйте ещё раз.');
    validateHandover();
  }
}

function startHandover() {
  if (!featureOn('handover')) return;
  state.handover = { kind: '', tractor: '', trailer: '', notes: '', photos: [],
                     same: false, checks: emptyChecks() };
  $('#in-ho-tractor').value = '';
  $('#in-ho-trailer').value = '';
  $('#ho-notes').value = '';
  $('#ho-file').value = '';

  // Закреплённые ТС: предлагаем не вводить номера вручную.
  const t = assignedTractor(), tr = assignedTrailer();
  const wrap = $('#ho-same-wrap');
  wrap.hidden = !t;
  $('#ho-same').checked = !!t;
  $('#ho-same-t').textContent = t
    ? 'Мои ТС: ' + (tr ? t + ' / ' + tr : t)
    : 'Тягач и полуприцеп — мои';
  renderChecks();
  $('#ho-hint').textContent =
    'До 10 снимков тягача и полуприцепа. Нажмите на снимок, чтобы увеличить, крестик — удалить.';
  setFieldError('#in-ho-tractor', '#err-ho-tractor', '');
  setFieldError('#in-ho-trailer', '#err-ho-trailer', '');
  setHandoverKind('');
  renderPhotos();
  updateHandoverStatus();
  applyHandoverSame();
  goTo('view-handover');
}

/* ---------- Раздел «Документы»: съёмка с автообрезкой ----------
   Водитель снимает документ системной камерой, приложение находит границы
   листа, выравнивает перспективу под А4, поднимает читаемость и проверяет,
   годится ли кадр. Всё считается на устройстве: сторонних библиотек нет,
   их запрещает политика безопасности страницы. */

const DOC_MAX_PAGES = 20;
const DOC_WORK_SIDE = 2400;                 // до этого размера ужимается снимок
const DOC_DETECT_SIDE = 400;                // копия, на которой ищутся границы
const DOC_OUT_W = 1240, DOC_OUT_H = 1754;   // А4 при 150 dpi

/* Пороги качества. Подбираются по реальным снимкам — вынесены сюда,
   чтобы правка была в одну строку. */
const DOC_LIMITS = {
  sharpness: 90,     // дисперсия лапласиана; ниже — снимок смазан
  upscaleMax: 1.7,   // во сколько раз пришлось растянуть лист до А4; больше — снимали издалека
  blobMax: 0.93,     // «лист» почти во весь кадр — значит границы не найдены
  blobMin: 0.05,
  lumMin: 110,       // средняя яркость листа; ниже — темно
  contrastMin: 60,   // разница «бумага минус текст»; ниже — текст не различить
  glareMax: 0.02     // доля пересвеченных точек: 2 % площади листа уже мешают читать
};

/* Текущая страница на разборе: до того, как водитель нажал «Оставить». */
let docDraft = null;

/* ---- Общие операции с изображением ---- */

/** Файл с камеры → canvas рабочего размера. */
function fileToCanvas(file, maxSide) {
  return new Promise(function (resolve, reject) {
    const reader = new FileReader();
    reader.onerror = function () { reject(new Error('read')); };
    reader.onload = function () {
      const img = new Image();
      img.onerror = function () { reject(new Error('decode')); };
      img.onload = function () {
        const k = Math.min(1, maxSide / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * k));
        c.height = Math.max(1, Math.round(img.height * k));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

/** Уменьшенная копия в оттенках серого — основа и поиска границ, и метрик. */
function grayFrom(canvas, side) {
  const k = Math.min(1, side / Math.max(canvas.width, canvas.height));
  const w = Math.max(1, Math.round(canvas.width * k));
  const h = Math.max(1, Math.round(canvas.height * k));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.drawImage(canvas, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data;
  const g = new Uint8ClampedArray(w * h);
  for (let i = 0, p = 0; i < g.length; i++, p += 4) {
    g[i] = (px[p] * 299 + px[p + 1] * 587 + px[p + 2] * 114) / 1000;
  }
  return { data: g, w: w, h: h, kx: canvas.width / w, ky: canvas.height / h };
}

/** Порог Оцу: делит точки на «бумагу» и «фон» по гистограмме яркости. */
function otsuThreshold(gray) {
  const hist = new Float64Array(256);
  for (let i = 0; i < gray.data.length; i++) hist[gray.data[i]]++;
  const total = gray.data.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, bestVar = -1;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) { bestVar = between; best = t; }
  }
  return best;
}

/**
 * Наибольшая светлая связная область — это и есть лист бумаги.
 * Углы берутся как крайние точки по (x+y) и (x−y): для выпуклой области
 * это даёт пригодный четырёхугольник даже на перекошенном кадре.
 */
function findSheet(gray) {
  const { data, w, h } = gray;
  const t = otsuThreshold(gray);
  const seen = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let bestSize = 0, bestSeed = -1;
  for (let start = 0; start < data.length; start++) {
    if (seen[start] || data[start] <= t) continue;
    let head = 0, tail = 0, size = 0;
    queue[tail++] = start; seen[start] = 1;
    while (head < tail) {
      const i = queue[head++]; size++;
      const x = i % w, y = (i / w) | 0;
      if (x > 0     && !seen[i - 1] && data[i - 1] > t) { seen[i - 1] = 1; queue[tail++] = i - 1; }
      if (x < w - 1 && !seen[i + 1] && data[i + 1] > t) { seen[i + 1] = 1; queue[tail++] = i + 1; }
      if (y > 0     && !seen[i - w] && data[i - w] > t) { seen[i - w] = 1; queue[tail++] = i - w; }
      if (y < h - 1 && !seen[i + w] && data[i + w] > t) { seen[i + w] = 1; queue[tail++] = i + w; }
    }
    if (size > bestSize) { bestSize = size; bestSeed = start; }
  }
  const frac = bestSize / (w * h);
  if (bestSeed < 0 || frac < DOC_LIMITS.blobMin || frac > DOC_LIMITS.blobMax) {
    return { found: false, fill: frac };
  }
  // Второй обход — только по найденной области, чтобы собрать крайние точки.
  seen.fill(0);
  let head = 0, tail = 0;
  queue[tail++] = bestSeed; seen[bestSeed] = 1;
  let minSum = Infinity, maxSum = -Infinity, minDif = Infinity, maxDif = -Infinity;
  let tl = null, br = null, tr = null, bl = null;
  while (head < tail) {
    const i = queue[head++];
    const x = i % w, y = (i / w) | 0;
    const sum = x + y, dif = x - y;
    if (sum < minSum) { minSum = sum; tl = [x, y]; }
    if (sum > maxSum) { maxSum = sum; br = [x, y]; }
    if (dif > maxDif) { maxDif = dif; tr = [x, y]; }
    if (dif < minDif) { minDif = dif; bl = [x, y]; }
    if (x > 0     && !seen[i - 1] && data[i - 1] > t) { seen[i - 1] = 1; queue[tail++] = i - 1; }
    if (x < w - 1 && !seen[i + 1] && data[i + 1] > t) { seen[i + 1] = 1; queue[tail++] = i + 1; }
    if (y > 0     && !seen[i - w] && data[i - w] > t) { seen[i - w] = 1; queue[tail++] = i - w; }
    if (y < h - 1 && !seen[i + w] && data[i + w] > t) { seen[i + w] = 1; queue[tail++] = i + w; }
  }
  const quad = [tl, tr, br, bl].map(function (pt) {
    return [pt[0] * gray.kx, pt[1] * gray.ky];
  });
  return { found: true, quad: quad, fill: frac };
}

/** Площадь четырёхугольника (формула площади Гаусса). */
function quadArea(q) {
  let a = 0;
  for (let i = 0; i < 4; i++) {
    const p = q[i], n = q[(i + 1) % 4];
    a += p[0] * n[1] - n[0] * p[1];
  }
  return Math.abs(a) / 2;
}

/** Решение системы линейных уравнений методом Гаусса с выбором ведущего. */
function solveLinear(A, b) {
  const n = b.length;
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    if (Math.abs(A[piv][col]) < 1e-9) return null;
    const tA = A[col]; A[col] = A[piv]; A[piv] = tA;
    const tb = b[col]; b[col] = b[piv]; b[piv] = tb;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = A[r][col] / A[col][col];
      if (!f) continue;
      for (let c = col; c < n; c++) A[r][c] -= f * A[col][c];
      b[r] -= f * b[col];
    }
  }
  const x = new Array(n);
  for (let i = 0; i < n; i++) x[i] = b[i] / A[i][i];
  return x;
}

/** Проективное преобразование, переводящее четыре точки src в четыре dst. */
function solveHomography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const x = src[i][0], y = src[i][1], u = dst[i][0], v = dst[i][1];
    A.push([x, y, 1, 0, 0, 0, -x * u, -y * u]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -x * v, -y * v]); b.push(v);
  }
  return solveLinear(A, b);
}

/**
 * Выравнивание: для каждой точки листа А4 берётся точка исходного снимка
 * (обратное отображение с билинейной выборкой — иначе на результате были бы
 * дыры между пикселями).
 */
function warpToA4(canvas, quad) {
  const sctx = canvas.getContext('2d');
  const src = sctx.getImageData(0, 0, canvas.width, canvas.height);
  const sd = src.data, sw = canvas.width, sh = canvas.height;
  const rect = [[0, 0], [DOC_OUT_W - 1, 0], [DOC_OUT_W - 1, DOC_OUT_H - 1], [0, DOC_OUT_H - 1]];
  const H = solveHomography(rect, quad);
  if (!H) return null;
  const out = document.createElement('canvas');
  out.width = DOC_OUT_W; out.height = DOC_OUT_H;
  const octx = out.getContext('2d');
  const oimg = octx.createImageData(DOC_OUT_W, DOC_OUT_H);
  const od = oimg.data;
  let o = 0;
  for (let y = 0; y < DOC_OUT_H; y++) {
    for (let x = 0; x < DOC_OUT_W; x++, o += 4) {
      const den = H[6] * x + H[7] * y + 1;
      const fx = (H[0] * x + H[1] * y + H[2]) / den;
      const fy = (H[3] * x + H[4] * y + H[5]) / den;
      if (fx < 0 || fy < 0 || fx > sw - 1 || fy > sh - 1) {
        od[o] = od[o + 1] = od[o + 2] = 255; od[o + 3] = 255;
        continue;
      }
      const x0 = fx | 0, y0 = fy | 0;
      const x1 = x0 + 1 < sw ? x0 + 1 : x0, y1 = y0 + 1 < sh ? y0 + 1 : y0;
      const ax = fx - x0, ay = fy - y0;
      const i00 = (y0 * sw + x0) * 4, i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4, i11 = (y1 * sw + x1) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const top = sd[i00 + ch] + (sd[i10 + ch] - sd[i00 + ch]) * ax;
        const bot = sd[i01 + ch] + (sd[i11 + ch] - sd[i01 + ch]) * ax;
        od[o + ch] = top + (bot - top) * ay;
      }
      od[o + 3] = 255;
    }
  }
  octx.putImageData(oimg, 0, 0);
  return out;
}

/** Длина стороны четырёхугольника между двумя углами. */
function sideLength(a, b) {
  return Math.sqrt((a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]));
}

/**
 * Метрики кадра. Считаются до улучшения, иначе обработка замаскировала бы брак.
 * quad нужен, чтобы понять, во сколько раз лист пришлось растянуть до размера
 * А4: это честнее «доли кадра», потому что не зависит от того, как повёрнут
 * телефон, и прямо отвечает на вопрос «хватит ли пикселей на текст».
 */
function measureQuality(a4canvas, quad) {
  const g = grayFrom(a4canvas, 1000);
  const { data, w, h } = g;
  const hist = new Uint32Array(256);
  let sum = 0, glare = 0;
  for (let i = 0; i < data.length; i++) {
    sum += data[i]; hist[data[i]]++;
    if (data[i] > 250) glare++;
  }
  const mean = sum / data.length;
  /* Контраст = «бумага минус текст». Процентили здесь не годятся: текст
     занимает считанные проценты площади листа, и любой процентиль от 5 %
     попадает в бумагу, показывая контраст около нуля даже на чётком скане.
     Поэтому за уровень текста берём среднее по 2 % самых тёмных точек. */
  let acc = 0, paper = 255;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > data.length * 0.10) { paper = v; break; } }
  const inkCount = Math.max(1, Math.round(data.length * 0.02));
  let taken = 0, inkSum = 0;
  for (let v = 0; v < 256 && taken < inkCount; v++) {
    const take = Math.min(hist[v], inkCount - taken);
    inkSum += v * take; taken += take;
  }
  const ink = inkSum / taken;
  const docHeight = (sideLength(quad[0], quad[3]) + sideLength(quad[1], quad[2])) / 2;
  // Дисперсия лапласиана: чем резче границы букв, тем она выше.
  let lsum = 0, lsum2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const lap = 4 * data[i] - data[i - 1] - data[i + 1] - data[i - w] - data[i + w];
      lsum += lap; lsum2 += lap * lap; n++;
    }
  }
  const m = lsum / n;
  return {
    sharpness: Math.round(lsum2 / n - m * m),
    luminance: Math.round(mean),
    contrast: Math.round(paper - ink),
    glare: glare / data.length,
    upscale: Math.round((DOC_OUT_H / Math.max(1, docHeight)) * 100) / 100
  };
}

/** Что не так с кадром. Пустой список — снимок годен. */
function qualityProblems(q, sheetFound) {
  const out = [];
  if (!sheetFound) out.push('Не вижу границ документа. Положите его на однотонный фон целиком в кадр или поправьте углы вручную.');
  if (q.sharpness < DOC_LIMITS.sharpness) out.push('Не хватает резкости. Протрите объектив, обопритесь локтями и снимите ещё раз.');
  if (sheetFound && q.upscale > DOC_LIMITS.upscaleMax) out.push('Документ слишком далеко — поднесите телефон ближе.');
  if (q.luminance < DOC_LIMITS.lumMin) out.push('Темно — включите свет в кабине или выйдите на светлое место.');
  if (q.contrast < DOC_LIMITS.contrastMin) out.push('Текст плохо различим — добавьте света и снимите ещё раз.');
  if (q.glare > DOC_LIMITS.glareMax) out.push('Блик от лампы или солнца — измените угол съёмки.');
  return out;
}

/**
 * Читаемость: бумага выводится в белый, текст в тёмный, затем мягкое нерезкое
 * маскирование. Смазанный кадр это не спасёт — только сделает читаемый текст
 * контрастнее.
 */
function enhanceDoc(canvas) {
  const ctx = canvas.getContext('2d');
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data, w = canvas.width, h = canvas.height;

  // Уровни: за «белое» берём 92-й процентиль яркости, за «чёрное» — 3-й.
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) {
    hist[(d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000 | 0]++;
  }
  const total = d.length / 4;
  let acc = 0, black = 0, white = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > total * 0.03) { black = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > total * 0.08) { white = v; break; } }
  if (white - black < 30) { black = 0; white = 255; }   // однотонный кадр не растягиваем
  const scale = 255 / (white - black);
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) lut[v] = (v - black) * scale;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]];
  }

  // Нерезкое маскирование: итог = исходник + 0,6 × (исходник − размытие 3×3).
  const src = new Uint8ClampedArray(d);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const p = i + ch;
        const blur = (
          src[p - w * 4 - 4] + 2 * src[p - w * 4] + src[p - w * 4 + 4] +
          2 * src[p - 4]     + 4 * src[p]         + 2 * src[p + 4] +
          src[p + w * 4 - 4] + 2 * src[p + w * 4] + src[p + w * 4 + 4]
        ) / 16;
        d[p] = src[p] + 0.6 * (src[p] - blur);
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/** Весь конвейер: снимок → готовая страница + вердикт. */
async function processDocPhoto(file) {
  const t0 = Date.now();
  const work = await fileToCanvas(file, DOC_WORK_SIDE);
  const gray = grayFrom(work, DOC_DETECT_SIDE);
  const sheet = findSheet(gray);
  const quad = sheet.found ? sheet.quad
    : [[0, 0], [work.width - 1, 0], [work.width - 1, work.height - 1], [0, work.height - 1]];
  return finishDocPage(work, quad, sheet.found, t0);
}

/** Общая часть для автоматических границ и поправленных вручную. */
function finishDocPage(work, quad, sheetFound, t0) {
  const warped = warpToA4(work, quad);
  if (!warped) return null;
  const quality = measureQuality(warped, quad);
  quality.fill = quadArea(quad) / (work.width * work.height);
  const problems = qualityProblems(quality, sheetFound);
  enhanceDoc(warped);
  return {
    work: work,
    quad: quad,
    sheetFound: sheetFound,
    quality: quality,
    problems: problems,
    data: warped.toDataURL('image/jpeg', 0.85),
    ms: Date.now() - (t0 || Date.now())
  };
}

/* ---- Экраны раздела ---- */

function docFileName(page, i) {
  const d = new Date(page.created_at || Date.now());
  const two = (n) => (n < 10 ? '0' : '') + n;
  return 'Pomoshchnik-voditelya_' + d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) +
         '_' + (i + 1) + '.jpg';
}

/** dataURL → Blob вручную: fetch к data: запрещён политикой безопасности. */
function dataUrlToBlob(dataUrl) {
  const bin = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: 'image/jpeg' });
}

async function docPages() {
  const current = state.session;
  if (!current || !current.fio) return [];
  const all = await idbAll('docs').catch(() => []);
  if (state.session !== current) return [];
  const list = all.filter(p => p.employee === current.fio);
  return list.sort((a, b) => a.created_at - b.created_at);
}

async function renderDocList() {
  const box = $('#doc-list'), count = $('#doc-count'), share = $('#doc-share-all');
  if (!box) return;
  const pages = await docPages();
  box.innerHTML = pages.map(function (p, i) {
    return '<div class="ph" data-id="' + escapeHtml(p.id) + '">' +
           '<img src="' + p.data + '" alt="Страница ' + (i + 1) + '">' +
           '<button type="button" class="ph-del" data-id="' + escapeHtml(p.id) + '" ' +
           'aria-label="Удалить страницу ' + (i + 1) + '">&#10005;</button></div>';
  }).join('');
  count.textContent = pages.length + ' / ' + DOC_MAX_PAGES;
  share.disabled = pages.length === 0;
  share.textContent = pages.length > 1 ? 'Поделиться всеми (' + pages.length + ')' : 'Поделиться';
  $('#doc-shot').disabled = pages.length >= DOC_MAX_PAGES;
  $('#doc-clear').hidden = pages.length === 0;
}

async function openDocs() {
  if (!featureOn('docs')) return;
  await renderDocList();
  goTo('view-docs');
}

/** Снимок с камеры: обработка и переход к разбору. */
async function onDocFile(file) {
  const current = state.session;
  const btn = $('#doc-shot');
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Обработка снимка...';
  try {
    const page = await processDocPhoto(file);
    if (!current || current !== state.session) return;
    if (!page) throw new Error('warp');
    docDraft = page;
    showDocResult();
  } catch (e) {
    console.error('[PRIMUM] Снимок не обработан:', e);
    $('#doc-hint').textContent = 'Не удалось обработать снимок. Попробуйте ещё раз.';
  } finally {
    btn.textContent = prev;
    btn.disabled = false;
  }
}

function showDocResult() {
  const p = docDraft;
  if (!p) return;
  const ok = p.problems.length === 0;
  const v = $('#doc-verdict');
  v.className = 'doc-verdict ' + (ok ? 'good' : 'bad');
  v.innerHTML = ok
    ? '<div class="doc-verdict-t">Документ распознан</div>' +
      '<div class="doc-verdict-s">Края обрезаны, читаемость поднята.</div>'
    : '<div class="doc-verdict-t">Снимок лучше переснять</div>' +
      '<ul class="doc-verdict-list">' +
      p.problems.map((t) => '<li>' + escapeHtml(t) + '</li>').join('') + '</ul>';
  $('#doc-preview-img').src = p.data;
  // Числа нужны, чтобы подогнать пороги по реальным снимкам.
  $('#doc-metrics').textContent =
    'Резкость ' + p.quality.sharpness + ' (порог ' + DOC_LIMITS.sharpness + ')' +
    ', контраст ' + p.quality.contrast +
    ', яркость ' + p.quality.luminance +
    ', растяжение ' + p.quality.upscale + '×' +
    ', обработка ' + p.ms + ' мс';
  $('#doc-keep').textContent = ok ? 'Оставить' : 'Оставить как есть';
  goTo('view-doc-result');
}

async function keepDocPage() {
  if (!docDraft || !state.session) return;
  const current = state.session;
  const pages = await docPages();
  if (!docDraft || current !== state.session) return;
  if (pages.length >= DOC_MAX_PAGES) {
    $('#doc-hint').textContent = 'Достигнут предел в ' + DOC_MAX_PAGES + ' страниц.';
    goTo('view-docs');
    return;
  }
  const page = {
    id: 'p-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    data: docDraft.data,
    created_at: Date.now(),
    sharpness: docDraft.quality.sharpness,
    employee: state.session ? state.session.fio : ''
  };
  try {
    await idbPut('docs', page);
    if (current !== state.session) return;
    docDraft = null;
    await renderDocList();
    $('#doc-hint').textContent = 'Страница сохранена. Нажмите на неё, чтобы посмотреть; крестик — удалить.';
    goTo('view-docs');
  } catch (e) {
    console.error('[PRIMUM] Страница не сохранена:', e);
    $('#doc-hint').textContent = 'Не хватило места на устройстве. Удалите часть страниц.';
    goTo('view-docs');
  }
}

/* ---- Ручная правка углов ---- */

let docCorners = null;   // углы в координатах отображаемого снимка

function openDocCorners() {
  if (!docDraft) return;
  const box = $('#doc-edit'), img = $('#doc-edit-img');
  const w = docDraft.work.width, h = docDraft.work.height;
  img.src = docDraft.work.toDataURL('image/jpeg', 0.7);
  img.onload = function () {
    const rect = img.getBoundingClientRect();
    const kx = rect.width / w, ky = rect.height / h;
    docCorners = docDraft.quad.map((pt) => [pt[0] * kx, pt[1] * ky]);
    box.querySelectorAll('.doc-h').forEach((el) => el.remove());
    docCorners.forEach(function (pt, i) {
      const el = document.createElement('div');
      el.className = 'doc-h';
      el.dataset.i = String(i);
      box.appendChild(el);
    });
    paintDocCorners();
  };
  goTo('view-doc-corners');
}

function paintDocCorners() {
  const box = $('#doc-edit');
  if (!docCorners || !box) return;
  box.querySelectorAll('.doc-h').forEach(function (el) {
    const pt = docCorners[Number(el.dataset.i)];
    el.style.left = pt[0] + 'px';
    el.style.top = pt[1] + 'px';
  });
  const svg = $('#doc-edit-svg');
  const img = $('#doc-edit-img').getBoundingClientRect();
  svg.setAttribute('viewBox', '0 0 ' + img.width + ' ' + img.height);
  svg.style.width = img.width + 'px';
  svg.style.height = img.height + 'px';
  svg.innerHTML = '<polygon points="' +
    docCorners.map((p) => p[0] + ',' + p[1]).join(' ') + '"/>';
}

function applyDocCorners() {
  if (!docDraft || !docCorners) return;
  const img = $('#doc-edit-img').getBoundingClientRect();
  const kx = docDraft.work.width / img.width, ky = docDraft.work.height / img.height;
  const quad = docCorners.map((pt) => [pt[0] * kx, pt[1] * ky]);
  const t0 = Date.now();
  const page = finishDocPage(docDraft.work, quad, true, t0);
  if (page) { docDraft = page; showDocResult(); }
}

/* ---- Отправка ---- */

async function shareDocPages(pages) {
  if (!pages.length) return;
  const files = pages.map((p, i) => new File([dataUrlToBlob(p.data)], docFileName(p, i),
                                             { type: 'image/jpeg' }));
  if (navigator.share && navigator.canShare && navigator.canShare({ files: files })) {
    try { await navigator.share({ files: files, title: 'Документы' }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  // Запасной путь: браузер не умеет делиться файлами — сохраняем в загрузки.
  files.forEach(function (f) {
    const url = URL.createObjectURL(f);
    const a = document.createElement('a');
    a.href = url; a.download = f.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  });
  $('#doc-hint').textContent = 'Отправка через меню недоступна — страницы сохранены в загрузки телефона.';
}

/* ---------- Опрос: старт и сброс ---------- */
function startSurvey() {
  $('#btn-submit').retry = null;
  if (!featureOn('rating')) return;
  state.service = state.comment = '';
  state.rating = null;
  $('#in-service').value = '';
  $('#in-comment').value = '';
  $('#rating-val').innerHTML = '&#8212;<small>/10</small>';
  const word = $('#rating-word');
  if (word) word.textContent = '';
  $$('#scale .dot').forEach((d) => d.classList.remove('on', 'pick'));

  // Есть закреплённое ТС — шаг с вводом номеров водителю не нужен.
  const t = assignedTractor(), tr = assignedTrailer();
  state.vehicleAssigned = !!t;
  const line = $('#rating-vehicle');
  if (state.vehicleAssigned) {
    state.tractor = t;
    state.trailer = tr;
    $('#rating-vehicle-t').innerHTML = plateHtml(t) + (tr ? plateHtml(tr) : '');
    line.hidden = false;
    SCREENS['view-rating'].back = 'view-home';
    SCREENS['view-rating'].dots = 1; SCREENS['view-rating'].of = 2;
    state.surveyDots = 2; state.surveyOf = 2;
    validateRating();
    goTo('view-rating');
    return;
  }

  // Запасной путь: сотруднику ТС не закреплено — номера вводятся вручную.
  state.tractor = state.trailer = '';
  line.hidden = true;
  $('#in-tractor').value = '';
  $('#in-trailer').value = '';
  setFieldError('#in-tractor', '#err-tractor', '');
  setFieldError('#in-trailer', '#err-trailer', '');
  SCREENS['view-rating'].back = 'view-vehicle';
  SCREENS['view-rating'].dots = 2; SCREENS['view-rating'].of = 3;
  state.surveyDots = 3; state.surveyOf = 3;
  validateAuthVehicle(); validateRating();
  updateFleetStatus();
  goTo('view-vehicle');
}

/* ---------- Инициализация ---------- */
async function init() {
  // выпадающий список автосервисов
  const sel = $('#in-service');
  if (sel) {
    CONFIG.SERVICE_CENTERS.forEach((s) => {
      const o = document.createElement('option'); o.value = s; o.textContent = s; sel.appendChild(o);
    });
  } else { missingEls.push('#in-service'); }
  on('#in-service', 'change', () => { state.service = sel.value; validateRating(); });
  on('#in-comment', 'input', (e) => { state.comment = e.target.value; validateRating(); });

  buildScale();
  // Подсказок по ФИО на экране входа нет: список сотрудников никому не показывается.
  on('#in-fio', 'input', () => {
    setFieldError('#in-fio', '#err-login', '');
    validateLogin();
  });
  on('#in-fio', 'keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('#in-pwd').focus(); }
  });
  setupAutocomplete('#in-vehicle', '#list-vehicle', 'vehicle');
  setupAutocomplete('#in-tractor', '#list-tractor', 'tractor');
  setupAutocomplete('#in-trailer', '#list-trailer', 'trailer');
  setupAutocomplete('#in-ho-tractor', '#list-ho-tractor', 'ho-tractor');
  setupAutocomplete('#in-ho-trailer', '#list-ho-trailer', 'ho-trailer');
  setupNoZoomOnFocus();

  // вход
  on('#in-pwd', 'input', () => {
    setFieldError('#in-pwd', '#err-login', '');
    validateLogin();
  });
  on('#in-pwd', 'keydown', (e) => {
    if (e.key === 'Enter' && !$('#btn-login').disabled) doLogin();
  });
  on('#btn-eye', 'click', () => {
    const inp = $('#in-pwd');
    const shown = inp.type === 'text';
    inp.type = shown ? 'password' : 'text';
    $('#btn-eye').textContent = shown ? 'Показать' : 'Скрыть';
  });
  on('#btn-login', 'click', doLogin);
  on('#btn-diag', 'click', () => {
    const f = $('#diag-url');
    if (f && !f.value) f.value = apiUrlOverride || '';
    renderDiag();
    goTo('view-diag');
  });
  on('#diag-server', 'click', diagCheckServer);
  on('#diag-url-save', 'click', diagSaveUrl);
  on('#diag-login', 'click', diagCheckLogin);
  on('#diag-reset', 'click', diagReset);
  on('#pending', 'click', () => flushQueue(true));
  on('#btn-logout', 'click', doLogout);

  // главная
  on('#tile-rating', 'click', startSurvey);
  on('#tile-inbox', 'click', startAppeal);
  on('#tile-eco', 'click', openEcoMenu);
  on('#tile-newbie', 'click', openNewbieMenu);
  on('#tile-handover', 'click', startHandover);

  // информация
  carNewbie = setupCarousel('#nb-track', '#nb-prev', '#nb-next', '#nb-count', paintInfoProgress);
  on('#newbie-menu', 'click', (e) => {
    const row = e.target.closest('.mrow');
    if (row) openNewbieItem(Number(row.dataset.i));
  });
  on('#nb-track', 'click', (e) => {
    const img = e.target.closest('img');
    if (img) openZoom(img.src, img.alt);
  });

  // приём/сдача ТС
  on('#ho-kind', 'click', (e) => {
    const b = e.target.closest('.seg-btn');
    if (b) setHandoverKind(b.dataset.kind);
  });
  on('#ho-shot', 'click', () => $('#ho-file').click());
  on('#ho-file', 'change', (e) => {
    addPhotos(e.target.files);
    e.target.value = '';   // иначе повторный выбор того же файла не вызовет change
  });
  on('#ho-photos', 'click', (e) => {
    const del = e.target.closest('.ph-del');
    if (del) { removePhoto(Number(del.dataset.i)); return; }
    const img = e.target.closest('img');
    if (img) openZoom(img.src, img.alt);
  });
  on('#ho-notes', 'input', (e) => { state.handover.notes = e.target.value; });

  // документы
  on('#tile-docs', 'click', openDocs);
  on('#doc-shot', 'click', () => $('#doc-file').click());
  on('#doc-file', 'change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) onDocFile(f);
  });
  on('#doc-list', 'click', async (e) => {
    const del = e.target.closest('.ph-del');
    if (del) {
      if ((await docPages()).some(p => p.id === del.dataset.id)) {
        await idbDel('docs', del.dataset.id).catch(() => window.alert('Не удалось удалить страницу'));
      }
      await renderDocList();
      return;
    }
    const img = e.target.closest('img');
    if (img) openZoom(img.src, img.alt);
  });
  on('#doc-share-all', 'click', async () => { await shareDocPages(await docPages()); });
  on('#doc-clear', 'click', async () => {
    if (!window.confirm('Удалить все снятые страницы?')) return;
    for (const p of await docPages()) await idbDel('docs', p.id).catch(() => {});
    await renderDocList();
  });
  on('#doc-keep', 'click', keepDocPage);
  on('#doc-retake', 'click', () => $('#doc-file').click());
  on('#doc-corners-btn', 'click', openDocCorners);
  on('#doc-corners-ok', 'click', applyDocCorners);
  on('#doc-edit', 'pointerdown', (e) => {
    const h = e.target.closest('.doc-h');
    if (!h) return;
    const box = $('#doc-edit').getBoundingClientRect();
    const idx = Number(h.dataset.i);
    h.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const img = $('#doc-edit-img').getBoundingClientRect();
      docCorners[idx] = [
        Math.max(0, Math.min(ev.clientX - box.left, img.width)),
        Math.max(0, Math.min(ev.clientY - box.top, img.height))
      ];
      paintDocCorners();
    };
    const up = () => {
      h.removeEventListener('pointermove', move);
      h.removeEventListener('pointerup', up);
    };
    h.addEventListener('pointermove', move);
    h.addEventListener('pointerup', up);
  });
  on('#ho-same', 'change', applyHandoverSame);
  on('#ho-checks', 'click', (e) => {
    const b = e.target.closest('.cb');
    if (b) setCheckStatus(b.dataset.key, b.dataset.st);
  });
  on('#ho-checks', 'input', (e) => {
    const note = e.target.closest('.crow-note');
    if (!note) return;
    state.handover.checks[note.dataset.key].comment = note.value;
    validateHandover();
  });
  on('#btn-ho-send', 'click', submitHandover);

  // эко-вождение
  carMedia = setupCarousel('#media-track', '#media-prev', '#media-next', '#media-count');
  carText  = setupCarousel('#text-track', '#text-prev', '#text-next', '#text-count');
  on('#eco-what', 'click', () => openEcoMedia('what'));
  on('#eco-tips', 'click', () => openEcoMedia('tips'));
  on('#eco-instruction', 'click', openEcoText);
  on('#media-track', 'click', (e) => {
    const img = e.target.closest('img');
    if (img) openZoom(img.src, img.alt);
  });
  on('#zoom-close', 'click', closeZoom);
  document.addEventListener('keydown', (e) => {
    const z = $('#zoom');
    if (e.key === 'Escape' && z && !z.hidden) closeZoom();
  });

  // форма обращения
  on('#in-topic', 'change', (e) => {
    state.topic = e.target.value;
    const isOther = state.topic === 'Свой вариант';
    $('#wrap-topic-custom').hidden = !isOther;
    if (!isOther) { state.topicCustom = ''; $('#in-topic-custom').value = ''; }
    validateAppeal(false);
  });
  on('#in-topic-custom', 'input', (e) => {
    state.topicCustom = e.target.value; validateAppeal(false);
  });
  on('#in-message', 'input', (e) => {
    state.message = e.target.value; validateAppeal(false);
  });
  on('#btn-appeal-send', 'click', submitAppeal);

  // опрос
  on('#btn-next', 'click', () => goTo('view-rating'));
  on('#btn-back', 'click', () => goTo(SCREENS['view-rating'].back || 'view-home'));
  on('#btn-submit', 'click', submit);
  on('#btn-home', 'click', () => goTo('view-home'));
  on('#btn-head-back', 'click', (e) => {
    if (!$('#zoom').hidden) { closeZoom(); return; }
    const t = e.currentTarget.dataset.target;
    if (t) goTo(t);
  });

  // Если разметка не соответствует коду — предупреждаем явно, а не молчим.
  if (missingEls.length) {
    console.error('[PRIMUM] Нет элементов разметки:', missingEls.join(', '));
    showVersionWarning();
  }

  // Сохранённый адрес сервера (если задавали на экране диагностики)
  const saved = await idbGet('kv', 'api_url').catch(() => null);
  if (saved && typeof saved === 'string' && saved.indexOf('http') === 0) {
    apiUrlOverride = saved;
    console.info('[PRIMUM] Используется адрес из диагностики:', saved.slice(0, 60) + '...');
  }

  // Восстановление сессии. До этого момента показана заставка view-boot:
  // если сразу отрисовать экран входа, восстановление сессии перебросит
  // пользователя в кабинет прямо во время набора фамилии — со стороны это
  // выглядит как «приложение вошло само по одной букве».
  const session = await idbGet('kv', 'session').catch(() => null);
  const alive = !!(session && session.fio && session.remember &&
                   (Date.now() - (session.at || 0)) < SESSION_TTL_MS);
  if (alive) {
    // Окно скользящее: продлеваем при каждом запуске.
    session.at = Date.now();
    state.session = session;
    await idbPut('kv', session, 'session').catch(() => {});
    enterHome();
    refreshAssignment();
  } else {
    if (session) await idbDel('kv', 'session').catch(() => {});
    goTo('view-login');
  }
  // Дальше экран уже показан: справочники грузятся в фоне, чтобы при плохой
  // связи пользователь не смотрел на пустое место. updateBootStatus и
  // updateFleetStatus сами обновят интерфейс, когда данные придут.
  loadBootstrap();

  flushQueue();
  updatePending();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { refreshAssignment(); flushQueue(); }
  });
  window.addEventListener('online', () => { loadBootstrap(); flushQueue(); refreshAssignment(); });
  window.addEventListener('offline', () => { updateBootStatus(); updateFleetStatus(); });
  if (navigator.serviceWorker && navigator.serviceWorker.addEventListener) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'queue-changed') updatePending();
      if (e.data && e.data.type === 'flush-queue') flushQueue();
    });
  }
}

if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => {
  // Любая непредвиденная ошибка не должна оставлять пользователя
  // с молча неработающим приложением.
  init().catch((e) => {
    console.error('[PRIMUM] Сбой инициализации:', e);
    showVersionWarning();
  });
});

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
    // Картинки раздела «Информация» докачиваются в кэш с задержкой, чтобы не
    // мешать входу и загрузке справочников на медленном мобильном интернете.
    setTimeout(() => {
      navigator.serviceWorker.ready.then((reg) => {
        if (reg.active) reg.active.postMessage({ type: 'warm-info' });
      }).catch(() => {});
    }, 20000);
  });
}
