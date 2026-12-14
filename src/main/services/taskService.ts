import type { Task, TaskStatus } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { AgentRepository } from '../repositories/agentRepository';
import { TaskRepository, type AssigneeRef } from '../repositories/taskRepository';
import { WorkspaceRepository } from '../repositories/workspaceRepository';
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
}

/**
 * What an agent can do with the board. Tasks are named by number and people by name
 * ("@coder", "user"), which is how models refer to them; problems throw UserError with a
 * message the model can act on.
 */
export interface AgentTaskAccess {
  list(filter: 'open' | 'all' | TaskStatus): Task[];
  create(input: { title: string; notes?: string; assignee?: string }): Task;
  update(number: number, changes: { title?: string; notes?: string; status?: TaskStatus; assignee?: string }): Task;
}

/** The workspace task board, shared by the person and the agents. */
export class TaskService {
  private readonly tasks: TaskRepository;
  private readonly agents: AgentRepository;
  private readonly workspaces: WorkspaceRepository;

  constructor(
    db: Db,
    private readonly events: EventSink
  ) {
    this.tasks = new TaskRepository(db);
    this.agents = new AgentRepository(db);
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
      assignee: this.assignee(input.assignee ?? null),
      createdBy: author.createdBy,
      conversationId: author.conversationId ?? null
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
      ...(changes.assignee !== undefined && { assignee: this.assignee(changes.assignee) })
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

  /** The board as one agent in one conversation sees it. */
  forAgent(workspaceId: string, conversationId: string, agentName: string): AgentTaskAccess {
    const byNumber = (number: number) => {
      const task = this.tasks.byNumber(workspaceId, number);
      if (!task) throw new UserError(`There is no task #${number}. Use list_tasks to see the tasks.`);
      return task;
    };
    return {
      list: (filter) =>
        this.tasks
          .list(workspaceId)
          .filter((t) => filter === 'all' || (filter === 'open' ? t.status !== 'done' : t.status === filter)),
      create: (input) =>
        this.create(
          workspaceId,
          { title: input.title, notes: input.notes, assignee: this.assigneeByName(input.assignee) },
          { createdBy: `@${agentName}`, conversationId }
        ),
      update: (number, changes) =>
        this.update(byNumber(number).id, {
          ...(changes.title !== undefined && { title: changes.title }),
          ...(changes.notes !== undefined && { notes: changes.notes }),
          ...(changes.status !== undefined && { status: changes.status }),
          ...(changes.assignee !== undefined && { assignee: this.assigneeByName(changes.assignee) })
        })
    };
  }

  /** "@coder" / "coder" → that agent; "user" → the person; "" / "none" → nobody. */
  private assigneeByName(name: string | undefined): AssigneeRef {
    const value = (name ?? '').trim().replace(/^@/, '');
    if (!value || value.toLowerCase() === 'none') return null;
    if (['user', 'human', 'person'].includes(value.toLowerCase())) return { kind: 'user' };
    const agent = this.agents.findByName(value);
    if (!agent) {
      const names = this.agents.list().map((a) => `@${a.name}`);
      throw new UserError(`There is no agent named @${value}. Assign to ${[...names, '"user"'].join(', ')} or leave it empty.`);
    }
    return { kind: 'agent', agentId: agent.id };
  }

  private assignee(ref: AssigneeRef): AssigneeRef {
    if (ref?.kind === 'agent' && !this.agents.get(ref.agentId)) throw new UserError('Agent not found.');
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

  private status(value: TaskStatus): TaskStatus {
    if (!STATUSES.includes(value)) throw new UserError('Status must be todo, doing or done.');
    return value;
  }

  private changed(workspaceId: string): void {
    this.events.emit({ type: 'tasks.changed', workspaceId });
  }
}
