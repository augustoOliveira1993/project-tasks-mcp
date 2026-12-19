import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { resolve } from 'node:path';
import { createServer } from 'vite';

const vite = await createServer({ configFile: resolve(process.cwd(), 'frontend/vite.config.ts'), server: { middlewareMode: true }, appType: 'custom' });
const [model, { ProjectReportPage }, routes, exporter, { PrintReport }, { buildSlides }] = await Promise.all([
  vite.ssrLoadModule('/src/features/report/report-model.ts'),
  vite.ssrLoadModule('/src/features/report/ProjectReportPage.tsx'),
  vite.ssrLoadModule('/src/route-state.ts'),
  vite.ssrLoadModule('/src/features/report/report-export.ts'),
  vite.ssrLoadModule('/src/features/report/ReportExportDialog.tsx'),
  vite.ssrLoadModule('/src/features/report/ReportPresentation.tsx')
]);
after(async () => { await vite.close(); });

const task = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ _id: id, version: 1, name: `Tarefa ${id}`, status, area: 'backend', ...extra });
const tasks = [
  task('1', 'concluida', { type: 'chore' }),
  task('2', 'pendente', { priority: 2, plannedDueAt: '2026-01-01T00:00:00.000Z' }),
  task('3', 'pendente', { priority: 1, area: 'frontend', name: 'Migração de estoque' }),
  task('4', 'cancelada')
];
const now = Date.parse('2026-02-01T00:00:00.000Z');

test('relatório exclui canceladas do percentual e ordena a fila por prioridade', () => {
  const report = model.buildReport(tasks, now);
  assert.equal(report.percent, 33);
  assert.equal(report.scope, 3);
  assert.deepEqual(report.upNext.map((item: { _id: string }) => item._id), ['3', '2']);
  assert.deepEqual(report.overdue.map((item: { _id: string }) => item._id), ['2']);
  assert.equal(report.openWithoutDue, 1);
  assert.equal(model.headline(report), '1 de 3 tarefas concluídas (33%). Restam 2 em aberto.');
  assert.equal(model.headline(model.buildReport([], now)), 'Este projeto ainda não tem tarefas.');
});

test('busca ignora acentos e o agrupamento por status segue a ordem do fluxo', () => {
  const found = model.filterReportTasks(tasks, { search: 'migracao', status: '', area: '', type: '' });
  assert.deepEqual(found.map((item: { _id: string }) => item._id), ['3']);
  assert.deepEqual(model.groupReportTasks(tasks, 'status', new Map()).map((group: { label: string }) => group.label), ['Pendente', 'Concluída', 'Cancelada']);
});

const render = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
  createElement(ProjectReportPage, { token: 't', nonce: 'n', projectId: 'p', projectName: 'Corpus Motel', tasks, isPending: false, isError: false, onRefresh() {}, onOpenTask() {}, onShowMarkdown() {}, ...props })));

test('visão geral e lista mostram etiquetas em português, sem prefixos técnicos', () => {
  const overview = render({});
  assert.match(overview, /1 de 3 tarefas concluídas \(33%\)/);
  assert.match(overview, /Progresso por área/);
  const list = render({ initialView: 'tasks' });
  assert.match(list, /Manutenção/);
  assert.match(list, /Concluída/);
  assert.doesNotMatch(list, /\[concluida\]/);
});

test('estados de carregamento e erro substituem o conteúdo', () => {
  assert.match(render({ isPending: true }), /Gerando relatório/);
  assert.match(render({ isError: true, error: new Error('falhou') }), /Não foi possível gerar o relatório/);
});

test('o relatório tem rota própria', () => {
  assert.equal(routes.routeFromPath('/report'), 'report');
  assert.equal(routes.tabForRoute('report'), 'report');
});

const meta = { projectName: 'Corpus Motel — Ação', generatedAt: now, featureNames: new Map() };

test('CSV neutraliza fórmulas e escapa aspas', () => {
  const csv = exporter.reportCsv([task('9', 'pendente', { name: '=HYPERLINK("x")' })], meta);
  assert.ok(csv.startsWith('\uFEFF"Tarefa";"Status"'));
  assert.ok(csv.includes('"\'=HYPERLINK(""x"")"'));
});

test('Markdown escapa o nome e só lista tudo quando pedido', () => {
  const list = [task('9', 'cancelada', { name: '<img> [link](x)' })];
  assert.doesNotMatch(exporter.reportMarkdown(list, meta, false), /## Todas as tarefas/);
  const full = exporter.reportMarkdown(list, meta, true);
  assert.match(full, /## Todas as tarefas/);
  assert.ok(full.includes('\\<img\\> \\[link\\](x)'));
});

test('nome do arquivo não tem acentos nem espaços', () => {
  assert.match(exporter.reportFileName(meta, 'csv'), /^relatorio-corpus-motel-acao-2026-0[12]-\d\d\.csv$/);
});

test('versão para impressão inclui o anexo apenas quando pedido', () => {
  const print = (includeAll: boolean) => renderToStaticMarkup(createElement(PrintReport, { tasks, meta, includeAll }));
  assert.match(print(false), /Progresso por área/);
  assert.doesNotMatch(print(false), /Cancelada \(1\)/);
  assert.match(print(true), /Cancelada \(1\)/);
});

test('apresentação tem quatro slides com os números do projeto', () => {
  const slides = buildSlides(tasks, meta);
  assert.equal(slides.length, 4);
  const html = slides.map((slide: any) => renderToStaticMarkup(slide));
  assert.match(html[0], /33%/);
  assert.match(html[1], /1 entrega concluída; 2 ainda em aberto/);
  assert.match(html[2], /concentra o trabalho restante/);
  assert.match(html[3], /Migração de estoque/);
  assert.match(html[3], /1 tarefa com prazo vencido/);
});
