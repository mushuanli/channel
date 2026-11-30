import {readFile, lstat} from 'node:fs/promises';
import {isAbsolute, resolve, dirname} from 'node:path';
import type {Scope} from './core/types.ts';
import {ChannelError} from './core/diagnostics.ts';

export interface Config {
    scope: Scope;
    stateDir: string;
    key: Buffer;
    identity: {clientCert: string; clientKey: string; caCert: string};
    projectId: string;
    agentId: string;
    verifyPin: boolean;
}

export async function config(file: string): Promise<Config> {
    const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>, base = dirname(resolve(file));
    const ownerId = field(raw.ownerId), target = endpoint(field(raw.endpoint));
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(ownerId)) throw invalid();
    const projects = ids(raw.projects), agents = ids(raw.agents);
    const projectId = field(raw.projectId), agentId = field(raw.agentId);
    if (!projects.includes(projectId) || !agents.includes(agentId)) throw invalid();
    const stateDir = field(raw.stateDir), keyFile = resolve(base, field(raw.stateKeyFile));
    if (!isAbsolute(stateDir)) throw invalid();
    const identity = {clientCert: resolve(base, field(raw.clientCert)), clientKey: resolve(base, field(raw.clientKey)), caCert: resolve(base, field(raw.caCert))};
    const scope = {ownerId, target, projects, agents, controls: raw.controls === true};
    return {scope, stateDir, key: await loadKey(keyFile), projectId, agentId, identity, verifyPin: raw.verifyPin === true};
}

function endpoint(value: string) {
    let url: URL;
    try {url = new URL(value);} catch {throw invalid();}
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw invalid();
    return url.origin;
}
function ids(value: unknown): string[] {
    if (!Array.isArray(value) || !value.length || !value.every(item => typeof item === 'string' && item.length > 0)) throw invalid();
    return [...new Set(value)];
}
function field(value: unknown): string {
    if (typeof value !== 'string' || !value.trim()) throw invalid();
    return value;
}
function invalid() {return new ChannelError('CHANNEL_CONFIG_INVALID', '请核对 HTTPS 地址、NestOS 用户、证书、本地目录及项目和 Agent 授权。');}
async function loadKey(file: string) {
    const info = await lstat(file);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077))
        throw new ChannelError('CHANNEL_KEY_PERMISSIONS', '密钥须由当前用户所有，权限为 0600。');
    const value = (await readFile(file, 'utf8')).trim();
    if (!/^[a-f\d]{64}$/i.test(value)) throw new ChannelError('CHANNEL_KEY_INVALID', '密钥须为 64 位十六进制字符。');
    return Buffer.from(value, 'hex');
}
