import { useCallback, useMemo, useRef, useState, type DragEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { allRecords, downloadProjectFile, listProjectFiles, updateProjectFile, type ProjectFile, type ProjectFileGroup } from '../../api';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { ErrorNotice } from '../../components/ui/ErrorNotice';
import { notice } from '../../components/ui/classes';
import { errorMessage, formatDate } from '../../lib/format';
import { plural } from '../../lib/labels';
import { FileDetails } from './FileDetails';
import { FileActionsMenu, FileCard } from './FileGrid';
import { countByGroup, FILE_GROUPS, filterFiles, formatSize, saveBlob, sortFiles, type FileSort } from './files-model';
import { DeleteDialog, OrganizeDialog, PreviewDialog, RenameDialog, selectClass, UploadDialog, ZipDialog, type FeatureOption } from './FileDialogs';

const emptyBox = 'grid justify-items-start gap-2 rounded-ui-md border border-dashed border-line-strong bg-[#fbfcff] px-4 py-5 text-ui-sm text-muted-strong';
const chipBase = 'inline-flex min-h-10 items-center gap-2 rounded-full border px-3.5 text-ui-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const chipOn = 'border-[#cfd4f7] bg-indigo-50 text-indigo-700';
const chipOff = 'border-line-strong bg-white text-slate-600 hover:bg-[#f6f7fb]';
const toolbarSelect = `${selectClass} h-10! w-auto max-w-[260px]`;

const viewKey = 'project-tasks.files-view';

type Dialogs =
  | { kind: 'upload'; files: File[] }
  | { kind: 'organize'; files: ProjectFile[] }
  | { kind: 'rename'; file: ProjectFile }
  | { kind: 'delete'; files: ProjectFile[] }
  | { kind: 'zip'; files: ProjectFile[]; title: string; archiveName: string }
  | { kind: 'preview'; index: number }
  | null;

export function FilesPage({ token, nonce, projectId, projectName, notify }: { token: string; nonce: string; projectId: string; projectName: string; notify: (message: string, kind?: string) => void }) {
  const client = useQueryClient();
  const filesKey = ['project-files', nonce, projectId];
  const files = useQuery({ queryKey: filesKey, enabled: Boolean(token && nonce && projectId), queryFn: () => listProjectFiles(token, projectId) });
  const features = useQuery({
    queryKey: ['project-features', nonce, projectId],
    enabled: Boolean(token && nonce && projectId),
    queryFn: () => allRecords<FeatureOption>(token, { kind: 'feature', projectId, archived: false })
  });
  const [group, setGroup] = useState<ProjectFileGroup | 'all'>('all');
  const [featureFilter, setFeatureFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<FileSort>('recent');
  const [view, setView] = useState<'grid' | 'list'>(() => { try { return localStorage.getItem(viewKey) === 'list' ? 'list' : 'grid'; } catch { return 'grid'; } });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<ProjectFileGroup>>(new Set());
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [dragging, setDragging] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const detailOpener = useRef<HTMLElement | null>(null);
  const [undo, setUndo] = useState<{ message: string; run: () => Promise<void> } | null>(null);
  const [rowError, setRowError] = useState('');
  const dragDepth = useRef(0);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const featureList = features.data ?? [];
  const featureName = useCallback((id: string | null) => featureList.find(item => item._id === id)?.name ?? (id ? 'Feature removida' : null), [featureList]);
  const all = files.data ?? [];
  const counts = useMemo(() => countByGroup(all), [all]);
  const visible = useMemo(() => sortFiles(filterFiles(all, { group, featureId: featureFilter, search }), sort), [all, group, featureFilter, search, sort]);
  const selectedFiles = visible.filter(file => selected.has(file.id));
  const selectedHidden = [...selected].filter(id => !visible.some(file => file.id === id)).length;

  const refresh = () => client.invalidateQueries({ queryKey: filesKey });
  const toggle = (id: string) => setSelected(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const toggleMany = (items: ProjectFile[], on: boolean) => setSelected(current => { const next = new Set(current); for (const item of items) { if (on) next.add(item.id); else next.delete(item.id); } return next; });

  function showUndo(message: string, run: () => Promise<void>) {
    clearTimeout(undoTimer.current);
    setUndo({ message, run });
    undoTimer.current = setTimeout(() => setUndo(null), 8000);
  }

  function changeView(next: 'grid' | 'list') {
    setView(next);
    try { localStorage.setItem(viewKey, next); } catch { /* preferência vale só nesta sessão */ }
  }

  function featureBadge(file: ProjectFile) {
    const linked = featureName(file.featureId);
    return linked ? <span className="rounded-full bg-[#e2f4ea] px-2 py-0.5 font-bold text-[#1f7a4d]">Feature: {linked}</span>
      : <button type="button" className="min-h-7 rounded-full border border-dashed border-[#d8a24a] bg-[#fdf0d8] px-2.5 font-bold text-[#8a5200] hover:border-solid focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`Vincular ${file.name} a uma feature`} onClick={() => setDialog({ kind: 'organize', files: [file] })}>+ Vincular feature</button>;
  }

  function openDetails(file: ProjectFile) {
    detailOpener.current = document.activeElement as HTMLElement | null;
    setDetailId(file.id);
  }
  function closeDetails() {
    setDetailId(null);
    detailOpener.current?.focus();
  }
  async function linkFeature(file: ProjectFile, featureId: string | null) {
    const previous = file.featureId;
    await updateProjectFile(token, projectId, file.id, { featureId });
    await refresh();
    showUndo(featureId ? `${file.name} vinculado à feature.` : `${file.name} ficou sem feature.`, async () => { await updateProjectFile(token, projectId, file.id, { featureId: previous }); });
  }

  async function downloadOne(file: ProjectFile) {
    setRowError('');
    try { saveBlob(await downloadProjectFile(token, projectId, file.id), file.name); }
    catch (cause) { setRowError(`${file.name}: ${errorMessage(cause)}`); }
  }
  function downloadMany(items: ProjectFile[], title: string, archiveName: string) {
    if (items.length === 1) { void downloadOne(items[0]); return; }
    setDialog({ kind: 'zip', files: items, title, archiveName });
  }
  const slug = (value: string) => value.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'arquivos';

  function onDragEnter(event: DragEvent) { if (!event.dataTransfer.types.includes('Files')) return; dragDepth.current++; setDragging(true); }
  function onDragLeave() { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); }
  function onDrop(event: DragEvent) {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault(); dragDepth.current = 0; setDragging(false);
    setDialog({ kind: 'upload', files: Array.from(event.dataTransfer.files) });
  }

  const groupsToShow = FILE_GROUPS.filter(item => group === 'all' || item.id === group);
  const filtersActive = group !== 'all' || featureFilter !== 'all' || search.trim() !== '';
  const previewFiles = visible;
  const detail = all.find(file => file.id === detailId);
  const openPreview = (file: ProjectFile) => setDialog({ kind: 'preview', index: previewFiles.findIndex(entry => entry.id === file.id) });

  return <section className="relative grid min-w-0 gap-4" aria-label="Arquivos do projeto" onDragEnter={onDragEnter} onDragLeave={onDragLeave} onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={onDrop}>
    {dragging && <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-xl border-2 border-dashed border-primary bg-[#eef1ffcc] text-ui-sm font-bold text-primary" aria-hidden="true">Solte para anexar ao projeto</div>}
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><p className="mb-1.5 font-display text-[9px] leading-[normal] font-bold tracking-[.11em] text-[#7180d8] uppercase">Biblioteca</p>
        <h1 className="mb-1.5 font-display text-[length:clamp(21px,2vw,27px)] leading-[normal] font-extrabold tracking-[-.045em] text-foreground">Arquivos do projeto</h1>
        <p className="max-w-3xl text-ui-sm text-muted-strong">Spec, fluxos e telas de {projectName}. Vincule a uma feature para que as tarefas dela herdem os arquivos.</p></div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={!visible.length} onClick={() => downloadMany(visible, filtersActive ? 'Baixar arquivos filtrados' : 'Baixar todos os arquivos', slug(filtersActive && featureFilter !== 'all' && featureFilter !== 'none' ? featureName(featureFilter) ?? projectName : projectName))}>Baixar tudo (.zip)</Button>
        <Button type="button" onClick={() => setDialog({ kind: 'upload', files: [] })}>+ Anexar arquivos</Button>
      </div>
    </div>

    <div className="flex flex-wrap items-center gap-2">
      <label className="sr-only" htmlFor="files-search">Buscar por nome</label>
      <Input id="files-search" className="min-h-10 flex-1 basis-60 rounded-lg" type="search" placeholder="Buscar por nome…" value={search} onChange={event => setSearch(event.currentTarget.value)} />
      <label className="sr-only" htmlFor="files-feature-filter">Filtrar por feature</label>
      <select id="files-feature-filter" className={toolbarSelect} value={featureFilter} onChange={event => setFeatureFilter(event.currentTarget.value)}>
        <option value="all">Feature: todas</option>
        <option value="none">Sem feature ({counts.none})</option>
        {featureList.map(feature => <option key={feature._id} value={feature._id}>{feature.name}</option>)}
      </select>
      <label className="sr-only" htmlFor="files-sort">Ordenar</label>
      <select id="files-sort" className={toolbarSelect} value={sort} onChange={event => setSort(event.currentTarget.value as FileSort)}>
        <option value="recent">Mais recentes</option>
        <option value="name">Nome</option>
        <option value="size">Tamanho</option>
      </select>
      <div role="group" aria-label="Visualização" className="flex rounded-lg border border-line-strong bg-white p-0.5">
        {([['grid', 'Grade'], ['list', 'Lista']] as const).map(([value, label]) => <button key={value} type="button" aria-pressed={view === value} className={`h-9 rounded-md px-3 text-ui-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${view === value ? 'bg-indigo-50 text-indigo-700' : 'text-slate-600'}`} onClick={() => changeView(value)}>{label}</button>)}
      </div>
      {filtersActive && <Button type="button" variant="ghost" size="sm" onClick={() => { setGroup('all'); setFeatureFilter('all'); setSearch(''); }}>Limpar filtros</Button>}
    </div>

    {files.isPending ? <p className="text-ui-sm text-muted-strong" role="status">Carregando arquivos…</p>
      : files.isError ? <ErrorNotice error={files.error} onRetry={() => void files.refetch()} retrying={files.isFetching} title="Não foi possível carregar os arquivos" />
        : !all.length ? <div className={emptyBox}><strong className="text-ink-2">Nenhum arquivo ainda</strong><span>Anexe a spec, os fluxos e as telas para a equipe e a IA usarem. Você também pode arrastar arquivos para esta página.</span><Button type="button" onClick={() => setDialog({ kind: 'upload', files: [] })}>Anexar primeiro arquivo</Button></div>
          : <div className="grid min-w-0 gap-3">
            <div role="group" aria-label="Filtros rápidos" className="flex flex-wrap gap-2">
              {([{ id: 'all' as const, label: 'Todos', dot: '' }, ...FILE_GROUPS]).filter(item => item.id === 'all' || item.id === group || counts[item.id] > 0).map(item => <button key={item.id} type="button" aria-pressed={group === item.id} className={`${chipBase} ${group === item.id ? chipOn : chipOff}`} onClick={() => setGroup(item.id)}>
                {item.dot && <span className={`size-2.5 rounded-full ${item.dot}`} aria-hidden="true" />}{item.label}<span className="tabular-nums text-muted-strong">{counts[item.id]}</span>
              </button>)}
              {(counts.none > 0 || featureFilter === 'none') && <button type="button" aria-pressed={featureFilter === 'none'} className={`${chipBase} ${featureFilter === 'none' ? chipOn : chipOff}`} onClick={() => setFeatureFilter(featureFilter === 'none' ? 'all' : 'none')}>
                <span className="size-2.5 rounded-full bg-[#d99a2b]" aria-hidden="true" />Sem feature<span className="tabular-nums text-muted-strong">{counts.none}</span>
              </button>}
            </div>

            <div className="flex min-w-0 items-start gap-3">
            <div className="grid min-w-0 flex-1 content-start gap-3">
              {selected.size > 0 && <div className="flex flex-wrap items-center gap-2 rounded-ui-sm border border-primary bg-[#eef1ff] px-3 py-2 text-ui-sm" role="region" aria-label="Ações em lote">
                <strong>{plural(selected.size, 'selecionado', 'selecionados')}</strong>{selectedHidden > 0 && <span className="text-ui-xs text-muted-strong">({selectedHidden} fora do filtro atual)</span>}
                <Button type="button" variant="outline" size="sm" disabled={!selectedFiles.length} onClick={() => downloadMany(selectedFiles, `Baixar ${plural(selectedFiles.length, 'arquivo', 'arquivos')}`, slug(projectName))}>⤓ Baixar (.zip)</Button>
                <Button type="button" variant="outline" size="sm" disabled={!selectedFiles.length} onClick={() => setDialog({ kind: 'organize', files: selectedFiles })}>Organizar…</Button>
                <Button type="button" variant="outline" size="sm" className="text-tone-red" disabled={!selectedFiles.length} onClick={() => setDialog({ kind: 'delete', files: selectedFiles })}>Excluir</Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setSelected(new Set())}>Limpar</Button>
              </div>}
              {rowError && <p className={notice.error} role="alert">{rowError}</p>}
              {!visible.length ? <div className={emptyBox}><strong className="text-ink-2">Nada encontrado</strong><span>{search.trim() ? `Nenhum arquivo com “${search.trim()}”.` : 'Nenhum arquivo neste filtro.'}</span>{filtersActive && <Button type="button" variant="outline" size="sm" onClick={() => { setGroup('all'); setFeatureFilter('all'); setSearch(''); }}>Limpar filtros</Button>}</div>
                : groupsToShow.map(item => {
                  const items = visible.filter(file => file.group === item.id);
                  if (!items.length) return null;
                  const open = !collapsed.has(item.id);
                  const allSelected = items.every(file => selected.has(file.id));
                  return <section key={item.id} className="overflow-hidden rounded-ui-md border border-line bg-white" aria-label={item.label}>
                    <header className="flex flex-wrap items-center gap-2 border-b border-line bg-[#f8f9fc] px-3 py-2">
                      <input type="checkbox" aria-label={`Selecionar todos em ${item.label}`} checked={allSelected} onChange={event => toggleMany(items, event.currentTarget.checked)} />
                      <button type="button" aria-expanded={open} className="flex items-center gap-2 text-ui-sm font-bold text-ink-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setCollapsed(current => { const next = new Set(current); if (next.has(item.id)) next.delete(item.id); else next.add(item.id); return next; })}>
                        <span aria-hidden="true">{open ? '▾' : '▸'}</span><span className={`size-2.5 rounded-full ${item.dot}`} aria-hidden="true" />{item.label}<span className="font-normal text-muted-strong">· {items.length}</span>
                      </button>
                      <span className="hidden text-ui-xs text-muted-strong sm:inline">{item.hint}</span>
                      <Button type="button" variant="ghost" size="sm" className="ml-auto" onClick={() => downloadMany(items, `Baixar grupo ${item.label}`, `${slug(projectName)}-${slug(item.label)}`)}>⤓ Baixar grupo</Button>
                    </header>
                    {open && view === 'grid' && <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3 p-3">{items.map(file => <FileCard key={file.id} token={token} projectId={projectId} file={file} checked={selected.has(file.id)} active={detailId === file.id} featureBadge={featureBadge(file)}
                      onToggle={() => toggle(file.id)} onOpen={() => openDetails(file)} onDownload={() => void downloadOne(file)}
                      onOrganize={() => setDialog({ kind: 'organize', files: [file] })} onRename={() => setDialog({ kind: 'rename', file })} onDelete={() => setDialog({ kind: 'delete', files: [file] })} />)}</ul>}
                    {open && view === 'list' && <ul className="m-0 list-none p-0">{items.map(file => {
                      return <li key={file.id} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 border-b border-line px-3 py-2 last:border-b-0">
                        <input type="checkbox" aria-label={`Selecionar ${file.name}`} checked={selected.has(file.id)} onChange={() => toggle(file.id)} />
                        <div className="grid min-w-0 gap-0.5">
                          <button type="button" className="justify-self-start text-left font-mono text-ui-sm font-semibold wrap-anywhere text-ink hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => openDetails(file)}>{file.name}</button>
                          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui-xs text-muted-strong">{formatSize(file.size)} · {formatDate(file.createdAt)}{file.uploadedBy ? ` · ${file.uploadedBy}` : ''}
                            {featureBadge(file)}</span>
                        </div>
                        <FileActionsMenu file={file} onDownload={() => void downloadOne(file)} onOrganize={() => setDialog({ kind: 'organize', files: [file] })} onRename={() => setDialog({ kind: 'rename', file })} onDelete={() => setDialog({ kind: 'delete', files: [file] })} />
                      </li>;
                    })}</ul>}
                  </section>;
                })}
              <button type="button" className="grid min-h-24 justify-items-center gap-1 rounded-ui-md border-2 border-dashed border-[#b9c1f5] bg-[#fbfcff] px-4 py-5 text-center hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setDialog({ kind: 'upload', files: [] })}>
                <strong className="text-ui-md text-ink">Solte arquivos aqui ou clique para escolher</strong>
                <span className="text-ui-sm text-muted-strong">Até 25 MiB por arquivo</span>
              </button>
            </div>
            {detail && <FileDetails token={token} projectId={projectId} file={detail} features={featureList} close={closeDetails}
              onLink={featureId => linkFeature(detail, featureId)} onPreview={() => openPreview(detail)} onDownload={() => void downloadOne(detail)}
              onOrganize={() => setDialog({ kind: 'organize', files: [detail] })} onRename={() => setDialog({ kind: 'rename', file: detail })} onDelete={() => setDialog({ kind: 'delete', files: [detail] })} />}
            </div>
          </div>}

    {undo && <div className="fixed bottom-5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-lg bg-[#263246] px-4 py-2.5 text-ui-sm text-white shadow-lg" role="status">
      <span>{undo.message}</span>
      <button type="button" className="font-bold underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white" onClick={() => { const run = undo.run; setUndo(null); clearTimeout(undoTimer.current); void run().then(refresh).then(() => notify('Alteração desfeita.', 'success')).catch(cause => notify(errorMessage(cause), 'error')); }}>Desfazer</button>
    </div>}

    {dialog?.kind === 'upload' && <UploadDialog token={token} projectId={projectId} features={featureList} existing={all} initialFiles={dialog.files} defaultFeatureId={featureFilter !== 'all' && featureFilter !== 'none' ? featureFilter : ''} close={() => setDialog(null)}
      onFinished={uploaded => { if (uploaded) { void refresh(); notify(`${plural(uploaded, 'arquivo enviado', 'arquivos enviados')}.`, 'success'); } }} />}
    {dialog?.kind === 'organize' && <OrganizeDialog token={token} projectId={projectId} files={dialog.files} features={featureList} close={() => setDialog(null)}
      onDone={(message, run) => { setDialog(null); setSelected(new Set()); void refresh(); showUndo(message, run); }} />}
    {dialog?.kind === 'rename' && <RenameDialog token={token} projectId={projectId} file={dialog.file} close={() => setDialog(null)} onDone={message => { setDialog(null); void refresh(); notify(message, 'success'); }} />}
    {dialog?.kind === 'delete' && <DeleteDialog token={token} projectId={projectId} files={dialog.files} features={featureList} close={() => setDialog(null)} onDone={message => { setDialog(null); setSelected(new Set()); void refresh(); notify(message, 'success'); }} />}
    {dialog?.kind === 'zip' && <ZipDialog token={token} projectId={projectId} files={dialog.files} title={dialog.title} archiveName={dialog.archiveName} close={() => setDialog(null)} onDone={message => { setDialog(null); notify(message, 'success'); }} />}
    {dialog?.kind === 'preview' && previewFiles.length > 0 && <PreviewDialog token={token} projectId={projectId} files={previewFiles} index={Math.min(Math.max(dialog.index, 0), previewFiles.length - 1)} featureName={featureName}
      onIndexChange={index => setDialog({ kind: 'preview', index })} close={() => setDialog(null)} onRename={file => setDialog({ kind: 'rename', file })} onOrganize={file => setDialog({ kind: 'organize', files: [file] })} onError={message => notify(message, 'error')} />}
  </section>;
}
