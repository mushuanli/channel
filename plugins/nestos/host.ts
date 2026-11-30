import {randomUUID} from 'node:crypto';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {audit, ChannelError, errorCode, userReason} from '../../core/diagnostics.ts';
import {HostedChannelUser, type HostedChannelOptions} from './host-user.ts';
import {settingsPage} from './settings-page.ts';

export function createChannelHost(verifyPin = false) {
    const accounts = new Map<string, string>();
    const claim = (accountId: string, ownerId: string) => {
        const owner = accounts.get(accountId);
        if (owner && owner !== ownerId) throw new ChannelError('WECHAT_ACCOUNT_IN_USE', '此微信 Bot 已绑定到另一个 NestOS 用户。');
        accounts.set(accountId, ownerId);
    };
    const release = (accountId: string, ownerId: string) => {if (accounts.get(accountId) === ownerId) accounts.delete(accountId);};
    return {open(options: HostedChannelOptions) {
        const user = new HostedChannelUser(options, claim, release);
        return {start: () => user.start(), close: () => user.close(), handle: (request: IncomingMessage, response: ServerResponse) =>
            route(user, options.ownerId, verifyPin, request, response)};
    }};
}

async function route(user: HostedChannelUser, owner: string, verifyPin: boolean, request: IncomingMessage, response: ServerResponse) {
    const id = randomUUID(), started = Date.now(), url = new URL(request.url ?? '/', 'https://localhost');
    let stage = 'read';
    try {
        if (request.method === 'GET' && url.pathname === '/api/channel') return render(response, owner, url.searchParams.get('lang') === 'en');
        if (request.method === 'GET' && url.pathname === '/api/channel/status')
            return json(response, 200, await user.view(url.searchParams.get('catalog') === '1', url.searchParams.get('project') ?? undefined));
        if (request.method !== 'POST' || url.pathname !== '/api/channel') return json(response, 405, {error: {message: '方法不可用。'}});
        if (request.headers['x-nestos-user'] !== owner) return json(response, 403, {error: {message: '证书身份已变化，请重新打开设置。'}});
        const input = await readInput(request);
        if (typeof input.command !== 'string' || !['begin', 'pin', 'save', 'cancel', 'unlink'].includes(input.command))
            throw new ChannelError('CHANNEL_COMMAND_INVALID', '通道操作无效。');
        stage = input.command;
        await dispatch(user, input, verifyPin);
        audit('settings.' + stage, id, started);
        json(response, 200, {ok: true});
    } catch (error) {
        audit('settings.' + stage, id, started, error);
        json(response, error instanceof ChannelError ? 400 : 500, {error: {code: errorCode(error, 'CHANNEL_SETTINGS_FAILED'),
            message: userReason(error, '无法完成微信通道操作')}});
    }
}

function dispatch(user: HostedChannelUser, input: Record<string, unknown>, verifyPin: boolean) {
    if (input.command === 'pin') return user.pin(field(input.attempt), field(input.pin));
    if (input.command === 'cancel') return user.cancel();
    if (input.command === 'unlink') return user.unlink();
    const preferences = {projectId: field(input.projectId), agentId: field(input.agentId), controls: input.controls === true};
    return input.command === 'begin' ? user.begin(preferences, verifyPin) : user.save(preferences);
}

function field(value: unknown): string {
    if (typeof value !== 'string' || !value.length || value.length > 128)
        throw new ChannelError('CHANNEL_INPUT_INVALID', '请检查所选项目、Agent 或 PIN。');
    return value;
}

async function readInput(request: IncomingMessage): Promise<Record<string, unknown>> {
    if (request.headers['content-type'] !== 'application/json')
        throw new ChannelError('CHANNEL_INPUT_FORMAT', '设置操作须使用 JSON。');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
        const data = Buffer.from(chunk);
        size += data.length;
        if (size > 4096) throw new ChannelError('CHANNEL_INPUT_LIMIT', '设置参数过长。');
        chunks.push(data);
    }
    try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch { /* Report the same malformed input classification. */ }
    throw new ChannelError('CHANNEL_INPUT_INVALID', '无法读取设置操作。');
}

function render(response: ServerResponse, ownerId: string, english: boolean) {
    const nonce = randomUUID();
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; frame-ancestors 'self'; connect-src 'self'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`,
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff'});
    response.end(settingsPage(nonce, ownerId, english));
}
function json(response: ServerResponse, status: number, value: unknown) {
    response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
    response.end(JSON.stringify(value));
}
