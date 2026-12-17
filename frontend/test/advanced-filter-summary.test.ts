import assert from 'node:assert/strict';
import test from 'node:test';
import {
  countPendingFilterItems, defaultCondition, emptyFilterGroup, listReadyConditions, removeFilterNodeAt, sameFilterExpression,
  type FilterGroup
} from '../src/features/tasks/advanced-filter';

const ready = (value: string) => ({ ...defaultCondition('name'), operator: 'contains' as const, value });
const sample = (): FilterGroup => ({
  kind: 'group', operator: 'AND', children: [
    ready('login'),
    { kind: 'group', operator: 'OR', children: [ready('api'), defaultCondition('status')] }
  ]
});

test('lista só condições completas, com o caminho de cada uma', () => {
  const entries = listReadyConditions(sample());
  assert.deepEqual(entries.map(entry => entry.path), [[0], [1, 0]]);
});

test('conta condições incompletas e grupos vazios fora da raiz', () => {
  assert.equal(countPendingFilterItems(emptyFilterGroup()), 0);
  assert.equal(countPendingFilterItems(sample()), 1);
  const withEmptyGroup: FilterGroup = { kind: 'group', operator: 'AND', children: [ready('x'), { kind: 'group', operator: 'OR', children: [] }] };
  assert.equal(countPendingFilterItems(withEmptyGroup), 1);
});

test('remover o último item de um subgrupo remove o subgrupo', () => {
  const tree: FilterGroup = { kind: 'group', operator: 'AND', children: [ready('a'), { kind: 'group', operator: 'OR', children: [ready('b')] }] };
  const next = removeFilterNodeAt(tree, [1, 0]);
  assert.equal(next.children.length, 1);
  assert.equal(next.children[0].kind, 'condition');
});

test('remover não altera a árvore original e preserva os irmãos', () => {
  const tree = sample();
  const next = removeFilterNodeAt(tree, [0]);
  assert.equal(tree.children.length, 2);
  assert.equal(next.children.length, 1);
  assert.equal(next.children[0].kind, 'group');
});

test('detecta alterações pelo conteúdo, não pela referência', () => {
  assert.equal(sameFilterExpression(sample(), sample()), true);
  assert.equal(sameFilterExpression(sample(), emptyFilterGroup()), false);
});
