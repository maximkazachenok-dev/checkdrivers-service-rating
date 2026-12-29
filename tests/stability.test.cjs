const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = name => fs.readFileSync(name, 'utf8');
function app() {
  const alerts = [], notes = [], sent = [], removed = [], rows = [];
  const ctx = vm.createContext({
    alerts, notes, sent, removed, rows, console, navigator: { onLine: true },
    window: { alert: m => alerts.push(m), addEventListener() {} },
    document: { addEventListener() {}, querySelector: () => ({}) }
  });
  vm.runInContext(source('app.js') + `
    state.session = {fio:'A', key:'key-A'};
    globalThis.current = state.session;
    idbAll = async () => rows;
    idbPut = async (store, row) => { if (store === 'queue') rows.push(row); };
    idbDel = async (_, id) => removed.push(id);
    sendPayload = async item => sent.push(item);
    showThanks = (...args) => notes.push(args);
  `, ctx);
  ctx.button = {dataset:{}, disabled:true};
  ctx.item = {client_id:'id', employee:'A', session:'key-A'};
  return ctx;
}
for (const kind of ['rating','appeal']) {
  test(kind + ' — при двух сбоях форма доступна, повтор сохраняет id', async () => {
    const c = app();
    c.item.kind = kind;
    c.idbPut = async () => { throw Error('quota'); };
    c.sendPayload = async item => { c.sent.push(item.client_id); throw Error('timeout'); };
    await c.submitRecord(c.item,c.button);
    assert.equal(c.button.disabled,false);
    assert.equal(c.alerts.length,1);
    assert.equal(c.notes.length,0);
    await c.submitRecord({...c.item,client_id:'other'},c.button);
    assert.deepEqual(c.sent,['id','id']);
  });
}
test('офлайн сохраняем в очереди до подтверждения', async () => {
  const c = app();
  c.navigator.onLine = false;
  await c.submitRecord(c.item,c.button);
  assert.match(c.notes[0][0],/сохранён/);
  assert.equal(c.rows.length,1);
  assert.equal(c.sent.length,0);
  c.navigator.onLine = true;
  await c.flushQueue();
  assert.deepEqual(c.removed,['id']);
});
test('при отказе хранилища доступна прямая доставка', async () => {
  const c = app();
  c.idbPut = async () => {throw Error('quota');};
  await c.submitRecord(c.item,c.button);
  assert.match(c.notes[0][0],/Спасибо/);
  assert.equal(c.sent.length,1);
});
test('документы только текущего сотрудника, без входа список пуст', async () => {
  const c = app();
  c.rows.push({employee:'A'},{employee:'B'},{});
  assert.deepEqual(await c.docPages(),[c.rows[0]]);
  vm.runInContext('state.session = null',c);
  assert.equal((await c.docPages()).length,0);
});
test('при смене водителя чужой ключ не подставляется', async () => {
  const c = app();
  c.rows.push({employee:'B'}, {employee:'A',session:'old',client_id:'1'});
  await c.drainQueue(c.current);
  assert.equal(c.sent.length,1);
  assert.equal(c.sent[0].session,'key-A');
  assert.equal(c.rows[0].session,undefined);
});
test('нет подтверждения — запись остаётся', async () => {
  const c = app();
  c.rows.push(c.item);
  c.sendPayload = async () => { throw Error('not_delivered'); };
  assert.equal(await c.drainQueue(c.current),1);
  assert.equal(c.removed.length,0);
});
test('одновременные повторы объединяются', async () => {
  const c = app();
  await Promise.all([c.deliver(c.item),c.deliver(c.item)]);
  assert.equal(c.sent.length,1);
});
test('обновление сохраняет базу и при ошибке не перезагружает экран', async () => {
  const c = app();
  let reloads = 0;
  c.location = {reload(){reloads++;}};
  c.Request = class {};
  c.caches = {open: async () => ({addAll:async () => {throw Error('offline');}})};
  await c.hardReset();
  assert.equal(reloads,0);
  c.caches.open = async () => ({addAll:async () => {}});
  await c.diagReset().catch(e => {throw e;});
  assert.equal(reloads,1);
  assert.doesNotMatch(source('app.js'),/deleteDatabase/);
});
test('фоновая доставка работает без открытых окон', async () => {
  const handlers = {}, removed = [];
  const c = vm.createContext({removed, self:{addEventListener:(k,fn)=>handlers[k]=fn,clients:{matchAll:async()=>[]}}});
  c.importScripts = path => vm.runInContext(source(path),c);
  vm.runInContext(source('sw.js'),c);
  vm.runInContext(`
    idbGet = async () => '';
    idbAll = async () => [{employee:'A',session:'key',client_id:'1'},{employee:'B',client_id:'2'}];
    idbDel = async (_,id) => removed.push(id);
    idbPut = async () => {};
    sendPayload = async () => {};
  `,c);
  let work;
  handlers.sync({tag:'primum-flush',waitUntil:p=>work=p});
  await work;
  assert.deepEqual(removed,['1']);
});
test('Code.gs требует настройку и исключает повтор client_id', () => {
  const rows = [], lock = {tryLock:()=>true,releaseLock(){}};
  const sheet = {getLastRow:()=>1+rows.length,appendRow:r=>rows.push(r),getRange:()=>({getValues:()=>rows})};
  const c = vm.createContext({LockService:{getScriptLock:()=>lock}, SpreadsheetApp:{flush(){}},
    PropertiesService:{getScriptProperties:()=>({getProperty:()=>null})}});
  vm.runInContext(source('Code.gs')+'\njsonOut = value => value;',c);
  assert.throws(()=>c.sharedToken(),/SHARED_TOKEN/);
  c.appendUnique(sheet,1,'id',['id']);
  assert.ok(c.appendUnique(sheet,1,'id',['id']).duplicate);
  assert.equal(rows.length,1);
});
test('поздний ответ по ТС не изменяет сессию следующего водителя', async () => {
  const c = app();
  c.apiGet = async () => {
    vm.runInContext("state.session = {fio:'B',tractor:'B1'}",c);
    return {ok:true,fio:'A',tractor:'A1'};
  };
  await c.refreshAssignment();
  assert.equal(vm.runInContext('state.session.tractor',c),'B1');
});
test('отклонённая сервером сессия требует входа', async () => {
  const c = app();
  c.apiGet = async () => ({ok:false,error:'bad_session'});
  c.doLogout = async () => vm.runInContext('state.session = null',c);
  c.setFieldError = () => {};
  await c.refreshAssignment();
  assert.equal(vm.runInContext('state.session',c),null);
});
test('при ошибке обновления JS из сети используется рабочая копия', async () => {
  const handlers = {}, puts = [];
  const c = vm.createContext({URL,location:{origin:'https://demo.invalid'},
    fetch:async()=>({ok:false,status:503}),
    caches:{open:async()=>({match:async()=> 'cached-js',put:async()=>puts.push(1)})},
    self:{addEventListener:(k,fn)=>handlers[k]=fn}});
  c.importScripts = path => vm.runInContext(source(path),c);
  vm.runInContext(source('sw.js'),c);
  let work;
  handlers.fetch({request:{url:'https://demo.invalid/app.js',method:'GET'}, respondWith:p=>work=p});
  assert.equal(await work,'cached-js');
  assert.equal(puts.length,0);
});
