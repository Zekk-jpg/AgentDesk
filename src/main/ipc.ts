import { app, dialog, ipcMain, shell, BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { IpcChannel, type AppInfo } from '../shared/api';
import { ProviderError } from './providers';
import type { AgentRunner } from './services/agentRunner';
import type { AgentService } from './services/agentService';
import type { AppServices } from './services/appServices';
import type { ChangeSetService } from './services/changeSetService';
import type { AuditLog } from './services/auditLog';
import type { CommandRules } from './services/commandRules';
import type { GitService } from './services/gitService';
import type { CommandService } from './services/commandService';
import { hasData, prepareImport } from './services/dataImport';
import type { ConsultantService } from './services/consultantService';
import { UserError } from './services/errors';
import type { ProviderService } from './services/providerService';
import type { TaskService } from './services/taskService';
import type { WorkspaceRules } from './services/workspaceRules';
import type { UpdateService } from './services/updateService';

export interface IpcDeps {
  dataDir: string;
  /** Another copy's data folder this copy may bring over; null if there is none to look for. */
  installedDataDir: string | null;
  services: AppServices;
  providers: ProviderService;
  agents: AgentService;
  consultant: ConsultantService;
  runner: AgentRunner;
  changeSets: ChangeSetService;
  commands: CommandService;
  audit: AuditLog;
  commandRules: CommandRules;
  git: GitService;
  tasks: TaskService;
  workspaceRules: WorkspaceRules;
  updates: UpdateService;
  /** Whether a frame URL belongs to our own renderer (not a remote or injected page). */
  isTrustedUrl(url: string): boolean;
}

const id = z.string().min(1).max(100);
const approvalMode = z.enum(['approval', 'auto']);
const providerKind = z.enum(['anthropic', 'openai', 'openai-compatible']);
const baseUrl = z.string().max(2000).nullable();
const apiKey = z.string().max(16_384);
const startCommand = z.string().max(2000).nullable();
const agentFields = z
  .object({
    name: z.string().max(100),
    description: z.string().max(2000),
    systemPrompt: z.string().max(60_000),
    providerId: id.nullable(),
    model: z.string().max(500),
    toolAccess: z.enum(['none', 'read', 'write']).optional(),
    canRunCommands: z.boolean().optional(),
    maxSteps: z.number().int().min(1).max(1000).optional()
  })
  .strict();
const forceOption = z.object({ force: z.boolean().optional() }).strict().optional();
const taskFields = z
  .object({
    title: z.string().max(1000),
    notes: z.string().max(10_000).optional(),
    status: z.enum(['todo', 'doing', 'done']).optional(),
    assignee: z
      .union([z.object({ kind: z.literal('user') }).strict(), z.object({ kind: z.literal('agent'), agentId: id }).strict()])
      .nullable()
      .optional(),
    dueAt: z.string().max(40).nullable().optional()
  })
  .strict();

/**
 * Registers a handler whose arguments are validated by `schema` (a tuple) before `fn` runs.
 * Calls from frames other than our renderer are rejected outright.
 */
function makeHandle(deps: IpcDeps) {
  return <S extends z.ZodTuple>(
    channel: IpcChannel,
    schema: S,
    fn: (args: z.infer<S>, event: IpcMainInvokeEvent) => unknown
  ): void => {
    ipcMain.handle(channel, async (event, ...raw) => {
      if (!deps.isTrustedUrl(event.senderFrame?.url ?? '')) {
        throw new Error(`Rejected IPC "${channel}" from an untrusted frame`);
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new Error(`Invalid arguments for "${channel}"`);
      try {
        return await fn(parsed.data, event);
      } catch (error) {
        // UserErrors carry a message meant for the UI; anything else is logged and generalized.
        if (error instanceof UserError || error instanceof ProviderError) throw error;
        console.error(`[ipc] ${channel} failed:`, error);
        throw new Error(error instanceof Error ? error.message : 'Unexpected error');
      }
    });
  };
}

export function registerIpc(deps: IpcDeps): void {
  const handle = makeHandle(deps);
  const { services, providers, agents, consultant, runner, changeSets, commands, audit, commandRules, git, tasks, workspaceRules } = deps;

  handle(IpcChannel.appInfo, z.tuple([]), (): AppInfo => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    versions: {
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node
    },
    dataDir: deps.dataDir
  }));
  // Only while this copy has no workspaces, so that no work in it is replaced.
  const canImport = () => deps.installedDataDir !== null && services.workspaces.list().length === 0 && hasData(deps.installedDataDir);
  handle(IpcChannel.appCanImport, z.tuple([]), canImport);
  handle(IpcChannel.appImport, z.tuple([]), () => {
    if (!deps.installedDataDir || !canImport()) throw new UserError("The installed copy's data can only be brought over while there are no workspaces here.");
    prepareImport(deps.installedDataDir, deps.dataDir);
    // The data is put in place at the start, before anything reads it.
    app.relaunch();
    app.quit();
  });

  // ---- updates ----
  handle(IpcChannel.updatesStatus, z.tuple([]), () => deps.updates.status());
  handle(IpcChannel.updatesCheck, z.tuple([]), () => deps.updates.check());
  handle(IpcChannel.updatesSetAutoCheck, z.tuple([z.boolean()]), ([on]) => deps.updates.setAutoCheck(on));
  handle(IpcChannel.updatesInstall, z.tuple([]), () => deps.updates.install());

  // ---- workspaces ----
  handle(IpcChannel.workspacesList, z.tuple([]), () => services.workspaces.list());

  // The folder path comes from the OS dialog in the main process, never from the renderer.
  const chooseFolder = async (event: IpcMainInvokeEvent, title: string): Promise<string | null> => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      title,
      properties: ['openDirectory', 'createDirectory']
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  };
  handle(IpcChannel.workspacesAddFromFolder, z.tuple([]), async (_args, event) => {
    const folder = await chooseFolder(event, 'Choose a project folder');
    return folder && services.addWorkspace(folder);
  });

  handle(
    IpcChannel.workspacesUpdate,
    z.tuple([id, z.object({ name: z.string().max(500).optional(), approvalMode: approvalMode.optional() }).strict()]),
    ([workspaceId, changes]) => services.updateWorkspace(workspaceId, changes)
  );
  handle(IpcChannel.workspacesRemove, z.tuple([id]), ([workspaceId]) => services.removeWorkspace(workspaceId));
  handle(IpcChannel.workspacesReveal, z.tuple([id]), async ([workspaceId]) => {
    const workspace = services.workspaces.get(workspaceId);
    if (!workspace) throw new UserError('Workspace not found.');
    const error = await shell.openPath(workspace.rootPath);
    if (error) throw new UserError(error);
  });

  // ---- conversations ----
  handle(IpcChannel.conversationsList, z.tuple([id]), ([workspaceId]) =>
    services.conversations.listByWorkspace(workspaceId)
  );
  handle(IpcChannel.conversationsCreate, z.tuple([id, z.string().max(500)]), ([workspaceId, title]) =>
    services.createConversation(workspaceId, title)
  );
  handle(IpcChannel.conversationsRename, z.tuple([id, z.string().max(500)]), ([conversationId, title]) =>
    services.renameConversation(conversationId, title)
  );
  handle(IpcChannel.conversationsSetContact, z.tuple([id, id.nullable()]), ([conversationId, agentId]) =>
    services.setContact(conversationId, agentId)
  );
  handle(IpcChannel.conversationsDelete, z.tuple([id]), ([conversationId]) =>
    services.deleteConversation(conversationId)
  );
  handle(IpcChannel.conversationsSummary, z.tuple([id]), ([conversationId]) => services.summary(conversationId));

  // ---- messages ----
  handle(
    IpcChannel.messagesList,
    z.tuple([id, z.object({ limit: z.number().int().min(1).max(500).optional(), beforeId: id.optional() }).strict().optional()]),
    ([conversationId, options]) => services.listMessages(conversationId, options)
  );
  const imageUpload = z
    .object({
      name: z.string().max(1000),
      // The service checks the real limit and type; this only bounds what is accepted at all.
      data: z.instanceof(Uint8Array).refine((d) => d.byteLength <= 8 * 1024 * 1024, 'Image too large')
    })
    .strict();
  handle(IpcChannel.messagesSend, z.tuple([id, z.string().max(200_000), z.array(imageUpload).max(10)]), ([conversationId, content, images]) =>
    services.sendUserMessage(conversationId, content, images)
  );
  handle(IpcChannel.messagesImage, z.tuple([id]), ([attachmentId]) => services.attachment(attachmentId));

  // ---- providers (API keys go in, never out) ----
  handle(IpcChannel.providersList, z.tuple([]), () => providers.list());
  handle(
    IpcChannel.providersCreate,
    z.tuple([
      z
        .object({
          workspaceId: id.nullable().optional(),
          kind: providerKind,
          name: z.string().max(500),
          baseUrl: baseUrl.optional(),
          apiKey: apiKey.nullable().optional(),
          startCommand: startCommand.optional()
        })
        .strict()
    ]),
    ([input]) => providers.create(input)
  );
  handle(
    IpcChannel.providersUpdate,
    z.tuple([id, z.object({ name: z.string().max(500).optional(), baseUrl: baseUrl.optional(), startCommand: startCommand.optional() }).strict()]),
    ([providerId, changes]) => providers.update(providerId, changes)
  );
  handle(IpcChannel.providersSetApiKey, z.tuple([id, apiKey.nullable()]), ([providerId, key]) =>
    providers.setApiKey(providerId, key)
  );
  handle(IpcChannel.providersRemove, z.tuple([id]), ([providerId]) => providers.remove(providerId));
  handle(IpcChannel.providersListModels, z.tuple([id]), ([providerId]) => providers.listModels(providerId));
  handle(IpcChannel.providersServers, z.tuple([]), () => providers.serverStatuses());
  handle(IpcChannel.providersStartServer, z.tuple([id]), ([providerId]) => providers.startServer(providerId));
  handle(IpcChannel.providersStopServer, z.tuple([id]), ([providerId]) => providers.stopServer(providerId));
  handle(IpcChannel.providersServerLog, z.tuple([id]), ([providerId]) => providers.serverLog(providerId));

  // ---- agents ----
  handle(IpcChannel.agentsList, z.tuple([id.nullable()]), ([workspaceId]) => agents.list(workspaceId));
  handle(IpcChannel.agentsCreate, z.tuple([id, agentFields]), ([conversationId, input]) => agents.create(conversationId, input));
  handle(IpcChannel.agentsUpdate, z.tuple([id, agentFields.partial()]), ([agentId, changes]) => agents.update(agentId, changes));
  handle(IpcChannel.agentsRemove, z.tuple([id]), ([agentId]) => agents.remove(agentId));
  handle(IpcChannel.agentsMembers, z.tuple([id]), ([conversationId]) => agents.members(conversationId));

  // ---- runs ----
  handle(IpcChannel.runsCancel, z.tuple([id]), ([runId]) => {
    runner.cancel(runId);
  });
  handle(IpcChannel.runsSteps, z.tuple([id]), ([runId]) => runner.steps(runId));
  handle(IpcChannel.runsCancelConversation, z.tuple([id]), ([conversationId]) => {
    runner.cancelConversation(conversationId);
  });

  handle(IpcChannel.runsActive, z.tuple([id]), ([workspaceId]) => runner.activeReplies(workspaceId));
  handle(IpcChannel.runsCancelWorkspace, z.tuple([id]), ([workspaceId]) => {
    runner.cancelWorkspace(workspaceId);
  });
  handle(IpcChannel.runsUsage, z.tuple([id]), ([workspaceId]) => runner.usage(workspaceId));

  // ---- consultant (only the user's click here sets up a plan) ----
  const chat = id.nullable();
  handle(IpcChannel.consultantSettings, z.tuple([]), () => consultant.settings());
  handle(IpcChannel.consultantSetSettings, z.tuple([z.object({ providerId: id, model: z.string().max(200) }).strict()]), ([settings]) =>
    consultant.setSettings(settings)
  );
  handle(IpcChannel.consultantMessages, z.tuple([chat]), ([workspaceId]) => consultant.list(workspaceId));
  handle(IpcChannel.consultantSend, z.tuple([chat, z.string().max(200_000)]), ([workspaceId, content]) => consultant.send(workspaceId, content));
  handle(IpcChannel.consultantStop, z.tuple([chat]), ([workspaceId]) => consultant.stop(workspaceId));
  handle(IpcChannel.consultantClear, z.tuple([chat]), ([workspaceId]) => consultant.clear(workspaceId));
  const planReview = z
    .object({
      parts: z.record(z.string().max(40), z.enum(['accepted', 'declined'])).refine((p) => Object.keys(p).length <= 1000),
      declinedRules: z.array(z.number().int().min(0)).max(100),
      models: z.array(z.object({ department: z.string().max(200), agent: z.string().max(100), providerId: id, model: z.string().max(200) }).strict()).max(500)
    })
    .strict();
  handle(IpcChannel.consultantReview, z.tuple([id, planReview]), ([messageId, review]) => consultant.review(messageId, review));
  handle(IpcChannel.consultantRevise, z.tuple([id]), ([messageId]) => consultant.revise(messageId));
  handle(IpcChannel.consultantApply, z.tuple([id]), async ([messageId], event) => {
    if (!consultant.needsFolder(messageId)) return consultant.apply(messageId);
    const folder = await chooseFolder(event, 'Choose the project folder of the new company');
    return folder && consultant.apply(messageId, folder);
  });

  // ---- company rules ----
  handle(IpcChannel.workspaceRulesList, z.tuple([id]), ([workspaceId]) => workspaceRules.list(workspaceId));
  handle(IpcChannel.workspaceRulesAdd, z.tuple([id, z.object({ text: z.string().max(5000), conversationId: id.nullish(), messageId: id.nullish() })]), ([workspaceId, rule]) =>
    workspaceRules.add(workspaceId, rule)
  );
  handle(IpcChannel.workspaceRulesRemove, z.tuple([id]), ([ruleId]) => workspaceRules.remove(ruleId));
  // ---- commands (only the user's decision here lets one run) ----
  handle(IpcChannel.commandsLive, z.tuple([id]), ([conversationId]) => commands.live(conversationId));
  handle(
    IpcChannel.commandsDecide,
    z.tuple([id, z.enum(['run', 'apply-and-run', 'deny']), z.object({ remember: z.boolean().optional() })]),
    ([commandId, decision, options]) => commands.decide(commandId, decision, options)
  );
  handle(IpcChannel.gitStatus, z.tuple([id]), ([workspaceId]) => git.status(workspaceId));
  handle(
    IpcChannel.gitCommit,
    z.tuple([
      id,
      z.object({
        message: z.string().max(20_000),
        paths: z.array(z.string().min(1).max(4096)).max(5000),
        changeSetId: id.optional()
      })
    ]),
    ([workspaceId, input]) => git.commit(workspaceId, input)
  );
  handle(IpcChannel.gitFetch, z.tuple([id]), ([workspaceId]) => git.fetch(workspaceId));
  handle(IpcChannel.gitPull, z.tuple([id]), ([workspaceId]) => git.pull(workspaceId));
  handle(IpcChannel.gitPush, z.tuple([id]), ([workspaceId]) => git.push(workspaceId));
  handle(IpcChannel.commandRulesList, z.tuple([id]), ([workspaceId]) => commandRules.list(workspaceId));
  handle(IpcChannel.commandRulesRemove, z.tuple([id]), ([ruleId]) => commandRules.remove(ruleId));

  // ---- activity log (read only: entries can't be changed or removed) ----
  handle(
    IpcChannel.auditList,
    z.tuple([
      z.object({
        workspaceId: id.optional(),
        category: z.enum(['commands', 'changes', 'git', 'workspaces', 'agents', 'providers']).optional(),
        beforeId: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(500).optional()
      })
    ]),
    ([query]) => audit.list(query)
  );

  // ---- tasks ----
  handle(IpcChannel.tasksList, z.tuple([id]), ([workspaceId]) => tasks.list(workspaceId));
  handle(IpcChannel.tasksCreate, z.tuple([id, taskFields]), ([workspaceId, input]) => tasks.create(workspaceId, input));
  handle(IpcChannel.tasksUpdate, z.tuple([id, taskFields.partial()]), ([taskId, changes]) => tasks.update(taskId, changes));
  handle(IpcChannel.tasksRemove, z.tuple([id]), ([taskId]) => tasks.remove(taskId));

  // ---- change sets ----
  handle(IpcChannel.changeSetsList, z.tuple([id]), ([workspaceId]) => changeSets.list(workspaceId));
  handle(IpcChannel.changeSetsGet, z.tuple([id]), ([changeSetId]) => changeSets.get(changeSetId));
  handle(IpcChannel.changeSetsApply, z.tuple([id, forceOption]), ([changeSetId, options]) => changeSets.apply(changeSetId, options));
  handle(IpcChannel.changeSetsReject, z.tuple([id]), ([changeSetId]) => changeSets.reject(changeSetId));
  handle(IpcChannel.changeSetsRevert, z.tuple([id, forceOption]), ([changeSetId, options]) => changeSets.revert(changeSetId, options));
}