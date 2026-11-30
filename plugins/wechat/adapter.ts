import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {audit, ChannelError, errorCode} from '../../core/diagnostics.ts';
import type {Address, ChannelAdapter, ChannelHealth, ChannelIngress, InboundMessage} from '../../core/types.ts';
import type {Credentials, WeChatClient, WireMessage} from './client.ts';

export class WeChatAdapter implements ChannelAdapter {
    readonly id = 'wechat';
    readonly capabilities = {directMessage: true, groupMessage: false, text: true, push: 'context'} as const;
    private status: ChannelHealth = {status: 'stopped'};

    constructor(private readonly api: WeChatClient, private readonly credentials: Credentials, private readonly ingress: ChannelIngress, private readonly authorize?: () => Promise<void>) {}
    health(): ChannelHealth {return {...this.status};}

    async run(signal: AbortSignal): Promise<void> {
        if (this.status.status !== 'stopped') throw new ChannelError('WECHAT_ALREADY_RUNNING', '微信通道已运行。');
        let timeout = 35_000, failures = 0;
        this.status = {status: 'polling'};
        try {
            while (!signal.aborted) {
                const started = Date.now(), id = randomUUID();
                try {
                    timeout = await this.poll(timeout, signal);
                    failures = 0;
                    this.status = {status: 'polling'};
                } catch (error) {
                    if (signal.aborted) return;
                    const code = errorCode(error, 'WECHAT_UPDATE_FAILED');
                    if (code === 'WECHAT_TIMEOUT') continue;
                    audit('wechat.poll', id, started, error, code);
                    if (code === 'WECHAT_REAUTHENTICATE' || code === 'WECHAT_HTTP_401') {
                        this.status = {status: 'reauthenticate', code};
                        throw error;
                    }
                    this.status = {status: 'degraded', code};
                    await delay(Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5)), undefined, {signal}).catch(() => {});
                }
            }
        } finally {if (this.status.status !== 'reauthenticate') this.status = {status: 'stopped'};}
    }

    private async poll(timeout: number, signal: AbortSignal): Promise<number> {
        const started = Date.now(), cursor = this.ingress.cursor();
        const batch = await this.api.updates(this.credentials, cursor, signal, timeout);
        if (batch.msgs !== undefined && !Array.isArray(batch.msgs))
            throw new ChannelError('WECHAT_UPDATES_INVALID', '微信返回的消息列表无效。');
        for (const raw of batch.msgs ?? []) {
            signal.throwIfAborted();
            const message = normalize(raw, this.credentials.accountId);
            if (message) await this.ingress.receive(message, signal);
        }
        signal.throwIfAborted();
        if (typeof batch.get_updates_buf === 'string' && batch.get_updates_buf) this.ingress.checkpoint(batch.get_updates_buf);
        if (Date.now() - started < 500) await delay(500, undefined, {signal});
        return batch.longpolling_timeout_ms && Number.isFinite(batch.longpolling_timeout_ms)
            ? Math.min(65_000, Math.max(5_000, batch.longpolling_timeout_ms + 1000)) : timeout;
    }

    async send(address: Address, text: string, context: string, id: string, signal: AbortSignal) {
        await this.authorize?.();
        signal.throwIfAborted();
        const {accountId, senderId} = this.credentials;
        if (address.accountId !== accountId || address.conversationId !== senderId || address.senderId !== senderId || !context)
            throw new ChannelError('WECHAT_DELIVERY_SCOPE', '无法向未绑定的微信会话发送消息。');
        const chars = [...text], limit = 1750;
        const content = chars.length > limit ? chars.slice(0, limit).join('') + '\n内容已截断，请在 NestOS 会话查看全文。' : text;
        const result = await this.api.send(this.credentials, senderId, context, content, id, signal);
        return {id, providerId: result.message_id};
    }
}

export function normalize(raw: WireMessage, accountId: string): InboundMessage | undefined {
    if (raw?.message_type !== 1 || raw.group_id || (raw.message_state !== undefined && raw.message_state !== 2)
        || (raw.to_user_id && raw.to_user_id !== accountId)) return;
    const {from_user_id: sender, message_id: id} = raw;
    if (!sender || typeof sender !== 'string' || !id || typeof id !== 'string') return;
    const items = Array.isArray(raw.item_list) ? raw.item_list : [];
    const text = items.filter(item => item?.type === 1 && typeof item.text_item?.text === 'string')
        .map(item => item.text_item!.text).join('\n');
    const replyContext = typeof raw.context_token === 'string' ? raw.context_token : undefined;
    return {id, accountId, senderId: sender, conversationId: sender, text: text || undefined, replyContext};
}
