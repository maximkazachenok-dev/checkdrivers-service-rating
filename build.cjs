// Создаёт каталог статического сайта. Значения видны пользователям PWA.
const fs = require('node:fs');
const { PRIMUM_API_URL: url, PRIMUM_SHARED_TOKEN: token } = process.env;
if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url || '') || !token?.trim()) {
  throw Error('Укажите PRIMUM_API_URL (Apps Script /exec) и PRIMUM_SHARED_TOKEN');
}
const source = fs.readFileSync('app.js', 'utf8');
if (!source.includes("'PASTE_API_URL'") || !source.includes("'PASTE_SHARED_TOKEN'")) {
  throw Error('Проверьте шаблон CONFIG в app.js');
}
const client = source.replace("'PASTE_API_URL'", () => JSON.stringify(url))
  .replace("'PASTE_SHARED_TOKEN'", () => JSON.stringify(token));
const files = ['index.html','sw.js','content.js','manifest.webmanifest','info',
  ...fs.readdirSync('.').filter(name => /^(icon-[\w-]+\.png|eco-[\w-]+\.webp)$/.test(name))];
fs.mkdirSync('dist', { recursive: true });
for (const name of files) fs.cpSync(name, 'dist/' + name, { recursive: true });
fs.writeFileSync('dist/app.js', client);
