import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { ProjectFile } from '../../api';
import { Button } from '../../components/ui/button';
import { notice } from '../../components/ui/classes';
import { errorMessage, formatDate } from '../../lib/format';
import { FeatureSelect, type FeatureOption } from './FileDialogs';
import { Thumbnail } from './FileGrid';
import { FILE_GROUPS, formatSize } from './files-model';

export function FileDetails({ token, projectId, file, features, close, onLink, onPreview, onDownload, onOrganize, onRename, onDelete }: {
  token: string;
  projectId: string;
  file: ProjectFile;
  features: FeatureOption[];
  close: () => void;
  onLink: (featureId: string | null) => Promise<void>;
  onPreview: () => void;
  onDownload: () => void;
  onOrganize: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const groupLabel = FILE_GROUPS.find(item => item.id === file.group)?.label;

  useEffect(() => { setError(''); ref.current?.focus(); }, [file.id]);

  async function link(value: string) {
    setSaving(true); setError('');
    try { await onLink(value === 'none' ? null : value); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setSaving(false); }
  }

  return <aside ref={ref} tabIndex={-1} aria-label={`Detalhes de ${file.name}`} onKeyDown={event => { if (event.key === 'Escape') close(); }}
    className="grid content-start gap-3 overflow-y-auto border-line bg-white p-4 focus:outline-none max-lg:fixed max-lg:inset-x-0 max-lg:bottom-0 max-lg:z-30 max-lg:max-h-[75vh] max-lg:rounded-t-xl max-lg:border-t max-lg:shadow-[0_-8px_30px_rgba(24,34,48,.18)] lg:sticky lg:top-[72px] lg:max-h-[calc(100vh-88px)] lg:w-80 lg:shrink-0 lg:rounded-ui-md lg:border">
    <div className="flex items-start gap-2">
      <h2 className="min-w-0 flex-1 font-mono text-ui-md font-bold wrap-anywhere text-ink">{file.name}</h2>
      <Button type="button" variant="outline" size="icon" className="size-8 shrink-0" aria-label="Fechar detalhes" onClick={close}><X aria-hidden="true" className="size-4" /></Button>
    </div>
    <button type="button" aria-label={`Abrir prévia de ${file.name}`} className="overflow-hidden rounded-ui-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={onPreview}>
      <Thumbnail key={file.id} token={token} projectId={projectId} file={file} className="h-44" />
    </button>
    <p className="text-ui-xs text-muted-strong">{formatSize(file.size)} · {formatDate(file.createdAt)}{file.uploadedBy ? ` · ${file.uploadedBy}` : ''}{groupLabel ? ` · grupo ${groupLabel}` : ''}</p>
    <label className="grid gap-1 text-ui-xs font-bold text-ink-2" htmlFor="detail-feature">Feature
      <FeatureSelect id="detail-feature" value={file.featureId ?? 'none'} features={features} disabled={saving} onChange={value => void link(value)}
        extra={[{ value: 'none', label: 'Sem feature' }, ...(file.featureId && !features.some(item => item._id === file.featureId) ? [{ value: file.featureId, label: 'Feature removida' }] : [])]} />
    </label>
    {!file.featureId && <p className="text-ui-xs text-[#8a5200]">Sem vínculo, nenhuma tarefa herda este arquivo.</p>}
    {error && <p className={notice.error} role="alert">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" onClick={onPreview}>Abrir</Button>
      <Button type="button" size="sm" variant="outline" onClick={onDownload}>Baixar</Button>
      <Button type="button" size="sm" variant="outline" onClick={onOrganize}>Organizar</Button>
      <Button type="button" size="sm" variant="outline" onClick={onRename}>Renomear</Button>
      <Button type="button" size="sm" variant="outline" className="text-tone-red" onClick={onDelete}>Excluir</Button>
    </div>
  </aside>;
}
