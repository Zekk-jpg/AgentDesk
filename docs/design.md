# AgentDesk design

AgentDesk merges two earlier prototypes: **OrgManager** (Python/Tkinter: agents edit files
directly, with snapshots for undo, file locks, local vLLM servers) and **AIChatApp**
(Electron: agents propose diffs that a human approves). This document is the plan of record.

## Decisions

| Question | Decision |
|---|---|
| Users | Single local user, no login. Team use would need a server later. |
| Agent edits | Change sets (below). Default mode **approval**; a workspace can switch to **auto**. |
| Hierarchy | Workspaces contain departments; each department is one chat with its own agents (done after phase 6, see below). In the code and the database a department is still a `conversation`. |
| Running commands | Only agents allowed to, and every command needs the user's approval (done after phase 6, see below). |

## Core idea: change sets

An agent never writes to disk directly. Its writes go to an overlay owned by its run; when it
reads a file it has changed, it sees its own version. When the run ends, the touched files form
one **change set**, shown as a diff.

- **Approval mode:** the change set is applied when the user approves it.
- **Auto mode:** it is applied as soon as the run ends.
- Either way an applied change set can be reverted as a unit.
- The hash of each file as the agent first saw it is recorded. If the file changed on disk
  before apply (by the user or another agent's change set), apply reports a conflict instead of
  overwriting.

This one mechanism replaces both AIChatApp's proposals and OrgManager's snapshots and file
locks.

## Data model

| Entity | Holds |
|---|---|
| `workspaces` | Project folder (root path), name, approval mode |
| `providers` | The workspace it belongs to, or none for a general one; kind (openai, anthropic, openai-compatible for OpenRouter/vLLM/Ollama/LM Studio), base URL, secret id, optional local start command |
| `agents` | Name, role, system prompt, provider + model, allowed tools, iteration limit. Belongs to one conversation (department) |
| `conversations` | A department inside a workspace: a chat and its agents |
| `messages` | Author (user/agent/system), markdown content, mentions, reply-to, status (streaming/complete/error) |
| `attachments` | Images attached to a message (bytes in the database) |
| `agent_runs` | One agent answering one trigger: status, iterations, error, token usage |
| `tool_calls` | Each tool call in a run: tool, arguments, result, duration |
| `change_sets`, `file_changes` | See above: per-file before/after content and base hash |
| `tasks` | Task board: title, status, assignee (agent or user) |
| `conversation_summaries` | Compacted history for long conversations |
| `audit_events` | The activity log: notable actions, append-only (see below) |
| `command_rules` | Commands allowed to run without asking, per workspace and folder |
| `workspace_rules` | Standing rules given to every agent of the workspace |
| `consultant_messages` | The chats with the consultant, with the plans it proposed |

## Main-process services

- **WorkspaceService:** sandboxed paths (nothing escapes the workspace root), file I/O,
  the change-set overlay.
- **ProviderService:** one interface for every provider: streaming, tool calling,
  cancellation. One OpenAI-compatible adapter covers OpenAI, OpenRouter, vLLM, Ollama and
  LM Studio; Anthropic gets its own.
- **AgentRuntime:** the tool-calling loop, carrying over OrgManager's lessons: an iteration
  cap that ends with "summarize what you did" instead of dropping the work, one retry on empty
  replies, parsing JSON tool calls that small models print as text, cancellation everywhere,
  and no error ever leaves a conversation hanging.
- **Orchestrator:** decides who answers (mentions), queues runs, lets agents mention each
  other with a hop limit to prevent loops.
- **ChangeSetService:** diff, apply, reject, revert, conflict detection.
- **ContextBuilder:** recent messages + conversation summary + workspace facts.
- **LocalServerManager:** starts local model servers on demand and waits for them.

IPC: request/response calls plus a **main→renderer event stream** (message deltas, run status,
change-set updates). Every IPC input is validated with zod in the main process.

## Agent tools (v1)

- Read: `list_files`, `read_file`, `search_files`
- Write (into the overlay): `write_file` (creates folders as needed), `edit_file`, `delete_file`
- Tasks: `list_tasks`, `create_task`, `update_task`
- Commands: `run_command`, only for agents that may change files and are allowed to run
  commands; every command waits for the user's approval

## UI

Three columns: workspaces and conversations on the left; the chat in the middle (markdown,
code highlighting, live agent status such as `[12/60] edit_file(...)`); a right panel with
change sets (diff view + approve/reject), tasks and agent details.

Libraries: `react-markdown` + `shiki`, TanStack Query. Diffs use a small built-in line diff
(`src/shared/diff.ts`) rather than Monaco, which is heavy and needs CSP exceptions.

The interface is in English and Turkish, chosen in Settings and kept in the renderer's
`localStorage`; until then it is Turkish on a Turkish computer and English elsewhere. Texts are
written in English where they are used (`t`, or `rich` with elements inside) and looked up in
`tr.ts`; the types refuse a text without a translation. Dates and numbers follow the language.
Only the interface is translated: errors, the activity log, notes in the chats, Git's messages
and what agents are told come from the main process in English. A few of its fixed texts (update
state, conflict reasons, what the consultant is doing) are translated where they are shown.

## Phases

Each phase ends with something that runs, with tests. Done: phases 1 to 6.

1. **Foundation and CI:** workspaces (pick a folder), conversations, human-only messages,
   three-column layout, main→renderer events; GitHub Actions running typecheck, tests and a
   build on Windows, macOS and Linux for every commit.
2. **Providers and a single agent (no tools):** provider and agent settings, mention routing,
   streamed replies, cancellation, token usage.
   - Who answers: every `@mentioned` agent (mentioning one added it to the conversation, until agents got departments); with
     no mention, the conversation's only agent. Agents don't trigger each other yet (phase 4).
   - Replies are saved as they stream; runs left unfinished by a crash are marked
     interrupted at the next start.
   - Anthropic models that support it use server-side refusal fallbacks.
3. **Tools and change sets:** the agent loop, read/write tools, diff view,
   approve/reject/revert, conflict detection.
   - Each agent has a file access level (none / read / read and change) and a step limit
     (model calls per reply, default 25). At the limit the agent is asked, without tools, to
     summarize what it did.
   - A conversation has at most one pending change set; each run starts from it and adds to
     it, so follow-up requests ("also fix X") extend the same review. Runs in a conversation
     take turns, and the pending set can't be applied or rejected while one is working.
   - A stopped or failed run's changes are still kept for review.
   - Tool inputs are validated with zod; bad input, unknown tools and sandbox violations come
     back to the model as error results. A tool call cut off at the output limit is never run;
     the agent is told so and can go on in smaller parts, twice in a reply.
     Anthropic tools use eager input streaming; replies are replayed to the API unchanged.
   - Apply checks every file's hash first and writes all files or none (temp file + rename,
     with rollback). Revert checks that the files are still as applied. Both can be forced
     after a confirmation.
4. **Multiple agents and tasks:** several agents per conversation, agent-to-agent mentions,
   task board.
   - A finished reply's `@mentions` of other agents in the conversation start them, after it
     (mentions in code don't count; agents can't pull in agents from outside the
     conversation). Limits (until departments worked together, see below): 4 hand-overs in a row and 12 agent replies per message from the
     person; when a limit stops a chain, a system note in the conversation says so.
   - Replies queued behind another show "waiting for its turn"; Stop all cancels every reply
     in the conversation, queued ones included.
   - Tasks are per workspace and numbered (#1, #2, …). Agents with tools get `list_tasks`,
     `create_task` and `update_task`, and see the open tasks in their instructions; task
     changes take effect at once (they are not file changes). Assigning a task doesn't start
     the agent; the board's Ask button sends it a message.
   - "No tools" agents get no tools at all, so models without tool calling still work.
5. **Local models and context:** starting vLLM/Ollama, conversation summaries, image
   attachments (vision).
   - An OpenAI-compatible provider can have a start command (`ollama serve`,
     `vllm serve …`). When an agent needs the provider and its base URL doesn't answer,
     AgentDesk runs the command and waits up to 5 minutes for it; agents that need the server
     meanwhile wait for the same start. Settings shows the state, the output, Start and Stop.
     Servers AgentDesk started are stopped (with their child processes) when it quits;
     servers it didn't start are never touched.
   - Context: the newest messages up to about 60,000 characters / 50 messages are sent as they
     are. Past that, the older ones are summarized with the replying agent's own model,
     keeping the newest half of the budget, so a new summary is needed only now and then;
     later summaries fold in the earlier one. The summary goes in the system prompt, shows as
     a step of the reply, and the chat says the agents see it. If summarizing fails, the older
     messages are left out instead and the reply goes on.
   - Images (PNG, JPEG, GIF, WebP; up to 4 per message, 5 MB each, type checked from the
     bytes) can be attached by picking, pasting or dropping. The 6 newest images in the
     context are sent to the model; older ones are mentioned by name. If a request with images
     fails, the error suggests a vision model.
6. **Distribution:** icons, code signing, auto-update, installers for all three systems.
   - electron-builder makes an NSIS installer (Windows, per user), `.dmg` + `.zip` (macOS,
     Apple silicon and Intel) and AppImage + `.deb` (Linux). The icon is an SVG rendered to
     PNG by a script that uses Electron itself.
   - Releases: pushing a `v*` tag builds the installers on GitHub Actions (macOS only once a
     Mac signing certificate is set up) and uploads them to a draft GitHub release; publishing the draft releases it. CI runs typecheck, tests and a
     build on all three systems for every push.
   - Updates (electron-updater, from GitHub releases): checked 10 s after start and every
     6 hours (can be turned off), downloaded in the background, installed on quit or with
     "Restart to update". Not offered for development runs or `.deb` installs, which say so.
   - Signing is configured but needs certificates: it switches on when the certificate
     secrets are set, and notarizing when the Apple API key is. Without them builds are
     unsigned.
   - Windows signing (decided after 0.1.0): unsigned installers are blocked outright where
     Smart App Control is on, so signing is required, not optional. Azure Artifact Signing
     takes individuals only from the US and Canada. The SignPath Foundation's free open-source
     program declined the project in December 2026 (not enough public visibility yet), so
     releases stay unsigned until another way is chosen. The workflow keeps its SignPath steps,
     switched off, for a later application. They follow the program's rules: signing requests come from the GitHub workflow, each release is approved by
     hand, only AgentDesk's own files are signed (`AgentDesk.exe` and the installer, not
     Electron's DLLs), and the version information is checked. After SignPath signs the
     installer, `latest.yml` and the blockmap are recomputed. Open: whether Smart App Control
     also needs the uninstaller and Electron's DLLs signed; to be tested with the first
     test-signed build.

   - Microsoft Store (after 0.6.0): a second way to get AgentDesk on Windows, because the Store
     signs the package itself. Store copies (`process.windowsStore`) don't use
     electron-updater. Their data is in the package's own `LocalState` folder, never in the
     installed copy's: Windows redirects only new files in AppData, so both copies would open
     one database with different write-ahead logs. While a Store copy has no workspaces, it
     offers to bring over the installed copy's data (`dataImport.ts`): the database, the
     encrypted keys and Electron's `Local State`, which holds the key that opens them. They are
     copied and checked, then put in place at the next start, before anything reads them; the
     installed copy is only read and must be closed. After that the two copies are separate. The package version is the app's with one
     added to the first part. Store policy 11.16 asks for a way to report AI content: "Report
     AI content" in a message's menu and under About opens a GitHub issue, with nothing of the
     user's in it. The Store accepted 0.6.0 (package 1.6.0) from an individual account on
     2026-12-25, for a private audience. Installed from the Store it runs with Smart App
     Control on, and bringing over an installed copy's data worked.

### After phase 6: departments and workspace providers

- Conversations are called departments in the UI. The code, the database and the IPC API keep
  the name `conversation`.
- An agent belongs to one department and is added, changed and removed above its chat (Settings
  no longer has an agent library). The same model can have another name, role and permissions in
  each department; names are unique within one. Deleting a department deletes its agents.
  "Copy settings from" starts a new agent from an existing one of the workspace; the two are
  independent afterwards.
- This changes phase 2's routing: only agents of the department can be mentioned, and
  mentioning no longer brings an agent in.
- A provider (with its API key) belongs to one workspace, or is general and usable in all of
  them. Workspace providers are managed in the Workspace tab or while adding an agent, general
  ones in Settings. An agent may use only its own workspace's providers and general ones; the
  main process checks this. Removing a workspace deletes its providers and their keys.
- Tasks are still per workspace, so agents of every department share the board. A name given by
  an agent means the agent of its own department, or else the only one in the workspace with
  that name. Ask sends the task to the assignee's own department and opens it.
- Migration 10 split the shared agents: one that was in several conversations became an
  independent agent in each, and runs, messages, change sets and tasks point at the right one.
  Agents that were in no conversation are kept without a department: they can only be copied
  from or deleted (Settings shows them while there are any). Existing providers became general.

### After phase 6: departments working together

- `#Department` in a message writes to another department of the workspace, the way `@name`
  asks an agent of the own one. The user and agents use it alike. The whole message is copied
  into that department's chat, marked with where it came from (`messages.from_*`), and its
  contact answers: the agent chosen for it, else its first; `#Department @name` picks another.
  The whole chat of the asking department goes along as text with every request, so the answering
  agent knows what it is about. A rule can cut that to a number of tokens, or to only the
  message. If a model refuses it as too long, the newest part
  that fits is sent, and the chat says so.
  Names match by the longest title, ignoring case (and the Turkish i's); code doesn't count.
- The answer is copied back. An agent that asked continues once, when all its answers are in;
  if it was itself asked, its own answer then goes to whoever asked it. A reply that hands on to
  a colleague passes the duty to answer along. If no answer comes (error, stopped, no agent),
  the asking chat gets a note, and the agent isn't started again when nobody answered.
  Who waits for what is kept in memory: closing the app ends it, like the replies themselves.
- A task an agent gives to another agent starts it the same way, when the giving reply is done.
  Tasks the user assigns still wait for Ask. Tasks can have a due time; agents see it, and the
  board marks overdue ones. Nothing is started just because a due time passes.
- There is no limit on hand-overs any more (phase 4 had 4 in a row and 12 replies). Instead every
  agent is told by AgentDesk where it works, who its colleagues are, the time, how
  many tokens this request and the one before took, its own speed in tokens per second, and to
  keep messages short (`workplace.ts`). Agents never get prices, balances or the workspace's
  totals, and not why another agent's reply failed (a provider's error can name the balance).
- Company rules (`workspace_rules`) are given with every reply to the agents they are for: all
  departments, or one. Only the user makes them: in the Workspace tab, or with "Make a rule" in
  the ⋯ menu of a message. A rule made from a message keeps a copy of it, and agents see both, so
  they know what the user means. What is said in a chat is not a rule (agents used to save rules
  themselves from what the user said; ordinary decisions about the work ended up as rules).
- A token limit named in a rule is enforced by AgentDesk (`shared/ruleLimit.ts` reads it from the
  Turkish or English text; the form shows what it understood before saving). If several rules
  set the same limit, the latest one that applies in the department counts. Kinds:
  - per message an agent writes: the text is cut off there. Text of earlier steps goes first,
    files don't count, and a call that goes on to twice the limit is ended. Tokens are estimated.
  - per message from the user, over all departments: a reply sums up while there is room for one
    more call, and nothing more starts. The last call can still take it slightly over.
  - of a chat that goes along to another department (0: only the message).
- `read_department` lets an agent read the latest messages of another department of the
  workspace. File changes that aren't applied yet
  can be read by other departments too: the file tools mark them as waiting for approval. They
  are never mixed into another department's view, so its changes don't build on something the
  user may still reject; changing the same file as another department gives the agent a warning.
- The sidebar marks departments that are working or wait for approval; "Stop all agents" in the
  Workspace tab stops every reply of the workspace and what would have followed.

### After phase 6: the consultant

- The consultant helps the user set up and run companies (workspaces). It is not an agent: it
  belongs to no department, does no project work, and has its own page (Consultant in the
  sidebar). Its model comes from a general provider, because a workspace's key is only for that
  workspace's work.
- One chat per workspace, and one about a company that doesn't exist yet. When a plan for a new
  company is set up, that chat goes on as the new workspace's.
- It decides nothing. `propose_plan` shows a plan as a card: departments, agents (role,
  instructions, model, access), who works with whom, rules, or changes to an existing company.
  Only the user's click sets it up (`consultant.apply` over IPC; the consultant has no tool for
  it). Before that the user can choose other models and tick suggested rules. None are ticked at
  first, and only the ticked ones become the user's own rules. A newer plan replaces the one
  before.
- The user decides how big a company is. The consultant proposes the whole team at once,
  also agents whose work starts later (an agent nobody writes to uses no tokens), with a reason
  for each, and the user accepts or declines each part: new agents, changed and
  removed agents, renamed departments. A plan can only be set up with every part accepted. With
  parts declined, "Ask for a new plan" sends the review back; the new plan shares out the
  declined work or offers another way. AgentDesk itself checks that accepted parts are still in
  it (new agents with the same provider and model) and that declined agents aren't. Parts that
  stayed the same stay accepted; the user decides again on those that changed. Decisions are kept
  with the plan, so they survive a restart.
- A plan is checked before it is shown (names, departments, providers, that each model is in
  the provider's list, rule limits); mistakes go back to the model. It is set up in one
  transaction: all of it or nothing. If the company changed meanwhile so that it no longer fits,
  it is refused.
- For a new company the folder comes from the system's folder dialog, opened by the main
  process. A folder that is already a workspace is refused. The default department General
  is only there if the plan has it.
- When a plan renames a department, "#Old name" becomes the new one in all agents' instructions.
- "Who works with whom" becomes part of the new agents' instructions; how to write to other
  departments is something AgentDesk tells every agent anyway.
- Models: `list_models` gives the ids of the workspace's own providers and the general ones, with
  what is known about each: score on a benchmark, price and context size. For each agent the
  consultant picks the benchmark that tests its kind of work, decides the score the work needs
  (`list_benchmarks` shows how tested models do), and takes the cheapest suitable model that
  reaches it. A proposed model known to score lower goes back to the consultant. The card shows
  the benchmark, both scores and the price. Only the consultant sees prices: agents still don't.
- Scores stay on their benchmark's own scale, so the user can look them up, and are never compared
  across benchmarks: Artificial Analysis (coding agents, security, languages, professional fields,
  and general intelligence for everything else) and Design Arena (websites, mobile apps, games,
  3D, charts; Elo).
- The scores don't depend on the provider. OpenRouter's list has them; for other providers
  `ModelCatalogue` reads OpenRouter's public list (no key, nothing of the user's) when the
  consultant needs it, and models are matched by name. A model that isn't found has no score, and
  the consultant says so and leaves the choice to the user.
- It sees a company's departments, agents, rules, open tasks and token use, because the user
  wants advice on them (agents still don't see totals). It does not see project files,
  what is written in the departments, or keys. It can't propose deleting departments or rules:
  deleting a department deletes its chat, so the user does that.
- Its own token use shows on each answer and isn't counted for the workspace.

### After phase 6: running commands

- An agent gets `run_command` only when it may read and change files and its "Can ask to run
  commands" setting is on (off by default).
- Every command waits in the chat for the user's decision; nothing runs without it. The card
  shows the whole command and its folder (inside the workspace). Stop while it waits ends the
  reply.
- Commands run on the real disk, so they don't see the run's unapplied changes. When there are
  some, the card offers **Apply changes and run** (the changes so far become a change set,
  which is applied first; a conflict cancels the command), **Run without them** and
  **Don't run**. Changes made after an applied set form a new change set; the reply links the
  one still waiting for review.
- After a command, the run forgets what it read of files it hasn't changed, so it reads files
  the command changed again. Changes a command makes itself are outside the change review.
- Shell: `cmd.exe` on Windows, `/bin/sh` elsewhere; no input; npm/AgentDesk variables removed
  and colours turned off. Time limit 300 s by default (the agent may ask for up to 30 min);
  at the limit, on Stop and when the app quits, the command and its child processes are
  killed.
- Output streams into the card. The last 200,000 characters (with the first part) are kept on
  the step; the model gets up to 20,000, cut in the middle.

### After phase 6: activity log

- `audit_events` records notable actions, each with who did it (the user, or AgentDesk on
  its own), a one-line summary and an optional detail (a command, a file list):
  - commands: run (with the result; marked automatic when an allowed command ran without
    asking), not allowed, not run because the changes conflicted; allowed commands added,
    changed and removed;
  - change sets: applied (by the user, automatically, or before a command; forced or not),
    rejected, reverted;
  - Git: commits made from AgentDesk (hash, message, files), pulls and pushes (with their
    commits);
  - workspaces: added, renamed, approval mode changed, removed;
  - agents: added, what they may do (file access, commands), other settings by name,
    renamed, removed;
  - providers: added, address, start command, API key saved or removed (never the key),
    removed; local servers started.
- Messages, conversations and tasks are not logged: they are visible where they are.
- Entries are never changed or removed: triggers in the database refuse it, and there is no
  API for it. They have no foreign keys and keep the workspace's name, so they outlive the
  workspace. Details are cut at 8,000 characters; command output stays on the reply's step.
- Shown in a workspace's Activity tab (its entries) and in Settings → Activity (all of them),
  newest first, 100 at a time, filtered by kind.

### After phase 6: allowed commands

- The approval card has "Always allow this exact command here, without asking". Ticked with
  Run (or Apply changes and run), it adds a rule to `command_rules`: the workspace, the folder
  and the exact command text. No prefixes or patterns: `npm test && rm -rf x` would get past
  a prefix rule. Denying never adds a rule.
- A command matching a rule runs without asking, for any agent in the workspace that can run
  commands; its card shows "allowed without asking". The rule also keeps what to do with the
  conversation's unapplied changes: apply them first or run without them, chosen when the rule
  was added with changes pending. A rule added without pending changes still asks the first
  time there are some, and learns the answer when "always allow" is ticked then.
- Rules are listed in the workspace's Workspace tab and removed there; they go with the
  workspace. Adding, changing and removing a rule and each run by a rule are in the activity
  log (runs by a rule as automatic).

### After phase 6: Git

- AgentDesk uses the installed `git` (found on the PATH), not a library: the user's own
  identity, configuration, hooks and signing apply, and nothing is added to the app. Without
  git, or outside a repository, the Changes tab says so and nothing else changes. Git runs
  with English messages, no terminal prompts and no optional locks, so reading the status
  never gets in the way of git the user runs.
- The Changes tab starts with the branch (with ahead/behind against its upstream) and the
  number of uncommitted files in the workspace folder; a workspace inside a larger repository
  sees only its own folder. The status is read again every 10 seconds while shown, when the
  window gets focus, and after change sets, commands and commits.
- Commit… lists the uncommitted files with checkboxes (all ticked) and asks for a message.
  An applied change set's card has its own Commit… with only its files and "Changes by
  @agent" as the message.
- Only the files ticked are committed: they are staged and committed by path (`git commit
  -- paths`), so whatever else the user staged stays staged and is left out. Paths are passed
  literally through a file (no wildcards, no command-line length limit). Files in a merge
  conflict can't be ticked. When git refuses (a hook, no identity), its message is shown;
  the files may then stay staged, as with git itself.
- Commits are in the activity log (category Git). Branches (switching, creating, merging)
  are left to git itself.
- Fetch, Pull and Push (shown when the repository has a remote): credentials come from the
  user's git setup (credential manager, SSH agent); AgentDesk never sees them, and git never
  waits on a terminal prompt. They may take up to 10 minutes, and one Git action at a time
  runs per workspace.
  - Fetch gets new commits without changing files; the bar then shows how far behind the
    branch is.
  - Pull fetches and then only fast-forwards (`merge --ff-only`): it never merges, rebases
    or overwrites uncommitted work. When both sides have new commits, it says so and leaves
    the merge or rebase to the user in git.
  - Push sends the branch to its upstream and never forces; a rejected push shows git's
    message. A branch without an upstream is published to the only remote (or `origin`)
    and tracks it from then on.
  - Pulls and pushes are in the activity log with their commits; fetches are not (they
    change nothing the user works with).
