import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { MoreHorizontal } from 'lucide-react';
import { downloadProjectFile, type ProjectFile } from '../../api';
import { Button } from '../../components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../components/ui/dropdown-menu';
import { formatDate } from '../../lib/format';
import { fileExtension, formatSize, hasThumbnail } from './files-model';

/** Só baixa a imagem quando o cartão chega perto da área visível. */
function useNearScreen() {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || near) return;
    if (typeof IntersectionObserver === 'undefined') { setNear(true); return; }
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) setNear(true); }, { rootMargin: '200px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [near]);
  return [ref, near] as const;
}

export function Thumbnail({ token, projectId, file, className = 'h-36' }: { token: string; projectId: string; file: ProjectFile; className?: string }) {
  const [ref, near] = useNearScreen();
  const [url, setUrl] = useState('');
  const [broken, setBroken] = useState(false);
  const image = useQuery({
    queryKey: ['project-file-thumbnail', projectId, file.id],
    enabled: near && hasThumbnail(file),
    queryFn: () => downloadProjectFile(token, projectId, file.id),
    staleTime: Infinity,
    retry: false
  });
  useEffect(() => {
    if (!image.data) return;
    const next = URL.createObjectURL(image.data);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [image.data]);
  return <div ref={ref} className={`grid w-full place-items-center overflow-hidden bg-[#f1f3f6] ${className}`}>
    {url && !broken ? <img src={url} alt="" className="size-full object-cover" onError={() => setBroken(true)} />
      : <span className="rounded-ui-sm border border-line-strong bg-white px-2.5 py-1 font-mono text-ui-sm font-bold text-muted-strong uppercase">{fileExtension(file.name) || 'arquivo'}</span>}
  </div>;
}

export function FileActionsMenu({ file, onDownload, onOrganize, onRename, onDelete }: {
  file: ProjectFile; onDownload: () => void; onOrganize: () => void; onRename: () => void; onDelete: () => void;
}) {
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button type="button" variant="outline" size="icon" className="size-8 shrink-0" aria-label={`Mais ações para ${file.name}`}><MoreHorizontal aria-hidden="true" className="size-4" /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" aria-label={`Ações de ${file.name}`}>
      <DropdownMenuItem onSelect={onDownload}>Baixar</DropdownMenuItem>
      <DropdownMenuItem onSelect={onOrganize}>Organizar</DropdownMenuItem>
      <DropdownMenuItem onSelect={onRename}>Renomear</DropdownMenuItem>
      <DropdownMenuItem variant="destructive" onSelect={onDelete}>Excluir</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
}

export function FileCard({ token, projectId, file, checked, active, featureBadge, onToggle, onOpen, onDownload, onOrganize, onRename, onDelete }: {
  token: string;
  projectId: string;
  file: ProjectFile;
  checked: boolean;
  active: boolean;
  featureBadge: ReactNode;
  onToggle: () => void;
  onOpen: () => void;
  onDownload: () => void;
  onOrganize: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  return <li className={`relative flex min-w-0 flex-col overflow-hidden rounded-ui-md border bg-white ${checked || active ? 'border-primary ring-1 ring-primary' : 'border-line'}`}>
    <button type="button" aria-label={`Ver detalhes de ${file.name}`} className="block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset" onClick={onOpen}>
      <Thumbnail token={token} projectId={projectId} file={file} />
    </button>
    <label className="absolute top-2 left-2 grid size-8 cursor-pointer place-items-center rounded-ui-sm border border-line bg-white/95">
      <input type="checkbox" className="size-4 accent-primary" aria-label={`Selecionar ${file.name}`} checked={checked} onChange={onToggle} />
    </label>
    <div className="grid flex-1 content-start gap-1.5 p-3">
      <div className="flex items-start gap-2">
        <button type="button" className="min-w-0 flex-1 text-left font-mono text-ui-sm font-semibold wrap-anywhere text-ink hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={onOpen}>{file.name}</button>
        <FileActionsMenu file={file} onDownload={onDownload} onOrganize={onOrganize} onRename={onRename} onDelete={onDelete} />
      </div>
      <p className="text-ui-xs text-muted-strong">{formatSize(file.size)} · {formatDate(file.createdAt)}{file.uploadedBy ? ` · ${file.uploadedBy}` : ''}</p>
      <div className="text-ui-xs">{featureBadge}</div>
    </div>
  </li>;
}
