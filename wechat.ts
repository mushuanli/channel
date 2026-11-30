import {Buffer} from 'node:buffer';
import terminalQr from 'qrcode-terminal';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {config, type Config} from './config.ts';
import {ChannelGateway} from './core/gateway.ts';
import {ChannelStore} from './core/store.ts';
import {audit, ChannelError, userReason} from './core/diagnostics.ts';
import {WeChatClient, type Credentials} from './plugins/wechat/client.ts';
import {WeChatAdapter} from './plugins/wechat/adapter.ts';
import {login} from './plugins/wechat/login.ts';
import {connectNestOS} from './plugins/nestos/connect.ts';

const stop = new AbortController();
const abort = () => stop.abort();
process.once('SIGTERM', abort);
process.once('SIGINT', abort);
try {await main(process.argv.slice(2));}
catch (error) {
    if (!stop.signal.aborted) {
        audit('runtime', 'channel', Date.now(), error);
        console.error(userReason(error, 'Channel 运行失败，请核对配置和日志'));
        process.exitCode = 1;
    }
} finally {
    process.removeListener('SIGTERM', abort);
    process.removeListener('SIGINT', abort);
}

async function main([command, file, ...extra]: string[]) {
    if (command === '--help' || !command) {
        console.log([
            'wechat <login|run|check|paired> CONFIG',
            'wechat notify CONFIG ID PROJECT < 正文文件',
            'wechat notification-status CONFIG ID',
        ].join('\n'));
        return;
    }
    if (!file || !['login', 'run', 'check', 'paired', 'notify', 'notification-status'].includes(command))
        throw new ChannelError('CHANNEL_USAGE', '请参阅 --help 并提供配置文件。');
    const cfg = await config(file);
    if (command === 'notify' || command === 'notification-status') return notification(command, cfg, extra);
    if (extra.length) throw new ChannelError('CHANNEL_USAGE', '此命令仅接受配置文件。');
    if (command === 'check' || command === 'paired') return check(cfg, command);
    const store = new ChannelStore(cfg.stateDir, cfg.key);
    try {
        const credential = store.get<Credentials>('wechat');
        const binding = store.binding;
        if ((credential || binding) && (!credential || !binding || binding.ownerId !== cfg.scope.ownerId || store.get('target') !== cfg.scope.target))
            throw new ChannelError('CHANNEL_BINDING_CONFLICT', '此状态目录绑定了其他 NestOS 身份或地址，请使用独立目录。');
        if (command === 'run' && !credential) throw new ChannelError('CHANNEL_LOGIN_REQUIRED', '请先运行 login 绑定本人微信。');
        const host = await connectNestOS(cfg.scope.target, cfg.scope.ownerId, cfg.identity, stop.signal);
        try {
            if (command === 'login') await pair(cfg, store, host, credential);
            else await run(cfg, store, host, credential!);
        } finally {await host.close();}
    } finally {store.close();}
}

async function check(cfg: Config, command: 'check' | 'paired') {
    const paired = hasPairing(cfg);
    if (command === 'paired') {
        if (!paired) {
            console.log('微信账号尚未配对。');
            process.exitCode = 1;
        }
        return;
    }
    const started = Date.now();
    const host = await connectNestOS(cfg.scope.target, cfg.scope.ownerId, cfg.identity, stop.signal);
    try {
        const agents = await host.app.agents(cfg.projectId);
        if (!agents.some(agent => agent.id === cfg.agentId))
            throw new ChannelError('CHANNEL_AGENT_UNAVAILABLE', '默认 Agent 未发布或未授权到默认项目。');
        audit('check.nestos', 'channel', started);
        console.log(JSON.stringify({nestos: 'ready', paired}));
    } finally {await host.close();}
}

function hasPairing(cfg: Config) {
    if (!existsSync(join(cfg.stateDir, 'channel.sqlite'))) return false;
    const store = new ChannelStore(cfg.stateDir, cfg.key, 'reader');
    try {
        const credentials = store.get<Credentials>('wechat'), binding = store.binding;
        return !!credentials && binding?.ownerId === cfg.scope.ownerId && store.get('target') === cfg.scope.target
            && credentials.accountId === binding.address.accountId && credentials.senderId === binding.address.senderId;
    } finally {store.close();}
}

async function notification(command: string, cfg: Config, [id, projectId, ...extra]: string[]) {
    if (!id || !/^[\w.-]{1,96}$/.test(id) || extra.length || (command === 'notify') !== Boolean(projectId))
        throw new ChannelError('CHANNEL_USAGE', 'notify 需要通知 ID 和项目 ID，并从标准输入读取正文。notification-status 需要通知 ID。');
    const store = new ChannelStore(cfg.stateDir, cfg.key, 'producer');
    const started = Date.now();
    try {
        if (store.binding?.ownerId !== cfg.scope.ownerId || store.get('target') !== cfg.scope.target)
            throw new ChannelError('CHANNEL_BINDING_REQUIRED', '请在同一配置下先完成微信绑定。');
        if (command === 'notification-status') {
            const record = store.notification(id);
            if (!record || !cfg.scope.projects.includes(record.notice.projectId))
                throw new ChannelError('CHANNEL_NOTICE_MISSING', '找不到已授权的通知回执。');
            console.log(record.state);
            return;
        }
        if (!cfg.scope.projects.includes(projectId)) throw new ChannelError('CHANNEL_PROJECT_DENIED', '通知项目未授权。');
        const state = store.enqueue({id, projectId, text: await noticeText()});
        audit('notification.enqueue', id, started);
        console.log(state);
    } catch (error) {audit('notification.' + command, id, started, error); throw error;}
    finally {store.close();}
}

async function noticeText() {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
        const data = Buffer.from(chunk);
        bytes += data.length;
        if (bytes > 64 * 1024) throw new ChannelError('CHANNEL_NOTICE_LIMIT', '通知超过 64 KiB。');
        chunks.push(data);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (!text) throw new ChannelError('CHANNEL_NOTICE_EMPTY', '请输入通知正文。');
    return text;
}

async function pair(cfg: Config, store: ChannelStore, host: Awaited<ReturnType<typeof connectNestOS>>, existing?: Credentials) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new ChannelError('CHANNEL_LOGIN_TTY', '请在交互式终端扫码登录。');
    const agents = await host.app.agents(cfg.projectId);
    if (!agents.some(agent => agent.id === cfg.agentId)) throw new ChannelError('CHANNEL_AGENT_UNAVAILABLE', '默认 Agent 未发布或未授权到默认项目。');
    const input = createInterface({input: process.stdin, output: process.stdout, terminal: true});
    try {
        const credentials = await login(new WeChatClient(), {showQr: url => {
            console.log('请使用本人的个人微信扫码。');
            terminalQr.generate(url, {small: true});
        }, askPin: signal => input.question('输入手机微信显示的 PIN：', {signal})}, cfg.verifyPin, stop.signal, existing);
        if (existing && (existing.accountId !== credentials.accountId || existing.senderId !== credentials.senderId))
            throw new ChannelError('CHANNEL_BINDING_CONFLICT', '扫码账号与原绑定不同，请使用独立状态目录。');
        const {accountId, senderId} = credentials;
        store.pair(credentials, cfg.scope.target, store.binding ?? {ownerId: cfg.scope.ownerId,
            address: {accountId, senderId, conversationId: senderId}, projectId: cfg.projectId, agentId: cfg.agentId});
        console.log('绑定完成。请启动 run，再从微信发送 /help。');
    } finally {input.close();}
}

async function run(cfg: Config, store: ChannelStore, host: Awaited<ReturnType<typeof connectNestOS>>, credential: Credentials) {
    const controller = new AbortController();
    const signal = AbortSignal.any([stop.signal, controller.signal, host.lost]);
    const gateway = new ChannelGateway(store, host.app, cfg.scope, () => adapter);
    const adapter: WeChatAdapter = new WeChatAdapter(new WeChatClient(), credential, gateway);
    const observer = gateway.watch(signal);
    audit('start', 'channel', Date.now());
    try {await adapter.run(signal);}
    finally {controller.abort(); await observer; audit('stop', 'channel', Date.now());}
    if (host.lost.aborted && !stop.signal.aborted)
        throw new ChannelError('NESTOS_VIEW_EXPIRED', 'NestOS 连接失效，请检查证书身份或重启通道。');
}
