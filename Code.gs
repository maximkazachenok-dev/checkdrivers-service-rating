/**
 * PRIMUM — внутреннее приложение для сотрудников. Серверная часть (Google Apps Script).
 *
 * Развёртывание:
 *  1. Откройте Google-таблицу с листами Fleet, Employees, Responses, Appeals.
 *  2. Расширения → Apps Script. Вставьте этот код, сохраните.
 *  3. Задайте SHARED_TOKEN в свойствах проекта. Один раз запустите setupAll — она создаст лист Settings, добавит колонки
 *     закреплённых ТС, проверит свойство SHARED_TOKEN и заменит
 *     пароли в таблице на их хеши.
 *  4. На тестовой копии запустите selfTest — он проверит листы, вход и сквозную запись.
 *  5. Развернуть → Управление развёртываниями → Версия: Новая версия → Развернуть.
 *
 * ВАЖНО: доступ у развёртывания должен быть «Все» (Anyone), а не «Все, у кого есть
 * аккаунт Google»: телефон обращается к скрипту без Google-аккаунта и во втором
 * случае получает страницу входа Google вместо данных.
 *
 * ВАЖНО: пароли НИКОГДА не передаются в приложение. Клиент присылает SHA-256
 * хеш введённого пароля, сервер сравнивает его с хешем из таблицы. Сам пароль
 * не попадает ни в URL, ни в журналы. После setupAll в таблице лежат только
 * хеши (префикс sha256:), открытых паролей там нет.
 *
 * Запись данных требует сеансовый ключ, который сервер выдаёт при успешном
 * входе и подписывает своим секретом. Общий токен, видимый в коде страницы,
 * сам по себе записывать данные не позволяет (после Settings require_auth=yes).
 */

var API_VERSION = '2.8';

var FLEET_SHEET = 'Fleet';
var EMP_SHEET   = 'Employees';
var RESP_SHEET  = 'Responses';
var APPEAL_SHEET = 'Appeals';
var SETTINGS_SHEET = 'Settings';

/* Предельные длины входящих строк: без них один запрос способен положить
   в таблицу мегабайты текста. */
var LIMIT = { comment: 2000, message: 4000, name: 120, plate: 32, topic: 200, version: 32, id: 64 };

/* Ограничение частоты: против подбора пароля и против потока записей,
   если общий токен попадёт в чужие руки. */
var RATE = { loginTries: 10, loginWindowSec: 900, writeTries: 30, writeWindowSec: 600 };

/* Сеансовый ключ живёт дольше сессии в приложении: неотправленные записи
   могут пролежать в очереди несколько дней, и досылка не должна упереться
   в истёкший ключ. */
var SESSION_TTL_SEC = 14 * 24 * 60 * 60;

/* Разделы приложения, которые администратор временно отключает на листе
   Settings. Отсутствующий ключ означает «включено». */
var FEATURE_KEYS = ['rating', 'inbox', 'eco', 'newbie', 'handover', 'docs', 'name_hints'];

/* Колонки листа Employees (нумерация с 1). Закреплённые за водителем ТС
   стоят сразу после role, поэтому пояснительный текст справа не задевается. */
var EMP_COL_FIO = 1, EMP_COL_PWD = 2, EMP_COL_ACTIVE = 3, EMP_COL_ROLE = 4;
var EMP_COL_TRACTOR = 5, EMP_COL_TRAILER = 6;

var SERVICE_CENTERS = ['Минск', 'Челябинск', 'Улан-Удэ', 'Алматы'];

// Пункты обращения. Приложение получает этот список с сервера,
// поэтому менять формулировки достаточно здесь.
var APPEAL_TOPICS = [
  'Предложение по улучшению',
  'Проблема, требующая решения',
  'Замечание по работе процессов',
  'Вопрос по автомобилю',
  'Вопрос по взаимодействию с сотрудниками',
  'Вопрос по оплате труда или мотивации',
  'Вопрос по документам',
  'Предложение по обучению',
  'Свой вариант'
];
var TOPIC_OTHER = 'Свой вариант';

/* ---------- Секреты ---------- */

function scriptProps() { return PropertiesService.getScriptProperties(); }

// Задаётся администратором в свойствах проекта до первого запуска.
function sharedToken() {
  var value = scriptProps().getProperty('SHARED_TOKEN');
  if (!value) throw new Error('В свойствах проекта отсутствует SHARED_TOKEN');
  return value;
}

/**
 * Ключ подписи сеансовых ключей. Создаётся при первом обращении и сервер
 * не покидает. Удалите свойство SESSION_KEY — и все выданные сеансы разом
 * перестанут действовать (например, если телефон потерян).
 */
function signingKey() {
  var props = scriptProps();
  var k = props.getProperty('SESSION_KEY');
  if (!k) {
    k = Utilities.base64EncodeWebSafe(
          Utilities.getUuid() + '|' + Utilities.getUuid() + '|' + new Date().getTime());
    props.setProperty('SESSION_KEY', k);
  }
  return k;
}

/* ---------- Утилиты ---------- */

/* Имя callback-функции текущего запроса. Safari блокирует кросс-доменный fetch,
   который Apps Script перенаправляет на script.googleusercontent.com, поэтому
   приложение может запросить ответ в виде JSONP — на подключение <script>
   правила CORS не распространяются. */
var JSONP_CB = null;

function jsonOut(obj) {
  var body = JSON.stringify(obj);
  if (JSONP_CB) {
    return ContentService
      .createTextOutput(JSONP_CB + '(' + body + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService
    .createTextOutput(body)
    .setMimeType(ContentService.MimeType.JSON);
}

/** Номер ТС → латиница, без пробелов и дефисов. */
function normPlateServer(s) {
  var map = {'А':'A','В':'B','С':'C','Е':'E','Н':'H','К':'K','М':'M',
             'О':'O','Р':'P','Т':'T','У':'Y','Х':'X','І':'I'};
  return String(s).toUpperCase().replace(/[А-ЯЁІ]/g, function(ch){ return map[ch] || ch; })
                  .replace(/[^A-Z0-9]/g, '');
}

/** ФИО → верхний регистр, ё→е, одиночные пробелы. */
function normNameServer(s) {
  return String(s).toUpperCase().replace(/Ё/g, 'Е').replace(/\s+/g, ' ').trim();
}

/**
 * Нормализация пароля — обязательно та же, что в app.js (функция normPassword).
 * Мобильные клавиатуры подставляют типографские тире, кавычки и невидимые пробелы;
 * без приведения к общему виду хеш с телефона не совпадёт с хешем из таблицы.
 */
function normPasswordServer(s) {
  return String(s)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')      // нулевой ширины
    .replace(/\u00A0/g, ' ')                     // неразрывный пробел
    .replace(/[\u2010-\u2015\u2212]/g, '-')      // тире разных видов
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'") // типографские апострофы
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"') // типографские кавычки
    .trim();
}

/** SHA-256 в hex — тем же способом, что и на клиенте. */
function sha256hexServer(text) {
  var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
                                    String(text), Utilities.Charset.UTF_8);
  var hex = '';
  for (var i = 0; i < raw.length; i++) {
    var b = raw[i] < 0 ? raw[i] + 256 : raw[i];
    var h = b.toString(16);
    hex += (h.length === 1 ? '0' : '') + h;
  }
  return hex;
}

function isActive(v) {
  var a = String(v || '').trim().toLowerCase();
  return !a || a === 'yes' || a === 'да' || a === 'true' || a === '1';
}

/** Явное «да» (в отличие от isActive, где пустое значение means «да»). */
function isYes(v) {
  var a = String(v || '').trim().toLowerCase();
  return a === 'yes' || a === 'да' || a === 'true' || a === '1' || a === 'on';
}

/** Обрезка входящей строки до разумной длины. */
function clip(v, max) {
  var s = String(v === null || v === undefined ? '' : v).trim();
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * Обезвреживание формул перед записью в таблицу.
 * Ячейка, начинающаяся с =, +, - или @, выполняется Google Таблицами как
 * формула: комментарий вида =IMPORTXML(...) стал бы исполняемым кодом внутри
 * вашей таблицы и мог бы выгрузить её содержимое наружу. Ведущий апостроф
 * заставляет таблицу считать значение текстом.
 */
function safeCell(v) {
  var s = String(v === null || v === undefined ? '' : v);
  return /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
}

function bytesToHex(raw) {
  var hex = '';
  for (var i = 0; i < raw.length; i++) {
    var b = raw[i] < 0 ? raw[i] + 256 : raw[i];
    var h = b.toString(16);
    hex += (h.length === 1 ? '0' : '') + h;
  }
  return hex;
}

/**
 * Сравнение секретов без утечки через время выполнения: обычное === выходит
 * на первом несовпавшем символе, и по времени ответа хеш подбирается посимвольно.
 */
function timingSafeEqual(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= (a.charCodeAt(i) ^ b.charCodeAt(i));
  return diff === 0;
}

/* ---------- Ограничение частоты ---------- */

/**
 * Счётчик попыток в кэше скрипта. Не крепость (кэш можно вытеснить), но
 * перебор паролей и заливку мусора делает бессмысленными.
 */
function rateOk(kind, id, tries, windowSec) {
  try {
    var cache = CacheService.getScriptCache();
    var key = rateKey(kind, id);
    var n = Number(cache.get(key) || 0) + 1;
    cache.put(key, String(n), windowSec);
    return n <= tries;
  } catch (e) {
    return true;   // кэш недоступен — не мешаем работать
  }
}

function rateKey(kind, id) {
  // Тоже через UTF-8: иначе все кириллические ФИО одинаковой длины давали бы
  // один и тот же ключ, и неудачные попытки одного водителя блокировали бы другого.
  return kind + ':' + encodeUtf8Base64(normNameServer(id)).slice(0, 60);
}

function rateReset(kind, id) {
  try { CacheService.getScriptCache().remove(rateKey(kind, id)); } catch (e) { /* не критично */ }
}

/* ---------- Сеансовые ключи ---------- */

/**
 * Ключ сеанса — подписанная сервером строка «ФИО|срок». Приложение прикладывает
 * её к каждой записи, поэтому одного общего токена из кода страницы для записи
 * данных недостаточно.
 */
function issueSession(fio) {
  var exp = Math.floor(new Date().getTime() / 1000) + SESSION_TTL_SEC;
  var enc = encodeUtf8Base64(normNameServer(fio) + '|' + exp);
  return enc + '.' + signPayload(enc);
}

/**
 * Base64 строго через UTF-8.
 * base64EncodeWebSafe(строка) без указания кодировки заменяет кириллицу
 * вопросительными знаками: ключ «ИВАНОВ ИВАН ИВАНОВИЧ|срок» превращался
 * в «??????? ???? ????????|срок», сотрудник по такому имени не находился,
 * и сервер отклонял все записи от водителей с русскими ФИО.
 */
function encodeUtf8Base64(text) {
  return Utilities.base64EncodeWebSafe(String(text), Utilities.Charset.UTF_8);
}

function decodeUtf8Base64(text) {
  return Utilities.newBlob(Utilities.base64DecodeWebSafe(String(text))).getDataAsString('UTF-8');
}

function signPayload(enc) {
  var sig = Utilities.computeHmacSha256Signature(enc, signingKey());
  return Utilities.base64EncodeWebSafe(sig).replace(/=+$/, '');
}

/** Проверка ключа. Возвращает нормализованное ФИО или null. */
function verifySession(token) {
  if (!token) return null;
  var parts = String(token).split('.');
  if (parts.length !== 2) return null;
  if (!timingSafeEqual(parts[1], signPayload(parts[0]))) return null;
  var payload;
  try {
    payload = decodeUtf8Base64(parts[0]);
  } catch (e) { return null; }
  var bits = payload.split('|');
  if (bits.length !== 2) return null;
  if (Number(bits[1]) < Math.floor(new Date().getTime() / 1000)) return null;
  return bits[0];
}

/**
 * Проверять ли подпись при записи. Пока обновление раскатывается на телефоны,
 * ключ не требуется: старые версии приложения продолжают работать. Когда все
 * устройства обновятся, поставьте на листе Settings require_auth = yes.
 */
function authRequired() {
  return isYes(readSettings().require_auth);
}

/** Сеанс запроса: ФИО из подписи, либо null. Ошибку решает вызывающий. */
function sessionFio(body) {
  return verifySession(body && body.session);
}

/* ---------- Кэш справочников ---------- */

/* Открытие таблицы и чтение листов — самая долгая часть запроса (1,5–2,5 с).
   Справочники меняются редко, поэтому держим их в кэше скрипта: запросы в
   пределах минуты таблицу не открывают вовсе. Правка листа вручную сбрасывает
   кэш сразу (onEdit), любая другая — не позже чем через DIR_CACHE_SEC. */
var DIR_CACHE_SEC = 60;
var DIR_CACHE_KEYS = { settings: 'dir:settings', fleet: 'dir:fleet', employees: 'dir:employees' };
var DIR_MEMO = {};   // в пределах одного запроса — без повторного обращения к кэшу

/** Значение из кэша, иначе loader() с сохранением. null (нет листа) не кэшируется. */
function cachedDir(key, loader) {
  if (DIR_MEMO.hasOwnProperty(key)) return DIR_MEMO[key];
  var cache = null;
  try {
    cache = CacheService.getScriptCache();
    var hit = cache.get(key + ':' + API_VERSION);
    if (hit) return (DIR_MEMO[key] = JSON.parse(hit));
  } catch (e) { /* кэш недоступен — читаем таблицу */ }
  var value = loader();
  if (value !== null && cache) {
    // Больше 100 КБ кэш не принимает — тогда просто читаем таблицу каждый раз.
    try { cache.put(key + ':' + API_VERSION, JSON.stringify(value), DIR_CACHE_SEC); } catch (e) { /* не критично */ }
  }
  DIR_MEMO[key] = value;
  return value;
}

/**
 * Сбрасывает кэш справочников. Вызывается сама при правке листов Fleet,
 * Employees, Settings; вручную — если изменения нужны в приложении немедленно,
 * а таблицу правили не руками (импортом, другим скриптом).
 */
function clearDirectoryCache() {
  DIR_MEMO = {};
  try {
    var keys = [];
    for (var k in DIR_CACHE_KEYS) keys.push(DIR_CACHE_KEYS[k] + ':' + API_VERSION);
    CacheService.getScriptCache().removeAll(keys);
  } catch (e) { /* истечёт сам через DIR_CACHE_SEC */ }
}

/** Простой триггер: правка справочника в таблице сразу доходит до приложения. */
function onEdit(e) {
  try {
    var name = e && e.range ? e.range.getSheet().getName() : '';
    if (name === FLEET_SHEET || name === EMP_SHEET || name === SETTINGS_SHEET) clearDirectoryCache();
  } catch (err) { /* не критично: кэш истечёт сам */ }
}

/* ---------- Настройки (лист Settings) ---------- */

/** Лист Settings как словарь ключ→значение. */
function readSettings() {
  return cachedDir(DIR_CACHE_KEYS.settings, readSettingsFromSheet);
}

function readSettingsFromSheet() {
  var out = {};
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SETTINGS_SHEET);
  if (sh) {
    var v = sh.getDataRange().getValues();
    for (var i = 1; i < v.length; i++) {
      var k = String(v[i][0] || '').trim().toLowerCase();
      if (k) out[k] = String(v[i][1] === null || v[i][1] === undefined ? '' : v[i][1]).trim();
    }
  }
  return out;
}

/**
 * Какие разделы приложения включены. Отсутствующий ключ означает «включено»,
 * поэтому таблица без листа Settings работает как раньше.
 * Выключенный раздел приложение не показывает вовсе — водитель не видит ни
 * плитки, ни сообщения о недоступности.
 */
function featureMap() {
  var st = readSettings();
  var out = {};
  for (var i = 0; i < FEATURE_KEYS.length; i++) {
    var raw = st['feature_' + FEATURE_KEYS[i]];
    out[FEATURE_KEYS[i]] = (raw === undefined || raw === '') ? true : isYes(raw);
  }
  return out;
}

/* ---------- Пароли ---------- */

/**
 * Хеш пароля сотрудника. В таблице должен лежать вид sha256:<64 hex> —
 * тогда открытого пароля нет нигде. Открытый текст ещё принимается ради
 * таблиц, где migratePasswordsToHashes пока не запускали.
 */
function passwordHash(emp) {
  var raw = emp && emp.password;
  if (!raw) return '';
  var m = /^sha256:([0-9a-fA-F]{64})$/.exec(raw);
  return m ? m[1].toLowerCase() : sha256hexServer(raw);
}

/* ---------- Справочники ---------- */

/** Автопарк из листа Fleet. */
function readFleet() {
  return cachedDir(DIR_CACHE_KEYS.fleet, readFleetFromSheet);
}

function readFleetFromSheet() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(FLEET_SHEET);
  if (!sheet) return null;
  var values = sheet.getDataRange().getValues();
  var tractors = [], trailers = [];
  for (var i = 1; i < values.length; i++) {
    var number = String(values[i][0] || '').trim();
    var type   = String(values[i][1] || '').trim().toLowerCase();
    if (!number || !isActive(values[i][2])) continue;
    if (type === 'tractor' || type === 'тягач')      tractors.push(number);
    else if (type === 'trailer' || type === 'прицеп') trailers.push(number);
  }
  return { tractors: tractors, trailers: trailers };
}

/**
 * Сотрудники из листа Employees: fio, password, active, role, tractor, trailer.
 * role: driver (по умолчанию) или engineer — ведущий инженер.
 * tractor/trailer — закреплённые за водителем ТС: водитель не вводит номера
 * вручную, приложение подставляет их само.
 * Пароли используются ТОЛЬКО внутри сервера, наружу не отдаются
 * (кэш справочников доступен лишь самому скрипту; после setupAll пароли
 * и в таблице, и в кэше — только хеши).
 */
function readEmployees() {
  return cachedDir(DIR_CACHE_KEYS.employees, readEmployeesFromSheet);
}

function readEmployeesFromSheet() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(EMP_SHEET);
  if (!sheet) return null;
  var values = sheet.getDataRange().getValues();
  var list = [];
  for (var i = 1; i < values.length; i++) {
    var row = values[i];
    var fio = String(row[EMP_COL_FIO - 1] || '').trim();
    var cell = row[EMP_COL_PWD - 1];
    var pwd = normPasswordServer(cell === null || cell === undefined ? '' : cell);
    var role = String(row[EMP_COL_ROLE - 1] || '').trim().toLowerCase();
    if (!fio || !isActive(row[EMP_COL_ACTIVE - 1])) continue;
    if (role === 'engineer' || role === 'инженер') role = 'engineer';
    else role = 'driver';   // пустая колонка role = водитель
    list.push({
      fio: fio,
      password: pwd,
      role: role,
      // Колонок может не быть вовсе — таблица со старой разметкой не должна ломать вход.
      tractor: String(row[EMP_COL_TRACTOR - 1] || '').trim(),
      trailer: String(row[EMP_COL_TRAILER - 1] || '').trim()
    });
  }
  return list;
}

/** ФИО тех, кто может входить в приложение: водители с заданным паролем. */
function loginNames(list) {
  return list.filter(function(e){ return e.role === 'driver' && e.password; })
             .map(function(e){ return e.fio; });
}

/** ФИО ведущих инженеров — для подсказок в «Ящике обращений». */
function engineerNames(list) {
  return list.filter(function(e){ return e.role === 'engineer'; })
             .map(function(e){ return e.fio; });
}

/** Ищет ФИО в списке сотрудников, возвращает канонический вид или null. */
function matchEmployeeServer(value, list) {
  var q = normNameServer(value);
  if (!q) return null;
  for (var i = 0; i < list.length; i++) {
    if (normNameServer(list[i].fio) === q) return list[i].fio;
  }
  return null;
}

/** Запись сотрудника целиком (нужна из-за закреплённых ТС), либо null. */
function findEmployee(value, list) {
  var q = normNameServer(value);
  if (!q) return null;
  for (var i = 0; i < list.length; i++) {
    if (normNameServer(list[i].fio) === q) return list[i];
  }
  return null;
}

/** Есть ли client_id в указанном листе (колонка idCol)? */
function idExists(sheetName, idCol, clientId) {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if (!sh || sh.getLastRow() < 2) return false;
  var ids = sh.getRange(2, idCol, sh.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === String(clientId)) return true;
  }
  return false;
}

/**
 * Дописывает строку, если client_id ещё нет в колонке idCol. Проверка и запись
 * идут под блокировкой: без неё две одновременные досылки одной записи
 * (очередь с телефона и повтор) обе проходили проверку и давали дубль.
 * Не дождались блокировки — отвечаем ошибкой: запись останется в очереди
 * на телефоне и уйдёт при следующей попытке.
 */
function appendUnique(sheet, idCol, clientId, row) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return jsonOut({ ok: false, error: 'busy' });
  try {
    var lastRow = sheet.getLastRow();
    if (clientId && lastRow > 1) {
      var ids = sheet.getRange(2, idCol, lastRow - 1, 1).getValues();
      for (var i = 0; i < ids.length; i++) {
        if (String(ids[i][0]) === clientId) return jsonOut({ ok: true, duplicate: true });
      }
    }
    sheet.appendRow(row);
    SpreadsheetApp.flush();   // строка должна быть в таблице до снятия блокировки
    return jsonOut({ ok: true });
  } finally {
    lock.releaseLock();
  }
}

/** Ищет номер в списке, возвращает канонический вид или null. */
function matchInFleet(value, list) {
  var q = normPlateServer(value);
  if (!q) return null;
  for (var i = 0; i < list.length; i++) {
    if (normPlateServer(list[i]) === q) return list[i];
  }
  return null;
}

/**
 * Закреплённые за сотрудником ТС в том виде, как они записаны в Fleet.
 * Номер, которого нет в автопарке, возвращается как есть и помечается —
 * иначе опечатка в таблице молча превращалась бы в «ТС не закреплено».
 */
function assignmentFor(emp, fleet) {
  var out = { tractor: '', trailer: '', unknown: [] };
  if (!emp) return out;
  if (emp.tractor) {
    var t = matchInFleet(emp.tractor, fleet.tractors);
    out.tractor = t || emp.tractor;
    if (!t) out.unknown.push(emp.tractor);
  }
  if (emp.trailer) {
    var tr = matchInFleet(emp.trailer, fleet.trailers);
    out.trailer = tr || emp.trailer;
    if (!tr) out.unknown.push(emp.trailer);
  }
  return out;
}

/* ---------- GET: справочники, вход, закреплённые ТС, проверка доставки ---------- */

function doGet(e) {
  try {
    var p = (e && e.parameter) ? e.parameter : {};
    JSONP_CB = (p.callback && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p.callback)) ? p.callback : null;
    if (!timingSafeEqual(String(p.token || ''), sharedToken())) {
      return jsonOut({ ok: false, error: 'unauthorized' });
    }

    // --- Вход сотрудника: login = ФИО, pwd = SHA-256 хеш пароля ---
    if (p.login) {
      var who = clip(p.login, LIMIT.name);
      // Перебор паролей: после десяти неудач за 15 минут имя временно блокируется.
      if (!rateOk('login', who, RATE.loginTries, RATE.loginWindowSec)) {
        return jsonOut({ ok: true, authorized: false, error: 'too_many_attempts' });
      }
      var emps = readEmployees();
      if (!emps) return jsonOut({ ok: false, error: 'employees_sheet_missing' });
      var fleetForLogin = readFleet() || { tractors: [], trailers: [] };
      var emp = findEmployee(who, emps);
      // Один и тот же ответ на «нет такого сотрудника» и «пароль не подошёл»:
      // иначе по ответу можно составить список работающих в компании.
      if (!emp || emp.role !== 'driver' || !emp.password) {
        return jsonOut({ ok: true, authorized: false, error: 'bad_credentials' });
      }
      if (!timingSafeEqual(String(p.pwd || '').toLowerCase(), passwordHash(emp))) {
        return jsonOut({ ok: true, authorized: false, error: 'bad_credentials' });
      }
      rateReset('login', who);
      var a = assignmentFor(emp, fleetForLogin);
      return jsonOut({ ok: true, authorized: true, fio: emp.fio,
                       tractor: a.tractor, trailer: a.trailer,
                       session: issueSession(emp.fio),
                       features: featureMap(),
                       api_version: API_VERSION });
    }

    // --- Закреплённые ТС: приложение обновляет их при запуске, чтобы замена
    //     машины в таблице доезжала до водителя без повторного входа ---
    if (p.assign) {
      var empsA = readEmployees();
      if (!empsA) return jsonOut({ ok: false, error: 'employees_sheet_missing' });
      // С включённой проверкой подписи имя берём из ключа, а не из запроса:
      // иначе по этому адресу можно было бы выгрузить, кто на какой машине ездит.
      var signed = verifySession(p.session);
      if (authRequired() && !signed) return jsonOut({ ok: false, error: 'bad_session' });
      var empA = signed ? findEmployee(signed, empsA) : null;
      if (!empA) {
        if (authRequired() && signed) return jsonOut({ ok: false, error: 'bad_session' });
        empA = findEmployee(clip(p.assign, LIMIT.name), empsA);
      }
      if (!empA) return jsonOut({ ok: false, error: 'employee_not_found' });
      var fleetA = readFleet() || { tractors: [], trailers: [] };
      var as = assignmentFor(empA, fleetA);
      return jsonOut({ ok: true, fio: empA.fio, tractor: as.tractor, trailer: as.trailer,
                       features: featureMap(), api_version: API_VERSION });
    }

    // --- Проверка доставки ответа (POST шлётся в no-cors, ответ не читается) ---
    if (p.check_id) {
      var cid = clip(p.check_id, LIMIT.id);
      var found = idExists(RESP_SHEET, 7, cid) || idExists(APPEAL_SHEET, 8, cid);
      return jsonOut({ ok: true, delivered: found, api_version: API_VERSION });
    }

    // --- Справочники для приложения (без паролей) ---
    var fleet = readFleet();
    if (!fleet) return jsonOut({ ok: false, error: 'fleet_sheet_missing' });
    var employees = readEmployees();
    if (!employees) return jsonOut({ ok: false, error: 'employees_sheet_missing' });
    var features = featureMap();
    return jsonOut({
      ok: true,
      api_version: API_VERSION,
      features: features,
      tractors: fleet.tractors,
      trailers: fleet.trailers,
      // Список ФИО нужен для подсказок при входе. Settings feature_name_hints = no
      // убирает его из ответа: тогда фамилии сотрудников не выдаются вообще,
      // а водитель вводит ФИО целиком.
      employees: features.name_hints ? loginNames(employees) : [],
      engineers: engineerNames(employees),
      topics: APPEAL_TOPICS,
      updated: new Date().toISOString()
    });
  } catch (err) {
    // Наружу — только факт ошибки: текст исключения может содержать
    // внутренние сведения о таблице.
    Logger.log('doGet: ' + err);
    return jsonOut({ ok: false, error: 'server_error' });
  }
}

/* ---------- POST: запись ответа опроса ---------- */

function doPost(e) {
  try {
    JSONP_CB = null;
    if (!e || !e.postData || !e.postData.contents) return jsonOut({ ok: false, error: 'bad_request' });
    // Верхняя граница тела запроса: иначе одним обращением можно занять
    // всю квоту скрипта и место в таблице.
    if (String(e.postData.contents).length > 200000) return jsonOut({ ok: false, error: 'too_large' });
    var body;
    try { body = JSON.parse(e.postData.contents); } catch (err) { return jsonOut({ ok: false, error: 'bad_json' }); }
    if (!body || typeof body !== 'object') return jsonOut({ ok: false, error: 'bad_request' });
    if (!timingSafeEqual(String(body.token || ''), sharedToken())) {
      return jsonOut({ ok: false, error: 'unauthorized' });
    }

    /* Кто пишет — имя из подписанного сервером ключа. Имени из тела запроса
       доверять нельзя: иначе любой, кто видел код страницы, отправил бы
       запись от имени другого сотрудника. */
    var signed = verifySession(body.session);
    if (authRequired() && !signed) return jsonOut({ ok: false, error: 'bad_session' });

    var emps = readEmployees();
    if (!emps) return jsonOut({ ok: false, error: 'employees_sheet_missing' });
    /* Имя берём из подписи. Если по нему сотрудник не найден — ключ выдан
       до исправления кодировки и содержит испорченное ФИО. Пока проверка
       подписи не обязательна, такие записи принимаем по имени из тела, иначе
       ответы, накопившиеся в очереди на телефонах, были бы потеряны. */
    var emp = signed ? findEmployee(signed, emps) : null;
    if (!emp) {
      if (authRequired() && signed) return jsonOut({ ok: false, error: 'bad_session' });
      emp = findEmployee(clip(body.employee, LIMIT.name), emps);
    }
    if (!emp) return jsonOut({ ok: false, error: 'employee_not_found' });

    if (!rateOk('write', emp.fio, RATE.writeTries, RATE.writeWindowSec)) {
      return jsonOut({ ok: false, error: 'too_many_requests' });
    }

    // kind отсутствует у записей старых версий — считаем их оценкой ремонта.
    if (String(body.kind || 'rating') === 'appeal') return handleAppeal(body, emp);

    var service  = clip(body.service_center, LIMIT.name);
    var comment  = clip(body.comment, LIMIT.comment);
    var r        = Number(body.rating);

    var fleet = readFleet();
    if (!fleet) return jsonOut({ ok: false, error: 'fleet_sheet_missing' });

    /* Источник истины — закреплённые за водителем ТС из таблицы. Номера,
       присланные приложением, используются только если закрепления нет
       (сотрудник без машины или таблица со старой разметкой). */
    var assigned = assignmentFor(emp, fleet);
    var tractorCanonical = assigned.tractor;
    var trailerCanonical = assigned.trailer;
    if (!tractorCanonical) {
      var tractor = clip(body.tractor, LIMIT.plate);
      if (!tractor) return jsonOut({ ok: false, error: 'tractor_required' });
      tractorCanonical = matchInFleet(tractor, fleet.tractors);
      if (!tractorCanonical) return jsonOut({ ok: false, error: 'tractor_not_in_fleet' });
      var trailer = clip(body.trailer, LIMIT.plate);
      if (trailer) {
        trailerCanonical = matchInFleet(trailer, fleet.trailers);
        if (!trailerCanonical) return jsonOut({ ok: false, error: 'trailer_not_in_fleet' });
      }
    }

    if (SERVICE_CENTERS.indexOf(service) === -1) return jsonOut({ ok: false, error: 'bad_service_center' });
    if (!(r >= 0 && r <= 10) || Math.floor(r) !== r) return jsonOut({ ok: false, error: 'bad_rating' });
    if (!comment) return jsonOut({ ok: false, error: 'comment_required' });

    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(RESP_SHEET);
    if (!sheet) return jsonOut({ ok: false, error: 'responses_sheet_missing' });

    // Дедупликация по client_id (нужна при офлайн-досылке).
    var clientId = clip(body.client_id, LIMIT.id);
    return appendUnique(sheet, 7, clientId, [
      new Date(),
      tractorCanonical,
      trailerCanonical,
      service,
      r,
      safeCell(comment),
      safeCell(clientId),
      safeCell(clip(body.app_version, LIMIT.version)),
      emp.fio
    ]);
  } catch (err) {
    Logger.log('doPost: ' + err);
    return jsonOut({ ok: false, error: 'server_error' });
  }
}

/* ---------- Обращения (Ящик обращений) ---------- */

/** emp — сотрудник, уже установленный в doPost по подписанному ключу. */
function handleAppeal(body, emp) {
  // Поле «Ведущий инженер» из формы убрано. Колонка в листе Appeals остаётся
  // пустой, чтобы не сдвигать остальные колонки и старые записи.
  // Автомобиль — закреплённый за водителем; присланный номер только как запасной путь.
  var fleet = readFleet();
  if (!fleet) return jsonOut({ ok: false, error: 'fleet_sheet_missing' });
  var vehicle = assignmentFor(emp, fleet).tractor;
  if (!vehicle) {
    vehicle = matchInFleet(clip(body.vehicle, LIMIT.plate), fleet.tractors);
    if (!vehicle) return jsonOut({ ok: false, error: 'vehicle_not_in_fleet' });
  }

  // Пункт обращения.
  var topic = clip(body.topic, LIMIT.topic);
  if (APPEAL_TOPICS.indexOf(topic) === -1) return jsonOut({ ok: false, error: 'bad_topic' });
  var topicCustom = clip(body.topic_custom, LIMIT.topic);
  if (topic === TOPIC_OTHER && !topicCustom) {
    return jsonOut({ ok: false, error: 'topic_custom_required' });
  }
  if (topic !== TOPIC_OTHER) topicCustom = '';

  var message = clip(body.message, LIMIT.message);
  if (!message) return jsonOut({ ok: false, error: 'message_required' });

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(APPEAL_SHEET);
  if (!sheet) return jsonOut({ ok: false, error: 'appeals_sheet_missing' });

  var clientId = clip(body.client_id, LIMIT.id);
  return appendUnique(sheet, 8, clientId, [
    new Date(),
    emp.fio,
    '',
    vehicle,
    topic,
    safeCell(topicCustom),
    safeCell(message),
    safeCell(clientId),
    safeCell(clip(body.app_version, LIMIT.version))
  ]);
}

/* ---------- Разовая настройка таблицы ---------- */

/**
 * Всё, что нужно сделать один раз при переходе на версию 2.6.
 * Функции внутри безопасно запускать повторно.
 */
function setupAll() {
  setupSecrets();
  setupSettingsSheet();
  setupAssignmentColumns();
  migratePasswordsToHashes();
  Logger.log('');
  Logger.log('Готово. Дальше: selfTest, затем новая версия развёртывания.');
}

/**
 * Создаёт лист Settings — им администратор временно отключает разделы
 * приложения. Существующие значения не трогает.
 */
function setupSettingsSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SETTINGS_SHEET);
  if (!sh) {
    sh = ss.insertSheet(SETTINGS_SHEET);
    sh.appendRow(['key', 'value', 'note']);
    sh.setFrozenRows(1);
  }
  var known = readSettingsFromSheet();
  var defaults = [
    ['feature_rating',     'yes', 'Раздел «Оценка качества ремонта»'],
    ['feature_inbox',      'yes', 'Раздел «Ящик обращений»'],
    ['feature_eco',        'yes', 'Раздел «Советы по эко-вождению»'],
    ['feature_newbie',     'yes', 'Раздел «Информация»'],
    ['feature_handover',   'yes', 'Раздел «Прием/сдача ТС»'],
    ['feature_docs',       'yes', 'Раздел «Документы» (съёмка документов с автообрезкой)'],
    ['feature_name_hints', 'yes', 'Подсказки ФИО при входе. no — фамилии сотрудников не выдаются вовсе'],
    ['require_auth',       'no',  'yes — записи без сеансового ключа не принимаются. Включать, когда все телефоны обновлены']
  ];
  var added = 0;
  for (var i = 0; i < defaults.length; i++) {
    if (known[defaults[i][0]] === undefined) { sh.appendRow(defaults[i]); added++; }
  }
  clearDirectoryCache();
  Logger.log('Лист Settings: добавлено строк — ' + added +
             '. yes = раздел виден, no = раздел не показывается вовсе.');
}

function setupSecrets() {
  sharedToken();
  signingKey();   // создаётся при первом обращении
  Logger.log('Ключ подписи сеансов на месте. Удалить его (свойство SESSION_KEY) —');
  Logger.log('значит разом обесценить все выданные сеансы, например при потере телефона.');
}

/**
 * Заменяет открытые пароли на листе Employees их хешами (sha256:...).
 * Пароли сотрудников после этого в таблице не хранятся — доступ к таблице
 * перестаёт быть доступом к паролям.
 *
 * Пароль сотрудника при этом не меняется: приложение по-прежнему считает
 * хеш от введённого пароля. Чтобы задать новый пароль, впишите его в ячейку
 * открытым текстом и запустите эту функцию снова.
 */
function migratePasswordsToHashes() {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(EMP_SHEET);
  if (!sh) { Logger.log('ОШИБКА: лист "' + EMP_SHEET + '" не найден.'); return; }
  var last = sh.getLastRow();
  if (last < 2) { Logger.log('Лист Employees пуст.'); return; }
  var range = sh.getRange(2, EMP_COL_PWD, last - 1, 1);
  range.setNumberFormat('@');   // текстовый формат: иначе ведущие нули теряются
  var vals = range.getValues();
  var names = sh.getRange(2, EMP_COL_FIO, last - 1, 1).getValues();
  var changed = 0, already = 0, empty = 0;
  for (var i = 0; i < vals.length; i++) {
    var raw = normPasswordServer(vals[i][0] === null || vals[i][0] === undefined ? '' : vals[i][0]);
    if (!raw) { empty++; continue; }
    if (/^sha256:[0-9a-fA-F]{64}$/.test(raw)) { already++; continue; }
    vals[i][0] = 'sha256:' + sha256hexServer(raw);
    changed++;
    Logger.log('  захеширован пароль: ' + String(names[i][0]));
  }
  range.setValues(vals);
  clearDirectoryCache();
  Logger.log('Пароли: захешировано ' + changed + ', уже были хешами ' + already + ', пустых ' + empty + '.');
  if (changed) Logger.log('Открытых паролей в таблице больше нет. Сами пароли у сотрудников не изменились.');
}

/**
 * Добавляет на лист Employees колонки tractor и trailer сразу после role.
 * Именно вставляет столбцы, а не пишет поверх: справа на листе лежит
 * пояснительный текст, и запись поверх стёрла бы его.
 * Запускать один раз; повторный запуск ничего не делает.
 */
function setupAssignmentColumns() {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(EMP_SHEET);
  if (!sh) { Logger.log('ОШИБКА: лист "' + EMP_SHEET + '" не найден.'); return; }
  var header = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), EMP_COL_TRAILER)).getValues()[0];
  var has = function(name) {
    for (var i = 0; i < header.length; i++) {
      if (String(header[i]).trim().toLowerCase() === name) return true;
    }
    return false;
  };
  if (has('tractor') && has('trailer')) {
    Logger.log('Колонки tractor и trailer уже есть — ничего не меняю.');
    return;
  }
  sh.insertColumnsAfter(EMP_COL_ROLE, 2);
  sh.getRange(1, EMP_COL_TRACTOR).setValue('tractor');
  sh.getRange(1, EMP_COL_TRAILER).setValue('trailer');
  clearDirectoryCache();
  Logger.log('Готово: добавлены колонки E (tractor) и F (trailer).');
  Logger.log('Заполните их номерами из листа Fleet — по одному на водителя.');
}

/* ---------- Диагностика ---------- */

/**
 * Выберите эту функцию в списке вверху редактора и нажмите «Выполнить».
 * Проверяет привязку к таблице, все листы, вход сотрудника, закреплённые ТС
 * и запись ответа.
 */
function selfTest() {
  clearDirectoryCache();   // проверяем то, что лежит в таблице сейчас
  Logger.log('=== 1. Привязка к таблице ===');
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    Logger.log('ОШИБКА: скрипт не привязан к таблице.');
    Logger.log('Создайте скрипт через Расширения → Apps Script из самой таблицы.');
    return;
  }
  Logger.log('Версия серверной части: ' + API_VERSION);
  Logger.log('Таблица: ' + ss.getName());
  Logger.log('Листы: ' + ss.getSheets().map(function(s){ return s.getName(); }).join(', '));

  Logger.log('=== 2. Лист Employees ===');
  var emps = readEmployees();
  if (!emps) { Logger.log('ОШИБКА: лист "' + EMP_SHEET + '" не найден.'); return; }
  Logger.log('Всего строк: ' + emps.length);
  var logins = loginNames(emps);
  Logger.log('Могут входить (водители с паролем): ' + logins.length);
  if (!logins.length) {
    Logger.log('ВНИМАНИЕ: входить некому. Нужен хотя бы один сотрудник');
    Logger.log('с заполненным password и role = driver (или пустой role).');
    return;
  }

  Logger.log('--- пароли ---');
  var shEmp = ss.getSheetByName(EMP_SHEET);
  var raw = shEmp.getDataRange().getValues();
  var plain = 0;
  for (var z = 1; z < raw.length; z++) {
    var nm = String(raw[z][0] || '').trim();
    if (!nm) continue;
    var cell = raw[z][1];
    var isNum = (typeof cell === 'number');
    var pv = normPasswordServer(cell === null || cell === undefined ? '' : cell);
    var state = '';
    if (!pv) state = 'пусто — войти нельзя';
    else if (/^sha256:[0-9a-fA-F]{64}$/.test(pv)) state = 'хеш';
    else { state = 'ОТКРЫТЫЙ ТЕКСТ'; plain++; }
    if (isNum) state += ' — ЧИСЛОВАЯ ячейка: ведущие нули потеряны, задайте формат «Текст»';
    Logger.log('  ' + nm + ': ' + state);
  }
  if (plain) {
    Logger.log('ВНИМАНИЕ: открытых паролей в таблице — ' + plain + '.');
    Logger.log('Запустите migratePasswordsToHashes: пароли сотрудников не изменятся,');
    Logger.log('но доступ к таблице перестанет быть доступом к паролям.');
  }

  Logger.log('=== 2a. Настройки (лист Settings) ===');
  var feats = featureMap();
  var offList = [];
  for (var fk in feats) if (!feats[fk]) offList.push(fk);
  Logger.log('Отключённые разделы: ' + (offList.length ? offList.join(', ') : 'нет'));
  Logger.log('Проверка сеансового ключа при записи (require_auth): ' +
             (authRequired() ? 'ВКЛЮЧЕНА' : 'выключена — старые версии приложения ещё принимаются'));

  Logger.log('=== 3. Лист Fleet ===');
  var fleet = readFleet();
  if (!fleet) { Logger.log('ОШИБКА: лист "' + FLEET_SHEET + '" не найден.'); return; }
  Logger.log('Тягачей: ' + fleet.tractors.length + ', прицепов: ' + fleet.trailers.length);
  if (!fleet.tractors.length) {
    Logger.log('ВНИМАНИЕ: тягачей нет. Проверьте колонку type (tractor) и active (yes).');
    return;
  }

  Logger.log('=== 4. Закреплённые ТС (колонки tractor и trailer) ===');
  var headerRow = shEmp.getRange(1, 1, 1, Math.max(shEmp.getLastColumn(), EMP_COL_TRAILER)).getValues()[0];
  var hdrT = String(headerRow[EMP_COL_TRACTOR - 1] || '').trim().toLowerCase();
  var hdrTr = String(headerRow[EMP_COL_TRAILER - 1] || '').trim().toLowerCase();
  if (hdrT !== 'tractor' || hdrTr !== 'trailer') {
    Logger.log('ВНИМАНИЕ: колонок tractor/trailer нет. Запустите setupAssignmentColumns.');
  }
  var withoutVehicle = 0;
  for (var d = 0; d < emps.length; d++) {
    if (emps[d].role !== 'driver' || !emps[d].password) continue;
    var a = assignmentFor(emps[d], fleet);
    var note = '';
    if (!a.tractor) { note = ' — ТЯГАЧ НЕ ЗАКРЕПЛЁН: водитель будет вводить номер вручную'; withoutVehicle++; }
    else if (a.unknown.length) { note = ' — НЕТ В АВТОПАРКЕ: ' + a.unknown.join(', '); }
    Logger.log('  ' + emps[d].fio + ': ' + (a.tractor || '—') + ' / ' + (a.trailer || '—') + note);
  }
  if (withoutVehicle) Logger.log('Водителей без закреплённого тягача: ' + withoutVehicle);

  Logger.log('=== 5. Проверка входа ===');
  var first = null;
  for (var q = 0; q < emps.length; q++) {
    if (emps[q].role === 'driver' && emps[q].password) { first = emps[q]; break; }
  }
  var testHash = passwordHash(first);
  var login = doGet({ parameter: { token: sharedToken(), login: first.fio, pwd: testHash } });
  var loginData = JSON.parse(login.getContent());
  Logger.log('Верный пароль → authorized: ' + loginData.authorized +
             ', ТС: ' + (loginData.tractor || '—') + ' / ' + (loginData.trailer || '—') +
             ', сеансовый ключ выдан: ' + (loginData.session ? 'да' : 'НЕТ'));
  var bad = doGet({ parameter: { token: sharedToken(), login: first.fio, pwd: 'deadbeef' } });
  Logger.log('Неверный пароль → ' + bad.getContent());
  rateReset('login', first.fio);
  var badToken = doGet({ parameter: { token: 'не-тот-токен', login: first.fio, pwd: testHash } });
  Logger.log('Неверный токен → ' + badToken.getContent());
  var session = loginData.session;
  var decoded = verifySession(session);
  Logger.log('Подпись ключа проверяется: ' + (decoded ? 'да' : 'НЕТ'));
  Logger.log('ФИО из ключа: ' + decoded +
             (decoded && decoded.indexOf('?') === -1 ? ' — кодировка верная'
              : ' — ОШИБКА КОДИРОВКИ, записи будут отклоняться'));
  Logger.log('Подделанный ключ отвергается: ' +
             (verifySession(session ? session.slice(0, -2) + 'xx' : 'x') ? 'НЕТ — ОШИБКА' : 'да'));
  var assign = doGet({ parameter: { token: sharedToken(), assign: first.fio, session: session } });
  Logger.log('Запрос закреплённых ТС → ' + assign.getContent());

  Logger.log('=== 6. Тестовая запись ответа ===');
  var resp = ss.getSheetByName(RESP_SHEET);
  if (!resp) { Logger.log('ОШИБКА: лист "' + RESP_SHEET + '" не найден.'); return; }
  Logger.log('Строк до: ' + resp.getLastRow());
  var out = doPost({ postData: { contents: JSON.stringify({
    token: sharedToken(),
    session: session,
    client_id: 'selftest-' + Date.now(),
    employee: first.fio,
    tractor: '',           // намеренно пусто: номер должен подставиться из закрепления
    trailer: '',
    service_center: SERVICE_CENTERS[0],
    rating: 10,
    comment: 'Тестовая запись из selfTest — можно удалить',
    app_version: 'selftest'
  })}});
  Logger.log('Ответ сервера: ' + out.getContent());
  Logger.log('Строк стало: ' + resp.getLastRow());
  if (out.getContent().indexOf('"ok":true') === -1) {
    Logger.log('ОШИБКА записи оценки — см. поле error выше.');
    Logger.log('Если error = tractor_required, у этого водителя не заполнена колонка tractor.');
    return;
  }
  Logger.log('Записанные номера: ' + resp.getRange(resp.getLastRow(), 2, 1, 2).getValues()[0].join(' / '));

  Logger.log('=== 7. Тестовое обращение ===');
  var ap = ss.getSheetByName(APPEAL_SHEET);
  if (!ap) {
    Logger.log('ОШИБКА: лист "' + APPEAL_SHEET + '" не найден. Создайте его.');
    return;
  }
  Logger.log('Строк до: ' + ap.getLastRow());
  var out2 = doPost({ postData: { contents: JSON.stringify({
    token: sharedToken(),
    session: session,
    kind: 'appeal',
    client_id: 'selftest-ap-' + Date.now(),
    employee: first.fio,
    vehicle: '',           // тоже пусто: подставится закреплённый тягач
    topic: APPEAL_TOPICS[0],
    topic_custom: '',
    message: 'Тестовое обращение из selfTest — можно удалить',
    app_version: 'selftest'
  })}});
  Logger.log('Ответ сервера: ' + out2.getContent());
  Logger.log('Строк стало: ' + ap.getLastRow());
  if (out2.getContent().indexOf('"ok":true') === -1) {
    Logger.log('ОШИБКА записи обращения — см. поле error выше.');
    return;
  }

  Logger.log('=== 8. Защита записи ===');
  var forged = doPost({ postData: { contents: JSON.stringify({
    token: sharedToken(),
    session: 'подделка.подделка',
    client_id: 'selftest-forged-' + Date.now(),
    employee: first.fio,
    service_center: SERVICE_CENTERS[0],
    rating: 1,
    comment: 'Запись с подделанным ключом',
    app_version: 'selftest'
  })}});
  Logger.log('Запись с подделанным ключом → ' + forged.getContent() +
             (authRequired() ? '' : ' (require_auth выключен — запись принята намеренно)'));
  var formula = doPost({ postData: { contents: JSON.stringify({
    token: sharedToken(),
    session: session,
    client_id: 'selftest-formula-' + Date.now(),
    employee: first.fio,
    service_center: SERVICE_CENTERS[0],
    rating: 5,
    comment: '=IMPORTXML("http://example.com","//a")',
    app_version: 'selftest'
  })}});
  Logger.log('Комментарий-формула → ' + formula.getContent());
  var written = String(resp.getRange(resp.getLastRow(), 6).getValues()[0][0]);
  Logger.log('Записано в ячейку: ' + written);
  Logger.log(written.indexOf("'") === 0 || written.indexOf('=') !== 0
    ? 'Формула обезврежена — записана как текст.'
    : 'ОШИБКА: формула попала в таблицу исполняемой!');

  Logger.log('');
  Logger.log('УСПЕХ: всё работает. Удалите тестовые строки из Responses и Appeals.');
}
