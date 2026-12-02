import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { MarkdownView } from '../../components/ui/MarkdownView';
import { notice } from '../../components/ui/classes';
import {
  deleteProjectFile, downloadProjectFile, downloadProjectFilesZip, updateProjectFile, updateProjectFiles, uploadProjectFile,
  type ProjectFile, type ProjectFileGroup
} from '../../api';
import { errorMessage } from '../../lib/format';
import { plural } from '../../lib/labels';
import {
  createDraft, draftsToSend, FILE_GROUPS, formatSize, groupLabel, isMarkdownFile, previewKindFor, saveBlob, zipPreview, type UploadDraft
} from './files-model';

export type FeatureOption = { _id: string; name: string };

export const selectClass = 'h-9 w-full min-w-0 rounded-lg border border-line-strong bg-white px-2.5 text-ui-sm text-ink-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60';
const labelClass = 'grid gap-1 text-ui-xs font-bold text-ink-2';
const hintClass = 'text-ui-xs font-normal text-muted-strong';
const rowBox = 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-ui-sm border border-line px-3 py-2 max-[560px]:grid-cols-1';

function FeatureSelect({ id, value, features, onChange, extra, disabled }: { id: string; value: string; features: FeatureOption[]; onChange: (value: string) => void; extra?: Array<{ value: string; label: string }>; disabled?: boolean }) {
  return <select id={id} className={selectClass} value={value} disabled={disabled} onChange={event => onChange(event.currentTarget.value)}>
    {extra?.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    {features.map(feature => <option key={feature._id} value={feature._id}>{feature.name}</option>)}
  </select>;
}

function GroupSelect({ id, value, onChange, extra, label, disabled }: { id: string; value: string; onChange: (value: string) => void; extra?: Array<{ value: string; label: string }>; label: string; disabled?: boolean }) {
  return <select id={id} aria-label={label} className={selectClass} value={value} disabled={disabled} onChange={event => onChange(event.currentTarget.value)}>
    {extra?.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    {FILE_GROUPS.map(group => <option key={group.id} value={group.id}>{group.label}</option>)}
  </select>;
}

/* ───────────────────────── M1 · Anexar arquivos ───────────────────────── */

export function UploadDialog({ token, projectId, features, existing, initialFiles, defaultFeatureId, close, onFinished }: {
  token: string; projectId: string; features: FeatureOption[]; existing: ProjectFile[]; initialFiles: File[]; defaultFeatureId: string;
  close: () => void; onFinished: (uploaded: number) => void;
}) {
  const names = useMemo(() => new Set(existing.map(file => file.name.toLowerCase())), [existing]);
  const [drafts, setDrafts] = useState<UploadDraft[]>(() => initialFiles.map(file => createDraft(file, names)));
  const [batchFeature, setBatchFeature] = useState(defaultFeatureId);
  const [batchGroup, setBatchGroup] = useState('auto');
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const toSend = draftsToSend(drafts);
  const blocked = drafts.filter(draft => draft.issue?.kind === 'too-large').length;
  const patch = (key: string, change: Partial<UploadDraft>) => setDrafts(current => current.map(draft => draft.key === key ? { ...draft, ...change } : draft));
  const addFiles = (files: File[]) => setDrafts(current => [...current, ...files.map(file => createDraft(file, names))]);
  const onPick = (event: ChangeEvent<HTMLInputElement>) => { const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ''; addFiles(files); };
  const onDrop = (event: DragEvent) => { event.preventDefault(); setDragging(false); addFiles(Array.from(event.dataTransfer.files)); };

  async function send() {
    if (!toSend.length || sending) return;
    setSending(true);
    let uploaded = 0;
    for (const draft of toSend) {
      patch(draft.key, { status: 'uploading', progress: 0, error: undefined });
      const group: ProjectFileGroup | undefined = draft.groupTouched ? draft.group : batchGroup === 'auto' ? undefined : batchGroup as ProjectFileGroup;
      const featureId = draft.featureId === undefined ? (batchFeature || null) : draft.featureId;
      try {
        const created = await uploadProjectFile(token, projectId, draft.file, { group, featureId, onProgress: progress => patch(draft.key, { progress }) });
        if (draft.issue?.kind === 'duplicate' && draft.duplicateAction === 'replace') {
          for (const old of existing.filter(file => file.name.toLowerCase() === draft.file.name.toLowerCase() && file.id !== created.id)) await deleteProjectFile(token, projectId, old.id).catch(() => undefined);
        }
        patch(draft.key, { status: 'done', progress: 100 });
        uploaded++;
      } catch (cause) { patch(draft.key, { status: 'error', error: errorMessage(cause) }); }
    }
    setSending(false);
    onFinished(uploaded);
  }
  const failed = drafts.filter(draft => draft.status === 'error').length;
  const allDone = drafts.length > 0 && drafts.every(draft => draft.status === 'done' || draft.issue?.kind === 'too-large' || (draft.issue?.kind === 'duplicate' && draft.duplicateAction === 'skip'));

  return <Dialog open onOpenChange={open => { if (!open && !sending) close(); }}>
    <DialogContent className="max-w-2xl" aria-describedby="upload-files-description">
      <DialogHeader><DialogTitle>Anexar arquivos</DialogTitle><DialogDescription id="upload-files-description">Até 25 MiB por arquivo. O grupo é sugerido pela extensão e pode ser trocado.</DialogDescription></DialogHeader>
      <div className={`grid justify-items-center gap-1.5 rounded-ui-md border border-dashed p-4 text-center text-ui-sm ${dragging ? 'border-primary bg-[#eef1ff]' : 'border-line-strong bg-[#fbfcff]'}`}
        onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={onDrop}>
        <strong className="text-ink-2">Solte arquivos aqui</strong>
        <Button type="button" variant="outline" size="sm" disabled={sending} onClick={() => inputRef.current?.click()}>Escolher do computador</Button>
        <input ref={inputRef} className="sr-only" type="file" multiple tabIndex={-1} aria-label="Escolher arquivos" onChange={onPick} />
      </div>
      <div className="grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
        <label className={labelClass} htmlFor="upload-batch-feature">Vincular a feature (todos)<FeatureSelect id="upload-batch-feature" value={batchFeature} features={features} onChange={setBatchFeature} extra={[{ value: '', label: 'Sem feature' }]} disabled={sending} /></label>
        <label className={labelClass} htmlFor="upload-batch-group">Grupo (todos)<GroupSelect id="upload-batch-group" label="Grupo (todos)" value={batchGroup} onChange={setBatchGroup} extra={[{ value: 'auto', label: 'Automático pela extensão' }]} disabled={sending} /></label>
      </div>
      {drafts.length > 0 && <ul className="m-0 grid max-h-[280px] list-none gap-2 overflow-y-auto p-0" aria-label="Arquivos a enviar">
        {drafts.map(draft => <li key={draft.key} className={`${rowBox} ${draft.issue?.kind === 'too-large' || draft.status === 'error' ? 'border-[#efd7d9] bg-[#fffafa]' : ''}`}>
          <div className="grid min-w-0 gap-0.5">
            <span className="font-mono text-ui-xs wrap-anywhere text-ink">{draft.file.name}</span>
            <span className={hintClass}>{formatSize(draft.file.size)}</span>
            {draft.issue?.kind === 'too-large' && <span className="text-ui-xs text-tone-red" role="alert">{draft.issue.message}</span>}
            {draft.issue?.kind === 'duplicate' && <span className="text-ui-xs text-[#9a5b00]">{draft.issue.message}</span>}
            {draft.status === 'error' && <span className="text-ui-xs text-tone-red" role="alert">{draft.error}</span>}
            {draft.status === 'uploading' && <progress className="h-1.5 w-full accent-focus" max={100} aria-label={`Progresso de ${draft.file.name}`} {...(draft.progress === null ? {} : { value: draft.progress })} />}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {draft.status === 'done' ? <span className="rounded-full bg-[#e2f4ea] px-2 py-0.5 text-ui-xs font-bold text-[#1f7a4d]">enviado</span> : draft.issue?.kind === 'too-large'
              ? <Button type="button" variant="outline" size="sm" onClick={() => setDrafts(current => current.filter(item => item.key !== draft.key))}>Remover</Button>
              : <>
                {draft.issue?.kind === 'duplicate' && <select className={`${selectClass} w-auto`} aria-label={`O que fazer com ${draft.file.name}`} value={draft.duplicateAction} disabled={sending} onChange={event => patch(draft.key, { duplicateAction: event.currentTarget.value as UploadDraft['duplicateAction'] })}><option value="both">Manter os dois</option><option value="replace">Substituir</option><option value="skip">Pular</option></select>}
                <select className={`${selectClass} w-auto`} aria-label={`Grupo de ${draft.file.name}`} disabled={sending} value={draft.groupTouched || batchGroup === 'auto' ? draft.group : batchGroup} onChange={event => patch(draft.key, { group: event.currentTarget.value as ProjectFileGroup, groupTouched: true })}>{FILE_GROUPS.map(group => <option key={group.id} value={group.id}>{group.label}</option>)}</select>
                {draft.status === 'ready' && <Button type="button" variant="ghost" size="sm" disabled={sending} aria-label={`Remover ${draft.file.name} da lista`} onClick={() => setDrafts(current => current.filter(item => item.key !== draft.key))}>×</Button>}
              </>}
          </div>
        </li>)}
      </ul>}
      <DialogFooter className="items-center">
        <span className={`${hintClass} mr-auto`} role="status">{drafts.length ? `${toSend.length} de ${drafts.length} ${plural(drafts.length, 'arquivo será enviado', 'arquivos serão enviados')}${blocked ? ` · ${blocked} com erro` : ''}${failed ? ` · ${failed} falhou` : ''}` : 'Nenhum arquivo escolhido.'}</span>
        <Button type="button" variant="outline" disabled={sending} onClick={close}>{allDone ? 'Fechar' : 'Cancelar'}</Button>
        {!allDone && <Button type="button" disabled={!toSend.length || sending} onClick={() => void send()}>{sending ? 'Enviando…' : failed ? `Tentar de novo (${toSend.length})` : `Enviar ${toSend.length || ''} ${plural(toSend.length, 'arquivo', 'arquivos')}`.replace('  ', ' ')}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/* ───────────────────────── M3 · Organizar (mover e vincular) ───────────────────────── */

export function OrganizeDialog({ token, projectId, files, features, close, onDone }: {
  token: string; projectId: string; files: ProjectFile[]; features: FeatureOption[]; close: () => void; onDone: (message: string, undo: () => Promise<void>) => void;
}) {
  const [group, setGroup] = useState('keep');
  const [feature, setFeature] = useState('keep');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const changes = group !== 'keep' || feature !== 'keep';
  const featureName = features.find(item => item._id === feature)?.name;

  async function apply() {
    setSaving(true); setError('');
    const before = files.map(file => ({ id: file.id, group: file.group, featureId: file.featureId }));
    try {
      await updateProjectFiles(token, projectId, files.map(file => file.id), {
        ...(group !== 'keep' ? { group: group as ProjectFileGroup } : {}),
        ...(feature !== 'keep' ? { featureId: feature === 'none' ? null : feature } : {})
      });
      onDone(`${files.length} ${plural(files.length, 'arquivo atualizado', 'arquivos atualizados')}.`, async () => {
        for (const item of before) await updateProjectFile(token, projectId, item.id, { group: item.group, featureId: item.featureId });
      });
    } catch (cause) { setError(errorMessage(cause)); setSaving(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open && !saving) close(); }}>
    <DialogContent className="max-w-md">
      <DialogHeader><DialogTitle>Organizar {files.length} {plural(files.length, 'arquivo', 'arquivos')}</DialogTitle><DialogDescription className="break-words">{files.slice(0, 3).map(file => file.name).join(', ')}{files.length > 3 ? ` e mais ${files.length - 3}` : ''}</DialogDescription></DialogHeader>
      <label className={labelClass} htmlFor="organize-group">Grupo<GroupSelect id="organize-group" label="Grupo" value={group} onChange={setGroup} extra={[{ value: 'keep', label: 'Manter como está' }]} /></label>
      <label className={labelClass} htmlFor="organize-feature">Feature<FeatureSelect id="organize-feature" value={feature} features={features} onChange={setFeature} extra={[{ value: 'keep', label: 'Manter como está' }, { value: 'none', label: 'Sem feature' }]} /><span className={hintClass}>As tarefas da feature passam a ver estes arquivos.</span></label>
      {feature !== 'keep' && feature !== 'none' && <p className={notice.info}>Os arquivos ficarão vinculados a “{featureName}”.</p>}
      {error && <p className={notice.error} role="alert">{error}</p>}
      <DialogFooter><Button type="button" variant="outline" disabled={saving} onClick={close}>Cancelar</Button><Button type="button" disabled={!changes || saving} onClick={() => void apply()}>{saving ? 'Aplicando…' : `Aplicar a ${files.length} ${plural(files.length, 'arquivo', 'arquivos')}`}</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}

/* ───────────────────────── M5 · Renomear ───────────────────────── */

export function RenameDialog({ token, projectId, file, close, onDone }: { token: string; projectId: string; file: ProjectFile; close: () => void; onDone: (message: string) => void }) {
  const [name, setName] = useState(file.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const dot = file.name.lastIndexOf('.');
    input.focus();
    input.setSelectionRange(0, dot > 0 ? dot : file.name.length);
  }, [file.name]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const next = name.trim();
    if (!next || next === file.name) { close(); return; }
    setSaving(true); setError('');
    try { await updateProjectFile(token, projectId, file.id, { fileName: next }); onDone('Nome do arquivo atualizado.'); }
    catch (cause) { setError(errorMessage(cause)); setSaving(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open && !saving) close(); }}>
    <DialogContent className="max-w-md">
      <form className="grid gap-4" onSubmit={event => void submit(event)}>
        <DialogHeader><DialogTitle>Renomear arquivo</DialogTitle><DialogDescription>Até 255 caracteres, sem barras. A extensão define o grupo sugerido.</DialogDescription></DialogHeader>
        <label className={labelClass} htmlFor="rename-file">Nome<Input ref={inputRef} id="rename-file" value={name} maxLength={255} disabled={saving} onChange={event => setName(event.currentTarget.value)} /></label>
        {error && <p className={notice.error} role="alert">{error}</p>}
        <DialogFooter><Button type="button" variant="outline" disabled={saving} onClick={close}>Cancelar</Button><Button type="submit" disabled={saving || !name.trim()}>{saving ? 'Salvando…' : 'Renomear'}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

/* ───────────────────────── M6 · Excluir ───────────────────────── */

export function DeleteDialog({ token, projectId, files, features, close, onDone }: { token: string; projectId: string; files: ProjectFile[]; features: FeatureOption[]; close: () => void; onDone: (message: string) => void }) {
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const linked = files.filter(file => file.featureId);
  const featureName = (id: string | null) => features.find(item => item._id === id)?.name ?? 'feature';
  const needsConfirm = linked.length > 0;

  async function remove() {
    setSaving(true); setError('');
    let removed = 0;
    try { for (const file of files) { await deleteProjectFile(token, projectId, file.id); removed++; } onDone(removed === 1 ? `Arquivo ${files[0].name} excluído.` : `${removed} arquivos excluídos.`); }
    catch (cause) { setError(`${removed ? `${removed} excluído(s) antes da falha. ` : ''}${errorMessage(cause)}`); setSaving(false); if (removed) onDone(`${removed} arquivo(s) excluído(s).`); }
  }

  return <Dialog open onOpenChange={open => { if (!open && !saving) close(); }}>
    <DialogContent className="max-w-md">
      <DialogHeader><DialogTitle className="break-words">{files.length === 1 ? `Excluir ${files[0].name}?` : `Excluir ${files.length} arquivos?`}</DialogTitle><DialogDescription>Exclusão permanente. Não dá para desfazer.</DialogDescription></DialogHeader>
      {needsConfirm && <div className="grid gap-2 rounded-ui-sm border border-[#efd7d9] bg-[#fffafa] p-3 text-ui-xs text-ink-2">
        <strong className="text-tone-red">{linked.length === 1 ? 'Este arquivo está vinculado a uma feature.' : `${linked.length} arquivos estão vinculados a features.`}</strong>
        <ul className="m-0 grid gap-0.5 pl-4">{linked.slice(0, 5).map(file => <li key={file.id} className="break-words">{file.name} · {featureName(file.featureId)}</li>)}{linked.length > 5 && <li>e mais {linked.length - 5}</li>}</ul>
        <label className="flex items-center gap-2 font-semibold"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.currentTarget.checked)} />Entendo que as tarefas da feature perdem {linked.length === 1 ? 'este arquivo' : 'estes arquivos'}</label>
      </div>}
      {error && <p className={notice.error} role="alert">{error}</p>}
      <DialogFooter><Button type="button" variant="outline" autoFocus disabled={saving} onClick={close}>Cancelar</Button><Button type="button" variant="destructive" disabled={saving || (needsConfirm && !confirmed)} onClick={() => void remove()}>{saving ? 'Excluindo…' : 'Excluir permanentemente'}</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}

/* ───────────────────────── M9 · Baixar em lote (.zip) ───────────────────────── */

export function ZipDialog({ token, projectId, files, title, archiveName, close, onDone }: { token: string; projectId: string; files: ProjectFile[]; title: string; archiveName: string; close: () => void; onDone: (message: string) => void }) {
  const [folders, setFolders] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const total = files.reduce((sum, file) => sum + file.size, 0);
  const structure = useMemo(() => zipPreview(files, folders), [files, folders]);

  async function download() {
    setBusy(true); setError('');
    try {
      const blob = await downloadProjectFilesZip(token, projectId, { ids: files.map(file => file.id), folders, name: archiveName });
      saveBlob(blob, `${archiveName}.zip`);
      onDone(`${files.length} ${plural(files.length, 'arquivo baixado', 'arquivos baixados')} em ${archiveName}.zip (${formatSize(blob.size)}).`);
    } catch (cause) { setError(errorMessage(cause)); setBusy(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogContent className="max-w-lg">
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{files.length} {plural(files.length, 'arquivo', 'arquivos')} · {formatSize(total)} no total</DialogDescription></DialogHeader>
      <div className="grid gap-1 rounded-ui-sm border border-line">
        <div className="border-b border-line bg-[#f8f9fc] px-3 py-1.5 text-ui-xs font-bold text-ink-2">{archiveName}.zip</div>
        <ul className="m-0 max-h-[220px] list-none overflow-y-auto p-0" aria-label="Estrutura do pacote">{structure.map((name, index) => <li key={index} className="border-b border-line px-3 py-1.5 font-mono text-ui-xs wrap-anywhere last:border-b-0">{name}</li>)}</ul>
      </div>
      <label className="flex items-center gap-2 text-ui-sm text-ink-2"><input type="checkbox" checked={folders} disabled={busy} onChange={event => setFolders(event.currentTarget.checked)} />Separar em pastas por grupo</label>
      {busy && <div role="status" className="grid gap-1 text-ui-xs text-muted-strong"><span>Preparando pacote…</span><progress className="h-1.5 w-full accent-focus" aria-label="Preparando pacote" /></div>}
      {error && <p className={notice.error} role="alert">{error} <button type="button" className="font-bold underline" onClick={() => void download()}>Tentar de novo</button></p>}
      <DialogFooter><Button type="button" variant="outline" disabled={busy} onClick={close}>Cancelar</Button><Button type="button" disabled={busy || !files.length} onClick={() => void download()}>{busy ? 'Baixando…' : 'Baixar .zip'}</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}

/* ───────────────────────── M2 · Prévia ───────────────────────── */

export function PreviewDialog({ token, projectId, files, index, featureName, onIndexChange, close, onRename, onOrganize, onError }: {
  token: string; projectId: string; files: ProjectFile[]; index: number; featureName: (id: string | null) => string | null;
  onIndexChange: (index: number) => void; close: () => void; onRename: (file: ProjectFile) => void; onOrganize: (file: ProjectFile) => void; onError: (message: string) => void;
}) {
  const file = files[index];
  const kind = file ? previewKindFor(file) : null;
  const [url, setUrl] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState('');

  useEffect(() => {
    if (!file || !kind) { setUrl(null); setText(null); return; }
    let cancelled = false;
    let objectUrl: string | null = null;
    setUrl(null); setText(null); setFailure(''); setLoading(true);
    downloadProjectFile(token, projectId, file.id).then(async blob => {
      if (cancelled) return;
      if (kind === 'text') { if (blob.size > 512 * 1024) throw new Error('Arquivo grande demais para a prévia. Baixe para abrir.'); setText(await blob.text()); }
      else { objectUrl = URL.createObjectURL(kind === 'pdf' ? new Blob([blob], { type: 'application/pdf' }) : blob); setUrl(objectUrl); }
    }).catch(cause => { if (!cancelled) setFailure(errorMessage(cause)); }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [token, projectId, file?.id, kind]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && /^(input|textarea|select)$/i.test(event.target.tagName)) return;
      if (event.key === 'ArrowLeft' && index > 0) onIndexChange(index - 1);
      if (event.key === 'ArrowRight' && index < files.length - 1) onIndexChange(index + 1);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [index, files.length, onIndexChange]);

  if (!file) return null;
  const linkedFeature = featureName(file.featureId);

  async function download() {
    try { saveBlob(await downloadProjectFile(token, projectId, file.id), file.name); } catch (cause) { onError(errorMessage(cause)); }
  }

  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent className="max-w-3xl" aria-describedby="preview-description">
      <DialogHeader>
        <DialogTitle className="break-words pr-8">{file.name}</DialogTitle>
        <DialogDescription id="preview-description">{groupLabel(file.group)} · {formatSize(file.size)}{file.uploadedBy ? ` · enviado por ${file.uploadedBy}` : ''}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded-full px-2 py-0.5 text-ui-xs font-bold ${linkedFeature ? 'bg-[#e2f4ea] text-[#1f7a4d]' : 'bg-[#fdf0d8] text-[#9a5b00]'}`}>{linkedFeature ? `Feature: ${linkedFeature}` : 'Só no projeto'}</span>
        <span className="ml-auto flex items-center gap-1 text-ui-xs text-muted-strong">
          <Button type="button" variant="ghost" size="sm" disabled={index === 0} aria-label="Arquivo anterior" onClick={() => onIndexChange(index - 1)}>‹</Button>
          {index + 1} de {files.length}
          <Button type="button" variant="ghost" size="sm" disabled={index >= files.length - 1} aria-label="Próximo arquivo" onClick={() => onIndexChange(index + 1)}>›</Button>
        </span>
      </div>
      <div className="grid min-h-[200px] place-items-center rounded-ui-sm border border-line bg-[#f8f9fc] p-3">
        {!kind ? <p className="text-center text-ui-sm text-muted-strong">Sem prévia para este formato ({file.contentType}). Use Baixar para abrir.</p>
          : loading ? <p role="status" className="text-ui-sm text-muted-strong">Carregando prévia…</p>
            : failure ? <p className={notice.error} role="alert">{failure}</p>
              : kind === 'image' && url ? <img className="max-h-[60vh] w-auto max-w-full object-contain" src={url} alt={`Prévia de ${file.name}`} />
                : kind === 'pdf' && url ? <iframe className="h-[60vh] w-full rounded bg-white" src={url} title={`Prévia de ${file.name}`} />
                  : kind === 'text' && text !== null ? <div className="max-h-[60vh] w-full overflow-auto">{isMarkdownFile(file) ? <MarkdownView content={text || '_Arquivo vazio._'} /> : <pre className="m-0 whitespace-pre-wrap break-words text-ui-xs leading-[1.55] text-ink-2" tabIndex={0}>{text || 'Arquivo vazio.'}</pre>}</div> : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" className="sm:mr-auto" onClick={() => onRename(file)}>Renomear</Button>
        <Button type="button" variant="outline" onClick={() => onOrganize(file)}>Organizar…</Button>
        <Button type="button" onClick={() => void download()}>Baixar</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
