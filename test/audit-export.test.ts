import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditEventsToCsv, auditQueryString, csvCell, emptyAuditFilters, type AuditEvent } from '../frontend/src/features/audit/audit-model.js';

const event = (over: Partial<AuditEvent>): AuditEvent => ({ _id: 'e1', at: '2026-01-01T00:00:00.000Z', projectId: null, projectName: 'Proj', taskId: null, taskName: null, entityId: null, action: 'a', kind: 'k', toolName: 't', summary: 's', detail: null, author: 'x@y.z', origin: 'o', credentialId: null, agent: null, git: null, ...over });

test('csv escapes quotes/newlines and neutralizes spreadsheet formulas', () => {
  assert.equal(csvCell('a"b'), '"a""b"');
  assert.equal(csvCell('l1\nl2'), '"l1\nl2"');
  assert.equal(csvCell('=SUM(A1)'), "'=SUM(A1)");
  const csv = auditEventsToCsv([event({ summary: '@cmd, "x"' })]);
  assert.ok(csv.startsWith('﻿data,projeto'));
  assert.ok(csv.includes(`"'@cmd, ""x"""`));
});

test('query string keeps only filled filters', () => {
  const qs = auditQueryString({ ...emptyAuditFilters, author: ' a@b.c ', from: '2026-01-01' }, { after: 'cur', limit: 50 });
  assert.equal(qs, 'author=a%40b.c&from=2026-01-01&after=cur&limit=50');
});
