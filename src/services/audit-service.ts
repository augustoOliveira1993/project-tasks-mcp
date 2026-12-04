import { Credential, Event, Project, Task } from '../db.js';
import { DomainError, redactActivityDetail, type Actor, type Service } from '../service.js';
import { PageCursorError, pageByDate } from '../pagination.js';

export type AuditQuery = {
  projectId?: string;
  taskId?: string;
  author?: string;
  credentialId?: string;
  tool?: string;
  action?: string;
  kind?: string;
  origin?: string;
  from?: string;
  to?: string;
  search?: string;
  after?: string;
  limit: number;
};

const HIDDEN = '[DADO SENSÍVEL OCULTO]';
const SENSITIVE_KEY = /token|secret|password|passwd|hash|authorization|api[_-]?key|private[_-]?key|cookie|credential(?!id)/i;
const MAX_STRING = 4000;

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const contains = (value: string) => ({ $regex: escapeRegex(value), $options: 'i' });

/** Remove segredos e cortes de tamanho de qualquer valor gravado em Event.data. */
export function redactAuditValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    const clean = redactActivityDetail(value);
    return clean.length > MAX_STRING ? `${clean.slice(0, MAX_STRING)}…` : clean;
  }
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (depth >= 6) return '[truncado]';
  if (Array.isArray(value)) return value.slice(0, 50).map(item => redactAuditValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
    out[key] = SENSITIVE_KEY.test(key) ? HIDDEN : redactAuditValue(item, depth + 1);
  }
  return out;
}

function parseDate(value: string | undefined, label: string, endOfDay = false) {
  if (!value) return undefined;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const date = new Date(dateOnly && endOfDay ? `${value}T23:59:59.999Z` : value);
  if (Number.isNaN(date.getTime())) throw new DomainError(`Invalid ${label} date`, 400);
  return date;
}

function buildFilter(q: AuditQuery) {
  const and: Record<string, unknown>[] = [];
  if (q.projectId) and.push({ projectId: q.projectId });
  if (q.taskId) and.push({ $or: [{ entityId: q.taskId }, { 'data.taskId': q.taskId }, { 'data.relatedTaskId': q.taskId }, { 'data.targetId': q.taskId }] });
  if (q.author) and.push({ author: contains(q.author) });
  if (q.credentialId) and.push({ credentialId: q.credentialId });
  if (q.tool) and.push({ toolName: contains(q.tool) });
  if (q.action) and.push({ action: q.action });
  if (q.kind) and.push({ kind: q.kind });
  if (q.origin) and.push({ origin: contains(q.origin) });
  const from = parseDate(q.from, 'from');
  const to = parseDate(q.to, 'to', true);
  if (from || to) and.push({ at: { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } });
  if (q.search) {
    const re = contains(q.search);
    and.push({ $or: [{ summary: re }, { detail: re }, { toolName: re }, { action: re }, { kind: re }, { author: re }, { entityId: re }] });
  }
  return and.length ? { $and: and } : {};
}

function dto(item: any, projects: Map<string, string>, tasks: Map<string, string>) {
  const taskId = item.data?.taskId ?? item.data?.relatedTaskId ?? (item.data?.targetKind === 'task' ? item.data?.targetId : undefined) ?? (item.kind?.startsWith('task.') ? item.entityId : undefined) ?? null;
  return {
    _id: item._id,
    at: item.at,
    projectId: item.projectId ?? null,
    projectName: item.projectId ? projects.get(item.projectId) ?? null : null,
    taskId,
    taskName: taskId ? tasks.get(String(taskId)) ?? null : null,
    entityId: item.entityId ?? null,
    action: item.action ?? null,
    kind: item.kind ?? null,
    toolName: item.toolName ?? item.data?.toolName ?? null,
    summary: item.summary ?? item.action ?? null,
    detail: typeof item.detail === 'string' ? redactActivityDetail(item.detail) : null,
    author: item.author?.trim() || null,
    origin: item.origin?.trim() || null,
    credentialId: item.credentialId ?? null,
    agent: item.actor?.agent ?? null,
    git: item.git ? redactAuditValue(item.git) : null
  };
}

export class AuditService {
  constructor(private readonly service: Service) {}

  private async requireSystemAdmin(actor: Actor) {
    const capabilities = await this.service.adminCapabilities(actor);
    if (!capabilities.systemAdmin) throw new DomainError('System administrator required', 403);
  }

  private async lookups(items: any[]) {
    const projectIds = [...new Set(items.map(i => i.projectId).filter((v): v is string => typeof v === 'string' && !!v))];
    const taskIds = [...new Set(items.map(i => i.data?.taskId ?? i.data?.relatedTaskId ?? (i.data?.targetKind === 'task' ? i.data?.targetId : undefined) ?? (i.kind?.startsWith('task.') ? i.entityId : undefined)).filter((v): v is string => typeof v === 'string' && !!v))];
    const [projects, tasks] = await Promise.all([
      projectIds.length ? Project.find({ _id: { $in: projectIds } }).select('_id name').lean() : [],
      taskIds.length ? Task.find({ _id: { $in: taskIds } }).select('_id name').lean() : []
    ]);
    return {
      projects: new Map(projects.map((p: any) => [String(p._id), String(p.name)])),
      tasks: new Map(tasks.map((t: any) => [String(t._id), String(t.name)]))
    };
  }

  async list(actor: Actor, query: AuditQuery) {
    await this.requireSystemAdmin(actor);
    const filter = buildFilter(query);
    let page;
    try { page = await pageByDate<any>(Event, filter, query.after, query.limit, 'at', false, -1); }
    catch (error) { if (error instanceof PageCursorError) throw new DomainError(error.message, 400); throw error; }
    const { projects, tasks } = await this.lookups(page.items);
    return { items: page.items.map(item => dto(item, projects, tasks)), next: page.next };
  }

  async detail(actor: Actor, id: string) {
    await this.requireSystemAdmin(actor);
    const item = await Event.findById(id).lean();
    if (!item) throw new DomainError('Event not found', 404);
    const { projects, tasks } = await this.lookups([item]);
    const credential = item.credentialId ? await Credential.findById(item.credentialId).select('_id userId scope revoked').lean() : null;
    return {
      ...dto(item, projects, tasks),
      actor: redactAuditValue(item.actor ?? null),
      credential: credential ? { _id: credential._id, userId: credential.userId ?? null, scope: credential.scope ?? null, revoked: credential.revoked === true } : null,
      data: redactAuditValue(item.data ?? null)
    };
  }

  /** Valores distintos para popular filtros (ação, tipo, origem). */
  async facets(actor: Actor) {
    await this.requireSystemAdmin(actor);
    const [actions, kinds, origins, tools] = await Promise.all([
      Event.distinct('action'), Event.distinct('kind'), Event.distinct('origin'), Event.distinct('toolName')
    ]);
    const clean = (list: unknown[]) => list.filter((v): v is string => typeof v === 'string' && !!v).sort().slice(0, 300);
    return { actions: clean(actions), kinds: clean(kinds), origins: clean(origins), tools: clean(tools) };
  }
}
