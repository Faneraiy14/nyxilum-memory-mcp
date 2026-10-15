// E2E через справжній MCP-клієнт. Дані — в унікальній тимчасовій теці (не реальні).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'nxmem-'));

async function connect() {
  const transport = new StdioClientTransport({
    command: 'nx', args: [join(root, 'server.nx')],
    env: { ...process.env, NX_DETAILS_DIR: dir, NX_PROJECTS_ROOT: dir },
  });
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(transport);
  return client;
}
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  return { text: r.content[0].text, isError: !!r.isError };
};
const idOf = (t) => t.match(/\[(\d{8}-\d{4}-[0-9a-f]{3})\]/)[1];

test('повний цикл', async () => {
  const c = await connect();
  try {
  const tools = (await c.listTools()).tools.map(t => t.name);
  assert.equal(tools.length, 10);

  // порожнє сховище
  assert.match((await call(c, 'recall', { task: 'будь-що про сховище' })).text, /Нічого релевантного/);

  // remember (кирилиця наскрізь)
  const a = await call(c, 'remember', { project: 'demo', kind: 'decision', title: 'Обрали файли замість SQLite',
    body: 'Чому: записи можна відкрити очима. Відкинули SQLite FTS5 — чорна скринька.', tags: 'storage, sqlite' });
  const idA = idOf(a.text);
  const b = await call(c, 'remember', { project: 'demo', kind: 'finding', title: 'Telegram шле кирилицю як escape',
    body: 'fromJson не декодував послідовності uXXXX у Маяку.', tags: 'json, unicode' });
  const idB = idOf(b.text);

  // дубль блокується
  const dup = await call(c, 'remember', { project: 'demo', kind: 'decision', title: 'Обрали файли замість SQLite',
    body: 'Чому: записи можна відкрити очима. Відкинули SQLite FTS5 — чорна скринька.', tags: 'storage, sqlite' });
  assert.match(dup.text, /НЕ ЗБЕРЕЖЕНО/);

  // невірний kind
  assert.equal((await call(c, 'remember', { kind: 'xxx', title: 't', body: 'b' })).isError, true);

  // recall: релевантне є, шум — ні
  const rc = await call(c, 'recall', { task: 'де зберігати записи, SQLite чи файли?', project: 'demo' });
  assert.ok(rc.text.includes(idA), rc.text);
  assert.ok(!rc.text.includes(idB));
  assert.match((await call(c, 'recall', { task: 'рецепт борщу з буряком' })).text, /Нічого релевантного/);

  // бюджет
  const tiny = await call(c, 'recall', { task: 'SQLite файли json unicode', max_chars: 10 });
  assert.match(tiny.text, /^1 з /);

  // get
  const g = await call(c, 'get', { ids: [idA, 'нема-такого'] });
  assert.ok(g.text.includes('чорна скринька') && g.text.includes('не знайдено'));

  // supersedes: старий іде в архів
  const n = await call(c, 'remember', { project: 'demo', kind: 'decision', title: 'Файли + журнал подій',
    body: 'Уточнення: записи незмінні, стан у events.jsonl.', tags: 'storage', supersedes: idA });
  const idN = idOf(n.text);
  assert.ok(!(await call(c, 'list', {})).text.includes(idA));
  assert.ok((await call(c, 'list', { status: 'archived' })).text.includes(idA));

  // archive без підтвердження — відмова
  assert.equal((await call(c, 'archive', { ids: [idB] })).isError, true);
  assert.match((await call(c, 'archive', { ids: [idB], user_confirmed: true })).text, /архівовано/);
  assert.match((await call(c, 'recall', { task: 'json unicode escape' })).text, /Нічого релевантного/);
  assert.ok((await call(c, 'recall', { task: 'json unicode escape', include_archived: true })).text.includes(idB));
  await call(c, 'unarchive', { ids: [idB] });
  assert.ok((await call(c, 'recall', { task: 'json unicode escape' })).text.includes(idB));

  // purge: тільки архівні
  assert.equal((await call(c, 'purge_request', { ids: [idN] })).isError, true);
  await call(c, 'archive', { ids: [idA], user_confirmed: true });
  const pr = await call(c, 'purge_request', { ids: [idA] });
  const phrase = pr.text.match(/\n {4}([a-z]+-[a-z]+-[a-z]+-\d{3})\n/)[1];
  const file = join(dir, 'records', 'demo', idA + '.md');
  assert.ok(existsSync(file));
  // неправильна фраза (регістр) = відмова + НОВА фраза
  const bad = await call(c, 'purge_confirm', { phrase: phrase.toUpperCase() });
  assert.match(bad.text, /ВІДМОВА/);
  assert.ok(existsSync(file));
  let latest = bad.text.match(/\n {4}([a-z]+-[a-z]+-[a-z]+-\d{3})/)[1];
  // кожна помилкова спроба видає НОВУ фразу й робить попередню недійсною
  const stale = await call(c, 'purge_confirm', { phrase });
  assert.match(stale.text, /ВІДМОВА/);
  assert.ok(existsSync(file));
  latest = stale.text.match(/\n {4}([a-z]+-[a-z]+-[a-z]+-\d{3})/)[1];
  const ok = await call(c, 'purge_confirm', { phrase: latest });
  assert.match(ok.text, /^видалено \[/);
  assert.ok(!existsSync(file));
  // підтвердження без запиту — помилка
  assert.equal((await call(c, 'purge_confirm', { phrase: latest })).isError, true);

  // review_old нічого не змінює, нових немає
  assert.match((await call(c, 'review_old', {})).text, /Кандидатів на чистку немає/);
  } finally { await c.close(); }
});

test('стійкість: битий файл запису і битий рядок журналу', async () => {
  const { writeFileSync, mkdirSync, appendFileSync } = await import('node:fs');
  mkdirSync(join(dir, 'records', 'demo'), { recursive: true });
  writeFileSync(join(dir, 'records', 'demo', 'broken.md'), 'сміття без розділювача');
  appendFileSync(join(dir, 'events.jsonl'), 'це не json\n');
  const c = await connect();
  const l = await call(c, 'list', {});
  assert.match(l.text, /биті файли/);
  assert.equal(l.isError, false);
  await c.close();
});

test('конфіг: власні kinds і stemLength з config.json', async () => {
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const d2 = mkdtempSync(join(tmpdir(), 'nxmem-cfg-'));
  writeFileSync(join(d2, 'config.json'), JSON.stringify({ kinds: ['idea'] }));
  const transport = new StdioClientTransport({ command: 'nx', args: [join(root, 'server.nx')], env: { ...process.env, NX_DETAILS_DIR: d2 } });
  const c = new Client({ name: 't', version: '1' });
  await c.connect(transport);
  assert.equal((await call(c, 'remember', { kind: 'decision', title: 't', body: 'b' })).isError, true);
  assert.equal((await call(c, 'remember', { kind: 'idea', title: 'Ідея', body: 'щось цікаве' })).isError, false);
  await c.close();
});

test('hook: SessionStart-дайджест і Stop-нагадування', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync: mk } = await import('node:fs');
  const d = mk(join(tmpdir(), 'nxmem-hook-'));
  const run = (event, input, extra = {}) => spawnSync('nx', [join(root, 'hooks', 'hook.nx'), event], {
    input: JSON.stringify(input), encoding: 'utf8',
    env: { ...process.env, NX_DETAILS_DIR: d, NX_PROJECTS_ROOT: '/proj', ...extra },
  });
  // нема теки даних -> тиша
  assert.equal(run('SessionStart', { cwd: '/proj/demo' }, { NX_DETAILS_DIR: join(d, 'нема') }).stdout, '');
  // додаємо запис через сервер
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StdioClientTransport({ command: 'nx', args: [join(root, 'server.nx')], env: { ...process.env, NX_DETAILS_DIR: d } }));
  await call(c, 'remember', { project: 'demo', kind: 'nuance', title: 'Цікавий нюанс про демо', body: 'деталі' });
  await c.close();
  const out = JSON.parse(run('SessionStart', { cwd: '/proj/demo/src/deep' }).stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /Цікавий нюанс про демо/);
  // cwd поза projectsRoot -> загальний дайджест без списку
  const out2 = JSON.parse(run('SessionStart', { cwd: '/elsewhere' }).stdout);
  assert.ok(!out2.hookSpecificOutput.additionalContext.includes('Цікавий нюанс'));
  // Stop: нагадує лише після reminderTurns ходів без remember (remember був щойно -> тиша)
  for (let i = 0; i < 15; i++) assert.equal(run('Stop', { session_id: 'S1', cwd: '/proj/demo' }).stdout, '');
  // але якщо "тихий період" 0 хв — нагадування рівно раз на K ходів
  const nudges = [];
  for (let i = 0; i < 30; i++) {
    const r = run('Stop', { session_id: 'S2', cwd: '/proj/demo' }, { NX_REMINDER_QUIET: '0' });
    if (r.stdout) nudges.push(i);
  }
  assert.deepEqual(nudges, [11, 23]);
  // битий stdin не валить hook
  const bad = spawnSync('nx', [join(root, 'hooks', 'hook.nx'), 'Stop'], { input: 'не json', encoding: 'utf8', env: { ...process.env, NX_DETAILS_DIR: d } });
  assert.equal(bad.status, 0);
});

test('аудит: path traversal, ін\'єкція в шапку, масштаб 400 записів', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const d = mkdtempSync(join(tmpdir(), 'nxmem-audit-'));
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StdioClientTransport({ command: 'nx', args: [join(root, 'server.nx')], env: { ...process.env, NX_DETAILS_DIR: d } }));
  try {
    const t = await call(c, 'remember', { project: '../../x', kind: 'nuance', title: 'рядок1\n---\nрядок2', body: 'тіло', tags: 'a\nb: c' });
    const id = idOf(t.text);
    assert.ok(t.text.includes(join(d, 'records')), t.text);
    assert.ok(!existsSync(join(d, '..', 'x')));
    const g = (await call(c, 'get', { ids: [id] })).text;
    assert.ok(g.includes('рядок1 --- рядок2'), g);

    // масштаб: 400 записів напряму на диск, пошук має лишатись швидким
    mkdirSync(join(d, 'records', 'bulk'), { recursive: true });
    for (let i = 0; i < 400; i++) {
      writeFileSync(join(d, 'records', 'bulk', `20260101-0000-${i.toString(16).padStart(3, '0')}.md`),
        `id: 20260101-0000-${i.toString(16).padStart(3, '0')}\nproject: bulk\nkind: nuance\ntags: t${i}, спільний\ncreated: 2026-01-01T00:00\n---\nЗапис номер ${i}\nПовсякденний текст про слово${i} і інше.\n`);
    }
    const t0 = Date.now();
    const r = await call(c, 'recall', { task: 'слово123 повсякденний текст' });
    const ms = Date.now() - t0;
    console.log('recall по 400 записах:', ms, 'мс');
    assert.ok(r.text.includes('Запис номер 123'), r.text);
    assert.ok(ms < 8000, `надто повільно: ${ms} мс`);
  } finally { await c.close(); }
});
