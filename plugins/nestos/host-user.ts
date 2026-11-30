import {randomBytes, randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {lstat, mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {ApplicationClient} from '../../../shared/app-contracts/src/services.ts';
import {ChannelStore} from '../../core/store.ts';
import {ChannelGateway} from '../../core/gateway.ts';
import {audit, ChannelError, userReason} from '../../core/diagnostics.ts';
import type {Scope} from '../../core/types.ts';
import {WeChatClient, type Credentials} from '../wechat/client.ts';
import {WeChatAdapter} from '../wechat/adapter.ts';
import {BrowserPairing} from './browser-pairing.ts';
import {NestOSApplication} from './application.ts';

export interface HostedChannelOptions {
    ownerId: string;
    directory: string;
    siteOrigin?: string;
    openApplication(): Promise<ApplicationClient & {close(): Promise<void>}>;
    authorized(): Promise<boolean>;
}
interface Preferences {projectId: string; agentId: string; controls: boolean}
type Claim = (accountId: string, ownerId: string) => void;
const TARGET = 'nestos-httpd';

export class HostedChannelUser {
    private store?: ChannelStore;
    private application?: Promise<{app: NestOSApplication; close(): Promise<void>}>;
    private pairing?: BrowserPairing;
    private active?: {stop: AbortController; finished: Promise<void>};
    private failure?: string;
    private closed = false;
    private tail: Promise<void> = Promise.resolve();

    constructor(private readonly options: HostedChannelOptions, private readonly claim: Claim,
        private readonly release: Claim, private readonly client = new WeChatClient()) {}

    start() {
        if (!existsSync(join(this.options.directory, 'state', 'channel.sqlite'))) return Promise.resolve();
        return this.serial(async () => {
            const store = await this.storage();
            await this.run(store);
        }).catch(error => {
            this.failure = userReason(error, '微信通道恢复失败');
            audit('host.restore', randomUUID(), Date.now(), error);
        });
    }

    async view(catalog: boolean, projectId?: string) {
        const binding = this.store?.binding;
        const prefs = this.store?.get<Preferences>('preferences');
        const status = {bound: !!binding, running: !!this.active, failure: this.failure, preferences: prefs,
            pairing: await this.pairing?.view()};
        if (!catalog) return status;
        const app = await this.app();
        const projects = await app.projects();
        const selected = projectId || prefs?.projectId || projects[0]?.id;
        const agents = selected && projects.some(project => project.id === selected) ? await app.agents(selected) : [];
        return {...status, projects, selected, agents};
    }

    begin(preferences: Preferences, verifyPin: boolean) {
        return this.serial(async () => {
            const store = await this.storage();
            await this.validate(preferences);
            await this.pairing?.cancel();
            const previous = store.get<Credentials>('wechat');
            this.pairing = new BrowserPairing(this.client, verifyPin, credentials =>
                this.confirm(store, credentials, preferences, previous));
        });
    }

    pin(id: string, value: string) {
        if (!this.pairing || this.pairing.id !== id) throw new ChannelError('WECHAT_LOGIN_STALE', '扫码会话已失效，请重新获取二维码。');
        this.pairing.submit(value);
    }

    save(preferences: Preferences) {
        return this.serial(async () => {
            const store = await this.storage(), current = store.binding;
            if (!current) throw new ChannelError('CHANNEL_BINDING_REQUIRED', '请先绑定微信。');
            await this.validate(preferences);
            await this.pairing?.cancel();
            this.pairing = undefined;
            await this.stopAdapter();
            store.updatePreferences({...current, projectId: preferences.projectId, agentId: preferences.agentId,
                ...(current.projectId === preferences.projectId ? {} : {sessionId: undefined, branch: undefined})}, preferences);
            await this.run(store);
        });
    }

    cancel() {
        return this.serial(async () => {await this.pairing?.cancel(); this.pairing = undefined;});
    }

    unlink() {
        return this.serial(async () => {
            await this.pairing?.cancel();
            this.pairing = undefined;
            await this.stopAdapter();
            const accountId = this.store?.binding?.address.accountId;
            this.store?.unlink();
            if (accountId) this.release(accountId, this.options.ownerId);
            this.failure = undefined;
        });
    }

    async close() {
        this.closed = true;
        await this.tail;
        await this.pairing?.cancel();
        await this.stopAdapter();
        const accountId = this.store?.binding?.address.accountId;
        if (accountId) this.release(accountId, this.options.ownerId);
        try {await (await this.application)?.close();} finally {this.store?.close();}
    }

    private async confirm(store: ChannelStore, credentials: Credentials, preferences: Preferences, previous?: Credentials) {
        if (this.closed || !await this.options.authorized()) throw new ChannelError('CHANNEL_OWNER_REVOKED', 'NestOS 用户授权已撤销。');
        if (previous && (previous.accountId !== credentials.accountId || previous.senderId !== credentials.senderId))
            throw new ChannelError('CHANNEL_BINDING_CONFLICT', '请使用原微信扫码。更换账号前请先解除旧绑定。');
        const {accountId, senderId} = credentials;
        const current = store.binding;
        await this.stopAdapter();
        this.claim(accountId, this.options.ownerId);
        try {
            store.pair(credentials, TARGET, {ownerId: this.options.ownerId, address: {accountId, senderId, conversationId: senderId},
                projectId: preferences.projectId, agentId: preferences.agentId,
                ...(current?.projectId === preferences.projectId ? {sessionId: current.sessionId, branch: current.branch} : {})}, preferences);
        } catch (error) {if (!current) this.release(accountId, this.options.ownerId); throw error;}
        await this.run(store);
    }

    private async run(store: ChannelStore) {
        if (this.closed || this.active || !await this.options.authorized()) return;
        const credentials = store.get<Credentials>('wechat'), preferences = store.get<Preferences>('preferences');
        if (!credentials || !preferences) return;
        this.claim(credentials.accountId, this.options.ownerId);
        const scope: Scope = {ownerId: this.options.ownerId, target: TARGET, controls: preferences.controls,
            projects: [preferences.projectId], agents: [preferences.agentId]};
        const app = await this.app(), stop = new AbortController(), signal = stop.signal;
        const gateway = new ChannelGateway(store, app, scope, () => adapter);
        const authorize = () => this.requireAuthorized();
        const adapter: WeChatAdapter = new WeChatAdapter(this.client, credentials, {
            cursor: () => gateway.cursor(), checkpoint: cursor => gateway.checkpoint(cursor),
            receive: async (message, requestSignal) => {await authorize(); await gateway.receive(message, requestSignal);}
        }, authorize);
        this.failure = undefined;
        const observer = gateway.watch(signal);
        const finished = adapter.run(signal).catch(error => {this.failure = userReason(error, '微信通道运行失败');})
            .finally(async () => {stop.abort(); await observer; this.active = undefined;});
        this.active = {stop, finished};
    }

    private async stopAdapter() {
        const active = this.active;
        active?.stop.abort();
        await active?.finished;
    }

    private async requireAuthorized() {
        if (!await this.options.authorized()) {
            this.active?.stop.abort();
            this.failure = 'NestOS 用户授权已撤销。';
            throw new ChannelError('CHANNEL_OWNER_REVOKED', this.failure);
        }
    }

    private async validate(value: Preferences) {
        const app = await this.app();
        const agents = await app.agents(value.projectId);
        if (!agents.some(agent => agent.id === value.agentId))
            throw new ChannelError('CHANNEL_AGENT_UNAVAILABLE', '所选项目或 Agent 不可用。');
    }

    private app() {
        this.application ??= this.options.openApplication().then(client =>
            ({app: new NestOSApplication(client, this.options.siteOrigin), close: () => client.close()})).catch(error => {
            this.application = undefined;
            throw error;
        });
        return this.application.then(value => value.app);
    }

    private async storage() {
        if (this.store) return this.store;
        const {directory} = this.options, key = join(directory, 'state.key');
        await mkdir(directory, {recursive: true, mode: 0o700});
        const folder = await lstat(directory);
        if (!folder.isDirectory() || (folder.mode & 0o077) || folder.uid !== process.getuid?.())
            throw new ChannelError('CHANNEL_STATE_PERMISSIONS', 'Channel 私有目录权限应为 0700。');
        try {await writeFile(key, randomBytes(32), {mode: 0o600, flag: 'wx'});}
        catch (error) {if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;}
        const info = await lstat(key);
        if (!info.isFile() || (info.mode & 0o077) || info.uid !== process.getuid?.())
            throw new ChannelError('CHANNEL_KEY_PERMISSIONS', 'Channel 密钥权限应为 0600。');
        return this.store = new ChannelStore(join(directory, 'state'), await readFile(key));
    }

    private serial(action: () => Promise<void>) {
        if (this.closed) return Promise.reject(new ChannelError('CHANNEL_CLOSING', 'NestOS 正在停止通道。'));
        const operation = this.tail.then(action);
        this.tail = operation.catch(() => {});
        return operation;
    }
}
