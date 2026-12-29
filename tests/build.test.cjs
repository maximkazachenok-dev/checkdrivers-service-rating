const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {spawnSync} = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
test('сборка требует настройки, сохраняет исходник и исключает Code.gs', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'primum-test-'));
  t.after(() => fs.rmSync(cwd, {recursive:true,force:true}));
  const src = fs.readFileSync('app.js','utf8');
  for (const f of ['index.html','sw.js','app.js','Code.gs','content.js','manifest.webmanifest','info']) {
    fs.cpSync(f,path.join(cwd,f),{recursive:true});
  }
  const run = env => spawnSync(process.execPath,[path.resolve('build.cjs')],{cwd,env});
  const url = 'https://script.google.com/macros/s/test/exec';
  const token = "demo'$&";
  assert.notEqual(run({PRIMUM_API_URL:url}).status,0);
  assert.notEqual(run({PRIMUM_SHARED_TOKEN:token}).status,0);
  assert.notEqual(run({PRIMUM_API_URL:'https://example.org',PRIMUM_SHARED_TOKEN:token}).status,0);
  assert.equal(fs.existsSync(path.join(cwd,'dist')),false);
  assert.equal(run({PRIMUM_API_URL:url,PRIMUM_SHARED_TOKEN:token}).status,0);
  const built = fs.readFileSync(path.join(cwd,'dist/app.js'),'utf8');
  const config = vm.runInNewContext(built+'\nCONFIG');
  assert.equal(config.API_URL,url);
  assert.equal(config.SHARED_TOKEN,token);
  assert.equal(fs.readFileSync(path.join(cwd,'app.js'),'utf8'),src);
  assert.equal(fs.existsSync(path.join(cwd,'dist/Code.gs')),false);
});
