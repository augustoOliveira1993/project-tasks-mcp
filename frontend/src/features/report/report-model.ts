import type { Task } from '../../api';
import { areaLabel, typeLabel, personName } from '../../lib/labels';
import { statusLabels } from '../tasks/status';
import { inWindow, type ReportWindow } from './report-config';

export type ReportGroupBy = 'status' | 'area' | 'feature' | 'responsible';
export type ReportFilters = { search: string; status: string; area: string; type: string };
export type ReportGroup = { key: string; label: string; tasks: Task[] };

/** Ordem de leitura: o que está em andamento primeiro, o encerrado por último. */
export const reportStatusOrder = ['em_execucao', 'em_revisao', 'bloqueada', 'pendente', 'concluida', 'cancelada'];

const isOpen = (task: Task) => task.status !== 'concluida' && task.status !== 'cancelada';
const percent = (part: number, whole: number) => whole ? Math.round(part * 100 / whole) : 0;
const time = (value?: string | null) => value ? new Date(value).getTime() || 0 : 0;

export function countByStatus(tasks: Task[]) {
  const counts: Record<string, number> = Object.fromEntries(reportStatusOrder.map(status => [status, 0]));
  for (const task of tasks) counts[task.status] = (counts[task.status] ?? 0) + 1;
  return counts;
}

/** Canceladas ficam fora do percentual, como no restante do app. */
export function progressOf(tasks: Task[]) {
  const counts = countByStatus(tasks);
  const scope = tasks.length - counts.cancelada;
  return { counts, scope, completed: counts.concluida, percent: percent(counts.concluida, scope) };
}

export function buildReport(tasks: Task[], now = Date.now(), window: ReportWindow = { start: null, end: null }) {
  const overall = progressOf(tasks);
  const areas = [...new Set(tasks.map(task => task.area ?? ''))]
    .map(area => ({ key: area, label: areaLabel(area), ...progressOf(tasks.filter(task => (task.area ?? '') === area)) }))
    .filter(area => area.scope > 0)
    .sort((left, right) => right.scope - left.scope || left.label.localeCompare(right.label, 'pt-BR'));
  const open = tasks.filter(isOpen);
  return {
    ...overall,
    total: tasks.length,
    areas,
    remaining: open.length,
    overdue: open.filter(task => task.plannedDueAt && time(task.plannedDueAt) < now),
    openWithoutDue: open.filter(task => !task.plannedDueAt).length,
    delivered: tasks.filter(task => task.status === 'concluida' && inWindow(task.updatedAt, window)).sort((left, right) => time(right.updatedAt) - time(left.updatedAt)),
    upNext: tasks.filter(task => task.status === 'em_execucao' || task.status === 'pendente')
      .sort((left, right) => Number(right.status === 'em_execucao') - Number(left.status === 'em_execucao')
        || (left.priority ?? 99) - (right.priority ?? 99)
        || time(left.createdAt) - time(right.createdAt))
  };
}

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function attentionItems(report: ReturnType<typeof buildReport>) {
  const { counts } = report;
  return [
    counts.bloqueada && `${counted(counts.bloqueada, 'tarefa bloqueada', 'tarefas bloqueadas')} para destravar`,
    counts.em_revisao && `${counted(counts.em_revisao, 'tarefa aguardando', 'tarefas aguardando')} revisão`,
    report.overdue.length && `${counted(report.overdue.length, 'tarefa', 'tarefas')} com prazo vencido`,
    report.openWithoutDue && `${counted(report.openWithoutDue, 'tarefa em aberto', 'tarefas em aberto')} sem prazo planejado`
  ].filter((item): item is string => Boolean(item));
}

export function headline(report: ReturnType<typeof buildReport>) {
  if (!report.total) return 'Este projeto ainda não tem tarefas.';
  if (!report.scope) return 'Todas as tarefas deste projeto foram canceladas.';
  const first = `${report.completed} de ${report.scope} ${report.scope === 1 ? 'tarefa concluída' : 'tarefas concluídas'} (${report.percent}%).`;
  if (!report.remaining) return `${first} Não há trabalho em aberto.`;
  return `${first} ${report.remaining === 1 ? 'Resta 1 em aberto' : `Restam ${report.remaining} em aberto`}.`;
}

const normalize = (value: string) => value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase('pt-BR');

export function filterReportTasks(tasks: Task[], filters: ReportFilters) {
  const search = normalize(filters.search.trim());
  return tasks.filter(task => (!search || normalize(task.name).includes(search))
    && (!filters.status || task.status === filters.status)
    && (!filters.area || (task.area ?? '') === filters.area)
    && (!filters.type || (task.type ?? 'feature') === filters.type));
}

export function groupReportTasks(tasks: Task[], groupBy: ReportGroupBy, featureNames: ReadonlyMap<string, string>): ReportGroup[] {
  const groups = new Map<string, ReportGroup>();
  for (const task of tasks) {
    const key = groupBy === 'status' ? task.status : groupBy === 'area' ? task.area ?? '' : groupBy === 'feature' ? task.featureId ?? '' : task.responsible?.trim() ?? '';
    const label = groupBy === 'status' ? statusLabels[key] ?? key
      : groupBy === 'area' ? areaLabel(key)
        : groupBy === 'feature' ? (key ? featureNames.get(key) ?? 'Feature sem nome' : 'Sem feature')
          : key ? personName(key) : 'Sem responsável';
    const group = groups.get(key) ?? { key, label, tasks: [] };
    group.tasks.push(task);
    groups.set(key, group);
  }
  const rank = (key: string) => { const index = reportStatusOrder.indexOf(key); return index < 0 ? reportStatusOrder.length : index; };
  return [...groups.values()].sort((left, right) => groupBy === 'status'
    ? rank(left.key) - rank(right.key)
    : Number(!left.key) - Number(!right.key) || left.label.localeCompare(right.label, 'pt-BR'));
}

export const typeOptions = (tasks: Task[]) => [...new Set(tasks.map(task => task.type ?? 'feature'))]
  .map(value => ({ value, label: typeLabel(value) }))
  .sort((left, right) => left.label.localeCompare(right.label, 'pt-BR'));

export function formatGeneratedAt(value: number | Date) {
  return new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeStyle: 'short' }).format(value);
}
