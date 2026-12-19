import type { Task } from '../../api';
import { areaLabel, personName, typeLabel } from '../../lib/labels';
import { statusLabels } from '../tasks/status';
import { buildReport, formatGeneratedAt, groupReportTasks, headline } from './report-model';

export type ReportMeta = { projectName: string; generatedAt: number; featureNames: ReadonlyMap<string, string> };

const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();
/** Nomes vêm de agentes e pessoas: escapa o que viraria formatação, link ou HTML. */
const md = (value: string) => oneLine(value).replace(/[\\`*_[\]<>|#]/g, '\\$&');

export function reportMarkdown(tasks: Task[], meta: ReportMeta, includeAll: boolean) {
  const report = buildReport(tasks, meta.generatedAt);
  const lines = [`# Relatório do projeto: ${md(meta.projectName)}`, '', `Dados de ${formatGeneratedAt(meta.generatedAt)}. Todo o histórico, sem arquivadas.`, '', `**${headline(report)}**`];
  const list = (title: string, items: string[], empty: string) => lines.push('', `## ${title}`, '', ...(items.length ? items.map(item => `- ${item}`) : [empty]));
  list('Indicadores', [`Conclusão: ${report.percent}%`, ...(['pendente', 'em_execucao', 'em_revisao', 'bloqueada'] as const).map(status => `${statusLabels[status]}: ${report.counts[status]}`)], '');
  list('Progresso por área', report.areas.map(area => `${md(area.label)}: ${area.completed} de ${area.scope} (${area.percent}%)`), 'Sem tarefas.');
  list('Entregas recentes', report.delivered.slice(0, 6).map(task => md(task.name)), 'Nenhuma tarefa concluída ainda.');
  list('Próximas na fila', report.upNext.slice(0, 5).map(task => md(task.name)), 'Não há tarefas na fila.');
  if (includeAll) {
    lines.push('', '## Todas as tarefas');
    for (const group of groupReportTasks(tasks, 'status', meta.featureNames)) {
      lines.push('', `### ${group.label} (${group.tasks.length})`, '', ...group.tasks.map(task => `- ${md(task.name)} (${typeLabel(task.type ?? 'feature')}, ${md(areaLabel(task.area))})`));
    }
  }
  return lines.join('\n') + '\n';
}

/** Aspas sempre; o apóstrofo impede que a planilha execute o texto como fórmula. */
const cell = (value: string) => `"${(/^\s*[=+\-@]/.test(value) ? `'${value}` : value).replace(/"/g, '""')}"`;
const date = (value?: string | null) => value ? new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeZone: 'UTC' }).format(new Date(value)) : '';

/** Separador ";" e BOM para o Excel em português abrir com colunas e acentos corretos. */
export function reportCsv(tasks: Task[], meta: ReportMeta) {
  const rows = [['Tarefa', 'Status', 'Tipo', 'Área', 'Feature', 'Responsável', 'Prioridade', 'Prazo planejado', 'ID'],
    ...groupReportTasks(tasks, 'status', meta.featureNames).flatMap(group => group.tasks).map(task => [
      oneLine(task.name), statusLabels[task.status] ?? task.status, typeLabel(task.type ?? 'feature'), areaLabel(task.area),
      task.featureId ? meta.featureNames.get(task.featureId) ?? '' : '', personName(task.responsible),
      task.priority == null ? '' : `P${task.priority}`, date(task.plannedDueAt), task._id
    ])];
  return '﻿' + rows.map(row => row.map(cell).join(';')).join('\r\n') + '\r\n';
}

export function reportFileName(meta: ReportMeta, extension?: string) {
  const slug = meta.projectName.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'projeto';
  const day = new Date(meta.generatedAt);
  const stamp = [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(part => String(part).padStart(2, '0')).join('-');
  return `relatorio-${slug}-${stamp}${extension ? `.${extension}` : ''}`;
}
