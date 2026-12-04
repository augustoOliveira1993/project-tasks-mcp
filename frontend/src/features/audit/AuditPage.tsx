import { useEffect, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { request } from '../../api';
import { ErrorNotice } from '../../components/ui/ErrorNotice';
import { MarkdownView } from '../../components/ui/MarkdownView';
import { SkeletonRows } from '../../components/ui/skeleton';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table';
import { saveBlob } from '../files/files-model';
import {
  AUDIT_EXPORT_LIMIT, auditEventsToCsv, auditEventsToJson, auditQueryString, emptyAuditFilters,
  type AuditEvent, type AuditEventDetail, type AuditFacets, type AuditFilters
} from './audit-model';

type Page = { items: AuditEvent[]; next: string | null };
const label = 'grid min-w-0 gap-1 text-ui-xs font-semibold text-[#596576]';
const control = 'h-9 w-full min-w-0 rounded-[7px] border border-[#e0e5ee] bg-white px-2.5 text-ui-xs text-[#394558]';
const zone = 'America/Sao_Paulo';
const when = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'medium', timeZone: zone }).format(date);
};

function FacetSelect({ id, text, value, options, onChange }: { id: string; text: string; value: string; options: string[]; onChange: (value: string) => void }) {
  return <label className={label} htmlFor={id}>{text}
    <select id={id} className={control} value={value} onChange={event => onChange(event.target.value)}>
      <option value="">Todos</option>
      {options.map(option => <option key={option} value={option}>{option}</option>)}
    </select>
  </label>;
}

export function AuditPage({ token, nonce, projects }: { token: string; nonce: string; projects: Array<{ _id: string; name: string }> }) {
  const [draft, setDraft] = useState<AuditFilters>(emptyAuditFilters);
  const [filters, setFilters] = useState<AuditFilters>(emptyAuditFilters);
  const [selectedId, setSelectedId] = useState('');
  const [exporting, setExporting] = useState('');
  const [exportError, setExportError] = useState('');

  const facets = useQuery({ queryKey: ['audit-facets', nonce], enabled: Boolean(token && nonce), staleTime: 60_000, queryFn: () => request<AuditFacets>(token, '/admin/audit/facets') });
  const events = useInfiniteQuery({
    queryKey: ['audit-events', nonce, filters],
    enabled: Boolean(token && nonce),
    initialPageParam: null as string | null,
    getNextPageParam: (last: Page) => last.next,
    queryFn: ({ pageParam }) => request<Page>(token, `/admin/audit/events?${auditQueryString(filters, { after: pageParam, limit: 50 })}`)
  });
  const rows = events.data?.pages.flatMap(page => page.items) ?? [];
  const patch = (key: keyof AuditFilters) => (value: string) => setDraft(current => ({ ...current, [key]: value }));

  async function exportAll(format: 'csv' | 'json') {
    setExporting(format); setExportError('');
    try {
      const all: AuditEvent[] = [];
      let after: string | null = null;
      do {
        const page: Page = await request<Page>(token, `/admin/audit/events?${auditQueryString(filters, { after, limit: 200 })}`);
        all.push(...page.items);
        after = page.next;
      } while (after && all.length < AUDIT_EXPORT_LIMIT);
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      if (format === 'csv') saveBlob(new Blob([auditEventsToCsv(all)], { type: 'text/csv;charset=utf-8' }), `auditoria-${stamp}.csv`);
      else saveBlob(new Blob([auditEventsToJson(all)], { type: 'application/json;charset=utf-8' }), `auditoria-${stamp}.json`);
    } catch (error) { setExportError(error instanceof Error ? error.message : 'Falha ao exportar.'); }
    finally { setExporting(''); }
  }

  return <section className="grid min-w-0 gap-4" aria-label="Auditoria do MCP">
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div>
        <p className="mb-1.5 font-display text-[9px] font-bold tracking-[.11em] text-[#7180d8] uppercase">Sistema</p>
        <h1 className="mb-1.5 font-display text-[length:clamp(21px,2vw,27px)] font-extrabold tracking-[-.045em] text-foreground">Auditoria</h1>
        <p className="max-w-3xl text-ui-sm text-muted-strong">Registro de tudo que foi feito no MCP: chamadas de ferramentas, mudanças de status, edições, automação e transferências. Segredos são ocultados.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => void events.refetch()} disabled={events.isFetching}>Atualizar</Button>
        <Button variant="outline" onClick={() => void exportAll('csv')} disabled={Boolean(exporting)}>{exporting === 'csv' ? 'Exportando…' : 'Exportar CSV'}</Button>
        <Button variant="outline" onClick={() => void exportAll('json')} disabled={Boolean(exporting)}>{exporting === 'json' ? 'Exportando…' : 'Exportar JSON'}</Button>
      </div>
    </div>
    {exportError && <ErrorNotice error={exportError} />}

    <form className="grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] items-end gap-3 rounded-xl border border-border bg-card p-4" onSubmit={event => { event.preventDefault(); setFilters(draft); }}>
      <label className={`${label} col-span-2 max-[420px]:col-span-1`} htmlFor="audit-search">Busca
        <Input id="audit-search" value={draft.search} placeholder="Resumo, detalhe, ferramenta, autor…" onChange={event => patch('search')(event.target.value)} />
      </label>
      <label className={label} htmlFor="audit-project">Projeto
        <select id="audit-project" className={control} value={draft.projectId} onChange={event => patch('projectId')(event.target.value)}>
          <option value="">Todos</option>
          {projects.map(project => <option key={project._id} value={project._id}>{project.name}</option>)}
        </select>
      </label>
      <label className={label} htmlFor="audit-task">ID da tarefa<Input id="audit-task" value={draft.taskId} placeholder="UUID" onChange={event => patch('taskId')(event.target.value)} /></label>
      <label className={label} htmlFor="audit-author">Autor / e-mail<Input id="audit-author" value={draft.author} onChange={event => patch('author')(event.target.value)} /></label>
      <label className={label} htmlFor="audit-credential">ID da credencial<Input id="audit-credential" value={draft.credentialId} placeholder="UUID" onChange={event => patch('credentialId')(event.target.value)} /></label>
      <FacetSelect id="audit-tool" text="Ferramenta" value={draft.tool} options={facets.data?.tools ?? []} onChange={patch('tool')} />
      <FacetSelect id="audit-action" text="Ação" value={draft.action} options={facets.data?.actions ?? []} onChange={patch('action')} />
      <FacetSelect id="audit-origin" text="Origem" value={draft.origin} options={facets.data?.origins ?? []} onChange={patch('origin')} />
      <label className={label} htmlFor="audit-from">De<input id="audit-from" type="date" className={control} value={draft.from} onChange={event => patch('from')(event.target.value)} /></label>
      <label className={label} htmlFor="audit-to">Até<input id="audit-to" type="date" className={control} value={draft.to} onChange={event => patch('to')(event.target.value)} /></label>
      <div className="flex gap-2">
        <Button type="submit">Filtrar</Button>
        <Button type="button" variant="ghost" onClick={() => { setDraft(emptyAuditFilters); setFilters(emptyAuditFilters); }}>Limpar</Button>
      </div>
    </form>

    {events.isError ? <ErrorNotice error={events.error} /> : events.isPending ? <SkeletonRows /> : !rows.length
      ? <p className="rounded-xl border border-border bg-card p-6 text-sm text-muted-foreground">Nenhum evento encontrado para os filtros atuais.</p>
      : <div className="min-w-0 overflow-x-auto rounded-xl border border-border bg-card">
        <Table>
          <TableHeader><TableRow><TableHead>Data</TableHead><TableHead>Projeto</TableHead><TableHead>Tarefa</TableHead><TableHead>Autor</TableHead><TableHead>Origem</TableHead><TableHead>Ferramenta / ação</TableHead><TableHead>Resumo</TableHead></TableRow></TableHeader>
          <TableBody>
            {rows.map(row => <TableRow key={row._id} className="cursor-pointer" tabIndex={0} onClick={() => setSelectedId(row._id)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelectedId(row._id); } }}>
              <TableCell className="whitespace-nowrap">{when(row.at)}</TableCell>
              <TableCell className="max-w-[180px] truncate">{row.projectName ?? '—'}</TableCell>
              <TableCell className="max-w-[200px] truncate">{row.taskName ?? row.taskId ?? '—'}</TableCell>
              <TableCell className="max-w-[200px] truncate">{row.author ?? '—'}</TableCell>
              <TableCell className="whitespace-nowrap">{row.origin ?? '—'}</TableCell>
              <TableCell className="max-w-[200px] truncate font-mono text-[10.5px]">{row.toolName ?? row.action ?? '—'}</TableCell>
              <TableCell className="max-w-[320px] truncate">{row.summary ?? '—'}</TableCell>
            </TableRow>)}
          </TableBody>
        </Table>
        <div className="flex items-center justify-between gap-3 border-t border-border p-3 text-ui-xs text-muted-foreground">
          <span>{rows.length} eventos carregados</span>
          {events.hasNextPage && <Button variant="outline" size="sm" onClick={() => void events.fetchNextPage()} disabled={events.isFetchingNextPage}>{events.isFetchingNextPage ? 'Carregando…' : 'Carregar mais'}</Button>}
        </div>
      </div>}

    <AuditDetailDialog token={token} nonce={nonce} eventId={selectedId} onClose={() => setSelectedId('')} />
  </section>;
}

function AuditDetailDialog({ token, nonce, eventId, onClose }: { token: string; nonce: string; eventId: string; onClose: () => void }) {
  const detail = useQuery({ queryKey: ['audit-event', nonce, eventId], enabled: Boolean(eventId), queryFn: () => request<AuditEventDetail>(token, `/admin/audit/events/${encodeURIComponent(eventId)}`) });
  const [json, setJson] = useState('');
  useEffect(() => { setJson(detail.data ? JSON.stringify(detail.data.data, null, 2) ?? '' : ''); }, [detail.data]);
  const event = detail.data;
  const field = (name: string, value: string | null | undefined) => <div className="grid gap-0.5"><dt className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{name}</dt><dd className="break-words text-ui-sm">{value || '—'}</dd></div>;
  return <Dialog open={Boolean(eventId)} onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[88vh] max-w-3xl overflow-hidden">
      <DialogHeader><DialogTitle>Detalhe do evento</DialogTitle><DialogDescription>{event ? when(event.at) : 'Carregando…'}</DialogDescription></DialogHeader>
      <div className="grid min-h-0 gap-4 overflow-y-auto pr-1">
        {detail.isError ? <ErrorNotice error={detail.error} /> : !event ? <SkeletonRows /> : <>
          <dl className="grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
            {field('Resumo', event.summary)}{field('Projeto', event.projectName ?? event.projectId)}
            {field('Tarefa', event.taskName ?? event.taskId)}{field('Autor', event.author)}
            {field('Origem', event.origin)}{field('Agente / cliente', event.agent)}
            {field('Ferramenta', event.toolName)}{field('Ação', event.action)}
            {field('Tipo', event.kind)}{field('Credencial', event.credential ? `${event.credential.userId ?? event.credentialId} (${event.credential.scope ?? '—'}${event.credential.revoked ? ', revogada' : ''})` : event.credentialId)}
            {field('ID do evento', event._id)}{field('Entidade', event.entityId)}
          </dl>
          {event.detail && <div className="grid gap-1"><h3 className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Detalhe</h3><div className="rounded-lg border border-border p-3"><MarkdownView content={event.detail} variant="event" /></div></div>}
          <div className="grid gap-1"><h3 className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Dados (segredos ocultos)</h3>
            <div className="max-h-72 overflow-auto rounded-lg border border-border bg-muted/30"><pre className="p-3 font-mono text-[11px] whitespace-pre-wrap break-words">{json || 'null'}</pre></div></div>
        </>}
      </div>
    </DialogContent>
  </Dialog>;
}
