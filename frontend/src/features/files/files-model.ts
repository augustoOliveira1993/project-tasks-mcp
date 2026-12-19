import { MAX_TASK_ATTACHMENT_BYTES, type ProjectFile, type ProjectFileGroup } from '../../api';

export const FILE_GROUPS: Array<{ id: ProjectFileGroup; label: string; hint: string; dot: string }> = [
  { id: 'documents', label: 'Documentos', hint: 'Markdown, texto, DOCX, PDF', dot: 'bg-[#5364dd]' },
  { id: 'flows', label: 'Fluxos', hint: 'Mermaid, draw.io, BPMN, SVG', dot: 'bg-[#8b5cc9]' },
  { id: 'screens', label: 'Telas', hint: 'Imagens e protótipos HTML', dot: 'bg-[#0f8a91]' },
  { id: 'other', label: 'Outros', hint: 'Planilhas, JSON e demais', dot: 'bg-[#8993a3]' }
];

export function groupLabel(group: ProjectFileGroup): string {
  return FILE_GROUPS.find(item => item.id === group)?.label ?? 'Outros';
}

/** Espelha a sugestão do servidor (projectFileGroupFor) para pré-classificar antes do envio. */
export function suggestGroup(fileName: string, contentType = ''): ProjectFileGroup {
  const dot = fileName.lastIndexOf('.');
  const extension = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';
  if (['md', 'markdown', 'txt', 'doc', 'docx', 'odt', 'rtf', 'pdf'].includes(extension)) return 'documents';
  if (['mmd', 'mermaid', 'drawio', 'bpmn', 'puml', 'svg'].includes(extension)) return 'flows';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'html', 'htm', 'fig'].includes(extension) || (contentType.startsWith('image/') && !contentType.includes('svg'))) return 'screens';
  return 'other';
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} MB`;
}

export function isMarkdownFile(file: Pick<ProjectFile, 'name'>): boolean {
  return /\.(md|markdown)$/i.test(file.name);
}

export type DraftIssue = { kind: 'too-large' | 'duplicate'; message: string } | null;

export type UploadDraft = {
  key: string;
  file: File;
  group: ProjectFileGroup;
  groupTouched: boolean;
  featureId: string | null | undefined; // undefined = usar o valor em lote
  issue: DraftIssue;
  duplicateAction: 'both' | 'replace' | 'skip';
  status: 'ready' | 'uploading' | 'done' | 'error';
  progress: number | null;
  error?: string;
};

export function createDraft(file: File, existingNames: ReadonlySet<string>): UploadDraft {
  const tooLarge = file.size > MAX_TASK_ATTACHMENT_BYTES;
  const duplicate = !tooLarge && existingNames.has(file.name.toLowerCase());
  return {
    key: `${file.name}:${file.size}:${file.lastModified}:${Math.random().toString(36).slice(2, 8)}`,
    file,
    group: suggestGroup(file.name, file.type),
    groupTouched: false,
    featureId: undefined,
    issue: tooLarge
      ? { kind: 'too-large', message: `Maior que 25 MiB (${formatSize(file.size)}). Reduza o arquivo ou compartilhe um link.` }
      : duplicate ? { kind: 'duplicate', message: 'Já existe um arquivo com este nome. Escolha o que fazer.' } : null,
    duplicateAction: 'both',
    status: 'ready',
    progress: null
  };
}

/** Quais rascunhos realmente serão enviados (exclui inválidos e pulados). */
export function draftsToSend(drafts: UploadDraft[]): UploadDraft[] {
  return drafts.filter(draft => draft.status !== 'done' && draft.issue?.kind !== 'too-large' && !(draft.issue?.kind === 'duplicate' && draft.duplicateAction === 'skip'));
}

export function filterFiles(files: ProjectFile[], options: { group: ProjectFileGroup | 'all'; featureId: string; search: string }): ProjectFile[] {
  const term = options.search.trim().toLowerCase();
  return files.filter(file => {
    if (options.group !== 'all' && file.group !== options.group) return false;
    if (options.featureId === 'none' && file.featureId) return false;
    if (options.featureId && options.featureId !== 'none' && options.featureId !== 'all' && file.featureId !== options.featureId) return false;
    return !term || file.name.toLowerCase().includes(term);
  });
}

/** Imagens grandes ficam sem miniatura para não baixar megabytes só para listar. */
export const MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024;

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function hasThumbnail(file: Pick<ProjectFile, 'name' | 'contentType' | 'size'>): boolean {
  return file.size <= MAX_THUMBNAIL_BYTES && previewKindFor(file) === 'image';
}

export type FileSort = 'recent' | 'name' | 'size';

export function sortFiles(files: ProjectFile[], sort: FileSort): ProjectFile[] {
  return [...files].sort((left, right) => sort === 'name' ? left.name.localeCompare(right.name, 'pt-BR', { numeric: true })
    : sort === 'size' ? right.size - left.size
      : right.createdAt.localeCompare(left.createdAt));
}

export function countByGroup(files: ProjectFile[]): Record<ProjectFileGroup | 'all' | 'none', number> {
  const counts = { all: files.length, none: 0, documents: 0, flows: 0, screens: 0, other: 0 };
  for (const file of files) { counts[file.group]++; if (!file.featureId) counts.none++; }
  return counts;
}

/** Estrutura do zip, igual à do servidor: pasta por grupo e sufixo -2, -3 para nomes repetidos. */
export function zipPreview(files: ProjectFile[], folders: boolean): string[] {
  const folderName: Record<ProjectFileGroup, string> = { documents: 'documentos', flows: 'fluxos', screens: 'telas', other: 'outros' };
  const used = new Set<string>();
  return files.map(file => {
    const prefix = folders ? `${folderName[file.group]}/` : '';
    const dot = file.name.lastIndexOf('.');
    const stem = dot > 0 ? file.name.slice(0, dot) : file.name;
    const extension = dot > 0 ? file.name.slice(dot) : '';
    let name = `${prefix}${file.name}`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${prefix}${stem}-${n}${extension}`;
    used.add(name.toLowerCase());
    return name;
  });
}

export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export type PreviewKind = 'image' | 'pdf' | 'text';

export function previewKindFor(file: Pick<ProjectFile, 'name' | 'contentType'>): PreviewKind | null {
  const extension = file.name.toLowerCase().split('.').at(-1) ?? '';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(extension) || /^image\/(png|jpe?g|webp|gif)$/.test(file.contentType)) return 'image';
  if (extension === 'pdf' || file.contentType === 'application/pdf') return 'pdf';
  if (['md', 'markdown', 'txt', 'mmd', 'mermaid', 'puml', 'json', 'csv', 'xml', 'yaml', 'yml'].includes(extension) || file.contentType.startsWith('text/')) return 'text';
  return null;
}
