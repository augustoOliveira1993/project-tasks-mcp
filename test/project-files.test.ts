import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connect, Project } from '../src/db.js';
import { authenticate, bootstrap, projectFileGroupFor, Service, type Actor } from '../src/service.js';
import { createApp } from '../src/http.js';

let repl: MongoMemoryReplSet;
let service: Service;
let app: ReturnType<typeof createApp>;
let server: Server;
let baseUrl: string;
let humanToken: string;
let readerToken: string;
let outsiderToken: string;
let projectId: string;
let featureId: string;
let otherFeatureId: string;
let taskId: string;
const op = () => randomUUID();

before(async () => {
  repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connect(repl.getUri('project-files'));
  service = new Service();
  humanToken = await bootstrap('project-files-owner');
  const human: Actor = await authenticate(humanToken, 'human');
  const agentToken = randomBytes(32).toString('hex');
  await service.admin(human, { action: 'issue', operationId: op(), userId: human.userId, scope: 'agent', token: agentToken });
  const agent = await authenticate(agentToken, 'agent');
  const project = await service.call(agent, 'create_project', { operationId: op(), data: {
    name: 'Project files', description: 'File library tests', instructions: 'Focused test project',
    repositories: [{ id: op(), name: 'repo', url: 'https://example.com/repo.git', instructions: 'Test repository' }]
  } });
  projectId = project._id;
  const makeFeature = (name: string) => service.call(agent, 'create_feature', { operationId: op(), projectId, data: { name, objective: 'Files', context: 'Test', acceptance: ['Works'] } });
  featureId = (await makeFeature('Signing'))._id;
  otherFeatureId = (await makeFeature('Dashboard'))._id;
  taskId = (await service.call(agent, 'create_task', { operationId: op(), projectId, data: {
    name: 'Task in feature', instructions: 'Test task', acceptance: ['Works'], priority: 1, area: 'backend',
    repositoryId: project.repositories[0].id, featureId, dependencies: []
  } }))._id;
  readerToken = randomBytes(32).toString('hex');
  await service.admin(human, { action: 'issue', operationId: op(), userId: 'files-reader', scope: 'human', token: readerToken });
  const current = await Project.findById(projectId).lean();
  await service.admin(human, { action: 'member', operationId: op(), projectId, version: current!.version, userId: 'files-reader', role: 'leitor' });
  outsiderToken = randomBytes(32).toString('hex');
  await service.admin(human, { action: 'issue', operationId: op(), userId: 'files-outsider', scope: 'human', token: outsiderToken });

  app = createApp(service, []);
  server = createServer(app).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await app?.locals.close?.();
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  await mongoose.disconnect();
  await repl?.stop();
});

const filesUrl = (suffix = '') => `${baseUrl}/admin/projects/${projectId}/files${suffix}`;
const auth = (token = humanToken) => ({ authorization: `Bearer ${token}` });
type FileDto = { id: string; name: string; group: string; featureId: string | null; size: number; contentType: string };
async function upload(name: string, body: string | Buffer, contentType = 'text/plain', params: Record<string, string> = {}, token = humanToken) {
  const query = new URLSearchParams({ filename: name, ...params });
  return fetch(`${filesUrl()}?${query}`, { method: 'POST', headers: { ...auth(token), 'content-type': contentType }, body: new Uint8Array(Buffer.from(body)) });
}

test('group is suggested from the file extension', () => {
  assert.equal(projectFileGroupFor('spec.md'), 'documents');
  assert.equal(projectFileGroupFor('fluxo.mmd'), 'flows');
  assert.equal(projectFileGroupFor('diagrama.svg', 'image/svg+xml'), 'flows');
  assert.equal(projectFileGroupFor('tela.PNG'), 'screens');
  assert.equal(projectFileGroupFor('dados.xlsx'), 'other');
});

test('project files are grouped, linked to features, listed, downloaded and zipped', async () => {
  const md = await upload('spec.md', '# Spec', 'text/markdown');
  assert.equal(md.status, 201);
  const { file: spec } = await md.json() as { file: FileDto };
  assert.equal(spec.group, 'documents');
  assert.equal(spec.featureId, null);

  const png = await upload('tela.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png', { featureId });
  const { file: screen } = await png.json() as { file: FileDto };
  assert.equal(screen.group, 'screens');
  assert.equal(screen.featureId, featureId);

  const forced = await upload('notas.txt', 'nota', 'text/plain', { group: 'other' });
  const { file: note } = await forced.json() as { file: FileDto };
  assert.equal(note.group, 'other');

  const bad = await upload('x.md', 'x', 'text/plain', { featureId: randomUUID() });
  assert.equal(bad.status, 404);

  const all = await (await fetch(filesUrl(), { headers: auth() })).json() as { items: FileDto[] };
  assert.equal(all.items.length, 3);
  const withoutFeature = await (await fetch(filesUrl('?withoutFeature=true'), { headers: auth() })).json() as { items: FileDto[] };
  assert.deepEqual(withoutFeature.items.map(item => item.name).sort(), ['notas.txt', 'spec.md']);
  const byFeature = await (await fetch(filesUrl(`?featureId=${featureId}`), { headers: auth() })).json() as { items: FileDto[] };
  assert.deepEqual(byFeature.items.map(item => item.name), ['tela.png']);
  const byGroup = await (await fetch(filesUrl('?group=documents'), { headers: auth() })).json() as { items: FileDto[] };
  assert.deepEqual(byGroup.items.map(item => item.name), ['spec.md']);

  const download = await fetch(filesUrl(`/${spec.id}`), { headers: auth() });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition') ?? '', /attachment;.*filename\*=UTF-8''spec\.md/);
  assert.equal(await download.text(), '# Spec');

  // arquivos do projeto nunca aparecem como anexos de tarefa
  const taskList = await (await fetch(`${baseUrl}/admin/projects/${projectId}/tasks/${taskId}/attachments`, { headers: auth() })).json() as { items: unknown[] };
  assert.deepEqual(taskList.items, []);

  // tarefa herda os arquivos da feature
  const inherited = await (await fetch(`${baseUrl}/admin/projects/${projectId}/tasks/${taskId}/attachments-inherited`, { headers: auth() })).json() as { featureId: string; items: FileDto[] };
  assert.equal(inherited.featureId, featureId);
  assert.deepEqual(inherited.items.map(item => item.name), ['tela.png']);

  const zipResponse = await fetch(filesUrl('/zip'), { headers: auth() });
  assert.equal(zipResponse.status, 200);
  assert.equal(zipResponse.headers.get('content-type'), 'application/zip');
  const zip = Buffer.from(await zipResponse.arrayBuffer());
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.equal(zip.readUInt16LE(zip.length - 22 + 10), 3);
  const text = zip.toString('latin1');
  for (const name of ['documentos/spec.md', 'telas/tela.png', 'outros/notas.txt']) assert.ok(text.includes(name), name);

  const selected = await fetch(filesUrl(`/zip?ids=${spec.id}&folders=0`), { headers: auth() });
  const selectedZip = Buffer.from(await selected.arrayBuffer());
  assert.equal(selectedZip.readUInt16LE(selectedZip.length - 22 + 10), 1);
  assert.ok(selectedZip.toString('latin1').includes('spec.md'));
  assert.ok(!selectedZip.toString('latin1').includes('documentos/'));

  const empty = await fetch(filesUrl(`/zip?featureId=${otherFeatureId}`), { headers: auth() });
  assert.equal(empty.status, 404);
});

test('files can be renamed, regrouped, moved between features and deleted in bulk or one by one', async () => {
  const created = await (await upload('mover.md', 'm')).json() as { file: FileDto };
  const renamed = await fetch(filesUrl(`/${created.file.id}`), { method: 'PATCH', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify({ fileName: 'novo nome.md', group: 'flows', featureId: otherFeatureId }) });
  assert.equal(renamed.status, 200);
  const { file } = await renamed.json() as { file: FileDto };
  assert.equal(file.name, 'novo nome.md');
  assert.equal(file.group, 'flows');
  assert.equal(file.featureId, otherFeatureId);

  const bulk = await fetch(filesUrl(), { method: 'PATCH', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify({ ids: [created.file.id], featureId: null }) });
  assert.equal(bulk.status, 200);
  assert.equal((await bulk.json() as { items: FileDto[] }).items[0].featureId, null);

  const missingFeature = await fetch(filesUrl(`/${created.file.id}`), { method: 'PATCH', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify({ featureId: randomUUID() }) });
  assert.equal(missingFeature.status, 404);

  const removed = await fetch(filesUrl(`/${created.file.id}`), { method: 'DELETE', headers: auth() });
  assert.equal(removed.status, 204);
  assert.equal((await fetch(filesUrl(`/${created.file.id}`), { headers: auth() })).status, 404);
});

test('read access lists and downloads but cannot change files; outsiders see nothing', async () => {
  const created = await (await upload('ro.md', 'ro')).json() as { file: FileDto };
  assert.equal((await fetch(filesUrl(), { headers: auth(readerToken) })).status, 200);
  assert.equal((await fetch(filesUrl(`/${created.file.id}`), { headers: auth(readerToken) })).status, 200);
  assert.equal((await fetch(filesUrl('/zip'), { headers: auth(readerToken) })).status, 200);
  assert.equal((await upload('nope.md', 'x', 'text/plain', {}, readerToken)).status, 403);
  assert.equal((await fetch(filesUrl(`/${created.file.id}`), { method: 'DELETE', headers: auth(readerToken) })).status, 403);
  assert.equal((await fetch(filesUrl(), { headers: auth(outsiderToken) })).status, 403);
  assert.equal((await fetch(filesUrl())).status, 401);
});
