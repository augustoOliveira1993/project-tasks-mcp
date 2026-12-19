import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { allRecords, type Task } from '../../api';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { ErrorNotice } from '../../components/ui/ErrorNotice';
import { SkeletonRows } from '../../components/ui/skeleton';
import { TaskLink, TasksLink } from '../../components/ui/Links';
import { eyebrow } from '../../components/ui/classes';
import { areaLabel, typeLabel } from '../../lib/labels';
import { TaskStatusBadge } from '../tasks/components/TaskStatusBadge';
import { statusLabels } from '../tasks/status';
import { applyScope, audiences, comparePeriods, comparisonLines, defaultConfig, displayName, periodLabel, periodWindow, type ReportConfig } from './report-config';
import { ReportConfigDialog } from './ReportConfigDialog';
import { ReportExportDialog } from './ReportExportDialog';
import { ReportPresentation } from './ReportPresentation';
import { buildReport, filterReportTasks, formatGeneratedAt, groupReportTasks, headline, reportStatusOrder, typeOptions, type ReportFilters, type ReportGroupBy } from './report-model';

type ReportView = 'overview' | 'tasks';
type ProjectReportPageProps = {
  token: string;
  nonce: string;
  projectId: string;
  projectName: string;
  tasks: Task[];
  updatedAt?: number;
  isPending: boolean;
  isError: boolean;
  error?: unknown;
  refreshing?: boolean;
  initialView?: ReportView;
  onRefresh: () => void;
  onOpenTask: (task: Task) => void;
  onShowMarkdown: () => void;
};

const card = 'min-w-0 rounded-xl border border-border bg-card p-5';
const cardTitle = 'font-display text-ui-lg font-bold';
const cardHint = 'mt-1 text-ui-sm text-muted-strong';
const field = 'flex min-w-0 flex-col gap-1 text-ui-sm font-semibold text-muted-strong';
const control = 'h-11 w-full min-w-0 rounded-ui-md border border-line-strong bg-surface px-3 text-ui-md font-medium text-ink';
const row = 'flex items-center justify-between gap-3 border-t border-line py-2.5 text-ui-md';
const pageSize = 15;

// Cada segmento tem cor e legenda próprias; o resumo em texto vai no aria-label.
const segments = [
  { status: 'concluida', color: 'bg-[#197c5b]' },
  { status: 'em_execucao', color: 'bg-[#4050c4]' },
  { status: 'em_revisao', color: 'bg-[#d99a2b]' },
  { status: 'bloqueada', color: 'bg-[#bd4c55]' },
  { status: 'pendente', color: 'bg-[#c3cad8]' }
];

function Metric({ label, value, hint, tone = 'text-ink' }: { label: string; value: ReactNode; hint: string; tone?: string }) {
  return <div className={card}>
    <p className="text-ui-md text-muted-strong">{label}</p>
    <p className={`mt-1 font-display text-4xl font-extrabold tabular-nums ${tone}`}>{value}</p>
    <p className="text-ui-sm text-muted-strong">{hint}</p>
  </div>;
}

function TaskRows({ tasks, empty, audience, onOpenTask }: { tasks: Task[]; empty: string; audience: ReportConfig['audience']; onOpenTask: (task: Task) => void }) {
  if (!tasks.length) return <p className="border-t border-line pt-3 text-ui-md text-muted-strong">{empty}</p>;
  return <ul>{tasks.map(task => <li key={task._id} className={row}>
    <TaskLink taskId={task._id} name={task.name} onOpen={() => onOpenTask(task)}>{displayName(task.name, audience)}</TaskLink>
    <Badge variant="muted">{typeLabel(task.type ?? 'feature')}</Badge>
  </li>)}</ul>;
}

function Overview({ tasks, config, onOpenTask }: { tasks: Task[]; config: ReportConfig; onOpenTask: (task: Task) => void }) {
  const now = Date.now();
  const report = buildReport(tasks, now, periodWindow(config, now));
  const comparison = comparePeriods(tasks, config, now);
  const { sections, audience } = config;
  const { counts } = report;
  return <div className="grid gap-4">
    {sections.summary && <section className="rounded-xl border border-[#cfd4f7] bg-accent p-5" aria-labelledby="report-headline">
      <h2 id="report-headline" className={eyebrow}>EM UMA FRASE</h2>
      <p className="font-display text-ui-xl font-bold">{headline(report)}</p>
    </section>}

    {comparison && <section className={card} aria-labelledby="report-compare">
      <h2 id="report-compare" className={`${cardTitle} mb-3`}>Comparação com o período anterior</h2>
      <ul>{comparisonLines(comparison).map(line => <li key={line} className={row}>{line}</li>)}</ul>
    </section>}

    {sections.indicators && <div className="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-4">
      <Metric label="Conclusão" value={`${report.percent}%`} hint={`${report.completed} de ${report.scope} tarefas`} tone="text-tone-green" />
      <Metric label="Pendentes" value={counts.pendente} hint="ainda não iniciadas" />
      <Metric label="Em execução" value={counts.em_execucao} hint="em andamento agora" tone="text-tone-blue" />
      <Metric label="Em revisão" value={counts.em_revisao} hint="aguardando aprovação" tone="text-tone-amber" />
      <Metric label="Bloqueadas" value={counts.bloqueada} hint={counts.bloqueada ? 'com impedimento' : 'nenhum impedimento'} tone={counts.bloqueada ? 'text-tone-red' : 'text-ink'} />
    </div>}

    <div className={`grid gap-4 ${sections.indicators && sections.risks ? 'xl:grid-cols-[3fr_2fr]' : ''}`}>
      {sections.indicators && <section className={card} aria-labelledby="report-areas">
        <h2 id="report-areas" className={cardTitle}>Progresso por área</h2>
        <p className={`${cardHint} mb-4`}>Cada barra representa todas as tarefas da área, sem as canceladas.</p>
        {report.areas.map(area => <div key={area.key} className="mb-4">
          <div className="mb-1.5 flex flex-wrap justify-between gap-2 text-ui-md">
            <strong>{area.label}</strong>
            <span className="text-muted-strong tabular-nums">{area.completed} de {area.scope} · {area.percent}%</span>
          </div>
          <div role="img" aria-label={`${area.label}: ${segments.map(item => `${statusLabels[item.status]} ${area.counts[item.status]}`).join(', ')}`} className="flex h-3.5 gap-0.5 overflow-hidden rounded-full bg-muted">
            {segments.map(item => area.counts[item.status] > 0 && <div key={item.status} className={item.color} style={{ width: `${area.counts[item.status] * 100 / area.scope}%` }} />)}
          </div>
        </div>)}
        <ul className="flex flex-wrap gap-4 text-ui-sm text-muted-strong">
          {segments.map(item => <li key={item.status} className="flex items-center gap-1.5"><span aria-hidden="true" className={`size-2.5 rounded-sm ${item.color}`} />{statusLabels[item.status]}</li>)}
        </ul>
      </section>}

      {sections.risks && <section className={card} aria-labelledby="report-attention">
        <h2 id="report-attention" className={cardTitle}>Atenção</h2>
        <p className={`${cardHint} mb-3`}>O que pede decisão.</p>
        <ul>
          {counts.bloqueada > 0 && <li className={row}><span>{counts.bloqueada} bloqueada(s)</span><TasksLink filters={{ status: 'bloqueada' }}>Ver</TasksLink></li>}
          {counts.em_revisao > 0 && <li className={row}><span>{counts.em_revisao} aguardando revisão</span><TasksLink filters={{ status: 'em_revisao' }}>Revisar</TasksLink></li>}
          {report.overdue.length > 0 && <li className={row}><span>{report.overdue.length} com prazo vencido</span></li>}
          {report.openWithoutDue > 0 && <li className={row}><span>{report.openWithoutDue} em aberto sem prazo planejado</span></li>}
          {!counts.bloqueada && !counts.em_revisao && !report.overdue.length && !report.openWithoutDue && <li className={row}>Nada exige atenção no momento.</li>}
        </ul>
      </section>}
    </div>

    <div className={`grid gap-4 ${sections.deliveries && sections.next ? 'xl:grid-cols-[3fr_2fr]' : ''}`}>
      {sections.deliveries && <section className={card} aria-labelledby="report-delivered">
        <h2 id="report-delivered" className={cardTitle}>Entregas</h2>
        <p className={`${cardHint} mb-3`}>{config.period === 'all' ? 'Concluídas atualizadas mais recentemente.' : `${periodLabel(config)}, pela última atualização.`}</p>
        <TaskRows tasks={report.delivered.slice(0, config.period === 'all' ? 6 : 15)} audience={audience} empty={config.period === 'all' ? 'Nenhuma tarefa concluída ainda.' : 'Nenhuma tarefa concluída neste período.'} onOpenTask={onOpenTask} />
      </section>}
      {sections.next && <section className={card} aria-labelledby="report-next">
        <h2 id="report-next" className={cardTitle}>Próximas na fila</h2>
        <p className={`${cardHint} mb-3`}>Em execução primeiro, depois por prioridade.</p>
        <TaskRows tasks={report.upNext.slice(0, 5)} audience={audience} empty="Não há tarefas na fila." onOpenTask={onOpenTask} />
      </section>}
    </div>
  </div>;
}

function Select({ label, value, onChange, options }: { label: string; value: string; onChange: (value: string) => void; options: Array<{ value: string; label: string }> }) {
  return <label className={field}>{label}
    <select className={control} value={value} onChange={event => onChange(event.target.value)}>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  </label>;
}

function TaskList({ tasks, featureNames, onOpenTask }: { tasks: Task[]; featureNames: ReadonlyMap<string, string>; onOpenTask: (task: Task) => void }) {
  const [filters, setFilters] = useState<ReportFilters>({ search: '', status: '', area: '', type: '' });
  const [groupBy, setGroupBy] = useState<ReportGroupBy>('status');
  const [limits, setLimits] = useState<Record<string, number>>({});
  const set = (patch: Partial<ReportFilters>) => setFilters(current => ({ ...current, ...patch }));
  const groups = groupReportTasks(filterReportTasks(tasks, filters), groupBy, featureNames);
  const areas = [...new Set(tasks.map(task => task.area).filter((area): area is string => Boolean(area)))];
  return <div className="grid gap-4">
    <div className="grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-3">
      <label className={field}>Buscar<input type="search" className={control} placeholder="Nome da tarefa" value={filters.search} onChange={event => set({ search: event.target.value })} /></label>
      <Select label="Agrupar por" value={groupBy} onChange={value => { setGroupBy(value as ReportGroupBy); setLimits({}); }} options={[{ value: 'status', label: 'Status' }, { value: 'area', label: 'Área' }, { value: 'feature', label: 'Feature' }, { value: 'responsible', label: 'Responsável' }]} />
      <Select label="Status" value={filters.status} onChange={status => set({ status })} options={[{ value: '', label: 'Todos' }, ...reportStatusOrder.map(value => ({ value, label: statusLabels[value] }))]} />
      <Select label="Área" value={filters.area} onChange={area => set({ area })} options={[{ value: '', label: 'Todas' }, ...areas.map(value => ({ value, label: areaLabel(value) }))]} />
      <Select label="Tipo" value={filters.type} onChange={type => set({ type })} options={[{ value: '', label: 'Todos' }, ...typeOptions(tasks)]} />
    </div>
    {!groups.length && <p className={`${card} text-ui-md text-muted-strong`} role="status">Nenhuma tarefa corresponde aos filtros.</p>}
    {groups.map(group => {
      const limit = limits[group.key] ?? pageSize;
      return <section key={group.key} className={card} aria-label={group.label}>
        <h2 className={`${cardTitle} mb-3`}>{group.label} · <span className="tabular-nums">{group.tasks.length}</span></h2>
        <div className="overflow-x-auto">
          <table className="w-full text-ui-md">
            <thead><tr className="border-b border-line text-left text-ui-sm text-muted-strong">
              <th scope="col" className="py-2 pr-3 font-semibold sm:w-[58%]">Tarefa</th>
              <th scope="col" className="py-2 pr-3 font-semibold">Status</th>
              <th scope="col" className="hidden py-2 pr-3 font-semibold sm:table-cell">Tipo</th>
              <th scope="col" className="hidden py-2 font-semibold sm:table-cell">Área</th>
            </tr></thead>
            <tbody>{group.tasks.slice(0, limit).map(task => <tr key={task._id} className="border-b border-line last:border-0">
              <th scope="row" className="py-2.5 pr-3 text-left font-medium"><TaskLink taskId={task._id} name={task.name} onOpen={() => onOpenTask(task)}>{task.name}</TaskLink></th>
              <td className="py-2.5 pr-3"><TaskStatusBadge status={task.status} /></td>
              <td className="hidden py-2.5 pr-3 sm:table-cell"><Badge variant="muted">{typeLabel(task.type ?? 'feature')}</Badge></td>
              <td className="hidden py-2.5 sm:table-cell">{areaLabel(task.area)}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {group.tasks.length > limit && <div className="mt-3 flex justify-center">
          <Button variant="outline" onClick={() => setLimits(current => ({ ...current, [group.key]: limit + pageSize * 2 }))}>Mostrar mais ({group.tasks.length - limit} restantes)</Button>
        </div>}
      </section>;
    })}
  </div>;
}

export function ProjectReportPage({ token, nonce, projectId, projectName, tasks, updatedAt, isPending, isError, error, refreshing, initialView = 'overview', onRefresh, onOpenTask, onShowMarkdown }: ProjectReportPageProps) {
  const [view, setView] = useState<ReportView>(initialView);
  const [exporting, setExporting] = useState(false);
  const [presenting, setPresenting] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [config, setConfig] = useState<ReportConfig>(defaultConfig);
  const scoped = applyScope(tasks, config);
  const areas = [...new Set(tasks.map(task => task.area).filter((area): area is string => Boolean(area)))];
  // Só os nomes das features; o agrupamento continua funcionando se a consulta falhar.
  const features = useQuery({
    queryKey: ['report-features', nonce, projectId],
    queryFn: () => allRecords<{ _id: string; name: string }>(token, { kind: 'feature', projectId, archived: false })
  });
  const featureNames = new Map((features.data ?? []).map(feature => [feature._id, feature.name]));
  return <section className="grid min-w-0 gap-4" aria-labelledby="report-title">
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div>
        <p className={eyebrow}>RELATÓRIO DO PROJETO</p>
        <h1 id="report-title" className="mb-1 font-display text-[length:clamp(21px,2vw,27px)] font-extrabold tracking-[-.045em]">{projectName}</h1>
        {!isPending && !isError && <p className="text-ui-sm text-muted-strong">{scoped.length} tarefa(s){updatedAt ? ` · dados de ${formatGeneratedAt(updatedAt)}` : ''} · {periodLabel(config).toLowerCase()}, sem arquivadas · público: {audiences.find(item => item.value === config.audience)!.label.toLowerCase()}{config.featureId ? ` · ${featureNames.get(config.featureId) ?? 'feature'}` : ''}{config.area ? ` · ${areaLabel(config.area)}` : ''}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={onRefresh} disabled={refreshing}>{refreshing ? 'Atualizando…' : 'Atualizar'}</Button>
        <Button variant="outline" onClick={() => setConfiguring(true)} disabled={isPending || isError}>Configurar</Button>
        <Button variant="outline" onClick={onShowMarkdown}>Ver em Markdown</Button>
        <Button variant="outline" onClick={() => setPresenting(true)} disabled={isPending || isError || !scoped.length}>Apresentar</Button>
        <Button onClick={() => setExporting(true)} disabled={isPending || isError}>Exportar</Button>
      </div>
    </header>
    <div className="flex gap-1" role="group" aria-label="Seções do relatório">
      {([['overview', 'Visão geral'], ['tasks', 'Tarefas']] as const).map(([value, label]) => <Button key={value} variant={view === value ? 'secondary' : 'ghost'} aria-pressed={view === value} onClick={() => setView(value)}>{label}</Button>)}
    </div>
    {isPending ? <SkeletonRows rows={6} label="Gerando relatório…" />
      : isError ? <ErrorNotice error={error} onRetry={onRefresh} retrying={refreshing} title="Não foi possível gerar o relatório" />
        : view === 'overview' ? <Overview tasks={scoped} config={config} onOpenTask={onOpenTask} />
          : <TaskList tasks={scoped} featureNames={featureNames} onOpenTask={onOpenTask} />}
    {configuring && <ReportConfigDialog config={config} areas={areas} features={features.data ?? []} onClose={() => setConfiguring(false)} onApply={next => { setConfig(next); setConfiguring(false); }} />}
    {presenting && <ReportPresentation tasks={scoped} meta={{ projectName, generatedAt: updatedAt || Date.now(), featureNames, config }} onClose={() => setPresenting(false)} />}
    {exporting && <ReportExportDialog tasks={scoped} meta={{ projectName, generatedAt: updatedAt || Date.now(), featureNames, config }} onClose={() => setExporting(false)} />}
  </section>;
}
