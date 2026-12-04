import mongoose, { type ClientSession, type Model } from 'mongoose';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ActionProposal, AutomationPolicy, Project, Feature, Task, Execution, Event, TaskMessage, Conversation, ConversationMessage, ConversationRead, DeliveryEvent, DeliveryRead, TaskRead, TaskDiff, AutomationJob, MarkdownDocument, MarkdownRevision, Operation, Credential, ResponsibleProfile, Bootstrap, TASK_SEARCH_TEXT_INDEX_KEYS } from './db.js';
import type { TaskContextDto } from './contracts.js';
import { pageByCreatedAt, pageByDate, PageCursorError } from './pagination.js';
import { EventHub, readEvents } from './events.js';
import { logger } from './logger.js';
import { validateTaskDependencyGraph } from './services/task-dependency-service.js';
import { getTaskContext } from './services/task-context-service.js';
import { getGlobalDashboard } from './services/global-dashboard-service.js';
import { getPortfolioDashboard, getProjectDashboard } from './services/project-dashboard-service.js';
import { Automation } from './services/automation-service.js';
import { taskMessageAuthorMetadata } from './services/task-message-author.js';
import { deleteProjectCascade, ProjectDeletionConflict } from './services/project-deletion-service.js';
import { deleteTaskCascade, TaskDeletionConflict } from './services/task-deletion-service.js';
import { ConversationService } from './services/conversation-service.js';
import { ProjectMemoryService } from './services/project-memory-service.js';
import { exportProject } from './services/project-export-service.js';
import { importProject, ProjectImportError } from './services/project-import-service.js';
import { eventOrigin } from './event-origin.js';
import { zipStore } from './zip-store.js';
import { areasForProject } from './area-catalog.js';
import { normalizeGitRemote } from './git-remote.js';
import { tools, adminSchema, approveActionProposalSchema, approveTasksSchema, changeTaskStatusSchema, setTaskAcceptanceCriterionSchema, setTaskCheckedSchema, projectDataPatch, featureData, taskDataPatch, states, id as idSchema, userId as userIdSchema } from './schema.js';
import { taskWorkspaceSearch } from './schema.js';
import { compileTaskFilter, quickFlagFilter, taskFilterContentFields, taskFilterSorts, taskFilterUsesCollaboration, type TaskContentFilterField, type TaskFilterNode } from './task-workspace-search.js';

export class DomainError extends Error { constructor(message: string, public status = 409) { super(message); } }
export type Actor = { id: string; userId: string; scope: string; systemAdmin: boolean; projectToken?: string; sessionId?: string; jobId?: string; runnerId?: string; clientName?: string };
export const TASK_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
export const TASK_ATTACHMENT_MCP_REQUEST_BYTES = Math.ceil(TASK_ATTACHMENT_MAX_BYTES / 3) * 4 + 16 * 1024;
export const PROJECT_FILE_GROUPS = ['documents', 'flows', 'screens', 'other'] as const;
export type ProjectFileGroup = typeof PROJECT_FILE_GROUPS[number];
const PROJECT_FILE_ZIP_FOLDERS: Record<ProjectFileGroup, string> = { documents: 'documentos', flows: 'fluxos', screens: 'telas', other: 'outros' };
const PROJECT_FILE_ZIP_MAX_ENTRIES = 500;
const PROJECT_FILE_ZIP_MAX_BYTES = 1024 * 1024 * 1024;
const PROJECT_FILE_BULK_MAX = 100;
export function projectFileGroupFor(fileName: string, contentType = ''): ProjectFileGroup {
  const dot = fileName.lastIndexOf('.');
  const extension = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';
  if (['md', 'markdown', 'txt', 'doc', 'docx', 'odt', 'rtf', 'pdf'].includes(extension)) return 'documents';
  if (['mmd', 'mermaid', 'drawio', 'bpmn', 'puml', 'svg'].includes(extension)) return 'flows';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'html', 'htm', 'fig'].includes(extension) || (contentType.startsWith('image/') && !contentType.includes('svg'))) return 'screens';
  return 'other';
}
const RESPONSIBLE_AVATAR_MAX_BYTES = 96 * 1024;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const taskSearchPrefixFields = Object.entries(TASK_SEARCH_TEXT_INDEX_KEYS)
  .filter(([, direction]) => direction === 'text')
  .map(([field]) => field);
const projectDto = (project: any) => ({
  _id: project._id, version: project.version, archived: project.archived, name: project.name,
  description: project.description, instructions: project.instructions, visibility: project.visibility,
  repositories: project.repositories, areas: areasForProject(project), createdAt: project.createdAt, updatedAt: project.updatedAt
});
const memberKey = (userId: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(userId) ? userId : 'email_' + hash(userId.toLowerCase()).slice(0, 32);
const projectTaskReadKey = '__project_baseline__';
function normalizeWorkspaceRoot(value: string) {
  let root = value.trim();
  if (/^file:/i.test(root)) {
    try { root = decodeURIComponent(new URL(root).pathname); } catch { }
  }
  root = root.replaceAll('\\', '/').replace(/^\/([a-z]:\/)/i, '$1').replace(/\/+$/, '');
  return /^[a-z]:\//i.test(root) ? root.toLowerCase() : root;
}
function requireThat(value: unknown, message: string, status = 409): asserts value { if (!value) throw new DomainError(message, status); }
function taskAttachmentFileName(value: string) {
  const fileName = value.replace(/[\r\n\0]/g, '').replaceAll('\\', '/').split('/').at(-1)?.trim() ?? '';
  requireThat(fileName.length > 0 && fileName !== '.' && fileName !== '..' && Buffer.byteLength(fileName, 'utf8') <= 255, 'Invalid file name', 400);
  return fileName;
}
function decodeTaskAttachmentBase64(value: string) {
  requireThat(value.length % 4 === 0, 'Invalid Base64 file contents', 400);
  const content = Buffer.from(value, 'base64');
  requireThat(content.length <= TASK_ATTACHMENT_MAX_BYTES, 'File exceeds maximum size', 413);
  requireThat(content.toString('base64') === value, 'Invalid Base64 file contents', 400);
  return content;
}
function decodeResponsibleAvatar(contentType: string, value: string) {
  requireThat(value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value), 'Invalid Base64 avatar', 400);
  const content = Buffer.from(value, 'base64');
  requireThat(content.length > 0 && content.length <= RESPONSIBLE_AVATAR_MAX_BYTES, 'Avatar exceeds maximum size of 96 KiB', 413);
  requireThat(content.toString('base64') === value, 'Invalid Base64 avatar', 400);
  const isPng = contentType === 'image/png' && content.length >= 8 && content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isJpeg = contentType === 'image/jpeg' && content.length >= 3 && content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff;
  const isWebp = contentType === 'image/webp' && content.length >= 12 && content.toString('ascii', 0, 4) === 'RIFF' && content.toString('ascii', 8, 12) === 'WEBP';
  requireThat(isPng || isJpeg || isWebp, 'Avatar content does not match a supported image type', 400);
  return content;
}
export function redactActivityDetail(value: string) {
  return value
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, '[DADO SENSÍVEL OCULTO]')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[DADO SENSÍVEL OCULTO]@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [DADO SENSÍVEL OCULTO]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, '[DADO SENSÍVEL OCULTO]')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|client[_-]?secret|private[_-]?key|authorization)(\s*["']?\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi, '$1$2[DADO SENSÍVEL OCULTO]');
}
const models: Record<string, Model<any>> = { project: Project, feature: Feature, task: Task };
export async function authenticate(token: string, scope: string): Promise<Actor> {
  const c = await Credential.findOne({ hash: hash(token), revoked: false, scope }).lean();
  requireThat(c, 'Invalid credential or scope', 401);
  return { id: c._id!, userId: c.userId!, scope: c.scope!, systemAdmin: !!c.systemAdmin };
}
export async function authenticateAny(token: string): Promise<Actor> {
  const c = await Credential.findOne({ hash: hash(token), revoked: false }).lean();
  requireThat(c, 'Invalid credential', 401);
  return { id: c._id!, userId: c.userId!, scope: c.scope!, systemAdmin: !!c.systemAdmin };
}
export function trustedLocal(email: string, projectToken?: string): Actor {
  const normalized = email.trim().toLowerCase();
  requireThat(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalized), 'X-Project-Tasks-Email must be a valid email', 401);
  return { id: 'trusted:' + memberKey(normalized), userId: normalized, scope: 'trusted_local', systemAdmin: false, projectToken };
}
export async function bootstrap(userId: string) {
  userIdSchema.parse(userId);
  const token = randomBytes(32).toString('hex');
  await mongoose.connection.transaction(async s => {
    await Bootstrap.create([{ _id: 'initial-admin' }], { session: s });
    const credentialId = randomUUID();
    await Credential.create([{ _id: credentialId, userId, hash: hash(token), scope: 'human', systemAdmin: true }], { session: s });
    await Event.create([{ _id: randomUUID(), entityId: credentialId, action: 'bootstrap', author: userId, origin: 'Bootstrap do sistema', at: new Date() }], { session: s });
  });
  return token;
}
export async function recoverHumanToken(userId: string) {
  userIdSchema.parse(userId);
  const token = randomBytes(32).toString('hex');
  await mongoose.connection.transaction(async s => {
    const credentials = await Credential.find({ userId, scope: 'human', revoked: false }).session(s).lean();
    requireThat(credentials.length > 0, 'No active human credential for user', 404);
    await Credential.updateMany({ _id: { $in: credentials.map(c => c._id) } }, { $set: { revoked: true }, $inc: { fence: 1 } }, { session: s });
    const credentialId = randomUUID();
    await Credential.create([{ _id: credentialId, userId, hash: hash(token), scope: 'human', systemAdmin: credentials.some(c => c.systemAdmin) }], { session: s });
    await Event.create([{ _id: randomUUID(), entityId: credentialId, action: 'recover', author: userId, origin: 'Recuperação de credencial', at: new Date() }], { session: s });
  });
  return token;
}
export async function restoreSystemAdminToken(userId: string) {
  userIdSchema.parse(userId);
  const token = randomBytes(32).toString('hex');
  await mongoose.connection.transaction(async s => {
    requireThat(!await Credential.exists({ scope: 'human', systemAdmin: true, revoked: false }).session(s), 'An active system administrator already exists', 409);
    const credentialId = randomUUID();
    await Credential.create([{ _id: credentialId, userId, hash: hash(token), scope: 'human', systemAdmin: true }], { session: s });
    await Event.create([{ _id: randomUUID(), entityId: credentialId, action: 'restore_system_admin', author: userId, origin: 'Recuperação administrativa', at: new Date() }], { session: s });
  });
  return token;
}
export class Service {
  readonly events = new EventHub();
  readonly automation = new Automation(this);
  readonly conversations = new ConversationService(this);
  readonly memories = new ProjectMemoryService(this);
  private readonly taskWorkspaceSummaryCache = new Map<string, { expiresAt: number; summary: any; sync: any }>();
  constructor(public leaseMs = 30 * 60 * 1000) { requireThat(Number.isFinite(leaseMs) && leaseMs > 0, 'Invalid lease'); }
  private responsibleFor(actor: Actor) { const responsible = actor.userId.trim(); requireThat(responsible, 'Authenticated agent has no user identity', 401); return responsible; }
  onTaskEvent(listener: (event: any) => void) { return this.events.on(listener); }
  private markdownMeta(doc: any) { const value = plain(doc); delete value.__v; return value; }
  private async markdowns(projectId: string, targetKind: string, targetId: string, after?: string, limit = 25) {
    const filter: any = { projectId, targetKind, targetId };
    const items = await MarkdownDocument.find(after ? { $and: [filter, { _id: { $gt: after } }] } : filter).sort({ _id: 1 }).limit(limit + 1).lean();
    const more = items.length > limit; if (more) items.pop();
    return { items: items.map(d => this.markdownMeta(d)), next: more ? items.at(-1)!._id : null };
  }
  private async taskReadBaseline(projectId: string, userId: string, session?: ClientSession, persist = false) {
    const filter = { projectId, userId, taskId: projectTaskReadKey };
    const existing = await TaskRead.findOne(filter).session(session ?? null).lean();
    if (existing) return existing.lastSequence ?? 0;
    const [projectRead, project] = await Promise.all([
      DeliveryRead.findOne({ projectId, userId }).select('lastSequence').session(session ?? null).lean(),
      Project.findById(projectId).select('eventSequence').session(session ?? null).lean()
    ]);
    const cursor = projectRead?.lastSequence ?? project?.eventSequence ?? 0;
    if (!persist) return cursor;
    try {
      const baseline = await TaskRead.findOneAndUpdate(filter, { $setOnInsert: { lastSequence: cursor } }, { upsert: true, returnDocument: 'after', session }).lean();
      return baseline?.lastSequence ?? cursor;
    } catch (error) {
      if (session || (error as any)?.code !== 11000) throw error;
      return (await TaskRead.findOne(filter).select('lastSequence').lean())?.lastSequence ?? cursor;
    }
  }
  private async taskReadCursor(projectId: string, userId: string, taskId: string, session?: ClientSession) {
    const [baseline, read] = await Promise.all([
      this.taskReadBaseline(projectId, userId, session),
      TaskRead.findOne({ projectId, userId, taskId }).select('lastSequence').session(session ?? null).lean()
    ]);
    return Math.max(baseline, read?.lastSequence ?? 0);
  }
  private async unreadTasks(actor: Actor, projectId: string, baseline: number) {
    const grouped = await DeliveryEvent.aggregate([
      { $match: { projectId, sequence: { $gt: baseline }, author: { $ne: actor.userId }, taskIds: { $exists: true, $ne: [] } } },
      { $unwind: '$taskIds' },
      {
        $lookup: {
          from: TaskRead.collection.name, let: { taskId: '$taskIds' }, pipeline: [
            { $match: { $expr: { $and: [{ $eq: ['$projectId', projectId] }, { $eq: ['$userId', actor.userId] }, { $eq: ['$taskId', '$$taskId'] }] } } },
            { $project: { _id: 0, lastSequence: 1 } }, { $limit: 1 }
          ], as: 'taskRead'
        }
      },
      { $addFields: { effectiveRead: { $max: [baseline, { $ifNull: [{ $arrayElemAt: ['$taskRead.lastSequence', 0] }, 0] }] } } },
      { $match: { $expr: { $gt: ['$sequence', '$effectiveRead'] } } },
      { $group: { _id: '$taskIds', unreadCount: { $sum: 1 }, lastSequence: { $max: '$sequence' }, lastActivity: { $max: '$at' } } },
      { $sort: { lastActivity: -1, _id: 1 } }, { $limit: 1000 }
    ]);
    const tasks = await Task.find({ projectId, archived: false, _id: { $in: grouped.map((row: any) => row._id) } }).select('_id name status featureId').lean();
    const taskById = new Map(tasks.map((task: any) => [task._id, task]));
    return grouped.flatMap((row: any) => {
      const task: any = taskById.get(row._id);
      return task ? [{ taskId: task._id, name: task.name, status: task.status, featureId: task.featureId ?? null, unreadCount: row.unreadCount, lastSequence: row.lastSequence, lastActivity: row.lastActivity }] : [];
    });
  }
  private async projectSyncReport(actor: Actor, a: any) {
    if (a.featureId) requireThat(await Feature.exists({ _id: a.featureId, projectId: a.projectId, archived: false }), 'Feature not found', 404);
    const tasks = await Task.find({ projectId: a.projectId, archived: false, ...(a.featureId ? { featureId: a.featureId } : {}) }).select('_id name status featureId updatedAt').sort({ createdAt: 1, _id: 1 }).lean();
    const taskIds = tasks.map((task: any) => task._id);
    if (!taskIds.length) return { projectId: a.projectId, featureId: a.featureId ?? null, generatedAt: new Date(), summary: { taskCount: 0, unreadTaskCount: 0, openQuestionCount: 0 }, tasks: [] };
    const [diffRows, activityRows, questions] = await Promise.all([
      TaskDiff.aggregate([
        { $match: { projectId: a.projectId, taskId: { $in: taskIds } } }, { $sort: { createdAt: -1, _id: -1 } },
        { $group: { _id: '$taskId', diff: { $first: { _id: '$_id', baseCommit: '$baseCommit', commit: '$commit', branch: '$branch', files: '$files', truncated: '$truncated', author: '$author', agent: '$agent', createdAt: '$createdAt' } } } }
      ]),
      DeliveryEvent.aggregate([
        { $match: { projectId: a.projectId, taskIds: { $in: taskIds } } }, { $unwind: '$taskIds' }, { $match: { taskIds: { $in: taskIds } } },
        { $sort: { sequence: -1 } }, { $group: { _id: '$taskIds', activity: { $first: { sequence: '$sequence', kind: '$kind', summary: '$summary', author: '$author', at: '$at' } } } }
      ]),
      TaskMessage.find({ projectId: a.projectId, taskId: { $in: taskIds }, type: 'pergunta' }).select('_id taskId relatedTaskId author message createdAt conversationId').sort({ createdAt: 1, _id: 1 }).lean()
    ]);
    const questionIds = questions.map((question: any) => question._id);
    const answers = questionIds.length ? await TaskMessage.find({ projectId: a.projectId, type: 'resposta', $or: [{ replyTo: { $in: questionIds } }, { conversationId: { $in: questions.map((question: any) => question.conversationId).filter(Boolean) } }] }).select('_id replyTo conversationId createdAt').sort({ createdAt: 1, _id: 1 }).lean() : [];
    const explicitlyAnswered = new Set(answers.map((answer: any) => answer.replyTo).filter(Boolean));
    const consumedLegacyAnswers = new Set<string>();
    const openQuestionsByTask = new Map<string, any[]>();
    for (const question of questions as any[]) {
      let answered = explicitlyAnswered.has(question._id);
      if (!answered && question.conversationId) {
        const legacyAnswer = (answers as any[]).find(answer => !answer.replyTo && answer.conversationId === question.conversationId && !consumedLegacyAnswers.has(answer._id) && answer.createdAt >= question.createdAt);
        if (legacyAnswer) { consumedLegacyAnswers.add(legacyAnswer._id); answered = true; }
      }
      if (!answered) openQuestionsByTask.set(question.taskId, [...(openQuestionsByTask.get(question.taskId) ?? []), {
        id: question._id, taskId: question.taskId, relatedTaskId: question.relatedTaskId ?? null, author: question.author,
        message: question.message, createdAt: question.createdAt, conversationId: question.conversationId ?? null
      }]);
    }
    const diffByTask = new Map(diffRows.map((row: any) => [row._id, row.diff]));
    const activityByTask = new Map(activityRows.map((row: any) => [row._id, row.activity]));
    const baseline = await this.taskReadBaseline(a.projectId, actor.userId, undefined, true);
    const unreadRows = (await this.unreadTasks(actor, a.projectId, baseline)).filter((row: any) => taskIds.includes(row.taskId));
    const unreadByTask = new Map(unreadRows.map((row: any) => [row.taskId, row]));
    const reportTasks = (tasks as any[]).map(task => {
      const diff: any = diffByTask.get(task._id);
      const activity: any = activityByTask.get(task._id);
      const questionActivity = openQuestionsByTask.get(task._id)?.at(-1);
      const candidates = [
        activity && { at: activity.at, kind: activity.kind, summary: activity.summary, author: activity.author, sequence: activity.sequence },
        diff && { at: diff.createdAt, kind: 'task.diff.published', summary: `Diff ${diff.commit ?? ''}`.trim(), author: diff.author },
        questionActivity && { at: questionActivity.createdAt, kind: 'task.question.open', summary: questionActivity.message, author: questionActivity.author },
        task.updatedAt && { at: task.updatedAt, kind: 'task.updated', summary: 'Tarefa atualizada' }
      ].filter(Boolean) as any[];
      candidates.sort((left, right) => new Date(right.at).getTime() - new Date(left.at).getTime());
      const unread: any = unreadByTask.get(task._id);
      return {
        taskId: task._id, name: task.name, status: task.status, featureId: task.featureId ?? null,
        latestActivity: candidates[0] ?? null,
        gitDiff: diff ?? null,
        openQuestions: openQuestionsByTask.get(task._id) ?? [],
        unread: { count: unread?.unreadCount ?? 0, cursor: unread?.lastSequence ?? null }
      };
    });
    return {
      projectId: a.projectId, featureId: a.featureId ?? null, generatedAt: new Date(),
      summary: { taskCount: reportTasks.length, unreadTaskCount: unreadRows.length, openQuestionCount: reportTasks.reduce((count, task) => count + task.openQuestions.length, 0) },
      tasks: reportTasks
    };
  }
  async exportProject(actor: Actor, projectId: string) {
    requireThat(actor.scope === 'human', 'Human credential required', 403);
    return mongoose.connection.transaction(async session => {
      await this.access(actor, projectId, false, true, session);
      return exportProject(projectId, session);
    }, { readConcern: { level: 'snapshot' } });
  }

  async importProject(actor: Actor, input: unknown) {
    // Administrador do projeto importa só em projeto que já existe e que ele administra; criar projeto exige administrador do sistema.
    const targetId = (input as { data?: { project?: { _id?: unknown } } } | null)?.data?.project?._id;
    let projectAdmin = false;
    if (actor.scope === 'human' && !actor.systemAdmin && typeof targetId === 'string') {
      const target = await Project.findById(targetId);
      projectAdmin = !!target && !target.archived && target.members?.get(memberKey(actor.userId)) === 'administrador';
    }
    requireThat(actor.scope === 'human' && (actor.systemAdmin || projectAdmin), 'System administrator required', 403);
    try {
      return await mongoose.connection.transaction(async session => {
        const credential = await Credential.updateOne({ _id: actor.id, scope: 'human', ...(actor.systemAdmin ? { systemAdmin: true } : {}), revoked: false }, { $inc: { fence: 1 } }, { session });
        requireThat(credential.matchedCount === 1, 'System administrator credential required', 403);
        return importProject(input, memberKey(actor.userId), actor.userId, session, eventOrigin(actor));
      });
    } catch (error) {
      if (error instanceof ProjectImportError) throw new DomainError(error.message, error.status);
      if ((error as { code?: number }).code === 11000) throw new DomainError('Conflito de IDs ou vínculos duplicados; nenhum dado foi importado.', 409);
      throw error;
    }
  }

  async access(actor: Actor, projectId: string, write = false, admin = false, session?: ClientSession) {
    if (actor.scope !== 'trusted_local' && actor.scope !== 'system') requireThat(await Credential.exists({ _id: actor.id, revoked: false, scope: actor.scope }).session(session ?? null), 'Credential revoked', 401);
    const p = await Project.findById(projectId).session(session ?? null);
    if (actor.systemAdmin) {
      requireThat(p, 'Project access denied', 403);
      if (write) requireThat(!p.archived, 'Project archived');
      return p;
    }
    if (actor.scope === 'trusted_local') {
      requireThat(p, 'Project access denied', 403);
      requireThat(p.visibility !== 'private' || (!!actor.projectToken && hash(actor.projectToken) === p.accessTokenHash), 'Project access token required', 403);
      if (admin) requireThat(p.members?.get(memberKey(actor.userId)) === 'administrador', 'Project administrator required', 403);
      if (write) requireThat(!p.archived, 'Project archived');
      return p;
    }
    const role = p?.members?.get(memberKey(actor.userId));
    requireThat(p && role && (!write || role !== 'leitor') && (!admin || role === 'administrador'), 'Project access denied', 403);
    if (write) requireThat(!p.archived, 'Project archived');
    return p;
  }
  private taskAttachmentBucket() {
    const db = mongoose.connection.db;
    requireThat(db, 'Database unavailable', 503);
    return new mongoose.mongo.GridFSBucket(db, { bucketName: 'taskAttachments' });
  }
  private taskAttachmentFiles() {
    const db = mongoose.connection.db;
    requireThat(db, 'Database unavailable', 503);
    return db.collection('taskAttachments.files');
  }
  private async taskAttachmentTask(actor: Actor, projectId: string, taskId: string, write: boolean, session?: ClientSession) {
    await this.access(actor, projectId, write, false, session);
    const task = await Task.findOne({ _id: taskId, projectId }).select('_id').session(session ?? null).lean();
    requireThat(task, 'Task not found', 404);
  }
  private async taskAttachmentRecord(actor: Actor, projectId: string, taskId: string, attachmentId: string, write: boolean, session?: ClientSession) {
    await this.taskAttachmentTask(actor, projectId, taskId, write, session);
    requireThat(/^[a-f0-9]{24}$/i.test(attachmentId), 'Invalid attachment ID', 400);
    const _id = new mongoose.mongo.ObjectId(attachmentId);
    const filter = { _id, 'metadata.projectId': projectId, 'metadata.taskId': taskId };
    const file = await this.taskAttachmentFiles().findOne(filter, { session });
    requireThat(file, 'Attachment not found', 404);
    return { file, filter, _id };
  }
  private taskAttachmentDto(file: any) {
    return {
      id: String(file._id),
      name: file.filename,
      contentType: file.metadata?.contentType ?? 'application/octet-stream',
      size: file.length,
      createdAt: file.uploadDate
    };
  }
  async createTaskAttachment(actor: Actor, input: { projectId: string; taskId: string; fileName: string; contentType: string; content: Buffer; operationKey?: string }) {
    await this.taskAttachmentTask(actor, input.projectId, input.taskId, true);
    requireThat(Buffer.isBuffer(input.content) && input.content.length <= TASK_ATTACHMENT_MAX_BYTES, 'Invalid file size', 413);
    const fileName = taskAttachmentFileName(input.fileName);
    const contentType = input.contentType.trim().toLowerCase().split(';', 1)[0];
    requireThat(contentType.length <= 255 && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(contentType), 'Invalid content type', 400);
    const bucket = this.taskAttachmentBucket();
    const upload = bucket.openUploadStream(fileName, {
      metadata: {
        projectId: input.projectId, taskId: input.taskId, originalName: fileName,
        contentType, uploadedBy: actor.userId, ...(input.operationKey ? { operationKey: input.operationKey } : {})
      }
    });
    try {
      await pipeline(Readable.from([input.content]), upload);
      const file = await bucket.find({ _id: upload.id }).next();
      requireThat(file, 'Attachment could not be stored', 500);
      return this.taskAttachmentDto(file);
    } catch (error) {
      await bucket.delete(upload.id).catch(() => undefined);
      throw error;
    }
  }
  async listTaskAttachments(actor: Actor, projectId: string, taskId: string) {
    await this.taskAttachmentTask(actor, projectId, taskId, false);
    const files = await this.taskAttachmentBucket().find({ 'metadata.projectId': projectId, 'metadata.taskId': taskId })
      .sort({ uploadDate: -1, _id: -1 }).toArray();
    return files.map(file => this.taskAttachmentDto(file));
  }
  async getTaskAttachment(actor: Actor, projectId: string, taskId: string, attachmentId: string) {
    const { file } = await this.taskAttachmentRecord(actor, projectId, taskId, attachmentId, false);
    const bucket = this.taskAttachmentBucket();
    return { attachment: this.taskAttachmentDto(file), stream: bucket.openDownloadStream(file._id) };
  }
  async getTaskAttachmentBase64(actor: Actor, projectId: string, taskId: string, attachmentId: string) {
    const { attachment, stream } = await this.getTaskAttachment(actor, projectId, taskId, attachmentId);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      requireThat(size <= TASK_ATTACHMENT_MAX_BYTES, 'Attachment exceeds MCP transfer limit', 413);
      chunks.push(bytes);
    }
    return { attachment, contentBase64: Buffer.concat(chunks, size).toString('base64') };
  }
  async renameTaskAttachment(actor: Actor, projectId: string, taskId: string, attachmentId: string, fileName: string, session?: ClientSession) {
    const safeName = taskAttachmentFileName(fileName);
    const { file, filter } = await this.taskAttachmentRecord(actor, projectId, taskId, attachmentId, true, session);
    const result = await this.taskAttachmentFiles().updateOne(filter, { $set: { filename: safeName, 'metadata.originalName': safeName } }, { session });
    requireThat(result.matchedCount === 1, 'Attachment not found', 404);
    return this.taskAttachmentDto({ ...file, filename: safeName, metadata: { ...file.metadata, originalName: safeName } });
  }
  async deleteTaskAttachment(actor: Actor, projectId: string, taskId: string, attachmentId: string, session?: ClientSession): Promise<{ attachmentId: string; deleted: true }> {
    if (!session) return mongoose.connection.transaction(s => this.deleteTaskAttachment(actor, projectId, taskId, attachmentId, s));
    const { file, filter } = await this.taskAttachmentRecord(actor, projectId, taskId, attachmentId, true, session);
    const deleted = await this.taskAttachmentFiles().deleteOne(filter, { session });
    requireThat(deleted.deletedCount === 1, 'Attachment not found', 404);
    await mongoose.connection.db!.collection('taskAttachments.chunks').deleteMany({ files_id: file._id }, { session });
    return { attachmentId, deleted: true };
  }
  // ---- Arquivos do projeto: ficam no mesmo bucket GridFS, sem taskId, com grupo e feature opcional ----
  private projectFileFilter(projectId: string, extra: Record<string, unknown> = {}) {
    return { 'metadata.projectId': projectId, 'metadata.scope': 'project', ...extra };
  }
  private async assertProjectFeature(projectId: string, featureId: string, session?: ClientSession) {
    requireThat(await Feature.exists({ _id: featureId, projectId }).session(session ?? null), 'Feature not found', 404);
  }
  private projectFileDto(file: any) {
    const name: string = file.filename;
    const contentType: string = file.metadata?.contentType ?? 'application/octet-stream';
    return {
      id: String(file._id),
      name,
      contentType,
      size: file.length as number,
      createdAt: file.uploadDate,
      group: (PROJECT_FILE_GROUPS as readonly string[]).includes(file.metadata?.group) ? file.metadata.group as ProjectFileGroup : projectFileGroupFor(name, contentType),
      featureId: (file.metadata?.featureId as string | undefined) ?? null,
      uploadedBy: (file.metadata?.uploadedBy as string | undefined) ?? null
    };
  }
  private async projectFileRecord(actor: Actor, projectId: string, fileId: string, write: boolean, session?: ClientSession) {
    await this.access(actor, projectId, write, false, session);
    requireThat(/^[a-f0-9]{24}$/i.test(fileId), 'Invalid file ID', 400);
    const filter = this.projectFileFilter(projectId, { _id: new mongoose.mongo.ObjectId(fileId) });
    const file = await this.taskAttachmentFiles().findOne(filter, { session });
    requireThat(file, 'File not found', 404);
    return { file, filter };
  }
  async createProjectFile(actor: Actor, input: { projectId: string; featureId?: string | null; group?: ProjectFileGroup; fileName: string; contentType: string; content: Buffer }) {
    await this.access(actor, input.projectId, true, false);
    if (input.featureId) await this.assertProjectFeature(input.projectId, input.featureId);
    requireThat(Buffer.isBuffer(input.content) && input.content.length <= TASK_ATTACHMENT_MAX_BYTES, 'Invalid file size', 413);
    const fileName = taskAttachmentFileName(input.fileName);
    const contentType = input.contentType.trim().toLowerCase().split(';', 1)[0];
    requireThat(contentType.length <= 255 && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(contentType), 'Invalid content type', 400);
    const group = input.group ?? projectFileGroupFor(fileName, contentType);
    const bucket = this.taskAttachmentBucket();
    const upload = bucket.openUploadStream(fileName, {
      metadata: {
        projectId: input.projectId, scope: 'project', group, originalName: fileName, contentType, uploadedBy: actor.userId,
        ...(input.featureId ? { featureId: input.featureId } : {})
      }
    });
    try {
      await pipeline(Readable.from([input.content]), upload);
      const file = await bucket.find({ _id: upload.id }).next();
      requireThat(file, 'File could not be stored', 500);
      return this.projectFileDto(file);
    } catch (error) {
      await bucket.delete(upload.id).catch(() => undefined);
      throw error;
    }
  }
  async listProjectFiles(actor: Actor, projectId: string, query: { featureId?: string; withoutFeature?: boolean; group?: ProjectFileGroup } = {}) {
    await this.access(actor, projectId, false, false);
    const extra: Record<string, unknown> = {};
    if (query.featureId) extra['metadata.featureId'] = query.featureId;
    else if (query.withoutFeature) extra['metadata.featureId'] = { $exists: false };
    if (query.group) extra['metadata.group'] = query.group;
    const files = await this.taskAttachmentBucket().find(this.projectFileFilter(projectId, extra)).sort({ uploadDate: -1, _id: -1 }).toArray();
    return files.map(file => this.projectFileDto(file));
  }
  async listTaskInheritedFiles(actor: Actor, projectId: string, taskId: string) {
    await this.taskAttachmentTask(actor, projectId, taskId, false);
    const task = await Task.findOne({ _id: taskId, projectId }).select('featureId').lean();
    const featureId = (task as { featureId?: string | null } | null)?.featureId ?? null;
    if (!featureId) return { featureId: null, items: [] as ReturnType<Service['projectFileDto']>[] };
    return { featureId, items: await this.listProjectFiles(actor, projectId, { featureId }) };
  }
  async getProjectFile(actor: Actor, projectId: string, fileId: string) {
    const { file } = await this.projectFileRecord(actor, projectId, fileId, false);
    return { file: this.projectFileDto(file), stream: this.taskAttachmentBucket().openDownloadStream(file._id) };
  }
  async updateProjectFile(actor: Actor, projectId: string, fileId: string, patch: { fileName?: string; group?: ProjectFileGroup; featureId?: string | null }) {
    const { file, filter } = await this.projectFileRecord(actor, projectId, fileId, true);
    const $set: Record<string, unknown> = {};
    const $unset: Record<string, ''> = {};
    if (patch.fileName !== undefined) { const name = taskAttachmentFileName(patch.fileName); $set.filename = name; $set['metadata.originalName'] = name; }
    if (patch.group !== undefined) $set['metadata.group'] = patch.group;
    if (patch.featureId) { await this.assertProjectFeature(projectId, patch.featureId); $set['metadata.featureId'] = patch.featureId; }
    else if (patch.featureId === null) $unset['metadata.featureId'] = '';
    const update: Record<string, unknown> = {};
    if (Object.keys($set).length) update.$set = $set;
    if (Object.keys($unset).length) update.$unset = $unset;
    if (Object.keys(update).length) {
      const result = await this.taskAttachmentFiles().updateOne(filter, update);
      requireThat(result.matchedCount === 1, 'File not found', 404);
    }
    const fresh = await this.taskAttachmentFiles().findOne(filter);
    return this.projectFileDto(fresh ?? file);
  }
  async updateProjectFiles(actor: Actor, projectId: string, fileIds: string[], patch: { group?: ProjectFileGroup; featureId?: string | null }) {
    await this.access(actor, projectId, true, false);
    const ids = [...new Set(fileIds)];
    requireThat(ids.length > 0 && ids.length <= PROJECT_FILE_BULK_MAX, `Select between 1 and ${PROJECT_FILE_BULK_MAX} files`, 400);
    requireThat(ids.every(value => /^[a-f0-9]{24}$/i.test(value)), 'Invalid file ID', 400);
    requireThat(patch.group !== undefined || patch.featureId !== undefined, 'Nothing to update', 400);
    const objectIds = ids.map(value => new mongoose.mongo.ObjectId(value));
    const filter = this.projectFileFilter(projectId, { _id: { $in: objectIds } });
    requireThat(await this.taskAttachmentFiles().countDocuments(filter) === ids.length, 'File not found', 404);
    const update: Record<string, unknown> = {};
    if (patch.group !== undefined) update.$set = { 'metadata.group': patch.group };
    if (patch.featureId) { await this.assertProjectFeature(projectId, patch.featureId); update.$set = { ...(update.$set as object | undefined), 'metadata.featureId': patch.featureId }; }
    else if (patch.featureId === null) update.$unset = { 'metadata.featureId': '' };
    await this.taskAttachmentFiles().updateMany(filter, update);
    const files = await this.taskAttachmentBucket().find(filter).sort({ uploadDate: -1, _id: -1 }).toArray();
    return files.map(file => this.projectFileDto(file));
  }
  async deleteProjectFile(actor: Actor, projectId: string, fileId: string, session?: ClientSession): Promise<{ fileId: string; deleted: true }> {
    if (!session) return mongoose.connection.transaction(s => this.deleteProjectFile(actor, projectId, fileId, s));
    const { file, filter } = await this.projectFileRecord(actor, projectId, fileId, true, session);
    const deleted = await this.taskAttachmentFiles().deleteOne(filter, { session });
    requireThat(deleted.deletedCount === 1, 'File not found', 404);
    await mongoose.connection.db!.collection('taskAttachments.chunks').deleteMany({ files_id: file._id }, { session });
    return { fileId, deleted: true };
  }
  /** Prepara um ZIP (sem compressão) com os arquivos pedidos. Toda a validação acontece antes do primeiro byte. */
  async zipProjectFiles(actor: Actor, projectId: string, query: { ids?: string[]; featureId?: string; group?: ProjectFileGroup; folders?: boolean }) {
    await this.access(actor, projectId, false, false);
    const extra: Record<string, unknown> = {};
    if (query.ids?.length) {
      requireThat(query.ids.length <= PROJECT_FILE_ZIP_MAX_ENTRIES && query.ids.every(value => /^[a-f0-9]{24}$/i.test(value)), 'Invalid file selection', 400);
      extra._id = { $in: query.ids.map(value => new mongoose.mongo.ObjectId(value)) };
    }
    if (query.featureId) extra['metadata.featureId'] = query.featureId;
    if (query.group) extra['metadata.group'] = query.group;
    const files = await this.taskAttachmentBucket().find(this.projectFileFilter(projectId, extra)).sort({ uploadDate: 1, _id: 1 }).toArray();
    requireThat(files.length > 0, 'No files to download', 404);
    requireThat(files.length <= PROJECT_FILE_ZIP_MAX_ENTRIES, `Too many files (limit ${PROJECT_FILE_ZIP_MAX_ENTRIES})`, 413);
    requireThat(files.reduce((sum, file) => sum + file.length, 0) <= PROJECT_FILE_ZIP_MAX_BYTES, 'Selected files exceed the 1 GiB package limit', 413);
    const folders = query.folders !== false;
    const bucket = this.taskAttachmentBucket();
    const used = new Set<string>();
    const entries = files.map(file => {
      const dto = this.projectFileDto(file);
      const folder = folders ? `${PROJECT_FILE_ZIP_FOLDERS[dto.group]}/` : '';
      const dot = dto.name.lastIndexOf('.');
      const stem = dot > 0 ? dto.name.slice(0, dot) : dto.name;
      const extension = dot > 0 ? dto.name.slice(dot) : '';
      let name = `${folder}${dto.name}`;
      for (let n = 2; used.has(name.toLowerCase()); n++) name = `${folder}${stem}-${n}${extension}`;
      used.add(name.toLowerCase());
      return { name, id: file._id, modifiedAt: new Date(file.uploadDate) };
    });
    async function* readEntries() {
      for (const entry of entries) {
        const chunks: Buffer[] = [];
        for await (const chunk of bucket.openDownloadStream(entry.id)) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        yield { name: entry.name, data: Buffer.concat(chunks), modifiedAt: entry.modifiedAt };
      }
    }
    return { count: files.length, stream: Readable.from(zipStore(readEntries())) };
  }
  private async uploadTaskAttachmentTool(actor: Actor, a: any) {
    const content = decodeTaskAttachmentBase64(a.contentBase64);
    await this.taskAttachmentTask(actor, a.projectId, a.taskId, true);
    await mongoose.connection.transaction(s => this.automation.guard(actor, 'upload_task_attachment', a, s));
    const operationKey = `${actor.id}:${a.operationId}`;
    const fingerprint = hash(JSON.stringify({
      tool: 'upload_task_attachment', projectId: a.projectId, taskId: a.taskId,
      fileName: a.fileName, contentType: a.contentType, contentSha256: hash(a.contentBase64)
    }));
    const returnExisting = async () => {
      const operation = await Operation.findById(operationKey).lean();
      requireThat(operation && operation.fingerprint === fingerprint, 'Operation ID reused with different arguments');
      if (operation.result && operation.result.pending !== true) return operation.result;
      const file = await this.taskAttachmentBucket().find({ 'metadata.operationKey': operationKey, 'metadata.projectId': a.projectId, 'metadata.taskId': a.taskId }).next();
      if (file) {
        const result = { attachment: this.taskAttachmentDto(file) };
        await Operation.updateOne({ _id: operationKey, fingerprint }, { $set: { result } });
        return result;
      }
      throw new DomainError('Attachment operation is still in progress; reconcile it before retrying', 409);
    };
    const existing = await Operation.findById(operationKey).lean();
    if (existing) return returnExisting();
    try {
      await Operation.create([{ _id: operationKey, projectId: a.projectId, fingerprint, result: { pending: true } }]);
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      return returnExisting();
    }
    try {
      const attachment = await this.createTaskAttachment(actor, {
        projectId: a.projectId, taskId: a.taskId, fileName: a.fileName,
        contentType: a.contentType, content, operationKey
      });
      const result = { attachment };
      const stored = await Operation.updateOne({ _id: operationKey, fingerprint }, { $set: { result } });
      requireThat(stored.matchedCount === 1, 'Attachment operation receipt was lost', 503);
      await this.recordMcpToolCall(actor, 'upload_task_attachment', a);
      return result;
    } catch (error) {
      const storedFile = await this.taskAttachmentBucket().find({ 'metadata.operationKey': operationKey }).next().catch(() => null);
      if (!storedFile) await Operation.deleteOne({ _id: operationKey, fingerprint, 'result.pending': true }).catch(() => undefined);
      throw error;
    }
  }
  private async responsibleProfiles(userIds: Array<string | null | undefined>) {
    const ids = [...new Set(userIds.filter((userId): userId is string => typeof userId === 'string' && userId.length > 0).map(userId => userId.toLowerCase()))];
    if (!ids.length) return [];
    const profiles = await ResponsibleProfile.find({ _id: { $in: ids } }).select('_id avatarContentType avatarData').lean();
    return profiles.map(profile => ({ userId: profile._id, contentType: profile.avatarContentType, data: profile.avatarData }));
  }
  async listCredentials(actor: Actor, query: { projectId?: string; scope?: 'human' | 'agent'; status?: 'active' | 'revoked'; email?: string; after?: string; limit: number }) {
    requireThat(actor.scope === 'human', 'Human credential required', 403);
    const credential = await Credential.findOne({ _id: actor.id, scope: 'human', revoked: false }).select('systemAdmin').lean();
    requireThat(credential, 'Credential revoked', 401);
    const systemAdmin = !!credential.systemAdmin;
    requireThat(systemAdmin || !!query.projectId, 'System administrator or project administrator required', 403);
    if (query.projectId) {
      requireThat(query.scope !== 'agent', 'Agent credentials require system administrator access without a project filter', 403);
      await this.access(actor, query.projectId, false, true);
      const emailPattern = query.email?.trim() ? new RegExp(query.email.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : undefined;
      const credentialFilter: Record<string, unknown> = { 'credential.scope': 'human' };
      if (query.after) credentialFilter['credential._id'] = { $gt: query.after };
      if (query.status) credentialFilter['credential.revoked'] = query.status === 'revoked';
      if (emailPattern) credentialFilter['credential.userId'] = emailPattern;
      const events = await Event.aggregate([
        { $match: { projectId: query.projectId, action: { $in: ['issue_project_member', 'grant_credential_project'] } } },
        { $lookup: { from: Credential.collection.name, localField: 'entityId', foreignField: '_id', as: 'credential' } },
        { $unwind: '$credential' },
        { $match: credentialFilter },
        { $sort: { 'credential._id': 1, at: 1 } },
        { $group: { _id: '$credential._id', userId: { $first: '$credential.userId' }, scope: { $first: '$credential.scope' }, systemAdmin: { $first: '$credential.systemAdmin' }, revoked: { $first: '$credential.revoked' }, createdAt: { $first: '$credential.createdAt' }, projectId: { $first: '$projectId' }, role: { $first: '$data.role' } } },
        { $sort: { _id: 1 } },
        { $limit: query.limit + 1 }
      ]);
      const more = events.length > query.limit;
      if (more) events.pop();
      const project = await Project.findById(query.projectId).select('_id name').lean();
      const items = events.map(item => ({ credentialId: item._id, email: item.userId, scope: item.scope, systemAdmin: item.systemAdmin === true, state: item.revoked ? 'revoked' : 'active', createdAt: item.createdAt ?? null, projectId: item.projectId, projectName: project?.name ?? null, role: item.role ?? null, projects: [{ projectId: item.projectId, projectName: project?.name ?? null, role: item.role ?? null }] }));
      return { items, profiles: await this.responsibleProfiles(items.map(item => item.email)), next: more ? events.at(-1)?._id ?? null : null };
    }

    const filter: Record<string, unknown> = {};
    if (query.scope) filter.scope = query.scope;
    if (query.status) filter.revoked = query.status === 'revoked';
    if (query.email?.trim()) filter.userId = new RegExp(query.email.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    if (query.after) filter._id = { $gt: query.after };
    const credentials = await Credential.find(filter).select('_id userId scope systemAdmin revoked createdAt').sort({ _id: 1 }).limit(query.limit + 1).lean();
    const more = credentials.length > query.limit;
    if (more) credentials.pop();
    const ids = credentials.map(item => item._id);
    const issuances = ids.length ? await Event.find({ entityId: { $in: ids }, action: 'issue_project_member' }).select('entityId projectId data').lean() : [];
    const issuanceByCredential = new Map(issuances.map(item => [item.entityId, item]));
    const projectIds = [...new Set(issuances.map(item => item.projectId).filter((id): id is string => typeof id === 'string' && id.length > 0))];
    const projects = projectIds.length ? await Project.find({ _id: { $in: projectIds } }).select('_id name').lean() : [];
    const projectById = new Map(projects.map(item => [item._id, item]));
    const userIds = [...new Set(credentials.map(item => item.userId).filter((id): id is string => typeof id === 'string' && id.length > 0))];
    const memberFilters = userIds.map(userId => ({ [`members.${memberKey(userId)}`]: { $exists: true } }));
    const memberProjects = memberFilters.length ? await Project.find({ $or: memberFilters }).select('_id name members').sort({ name: 1 }).exec() : [];
    const projectsByUser = new Map<string, Array<{ projectId: string; projectName: string; role: string }>>();
    for (const memberProject of memberProjects) {
      for (const userId of userIds) {
        const role = memberProject.members?.get(memberKey(userId));
        if (!role) continue;
        const associated = projectsByUser.get(userId) ?? [];
        associated.push({ projectId: memberProject._id!, projectName: memberProject.name!, role });
        projectsByUser.set(userId, associated);
      }
    }
    const items = credentials.map(item => {
      const issuance = issuanceByCredential.get(item._id);
      const project = typeof issuance?.projectId === 'string' ? projectById.get(issuance.projectId) : undefined;
      return { credentialId: item._id, email: item.userId, scope: item.scope, systemAdmin: item.systemAdmin === true, state: item.revoked ? 'revoked' : 'active', createdAt: item.createdAt ?? null, projects: item.userId ? projectsByUser.get(item.userId) ?? [] : [], ...(issuance && typeof issuance.projectId === 'string' ? { projectId: issuance.projectId, projectName: project?.name ?? null, role: (issuance.data as any)?.role ?? null } : {}) };
    });
    return { items, profiles: await this.responsibleProfiles(items.map(item => item.email)), next: more ? credentials.at(-1)?._id ?? null : null };
  }
  async deleteProject(actor: Actor, projectId: string, operationId: string) {
    requireThat(actor.scope === 'human', 'Human credential required', 403);
    requireThat(actor.systemAdmin === true, 'System administrator required', 403);
    requireThat(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId), 'Invalid operationId', 400);

    const key = `${actor.id}:${operationId}`;
    const fingerprint = hash(JSON.stringify({ action: 'hard_delete_project', projectId }));
    return mongoose.connection.transaction(async s => {
      const activeAdmin = await Credential.updateOne(
        { _id: actor.id, scope: 'human', systemAdmin: true, revoked: false },
        { $inc: { fence: 1 } },
        { session: s }
      );
      requireThat(activeAdmin.matchedCount === 1, 'System administrator credential required', 403);

      const previous = await Operation.findById(key).session(s).lean();
      if (previous) {
        requireThat(previous.fingerprint === fingerprint, 'Operation ID reused with different arguments');
        return previous.result;
      }

      let result: Awaited<ReturnType<typeof deleteProjectCascade>>;
      try {
        result = await deleteProjectCascade(projectId, { id: actor.id, userId: actor.userId, origin: eventOrigin(actor) }, s);
      } catch (error) {
        if (error instanceof ProjectDeletionConflict) throw new DomainError(error.message, error.status);
        throw error;
      }
      requireThat(result, 'Project not found', 404);
      requireThat(result.removed.projects === 1, 'Project changed during deletion', 409);
      // This idempotency record intentionally has no projectId: it is the
      // minimal receipt needed to safely retry the destructive request.
      await Operation.create([{ _id: key, fingerprint, result }], { session: s });
      return result;
    });
  }
  async deleteTask(actor: Actor, projectId: string, taskId: string, operationId: string) {
    requireThat(actor.scope === 'human', 'Human credential required', 403);
    requireThat(actor.systemAdmin === true, 'System administrator required', 403);
    requireThat(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId), 'Invalid operationId', 400);

    const key = `${actor.id}:${operationId}`;
    const fingerprint = hash(JSON.stringify({ action: 'hard_delete_task', projectId, taskId }));
    return mongoose.connection.transaction(async s => {
      const activeAdmin = await Credential.updateOne(
        { _id: actor.id, scope: 'human', systemAdmin: true, revoked: false },
        { $inc: { fence: 1 } },
        { session: s }
      );
      requireThat(activeAdmin.matchedCount === 1, 'System administrator credential required', 403);

      const previous = await Operation.findById(key).session(s).lean();
      if (previous) {
        requireThat(previous.fingerprint === fingerprint, 'Operation ID reused with different arguments');
        return previous.result;
      }

      let result;
      try { result = await deleteTaskCascade(projectId, taskId, { id: actor.id, userId: actor.userId, origin: eventOrigin(actor) }, s); }
      catch (error) {
        if (error instanceof TaskDeletionConflict) throw new DomainError(error.message, error.status);
        throw error;
      }
      requireThat(result, 'Task not found', 404);
      // Keep the retry receipt outside the task's deletion cascade.
      await Operation.create([{ _id: key, fingerprint, result }], { session: s });
      return result;
    });
  }
  async adminCapabilities(actor: Actor) {
    if (actor.scope === 'trusted_local') return { scope: actor.scope, systemAdmin: false, canHardDelete: false };
    const credential = await Credential.findOne({ _id: actor.id, scope: actor.scope, revoked: false }).select('scope systemAdmin').lean();
    requireThat(credential, 'Credential revoked', 401);
    const systemAdmin = credential.scope === 'human' && credential.systemAdmin === true;
    return { scope: credential.scope, systemAdmin, canHardDelete: systemAdmin };
  }
  async event(s: ClientSession, actor: Actor, action: string, projectId: string | undefined, entityId: string, data: any) {
    const eventId = randomUUID(); const at = new Date();
    const kind = ({ create_task: 'task.created', create_feature: 'feature.created', create_project: 'project.created', task_message: 'task.message.created', create_conversation: 'conversation.created', open_task_conversation: 'conversation.created', update_conversation_title: 'conversation.title.updated', link_conversation_task: 'conversation.task.linked', delete_conversation: 'conversation.deleted', conversation_message: 'conversation.message.created', create_action_proposal: 'conversation.action_proposal.created', approve_action_proposal: 'conversation.action_proposal.approved', create_conversation_type: 'conversation.type.created', update_conversation_type: 'conversation.type.updated', duplicate_conversation_type: 'conversation.type.duplicated', archive_conversation_type: 'conversation.type.archived', set_conversation_type: 'conversation.type.assigned', mcp_tool_call: 'mcp.tool.called', save_markdown: 'body.updated', update_markdown: 'body.updated', record_task_diff: 'task.diff.published', submit_task: 'task.submitted', claim_task: 'task.claimed', record_progress: 'task.progressed', set_acceptance_criterion: 'task.acceptance.progressed', block_task: 'task.blocked', recover_task_execution: 'task.execution.recovered', diagnose_task_execution: 'task.execution.diagnosed', approve: 'task.approved', set_task_status: 'task.status.changed', manual_status_change: 'task.status.changed', set_task_checked: 'task.check.changed', transfer_task: 'task.transferred' } as Record<string, string>)[action] ?? `project.${action}`;
    const toolName = data?.toolName ?? ({ task_message: 'send_task_message', conversation_message: 'send_conversation_message' } as Record<string, string>)[action] ?? (Object.prototype.hasOwnProperty.call(tools, action) ? action : undefined);
    const detail = action === 'record_progress' && typeof data?.message === 'string' ? redactActivityDetail(data.message) : typeof data?.detail === 'string' ? redactActivityDetail(data.detail) : undefined;
    const conversationId = typeof data?.conversationId === 'string' ? data.conversationId : undefined;
    const summary = ({ 'task.created': 'Tarefa criada', 'feature.created': 'Feature criada', 'project.created': 'Projeto criado', 'task.message.created': 'Mensagem adicionada à tarefa', 'conversation.created': 'Conversa criada', 'conversation.title.updated': 'Título da conversa atualizado', 'conversation.message.created': data?.summary ?? 'Nova mensagem na conversa', 'conversation.action_proposal.created': 'Proposta de execução aguardando aprovação', 'conversation.action_proposal.approved': 'Proposta de execução autorizada', 'mcp.tool.called': `Chamada MCP: ${toolName ?? 'ferramenta'}`, 'body.updated': 'Documento Markdown atualizado', 'task.diff.published': 'Diff de código publicado', 'task.submitted': 'Tarefa enviada para revisão', 'task.claimed': 'Tarefa assumida', 'task.progressed': 'Progresso registrado', 'task.acceptance.progressed': 'Critério de aceite atualizado', 'task.blocked': 'Tarefa bloqueada', 'task.execution.recovered': 'Execução da tarefa reconciliada', 'task.execution.diagnosed': 'Estado da execução consultado', 'task.approved': 'Tarefa aprovada', 'task.status.changed': 'Status da tarefa alterado', 'task.check.changed': 'Conferência da tarefa alterada', 'task.transferred': 'Tarefa transferida' } as Record<string, string>)[kind] ?? action;
    const agent = data?.agent ?? actor.clientName;
    const origin = eventOrigin(actor);
    const actorData = { userId: actor.userId, credentialId: actor.id, ...(agent ? { agent } : {}) };
    const git = data?.repositoryId ? { repositoryId: data.repositoryId, ...(data?.branch ? { branch: data.branch } : {}), ...(data?.commit ? { commit: data.commit } : {}) } : undefined;
    await Event.create([{ _id: eventId, projectId, entityId, action, kind, toolName, summary, detail, conversationId, actor: actorData, git, author: actor.userId, origin, credentialId: actor.id, at, data }], { session: s });
    if (!projectId) return;
    const project = await Project.findByIdAndUpdate(projectId, { $inc: { eventSequence: 1 } }, { returnDocument: 'after', session: s });
    if (!project) return;
    const ids = new Set<string>([data?.taskId, data?.relatedTaskId].filter(Boolean));
    if (await Task.exists({ _id: entityId, projectId }).session(s)) ids.add(entityId);
    if (data?.targetKind === 'task') ids.add(data.targetId);
    if (data?.targetKind === 'feature' || await Feature.exists({ _id: entityId, projectId }).session(s)) {
      for (const task of await Task.find({ projectId, featureId: data?.targetKind === 'feature' ? data.targetId : entityId }).select('_id').session(s)) ids.add(task._id!);
    }
    await DeliveryEvent.create([{ _id: eventId, projectId, sequence: project.eventSequence, taskIds: [...ids], action, kind, toolName, summary, detail, conversationId, author: actor.userId, origin, credentialId: actor.id, entityId, entityVersion: data?.task?.version ?? data?.version, at }], { session: s });
  }
  private async recordMcpToolCall(actor: Actor, name: string, a: any) {
    const excluded = new Set(['get_history', 'get_project_novelties', 'get_global_activity', 'list_project_activity']);
    if (!a.projectId || excluded.has(name) || name.startsWith('wait_') || name.startsWith('subscribe_')) return;
    if (actor.scope === 'human' && !actor.clientName) return;
    let taskId = typeof a.taskId === 'string' ? a.taskId
      : a.targetKind === 'task' && typeof a.targetId === 'string' ? a.targetId
        : a.kind === 'task' && typeof a.id === 'string' ? a.id
          : Array.isArray(a.taskIds) && a.taskIds.length === 1 ? a.taskIds[0] : undefined;
    const conversationId = typeof a.conversationId === 'string' ? a.conversationId : undefined;
    if (conversationId && !taskId) {
      const conversation = await Conversation.findOne({ _id: conversationId, projectId: a.projectId }).select('taskId').lean();
      taskId = conversation?.taskId;
    }
    const eventId = randomUUID();
    const data = { toolName: name, ...(taskId ? { taskId } : {}), ...(conversationId ? { conversationId } : {}) };
    await Event.create([{
      _id: eventId,
      projectId: a.projectId,
      entityId: taskId ?? conversationId ?? eventId,
      action: 'mcp_tool_call',
      kind: 'mcp.tool.called',
      toolName: name,
      summary: `Chamada MCP: ${name}`,
      ...(conversationId ? { conversationId } : {}),
      actor: { userId: actor.userId, credentialId: actor.id, ...(actor.clientName ? { agent: actor.clientName } : {}) },
      author: actor.userId,
      origin: eventOrigin(actor),
      credentialId: actor.id,
      at: new Date(),
      data
    }]);
  }
  private async activityDtos(items: any[], projectNames?: Map<string, string>) {
    const taskIds = [...new Set(items.flatMap(item => {
      const taskId = item.data?.taskId ?? item.data?.relatedTaskId ?? (item.data?.targetKind === 'task' ? item.data?.targetId : undefined);
      return typeof taskId === 'string' ? [taskId] : item.kind?.startsWith('task.') && typeof item.entityId === 'string' ? [item.entityId] : [];
    }))];
    const messageIds = [...new Set(items.map(item => item.kind === 'conversation.message.created' ? item.data?.messageId : undefined).filter((id): id is string => typeof id === 'string'))];
    const taskMessageIds = [...new Set(items.filter(item => item.kind === 'task.message.created').map(item => item.entityId).filter((id): id is string => typeof id === 'string'))];
    const credentialIds = [...new Set(items.filter(item => !item.author?.trim()).map(item => item.credentialId).filter((id): id is string => typeof id === 'string'))];
    const projectIds = [...new Set(items.map(item => item.projectId).filter((id): id is string => typeof id === 'string'))];
    const [tasks, messages, taskMessages, credentials] = await Promise.all([
      taskIds.length ? Task.find({ _id: { $in: taskIds } }).select('_id name').lean() : Promise.resolve([]),
      messageIds.length ? ConversationMessage.find({ _id: { $in: messageIds }, projectId: { $in: projectIds } }).select('_id content').lean() : Promise.resolve([]),
      taskMessageIds.length ? TaskMessage.find({ _id: { $in: taskMessageIds }, projectId: { $in: projectIds } }).select('_id message').lean() : Promise.resolve([]),
      credentialIds.length ? Credential.find({ _id: { $in: credentialIds } }).select('_id userId').lean() : Promise.resolve([])
    ]);
    const tasksById = new Map(tasks.map(task => [String(task._id), task.name]));
    const messagesById = new Map(messages.map(message => [String(message._id), message.content]));
    const taskMessagesById = new Map(taskMessages.map(message => [String(message._id), message.message]));
    const authorsByCredential = new Map(credentials.filter(item => item.userId).map(item => [String(item._id), item.userId!]));
    const toolNameByAction: Record<string, string> = { task_message: 'send_task_message', conversation_message: 'send_conversation_message' };
    return items.map(item => {
      const taskId = item.data?.taskId ?? item.data?.relatedTaskId ?? (item.data?.targetKind === 'task' ? item.data?.targetId : undefined)
        ?? (item.kind?.startsWith('task.') ? item.entityId : null);
      const conversationId = item.conversationId ?? item.data?.conversationId ?? null;
      const detail = item.detail ?? (item.action === 'record_progress' ? item.data?.message : undefined)
        ?? (item.kind === 'conversation.message.created' ? messagesById.get(String(item.data?.messageId)) : undefined)
        ?? (item.kind === 'task.message.created' ? taskMessagesById.get(String(item.entityId)) : undefined);
      return {
        _id: item._id,
        projectId: item.projectId ?? null,
        projectName: projectNames ? item.projectId ? projectNames.get(item.projectId) ?? 'Projeto indisponível' : 'Administração do sistema' : undefined,
        taskId: taskId ?? null,
        taskName: taskId ? tasksById.get(String(taskId)) ?? null : null,
        conversationId,
        channel: item.kind?.startsWith('conversation.') ? 'conversa' : item.kind === 'mcp.tool.called' || item.toolName ? 'mcp' : 'atividade',
        kind: item.kind ?? `project.${item.action}`,
        toolName: item.toolName ?? item.data?.toolName ?? toolNameByAction[item.action] ?? null,
        summary: item.summary ?? item.action,
        detail: typeof detail === 'string' ? redactActivityDetail(detail) : null,
        author: item.author?.trim() || authorsByCredential.get(String(item.credentialId)) || 'Autor não identificado',
        origin: item.origin?.trim() || 'Origem não identificada',
        at: item.at
      };
    });
  }
  async mutate(actor: Actor, name: string, a: any, run: (s: ClientSession) => Promise<any>, projectAdmin = name === 'admin', projectWrite = name !== 'mark_project_read' && name !== 'mark_task_read' && name !== 'mark_conversation_read') {
    const key = `${actor.id}:${a.operationId}`;
    const fingerprint = hash(JSON.stringify({ name, a }));
    const startedAt = Date.now();
    let outcome = 'error';
    const graphWrite = name === 'create_task' || name === 'set_task_status' || name === 'open_task_conversation'
      || name === 'edit_record' && a.kind === 'task'
      || name === 'archive_record' && a.kind === 'task'
      || name === 'admin' && (a.action === 'review' && a.decision === 'cancel' || a.action === 'change_task_status' && a.status === 'cancelada');
    try {
      const result = await mongoose.connection.transaction(async s => {
        // Credential fencing protects revocation; the project fence is reserved for shared graph invariants.
        if (actor.scope !== 'trusted_local') {
          const active = await Credential.updateOne({ _id: actor.id, revoked: false, scope: actor.scope }, { $inc: { fence: 1 } }, { session: s });
          requireThat(active.matchedCount, 'Credential revoked', 401);
        }
        if (a.projectId) await this.access(actor, a.projectId, false, projectAdmin, s);
        const targetProjectId = name === 'transfer_task' ? a.targetProjectId as string : undefined;
        const distinctTargetProjectId = targetProjectId && targetProjectId !== a.projectId ? targetProjectId : undefined;
        if (distinctTargetProjectId) await this.access(actor, distinctTargetProjectId, false, projectAdmin, s);
        const old = await Operation.findById(key).session(s);
        if (old) { requireThat(old.fingerprint === fingerprint, 'Operation ID reused with different arguments'); return old.result; }
        if (a.projectId) await this.access(actor, a.projectId, projectWrite, projectAdmin, s);
        if (graphWrite && a.projectId) await Project.updateOne({ _id: a.projectId }, { $inc: { fence: 1 } }, { session: s });
        if (distinctTargetProjectId) {
          await this.access(actor, distinctTargetProjectId, projectWrite, projectAdmin, s);
          requireThat(await Project.exists({ _id: distinctTargetProjectId }).session(s), 'Destination project not found', 404);
        }
        const result = plain(await run(s));
        const projectId = a.projectId ?? (name === 'create_project' ? result?._id : undefined);
        await Operation.create([{ _id: key, ...(projectId ? { projectId } : {}), fingerprint, result }], { session: s });
        return result;
      });
      outcome = 'success';
      return result;
    } finally {
      logger.debug('mcp mutation measured', { operation: name, projectId: a.projectId, graphWrite, outcome, durationMs: Date.now() - startedAt });
    }
  }
  private async graph(projectId: string, taskId: string, data: any, s: ClientSession) {
    const p = await Project.findById(projectId).session(s);
    requireThat(p?.repositories.some(r => r.id === data.repositoryId), 'Unknown repository');
    requireThat(areasForProject(p).includes(data.area), 'Unknown project area', 400);
    if (data.featureId) requireThat(await Feature.exists({ _id: data.featureId, projectId, archived: false }).session(s), 'Unknown or archived feature');
    await validateTaskDependencyGraph(projectId, taskId, data.dependencies ?? [], s, requireThat);
  }
  private async ensureAreasUnused(projectId: string, current: string[], next: string[], s: ClientSession) {
    const removed = current.filter(area => !next.includes(area));
    if (removed.length) requireThat(!await Task.exists({ projectId, archived: false, area: { $in: removed } }).session(s), 'Area is still used by one or more tasks', 409);
  }
  private async taskTransferPlan(actor: Actor, a: any, s?: ClientSession) {
    const source: any = await this.access(actor, a.projectId, true, false, s);
    const destination: any = await this.access(actor, a.targetProjectId, true, false, s);
    const sameProject = a.projectId === a.targetProjectId;

    const task: any = await Task.findOne({ _id: a.taskId, projectId: a.projectId }).session(s ?? null).lean();
    requireThat(task, 'Task not found', 404);
    requireThat(task.version === a.version, 'Task version conflict');

    const blockers: string[] = [];
    if (task.archived) blockers.push('Archived tasks cannot be transferred.');
    if (!destination.repositories?.some((repository: any) => repository.id === a.targetRepositoryId)) blockers.push('Destination repository is not registered in the destination project.');
    if (!areasForProject(destination).includes(task.area)) blockers.push(`Destination project does not register area "${task.area}".`);
    if (a.targetFeatureId && !await Feature.exists({ _id: a.targetFeatureId, projectId: a.targetProjectId, archived: false }).session(s ?? null)) blockers.push('Destination feature is missing, archived, or belongs to another project.');
    if (sameProject && task.repositoryId !== a.targetRepositoryId) blockers.push('Repository cannot change in a same-project feature transfer.');
    if (sameProject && (task.featureId ?? null) === a.targetFeatureId) blockers.push('Task already belongs to this feature.');
    if (!sameProject && await Task.exists({ _id: a.taskId, projectId: a.targetProjectId }).session(s ?? null)) blockers.push('Destination already contains this task ID.');
    if (!sameProject && await MarkdownDocument.exists({ projectId: a.targetProjectId, targetKind: 'task', targetId: a.taskId }).session(s ?? null)) blockers.push('Destination already contains Markdown documents for this task ID.');

    const dependents: any[] = await Task.find({ projectId: a.projectId, _id: { $ne: a.taskId }, dependencies: a.taskId }).select('_id').session(s ?? null).lean();
    if (!sameProject && task.dependencies?.length) blockers.push('Task has dependencies; transfer or remap them before moving this task.');
    if (!sameProject && dependents.length) blockers.push('Other tasks depend on this task; transfer or remap them before moving it.');

    const messages: any[] = await TaskMessage.find({ projectId: a.projectId, $or: [{ taskId: a.taskId }, { relatedTaskId: a.taskId }] }).select('_id taskId relatedTaskId').session(s ?? null).lean();
    if (!sameProject && messages.some(message => message.taskId !== a.taskId || (message.relatedTaskId && message.relatedTaskId !== a.taskId))) blockers.push('Task collaboration messages reference other tasks and cannot be moved independently.');

    const proposals: any[] = await ActionProposal.find({ projectId: a.projectId, taskId: a.taskId }).select('_id conversationId').session(s ?? null).lean();
    const conversations: any[] = await Conversation.find({
      projectId: a.projectId, $or: [
        { taskId: a.taskId }, { _id: { $in: proposals.map(proposal => proposal.conversationId) } }
      ]
    }).select('_id').session(s ?? null).lean();
    const conversationIds = conversations.map(item => item._id);
    const conversationMessages: any[] = await ConversationMessage.find({ projectId: a.projectId, conversationId: { $in: conversationIds } }).select('_id conversationId').session(s ?? null).lean();
    const conversationReads: any[] = await ConversationRead.find({ projectId: a.projectId, conversationId: { $in: conversationIds } }).select('_id conversationId userId').session(s ?? null).lean();

    const executions: any[] = await Execution.find({ $or: [{ projectId: a.projectId, taskId: a.taskId }, ...(task.executionId ? [{ _id: task.executionId }] : [])] }).select('_id').session(s ?? null).lean();
    const activeExecution = task.status === 'em_execucao' || !!(task.leaseUntil && task.leaseUntil > new Date()) || !!await Execution.exists({ status: 'em_execucao', $or: [{ projectId: a.projectId, taskId: a.taskId }, ...(task.executionId ? [{ _id: task.executionId }] : [])] }).session(s ?? null);
    const jobs: any[] = await AutomationJob.find({ projectId: a.projectId, taskId: a.taskId }).select('_id status turnInFlight').session(s ?? null).lean();
    if (activeExecution || jobs.some(job => ['queued', 'reserved', 'running', 'waiting_human'].includes(job.status) || job.turnInFlight)) blockers.push('Task has an active execution or automation job; finish or cancel it before transferring.');

    const [documents, diffs] = await Promise.all([
      MarkdownDocument.find({ projectId: a.projectId, targetKind: 'task', targetId: a.taskId }).select('_id').session(s ?? null).lean(),
      TaskDiff.find({ projectId: a.projectId, taskId: a.taskId }).select('_id').session(s ?? null).lean()
    ]);
    const linkedEntityIds = [...new Set([a.taskId, ...documents.map(item => item._id), ...diffs.map(item => item._id), ...jobs.map(item => item._id), ...messages.map(item => item._id), ...executions.map(item => item._id), ...conversationIds, ...conversationMessages.map(item => item._id), ...proposals.map(item => item._id)])];
    const eventFilter = {
      projectId: a.projectId, $or: [
        { entityId: { $in: linkedEntityIds } },
        { 'data.taskId': a.taskId },
        { 'data.relatedTaskId': a.taskId },
        { 'data.targetId': a.taskId },
        { 'data.task._id': a.taskId }
      ]
    };
    const events: any[] = await Event.find(eventFilter).select('_id').session(s ?? null).lean();
    const ids = (items: any[]) => items.map(item => item._id).sort();
    const recordIds = {
      messages: ids(messages), documents: ids(documents), diffs: ids(diffs), jobs: ids(jobs),
      executions: ids(executions), conversations: ids(conversations), conversationMessages: ids(conversationMessages), conversationReads: ids(conversationReads),
      actionProposals: ids(proposals), events: ids(events), dependents: ids(dependents)
    };
    const planInput = {
      sourceProjectId: a.projectId, sourceProjectVersion: source.version ?? 0,
      targetProjectId: a.targetProjectId, targetProjectVersion: destination.version ?? 0,
      taskId: a.taskId, taskVersion: task.version, taskStatus: task.status, taskRepositoryId: task.repositoryId,
      taskFeatureId: task.featureId ?? null, dependencies: [...(task.dependencies ?? [])].sort(),
      targetRepositoryId: a.targetRepositoryId, targetFeatureId: a.targetFeatureId, recordIds
    };
    const planHash = blockers.length ? null : hash(JSON.stringify(planInput));
    return {
      eligible: blockers.length === 0,
      blockers,
      planHash,
      source: { projectId: source._id, name: source.name },
      destination: { projectId: destination._id, name: destination.name },
      task: { taskId: task._id, name: task.name, version: task.version, status: task.status, repositoryId: task.repositoryId, featureId: task.featureId ?? null },
      moveCounts: { messages: messages.length, documents: documents.length, diffs: diffs.length, jobs: jobs.length, executions: executions.length, conversations: conversations.length, conversationMessages: conversationMessages.length, conversationReads: conversationReads.length, actionProposals: proposals.length, historyEvents: events.length },
      internal: { task, messages, documents, diffs, jobs, executions, conversations, conversationMessages, conversationReads, actionProposals: proposals, events }
    };
  }
  private async reconcileTaskExecution(actor: Actor, task: any, a: any, s: ClientSession, now: Date) {
    requireThat(task.status === 'em_execucao', 'Task is not currently executing');
    const project = await Project.findById(a.projectId).select('members').session(s);
    requireThat(project, 'Project not found', 404);
    const projectAdmin = actor.systemAdmin || actor.scope === 'human' && project.members?.get(memberKey(actor.userId)) === 'administrador';
    const activeStatuses = ['reserved', 'running', 'waiting_human'];
    const [jobs, executions] = await Promise.all([
      AutomationJob.find({ projectId: a.projectId, taskId: task._id, status: { $in: activeStatuses }, reservationUntil: { $gt: now } }).session(s).lean(),
      Execution.find({ projectId: a.projectId, taskId: task._id, status: 'em_execucao' }).session(s).lean()
    ]);
    requireThat(jobs.length <= 1, 'Multiple active automation jobs; manual review required');
    requireThat(executions.length <= 1, 'Multiple active executions; manual review required');
    const job = jobs[0];
    const execution = executions[0];
    const jobOwner = !!job && actor.jobId === job._id && actor.runnerId === job.runnerId && actor.id === job.credentialId;
    const executionOwner = !!execution && (actor.id === execution.credentialId || actor.scope === 'trusted_local' && actor.userId === execution.userId);
    const responsibleOwner = !execution && !job && actor.scope !== 'human' && task.responsible === actor.userId;
    requireThat(projectAdmin || jobOwner || executionOwner || responsibleOwner, 'Execution belongs to another credential', 403);
    if (job) requireThat(jobOwner || projectAdmin, 'Active automation must be recovered by its runner or a project administrator', 403);
    if (execution?.managedJobId && job) requireThat(execution.managedJobId === job._id || projectAdmin, 'Active execution and runner job disagree');

    const oldExecutionId = task.executionId ? String(task.executionId) : null;
    const leaseActive = !!task.leaseUntil && task.leaseUntil > now;
    const reason = redactActivityDetail(String(a.reason)).slice(0, 500);
    const saveTask = async () => { task.version! += 1; await task.save({ session: s }); };
    const releaseToPending = async () => {
      await Execution.updateMany({ projectId: a.projectId, taskId: task._id, status: 'em_execucao' }, { $set: { status: 'expired', endedAt: now }, $push: { impediments: reason } }, { session: s });
      await AutomationJob.updateMany({ projectId: a.projectId, taskId: task._id, status: { $in: activeStatuses } }, { $set: { status: 'failed', authorizationValid: false, error: reason }, $inc: { version: 1 } }, { session: s });
      task.status = 'pendente'; task.leaseUntil = undefined;
      await saveTask();
      return { action: 'released', executionId: null, nextAction: 'The task is pending again; claim it for a fresh execution. Tasks are only blocked by a person.' };
    };
    if (job && !job.authorizationValid) return { ...(await releaseToPending()), oldExecutionId };

    if (execution) {
      const runnerMissing = !!execution.managedJobId && !job;
      if ((!leaseActive || runnerMissing) && !job) return { ...(await releaseToPending()), oldExecutionId };
      let canonicalId = String(execution._id);
      let action: string = 'resumed';
      if (!idSchema.safeParse(canonicalId).success) {
        const replacementId = randomUUID();
        const { _id: _oldId, __v: _version, ...executionData } = execution as any;
        await Execution.create([{ ...executionData, _id: replacementId }], { session: s });
        await Execution.updateOne({ _id: execution._id, projectId: a.projectId, taskId: task._id }, { $set: { status: 'recovered', endedAt: now }, $push: { impediments: 'Execution identifier reconciled by recover_task_execution' } }, { session: s });
        canonicalId = replacementId; action = 'rekeyed';
      }
      let changed = action !== 'resumed';
      if (task.executionId !== canonicalId) { task.executionId = canonicalId; changed = true; if (action === 'resumed') action = 'relinked'; }
      if (!leaseActive) { task.leaseUntil = new Date(now.getTime() + this.leaseMs); changed = true; if (action === 'resumed') action = 'renewed'; }
      if (changed) await saveTask();
      if (job && job.executionId !== canonicalId) {
        await AutomationJob.updateOne({ _id: job._id, runnerId: job.runnerId, credentialId: job.credentialId }, { $set: { executionId: canonicalId }, $inc: { version: 1 } }, { session: s });
      }
      return { action, oldExecutionId, executionId: canonicalId, nextAction: 'Use the returned executionId for the next execution tool; do not claim this active task again.' };
    }

    if (job || leaseActive) {
      const executionId = randomUUID();
      await Execution.create([{
        _id: executionId, projectId: a.projectId, taskId: task._id, credentialId: actor.id, userId: actor.userId,
        agent: job?.provider ?? actor.clientName ?? actor.scope, managedJobId: job?._id,
        startedAt: now, lastActivity: now, status: 'em_execucao', progress: [], impediments: []
      }], { session: s });
      task.executionId = executionId; task.leaseUntil = new Date(now.getTime() + this.leaseMs);
      await saveTask();
      if (job) await AutomationJob.updateOne({ _id: job._id, runnerId: job.runnerId, credentialId: job.credentialId }, { $set: { executionId }, $inc: { version: 1 } }, { session: s });
      return { action: 'reattached', oldExecutionId, executionId, nextAction: 'Continue the existing authorized execution using the returned executionId.' };
    }
    return { ...(await releaseToPending()), oldExecutionId };
  }
  async call(actor: Actor, name: string, input: unknown): Promise<any> {
    const conversationTools = new Set(['create_conversation', 'open_task_conversation', 'update_conversation_title', 'link_conversation_task', 'delete_conversation', 'send_conversation_message', 'send_collaboration_message', 'mark_conversation_read', 'list_conversation_types', 'get_conversation_type', 'create_conversation_type', 'update_conversation_type', 'duplicate_conversation_type', 'archive_conversation_type', 'set_conversation_type']);
    const projectMemoryTools = new Set(['list_project_memories', 'get_project_memory', 'search_project_memories', 'create_project_memory', 'update_project_memory', 'archive_project_memory',
      'list_project_memory_proposals', 'get_project_memory_proposal', 'create_project_memory_proposal', 'retarget_project_memory_proposal', 'approve_project_memory_proposal', 'reject_project_memory_proposal']);
    requireThat(['agent', 'trusted_local'].includes(actor.scope) || (actor.scope === 'human' && (name === 'archive_record' || name === 'edit_record' || name === 'create_project' || name === 'create_task' || name === 'create_feature' || name === 'preview_task_transfer' || name === 'transfer_task' || name === 'mark_task_read' || name === 'diagnose_task_execution' || name === 'recover_task_execution' || conversationTools.has(name) || projectMemoryTools.has(name))), 'Agent scope required', 403);
    const schema = tools[name as keyof typeof tools];
    requireThat(schema, 'Unknown tool', 404);
    const a: any = schema.parse(input);
    if (name === 'upload_task_attachment') return this.uploadTaskAttachmentTool(actor, a);
    if (name === 'list_task_attachments') {
      const items = await this.listTaskAttachments(actor, a.projectId, a.taskId);
      await this.recordMcpToolCall(actor, name, a);
      return { items };
    }
    if (name === 'download_task_attachment') {
      const result = await this.getTaskAttachmentBase64(actor, a.projectId, a.taskId, a.attachmentId);
      await this.recordMcpToolCall(actor, name, a);
      return result;
    }
    if (name === 'rename_task_attachment' || name === 'delete_task_attachment') {
      return this.mutate(actor, name, a, async s => {
        await this.automation.guard(actor, name, a, s);
        if (name === 'rename_task_attachment') {
          const attachment = await this.renameTaskAttachment(actor, a.projectId, a.taskId, a.attachmentId, a.fileName, s);
          await this.event(s, actor, name, a.projectId, a.attachmentId, { taskId: a.taskId, attachmentId: a.attachmentId, fileName: attachment.name });
          return { attachment };
        }
        const result = await this.deleteTaskAttachment(actor, a.projectId, a.taskId, a.attachmentId, s);
        await this.event(s, actor, name, a.projectId, a.attachmentId, { taskId: a.taskId, attachmentId: a.attachmentId });
        return result;
      });
    }
    if (!('operationId' in a)) {
      const result = await this.read(actor, name, a);
      await this.recordMcpToolCall(actor, name, a);
      return result;
    }
    if (name === 'send_collaboration_message') return this.automation.message(actor, a);
    if (name === 'create_conversation') return this.conversations.create(actor, a);
    if (name === 'open_task_conversation') return this.conversations.openTask(actor, a);
    if (name === 'create_conversation_type') return this.conversations.createType(actor, a);
    if (name === 'update_conversation_type') return this.conversations.updateType(actor, a);
    if (name === 'duplicate_conversation_type') return this.conversations.duplicateType(actor, a);
    if (name === 'archive_conversation_type') return this.conversations.archiveType(actor, a);
    if (name === 'set_conversation_type') return this.conversations.setType(actor, a);
    if (name === 'update_conversation_title') return this.conversations.updateTitle(actor, a);
    if (name === 'link_conversation_task') return this.conversations.linkTask(actor, a);
    if (name === 'delete_conversation') return this.conversations.delete(actor, a);
    if (name === 'send_conversation_message') return this.conversations.sendMessage(actor, a);
    if (name === 'mark_conversation_read') {
      const result = await this.conversations.markRead(actor, a);
      await this.recordMcpToolCall(actor, name, a);
      return result;
    }
    if (name === 'create_action_proposal') return this.conversations.createProposal(actor, a);
    if (name === 'create_project_memory') return this.memories.create(actor, a);
    if (name === 'update_project_memory') return this.memories.update(actor, a);
    if (name === 'archive_project_memory') return this.memories.archive(actor, a);
    if (name === 'create_project_memory_proposal') return this.memories.createProposal(actor, a);
    if (name === 'retarget_project_memory_proposal') return this.memories.retargetProposal(actor, a);
    if (name === 'approve_project_memory_proposal') return this.memories.approveProposal(actor, a);
    if (name === 'reject_project_memory_proposal') return this.memories.rejectProposal(actor, a);
    const result = await this.mutate(actor, name, a, async s => {
      await this.automation.guard(actor, name, a, s);
      if (name.startsWith('create_')) {
        const kind = name.slice(7); const entityId = randomUUID();
        if (kind === 'task') await this.graph(a.projectId, entityId, a.data, s);
        if (kind === 'project') requireThat(new Set(a.data.repositories.map((r: any) => r.id)).size === a.data.repositories.length, 'Duplicate repository');
        const { accessToken, ...data } = a.data;
        const creator = actor.userId?.trim();
        const [created] = await models[kind].create([{ _id: entityId, ...data, ...((kind === 'feature' || kind === 'task') && !data.responsible && creator ? { responsible: creator } : {}), ...(kind === 'task' ? { acceptanceProgress: data.acceptance.map(() => false) } : {}), ...(kind === 'project' ? { accessTokenHash: accessToken ? hash(accessToken) : undefined, members: { [memberKey(actor.userId)]: 'administrador' } } : { projectId: a.projectId }) }], { session: s });
        await this.event(s, actor, name, a.projectId ?? entityId, entityId, created);
        return created;
      }
      if (name === 'save_markdown') {
        const target = a.targetKind === 'task' ? await Task.findOne({ _id: a.targetId, projectId: a.projectId, archived: false }).session(s) : await Feature.findOne({ _id: a.targetId, projectId: a.projectId, archived: false }).session(s);
        requireThat(target, 'Markdown target not found or archived', 404);
        if (a.targetKind === 'task') {
          const t: any = target; const now = new Date();
          requireThat(['pendente', 'bloqueada', 'em_execucao'].includes(t.status), 'Task markdown cannot be changed in this state');
          if (t.status === 'em_execucao') { requireThat(t.executionId && t.leaseUntil > now, 'Execution inactive or expired'); const e = await Execution.findOne({ _id: t.executionId, credentialId: actor.id }).session(s); requireThat(e, 'Execution belongs to another credential', 403); }
        }
        const size = Buffer.byteLength(a.content, 'utf8'); const sha256 = hash(a.content); let doc: any;
        if (a.id) { requireThat(a.version !== undefined, 'Version required for markdown update'); doc = await MarkdownDocument.findOne({ _id: a.id, projectId: a.projectId, targetKind: a.targetKind, targetId: a.targetId }).session(s); requireThat(doc && doc.version === a.version, 'Markdown version conflict or not found'); }
        else { doc = await MarkdownDocument.findOne({ projectId: a.projectId, targetKind: a.targetKind, targetId: a.targetId, name: a.name }).session(s); requireThat(!doc, 'Markdown name already exists'); doc = new MarkdownDocument({ _id: randomUUID(), projectId: a.projectId, targetKind: a.targetKind, targetId: a.targetId, name: a.name, revision: 0 }); }
        if (doc.revision && doc.sha256 === sha256 && doc.summary === a.summary && doc.name === a.name) return this.markdownMeta(doc);
        doc.name = a.name; doc.summary = a.summary; doc.revision += 1; doc.author = actor.userId; doc.size = size; doc.sha256 = sha256; doc.version += 1; await doc.save({ session: s });
        await MarkdownRevision.create([{ _id: randomUUID(), projectId: a.projectId, documentId: doc._id, revision: doc.revision, summary: a.summary, content: a.content, author: actor.userId, size, sha256, createdAt: new Date() }], { session: s });
        const meta = this.markdownMeta(doc); await this.event(s, actor, 'save_markdown', a.projectId, doc._id, meta); return meta;
      }
      if (name === 'update_markdown') {
        const doc: any = await MarkdownDocument.findOne({ _id: a.documentId, projectId: a.projectId }).session(s);
        requireThat(doc, 'Markdown not found', 404);
        if (doc.revision !== a.baseRevision) throw new DomainError(`Markdown revision conflict: current=${doc.revision}; summary=${doc.summary ?? ''}; sha256=${doc.sha256 ?? ''}`, 409);
        const target = doc.targetKind === 'task' ? await Task.findOne({ _id: doc.targetId, projectId: a.projectId, archived: false }).session(s) : await Feature.findOne({ _id: doc.targetId, projectId: a.projectId, archived: false }).session(s);
        requireThat(target, 'Markdown target not found or archived', 404);
        if (doc.targetKind === 'task') {
          const task: any = target; requireThat(['pendente', 'bloqueada', 'em_execucao'].includes(task.status), 'Task markdown cannot be changed in this state');
          if (task.status === 'em_execucao') requireThat(await Execution.exists({ _id: task.executionId, credentialId: actor.id }).session(s), 'Execution belongs to another credential', 403);
        }
        const size = Buffer.byteLength(a.content, 'utf8'); const sha256 = hash(a.content);
        if (doc.sha256 === sha256 && doc.summary === a.summary) return this.markdownMeta(doc);
        doc.summary = a.summary; doc.revision += 1; doc.author = actor.userId; doc.size = size; doc.sha256 = sha256; doc.version += 1; await doc.save({ session: s });
        await MarkdownRevision.create([{ _id: randomUUID(), projectId: a.projectId, documentId: doc._id, revision: doc.revision, summary: a.summary, content: a.content, author: actor.userId, size, sha256, createdAt: new Date() }], { session: s });
        const meta = this.markdownMeta(doc); await this.event(s, actor, 'update_markdown', a.projectId, doc._id, meta); return meta;
      }
      if (name === 'record_task_diff') {
        const task = await Task.findOne({ _id: a.taskId, projectId: a.projectId, archived: false }).session(s);
        requireThat(task, 'Task not found', 404);
        requireThat(task.repositoryId === a.repositoryId, 'Task repository mismatch', 400);
        if (task.status === 'em_execucao') requireThat(await Execution.exists({ _id: task.executionId, credentialId: actor.id }).session(s), 'Execution belongs to another credential', 403);
        const project = await Project.findById(a.projectId).session(s);
        requireThat(project?.repositories.some(repository => repository.id === a.repositoryId), 'Unknown repository', 404);
        requireThat(a.patch || a.truncated || a.files.length > 0, 'Diff must include files, patch, or truncation marker', 400);
        const patchSha256 = a.patch ? hash(a.patch) : a.patchSha256;
        if (a.patchSha256) requireThat(a.patchSha256 === patchSha256, 'Patch hash mismatch', 400);
        const diffId = randomUUID();
        const diff = new TaskDiff({ _id: diffId, projectId: a.projectId, taskId: a.taskId, repositoryId: a.repositoryId, baseCommit: a.baseCommit, commit: a.commit, branch: a.branch, files: a.files, patch: a.patch, patchSha256, truncated: a.truncated, author: actor.userId, credentialId: actor.id, agent: a.agent });
        await diff.save({ session: s });
        await this.event(s, actor, 'record_task_diff', a.projectId, diffId, { taskId: a.taskId, repositoryId: a.repositoryId, branch: a.branch, commit: a.commit, agent: a.agent });
        return diff;
      }
      if (name === 'mark_project_read') {
        const head = (await Project.findById(a.projectId).select('eventSequence').session(s).lean())?.eventSequence ?? 0;
        requireThat(a.cursor <= head, 'Read cursor is ahead of project', 400);
        await DeliveryRead.findOneAndUpdate({ projectId: a.projectId, userId: actor.userId }, { $max: { lastSequence: a.cursor } }, { upsert: true, returnDocument: 'after', session: s });
        return { projectId: a.projectId, cursor: a.cursor };
      }
      if (name === 'mark_task_read') {
        const task = await Task.findOne({ _id: a.taskId, projectId: a.projectId, archived: false }).select('_id').session(s).lean();
        requireThat(task, 'Task not found', 404);
        const head = (await Project.findById(a.projectId).select('eventSequence').session(s).lean())?.eventSequence ?? 0;
        requireThat(a.cursor <= head, 'Read cursor is ahead of project', 400);
        await this.taskReadBaseline(a.projectId, actor.userId, s, true);
        const read = await TaskRead.findOneAndUpdate({ projectId: a.projectId, userId: actor.userId, taskId: a.taskId }, { $max: { lastSequence: a.cursor } }, { upsert: true, returnDocument: 'after', session: s }).lean();
        return { projectId: a.projectId, taskId: a.taskId, cursor: Math.max(read?.lastSequence ?? 0, await this.taskReadBaseline(a.projectId, actor.userId, s)) };
      }
      if (name === 'edit_record' || name === 'archive_record') {
        const filter = a.kind === 'project' ? { _id: a.projectId } : { _id: a.id, projectId: a.projectId };
        requireThat(a.kind !== 'project' || a.id === a.projectId, 'Project mismatch');
        const doc = await models[a.kind].findOne(filter).session(s);
        requireThat(doc && doc.version === a.version && !doc.archived, 'Version conflict or archived');
        if (a.kind === 'project') await this.access(actor, a.projectId, true, true, s);
        let taskBeforeEdit: any;
        if (name === 'archive_record') {
          if (a.kind === 'task') {
            requireThat(['concluida', 'cancelada'].includes(doc.status), 'Only terminal tasks can be archived');
            requireThat(!await Task.exists({ projectId: a.projectId, dependencies: a.id, status: { $nin: ['concluida', 'cancelada'] } }).session(s), 'Task still required');
          } else requireThat(!await Task.exists({ projectId: a.projectId, ...(a.kind === 'feature' ? { featureId: a.id } : {}), status: { $nin: ['concluida', 'cancelada'] } }).session(s), 'Active tasks prevent archival');
          doc.archived = true;
        } else {
          const editSchemas = { project: projectDataPatch, feature: featureData.partial(), task: taskDataPatch };
          const data = editSchemas[a.kind as 'project' | 'feature' | 'task'].parse(a.data);
          if (a.kind === 'task' && 'acceptance' in data && data.acceptance) (data as any).acceptanceProgress = data.acceptance.map(() => false);
          if (a.kind === 'project') {
            const projectData = data as any;
            if (projectData.accessToken) { projectData.accessTokenHash = hash(projectData.accessToken); delete projectData.accessToken; }
            if (projectData.visibility === 'private') requireThat(projectData.accessTokenHash || doc.accessTokenHash, 'Private project requires an access token');
            if (projectData.visibility === 'public') projectData.accessTokenHash = undefined;
          }
          if (a.kind === 'task') {
            const current = taskBeforeEdit = plain(doc) as any;
            const plannedStartAt = 'plannedStartAt' in data ? data.plannedStartAt : current.plannedStartAt;
            const plannedDueAt = 'plannedDueAt' in data ? data.plannedDueAt : current.plannedDueAt;
            requireThat(!plannedStartAt || !plannedDueAt || new Date(plannedStartAt) <= new Date(plannedDueAt), 'Planned start must not be after planned delivery', 400);
            await this.graph(a.projectId, a.id, { ...current, ...data }, s);
          }
          if (a.kind === 'project' && 'repositories' in data && data.repositories) {
            const ids = data.repositories.map((r: any) => r.id);
            requireThat(new Set(ids).size === ids.length, 'Duplicate repository');
            requireThat(!await Task.exists({ projectId: a.projectId, repositoryId: { $nin: ids } }).session(s), 'Repository is referenced');
          }
          if (a.kind === 'project' && 'areas' in data && data.areas) await this.ensureAreasUnused(a.projectId, areasForProject(doc), data.areas, s);
          Object.assign(doc, data);
        }
        doc.version += 1; await doc.save({ session: s });
        if (name === 'edit_record') {
          if (a.kind === 'task') await this.automation.afterTaskEdit(actor, doc, taskBeforeEdit, s);
          else {
            const affected = (await Task.find({ projectId: a.projectId, ...(a.kind === 'feature' ? { featureId: a.id } : {}) }).select('_id').session(s)).map(t => t._id);
            await AutomationJob.updateMany({ projectId: a.projectId, taskId: { $in: affected } }, { $set: { authorizationValid: false }, $inc: { version: 1 } }, { session: s });
          }
        }
        await this.event(s, actor, name, a.projectId, a.id, doc); return doc;
      }
      if (name === 'transfer_task') {
        const plan = await this.taskTransferPlan(actor, a, s);
        requireThat(plan.eligible, plan.blockers.join(' '));
        requireThat(plan.planHash === a.planHash, 'Transfer plan changed or confirmation is stale; preview the transfer again');
        const task = plan.internal.task;
        const crossesProjects = a.projectId !== a.targetProjectId;
        if (crossesProjects) {
          const sourceFilter = { projectId: a.projectId };
          const updateScope = async (model: Model<any>, filter: any, expected: number) => {
            const result = await model.updateMany(filter, { $set: { projectId: a.targetProjectId } }, { session: s });
            requireThat(result.matchedCount === expected, 'Transfer references changed; preview the transfer again');
          };
          const executionIds = plan.internal.executions.map((item: any) => item._id);
          if (executionIds.length) await updateScope(Execution, { _id: { $in: executionIds } }, executionIds.length);
          if (plan.internal.messages.length) await updateScope(TaskMessage, { ...sourceFilter, _id: { $in: plan.internal.messages.map((item: any) => item._id) } }, plan.internal.messages.length);
          if (plan.internal.conversations.length) await updateScope(Conversation, { ...sourceFilter, _id: { $in: plan.internal.conversations.map((item: any) => item._id) } }, plan.internal.conversations.length);
          if (plan.internal.conversationMessages.length) await updateScope(ConversationMessage, { ...sourceFilter, _id: { $in: plan.internal.conversationMessages.map((item: any) => item._id) } }, plan.internal.conversationMessages.length);
          if (plan.internal.conversationReads.length) await updateScope(ConversationRead, { ...sourceFilter, _id: { $in: plan.internal.conversationReads.map((item: any) => item._id) } }, plan.internal.conversationReads.length);
          if (plan.internal.actionProposals.length) await updateScope(ActionProposal, { ...sourceFilter, _id: { $in: plan.internal.actionProposals.map((item: any) => item._id) } }, plan.internal.actionProposals.length);
          if (plan.internal.diffs.length) await updateScope(TaskDiff, { ...sourceFilter, _id: { $in: plan.internal.diffs.map((item: any) => item._id) } }, plan.internal.diffs.length);
          const documentIds = plan.internal.documents.map((document: any) => document._id);
          if (documentIds.length) {
            await updateScope(MarkdownDocument, { ...sourceFilter, _id: { $in: documentIds } }, documentIds.length);
            await MarkdownRevision.updateMany({ ...sourceFilter, documentId: { $in: documentIds } }, { $set: { projectId: a.targetProjectId } }, { session: s });
          }
          if (plan.internal.jobs.length) {
            const jobs = await AutomationJob.updateMany({ ...sourceFilter, _id: { $in: plan.internal.jobs.map((item: any) => item._id) } }, { $set: { projectId: a.targetProjectId } }, { session: s });
            requireThat(jobs.matchedCount === plan.internal.jobs.length, 'Transfer references changed; preview the transfer again');
          }
          const eventIds = plan.internal.events.map((event: any) => event._id);
          if (eventIds.length) await updateScope(Event, { ...sourceFilter, _id: { $in: eventIds } }, eventIds.length);
        }

        const changed = await Task.updateOne(
          { _id: a.taskId, projectId: a.projectId, version: a.version, archived: false },
          { $set: { projectId: a.targetProjectId, repositoryId: a.targetRepositoryId, featureId: a.targetFeatureId }, $inc: { version: 1 } },
          { session: s }
        );
        requireThat(changed.matchedCount === 1, 'Task version conflict');
        const movedTask = await Task.findById(a.taskId).session(s);
        requireThat(movedTask, 'Transferred task not found', 404);
        const audit = {
          operationId: a.operationId, taskId: a.taskId, sourceProjectId: a.projectId, targetProjectId: a.targetProjectId,
          sourceRepositoryId: task.repositoryId, targetRepositoryId: a.targetRepositoryId,
          sourceFeatureId: task.featureId ?? null, targetFeatureId: a.targetFeatureId,
          previousVersion: a.version, version: movedTask.version, moved: plan.moveCounts
        };
        await this.event(s, actor, name, a.projectId, a.taskId, audit);
        if (crossesProjects) await this.event(s, actor, name, a.targetProjectId, a.taskId, audit);
        return { operationId: a.operationId, sourceProjectId: a.projectId, targetProjectId: a.targetProjectId, task: movedTask, moved: plan.moveCounts };
      }
      const t = await Task.findOne({ _id: a.taskId, projectId: a.projectId, archived: false }).session(s);
      requireThat(t && t.version === a.version, 'Task missing or version conflict');
      if (t.featureId) requireThat(await Feature.exists({ _id: t.featureId, archived: false }).session(s), 'Feature archived');
      if (name === 'set_task_status') {
        const changed = await this.applyTaskStatus(actor, t, a, s, name, a.operationId);
        await this.automation.afterTaskMutation(actor, t, name, s);
        return changed;
      }
      const now = new Date();
      if (name === 'recover_task_execution') {
        const recovered = await this.reconcileTaskExecution(actor, t, a, s, now);
        await this.event(s, actor, name, a.projectId, a.taskId, {
          operationId: a.operationId, taskId: a.taskId, action: recovered.action,
          oldExecutionId: recovered.oldExecutionId, executionId: recovered.executionId,
          reason: redactActivityDetail(a.reason).slice(0, 500), task: plain(t)
        });
        return { ...recovered, task: plain(t) };
      }
      if (name === 'set_acceptance_criterion') {
        requireThat(t.status === 'em_execucao' && t.executionId === a.executionId && t.leaseUntil! > now, 'Execution inactive or expired');
        const acceptance = t.acceptance ?? [];
        requireThat(a.criterionIndex < acceptance.length, 'Acceptance criterion index out of range', 400);
        const execution = await Execution.findOne({ _id: a.executionId, taskId: t._id, credentialId: actor.id }).session(s);
        requireThat(execution, 'Execution belongs to another credential', 403);
        const progress = Array.from({ length: acceptance.length }, (_value, index) => t.acceptanceProgress?.[index] === true);
        progress[a.criterionIndex] = a.complete;
        t.acceptanceProgress = progress;
        execution.lastActivity = now;
        t.leaseUntil = new Date(now.getTime() + this.leaseMs);
        await execution.save({ session: s });
        t.version! += 1;
        await t.save({ session: s });
        await this.automation.afterTaskMutation(actor, t, name, s);
        await this.event(s, actor, name, a.projectId, a.taskId, { ...a, task: plain(t), repositoryId: t.repositoryId });
        return t;
      }
      if (name === 'send_task_message') {
        requireThat(t.status === 'em_execucao' && t.executionId === a.executionId && t.leaseUntil! > now, 'Execution inactive or expired');
        const execution = await Execution.findOne({ _id: a.executionId, taskId: t._id, credentialId: actor.id }).session(s);
        requireThat(execution, 'Execution belongs to another credential', 403);
        if (a.relatedTaskId) {
          const related = await Task.findOne({ _id: a.relatedTaskId, projectId: a.projectId, archived: false }).session(s);
          requireThat(related && (!!t.featureId && related.featureId === t.featureId || related.dependencies.includes(t._id!) || t.dependencies.includes(related._id!)), 'Tasks are not related', 403);
        }
        const [message] = await TaskMessage.create([{ _id: randomUUID(), projectId: a.projectId, taskId: t._id, relatedTaskId: a.relatedTaskId, executionId: a.executionId, operationId: a.operationId, author: actor.userId, ...taskMessageAuthorMetadata(actor), type: a.type, message: a.message, references: a.references, createdAt: now }], { session: s });
        await this.automation.validateReply(a, s);
        Object.assign(message, { credentialId: actor.id, conversationId: a.conversationId, replyTo: a.replyTo, correlationId: a.correlationId }); await message.save({ session: s });
        await this.automation.onMessage(message, s);
        await this.event(s, actor, 'task_message', a.projectId, message._id!, { taskId: t._id, relatedTaskId: a.relatedTaskId, type: a.type });
        return message;
      }
      if (name === 'claim_task') {
        const orphaned = t.status === 'em_execucao' && !t.responsible?.trim() && !t.executionId && !t.leaseUntil
          && !await Execution.exists({ taskId: t._id }).session(s);
        requireThat(t.status === 'pendente' || orphaned, 'Task unavailable');
        const complete = await Task.countDocuments({ _id: { $in: t.dependencies }, projectId: a.projectId, status: 'concluida' }).session(s);
        requireThat(complete === new Set(t.dependencies).size, 'Dependencies not approved');
        if (actor.scope === 'trusted_local') {
          const project = await Project.findById(a.projectId).session(s);
          if (project?.visibility !== 'private' && !project?.members?.has(memberKey(actor.userId))) {
            project!.members!.set(memberKey(actor.userId), 'colaborador'); project!.version! += 1; await project!.save({ session: s });
            await this.event(s, actor, 'auto_member', a.projectId, a.projectId, { userId: actor.userId, role: 'colaborador' });
          }
        }
        t.executionId = randomUUID(); t.status = 'em_execucao'; t.responsible = this.responsibleFor(actor); t.leaseUntil = new Date(now.getTime() + this.leaseMs);
        await Execution.create([{ _id: t.executionId, projectId: a.projectId, taskId: t._id, credentialId: actor.id, userId: actor.userId, agent: a.agent, managedJobId: actor.jobId, startedAt: now, lastActivity: now, status: 'em_execucao' }], { session: s });
      } else {
        requireThat(t.status === 'em_execucao' && t.executionId === a.executionId && t.leaseUntil! > now, 'Execution inactive or expired');
        const e = await Execution.findOne({ _id: a.executionId, credentialId: actor.id }).session(s);
        requireThat(e, 'Execution belongs to another credential', 403);
        e.lastActivity = now; t.leaseUntil = new Date(now.getTime() + this.leaseMs);
        if (name === 'record_progress') e.progress.push(a.message);
        if (name === 'block_task') { t.status = 'bloqueada'; e.impediments.push(a.reason); }
        if (name === 'submit_task') { t.status = 'em_revisao'; e.result = a.result; }
        if (t.status !== 'em_execucao') { e.status = t.status; e.endedAt = now; t.leaseUntil = undefined; }
        await e.save({ session: s });
      }
      t.version! += 1; await t.save({ session: s });
      await this.automation.afterTaskMutation(actor, t, name, s);
      await this.event(s, actor, name, a.projectId, a.taskId, { ...a, task: plain(t), repositoryId: t.repositoryId, branch: a.result?.branch, commit: a.result?.commit, agent: a.agent }); return t;
    });
    if (name === 'mark_project_read' || name === 'mark_task_read') await this.recordMcpToolCall(actor, name, a);
    if (['create_project', 'edit_record', 'archive_record'].includes(name) && (name === 'create_project' || a.kind === 'project')) return projectDto(result);
    return result;
  }
  async query(actor: Actor, name: string, input: unknown) {
    requireThat(['agent', 'human', 'trusted_local'].includes(actor.scope), 'Invalid scope', 403);
    const schema = tools[name as keyof typeof tools];
    requireThat(schema, 'Unknown query', 404);
    const args = schema.parse(input);
    requireThat(!('operationId' in args), 'Read-only query required', 400);
    return this.read(actor, name, args);
  }
  async searchTaskWorkspace(actor: Actor, input: unknown) {
    requireThat(actor.scope === 'human', 'Human credential required', 403);
    const a: any = taskWorkspaceSearch.parse(input);
    const project = await this.access(actor, a.projectId);
    const quick = a.quick ?? {};
    const validStatuses = ['pendente', 'em_execucao', 'bloqueada', 'em_revisao', 'concluida', 'cancelada'];
    const validTypes = ['feature', 'fix', 'chore', 'docs', 'refactor', 'test', 'perf', 'build', 'ci', 'revert'];
    if (quick.status && quick.status !== 'todos') requireThat(validStatuses.includes(quick.status), 'Invalid task status filter', 400);
    if (quick.type && quick.type !== 'todos') requireThat(validTypes.includes(quick.type), 'Invalid task type filter', 400);
    if (quick.area && quick.area !== 'todos' && quick.area !== 'sem-area') requireThat(areasForProject(project).includes(quick.area), 'Invalid task area filter', 400);
    if (quick.featureId) requireThat(await Feature.exists({ _id: quick.featureId, projectId: a.projectId, archived: false }), 'Feature not found', 404);
    const validateCatalogValues = async (node?: TaskFilterNode): Promise<void> => {
      if (!node) return;
      if (node.kind === 'group') { for (const child of node.children) await validateCatalogValues(child); return; }
      const values = Array.isArray(node.value) ? node.value : node.value === undefined ? [] : [node.value];
      if (node.field === 'status') requireThat(values.every(value => validStatuses.includes(String(value))), 'Invalid status filter value', 400);
      if (node.field === 'type') requireThat(values.every(value => validTypes.includes(String(value))), 'Invalid task type filter value', 400);
      if (node.field === 'area') requireThat(values.every(value => areasForProject(project).includes(String(value))), 'Invalid task area filter value', 400);
      if (node.field === 'feature') requireThat(values.every(value => idSchema.safeParse(String(value)).success), 'Invalid feature filter value', 400);
      if (node.field === 'feature' && values.length) {
        const featureValues = values.filter((value): value is string => typeof value === 'string');
        requireThat(await Feature.countDocuments({ _id: { $in: [...new Set(featureValues)] }, projectId: a.projectId, archived: false }) === new Set(featureValues).size, 'Feature not found', 404);
      }
      if (node.field === 'priority') requireThat(values.every(value => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 5), 'Invalid priority filter value', 400);
    };
    await validateCatalogValues(a.expression);
    if (quick.createdAfter && quick.createdBefore) requireThat(quick.createdAfter <= quick.createdBefore, 'Invalid creation date range', 400);
    if (quick.updatedAfter && quick.updatedBefore) requireThat(quick.updatedAfter <= quick.updatedBefore, 'Invalid update date range', 400);

    const baseMatch: any = { projectId: a.projectId, archived: false };
    const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefix = (value: string) => new RegExp(`^${escapeRegex(value)}`, 'i');
    const search = String(quick.search ?? '').trim();
    let prefixSearchTerm: string | undefined;
    if (search) {
      const words = search.match(/[\p{L}\p{N}_@.+-]+/gu) ?? [];
      if (/^[a-f\d-]{8,}$/i.test(search)) {
        const idPrefix = prefix(search);
        baseMatch.$or = [
          { _id: idPrefix }, { featureId: idPrefix }, { repositoryId: idPrefix },
          { executionId: idPrefix }, { dependencies: idPrefix }
        ];
      } else if (words.length) {
        baseMatch.$text = { $search: words.join(' ') };
        if (words.length === 1 && Array.from(words[0]).length >= 3) prefixSearchTerm = words[0];
      }
    }
    const quickParts: any[] = [];
    if (quick.status && quick.status !== 'todos') quickParts.push({ status: quick.status });
    if (quick.type && quick.type !== 'todos') quickParts.push({ type: quick.type });
    if (quick.area && quick.area !== 'todos') quickParts.push(quick.area === 'sem-area' ? { $or: [{ area: { $exists: false } }, { area: null }, { area: '' }] } : { area: quick.area });
    if (quick.priority !== undefined) quickParts.push({ priority: quick.priority });
    if (quick.responsible) quickParts.push(quick.responsible === 'sem-responsavel' ? { $or: [{ responsible: { $exists: false } }, { responsible: null }, { responsible: '' }] } : { responsible: quick.responsible });
    if (quick.featureId) quickParts.push({ featureId: quick.featureId });
    const quickDate = (field: 'createdAt' | 'updatedAt', after?: string, before?: string) => {
      const range: any = {};
      if (after) range.$gte = new Date(`${after}T00:00:00.000Z`);
      if (before) range.$lte = new Date(`${before}T23:59:59.999Z`);
      if (Object.keys(range).length) quickParts.push({ [field]: range });
    };
    quickDate('createdAt', quick.createdAfter, quick.createdBefore);
    quickDate('updatedAt', quick.updatedAfter, quick.updatedBefore);

    const needsWorkspace = Boolean(quick.flag) || taskFilterUsesCollaboration(a.expression);
    const pipeline: any[] = [{ $match: baseMatch }];
    if (prefixSearchTerm) {
      // MongoDB $text only matches whole stemmed tokens; union prefix matches because $text cannot be placed in $or.
      const pattern = `\\b${escapeRegex(prefixSearchTerm)}`;
      pipeline.push({
        $unionWith: {
          coll: Task.collection.name,
          pipeline: [{ $match: {
            projectId: a.projectId, archived: false,
            $or: taskSearchPrefixFields.map(field => ({ [field]: { $regex: pattern, $options: 'i' } }))
          } }]
        }
      });
      pipeline.push({ $group: { _id: '$_id', task: { $first: '$$ROOT' } } }, { $replaceRoot: { newRoot: '$task' } });
    }
    if (quickParts.length) pipeline.push({ $match: { $and: quickParts } });
    const readBaseline = needsWorkspace ? await this.taskReadBaseline(a.projectId, actor.userId, undefined, true) : 0;
    if (needsWorkspace) pipeline.push(...this.taskWorkspaceFlagStages(actor, a.projectId, readBaseline));
    const contentFilterFields = taskFilterContentFields(a.expression);
    if (contentFilterFields.length) pipeline.push(...this.taskWorkspaceContentStages(a.projectId, contentFilterFields));
    const advancedFilter = a.expression ? compileTaskFilter(a.expression) : undefined;
    const flagFilter = quickFlagFilter(quick.flag);
    if (advancedFilter && flagFilter) pipeline.push({ $match: { $and: [advancedFilter, flagFilter] } });
    else if (advancedFilter || flagFilter) pipeline.push({ $match: advancedFilter ?? flagFilter });
    if (a.sort === 'status') pipeline.push({ $addFields: { __workspaceStatusRank: { $switch: { branches: validStatuses.map((status, index) => ({ case: { $eq: ['$status', status] }, then: [3, 1, 2, 0, 4, 5][index] })), default: 99 } } } });

    const cursorHash = hash(JSON.stringify({ projectId: a.projectId, userId: actor.userId, quick, expression: a.expression ?? null, sort: a.sort, limit: a.limit }));
    const sort = taskFilterSorts[a.sort];
    const sortKeys = Object.entries(sort) as Array<[string, 1 | -1]>;
    let cursorValues: unknown[] | undefined;
    if (a.after) {
      try {
        const decoded = JSON.parse(Buffer.from(a.after, 'base64url').toString('utf8'));
        requireThat(decoded.hash === cursorHash && Array.isArray(decoded.values) && decoded.values.length === sortKeys.length, 'Invalid task search cursor', 400);
        cursorValues = decoded.values;
      } catch (error) { if (error instanceof DomainError) throw error; throw new DomainError('Invalid task search cursor', 400); }
    }
    const cursorValue = (field: string, value: unknown) => ['createdAt', 'updatedAt'].includes(field) && typeof value === 'string' ? new Date(value) : value;
    const afterMatch = (values: unknown[]) => ({
      $or: sortKeys.map(([field, direction], index) => ({
        $and: [
          ...sortKeys.slice(0, index).map(([previous], previousIndex) => ({ [previous]: cursorValue(previous, values[previousIndex]) })),
          { [field]: { [direction === 1 ? '$gt' : '$lt']: cursorValue(field, values[index]) } }
        ]
      }))
    });
    const queryCursor = (row: any) => sortKeys.map(([field]) => field === '__workspaceStatusRank' ? row.__workspaceStatusRank : row[field]);
    const beforeFacet = [...pipeline, {
      $facet: {
        counted: [{ $count: 'total' }],
        rows: [...(cursorValues ? [{ $match: afterMatch(cursorValues) }] : []), { $sort: sort }, { $limit: a.limit + 1 }]
      }
    }];
    const taskAggregation = Task.aggregate(beforeFacet).allowDiskUse(true);
    if (!search && a.sort === 'name') taskAggregation.collation({ locale: 'pt', strength: 1 });
    let results: any[] = await taskAggregation.exec();
    const result = results[0] ?? { counted: [], rows: [] };
    const total = result.counted[0]?.total ?? 0;
    const hasMore = result.rows.length > a.limit;
    if (hasMore) result.rows.pop();
    const rawRows = result.rows;
    const lastRow = rawRows.at(-1);
    const next = hasMore && lastRow ? Buffer.from(JSON.stringify({ hash: cursorHash, values: queryCursor(lastRow) })).toString('base64url') : null;
    const workspace = await this.taskWorkspaceIndicators(actor, a.projectId, rawRows.map((row: any) => row._id));
    const items = rawRows.map((row: any) => {
      const task = { ...row };
      for (const key of Object.keys(task)) if (key.startsWith('__')) delete task[key];
      return { ...task, workspace: workspace.get(row._id) ?? { unreadCount: 0, openQuestionCount: 0, conversationCount: 0, hasGitDiff: false, latestDiff: null } };
    });
    const { summary, sync } = await this.taskWorkspaceSummary(actor, a.projectId);
    return { items, total, next, summary: { ...summary, sync } };
  }
  private async taskWorkspaceSummary(actor: Actor, projectId: string) {
    const key = `${projectId}:${actor.userId}`;
    const cached = this.taskWorkspaceSummaryCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached;
    const baseline = await this.taskReadBaseline(projectId, actor.userId, undefined, true);
    const [summaryRows, syncRows]: [any[], any[]] = await Promise.all([
      Task.aggregate([
        { $match: { projectId, archived: false } },
        { $group: { _id: null, total: { $sum: 1 }, running: { $sum: { $cond: [{ $eq: ['$status', 'em_execucao'] }, 1, 0] } }, review: { $sum: { $cond: [{ $eq: ['$status', 'em_revisao'] }, 1, 0] } }, done: { $sum: { $cond: [{ $eq: ['$status', 'concluida'] }, 1, 0] } }, checked: { $sum: { $cond: ['$checked', 1, 0] } } } }
      ] as any[]).exec(),
      Task.aggregate([
        { $match: { projectId, archived: false } },
        ...this.taskWorkspaceFlagStages(actor, projectId, baseline),
        { $group: { _id: null, unread: { $sum: { $cond: ['$__workspace.unread', 1, 0] } }, questions: { $sum: '$__workspace.openQuestionCount' }, diff: { $sum: { $cond: ['$__workspace.hasGitDiff', 1, 0] } } } }
      ] as any[]).exec()
    ]);
    const summary = summaryRows[0] ? { total: summaryRows[0].total, running: summaryRows[0].running, review: summaryRows[0].review, done: summaryRows[0].done, checked: summaryRows[0].checked } : { total: 0, running: 0, review: 0, done: 0, checked: 0 };
    const sync = syncRows[0] ? { unread: syncRows[0].unread, questions: syncRows[0].questions, diff: syncRows[0].diff } : { unread: 0, questions: 0, diff: 0 };
    const value = { expiresAt: Date.now() + 3000, summary, sync };
    this.taskWorkspaceSummaryCache.set(key, value);
    if (this.taskWorkspaceSummaryCache.size > 500) {
      for (const [entryKey, entry] of this.taskWorkspaceSummaryCache) if (entry.expiresAt <= Date.now()) this.taskWorkspaceSummaryCache.delete(entryKey);
      while (this.taskWorkspaceSummaryCache.size > 500) this.taskWorkspaceSummaryCache.delete(this.taskWorkspaceSummaryCache.keys().next().value!);
    }
    return value;
  }
  private taskWorkspaceFlagStages(actor: Actor, projectId: string, baseline: number) {
    return [
      {
        $lookup: {
          from: TaskRead.collection.name, let: { taskId: '$_id' }, pipeline: [
            { $match: { $expr: { $and: [{ $eq: ['$projectId', projectId] }, { $eq: ['$userId', actor.userId] }, { $eq: ['$taskId', '$$taskId'] }] } } }, { $project: { _id: 0, lastSequence: 1 } }, { $limit: 1 }
          ], as: '__taskRead'
        }
      },
      { $addFields: { __workspaceReadSequence: { $max: [baseline, { $ifNull: [{ $first: '$__taskRead.lastSequence' }, 0] }] } } },
      {
        $lookup: {
          from: DeliveryEvent.collection.name, let: { taskId: '$_id', readSequence: '$__workspaceReadSequence' }, pipeline: [
            { $match: { $expr: { $and: [{ $eq: ['$projectId', projectId] }, { $in: ['$$taskId', '$taskIds'] }, { $gt: ['$sequence', '$$readSequence'] }, { $ne: ['$author', actor.userId] }] } } }, { $count: 'count' }
          ], as: '__unreadEvents'
        }
      },
      {
        $lookup: {
          from: TaskDiff.collection.name, let: { taskId: '$_id' }, pipeline: [
            { $match: { $expr: { $and: [{ $eq: ['$projectId', projectId] }, { $eq: ['$taskId', '$$taskId'] }] } } }, { $sort: { createdAt: -1, _id: -1 } }, { $limit: 1 }, { $project: { _id: 1 } }
          ], as: '__diffs'
        }
      },
      {
        $lookup: {
          from: TaskMessage.collection.name, let: { taskId: '$_id' }, pipeline: [
            { $match: { $expr: { $and: [{ $eq: ['$projectId', projectId] }, { $eq: ['$taskId', '$$taskId'] }, { $eq: ['$type', 'pergunta'] }] } } },
            {
              $lookup: {
                from: TaskMessage.collection.name, let: { questionId: '$_id', conversation: '$conversationId', questionAt: '$createdAt' }, pipeline: [
                  {
                    $match: {
                      $expr: {
                        $and: [{ $eq: ['$projectId', projectId] }, { $eq: ['$type', 'resposta'] }, {
                          $or: [
                            { $eq: ['$replyTo', '$$questionId'] },
                            { $and: [{ $eq: [{ $ifNull: ['$replyTo', null] }, null] }, { $ne: ['$$conversation', null] }, { $eq: ['$conversationId', '$$conversation'] }, { $gte: ['$createdAt', '$$questionAt'] }] }
                          ]
                        }]
                      }
                    }
                  }, { $limit: 1 }
                ], as: '__answers'
              }
            },
            { $match: { $expr: { $eq: [{ $size: '$__answers' }, 0] } } }, { $count: 'count' }
          ], as: '__openQuestions'
        }
      },
      {
        $addFields: {
          __workspace: {
            unread: { $gt: [{ $ifNull: [{ $first: '$__unreadEvents.count' }, 0] }, 0] },
            openQuestionCount: { $ifNull: [{ $first: '$__openQuestions.count' }, 0] },
            openQuestions: { $gt: [{ $ifNull: [{ $first: '$__openQuestions.count' }, 0] }, 0] },
            hasGitDiff: { $gt: [{ $size: '$__diffs' }, 0] }
          }
        }
      }
    ];
  }
  private taskWorkspaceContentStages(projectId: string, fields: TaskContentFilterField[]) {
    const stages: any[] = [];
    if (fields.includes('hasPlanning')) stages.push({
      $lookup: {
        from: MarkdownDocument.collection.name, let: { taskId: '$_id' }, pipeline: [
          { $match: { $expr: { $and: [{ $eq: ['$projectId', projectId] }, { $eq: ['$targetKind', 'task'] }, { $eq: ['$targetId', '$$taskId'] }] } } },
          { $limit: 1 }, { $project: { _id: 1 } }
        ], as: '__contentPlanningDocs'
      }
    });
    if (fields.includes('hasAttachments')) stages.push({
      $lookup: {
        from: this.taskAttachmentFiles().collectionName, let: { taskId: '$_id' }, pipeline: [
          { $match: { $expr: { $and: [{ $eq: ['$metadata.projectId', projectId] }, { $eq: ['$metadata.taskId', '$$taskId'] }] } } },
          { $limit: 1 }, { $project: { _id: 1 } }
        ], as: '__contentAttachments'
      }
    });
    if (fields.includes('hasConversations')) stages.push({
      $lookup: {
        from: Conversation.collection.name, let: { taskId: '$_id' }, pipeline: [
          { $match: { $expr: { $and: [{ $eq: ['$projectId', projectId] }, { $eq: ['$taskId', '$$taskId'] }, { $ne: ['$status', 'deleted'] }] } } },
          { $limit: 1 }, { $project: { _id: 1 } }
        ], as: '__contentConversations'
      }
    });
    const fieldsToSet: Record<string, unknown> = {};
    if (fields.includes('hasPlanning')) fieldsToSet['__workspace.hasPlanning'] = { $gt: [{ $size: '$__contentPlanningDocs' }, 0] };
    if (fields.includes('hasAttachments')) fieldsToSet['__workspace.hasAttachments'] = { $gt: [{ $size: '$__contentAttachments' }, 0] };
    if (fields.includes('hasConversations')) fieldsToSet['__workspace.hasConversations'] = { $gt: [{ $size: '$__contentConversations' }, 0] };
    stages.push({ $addFields: fieldsToSet });
    return stages;
  }
  private async taskWorkspaceIndicators(actor: Actor, projectId: string, taskIds: string[]) {
    const result = new Map<string, any>();
    if (!taskIds.length) return result;
    const [diffRows, questions, conversationRows] = await Promise.all([
      TaskDiff.aggregate([{ $match: { projectId, taskId: { $in: taskIds } } }, { $sort: { createdAt: -1, _id: -1 } }, { $group: { _id: '$taskId', diff: { $first: { _id: '$_id', baseCommit: '$baseCommit', commit: '$commit', branch: '$branch', files: '$files', truncated: '$truncated', author: '$author', agent: '$agent', createdAt: '$createdAt' } } } }]),
      TaskMessage.find({ projectId, taskId: { $in: taskIds }, type: 'pergunta' }).select('_id taskId createdAt conversationId').sort({ createdAt: 1, _id: 1 }).lean(),
      Conversation.aggregate([
        { $match: { projectId, taskId: { $in: taskIds }, status: { $ne: 'deleted' } } },
        { $group: { _id: '$taskId', count: { $sum: 1 } } }
      ])
    ]);
    const questionIds = questions.map((question: any) => question._id);
    const answers = questionIds.length ? await TaskMessage.find({ projectId, type: 'resposta', $or: [{ replyTo: { $in: questionIds } }, { conversationId: { $in: questions.map((question: any) => question.conversationId).filter(Boolean) } }] }).select('_id replyTo conversationId createdAt').sort({ createdAt: 1, _id: 1 }).lean() : [];
    const explicitlyAnswered = new Set(answers.map((answer: any) => answer.replyTo).filter(Boolean));
    const consumedLegacyAnswers = new Set<string>();
    const openQuestions = new Map<string, number>();
    for (const question of questions as any[]) {
      let answered = explicitlyAnswered.has(question._id);
      if (!answered && question.conversationId) {
        const legacyAnswer = (answers as any[]).find(answer => !answer.replyTo && answer.conversationId === question.conversationId && !consumedLegacyAnswers.has(answer._id) && answer.createdAt >= question.createdAt);
        if (legacyAnswer) { consumedLegacyAnswers.add(legacyAnswer._id); answered = true; }
      }
      if (!answered) openQuestions.set(question.taskId, (openQuestions.get(question.taskId) ?? 0) + 1);
    }
    const baseline = await this.taskReadBaseline(projectId, actor.userId, undefined, true);
    const unreadRows = await DeliveryEvent.aggregate([
      { $match: { projectId, taskIds: { $in: taskIds }, sequence: { $gt: baseline }, author: { $ne: actor.userId } } }, { $unwind: '$taskIds' },
      { $match: { taskIds: { $in: taskIds } } },
      {
        $lookup: {
          from: TaskRead.collection.name, let: { taskId: '$taskIds' }, pipeline: [
            { $match: { $expr: { $and: [{ $eq: ['$projectId', projectId] }, { $eq: ['$userId', actor.userId] }, { $eq: ['$taskId', '$$taskId'] }] } } }, { $project: { _id: 0, lastSequence: 1 } }, { $limit: 1 }
          ], as: 'read'
        }
      },
      { $match: { $expr: { $gt: ['$sequence', { $max: [baseline, { $ifNull: [{ $first: '$read.lastSequence' }, 0] }] }] } } },
      { $group: { _id: '$taskIds', count: { $sum: 1 } } }
    ]);
    const unreadByTask = new Map(unreadRows.map((row: any) => [row._id, row.count]));
    const diffByTask = new Map(diffRows.map((row: any) => [row._id, row.diff]));
    const conversationsByTask = new Map(conversationRows.map((row: any) => [row._id, row.count]));
    for (const taskId of taskIds) result.set(taskId, {
      unreadCount: unreadByTask.get(taskId) ?? 0,
      openQuestionCount: openQuestions.get(taskId) ?? 0,
      conversationCount: conversationsByTask.get(taskId) ?? 0,
      hasGitDiff: diffByTask.has(taskId),
      latestDiff: diffByTask.get(taskId) ?? null
    });
    return result;
  }
  // Projetos dos dashboards agregados. Com `global`, entram todos os ativos e os sem acesso do ator voltam em `restrictedIds`, para o agregado trazer só números.
  private async dashboardProjects(actor: Actor, global: boolean) {
    const accessFilter = actor.scope === 'trusted_local'
      ? actor.projectToken ? { $or: [{ visibility: { $ne: 'private' } }, { accessTokenHash: hash(actor.projectToken) }] } : { visibility: { $ne: 'private' } }
      : actor.systemAdmin ? {} : { [`members.${memberKey(actor.userId)}`]: { $exists: true } };
    const find = (filter: Record<string, unknown>) => Project.find({ ...filter, archived: false }).select('_id name').sort({ name: 1, _id: 1 }).lean();
    const accessible = await find(accessFilter);
    const rows = global ? await find({}) : accessible;
    const accessibleIds = new Set(accessible.map(project => String(project._id)));
    return {
      projects: rows.map(project => ({ id: String(project._id), name: project.name ?? '' })),
      restrictedIds: new Set(rows.map(project => String(project._id)).filter(id => !accessibleIds.has(id)))
    };
  }
  private async read(actor: Actor, name: string, a: any) {
    if (a.projectId) await this.access(actor, a.projectId);
    else requireThat((name === 'list_records' && a.kind === 'project') || name === 'resolve_project_context' || name === 'resolve_task_context' || name === 'get_global_activity' || name === 'get_global_dashboard' || name === 'get_portfolio_dashboard', 'Project required', 400);
    if (name === 'preview_task_transfer') {
      const plan = await this.taskTransferPlan(actor, a);
      const { internal: _internal, ...preview } = plan;
      return preview;
    }
    if (name === 'get_task_context') {
      const context = await getTaskContext(a.projectId, a.taskId, actor.scope === 'human' || actor.systemAdmin);
      requireThat(context, 'Task not found', 404);
      const readCursor = await this.taskReadCursor(a.projectId, actor.userId, a.taskId);
      const unread = await DeliveryEvent.exists({ projectId: a.projectId, taskIds: a.taskId, sequence: { $gt: readCursor }, author: { $ne: actor.userId } });
      return { ...context, task: { ...context.task, readCursor, unread: !!unread } };
    }
    if (name === 'list_project_memories') return this.memories.list(actor, a);
    if (name === 'get_project_memory') return this.memories.get(actor, a);
    if (name === 'search_project_memories') return this.memories.search(actor, a);
    if (name === 'diagnose_task_execution') {
      const task: any = await Task.findOne({ _id: a.taskId, projectId: a.projectId, archived: false })
        .select('_id version status executionId leaseUntil responsible').lean();
      requireThat(task, 'Task not found', 404);
      const [executions, jobs] = await Promise.all([
        Execution.find({ projectId: a.projectId, taskId: a.taskId }).select('_id status').sort({ startedAt: -1, _id: -1 }).lean(),
        AutomationJob.find({ projectId: a.projectId, taskId: a.taskId, status: { $in: ['reserved', 'running', 'waiting_human'] } }).select('_id status reservationUntil executionId').lean()
      ]);
      const activeExecutions = executions.filter(item => item.status === 'em_execucao');
      const current = task.executionId ? executions.find(item => String(item._id) === String(task.executionId)) : undefined;
      const hasValidTaskId = !!task.executionId && idSchema.safeParse(String(task.executionId)).success;
      const now = new Date();
      const leaseActive = !!task.leaseUntil && task.leaseUntil > now;
      const activeJobs = jobs.filter(item => item.reservationUntil != null && item.reservationUntil > now);
      let classification = 'not_running';
      if (task.status === 'em_execucao' && (activeExecutions.length > 1 || activeJobs.length > 1)) classification = 'ambiguous';
      else if (task.status === 'em_execucao' && task.executionId && !hasValidTaskId) classification = 'invalid_persisted_id';
      else if (task.status === 'em_execucao' && current?.status === 'em_execucao' && hasValidTaskId) {
        classification = a.reportedExecutionId !== undefined && a.reportedExecutionId !== String(task.executionId) ? 'client_id_mismatch' : 'active_valid';
      } else if (task.status === 'em_execucao' && activeExecutions.length === 1) classification = 'execution_pointer_mismatch';
      else if (task.status === 'em_execucao' && !current) classification = leaseActive ? 'missing_execution_record' : 'orphaned';
      else if (task.status === 'em_execucao') classification = 'execution_not_active';
      const nextAction = classification === 'client_id_mismatch' || classification === 'active_valid'
        ? 'Use the canonical executionId returned here; do not claim the active task again.'
        : classification === 'not_running' ? 'No active execution needs recovery.'
          : classification === 'ambiguous' ? 'Stop and ask a project administrator to resolve the multiple active records.'
            : 'Call recover_task_execution with the current task version and an audit reason.';
      return {
        taskId: task._id, version: task.version, status: task.status, classification,
        executionId: hasValidTaskId && current?.status === 'em_execucao' ? String(task.executionId) : null,
        executionStatus: current?.status ?? null, leaseActive,
        reportedIdMatches: a.reportedExecutionId === undefined ? null : a.reportedExecutionId === String(task.executionId),
        activeExecutionCount: activeExecutions.length,
        activeRunnerCount: activeJobs.length,
        nextAction
      };
    }
    if (name === 'get_project_dashboard') {
      const from = a.from ? new Date(a.from) : undefined;
      const to = a.to ? new Date(a.to) : undefined;
      requireThat(!from || !to || from <= to, 'Dashboard period start must not be after its end', 400);
      return getProjectDashboard(a.projectId, from, to, a.granularity);
    }
    if (name === 'get_portfolio_dashboard') {
      if (actor.scope !== 'trusted_local' && actor.scope !== 'system') {
        requireThat(await Credential.exists({ _id: actor.id, revoked: false, scope: actor.scope }), 'Credential revoked', 401);
      }
      const { projects, restrictedIds } = await this.dashboardProjects(actor, a.global === true);
      const from = a.from ? new Date(a.from) : undefined;
      const to = a.to ? new Date(a.to) : undefined;
      requireThat(!from || !to || from <= to, 'Dashboard period start must not be after its end', 400);
      return getPortfolioDashboard(projects, from, to, a.granularity, restrictedIds);
    }
    if (name === 'get_global_dashboard') {
      const from = a.from ? new Date(a.from) : undefined;
      requireThat(!from || from <= new Date(), 'Dashboard period cannot start in the future', 400);
      const { projects, restrictedIds } = await this.dashboardProjects(actor, a.global === true);
      return getGlobalDashboard(projects, from, restrictedIds);
    }
    if (name === 'list_project_memory_proposals') return this.memories.listProposals(actor, a);
    if (name === 'get_project_memory_proposal') return this.memories.getProposal(actor, a);
    if (name === 'list_conversations') return this.conversations.list(actor, a);
    if (name === 'get_conversation') return this.conversations.get(actor, a);
    if (name === 'list_conversation_types') return this.conversations.listTypes(actor, a);
    if (name === 'get_conversation_type') return this.conversations.getType(actor, a);
    const page = async (model: Model<any>, filter: any) => {
      const startedAt = Date.now();
      try {
        const result = await pageByCreatedAt(model, filter, a.after, a.limit);
        logger.debug('mcp page query completed', { collection: model.collection.collectionName, rows: result.items.length, durationMs: Date.now() - startedAt });
        return result;
      } catch (error) {
        if (error instanceof PageCursorError) throw new DomainError(error.message, 400);
        throw error;
      }
    };
    if (name === 'get_automation_status') return this.automation.status(actor, a);
    if (name === 'get_project_sync_report') return this.projectSyncReport(actor, a);
    if (name === 'list_project_activity') {
      let taskIds: Set<string> | undefined;
      if (a.taskId) {
        requireThat(await Task.exists({ _id: a.taskId, projectId: a.projectId }), 'Task not found', 404);
        taskIds = new Set([a.taskId]);
      }
      if (a.search) {
        const escaped = a.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const matches = await Task.find({ projectId: a.projectId, $or: [{ _id: new RegExp(escaped, 'i') }, { name: new RegExp(escaped, 'i') }] }).select('_id').lean();
        const matchingIds = new Set(matches.map(task => String(task._id)));
        taskIds = taskIds ? new Set([...taskIds].filter(taskId => matchingIds.has(taskId))) : matchingIds;
      }
      const filter: Record<string, unknown> = { projectId: a.projectId };
      if (taskIds) {
        if (!taskIds.size) return { items: [], next: null };
        const ids = [...taskIds].sort();
        filter.$or = [{ entityId: { $in: ids } }, { 'data.taskId': { $in: ids } }, { 'data.relatedTaskId': { $in: ids } }, { 'data.targetId': { $in: ids } }];
      }
      let page;
      try { page = await pageByDate<any>(Event, filter, a.after, a.limit, 'at', false, -1); }
      catch (error) { if (error instanceof PageCursorError) throw new DomainError(error.message, 400); throw error; }
      return { items: await this.activityDtos(page.items), next: page.next };
    }
    if (name === 'get_global_activity') {
      const capabilities = await this.adminCapabilities(actor);
      requireThat(capabilities.systemAdmin, 'System administrator required', 403);
      const startedAt = Date.now();
      let page;
      try { page = await pageByDate<any>(Event, {}, a.after, a.limit, 'at', false, -1); }
      catch (error) { if (error instanceof PageCursorError) throw new DomainError(error.message, 400); throw error; }
      const events = page.items;
      const projectIds = [...new Set(events.map(item => item.projectId).filter((id): id is string => typeof id === 'string' && id.length > 0))];
      const projects = projectIds.length ? await Project.find({ _id: { $in: projectIds } }).select('_id name').lean() : [];
      const projectsById = new Map<string, string>();
      for (const project of projects) {
        if (typeof project._id === 'string' && typeof project.name === 'string') projectsById.set(project._id, project.name);
      }
      logger.debug('global activity query completed', { rows: events.length, durationMs: Date.now() - startedAt });
      return { items: await this.activityDtos(events, projectsById), next: page.next };
    }
    if (name === 'get_project_novelties') {
      const read = await DeliveryRead.findOne({ projectId: a.projectId, userId: actor.userId }).lean();
      const after = a.after ?? read?.lastSequence ?? 0;
      const baseline = await this.taskReadBaseline(a.projectId, actor.userId, undefined, true);
      const rows = await DeliveryEvent.find({ projectId: a.projectId, sequence: { $gt: after }, credentialId: { $ne: actor.id } }).sort({ sequence: 1 }).limit(a.limit + 1).lean();
      const more = rows.length > a.limit; if (more) rows.pop();
      const cursor = rows.at(-1)?.sequence ?? after;
      const credentialIds = [...new Set(rows
        .filter(item => !item.author?.trim())
        .map(item => item.credentialId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0))];
      const credentials = credentialIds.length
        ? await Credential.find({ _id: { $in: credentialIds } }).select('_id userId').lean()
        : [];
      const authorsByCredential = new Map(credentials.filter(item => item.userId).map(item => [String(item._id), item.userId!]));
      return { count: rows.length, cursor, hasMore: more, items: rows.map(item => ({ sequence: item.sequence, taskId: item.taskIds?.[0] ?? null, kind: item.kind ?? `project.${item.action}`, toolName: item.toolName ?? null, summary: item.summary ?? item.action, detail: item.detail ?? null, conversationId: item.conversationId ?? null, author: item.author?.trim() || authorsByCredential.get(String(item.credentialId)), origin: item.origin?.trim() || 'Origem não identificada', at: item.at })), unreadTasks: await this.unreadTasks(actor, a.projectId, baseline) };
    }
    if (name.endsWith('_project_events')) {
      if (name === 'unsubscribe_project_events') return { subscribed: false };
      const filter = { projectId: a.projectId, taskIds: a.taskIds, actions: a.actions };
      const deadline = Date.now() + (a.timeoutMs ?? 0);
      let cursor = a.cursor;
      do {
        const wait = this.events.wait(filter, Math.max(1, deadline - Date.now()));
        let result;
        try { result = await readEvents(filter, cursor, a.limit ?? 50, name === 'subscribe_project_events'); }
        catch (error) { wait.cancel(); throw new DomainError((error as Error).message, 400); }
        if (name === 'subscribe_project_events' || result.items.length || Date.now() >= deadline || this.events.closed) { wait.cancel(); await this.access(actor, a.projectId); return { ...result, ...(name === 'subscribe_project_events' ? { subscribed: true } : {}) }; }
        cursor = result.cursor;
        await wait.promise; await this.access(actor, a.projectId);
      } while (true);
    }
    if (name === 'subscribe_task_events') {
      await this.access(actor, a.projectId);
      requireThat(await Task.exists({ _id: a.taskId, projectId: a.projectId, archived: false }), 'Task not found', 404);
      return { subscribed: true, projectId: a.projectId, taskId: a.taskId };
    }
    if (name === 'list_task_messages' || name === 'wait_task_events') {
      const readMessages = async () => {
        const filter: any = { projectId: a.projectId, $or: [{ taskId: a.taskId }, { relatedTaskId: a.taskId }] };
        if (a.after) { const cursor = await TaskMessage.findOne({ ...filter, _id: a.after }).lean(); requireThat(cursor, 'Invalid message cursor', 400); filter.$and = [{ $or: [{ createdAt: { $gt: cursor.createdAt } }, { createdAt: cursor.createdAt, _id: { $gt: a.after } }] }]; }
        if (name === 'list_task_messages' && a.messageId) filter._id = a.messageId;
        const items = await TaskMessage.find(filter).select('_id projectId taskId relatedTaskId executionId author type message references createdAt conversationId replyTo').sort({ createdAt: 1, _id: 1 }).limit(a.limit).lean();
        if (name === 'list_task_messages' && a.messageId) requireThat(items.length === 1, 'Task message not found in the requested task', 404);
        let feed;
        try { feed = name === 'wait_task_events' ? await readEvents({ projectId: a.projectId, taskIds: [a.taskId] }, a.eventAfter, a.limit, !a.eventAfter) : undefined; }
        catch (error) { throw new DomainError((error as Error).message, 400); }
        const events = name === 'wait_task_events' ? a.eventAfter ? feed!.items : await Event.find({ projectId: a.projectId, entityId: a.taskId }).sort({ at: -1 }).limit(a.limit).lean() : [];
        return { items, events, next: a.messageId ? null : items.length === a.limit ? items.at(-1)!._id : null, messageCursor: items.at(-1)?._id ?? a.after ?? null, eventCursor: feed?.cursor };
      };
      let result = await readMessages();
      if (name === 'wait_task_events' && !result.items.length && !result.events.length && a.timeoutMs > 0) { const deadline = Date.now() + a.timeoutMs; while (Date.now() < deadline && !result.items.length && !result.events.length) { await this.events.wait({ projectId: a.projectId, taskIds: [a.taskId] }, Math.min(1000, deadline - Date.now())).promise; await this.access(actor, a.projectId); result = await readMessages(); } }
      return result;
    } if (name === 'list_records' || name === 'list_pending') {
      const kind = name === 'list_pending' ? 'task' : a.kind;
      const trustedFilter = actor.projectToken ? { $or: [{ visibility: { $ne: 'private' } }, { accessTokenHash: hash(actor.projectToken) }] } : { visibility: { $ne: 'private' } };
      const projectAccessFilter = actor.scope === 'trusted_local'
        ? trustedFilter
        : actor.systemAdmin ? {} : { [`members.${memberKey(actor.userId)}`]: { $exists: true } };
      const filter: any = kind === 'project' ? { ...projectAccessFilter, ...(a.projectId ? { _id: a.projectId } : {}) } : { projectId: a.projectId };
      filter.archived = a.archived ?? false;
      requireThat(!a.area || kind === 'task', 'Area filter is only supported for tasks', 400);
      if (kind === 'task') {
        if (a.area) {
          const project = await Project.findById(a.projectId).select('areas').lean();
          requireThat(areasForProject(project).includes(a.area), 'Unknown project area', 400);
        }
        for (const key of ['area', 'responsible', 'status']) if (a[key]) filter[key] = a[key];
        if (a.featureId) filter.featureId = a.featureId;
        if (a.search) filter.name = { $regex: `^${a.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, $options: 'i' };
        const clauses: any[] = [];
        if (a.withoutFeature) clauses.push({ $or: [{ featureId: { $exists: false } }, { featureId: null }] });
        if (a.type) clauses.push({ $or: [{ type: a.type }, ...(a.type === 'feature' ? [{ type: { $exists: false } }] : [])] });
        if (clauses.length) filter.$and = clauses;
      }
      requireThat(!a.search || kind === 'task', 'Search is only supported for tasks', 400);
      if (name === 'list_pending') filter.status = 'pendente';
      const result = await page(models[kind], filter);
      if (kind === 'task' || kind === 'feature') {
        const ids = result.items.map((x: any) => x._id);
        const counts = await MarkdownDocument.aggregate([{ $match: { projectId: a.projectId, targetKind: kind, targetId: { $in: ids } } }, { $group: { _id: '$targetId', count: { $sum: 1 } } }]);
        const map = Object.fromEntries(counts.map((x: any) => [x._id, x.count])); result.items = result.items.map((x: any) => ({ ...x, type: kind === 'task' ? x.type ?? 'feature' : undefined, markdownCount: map[x._id] ?? 0 }));
      }
      if (kind === 'project') result.items = result.items.map(projectDto);
      return result;
    }
    if (name === 'resolve_task_context') {
      if (actor.scope !== 'trusted_local' && actor.scope !== 'system') requireThat(await Credential.exists({ _id: actor.id, revoked: false, scope: actor.scope }), 'Credential revoked', 401);
      const projectAccessFilter = actor.scope === 'trusted_local'
        ? actor.projectToken ? { $or: [{ visibility: { $ne: 'private' } }, { accessTokenHash: hash(actor.projectToken) }] } : { visibility: { $ne: 'private' } }
        : actor.systemAdmin ? {} : { [`members.${memberKey(actor.userId)}`]: { $exists: true } };
      const projects = await Project.find({ ...projectAccessFilter, archived: false }).select('_id name').lean();
      const projectIds = projects.map(project => project._id);
      if (!projectIds.length) return { status: 'not_found' };
      const escaped = a.taskReference.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const tasks = await Task.find({ _id: new RegExp(`^${escaped}`), projectId: { $in: projectIds }, archived: false }).select('_id projectId area name').limit(2).lean();
      const projectsById = new Map(projects.map(project => [String(project._id), project]));
      const matches = tasks.map(task => ({
        taskId: task._id,
        taskName: task.name,
        projectId: task.projectId,
        projectName: projectsById.get(String(task.projectId))?.name,
        area: task.area
      }));
      if (!matches.length) return { status: 'not_found' };
      if (matches.length > 1) return { status: 'ambiguous', matches };
      return { status: 'matched', ...matches[0] };
    }
    if (name === 'resolve_project_context') {
      const accessFilter = actor.scope === 'trusted_local'
        ? actor.projectToken ? { $or: [{ visibility: { $ne: 'private' } }, { accessTokenHash: hash(actor.projectToken) }] } : { visibility: { $ne: 'private' } }
        : actor.systemAdmin ? {} : { [`members.${memberKey(actor.userId)}`]: { $exists: true } };
      const projects = await Project.find({ ...accessFilter, archived: false }).select('_id name repositories').lean();
      const workspaceRoot = normalizeWorkspaceRoot(a.workspaceRoot);
      const remoteUrl = a.remoteUrl ? normalizeGitRemote(a.remoteUrl) : undefined;
      const rootCommit = a.rootCommit?.toLowerCase();
      const matches = projects.flatMap((project: any) => (project.repositories ?? []).filter((repository: any) => {
        const pathMatches = normalizeWorkspaceRoot(repository.url) === workspaceRoot;
        const binding = repository.git;
        const remoteMatches = !!remoteUrl && normalizeGitRemote(binding?.canonicalRemoteUrl ?? repository.url) === remoteUrl
          && (!rootCommit || !binding?.rootCommit || binding.rootCommit.toLowerCase() === rootCommit);
        // When Git metadata is present, it is the repository identity. The workspace path
        // remains a fallback for clients that cannot report a remote.
        return remoteUrl ? remoteMatches : pathMatches;
      }).map((repository: any) => ({ projectId: project._id, projectName: project.name, repositoryId: repository.id, repositoryName: repository.name })));
      const byProject = new Map<string, typeof matches>();
      for (const match of matches) byProject.set(String(match.projectId), [...(byProject.get(String(match.projectId)) ?? []), match]);
      const projectsMatched = [...byProject.values()];
      if (matches.length === 1) {
        const first = matches[0];
        return { status: 'matched', projectId: first.projectId, projectName: first.projectName, repositories: [{ repositoryId: first.repositoryId, repositoryName: first.repositoryName }] };
      }
      return { status: projectsMatched.length ? 'ambiguous' : 'not_found', projectId: null, matches: projectsMatched.map(projectMatches => ({ projectId: projectMatches[0].projectId, projectName: projectMatches[0].projectName, repositories: projectMatches.map(({ repositoryId, repositoryName }) => ({ repositoryId, repositoryName })) })) };
    }
    if (name === 'list_markdowns') return this.markdowns(a.projectId, a.targetKind, a.targetId, a.after, a.limit);
    if (name === 'list_task_diffs') {
      // A listagem não carrega o patch (até 100 KB por item); use get_task_diff para o conteúdo de um diff.
      const result = await page(TaskDiff, { projectId: a.projectId, taskId: a.taskId });
      return { ...result, items: result.items.map(({ patch, ...diff }: any) => ({ ...diff, hasPatch: typeof patch === 'string' && patch.length > 0 })) };
    }
    if (name === 'get_task_diff') {
      const diff = await TaskDiff.findOne({ _id: a.id, projectId: a.projectId, taskId: a.taskId }).lean(); requireThat(diff, 'Task diff not found', 404); return diff;
    }
    if (name === 'list_markdown_revisions') {
      const doc = await MarkdownDocument.findOne({ _id: a.id, projectId: a.projectId }).lean(); requireThat(doc, 'Markdown not found', 404);
      const rows = await MarkdownRevision.find({ documentId: a.id, ...(a.after ? { revision: { $lt: a.after } } : {}) }).sort({ revision: -1 }).limit(a.limit + 1).lean(); const more = rows.length > a.limit; if (more) rows.pop();
      return { items: rows.map(({ content, ...revision }: any) => revision), next: more ? rows.at(-1)!.revision : null };
    }
    if (name === 'get_markdown') {
      const doc = await MarkdownDocument.findOne({ _id: a.id, projectId: a.projectId }).lean(); requireThat(doc, 'Markdown not found', 404);
      const revision = await MarkdownRevision.findOne({ documentId: a.id, revision: a.revision ?? doc.revision }).lean(); requireThat(revision, 'Markdown revision not found', 404);
      const lines = revision.content!.split('\n'); const start = a.line - 1; const selected: string[] = []; let size = 0;
      for (const line of lines.slice(start, start + a.limit)) { const next = Buffer.byteLength((selected.length ? '\n' : '') + line, 'utf8'); if (selected.length && size + next > 32 * 1024) break; selected.push(line); size += next; }
      const nextLine = start + selected.length < lines.length ? start + selected.length + 1 : null;
      return { document: this.markdownMeta(doc), revision: ({ ...revision, content: undefined }), line: a.line, content: selected.join('\n'), nextLine };
    }
    if (name === 'get_record') {
      requireThat(a.kind !== 'project' || a.id === a.projectId, 'Project mismatch', 404);
      const record = await models[a.kind].findOne({ _id: a.id, ...(a.kind === 'project' ? {} : { projectId: a.projectId }) }).lean();
      requireThat(record, 'Record not found', 404);
      if (a.kind === 'project') return projectDto(record);
      return record;
    }
    if (name === 'list_executions') return page(Execution, { projectId: a.projectId, taskId: a.taskId });
    if (name === 'get_history') {
      const filter = { projectId: a.projectId, ...(a.entityId ? { entityId: a.entityId } : {}) };
      const startedAt = Date.now();
      try {
        const result = await pageByDate(Event, filter, a.after, a.limit, 'at', false);
        logger.debug('mcp page query completed', { collection: Event.collection.collectionName, rows: result.items.length, durationMs: Date.now() - startedAt });
        return result;
      } catch (error) {
        if (error instanceof PageCursorError) throw new DomainError(error.message, 400);
        throw error;
      }
    }
    if (name === 'get_summary') {
      if (a.featureId) requireThat(await Feature.exists({ _id: a.featureId, projectId: a.projectId }), 'Feature not found', 404);
      const counts = Object.fromEntries(states.map(s => [s, 0]));
      const match = { projectId: a.projectId, ...(a.featureId ? { featureId: a.featureId } : {}) };
      const rows = await Task.aggregate([{ $match: match }, { $group: { _id: '$status', count: { $sum: 1 } } }]);
      for (const row of rows) counts[row._id] = row.count;
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      const remaining = total - counts.concluida - counts.cancelada;
      const typeRows = await Task.aggregate([{ $match: match }, { $group: { _id: { $ifNull: ['$type', 'feature'] }, count: { $sum: 1 } } }]);
      return { counts, typeCounts: Object.fromEntries(typeRows.map((row: any) => [row._id, row.count])), blocked: counts.bloqueada, remaining, completed: total > 0 && counts.concluida > 0 && remaining === 0 };
    }
    if (name === 'get_project_area_summary') {
      if (a.featureId) requireThat(await Feature.exists({ _id: a.featureId, projectId: a.projectId }), 'Feature not found', 404);
      const project = await Project.findById(a.projectId).lean();
      const tasks = await Task.find({ projectId: a.projectId, archived: false, ...(a.featureId ? { featureId: a.featureId } : {}) }).sort({ area: 1, status: 1, priority: 1, _id: 1 }).lean();
      const label: Record<string, string> = { backend: 'Backend', frontend: 'Frontend', outro: 'Outro' };
      const escape = (value: string) => value.replace(/[|\x0D\x0A]/g, ' ');
      const lines = [`# Resumo do projeto: ${escape(project!.name!)}`, '', `Gerado em ${new Date().toISOString()}.${a.featureId ? ` Filtrado pela feature ${a.featureId}.` : ''}`];
      const summaryAreas = [...new Set([...areasForProject(project), ...tasks.map(task => task.area).filter((area): area is string => !!area)])];
      for (const area of summaryAreas) {
        const rows = tasks.filter(t => t.area === area); lines.push('', `## ${escape(label[area] ?? area)}`, '');
        for (const group of [['Concluídas', rows.filter(t => t.status === 'concluida')], ['Pendentes', rows.filter(t => t.status === 'pendente')], ['Outros estados', rows.filter(t => !['concluida', 'pendente'].includes(t.status!))]] as const) {
          lines.push(`### ${group[0]} (${group[1].length})`);
          if (!group[1].length) lines.push('- Nenhuma.');
          else for (const task of group[1]) lines.push(`- [${task.status}] [${task.type ?? 'feature'}] ${escape(task.name!)}`);
          lines.push('');
        }
      }
      return { markdown: lines.join('\n').trimEnd() + '\n', generatedAt: new Date().toISOString(), taskCount: tasks.length };
    }
    const taskMessages = await TaskMessage.find({ projectId: a.projectId, $or: [{ taskId: a.taskId }, { relatedTaskId: a.taskId }] }).select('_id taskId relatedTaskId author type message references createdAt conversationId replyTo').sort({ createdAt: -1, _id: -1 }).limit(10).lean();
    const task = await Task.findOne({ _id: a.taskId, projectId: a.projectId }).lean();
    requireThat(task, 'Task not found', 404);
    const projectRecord = await Project.findById(a.projectId).select('_id version name description instructions').lean();
    requireThat(projectRecord, 'Project not found', 404);
    const repositoryRecord = await Project.findOne({ _id: a.projectId, 'repositories.id': task.repositoryId }).select({ 'repositories.$': 1 }).lean();
    const repository = repositoryRecord?.repositories?.[0] ?? null;
    const project = projectRecord;
    const feature = task.featureId ? await Feature.findById(task.featureId).select('_id version name objective context acceptance responsible').lean() : null;
    const dependencies = task.dependencies?.length ? await Task.find({ _id: { $in: task.dependencies }, projectId: a.projectId }).select('_id name status area type executionId').lean() : [];
    const executionIds = dependencies.flatMap(d => d.executionId ? [d.executionId] : []);
    const results = executionIds.length ? await Execution.find({ _id: { $in: executionIds } }).select('_id status result.summary result.evidence').lean() : [];
    const [taskMarkdowns, featureMarkdowns] = await Promise.all([this.markdowns(a.projectId, 'task', task._id!, undefined, 10), task.featureId ? this.markdowns(a.projectId, 'feature', task.featureId, undefined, 10) : Promise.resolve({ items: [], next: null })]);
    if (name === 'get_task_markdown_summary') {
      const escape = (value: string) => value.replace(/[\x0D\x0A]/g, ' ').replace(/#/g, '\\#');
      const escapeInline = (value: string) => value.replace(/[\x0D\x0A]+/g, ' ').slice(0, 500).replace(/[\\`*_{}\[\]()#+.!|>~-]/g, '\\$&');
      const date = (value?: Date | null) => value ? new Date(value).toISOString() : 'Não informado';
      const conversations = await Conversation.find({ projectId: a.projectId, taskId: a.taskId, status: { $ne: 'deleted' } })
        .select('_id title status createdAt updatedAt lastMessageAt').sort({ lastMessageAt: -1, createdAt: -1, _id: -1 }).limit(10).lean();
      const recentConversationMessages = await Promise.all(conversations.map(conversation =>
        ConversationMessage.find({ projectId: a.projectId, conversationId: conversation._id })
          .select('_id author content createdAt').sort({ createdAt: -1, _id: -1 }).limit(3).lean()
      ));
      const lines = [`# ${escape(task.name!)}`, '', '## Identificação', '', `- **ID:** \`${task._id}\``, `- **Status:** \`${task.status}\``, `- **Área:** ${task.area}`, `- **Tipo:** ${task.type ?? 'feature'}`, `- **Prioridade:** ${task.priority}`, `- **Responsável:** ${task.responsible ?? 'Não atribuído'}`, `- **Criada em:** ${date(task.createdAt)}`, `- **Atualizada em:** ${date(task.updatedAt)}`, '', '## Projeto', '', `- **Nome:** ${escape(project!.name!)}`, `- **Descrição:** ${project!.description || '_Não informada._'}`, '', '## Feature', ''];
      if (feature) lines.push(`- **Nome:** ${escape(feature.name!)}`, `- **Responsável:** ${feature.responsible ? escape(feature.responsible) : '_Sem responsável._'}`, `- **Objetivo:** ${feature.objective || '_Não informado._'}`, `- **Contexto:** ${feature.context || '_Não informado._'}`); else lines.push('_Tarefa independente, sem feature vinculada._');
      lines.push('', '## Repositório', '');
      if (repository) lines.push(`- **Nome:** ${escape(repository.name ?? 'Não informado')}`, `- **URL:** ${repository.url}`, `- **Instruções:** ${repository.instructions || '_Não informadas._'}`); else lines.push('_Repositório não encontrado no projeto._');
      lines.push('', '## Instruções', '', task.instructions || '_Não informado._', '');
      const acceptanceTotal = task.acceptance?.length ?? 0;
      const acceptanceCompleted = task.acceptance?.reduce((count, _item, index) => count + (task.acceptanceProgress?.[index] === true ? 1 : 0), 0) ?? 0;
      lines.push('', `## Critérios de aceite <!-- acceptance-progress:${acceptanceCompleted}:${acceptanceTotal} -->`, '');
      if (task.acceptance?.length) for (const [index, item] of task.acceptance.entries()) lines.push(`- [${task.acceptanceProgress?.[index] === true ? 'x' : ' '}] ${item}`); else lines.push('_Nenhum critério informado._');
      lines.push('', `## Dependências (${dependencies.length})`, '');
      if (dependencies.length) for (const dependency of dependencies) { const execution = results.find(item => item._id === dependency.executionId); lines.push(`- **${escape(dependency.name!)}** — \`${dependency.status}\`${execution ? `; execução: \`${execution.status}\`` : ''}`); } else lines.push('_Sem dependências._');
      const executions = await Execution.find({ taskId: task._id }).sort({ startedAt: -1 }).limit(25).lean();
      lines.push('', `## Execuções (${executions.length})`, '');
      if (executions.length) for (const execution of executions) { lines.push(`- **${execution.status}** — iniciada em ${date(execution.startedAt)}`); if (execution.result?.summary) lines.push(`  - Resultado: ${execution.result.summary}`); if (execution.result?.evidence?.length) lines.push(`  - Evidências: ${execution.result.evidence.join('; ')}`); } else lines.push('_Nenhuma execução registrada._');
      lines.push('', `## Mensagens (${taskMessages.length})`, '');
      if (taskMessages.length) for (const message of taskMessages) lines.push(`- **${message.type}** por ${message.author} em ${date(message.createdAt)}: ${message.message}`); else lines.push('_Nenhuma mensagem registrada._');
      lines.push('', `## Conversas vinculadas (${conversations.length})`, '');
      if (conversations.length) for (const [index, conversation] of conversations.entries()) {
        lines.push(`### ${escape(conversation.title || 'Nova conversa')}`, '', `- **ID:** \`${conversation._id}\``, `- **Última atividade:** ${date(conversation.lastMessageAt ?? conversation.updatedAt ?? conversation.createdAt)}`);
        const messages = recentConversationMessages[index].slice().reverse();
        if (messages.length) {
          lines.push('- **Mensagens recentes:**');
          for (const message of messages) lines.push(`  - **${escapeInline(message.author ?? 'Desconhecido')}** (${date(message.createdAt)}): ${escapeInline(message.content ?? '')}`);
        } else lines.push('- _Nenhuma mensagem enviada._');
        lines.push('');
      } else lines.push('_Nenhuma conversa vinculada._');
      const documents = [...taskMarkdowns.items.map(document => ({ scope: 'tarefa', ...document })), ...featureMarkdowns.items.map(document => ({ scope: 'feature', ...document }))];
      lines.push('', `## Documentos (${documents.length})`, '');
      if (documents.length) for (const document of documents) lines.push(`- **${escape(document.name)}** (${document.scope}, revisão ${document.revision})${document.summary ? ` — ${document.summary}` : ''}`); else lines.push('_Nenhum documento vinculado._');
      return {
        markdown: lines.join('\n').trimEnd() + '\n', generatedAt: new Date().toISOString(), taskId: task._id,
        linkedConversations: conversations.map((conversation, index) => ({
          conversationId: conversation._id, title: conversation.title || 'Nova conversa',
          lastActivityAt: conversation.lastMessageAt ?? conversation.updatedAt ?? conversation.createdAt,
          messageCount: recentConversationMessages[index].length
        }))
      };
    }
    throw new DomainError('Unknown query', 404);
  }
  async admin(actor: Actor, input: unknown) {
    requireThat(actor.scope === 'human', 'Human credential required', 403);
    const a = adminSchema.parse(input);
    if (a.action === 'automation_policy' || a.action === 'automation_release' || a.action === 'automation_resolve') return this.automation.admin(actor, a);
    const projectAdminRequired = new Set<string>(['bind_repository_git', 'project_areas', 'issue_project_member', 'member', 'grant_credential_project']).has(a.action);
    const result = await this.mutate(actor, 'admin', a, async s => {
      if (a.action === 'project_areas') {
        const project = await Project.findOne({ _id: a.projectId, version: a.version, archived: false }).session(s);
        requireThat(project, 'Project version conflict or archived', 409);
        await this.ensureAreasUnused(a.projectId, areasForProject(project), a.areas, s);
        project.areas = a.areas;
        project.version! += 1;
        await project.save({ session: s });
        await this.event(s, actor, a.action, a.projectId, a.projectId, { areas: project.areas, version: project.version });
        return { projectId: a.projectId, version: project.version, areas: areasForProject(project) };
      }
      if (a.action === 'bind_repository_git') {
        const project = await Project.findOne({ _id: a.projectId, version: a.version, archived: false }).session(s);
        requireThat(project, 'Project version conflict or archived', 409);
        const repository: any = project.repositories.find(item => item.id === a.repositoryId);
        requireThat(repository, 'Unknown repository', 404);
        repository.git = { canonicalRemoteUrl: a.canonicalRemoteUrl, rootCommit: a.rootCommit.toLowerCase(), boundAt: new Date(), boundBy: actor.userId };
        project.version! += 1; await project.save({ session: s });
        await this.event(s, actor, 'bind_repository_git', a.projectId, a.projectId, { repositoryId: a.repositoryId, git: repository.git });
        return project;
      }
      if (a.action === 'set_responsible_avatar' || a.action === 'remove_responsible_avatar') {
        requireThat(actor.systemAdmin, 'System administrator required', 403);
        const userId = a.userId.trim().toLowerCase();
        if (a.action === 'set_responsible_avatar') {
          const content = decodeResponsibleAvatar(a.contentType, a.data);
          const profile = await ResponsibleProfile.findOneAndUpdate(
            { _id: userId },
            { $set: { userId, avatarContentType: a.contentType, avatarData: a.data, updatedBy: actor.userId } },
            { upsert: true, new: true, session: s, setDefaultsOnInsert: true }
          );
          await this.event(s, actor, a.action, undefined, userId, { userId, contentType: a.contentType, size: content.length });
          return { userId, updatedAt: profile?.updatedAt ?? new Date() };
        }
        const removed = await ResponsibleProfile.deleteOne({ _id: userId }).session(s);
        await this.event(s, actor, a.action, undefined, userId, { userId, removed: removed.deletedCount > 0 });
        return { userId, removed: removed.deletedCount > 0 };
      }
      if (a.action === 'issue_project_member') {
        const project = await Project.findOne({ _id: a.projectId, version: a.version, archived: false }).session(s);
        requireThat(project, 'Project version conflict or archived', 409);
        const key = memberKey(a.userId);
        const previousRole = project.members?.get(key);
        const role = previousRole === 'administrador' ? previousRole : 'colaborador';
        if (previousRole !== role) {
          project.members!.set(key, role);
          project.version! += 1;
          await project.save({ session: s });
        }
        const credentialId = randomUUID();
        await Credential.create([{ _id: credentialId, userId: a.userId, scope: 'human', hash: hash(a.token), systemAdmin: false }], { session: s });
        await this.event(s, actor, a.action, a.projectId, credentialId, { credentialId, userId: a.userId, role });
        return { credentialId, version: project.version };
      }
      if (a.action === 'grant_credential_project') {
        requireThat(actor.systemAdmin, 'System administrator required', 403);
        const project = await Project.findOne({ _id: a.projectId, version: a.version, archived: false }).session(s);
        requireThat(project, 'Project version conflict or archived', 409);
        const credential = await Credential.findOne({ _id: a.credentialId, scope: 'human', revoked: false }).select('_id userId').session(s);
        requireThat(credential?.userId, 'Active human credential not found', 404);
        const key = memberKey(credential.userId);
        const currentRole = project.members?.get(key);
        if (currentRole) {
          await this.event(s, actor, a.action, a.projectId, a.credentialId, { credentialId: a.credentialId, userId: credential.userId, role: currentRole, alreadyGranted: true, version: project.version });
          return { credentialId: a.credentialId, projectId: a.projectId, version: project.version, role: currentRole, alreadyGranted: true };
        }
        project.members!.set(key, 'colaborador');
        project.version! += 1;
        await project.save({ session: s });
        await this.event(s, actor, a.action, a.projectId, a.credentialId, { credentialId: a.credentialId, userId: credential.userId, role: 'colaborador', alreadyGranted: false, version: project.version });
        return { credentialId: a.credentialId, projectId: a.projectId, version: project.version, role: 'colaborador', alreadyGranted: false };
      }
      if (a.action === 'issue' || a.action === 'revoke') {
        requireThat(actor.systemAdmin, 'System administrator required', 403);
        let entityId: string;
        if (a.action === 'issue') {
          requireThat(!a.systemAdmin || a.scope === 'human', 'System administrator must have human scope');
          entityId = randomUUID();
          await Credential.create([{ _id: entityId, userId: a.userId, scope: a.scope, hash: hash(a.token), systemAdmin: a.systemAdmin }], { session: s });
        } else {
          entityId = a.credentialId;
          requireThat(entityId !== actor.id, 'Cannot revoke own administrative credential');
          requireThat((await Credential.updateOne({ _id: entityId }, { revoked: true }, { session: s })).matchedCount, 'Credential not found', 404);
        }
        await this.event(s, actor, a.action, undefined, entityId, { credentialId: entityId }); return { credentialId: entityId };
      }
      if (a.action === 'member') {
        const p = await Project.findById(a.projectId).session(s);
        requireThat(p!.version === a.version, 'Version conflict');
        if (a.role) p!.members!.set(memberKey(a.userId), a.role); else p!.members!.delete(memberKey(a.userId));
        requireThat([...p!.members!.values()].includes('administrador'), 'Last project administrator required');
        p!.version! += 1;
        await p!.save({ session: s }); await this.event(s, actor, a.action, a.projectId, a.projectId, a); return p;
      }
      const t = await Task.findOne({ _id: a.taskId, projectId: a.projectId, archived: false }).session(s);
      requireThat(t && t.version === a.version, 'Version conflict');
      const allowed = { approve: ['em_revisao'], changes: ['em_revisao'], unblock: ['bloqueada'], cancel: ['pendente', 'em_execucao', 'bloqueada', 'em_revisao'] };
      requireThat(allowed[a.decision].includes(t.status!), 'Invalid review transition');
      t.status = ({ approve: 'concluida', changes: 'pendente', unblock: 'pendente', cancel: 'cancelada' })[a.decision];
      if (t.executionId) await Execution.updateOne({ _id: t.executionId }, { status: a.decision, endedAt: new Date() }, { session: s });
      t.leaseUntil = undefined; t.version! += 1;
      if (['changes', 'unblock', 'cancel'].includes(a.decision)) await AutomationJob.updateMany({ taskId: t._id }, { $set: { authorizationValid: false }, $inc: { version: 1 } }, { session: s });
      await t.save({ session: s }); await this.event(s, actor, a.decision, a.projectId, a.taskId, a); return t;
    }, projectAdminRequired);
    return result;
  }
  async approveTasks(actor: Actor, input: unknown) {
    requireThat(actor.scope === 'human', 'Human credential required', 403);
    const body = approveTasksSchema.parse(input);
    const operationId = randomUUID();
    return this.mutate(actor, 'admin', { action: 'approve_tasks', operationId, ...body }, async s => {
      const tasks = await Task.find({ _id: { $in: body.taskIds }, projectId: body.projectId, archived: false }).session(s);
      requireThat(tasks.length === body.taskIds.length, 'Task not found', 404);
      requireThat(tasks.every(task => task.status === 'em_revisao'), 'Only tasks in review can be approved');
      const byId = new Map(tasks.map(task => [task._id!, task]));
      for (const taskId of body.taskIds) {
        const task = byId.get(taskId)!;
        task.status = 'concluida'; task.leaseUntil = undefined; task.version! += 1;
        if (task.executionId) await Execution.updateOne({ _id: task.executionId }, { status: 'approve', endedAt: new Date() }, { session: s });
        await task.save({ session: s });
        await this.event(s, actor, 'approve', body.projectId, taskId, { action: 'approve', operationId, projectId: body.projectId, taskId, reason: body.reason, task: plain(task) });
      }
      return { operationId, tasks: body.taskIds.map(taskId => plain(byId.get(taskId)!)) };
    }, false);
  }
  async approveActionProposal(actor: Actor, input: unknown) {
    requireThat(actor.scope === 'human', 'Human credential required', 403);
    const body = approveActionProposalSchema.parse(input);
    return this.mutate(actor, 'approve_action_proposal', body, async s => {
      const proposal = await ActionProposal.findOne({ _id: body.proposalId, projectId: body.projectId }).session(s);
      requireThat(proposal && proposal.version === body.version && proposal.status === 'pending', 'Proposal missing, already handled, or version conflict');
      const task = await Task.findOne({ _id: proposal.taskId, projectId: body.projectId, archived: false }).session(s);
      requireThat(task && task.version === proposal.expectedTaskVersion && task.status === 'pendente', 'Task version conflict or task is not pending');
      const conversation = await Conversation.findOne({ _id: proposal.conversationId, projectId: body.projectId, status: 'open' }).session(s);
      requireThat(conversation, 'Conversation not found or closed', 404);
      const policy = await AutomationPolicy.findById(body.projectId).session(s);
      const provider = proposal.provider ?? policy?.routes.find(route => route.repositoryId === task.repositoryId && route.area === task.area)?.provider;
      requireThat(policy?.enabled && provider, 'Enable automation and configure a provider route before approving execution', 409);
      requireThat(!await AutomationJob.exists({ taskId: task._id, status: { $in: ['reserved', 'running', 'waiting_human'] } }).session(s), 'Task has an active runner');

      if (proposal.taskPatch?.instructions !== undefined) task.instructions = proposal.taskPatch.instructions;
      if (proposal.taskPatch?.acceptance !== undefined) {
        task.acceptance = proposal.taskPatch.acceptance;
        task.acceptanceProgress = proposal.taskPatch.acceptance.map(() => false);
      }
      task.version! += 1;
      await task.save({ session: s });
      await AutomationJob.updateMany({ projectId: body.projectId, taskId: task._id, status: 'queued' }, { $set: { status: 'cancelled', error: 'Superseded by approved conversation proposal' }, $inc: { version: 1 } }, { session: s });
      const [job] = await AutomationJob.create([{
        _id: randomUUID(), projectId: body.projectId, taskId: task._id, repositoryId: task.repositoryId,
        provider, fingerprint: await this.automation.fingerprint(task, s), authorizedBy: actor.userId,
        status: 'queued', conversationId: conversation._id
      }], { session: s });
      proposal.status = 'approved'; proposal.approvedBy = actor.userId; proposal.approvedAt = new Date();
      proposal.approvedTaskVersion = task.version; proposal.jobId = job._id; proposal.version! += 1;
      await proposal.save({ session: s });
      conversation.taskId = task._id; conversation.version! += 1;
      await conversation.save({ session: s });
      await this.event(s, actor, 'approve_action_proposal', body.projectId, proposal._id!, {
        conversationId: conversation._id, proposalId: proposal._id, taskId: task._id, jobId: job._id,
        taskVersion: task.version, provider
      });
      return {
        proposal: { _id: proposal._id, status: proposal.status, version: proposal.version },
        task: { _id: task._id, version: task.version, status: task.status },
        job: { _id: job._id, status: job.status, provider: job.provider }
      };
    }, false, true);
  }
  async changeTaskStatus(actor: Actor, input: unknown) {
    requireThat(actor.scope === 'human', 'Human credential required', 403);
    const body = changeTaskStatusSchema.parse(input);
    const operationId = body.operationId ?? randomUUID();
    return this.mutate(actor, 'admin', { action: 'change_task_status', operationId, ...body }, async s => {
      const task = await Task.findOne({ _id: body.taskId, projectId: body.projectId, archived: false }).session(s);
      requireThat(task && task.version === body.version, 'Task version conflict or not found');
      return this.applyTaskStatus(actor, task, body, s, 'manual_status_change', operationId);
    }, false);
  }
  private async applyTaskStatus(actor: Actor, task: any, body: any, s: ClientSession, eventAction: string, operationId: string) {
    const allowed: Record<string, string[]> = {
      pendente: ['bloqueada', 'em_revisao', 'concluida', 'cancelada'],
      em_execucao: ['bloqueada'],
      bloqueada: ['pendente', 'em_revisao', 'concluida', 'cancelada'],
      em_revisao: ['pendente', 'concluida', 'cancelada'],
      concluida: ['pendente'],
      cancelada: ['pendente']
    };
    requireThat(allowed[task.status!]?.includes(body.status), 'Invalid administrative status transition');
    const previousStatus = task.status;
    task.status = body.status; task.leaseUntil = undefined; task.version! += 1;
    if (body.status === 'bloqueada') {
      // Sem execução ativa (pendente → bloqueada) o motivo fica só no evento da mudança de status.
      if (previousStatus === 'em_execucao') {
        requireThat(task.executionId, 'Active execution not found');
        const execution = await Execution.findOne({ _id: task.executionId, projectId: body.projectId, taskId: task._id }).session(s);
        requireThat(execution, 'Execution not found');
        execution.status = 'bloqueada'; execution.endedAt = new Date(); execution.impediments.push(body.reason);
        await execution.save({ session: s });
      }
    } else if (task.executionId && ['concluida', 'cancelada'].includes(body.status)) {
      await Execution.updateOne({ _id: task.executionId }, { status: body.status === 'concluida' ? 'approve' : 'cancel', endedAt: new Date() }, { session: s });
    }
    await AutomationJob.updateMany({ taskId: task._id }, { $set: { authorizationValid: false }, $inc: { version: 1 } }, { session: s });
    await task.save({ session: s });
    await this.event(s, actor, eventAction, body.projectId, body.taskId, { action: eventAction === 'manual_status_change' ? 'change_task_status' : eventAction, operationId, ...body, task: plain(task) });
    return { operationId, task: plain(task) };
  }
  async setTaskChecked(actor: Actor, input: unknown) {
    requireThat(actor.scope === 'human', 'Human credential required', 403);
    const body = setTaskCheckedSchema.parse(input);
    return this.mutate(actor, 'set_task_checked', body, async s => {
      requireThat(await Project.exists({ _id: body.projectId, archived: false }).session(s), 'Project archived or not found', 404);
      const task = await Task.findOne({ _id: body.taskId, projectId: body.projectId, archived: false }).session(s);
      requireThat(task && task.version === body.version, 'Task version conflict or not found');
      task.checked = body.checked; task.checkedBy = actor.userId; task.checkedAt = new Date(); task.version! += 1;
      await task.save({ session: s });
      await this.event(s, actor, 'set_task_checked', body.projectId, body.taskId, { operationId: body.operationId, checked: body.checked, task: plain(task) });
      return { operationId: body.operationId, task: plain(task) };
    }, false, false);
  }
  async setTaskAcceptanceCriterion(actor: Actor, input: unknown) {
    requireThat(actor.scope === 'human', 'Human credential required', 403);
    const body = setTaskAcceptanceCriterionSchema.parse(input);
    return this.mutate(actor, 'set_task_acceptance_criterion', body, async s => {
      const task: any = await Task.findOne({ _id: body.taskId, projectId: body.projectId, archived: false }).session(s);
      requireThat(task && task.version === body.version, 'Task version conflict or not found');
      const acceptance = task.acceptance ?? [];
      requireThat(body.criterionIndex < acceptance.length, 'Acceptance criterion index out of range', 400);
      const progress = Array.from({ length: acceptance.length }, (_value, index) => task.acceptanceProgress?.[index] === true);
      progress[body.criterionIndex] = body.complete;
      task.acceptanceProgress = progress;
      task.version! += 1;
      await task.save({ session: s });
      await this.event(s, actor, 'set_acceptance_criterion', body.projectId, body.taskId, { ...body, manual: true, task: plain(task) });
      return { operationId: body.operationId, task: plain(task) };
    }, false, true);
  }
  async expire() {
    const expired = await Task.find({ status: 'em_execucao', leaseUntil: { $lte: new Date() } }).select('_id').limit(100).lean();
    for (const row of expired) await mongoose.connection.transaction(async s => {
      const t = await Task.findOneAndUpdate({ _id: row._id, status: 'em_execucao', leaseUntil: { $lte: new Date() } }, { $set: { status: 'pendente' }, $unset: { leaseUntil: 1 }, $inc: { version: 1 } }, { returnDocument: 'after', session: s });
      if (!t) return;
      await Execution.updateOne({ _id: t.executionId }, { $set: { status: 'expired', endedAt: new Date() }, $push: { impediments: 'Execution lease expired; task returned to pending (only a person can block a task)' } }, { session: s });
      await this.event(s, { id: 'system', userId: 'system', scope: 'system', systemAdmin: false }, 'expired', t.projectId!, t._id!, { executionId: t.executionId, taskStatus: t.status });
    });
  }
}
