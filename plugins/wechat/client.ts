import {randomBytes} from 'node:crypto';
import {ChannelError} from '../../core/diagnostics.ts';

export const WECHAT_BASE = 'https://ilinkai.weixin.qq.com';
export interface Credentials {accountId: string; senderId: string; token: string; baseUrl: string}
export interface WireMessage {
    message_id?: string;
    from_user_id?: string;
    to_user_id?: string;
    context_token?: string;
    group_id?: string;
    message_type?: number;
    message_state?: number;
    item_list?: Array<{type?: number; text_item?: {text?: string}}>;
}
export interface Updates {get_updates_buf?: string; msgs?: WireMessage[]; longpolling_timeout_ms?: number}
export interface Ticket {qrcode: string; qrcode_img_content: string}
export interface LoginStatus {
    status: string;
    redirect_host?: string;
    ilink_bot_id?: string;
    ilink_user_id?: string;
    bot_token?: string;
    baseurl?: string;
}

export function wechatOrigin(value: string): string {
    let url: URL;
    try {url = new URL(value);} catch {throw invalidHost();}
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash
        || !url.hostname.endsWith('.weixin.qq.com')) throw invalidHost();
    return url.origin;
}
function invalidHost() {return new ChannelError('WECHAT_ORIGIN_INVALID', '微信返回的服务地址不在允许范围内。');}

export class WeChatClient {
    constructor(private readonly fetcher: typeof fetch = fetch) {}

    getQr(verifyPin: boolean, signal: AbortSignal, localTokens: string[] = []) {
        const body = {local_token_list: localTokens, ...(verifyPin ? {bot_spam_business_data: Buffer.from('{"verify_pin":1}').toString('base64')} : {})};
        return this.call<Ticket>(WECHAT_BASE, 'get_bot_qrcode?bot_type=3', body, signal);
    }

    loginStatus(base: string, ticket: string, signal: AbortSignal, pin?: string) {
        const query = new URLSearchParams({qrcode: ticket});
        if (pin) query.set('verify_code', pin);
        return this.call<LoginStatus>(base, 'get_qrcode_status?' + query, undefined, signal, undefined, 35_000);
    }

    updates(saved: Credentials, cursor: string, signal: AbortSignal, timeout: number) {
        return this.call<Updates>(saved.baseUrl, 'getupdates', botBody({get_updates_buf: cursor}), signal, saved.token, timeout);
    }

    send(saved: Credentials, peer: string, context: string, text: string, id: string, signal: AbortSignal) {
        const msg = {from_user_id: '', to_user_id: peer, client_id: 'nestos-' + id, message_type: 2, message_state: 2,
            context_token: context, item_list: [{type: 1, text_item: {text}}]};
        return this.call<{message_id?: string}>(saved.baseUrl, 'sendmessage', botBody({msg}), signal, saved.token);
    }

    private async call<T>(base: string, endpoint: string, body: unknown, signal: AbortSignal, token?: string, timeout = 15_000): Promise<T> {
        const url = new URL('/ilink/bot/' + endpoint, wechatOrigin(base));
        const deadline = AbortSignal.timeout(timeout);
        try {
            const response = await this.fetcher(url, {method: body === undefined ? 'GET' : 'POST', headers: headers(body, token),
                body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error',
                signal: AbortSignal.any([signal, deadline])});
            if (!response.ok) {
                await response.body?.cancel().catch(() => {});
                throw new ChannelError('WECHAT_HTTP_' + response.status, '微信接口返回 HTTP ' + response.status + '。', response.status >= 500 || response.status === 429);
            }
            return checkResponse<T>(await boundedBody(response));
        } catch (error) {
            signal.throwIfAborted();
            if (error instanceof ChannelError) throw error;
            if (deadline.aborted) throw new ChannelError('WECHAT_TIMEOUT', '等待微信响应超时。', true);
            throw new ChannelError('WECHAT_NETWORK', '无法连接微信服务，请检查网络。', true);
        }
    }
}

function botBody(fields: object) {
    return {...fields, base_info: {channel_version: '3.0.0', bot_agent: 'NestOS/0.1.0'}};
}
function headers(body: unknown, token?: string) {
    const headers = new Headers({'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(3 << 16)});
    if (body !== undefined) {
        headers.set('Content-Type', 'application/json');
        headers.set('AuthorizationType', 'ilink_bot_token');
        headers.set('X-WECHAT-UIN', Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64'));
    }
    if (token) headers.set('Authorization', 'Bearer ' + token);
    return headers;
}

async function boundedBody(response: Response): Promise<string> {
    const reader = response.body?.getReader();
    if (!reader) return '';
    const decoder = new TextDecoder();
    let size = 0, body = '';
    try {
        for (;;) {
            const item = await reader.read();
            if (item.done) return body + decoder.decode();
            size += item.value.length;
            if (size > 4 * 1024 * 1024) {
                await reader.cancel();
                throw new ChannelError('WECHAT_BODY_LIMIT', '微信接口响应超过 4 MiB。');
            }
            body += decoder.decode(item.value, {stream: true});
        }
    } finally {reader.releaseLock();}
}

function checkResponse<T>(body: string): T {
    let data: {ret?: number; errcode?: number};
    try {
        data = JSON.parse(body, (name: string, value: unknown, context?: {source?: string}) =>
            name === 'message_id' && typeof value === 'number' && context?.source && /^\d+$/.test(context.source)
                ? context.source : value);
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    } catch {throw new ChannelError('WECHAT_INVALID_RESPONSE', '微信返回了无法识别的响应。');}
    const code = data.errcode || data.ret;
    if (code === -14) throw new ChannelError('WECHAT_REAUTHENTICATE', '微信登录已失效，请重新扫码。');
    if (typeof code === 'number' && code !== 0)
        throw new ChannelError('WECHAT_API_' + (code < 0 ? 'NEG_' : '') + Math.abs(code), '微信拒绝了请求，错误码 ' + code + '。');
    return data as T;
}
