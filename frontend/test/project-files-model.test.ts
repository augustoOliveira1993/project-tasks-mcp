import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProjectFile } from '../src/api.js';
import { countByGroup, createDraft, draftsToSend, filterFiles, formatSize, hasThumbnail, previewKindFor, sortFiles, suggestGroup, zipPreview } from '../src/features/files/files-model.js';
import { pathForRoute, routeFromPath, tabForRoute } from '../src/route-state.js';

const file = (name: string, group: ProjectFile['group'], featureId: string | null = null): ProjectFile => ({ id: name, name, contentType: 'text/plain', size: 10, createdAt: '2026-12-01T00:00:00Z', group, featureId, uploadedBy: null });

test('sugere o grupo pela extensão, como o servidor', () => {
  assert.equal(suggestGroup('spec.md'), 'documents');
  assert.equal(suggestGroup('fluxo.mmd'), 'flows');
  assert.equal(suggestGroup('diagrama.svg', 'image/svg+xml'), 'flows');
  assert.equal(suggestGroup('tela.PNG'), 'screens');
  assert.equal(suggestGroup('dados.xlsx'), 'other');
});

test('rascunho acusa arquivo grande e nome repetido, e só envia o que é válido', () => {
  const small = new File(['x'], 'spec.md');
  const big = new File([new Uint8Array(26 * 1024 * 1024)], 'video.mp4');
  const dup = createDraft(small, new Set(['spec.md']));
  assert.equal(dup.issue?.kind, 'duplicate');
  assert.equal(createDraft(big, new Set()).issue?.kind, 'too-large');
  assert.equal(draftsToSend([dup, createDraft(big, new Set())]).length, 1);
  assert.equal(draftsToSend([{ ...dup, duplicateAction: 'skip' }]).length, 0);
});

test('filtra por grupo, feature, sem feature e busca; conta por grupo', () => {
  const files = [file('a.md', 'documents', 'f1'), file('b.png', 'screens'), file('Fluxo.mmd', 'flows', 'f1')];
  assert.deepEqual(filterFiles(files, { group: 'all', featureId: 'f1', search: '' }).map(item => item.name), ['a.md', 'Fluxo.mmd']);
  assert.deepEqual(filterFiles(files, { group: 'all', featureId: 'none', search: '' }).map(item => item.name), ['b.png']);
  assert.deepEqual(filterFiles(files, { group: 'all', featureId: 'all', search: 'FLUXO' }).map(item => item.name), ['Fluxo.mmd']);
  assert.deepEqual(countByGroup(files), { all: 3, none: 1, documents: 1, flows: 1, screens: 1, other: 0 });
});

test('estrutura do zip usa pastas por grupo e sufixo para nomes repetidos', () => {
  const files = [file('a.md', 'documents'), file('a.md', 'documents'), file('t.png', 'screens')];
  assert.deepEqual(zipPreview(files, true), ['documentos/a.md', 'documentos/a-2.md', 'telas/t.png']);
  assert.deepEqual(zipPreview(files, false), ['a.md', 'a-2.md', 't.png']);
});

test('formata tamanho e define tipos de prévia', () => {
  assert.equal(formatSize(500), '500 B');
  assert.equal(formatSize(2048), '2 KB');
  assert.equal(formatSize(3 * 1024 * 1024), '3,0 MB');
  assert.equal(previewKindFor({ name: 'a.png', contentType: 'image/png' }), 'image');
  assert.equal(previewKindFor({ name: 'a.pdf', contentType: 'application/pdf' }), 'pdf');
  assert.equal(previewKindFor({ name: 'a.md', contentType: 'text/markdown' }), 'text');
  assert.equal(previewKindFor({ name: 'a.xlsx', contentType: 'application/vnd.ms-excel' }), null);
});

test('rota /files existe e pertence à aba Arquivos', () => {
  assert.equal(routeFromPath('/files'), 'files');
  assert.equal(pathForRoute('files'), '/files');
  assert.equal(tabForRoute('files'), 'files');
});

test('ordena por data, nome e tamanho sem alterar a lista original', () => {
  const list = [
    { ...file('tela-10.png', 'screens'), size: 5, createdAt: '2026-12-01T00:00:00Z' },
    { ...file('tela-2.png', 'screens'), size: 50, createdAt: '2026-12-03T00:00:00Z' }
  ];
  assert.deepEqual(sortFiles(list, 'recent').map(item => item.name), ['tela-2.png', 'tela-10.png']);
  assert.deepEqual(sortFiles(list, 'name').map(item => item.name), ['tela-2.png', 'tela-10.png']);
  assert.deepEqual(sortFiles(list, 'size').map(item => item.name), ['tela-2.png', 'tela-10.png']);
  assert.equal(list[0].name, 'tela-10.png');
});

test('miniatura só para imagens pequenas', () => {
  const image = { name: 'tela.PNG', contentType: 'image/png', size: 1024 };
  assert.equal(hasThumbnail(image), true);
  assert.equal(hasThumbnail({ ...image, size: 6 * 1024 * 1024 }), false);
  assert.equal(hasThumbnail({ name: 'fluxo.svg', contentType: 'image/svg+xml', size: 10 }), false);
  assert.equal(hasThumbnail({ name: 'spec.md', contentType: 'text/markdown', size: 10 }), false);
});
