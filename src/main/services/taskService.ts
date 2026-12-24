import type { Agent, Task, TaskStatus } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { AgentRepository } from '../repositories/agentRepository';
import { ConversationRepository } from '../repositories/conversationRepository';
import { TaskRepository, type AssigneeRef } from '../repositories/taskRepository';
import { WorkspaceRepository } from '../repositories/workspaceRepository';
import { sameTitle } from './addresses';
import { parseLocal } from './clock';
import { UserError } from './errors';
import type { EventSink } from './events';

const MAX_TITLE = 200;
const MAX_NOTES = 5000;
const STATUSES: TaskStatus[] = ['todo', 'doing', 'done'];

export interface TaskInput {
  title: string;
  notes?: string;
  status?: TaskStatus;
  assignee?: AssigneeRef;
  /** When it should be finished (ISO-8601), or null. */
  dueAt?: string | null;
}

/**
 * What an agent can do with the board. Tasks are named by number and people by name
 * ("@coder", "user"), which is how models refer to them; problems throw UserError with a
 * message the model can act on.
 */
export interface AgentTaskAccess {
  /** The conversation the agent works in. */
  conversationId: string;
  list(filter: 'open' | 'all' | TaskStatus): Task[];
  /** `due` is local time, "YYYY-MM-DD HH:MM"; "" for none. */
  create(input: { title: string; notes?: string; assignee?: string; due?: string }): Task;
  update(number: number, changes: { title?: string; notes?: string; status?: TaskStatus; assignee?: string; due?: string }): Task;
}

/** The workspace task board, shared by the person and the agents. */
export class TaskService {
  private readonly tasks: TaskRepository;
  private readonly agents: AgentRepository;
  private readonly conversations: ConversationRepository;
  private readonly workspaces: WorkspaceRepository;

  constructor(
    db: Db,
    private readonly events: EventSink
  ) {
    this.tasks = new TaskRepository(db);
    this.agents = new AgentRepository(db);
    this.conversations = new ConversationRepository(db);
    this.workspaces = new WorkspaceRepository(db);
  }

  list(workspaceId: string): Task[] {
    return this.tasks.list(workspaceId);
  }

  create(workspaceId: string, input: TaskInput, author: { createdBy: string; conversationId?: string | null } = { createdBy: 'you' }): Task {
    if (!this.workspaces.get(workspaceId)) throw new UserError('Workspace not found.');
    const task = this.tasks.create({
      workspaceId,
      title: this.title(input.title),
      notes: this.notes(input.notes ?? ''),
      status: this.status(input.status ?? 'todo'),
      assignee: this.assignee(workspaceId, input.assignee ?? null),
      createdBy: author.createdBy,
      conversationId: author.conversationId ?? null,
      dueAt: this.dueAt(input.dueAt ?? null)
    });
    this.changed(workspaceId);
    return task;
  }

  update(id: string, changes: Partial<TaskInput>): Task {
    const existing = this.tasks.get(id);
    if (!existing) throw new UserError('Task not found.');
    const task = this.tasks.update(id, {
      ...(changes.title !== undefined && { title: this.title(changes.title) }),
      ...(changes.notes !== undefined && { notes: this.notes(changes.notes) }),
      ...(changes.status !== undefined && { status: this.status(changes.status) }),
      ...(changes.assignee !== undefined && { assignee: this.assignee(existing.workspaceId, changes.assignee) }),
      ...(changes.dueAt !== undefined && { dueAt: this.dueAt(changes.dueAt) })
    });
    this.changed(existing.workspaceId);
    return task;
  }

  remove(id: string): void {
    const existing = this.tasks.get(id);
    if (!existing) return;
    this.tasks.delete(id);
    this.changed(existing.workspaceId);
  }

  /** Open tasks (to do, then in progress) for an agent's instructions. */
  openTasks(workspaceId: string): Task[] {
    return this.tasks.list(workspaceId).filter((t) => t.status !== 'done');
  }

  /**
   * The board as one agent in one conversation sees it. `onAssigned` hears of each task it
   * gives to another agent.
   */
  forAgent(
    workspaceId: string,
    conversationId: string,
    agent: Pick<Agent, 'id' | 'name'>,
    onAssigned: (task: Task) => void = () => {}
  ): AgentTaskAccess {
    const agentOf = (task: Task) => (task.assignee?.kind === 'agent' ? task.assignee.agentId : null);
    const announce = (task: Task, before: string | null) => {
      const now = agentOf(task);
      if (now && now !== agent.id && now !== before && task.status !== 'done') onAssigned(task);
      return task;
    };
    const byNumber = (number: number) => {
      const task = this.tasks.byNumber(workspaceId, number);
      if (!task) throw new UserError(`There is no task #${number}. Use list_tasks to see the tasks.`);
      return task;
    };
    const due = (value: string | undefined) => {
      if (!value?.trim() || value.trim().toLowerCase() === 'none') return null;
      const date = parseLocal(value);
      if (!date) throw new UserError(`"${value}" is not a time. Write it as YYYY-MM-DD HH:MM.`);
      return date.toISOString();
    };
    const assigneeByName = (name: string | undefined) => this.assigneeByName(workspaceId, conversationId, name);
    return {
      conversationId,
      list: (filter) =>
        this.tasks
          .list(workspaceId)
          .filter((t) => filter === 'all' || (filter === 'open' ? t.status !== 'done' : t.status === filter)),
      create: (input) =>
        announce(
          this.create(
            workspaceId,
            { title: input.title, notes: input.notes, assignee: assigneeByName(input.assignee), dueAt: due(input.due) },
            { createdBy: `@${agent.name}`, conversationId }
          ),
          null
        ),
      update: (number, changes) => {
        const before = byNumber(number);
        const task = this.update(before.id, {
          ...(changes.title !== undefined && { title: changes.title }),
          ...(changes.notes !== undefined && { notes: changes.notes }),
          ...(changes.status !== undefined && { status: changes.status }),
          ...(changes.assignee !== undefined && { assignee: assigneeByName(changes.assignee) }),
          ...(changes.due !== undefined && { dueAt: due(changes.due) })
        });
        return announce(task, agentOf(before));
      }
    };
  }

  /**
   * "@coder" / "coder" → that agent of the conversation, or else of the workspace if only one
   * has the name; "#Backend @coder" → that department's agent; "user" → the person; "" / "none" → nobody.
   */
  private assigneeByName(workspaceId: string, conversationId: string, name: string | undefined): AssigneeRef {
    const inDepartment = /^#(.+?)\s*@([A-Za-z][A-Za-z0-9_-]*)$/.exec((name ?? '').trim());
    if (inDepartment) {
      const [, title, agentName] = inDepartment;
      const department = this.conversations.listByWorkspace(workspaceId).find((c) => sameTitle(c.title, title!));
      if (!department) throw new UserError(`There is no department #${title}.`);
      const agent = this.agents.findByName(department.id, agentName!);
      if (!agent) throw new UserError(`There is no agent named @${agentName} in #${department.title}.`);
      return { kind: 'agent', agentId: agent.id };
    }
    const value = (name ?? '').trim().replace(/^@/, '');
    if (!value || value.toLowerCase() === 'none') return null;
    if (['user', 'human', 'person'].includes(value.toLowerCase())) return { kind: 'user' };
    const everyone = this.agents.listByWorkspace(workspaceId);
    const named = everyone.filter((a) => a.name.toLowerCase() === value.toLowerCase());
    const agent = named.find((a) => a.conversationId === conversationId) ?? (named.length === 1 ? named[0] : undefined);
    if (!agent && named.length > 1) {
      throw new UserError(`Several departments have an agent named @${value}, but not this one. Name the department too: "#Department @${value}".`);
    }
    if (!agent) {
      const names = [...new Set(everyone.map((a) => `@${a.name}`))];
      throw new UserError(`There is no agent named @${value}. Assign to ${[...names, '"user"'].join(', ')} or leave it empty.`);
    }
    return { kind: 'agent', agentId: agent.id };
  }

  private assignee(workspaceId: string, ref: AssigneeRef): AssigneeRef {
    if (ref?.kind === 'agent') {
      const conversationId = this.agents.get(ref.agentId)?.conversationId;
      const conversation = conversationId ? this.conversations.get(conversationId) : null;
      if (conversation?.workspaceId !== workspaceId) throw new UserError('Agent not found in this workspace.');
    }
    return ref;
  }

  private title(value: string): string {
    const title = value.trim().replace(/\s+/g, ' ');
    if (!title) throw new UserError('A task needs a title.');
    if (title.length > MAX_TITLE) throw new UserError(`The title is too long (max ${MAX_TITLE} characters).`);
    return title;
  }

  private notes(value: string): string {
    if (value.length > MAX_NOTES) throw new UserError(`The notes are too long (max ${MAX_NOTES} characters).`);
    return value.trim();
  }

  private dueAt(value: string | null): string | null {
    if (value === null) return null;
    const time = Date.parse(value);
    if (Number.isNaN(time)) throw new UserError('That is not a valid date and time.');
    return new Date(time).toISOString();
  }

  private status(value: TaskStatus): TaskStatus {
    if (!STATUSES.includes(value)) throw new UserError('Status must be todo, doing or done.');
    return value;
  }

  private changed(workspaceId: string): void {
    this.events.emit({ type: 'tasks.changed', workspaceId });
  }
}
