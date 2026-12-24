import { useState, type FormEvent } from 'react';
import type { TaskAssigneeInput } from '../../shared/api';
import type { Agent, Task, TaskStatus, Workspace } from '../../shared/domain';
import { errorText, useAgents, useConversations, useTasks } from './data';

const COLUMNS: { status: TaskStatus; label: string }[] = [
  { status: 'doing', label: 'In progress' },
  { status: 'todo', label: 'To do' },
  { status: 'done', label: 'Done' }
];

/** Select value for an assignee: '' (nobody), 'user', or an agent id. */
const assigneeValue = (task: Task) => (!task.assignee ? '' : task.assignee.kind === 'user' ? 'user' : task.assignee.agentId);
const toAssignee = (value: string): TaskAssigneeInput =>
  value === '' ? null : value === 'user' ? { kind: 'user' } : { kind: 'agent', agentId: value };

/** ISO time ↔ the local "YYYY-MM-DDTHH:MM" a datetime-local input uses. */
const toInput = (iso: string | null) => {
  if (!iso) return '';
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const fromInput = (value: string) => (value ? new Date(value).toISOString() : null);

export function TasksPanel({
  workspace,
  conversationId,
  onOpenConversation
}: {
  workspace: Workspace;
  conversationId: string | null;
  onOpenConversation(id: string): void;
}) {
  const tasks = useTasks(workspace.id);
  const agents = useAgents(workspace.id).data ?? [];
  const departments = useConversations(workspace.id).data ?? [];
  // The department is only worth naming when there is more than one.
  const agentLabel = (agent: Agent) => {
    const department = departments.length > 1 && departments.find((d) => d.id === agent.conversationId);
    return department ? `@${agent.name} · #${department.title}` : `@${agent.name}`;
  };
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);

  const act = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    }
  };

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) return;
    if (await act(() => window.agentDesk.tasks.create(workspace.id, { title }))) setTitle('');
  };

  if (tasks.isError) return <p className="error">{errorText(tasks.error)}</p>;
  const list = tasks.data ?? [];

  return (
    <div className="tasks">
      <form className="task-add" onSubmit={add}>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="New task…" aria-label="New task title" />
        <button type="submit" className="small-btn" disabled={!title.trim()}>
          Add
        </button>
      </form>
      {error && <p className="error small">{error}</p>}
      {tasks.isSuccess && list.length === 0 && (
        <p className="muted small">
          No tasks yet. Add one here, or ask an agent to plan the work; agents with tools can create and update tasks.
        </p>
      )}
      {COLUMNS.map(({ status, label }) => {
        const group = list.filter((t) => t.status === status);
        if (group.length === 0) return null;
        const folded = status === 'done' && !showDone;
        return (
          <section key={status} className="task-group" aria-label={label}>
            <h3 className="field-label">
              {status === 'done' ? (
                <button className="link-btn" onClick={() => setShowDone(!showDone)} aria-expanded={!folded}>
                  {folded ? '▸' : '▾'} {label} ({group.length})
                </button>
              ) : (
                `${label} (${group.length})`
              )}
            </h3>
            {!folded &&
              group.map((task) => (
                <TaskItem
                  key={task.id}
                  task={task}
                  agents={agents}
                  agentLabel={agentLabel}
                  conversationId={conversationId}
                  onOpenConversation={onOpenConversation}
                  act={act}
                />
              ))}
          </section>
        );
      })}
    </div>
  );
}

function TaskItem({
  task,
  agents,
  agentLabel,
  conversationId,
  onOpenConversation,
  act
}: {
  task: Task;
  agents: Agent[];
  agentLabel(agent: Agent): string;
  conversationId: string | null;
  onOpenConversation(id: string): void;
  act(action: () => Promise<unknown>): Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);
  const [due, setDue] = useState(toInput(task.dueAt));
  const overdue = task.dueAt !== null && task.status !== 'done' && Date.parse(task.dueAt) < Date.now();
  const update = (changes: Parameters<typeof window.agentDesk.tasks.update>[1]) =>
    act(() => window.agentDesk.tasks.update(task.id, changes));

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (await update({ title, notes, dueAt: fromInput(due) })) setEditing(false);
  };

  const remove = () => {
    if (window.confirm(`Delete task #${task.number} "${task.title}"?`)) void act(() => window.agentDesk.tasks.remove(task.id));
  };

  const agent = task.assignee?.kind === 'agent' ? task.assignee : null;
  // The agent answers in its own department, so that one is opened to show the reply.
  const ask = async (department: string, name: string) => {
    const sent = await act(() =>
      window.agentDesk.messages.send(department, `@${name} please work on task #${task.number}: ${task.title}`)
    );
    if (sent && department !== conversationId) onOpenConversation(department);
  };

  if (editing) {
    return (
      <form className="task task-edit" onSubmit={save}>
        <input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Title" autoFocus />
        <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes" aria-label="Notes" />
        <label className="small">
          Due
          <input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} />
        </label>
        <div className="form-actions">
          <button type="submit" className="small-btn" disabled={!title.trim()}>
            Save
          </button>
          <button
            type="button"
            className="secondary small-btn"
            onClick={() => {
              setTitle(task.title);
              setNotes(task.notes);
              setDue(toInput(task.dueAt));
              setEditing(false);
            }}
          >
            Cancel
          </button>
        </div>
      </form>
    );
  }

  return (
    <article className={`task task-${task.status}`}>
      <div className="task-head">
        <input
          type="checkbox"
          checked={task.status === 'done'}
          aria-label={task.status === 'done' ? 'Mark as not done' : 'Mark as done'}
          onChange={(e) => void update({ status: e.target.checked ? 'done' : 'todo' })}
        />
        <span className="task-title" onDoubleClick={() => setEditing(true)} title="Double-click to edit">
          <span className="muted">#{task.number}</span> {task.title}
        </span>
      </div>
      {task.notes && <p className="muted small task-notes">{task.notes}</p>}
      <div className="task-meta">
        <select
          value={task.status}
          aria-label="Status"
          onChange={(e) => void update({ status: e.target.value as TaskStatus })}
        >
          <option value="todo">To do</option>
          <option value="doing">In progress</option>
          <option value="done">Done</option>
        </select>
        <select value={assigneeValue(task)} aria-label="Assignee" onChange={(e) => void update({ assignee: toAssignee(e.target.value) })}>
          <option value="">Unassigned</option>
          <option value="user">You</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {agentLabel(a)}
            </option>
          ))}
          {agent && !agents.some((a) => a.id === agent.agentId) && <option value={agent.agentId}>@{agent.name}</option>}
        </select>
        {agent?.conversationId && task.status !== 'done' && (
          <button className="secondary small-btn" onClick={() => void ask(agent.conversationId!, agent.name)} title={`Ask @${agent.name} in #${agent.department}`}>
            Ask
          </button>
        )}
        <span className="task-actions">
          <button className="icon-btn small" onClick={() => {
              setDue(toInput(task.dueAt));
              setEditing(true);
            }} aria-label={`Edit task #${task.number}`} title="Edit">
            ✎
          </button>
          <button className="icon-btn small" onClick={remove} aria-label={`Delete task #${task.number}`} title="Delete">
            ×
          </button>
        </span>
      </div>
      <p className="muted small task-by">
        by {task.createdBy}
        {task.dueAt && (
          <span className={overdue ? 'error' : undefined}>
            {' '}
            · {overdue ? 'overdue since' : 'due'} {new Date(task.dueAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
          </span>
        )}
      </p>
    </article>
  );
}
