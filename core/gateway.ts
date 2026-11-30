import {createHash, randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {Binding, ChannelAdapter, ChannelIngress, InboundMessage, Scope, Turn} from './types.ts';
import type {ChannelApplication, NamedResource, TaskControl, TaskView} from './application.ts';
import {audit, ChannelError, userReason} from './diagnostics.ts';
import type {ChannelStore, SavedTurn} from './store.ts';

const MENU_COMMANDS = new Set(['/help', '/h', '/menu', '/start', '/?', '?', '？', '菜单', '帮助']);
const SESSION_ALIASES = new Map([['/n', '/new'], ['/l', '/list'], ['/sessions', '/list'], ['/r', '/resume']]);
const SESSION_PAGE_SIZE = 20;
const UUID_IN_TITLE = /(?<![0-9a-f])[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?![0-9a-f])/gi;
const sessionDate = new Intl.DateTimeFormat('zh-CN', {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
export const COMMAND_MENU = [
    ['/new 或 /n', '新建并切换到会话'],
    ['/list [页码] 或 /l [页码] 或 /sessions [页码]', '查看当前项目的会话'],
    ['/resume <序号或会话ID> [分支] 或 /r <序号或会话ID> [分支]', '切换会话，例如 /r 1'],
    ['/projects', '查看已授权项目'],
    ['/use <项目ID或名称>', '切换项目'],
    ['/agents', '查看当前项目可用的 Agent'],
    ['/agent <Agent ID或名称>', '切换 Agent'],
    ['/tasks', '查看当前会话任务'],
    ['/status <任务ID或回执ID>', '查看任务进度或消息结果'],
    ['/approvals', '查看当前会话待审批项'],
    ['/approve <任务ID>', '发起批准'],
    ['/reject <任务ID>', '发起拒绝'],
    ['/stop <任务ID>', '发起取消任务'],
    ['/continue <任务ID>', '发起恢复已暂停的任务'],
    ['/confirm <确认码>', '确认任务操作'],
    ['/help /h /menu /start /? ? ？ 菜单 帮助', '查看完整命令'],
] as const;
interface SessionChoices {projectId: string; ids: string[]}
type CommandReply = string | {text: string; choices: SessionChoices};
const FINAL = '回执';
interface Challenge {sessionId: string; projectId: string; branch?: string; expires: number; control: TaskControl}

export class ChannelGateway implements ChannelIngress {
    constructor(private readonly store: ChannelStore, private readonly app: ChannelApplication, private readonly scope: Scope,
        private readonly adapter: () => ChannelAdapter) {}

    cursor() {return this.store.cursor;}
    checkpoint(cursor: string) {if (cursor !== this.store.cursor) this.store.cursor = cursor;}

    private binding() {
        const binding = this.store.binding;
        if (!binding || binding.ownerId !== this.scope.ownerId || this.store.get('target') !== this.scope.target)
            throw new ChannelError('CHANNEL_BINDING_REQUIRED', '请先由管理员绑定 NestOS 账号。');
        return binding;
    }

    async receive(message: InboundMessage, signal: AbortSignal): Promise<void> {
        const binding = this.binding(), started = Date.now();
        const id = stableId(this.adapter().id, message.accountId, message.conversationId, message.senderId, message.id);
        if (!matches(binding, message)) {audit('authorize', id, started, true, 'CHANNEL_SENDER_DENIED'); return;}
        if (!message.replyContext) {audit('authorize', id, started, true, 'CHANNEL_CONTEXT_MISSING'); return;}
        const context = message.replyContext;
        try {
            if (!this.store.claim(id, context)) return;
        } catch (error) {
            audit('inbound.record', id, started, error);
            throw error;
        }
        const text = message.text?.trim() ?? '', first = !this.store.get<boolean>('menuSeen');
        const menu = MENU_COMMANDS.has(text) || first && /^(?:你好|您好|hi|hello)[！!。]?$/iu.test(text);
        const showWelcome = first && !menu && !text.startsWith('/');
        const reply = await this.reply(binding, text, id, menu, started, signal);
        const base = typeof reply === 'string' ? reply : reply.text;
        const content = showWelcome ? base + '\n\n' + actionMenu(this.scope.controls) : base;
        if (await this.send(binding, context, content, stableId(id, 'ack'), signal)) {
            if (menu || showWelcome) this.store.put('menuSeen', true);
            if (typeof reply !== 'string') this.store.put('sessionChoices', reply.choices);
        }
    }

    private async reply(binding: Binding, text: string, id: string, menu: boolean, started: number, signal: AbortSignal) {
        try {
            signal.throwIfAborted();
            const reply = menu ? await this.menu(binding) : text ? await this.dispatch(binding, text, id) : '请发送文本消息。';
            audit('dispatch', id, started);
            return reply;
        } catch (error) {
            audit('dispatch', id, started, error);
            return userReason(error, '操作结果未确认，请先查询状态');
        }
    }

    private async menu(binding: Binding) {
        let session: string | undefined;
        if (binding.sessionId && this.scope.projects.includes(binding.projectId)) {
            const started = Date.now();
            try {
                const current = await this.app.open(binding.projectId, binding.sessionId, binding.branch);
                session = sessionName(current.id, current.title, current.createdAt) + ' · ' + current.branch;
            } catch (error) {audit('menu.session', randomUUID(), started, error);}
        }
        return actionMenu(this.scope.controls, session);
    }

    private async send(binding: Binding, context: string, text: string, id: string, signal: AbortSignal): Promise<boolean> {
        const started = Date.now();
        try {await this.adapter().send(binding.address, text, context, id, signal); audit('deliver', id, started); return true;}
        catch (error) {if (!signal.aborted) audit('deliver', id, started, error); return false;}
    }

    private dispatch(binding: Binding, input: string, id: string): Promise<CommandReply> {
        if (!input.startsWith('/')) return this.submit(binding, input, id);
        const [command, ...args] = input.split(/\s+/u);
        const verb = SESSION_ALIASES.get(command) ?? command;
        if (['/projects', '/use', '/agents', '/agent'].includes(verb)) return this.route(binding, verb, args);
        if (['/list', '/resume', '/new'].includes(verb)) return this.session(binding, verb, args);
        return this.task(binding, verb, args, id);
    }

    private assertProject(projectId: string) {
        if (!this.scope.projects.includes(projectId)) throw new ChannelError('CHANNEL_PROJECT_DENIED', '当前项目未授权。请用 /projects 查看可选项目。');
    }

    private async route(binding: Binding, verb: string, args: string[]): Promise<string> {
        if (verb === '/projects' || verb === '/use') {
            const projects = (await this.app.projects()).filter(project => this.scope.projects.includes(project.id));
            if (verb === '/projects') return formatList(projects);
            const project = select(projects, args.join(' '), '项目');
            if (project.id !== binding.projectId) {
                this.store.put('sessionChoices', null);
                this.store.binding = {...binding, projectId: project.id, sessionId: undefined, branch: undefined};
            }
            return '当前项目：' + project.name;
        }
        this.assertProject(binding.projectId);
        const agents = await this.agents(binding.projectId);
        if (verb === '/agents') return formatList(agents);
        const agent = select(agents, args.join(' '), 'Agent');
        this.store.binding = {...binding, agentId: agent.id};
        return '当前 Agent：' + agent.name;
    }

    private async agents(projectId: string) {
        return (await this.app.agents(projectId)).filter(agent => this.scope.agents.includes(agent.id));
    }

    private async session(binding: Binding, verb: string, args: string[]): Promise<CommandReply> {
        this.assertProject(binding.projectId);
        if (verb === '/list') return this.listSessions(binding, args);
        if (verb === '/new') {
            const next = await this.app.create(binding.projectId, randomUUID());
            this.store.binding = {...binding, sessionId: next.id, branch: next.branch};
            return '已创建会话 ' + sessionName(next.id, next.title, next.createdAt) + ' · ' + next.branch + this.sessionLinkLine(next.id);
        }
        if (!args[0] || args.length > 2) throw new ChannelError('CHANNEL_SESSION_REQUIRED', '使用 /list 查看会话，再发 /resume 序号 [分支]。');
        const next = await this.app.open(binding.projectId, this.sessionId(binding.projectId, args[0]), args[1]);
        this.store.binding = {...binding, sessionId: next.id, branch: next.branch};
        return '已切换到会话 ' + sessionName(next.id, next.title, next.createdAt) + ' · ' + next.branch + this.sessionLinkLine(next.id);
    }

    private async listSessions(binding: Binding, args: string[]) {
        const page = args.length ? Number(args[0]) : 1;
        if (args.length > 1 || !Number.isSafeInteger(page) || page < 1 || page > 100_000)
            throw new ChannelError('CHANNEL_SESSION_PAGE_INVALID', '使用 /list 或 /list 页码。');
        const all = await this.app.sessions(binding.projectId), start = (page - 1) * SESSION_PAGE_SIZE;
        const items = all.slice(start, start + SESSION_PAGE_SIZE);
        this.store.put('sessionChoices', null);
        if (!items.length) return page === 1 ? '当前项目还没有会话。发送 /new 创建一个。' : '此页没有会话。发送 /list 返回第一页。';
        const lines = items.map((item, index) => (index + 1) + '. ' + sessionName(item.id, item.name, item.createdAt)
            + (item.id === binding.sessionId ? '（当前）' : ''));
        const text = ['会话列表 · 第 ' + page + ' 页', ...lines, '发送 /r 序号（例如 /r 1）或 /resume 序号切换，序号以最近一次列表为准。',
            ...(all.length > start + items.length ? ['下一页 /list ' + (page + 1)] : [])].join('\n');
        return {text, choices: {projectId: binding.projectId, ids: items.map(item => item.id)}};
    }

    private sessionId(projectId: string, selector: string) {
        if (!/^\d+$/.test(selector)) return selector;
        const choices = this.store.get<SessionChoices>('sessionChoices');
        const selected = choices?.projectId === projectId && choices.ids[Number(selector) - 1];
        if (!selected) throw new ChannelError('CHANNEL_SESSION_INDEX_INVALID', '请先发送 /list，然后用列表里的序号切换会话。');
        return selected;
    }

    private async submit(binding: Binding, text: string, id: string): Promise<string> {
        this.assertProject(binding.projectId);
        if (!this.scope.agents.includes(binding.agentId)) throw new ChannelError('CHANNEL_AGENT_DENIED', '请使用 /agents 和 /agent 选择已授权的 Agent。');
        if (this.store.pending(this.scope.projects).length >= 32)
            throw new ChannelError('CHANNEL_TURN_LIMIT', '当前项目待回复过多，请等待现有任务完成。');
        const next = binding.sessionId ? await this.app.open(binding.projectId, binding.sessionId, binding.branch)
            : await this.app.create(binding.projectId, randomUUID());
        this.store.binding = {...binding, sessionId: next.id, branch: next.branch};
        const turn = {id, projectId: binding.projectId, agentId: binding.agentId, sessionId: next.id, branch: next.branch};
        this.store.begin(turn);
        const started = Date.now();
        try {
            if (!await this.app.submit(turn, text)) return '提交未确认。' + FINAL + ' ' + id + '，用 /status 查询。';
        } catch (error) {
            audit('submit', id, started, error);
            return userReason(error, '提交未确认') + '。' + FINAL + ' ' + id + '，用 /status 查询。';
        }
        this.store.accepted(id);
        return '已受理。' + FINAL + ' ' + id;
    }

    private async task(binding: Binding, verb: string, args: string[], id: string): Promise<string> {
        this.assertProject(binding.projectId);
        if (verb === '/status' && args[0]) {
            const saved = this.store.turn(args[0]);
            if (saved?.projectId === binding.projectId && this.scope.agents.includes(saved.agentId)) return this.turnStatus(saved);
        }
        const commands = ['/tasks', '/approvals', '/status', '/stop', '/continue', '/approve', '/reject', '/confirm'];
        if (!commands.includes(verb)) return '未知命令，请发送 /help、/h 或 ? 查看操作菜单。';
        if (!binding.sessionId) throw new ChannelError('CHANNEL_SESSION_REQUIRED', '请先用 /list 查看会话，再用 /resume 序号切换，或用 /new 创建会话。');
        const {id: sessionId} = await this.app.open(binding.projectId, binding.sessionId, binding.branch);
        if (verb === '/tasks') return formatList(await this.app.tasks(sessionId));
        if (verb === '/approvals') return formatList(await this.app.approvals(sessionId));
        if (!args[0] || args.length !== 1) throw new ChannelError('CHANNEL_TASK_ARGUMENT', '请提供一个任务 ID 或确认码。');
        if (verb === '/status') return showTask(await this.app.task(sessionId, args[0]), this.scope.controls) + this.sessionLinkLine(sessionId);
        if (!this.scope.controls) throw new ChannelError('CHANNEL_CONTROLS_DISABLED', '任务控制未获管理员授权。');
        if (verb === '/confirm') return this.confirm(binding, sessionId, args[0], id);
        return this.challenge(binding, sessionId, args[0], verb.slice(1));
    }

    private async challenge(binding: Binding, sessionId: string, taskId: string, action: string) {
        const task = await this.app.task(sessionId, taskId);
        const options = task.controls.filter(entry => entry.control.action === action);
        if (options.length !== 1) throw new ChannelError('CHANNEL_CONTROL_UNAVAILABLE',
            options.length ? '有多条待审批请求，请在电脑端逐条处理。' + this.sessionLinkLine(sessionId) : '该任务当前不支持此操作，请查看 /status。');
        const {label, control} = options[0], code = randomUUID().slice(0, 13);
        this.store.put('confirmation', {code, data: {sessionId, projectId: binding.projectId, branch: binding.branch,
            expires: Date.now() + 120_000, control}} satisfies {code: string; data: Challenge});
        return label + '\n任务 ' + taskId + '\n两分钟内发送 /confirm ' + code;
    }

    private async confirm(binding: Binding, sessionId: string, code: string, operationId: string) {
        const saved = this.store.get<{code: string; data: Challenge}>('confirmation');
        const data = saved?.data;
        if (!data || saved.code !== code || data.expires < Date.now() || data.projectId !== binding.projectId
            || data.sessionId !== sessionId || data.branch !== binding.branch)
            throw new ChannelError('CHANNEL_CONFIRMATION_STALE', '确认码已过期、被替换或属于其他会话，请重新发起操作。');
        this.store.put('confirmation', null);
        await this.app.control(sessionId, data.control, operationId);
        return '控制请求已受理，请用 /status ' + data.control.taskId + ' 查询实际状态。';
    }

    private sessionLinkLine(sessionId: string) {
        const link = this.app.sessionLink?.(sessionId);
        return link ? '\n' + link : '';
    }

    private async turnStatus(turn: Turn) {
        await this.app.open(turn.projectId, turn.sessionId, turn.branch);
        const result = await this.app.result(turn);
        const saved = this.store.turn(turn.id);
        return result ? [result.status, result.text].filter(Boolean).join('\n') : saved?.state === 'accepted' ? '已受理，等待执行记录。' : '提交结果仍未确认。';
    }

    async watch(signal: AbortSignal) {
        while (!signal.aborted) {
            try {await this.refresh(signal);}
            catch (error) {if (!signal.aborted) audit('observe', 'channel', Date.now(), error);}
            await delay(8000, undefined, {signal}).catch(() => {});
        }
    }

    private async refresh(signal: AbortSignal) {
        const binding = this.binding();
        if (!this.store.get<string>('context')) return;
        await this.deliverQueued(binding, signal);
        for (const turn of this.store.pending(this.scope.projects)) {
            if (signal.aborted) return;
            if (!this.scope.agents.includes(turn.agentId)) continue;
            const started = Date.now();
            try {await this.observe(turn, binding, signal);}
            catch (error) {if (!signal.aborted) audit('observe', turn.id, started, error);}
        }
    }

    private async deliverQueued(binding: Binding, signal: AbortSignal) {
        const ids = this.store.notifications(8);
        if (!ids.length || signal.aborted) return;
        const projects = new Set((await this.app.projects()).map(project => project.id));
        for (const id of ids) {
            const context = this.store.get<string>('context');
            if (!context || signal.aborted) return;
            const entry = this.store.notification(id);
            if (!entry) continue;
            if (!this.scope.projects.includes(entry.notice.projectId) || !projects.has(entry.notice.projectId)) {
                this.store.notificationState(id, 'rejected');
                audit('notification.scope', stableId(id), Date.now(), true, 'CHANNEL_PROJECT_DENIED');
                continue;
            }
            this.store.notificationState(id, 'unconfirmed');
            if (await this.send(binding, context, entry.notice.text, stableId('notification', id), signal))
                this.store.notificationState(id, 'delivered');
        }
    }

    private async observe(turn: SavedTurn, binding: Binding, signal: AbortSignal) {
        await this.app.open(turn.projectId, turn.sessionId, turn.branch);
        const result = await this.app.result(turn);
        if (!result) return;
        if (turn.state === 'unknown') this.store.accepted(turn.id);
        if (!result.terminal && result.status !== 'waiting') return;
        const context = this.store.get<string>('context');
        if (!context || turn.notice === result.status || signal.aborted) return;
        this.store.notice(turn.id, result.status);
        if (result.terminal) this.store.complete(turn.id);
        const status = result.status === 'waiting' ? '等待交互。请用 /approvals 查看审批，或在 NestOS 中回答交互请求。' : '执行状态：' + result.status;
        const reply = [status, FINAL + ' ' + turn.id, this.app.sessionLink?.(turn.sessionId), result.terminal ? result.text : undefined].filter(Boolean).join('\n');
        await this.send(binding, context, reply, stableId(turn.id, result.status), signal);
    }
}

function actionMenu(controls: boolean, session?: string) {
    return ['NestOS 操作菜单', session ? '当前会话：' + shortTitle(session) : '当前尚无可用会话，发送消息或 /new 即可开始。',
        '', ...COMMAND_MENU.map(([command, summary]) => command + '  ' + summary), '',
        controls ? '任务操作需要确认。' : '审批、停止和恢复可在 NestOS 网页设置中开启。',
        '直接发送文字即可与 Agent 对话。'].join('\n');
}

function shortTitle(value: string) {
    return [...value.replace(/\s+/g, ' ').trim()].slice(0, 42).join('');
}

function sessionName(id: string, value?: string, createdAt?: number) {
    const title = typeof value === 'string' ? value.trim() : '';
    const display = title.toLowerCase() === id.toLowerCase() ? '' : title.replace(UUID_IN_TITLE, '')
        .replace(/\(\s*\)|（\s*）|\[\s*\]/g, '').replace(/^[\s·:_：-]+|[\s·:_：-]+$/g, '');
    if (display) return shortTitle(display);
    return createdAt && Number.isFinite(new Date(createdAt).getTime()) ? '未命名会话 · ' + sessionDate.format(createdAt) : '未命名会话';
}

function matches(binding: Binding, msg: InboundMessage) {
    return binding.address.accountId === msg.accountId && binding.address.conversationId === msg.conversationId
        && binding.address.senderId === msg.senderId;
}

function select(items: NamedResource[], query: string, label: string) {
    const exact = items.find(item => item.id === query);
    if (exact) return exact;
    const names = items.filter(item => item.name === query);
    if (names.length === 1) return names[0];
    throw new ChannelError('CHANNEL_SELECTION_INVALID', '请用列表中可用的' + label + ' ID。');
}

function formatList(items: NamedResource[]) {
    return items.slice(0, 25).map(item => item.id + ' · ' + item.name).join('\n') || '没有可用项。';
}

function showTask(task: TaskView, controls: boolean) {
    return [task.id + ' · ' + task.name + ' · ' + task.status, ...(controls ? task.controls : []).map(entry => entry.label + ' /' + entry.control.action + ' ' + task.id)].join('\n');
}

function stableId(...parts: string[]): string {
    const hash = createHash('sha256').update(JSON.stringify(parts)).digest();
    hash[6] = (hash[6] & 15) | 80;
    hash[8] = (hash[8] & 63) | 128;
    const hex = hash.subarray(0, 16).toString('hex');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
