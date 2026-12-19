import type { Task } from '../../api';
import { areaLabel, personName, typeLabel } from '../../lib/labels';
import { statusLabels } from '../tasks/status';
import { comparePeriods, comparisonLines, defaultConfig, displayName, periodLabel, periodWindow, type ReportConfig } from './report-config';
import { attentionItems, buildReport, formatGeneratedAt, groupReportTasks, headline } from './report-model';
import type { PptxSlide } from './report-pptx';

export type ReportMeta = { projectName: string; generatedAt: number; featureNames: ReadonlyMap<string, string>; config?: ReportConfig };

const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();
/** Nomes vêm de agentes e pessoas: escapa o que viraria formatação, link ou HTML. */
const md = (value: string) => oneLine(value).replace(/[\\`*_[\]<>|#]/g, '\\$&');

export type ReportBlock = { title: string; items: string[]; empty: string };

/** Conteúdo do relatório na ordem de leitura; Markdown, impressão e PPTX partem daqui. */
export function reportContent(tasks: Task[], meta: ReportMeta, includeAll: boolean) {
  const config = meta.config ?? defaultConfig;
  const report = buildReport(tasks, meta.generatedAt, periodWindow(config, meta.generatedAt));
  const comparison = comparePeriods(tasks, config, meta.generatedAt);
  const name = (task: Task) => displayName(task.name, config.audience);
  const { sections } = config;
  const blocks: ReportBlock[] = [];
  const add = (show: boolean, title: string, items: string[], empty: string) => { if (show) blocks.push({ title, items, empty }); };
  add(sections.indicators, 'Indicadores', [`Conclusão: ${report.percent}%`, ...(['pendente', 'em_execucao', 'em_revisao', 'bloqueada'] as const).map(status => `${statusLabels[status]}: ${report.counts[status]}`)], '');
  add(Boolean(comparison), 'Comparação com o período anterior', comparison ? comparisonLines(comparison) : [], '');
  add(sections.indicators, 'Progresso por área', report.areas.map(area => `${area.label}: ${area.completed} de ${area.scope} (${area.percent}%)`), 'Sem tarefas.');
  add(sections.deliveries, config.period === 'all' ? 'Entregas recentes' : 'Entregas do período', report.delivered.slice(0, config.period === 'all' ? 6 : 15).map(name), config.period === 'all' ? 'Nenhuma tarefa concluída ainda.' : 'Nenhuma tarefa concluída neste período.');
  add(sections.next, 'Próximas na fila', report.upNext.slice(0, 5).map(name), 'Não há tarefas na fila.');
  add(sections.risks, 'Pontos de atenção', attentionItems(report), 'Nada exige atenção no momento.');
  const groups = includeAll ? groupReportTasks(tasks, 'status', meta.featureNames).map(group => ({
    title: `${group.label} (${group.tasks.length})`,
    items: group.tasks.map(task => `${name(task)} (${typeLabel(task.type ?? 'feature')}, ${areaLabel(task.area)})`)
  })) : [];
  return { headline: sections.summary ? headline(report) : '', period: periodLabel(config), blocks, groups };
}

export function reportMarkdown(tasks: Task[], meta: ReportMeta, includeAll: boolean) {
  const content = reportContent(tasks, meta, includeAll);
  const lines = [`# Relatório do projeto: ${md(meta.projectName)}`, '', `Dados de ${formatGeneratedAt(meta.generatedAt)}. ${content.period}, sem arquivadas.`];
  if (content.headline) lines.push('', `**${content.headline}**`);
  for (const block of content.blocks) lines.push('', `## ${block.title}`, '', ...(block.items.length ? block.items.map(item => `- ${md(item)}`) : [block.empty]));
  if (content.groups.length) {
    lines.push('', '## Todas as tarefas');
    for (const group of content.groups) lines.push('', `### ${group.title}`, '', ...group.items.map(item => `- ${md(item)}`));
  }
  return lines.join('\n') + '\n';
}

/** Capa e um slide por seção; listas longas continuam no slide seguinte. */
export function reportPptxSlides(tasks: Task[], meta: ReportMeta, includeAll: boolean): PptxSlide[] {
  const content = reportContent(tasks, meta, includeAll);
  const paged = (title: string, items: string[], empty: string) => Array.from({ length: Math.max(1, Math.ceil(items.length / 10)) }, (_, page) => ({
    title: page ? `${title} (continuação)` : title,
    lines: items.length ? items.slice(page * 10, page * 10 + 10) : [empty]
  }));
  return [
    { title: meta.projectName, lines: ['Relatório de resultados', `${content.period} · dados de ${formatGeneratedAt(meta.generatedAt)}`, ...(content.headline ? [content.headline] : [])] },
    ...content.blocks.flatMap(block => paged(block.title, block.items, block.empty)),
    ...content.groups.flatMap(group => paged(group.title, group.items, ''))
  ];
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
