export type ApiPage<T> = { items: T[]; next?: string | null };
export type AdminCapabilities = { scope: string; systemAdmin: boolean; canHardDelete: boolean };
export type Project = {
  _id: string;
  version: number;
  name: string;
  description?: string;
  instructions?: string;
  visibility?: string;
  repositories?: Array<{ id: string; name: string; url: string; instructions?: string; git?: { canonicalRemoteUrl: string; rootCommit: string } }>;
  areas?: string[];
  createdAt?: string;
  updatedAt?: string;
};
export type ProjectSummary = { project: Project; taskSummary: Record<string, unknown> };
export type AdminCredential = {
  credentialId: string;
  email: string;
  scope: 'human' | 'agent';
  systemAdmin: boolean;
  state: 'active' | 'revoked';
  createdAt: string | null;
  projects?: Array<{ projectId: string; projectName: string | null; role: string | null }>;
  projectId?: string;
  projectName?: string | null;
  role?: string | null;
};
export type ResponsibleProfile = { userId: string; contentType: 'image/png' | 'image/jpeg' | 'image/webp'; data: string };
export type AdminCredentialPage = { items: AdminCredential[]; profiles?: ResponsibleProfile[]; next?: string | null };
export type Task = {
  _id: string;
  version: number;
  name: string;
  description?: string;
  instructions?: string;
  status: string;
  area?: string;
  repositoryId?: string;
  dependencies?: string[];
  type?: string;
  priority?: number;
  responsible?: string;
  featureId?: string | null;
  plannedStartAt?: string | null;
  plannedDueAt?: string | null;
  progressLabel?: string | null;
  acceptance?: string[];
  acceptanceProgress?: boolean[];
  acceptanceEvidence?: Array<string | null>;
  markdownCount?: number;
  checked?: boolean;
  checkedAt?: string;
  checkedBy?: string;
  createdAt?: string;
  updatedAt?: string;
  leaseUntil?: string;
  workspace?: { unreadCount: number; openQuestionCount: number; conversationCount: number; hasGitDiff: boolean; latestDiff: Record<string, unknown> | null };
};
export type TaskWorkspaceSearch = {
  projectId: string;
  quick?: Record<string, unknown>;
  expression?: import('./features/tasks/advanced-filter').FilterNode;
  sort?: 'priority' | 'updated' | 'created' | 'name' | 'status';
  limit?: number;
  after?: string;
};
export type TaskWorkspaceResult = {
  items: Task[];
  total: number;
  next: string | null;
  summary: { total: number; running: number; review: number; done: number; checked: number; sync: { questions: number; unread: number; diff: number } };
};
export type TaskAttachment = { id: string; name: string; contentType: string; size: number; createdAt: string };
export const MAX_TASK_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export class ApiRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

const apiPrefix = import.meta.env?.DEV ? '/api' : '';

export async function request<T>(token: string, path: string, options: { method?: string; body?: unknown; gzip?: boolean } = {}): Promise<T> {
  let body: BodyInit | undefined = options.body === undefined ? undefined : JSON.stringify(options.body);
  let contentEncoding: Record<string, string> = {};
  if (body && options.gzip && typeof CompressionStream !== 'undefined') {
    const compressed = new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'));
    body = await new Response(compressed).blob();
    contentEncoding = { 'content-encoding': 'gzip' };
  }
  const response = await fetch(apiPrefix + path, {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers: {
      authorization: 'Bearer ' + token,
      ...(options.body === undefined ? {} : { 'content-type': 'application/json', ...contentEncoding })
    },
    ...(body === undefined ? {} : { body })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof data?.reason === 'string' ? data.reason : typeof data?.error === 'string' ? data.error : 'Falha na solicitação (' + response.status + ').';
    throw new ApiRequestError(message, response.status);
  }
  return data as T;
}

function attachmentRequestError(body: string, status: number) {
  let data: any = {};
  try { data = JSON.parse(body); } catch { }
  const message = typeof data?.reason === 'string' ? data.reason : typeof data?.error === 'string' ? data.error : `Falha na solicitação (${status}).`;
  return new ApiRequestError(message, status);
}

function taskAttachmentPath(projectId: string, taskId: string) {
  return `/admin/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/attachments`;
}

export async function listTaskAttachments(token: string, projectId: string, taskId: string): Promise<TaskAttachment[]> {
  const result = await request<{ items: TaskAttachment[] }>(token, taskAttachmentPath(projectId, taskId));
  return result.items;
}

export function uploadTaskAttachment(
  token: string,
  projectId: string,
  taskId: string,
  file: File,
  onProgress?: (progress: number | null) => void
): Promise<TaskAttachment> {
  if (file.size > MAX_TASK_ATTACHMENT_BYTES) return Promise.reject(new ApiRequestError('O arquivo deve ter no máximo 25 MiB.', 413));
  const query = new URLSearchParams({ filename: file.name });
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', apiPrefix + taskAttachmentPath(projectId, taskId) + '?' + query.toString());
    xhr.setRequestHeader('authorization', 'Bearer ' + token);
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = event => onProgress?.(event.lengthComputable && event.total > 0 ? Math.round(event.loaded / event.total * 100) : null);
    xhr.onerror = () => reject(new ApiRequestError('Falha de rede ao enviar o arquivo.', 0));
    xhr.onabort = () => reject(new ApiRequestError('O envio do arquivo foi cancelado.', 0));
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) { reject(attachmentRequestError(xhr.responseText, xhr.status)); return; }
      try {
        const result = JSON.parse(xhr.responseText) as { attachment: TaskAttachment };
        resolve(result.attachment);
      } catch { reject(new ApiRequestError('A resposta do servidor não contém os dados do arquivo.', xhr.status)); }
    };
    xhr.send(file);
  });
}

export async function downloadTaskAttachment(token: string, projectId: string, taskId: string, attachmentId: string): Promise<Blob> {
  const response = await fetch(`${apiPrefix}${taskAttachmentPath(projectId, taskId)}/${encodeURIComponent(attachmentId)}`, {
    headers: { authorization: 'Bearer ' + token }
  });
  if (!response.ok) throw attachmentRequestError(await response.text(), response.status);
  return response.blob();
}

export async function renameTaskAttachment(token: string, projectId: string, taskId: string, attachmentId: string, fileName: string): Promise<TaskAttachment> {
  const result = await request<{ attachment: TaskAttachment }>(token, `${taskAttachmentPath(projectId, taskId)}/${encodeURIComponent(attachmentId)}`, {
    method: 'PATCH', body: { fileName }
  });
  return result.attachment;
}

export async function deleteTaskAttachment(token: string, projectId: string, taskId: string, attachmentId: string): Promise<void> {
  const response = await fetch(`${apiPrefix}${taskAttachmentPath(projectId, taskId)}/${encodeURIComponent(attachmentId)}`, {
    method: 'DELETE', headers: { authorization: 'Bearer ' + token }
  });
  if (!response.ok) throw attachmentRequestError(await response.text(), response.status);
}

// ---- Biblioteca de arquivos do projeto (grupos, vínculo com feature, download em lote) ----
export type ProjectFileGroup = 'documents' | 'flows' | 'screens' | 'other';
export type ProjectFile = { id: string; name: string; contentType: string; size: number; createdAt: string; group: ProjectFileGroup; featureId: string | null; uploadedBy: string | null };
export type ProjectFileFilter = { featureId?: string; withoutFeature?: boolean; group?: ProjectFileGroup };

function projectFilesPath(projectId: string) {
  return `/admin/projects/${encodeURIComponent(projectId)}/files`;
}

export async function listProjectFiles(token: string, projectId: string, filter: ProjectFileFilter = {}): Promise<ProjectFile[]> {
  const params = new URLSearchParams();
  if (filter.featureId) params.set('featureId', filter.featureId);
  else if (filter.withoutFeature) params.set('withoutFeature', 'true');
  if (filter.group) params.set('group', filter.group);
  const suffix = params.toString();
  return (await request<{ items: ProjectFile[] }>(token, projectFilesPath(projectId) + (suffix ? `?${suffix}` : ''))).items;
}

export async function listTaskInheritedFiles(token: string, projectId: string, taskId: string): Promise<{ featureId: string | null; items: ProjectFile[] }> {
  return request(token, `${taskAttachmentPath(projectId, taskId)}-inherited`);
}

export function uploadProjectFile(
  token: string,
  projectId: string,
  file: File,
  options: { group?: ProjectFileGroup; featureId?: string | null; onProgress?: (progress: number | null) => void } = {}
): Promise<ProjectFile> {
  if (file.size > MAX_TASK_ATTACHMENT_BYTES) return Promise.reject(new ApiRequestError('O arquivo deve ter no máximo 25 MiB.', 413));
  const query = new URLSearchParams({ filename: file.name });
  if (options.group) query.set('group', options.group);
  if (options.featureId) query.set('featureId', options.featureId);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', apiPrefix + projectFilesPath(projectId) + '?' + query.toString());
    xhr.setRequestHeader('authorization', 'Bearer ' + token);
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = event => options.onProgress?.(event.lengthComputable && event.total > 0 ? Math.round(event.loaded / event.total * 100) : null);
    xhr.onerror = () => reject(new ApiRequestError('Falha de rede ao enviar o arquivo.', 0));
    xhr.onabort = () => reject(new ApiRequestError('O envio do arquivo foi cancelado.', 0));
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) { reject(attachmentRequestError(xhr.responseText, xhr.status)); return; }
      try { resolve((JSON.parse(xhr.responseText) as { file: ProjectFile }).file); }
      catch { reject(new ApiRequestError('A resposta do servidor não contém os dados do arquivo.', xhr.status)); }
    };
    xhr.send(file);
  });
}

export async function downloadProjectFile(token: string, projectId: string, fileId: string): Promise<Blob> {
  const response = await fetch(`${apiPrefix}${projectFilesPath(projectId)}/${encodeURIComponent(fileId)}`, { headers: { authorization: 'Bearer ' + token } });
  if (!response.ok) throw attachmentRequestError(await response.text(), response.status);
  return response.blob();
}

export async function downloadProjectFilesZip(token: string, projectId: string, options: { ids?: string[]; featureId?: string; group?: ProjectFileGroup; folders?: boolean; name?: string } = {}): Promise<Blob> {
  const params = new URLSearchParams();
  if (options.ids?.length) params.set('ids', options.ids.join(','));
  if (options.featureId) params.set('featureId', options.featureId);
  if (options.group) params.set('group', options.group);
  if (options.folders === false) params.set('folders', '0');
  if (options.name) params.set('name', options.name);
  const response = await fetch(`${apiPrefix}${projectFilesPath(projectId)}/zip?${params.toString()}`, { headers: { authorization: 'Bearer ' + token } });
  if (!response.ok) throw attachmentRequestError(await response.text(), response.status);
  return response.blob();
}

export async function updateProjectFile(token: string, projectId: string, fileId: string, patch: { fileName?: string; group?: ProjectFileGroup; featureId?: string | null }): Promise<ProjectFile> {
  return (await request<{ file: ProjectFile }>(token, `${projectFilesPath(projectId)}/${encodeURIComponent(fileId)}`, { method: 'PATCH', body: patch })).file;
}

export async function updateProjectFiles(token: string, projectId: string, ids: string[], patch: { group?: ProjectFileGroup; featureId?: string | null }): Promise<ProjectFile[]> {
  return (await request<{ items: ProjectFile[] }>(token, projectFilesPath(projectId), { method: 'PATCH', body: { ids, ...patch } })).items;
}

export async function deleteProjectFile(token: string, projectId: string, fileId: string): Promise<void> {
  const response = await fetch(`${apiPrefix}${projectFilesPath(projectId)}/${encodeURIComponent(fileId)}`, { method: 'DELETE', headers: { authorization: 'Bearer ' + token } });
  if (!response.ok) throw attachmentRequestError(await response.text(), response.status);
}

export function query<T>(token: string, tool: string, args: Record<string, unknown>): Promise<T> {
  return request<T>(token, '/admin/query', { body: { tool, arguments: args } });
}

export function searchTaskWorkspace(token: string, input: TaskWorkspaceSearch): Promise<TaskWorkspaceResult> {
  return request<TaskWorkspaceResult>(token, '/admin/tasks/search', { body: input });
}

export async function allRecords<T>(token: string, args: Record<string, unknown>): Promise<T[]> {
  const items: T[] = [];
  let after: string | undefined;
  do {
    const page = await query<ApiPage<T>>(token, 'list_records', { ...args, limit: 100, ...(after ? { after } : {}) });
    items.push(...page.items);
    after = page.next ?? undefined;
  } while (after);
  return items;
}

export async function listProjects(token: string): Promise<ProjectSummary[]> {
  const items: ProjectSummary[] = [];
  let after: string | undefined;
  do {
    const params = new URLSearchParams({ limit: '100' });
    if (after) params.set('after', after);
    const page = await request<ApiPage<ProjectSummary>>(token, '/admin/projects/summary?' + params.toString());
    items.push(...page.items);
    after = page.next ?? undefined;
  } while (after);
  return items;
}

export async function listAdminCredentials(token: string, filters: {
  projectId?: string;
  scope?: 'human' | 'agent';
  status?: 'active' | 'revoked';
  email?: string;
  after?: string;
  limit?: number;
}): Promise<AdminCredentialPage> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  return request<AdminCredentialPage>(token, '/admin/credentials?' + params.toString());
}

export function operationId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();

  // randomUUID is restricted to secure contexts; getRandomValues also works over HTTP.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
