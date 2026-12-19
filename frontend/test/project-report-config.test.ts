import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Task } from '../src/api.js';
import { applyScope, comparePeriods, comparisonLines, defaultConfig, displayName, inWindow, periodLabel, periodWindow } from '../src/features/report/report-config.js';
import { pptxParts } from '../src/features/report/report-pptx.js';
import { Window } from 'happy-dom';

const now = new Date('2026-12-19T12:00:00Z').getTime();
const task = (id: string, status: string, updatedAt: string, area = 'backend') => ({ _id: id, version: 1, name: id, status, area, createdAt: updatedAt, updatedAt }) as Task;

test('período personalizado inclui o dia final inteiro', () => {
  const window = periodWindow({ ...defaultConfig, period: 'custom', from: '2026-12-01', to: '2026-12-10' }, now);
  assert.equal(inWindow(new Date('2026-12-10T23:00:00').toISOString(), window), true);
  assert.equal(inWindow(new Date('2026-12-11T00:00:00').toISOString(), window), false);
  assert.equal(periodLabel({ ...defaultConfig, period: 'custom', from: '2026-12-01', to: '2026-12-10' }), 'De 01/12/2026 a 10/12/2026');
});

test('comparação conta o período atual e o anterior de mesmo tamanho', () => {
  const tasks = [task('a', 'concluida', '2026-12-18T12:00:00Z'), task('b', 'concluida', '2026-12-09T12:00:00Z'), task('c', 'pendente', '2026-12-17T12:00:00Z')];
  const result = comparePeriods(tasks, { ...defaultConfig, period: '7', compare: true }, now)!;
  assert.deepEqual(result, { current: { delivered: 1, created: 2 }, previous: { delivered: 1, created: 1 } });
  assert.equal(comparisonLines(result)[1], 'Tarefas criadas: 2 (período anterior: 1, +1)');
  assert.equal(comparePeriods(tasks, { ...defaultConfig, compare: true }, now), null);
});

test('escopo por área e títulos limpos só para o cliente', () => {
  const tasks = [task('a', 'pendente', '2026-12-01T00:00:00Z'), task('b', 'pendente', '2026-12-01T00:00:00Z', 'frontend')];
  assert.deepEqual(applyScope(tasks, { ...defaultConfig, area: 'frontend' }).map(item => item._id), ['b']);
  assert.equal(displayName('[concluida] fix(caixa): ajustar saldo', 'client'), 'Ajustar saldo');
  assert.equal(displayName('[chore] limpar', 'executive'), '[chore] limpar');
  assert.equal(displayName('[chore]', 'client'), '[chore]');
});

test('o pptx tem partes XML bem formadas, escapa o texto e liga cada slide', () => {
  const parts = pptxParts([{ title: 'A & <B>', lines: ['"linha"\u0001'] }, { title: 'Dois', lines: [] }]);
  for (const [path, content] of Object.entries(parts)) {
    const document = new (new Window().DOMParser)().parseFromString(content.replace(/^<\?xml[^>]*>/, ''), 'application/xml');
    assert.equal(document.getElementsByTagName('parsererror').length, 0, path);
    for (const [, target] of path.endsWith('.rels') ? content.matchAll(/Target="([^"]+)"/g) : []) {
      const base = path.replace(/_rels\/[^/]*$/, '');
      assert.ok(parts[new URL(target, `file:///${base}`).pathname.slice(1)], `${path} -> ${target}`);
    }
  }
  assert.match(parts['ppt/slides/slide1.xml'], /A &amp; &lt;B&gt;/);
  assert.doesNotMatch(parts['ppt/slides/slide1.xml'], /\u0001/);
  assert.ok(parts['ppt/slides/slide2.xml']);
});
