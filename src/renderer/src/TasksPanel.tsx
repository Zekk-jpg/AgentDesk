import { useState, type FormEvent } from 'react';
import type { TaskAssigneeInput } from '../../shared/api';
import type { Agent, Task, TaskStatus, Workspace } from '../../shared/domain';
import { errorText, useAgents, useConversations, useTasks } from './data';
import { locale, t, type Label } from './i18n';

const COLUMNS: { status: TaskStatus; label: Label }[] = [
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
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('New task…')} aria-label={t('New task title')} />
        <button type="submit" className="small-btn" disabled={!title.trim()}>
          {t('Add')}
        </button>
      </form>
      {error && <p className="error small">{error}</p>}
      {tasks.isSuccess && list.length === 0 && (
        <p className="muted small">
          {t('No tasks yet. Add one here, or ask an agent to plan the work; agents with tools can create and update tasks.')}
        </p>
      )}
      {COLUMNS.map((column) => {
        const { status } = column;
        const label = t(column.label);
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
    if (window.confirm(t('Delete task #{number} "{title}"?', { number: task.number, title: task.title }))) void act(() => window.agentDesk.tasks.remove(task.id));
  };

  const agent = task.assignee?.kind === 'agent' ? task.assignee : null;
  // The agent answers in its own department, so that one is opened to show the reply.
  const ask = async (department: string, name: string) => {
    const sent = await act(() =>
      window.agentDesk.messages.send(department, t('@{agent} please work on task #{number}: {title}', { agent: name, number: task.number, title: task.title }))
    );
    if (sent && department !== conversationId) onOpenConversation(department);
  };

  if (editing) {
    return (
      <form className="task task-edit" onSubmit={save}>
        <input value={title} onChange={(e) => setTitle(e.target.value)} aria-label={t('Title')} autoFocus />
        <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t('Notes')} aria-label={t('Notes')} />
        <label className="small">
          {t('Due')}
          <input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} />
        </label>
        <div className="form-actions">
          <button type="submit" className="small-btn" disabled={!title.trim()}>
            {t('Save')}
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
            {t('Cancel')}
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
          aria-label={task.status === 'done' ? t('Mark as not done') : t('Mark as done')}
          onChange={(e) => void update({ status: e.target.checked ? 'done' : 'todo' })}
        />
        <span className="task-title" onDoubleClick={() => setEditing(true)} title={t('Double-click to edit')}>
          <span className="muted">#{task.number}</span> {task.title}
        </span>
      </div>
      {task.notes && <p className="muted small task-notes">{task.notes}</p>}
      <div className="task-meta">
        <select
          value={task.status}
          aria-label={t('Status')}
          onChange={(e) => void update({ status: e.target.value as TaskStatus })}
        >
          <option value="todo">{t('To do')}</option>
          <option value="doing">{t('In progress')}</option>
          <option value="done">{t('Done')}</option>
        </select>
        <select value={assigneeValue(task)} aria-label={t('Assignee')} onChange={(e) => void update({ assignee: toAssignee(e.target.value) })}>
          <option value="">{t('Unassigned')}</option>
          <option value="user">{t('You')}</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {agentLabel(a)}
            </option>
          ))}
          {agent && !agents.some((a) => a.id === agent.agentId) && <option value={agent.agentId}>@{agent.name}</option>}
        </select>
        {agent?.conversationId && task.status !== 'done' && (
          <button className="secondary small-btn" onClick={() => void ask(agent.conversationId!, agent.name)} title={t('Ask @{agent} in #{department}', { agent: agent.name, department: agent.department ?? '' })}>
            {t('Ask')}
          </button>
        )}
        <span className="task-actions">
          <button className="icon-btn small" onClick={() => {
              setDue(toInput(task.dueAt));
              setEditing(true);
            }} aria-label={t('Edit task #{number}', { number: task.number })} title={t('Edit')}>
            ✎
          </button>
          <button className="icon-btn small" onClick={remove} aria-label={t('Delete task #{number}', { number: task.number })} title={t('Delete')}>
            ×
          </button>
        </span>
      </div>
      <p className="muted small task-by">
        {t('by {name}', { name: task.createdBy === 'you' ? t('you') : task.createdBy })}
        {task.dueAt && (
          <span className={overdue ? 'error' : undefined}>
            {' '}
            ·{' '}
            {t(overdue ? 'overdue since {time}' : 'due {time}', {
              time: new Date(task.dueAt).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' })
            })}
          </span>
        )}
      </p>
    </article>
  );
}
