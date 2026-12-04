import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connect, Event } from '../src/db.js';
import { authenticate, bootstrap, Service, type Actor } from '../src/service.js';
import { createApp } from '../src/http.js';
import { redactAuditValue } from '../src/services/audit-service.js';

let repl: MongoMemoryReplSet;
let service: Service;
let adminToken: string;
let agentToken: string;
let humanToken: string;
let creator: Actor;
let server: ReturnType<ReturnType<typeof createApp>['listen']>;
let base: string;
const projectA = randomUUID();
const projectB = randomUUID();
const taskA = randomUUID();
const credA = randomUUID();
const secretToken = 'sk-' + 'a'.repeat(32);

const get = (path: string, token: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });

before(async () => {
  repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connect(repl.getUri('audit'));
  service = new Service();
  adminToken = await bootstrap('root@example.com');
  const admin = await authenticate(adminToken, 'human');
  agentToken = randomBytes(32).toString('hex');
  await service.admin(admin, { action: 'issue', operationId: randomUUID(), userId: 'creator@example.com', scope: 'agent', systemAdmin: false, token: agentToken });
  creator = await authenticate(agentToken, 'agent');
  humanToken = randomBytes(32).toString('hex');
  await service.admin(admin, { action: 'issue', operationId: randomUUID(), userId: 'plain@example.com', scope: 'human', systemAdmin: false, token: humanToken });

  const start = Date.parse('2026-01-01T00:00:00Z');
  const rows: any[] = [];
  for (let i = 0; i < 7; i++) {
    rows.push({
      _id: randomUUID(), projectId: i < 5 ? projectA : projectB, entityId: i < 5 ? taskA : randomUUID(),
      action: i % 2 ? 'set_task_status' : 'mcp_tool_call', kind: i % 2 ? 'task.status.changed' : 'mcp.tool.called',
      toolName: i % 2 ? 'set_task_status' : 'get_task_context', summary: `Evento ${i}`, detail: i === 0 ? `senha password=hunter2 e ${secretToken}` : undefined,
      author: i < 4 ? 'alice@example.com' : 'bob@example.com', origin: i < 4 ? 'Painel administrativo' : 'Agente MCP', credentialId: i < 4 ? credA : randomUUID(),
      at: new Date(start + i * 86_400_000),
      data: { taskId: i < 5 ? taskA : undefined, apiKey: 'abc123', nested: { Authorization: 'Bearer abc.def.ghi', note: `token ${secretToken}`, ok: 'visible' } }
    });
  }
  await Event.insertMany(rows);

  server = createApp(service, []).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  base = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  server?.close();
  await mongoose.disconnect();
  await repl?.stop();
});

test('audit endpoints are restricted to system administrators', async () => {
  assert.equal((await get('/admin/audit/events', humanToken)).status, 403);
  assert.equal((await get('/admin/audit/facets', humanToken)).status, 403);
  assert.equal((await get('/admin/audit/events', agentToken)).status, 401);
  assert.equal((await get('/admin/audit/events', 'invalid')).status, 401);
  assert.equal((await get('/admin/audit/events', adminToken)).status, 200);
  assert.ok(creator);
});

test('audit filters narrow by project, task, author, credential, tool, origin, dates and search', async () => {
  const list = async (qs: string) => (await (await get(`/admin/audit/events?${qs}`, adminToken)).json()) as { items: any[]; next: string | null };
  assert.equal((await list(`projectId=${projectB}`)).items.length, 2);
  assert.equal((await list(`taskId=${taskA}`)).items.length, 5);
  assert.equal((await list('author=ALICE')).items.length, 4);
  assert.equal((await list(`credentialId=${credA}`)).items.length, 4);
  assert.equal((await list('tool=get_task')).items.every(i => i.toolName === 'get_task_context'), true);
  assert.equal((await list('action=set_task_status')).items.length, 3);
  assert.equal((await list('kind=task.status.changed')).items.length, 3);
  assert.equal((await list(`origin=${encodeURIComponent('Agente')}`)).items.length, 3);
  assert.equal((await list('from=2026-01-02&to=2026-01-03')).items.length, 2);
  assert.equal((await list('search=Evento%205')).items.length, 1);
  assert.equal((await list('search=.*')).items.length, 0, 'search is literal, not a regex');
  assert.equal((await get('/admin/audit/events?from=nope', adminToken)).status, 400);
  assert.equal((await get('/admin/audit/events?projectId=bad', adminToken)).status, 400);
  assert.equal((await get('/admin/audit/events?extra=1', adminToken)).status, 400);
});

test('audit pagination is newest-first, complete and rejects mismatched cursors', async () => {
  const seen: string[] = [];
  let after: string | null = null;
  let pages = 0;
  do {
    const res = await get(`/admin/audit/events?limit=3&search=Evento${after ? `&after=${after}` : ''}`, adminToken);
    assert.equal(res.status, 200);
    const page = await res.json() as { items: any[]; next: string | null };
    seen.push(...page.items.map(i => i.summary));
    after = page.next; pages++;
  } while (after);
  assert.equal(pages, 3);
  assert.deepEqual(seen, [6, 5, 4, 3, 2, 1, 0].map(i => `Evento ${i}`));
  const first = await (await get('/admin/audit/events?limit=2', adminToken)).json() as any;
  assert.equal((await get(`/admin/audit/events?limit=2&author=alice&after=${first.next}`, adminToken)).status, 400);
  assert.equal((await get('/admin/audit/events?limit=999', adminToken)).status, 400);
});

test('audit list and detail never expose secrets', async () => {
  const listRaw = await (await get('/admin/audit/events?limit=200', adminToken)).text();
  assert.ok(!listRaw.includes('hunter2'));
  assert.ok(!listRaw.includes(secretToken));
  const list = JSON.parse(listRaw) as { items: any[] };
  const target = list.items.find(i => i.summary === 'Evento 0');
  assert.ok(target);
  assert.ok(!('data' in target), 'list omits raw data');
  const detailRes = await get(`/admin/audit/events/${target._id}`, adminToken);
  assert.equal(detailRes.status, 200);
  const raw = await detailRes.text();
  for (const leaked of ['hunter2', secretToken, 'abc123', 'abc.def.ghi']) assert.ok(!raw.includes(leaked), `leaked ${leaked}`);
  const detail = JSON.parse(raw);
  assert.equal(detail.data.apiKey, '[DADO SENSÍVEL OCULTO]');
  assert.equal(detail.data.nested.ok, 'visible');
  assert.equal((await get(`/admin/audit/events/${randomUUID()}`, adminToken)).status, 404);
  assert.equal((await get(`/admin/audit/events/${target._id}`, humanToken)).status, 403);
});

test('facets list distinct values and redactAuditValue bounds depth', async () => {
  const facets = await (await get('/admin/audit/facets', adminToken)).json() as any;
  assert.ok(facets.actions.includes('set_task_status'));
  assert.ok(facets.origins.includes('Agente MCP'));
  let deep: any = { x: 'end' };
  for (let i = 0; i < 10; i++) deep = { child: deep };
  assert.ok(JSON.stringify(redactAuditValue(deep)).includes('[truncado]'));
});
