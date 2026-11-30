import type {ApplicationClient} from '../../../shared/app-contracts/src/services.ts';
import {SessionCommand, type RootTargetCatalog} from '../../../backend/llm-session/src/contracts.ts';
import type {ChannelApplication, TaskControl, TaskView} from '../../core/application.ts';
import type {Turn} from '../../core/types.ts';
import {ChannelError} from '../../core/diagnostics.ts';

type Kernel = ApplicationClient['services']['kernel']['kernel'];
type Task = Awaited<ReturnType<Kernel['task']>>;

export class NestOSApplication implements ChannelApplication {
    constructor(private readonly client: ApplicationClient, private readonly endpoint?: string) {}

    sessionLink(sessionId: string) {
        return this.endpoint ? this.endpoint + '/#/workbench/' + encodeURIComponent(sessionId) : undefined;
    }

    async projects() {
        return (await this.client.services.projects.list()).map(project => ({id: project.project.id, name: project.displayName || project.name}));
    }

    async agents(projectId: string) {
        return (await this.targets(projectId)).map(entry => ({id: entry.target.id, name: entry.name}));
    }

    private async targets(projectId: string) {
        const {services, backend} = this.client;
        await services.projects.get(projectId);
        const catalog = await services.commandBus.execute<RootTargetCatalog>(SessionCommand.ListTargets);
        const agents = catalog.entries.filter(entry => entry.target.kind === 'agent' && !entry.input);
        const scopes = await backend.readAgentProjectScopes(agents.map(entry => entry.target.id));
        return agents.filter(({target}) => {
            const scope = scopes[target.id];
            return scope?.kind !== 'selected' || scope.projectIds.includes(projectId);
        });
    }

    async sessions(projectId: string) {
        const {projects, sessionRepository} = this.client.services;
        if (!sessionRepository.listSummaries) throw new ChannelError('CHANNEL_SESSION_LIST_UNAVAILABLE', '当前 NestOS 版本无法查询会话摘要。');
        const [catalog, summaries] = await Promise.all([projects.list(), sessionRepository.listSummaries()]);
        if (!catalog.some(project => project.project.id === projectId)) throw new ChannelError('CHANNEL_PROJECT_MISSING', '项目已不存在。');
        const roots = [...catalog].sort((a, b) => b.path.length - a.path.length);
        const selected = summaries.filter(item => roots.find(root => inFolder(item.folder, root.path))?.project.id === projectId);
        return selected.sort((a, b) => b.updatedAt - a.updatedAt)
            .map(item => ({id: item.id, name: item.title, createdAt: item.createdAt}));
    }

    async open(projectId: string, sessionId: string, branch?: string) {
        const {projects, sessionRepository} = this.client.services;
        const manifest = await sessionRepository.getManifest(sessionId);
        const owner = await projects.forFolder(manifest.folder);
        if (owner?.project.id !== projectId) throw new ChannelError('CHANNEL_SESSION_SCOPE', '该会话不属于当前项目。');
        const selected = branch ?? manifest.currentBranch;
        if (!Object.hasOwn(manifest.branches, selected)) throw new ChannelError('CHANNEL_BRANCH_INVALID', '会话分支不存在，请重新使用 /resume。');
        return {id: manifest.id, branch: selected, title: manifest.title, createdAt: manifest.createdAt};
    }

    async create(projectId: string, sessionId: string) {
        const {services, backend} = this.client;
        const project = await services.projects.get(projectId);
        const title = 'Channel 会话';
        const id = await backend.createSessionDraft({sessionId, title, inputText: '', source: {projectFolder: project.path}});
        return {id, branch: 'main', title};
    }

    async submit(turn: Turn, text: string) {
        const entry = (await this.targets(turn.projectId)).find(({target}) => target.id === turn.agentId);
        if (!entry) throw new ChannelError('CHANNEL_AGENT_UNAVAILABLE', '当前项目的 Agent 不可用，请重新选择已发布的 Agent。');
        if (Buffer.byteLength(text) > 64 * 1024) throw new ChannelError('CHANNEL_MESSAGE_LIMIT', '文本超过 64 KiB。');
        const {target} = entry;
        const receipt = await this.client.backend.submitSession({expectedSessionId: turn.sessionId, expectedBranch: turn.branch,
            target: {kind: target.kind, id: target.id, version: target.version}, expectedTarget: target,
            source: {kind: 'composer', text, values: {}, attachments: []},
            submission: {id: turn.id, source: {kind: 'conversation', ownerId: turn.sessionId, id: turn.id}}});
        if (receipt.operationId !== turn.id) throw new ChannelError('CHANNEL_RECEIPT_MISMATCH', 'NestOS 返回了不同的操作回执。');
        return receipt.status === 'accepted';
    }

    async result(turn: Turn) {
        const round = await this.client.backend.sessionResponse(turn.sessionId, {branch: turn.branch, operationId: turn.id});
        if (!round) return;
        return {status: round.status, text: round.text,
            terminal: ['completed', 'failed', 'cancelled', 'aborted'].includes(round.status)};
    }

    async tasks(sessionId: string) {
        const page = await this.client.backend.sessionTasks(sessionId, {limit: 25});
        return page.items.map(task => ({id: task.id, name: task.program.kind + ' · ' + task.status}));
    }

    async approvals(sessionId: string) {
        const tasks = await this.kernel().listSessionPendingInteractionTasks(sessionId);
        return tasks.filter(task => task.sessionId === sessionId).flatMap(task => controls(task)
            .filter(({control}) => control.action === 'approve').map(({label}) => ({id: task.id, name: label})));
    }

    async task(sessionId: string, taskId: string): Promise<TaskView> {
        const task = await this.kernel().task(sessionId, taskId);
        if (!task || task.sessionId !== sessionId) throw new ChannelError('CHANNEL_TASK_SCOPE', '该任务不属于当前会话。');
        return {id: task.id, name: task.program.kind, status: task.status, controls: controls(task)};
    }

    async control(sessionId: string, request: TaskControl, operationId: string) {
        const kernel = this.kernel(), task = await kernel.task(sessionId, request.taskId);
        if (!task || task.sessionId !== sessionId || !controls(task).some(({control}) => sameControl(control, request)))
            throw new ChannelError('CHANNEL_TASK_STALE', '任务状态或审批已变化，请重新查看 /status。');
        const options = {requestId: operationId, expectedEpoch: request.epoch};
        if (request.action === 'stop') return kernel.cancel(sessionId, task.id, 'Cancelled from Channel', options);
        const handle = await kernel.openTask(task.id);
        if (request.action === 'continue') {await handle.resume(options); return;}
        await handle.respond({interactionId: request.interactionId!, value: {approved: request.action === 'approve'}}, {requestId: operationId});
    }

    private kernel() {return this.client.services.kernel.kernel;}
}

function inFolder(path: string | null | undefined, base: string): boolean {
    return path === base || !!path?.startsWith(base.replace(/\/$/, '') + '/');
}
function sameControl(a: TaskControl, b: TaskControl): boolean {
    return a.taskId === b.taskId && a.action === b.action && a.epoch === b.epoch
        && a.interactionId === b.interactionId && a.revision === b.revision;
}
function controls(task: Task): TaskView['controls'] {
    if (task.exit || ['succeeded', 'failed', 'cancelled'].includes(task.status)) return [];
    const basic = {taskId: task.id, epoch: task.control?.epoch ?? 0};
    const result: TaskView['controls'] = [{label: '取消执行', control: {...basic, action: 'stop'}}];
    if (task.control?.mode === 'pause' && task.control.acknowledged)
        result.push({label: '恢复已暂停的任务', control: {...basic, action: 'continue'}});
    for (const approval of Object.values(task.interactions)) {
        if (approval.status !== 'pending' || approval.kind !== 'approval') continue;
        const info = {...basic, interactionId: approval.id, revision: approval.requestedAt};
        result.push({label: '批准 · ' + approval.prompt, control: {...info, action: 'approve'}},
            {label: '拒绝 · ' + approval.prompt, control: {...info, action: 'reject'}});
    }
    return result;
}
