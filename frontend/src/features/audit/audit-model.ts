export type AuditEvent = {
  _id: string;
  at: string;
  projectId: string | null;
  projectName: string | null;
  taskId: string | null;
  taskName: string | null;
  entityId: string | null;
  action: string | null;
  kind: string | null;
  toolName: string | null;
  summary: string | null;
  detail: string | null;
  author: string | null;
  origin: string | null;
  credentialId: string | null;
  agent: string | null;
  git: unknown;
};

export type AuditEventDetail = AuditEvent & {
  actor: unknown;
  credential: { _id: string; userId: string | null; scope: string | null; revoked: boolean } | null;
  data: unknown;
};

export type AuditFilters = {
  search: string; projectId: string; taskId: string; author: string; credentialId: string;
  tool: string; action: string; origin: string; from: string; to: string;
};

export type AuditFacets = { actions: string[]; kinds: string[]; origins: string[]; tools: string[] };

export const emptyAuditFilters: AuditFilters = { search: '', projectId: '', taskId: '', author: '', credentialId: '', tool: '', action: '', origin: '', from: '', to: '' };

export const AUDIT_EXPORT_LIMIT = 5000;

/** Querystring só com filtros preenchidos; o backend rejeita parâmetros desconhecidos. */
export function auditQueryString(filters: AuditFilters, extra: { after?: string | null; limit: number }): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value.trim()) params.set(key, value.trim());
  if (extra.after) params.set('after', extra.after);
  params.set('limit', String(extra.limit));
  return params.toString();
}

const csvColumns: Array<[string, (event: AuditEvent) => string | null]> = [
  ['data', event => event.at], ['projeto', event => event.projectName ?? event.projectId], ['tarefa', event => event.taskName ?? event.taskId],
  ['autor', event => event.author], ['origem', event => event.origin], ['agente', event => event.agent], ['credencial', event => event.credentialId],
  ['ferramenta', event => event.toolName], ['acao', event => event.action], ['tipo', event => event.kind], ['resumo', event => event.summary],
  ['detalhe', event => event.detail], ['id', event => event._id]
];

/** Escapa aspas/quebras e neutraliza prefixos de fórmula (=, +, -, @) para planilhas. */
export function csvCell(value: string | null | undefined): string {
  let text = value ?? '';
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function auditEventsToCsv(events: AuditEvent[]): string {
  const rows = [csvColumns.map(([name]) => name).join(','), ...events.map(event => csvColumns.map(([, read]) => csvCell(read(event))).join(','))];
  return `﻿${rows.join('\r\n')}\r\n`;
}

export function auditEventsToJson(events: AuditEvent[]): string {
  return JSON.stringify(events, null, 2);
}
