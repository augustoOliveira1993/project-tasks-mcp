import type { Task } from '../../api';

export type ReportAudience = 'executive' | 'client' | 'technical';
export type ReportPeriod = 'all' | '7' | '30' | 'custom';
export type ReportSection = 'summary' | 'indicators' | 'deliveries' | 'next' | 'risks' | 'tasks';
export type ReportConfig = {
  audience: ReportAudience;
  period: ReportPeriod;
  /** Datas no formato do campo `date` (AAAA-MM-DD), só no período personalizado. */
  from: string;
  to: string;
  featureId: string;
  area: string;
  compare: boolean;
  sections: Record<ReportSection, boolean>;
};
/** Intervalo [start, end) em milissegundos; `null` significa sem limite. */
export type ReportWindow = { start: number | null; end: number | null };

export const audiences: Array<{ value: ReportAudience; label: string; hint: string }> = [
  { value: 'executive', label: 'Executivo', hint: 'Resultado, riscos e próximos passos' },
  { value: 'client', label: 'Cliente', hint: 'Entregas sem prefixos técnicos nem riscos internos' },
  { value: 'technical', label: 'Equipe técnica', hint: 'Tudo, com a lista completa de tarefas' }
];

export const sectionOptions: Array<{ value: ReportSection; label: string }> = [
  { value: 'summary', label: 'Resumo em uma frase' },
  { value: 'indicators', label: 'Indicadores e progresso por área' },
  { value: 'deliveries', label: 'Entregas' },
  { value: 'next', label: 'Próximos passos' },
  { value: 'risks', label: 'Pontos de atenção' },
  { value: 'tasks', label: 'Lista completa de tarefas (anexo)' }
];

export const audienceSections: Record<ReportAudience, Record<ReportSection, boolean>> = {
  executive: { summary: true, indicators: true, deliveries: true, next: true, risks: true, tasks: false },
  client: { summary: true, indicators: true, deliveries: true, next: true, risks: false, tasks: false },
  technical: { summary: true, indicators: true, deliveries: true, next: true, risks: true, tasks: true }
};

export const defaultConfig: ReportConfig = { audience: 'executive', period: 'all', from: '', to: '', featureId: '', area: '', compare: false, sections: audienceSections.executive };

const day = 86_400_000;
const parseDay = (value: string) => value ? new Date(`${value}T00:00:00`).getTime() : null;

export function periodWindow(config: ReportConfig, now: number): ReportWindow {
  if (config.period === 'all') return { start: null, end: null };
  if (config.period !== 'custom') return { start: now - Number(config.period) * day, end: now + 1 };
  const last = parseDay(config.to);
  return { start: parseDay(config.from), end: last === null ? null : last + day };
}

export const inWindow = (value: string | undefined, window: ReportWindow) => {
  if (window.start === null && window.end === null) return true;
  const time = value ? new Date(value).getTime() : NaN;
  return !Number.isNaN(time) && (window.start === null || time >= window.start) && (window.end === null || time < window.end);
};

/** Feature e área recortam o relatório inteiro; o período vale só para entregas e comparação. */
export const applyScope = (tasks: Task[], config: ReportConfig) => tasks.filter(task =>
  (!config.featureId || task.featureId === config.featureId) && (!config.area || (task.area ?? '') === config.area));

/** Sem data de conclusão na tarefa, a entrega é datada pela última atualização. */
export function comparePeriods(tasks: Task[], config: ReportConfig, now: number) {
  const current = periodWindow(config, now);
  if (!config.compare || current.start === null) return null;
  const end = current.end ?? now + 1;
  const previous = { start: current.start - (end - current.start), end: current.start };
  const count = (window: ReportWindow) => ({
    delivered: tasks.filter(task => task.status === 'concluida' && inWindow(task.updatedAt, window)).length,
    created: tasks.filter(task => inWindow(task.createdAt, window)).length
  });
  return { current: count({ start: current.start, end }), previous: count(previous) };
}

export function comparisonLines({ current, previous }: NonNullable<ReturnType<typeof comparePeriods>>) {
  const line = (label: string, now: number, before: number) => {
    const delta = now - before;
    return `${label}: ${now} (período anterior: ${before}, ${delta > 0 ? `+${delta}` : delta})`;
  };
  return [line('Entregas', current.delivered, previous.delivered), line('Tarefas criadas', current.created, previous.created)];
}

export function periodLabel(config: ReportConfig) {
  const date = (value: string) => value.split('-').reverse().join('/');
  if (config.period === 'all') return 'Todo o histórico';
  if (config.period !== 'custom') return `Últimos ${config.period} dias`;
  if (config.from && config.to) return `De ${date(config.from)} a ${date(config.to)}`;
  if (config.from) return `Desde ${date(config.from)}`;
  return config.to ? `Até ${date(config.to)}` : 'Todo o histórico';
}

/** Para o cliente, tira etiquetas como "[concluida]" e "fix(api):" do começo do título. */
export function displayName(name: string, audience: ReportAudience) {
  if (audience !== 'client') return name;
  const clean = name.replace(/^\s*(?:(?:\[[^\]]*\]|(?:feat|fix|chore|docs|refactor|test|perf|build|ci|style)(?:\([^)]*\))?!?:)\s*)+/i, '').trim();
  return clean ? clean[0].toLocaleUpperCase('pt-BR') + clean.slice(1) : name;
}
