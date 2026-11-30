import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {audit, ChannelError} from '../../core/diagnostics.ts';
import {type Credentials, type LoginStatus, WECHAT_BASE, type WeChatClient, wechatOrigin} from './client.ts';

export interface LoginUI {
    showQr(url: string): void;
    askPin(signal: AbortSignal): Promise<string>;
}
export async function login(client: WeChatClient, ui: LoginUI, verifyPin: boolean, stop: AbortSignal, previous?: Credentials): Promise<Credentials> {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(300_000)]), operationId = randomUUID(), started = Date.now();
    try {
        for (let attempt = 0; attempt < 3; attempt++) {
            const ticket = await client.getQr(verifyPin, signal, previous ? [previous.token] : []);
            if (!ticket.qrcode || !ticket.qrcode_img_content) throw new ChannelError('WECHAT_QR_INVALID', '微信未返回有效的二维码。');
            ui.showQr(ticket.qrcode_img_content);
            const credentials = await poll(client, ui, signal, ticket.qrcode, operationId);
            if (credentials) {audit('login', operationId, started); return credentials;}
        }
        throw new ChannelError('WECHAT_QR_EXPIRED', '二维码过期或验证被锁定，请重新扫码。');
    } catch (error) {
        const failure = signal.aborted && !stop.aborted ? new ChannelError('WECHAT_LOGIN_TIMEOUT', '微信扫码登录超时。') : error;
        audit('login', operationId, started, failure);
        throw failure;
    }
}

async function poll(client: WeChatClient, ui: LoginUI, signal: AbortSignal, ticket: string, id: string): Promise<Credentials | undefined> {
    let base = WECHAT_BASE;
    let pin: string | undefined;
    for (;;) {
        const started = Date.now();
        const response = await status(client, base, ticket, pin, signal, id);
        pin = undefined;
        if (response.status.includes('need_verifycode')) {
            audit('login.pin-required', id, started);
            pin = (await ui.askPin(signal)).trim();
            if (!/^\d{1,12}$/.test(pin)) throw new ChannelError('WECHAT_PIN_INVALID', '请输入微信显示的数字 PIN。');
        } else if (response.status === 'scaned_but_redirect') {
            base = wechatOrigin('https://' + response.redirect_host);
        } else if (response.status === 'confirmed') {
            return credentials(response, base);
        } else if (['expired', 'verify_code_blocked'].includes(response.status)) {
            audit('login.refresh-qr', id, started);
            return;
        } else if (response.status === 'binded_redirect') {
            throw new ChannelError('WECHAT_ALREADY_BOUND', '微信认为此 Bot 已绑定。请先用现有凭证运行，或检查微信中的 Bot 绑定状态。');
        } else if (!['wait', 'scaned'].includes(response.status)) {
            throw new ChannelError('WECHAT_LOGIN_STATE', '微信返回了当前客户端无法处理的登录状态，请核对账号绑定及腾讯接入要求。');
        }
        await delay(750, undefined, {signal});
    }
}

async function status(client: WeChatClient, base: string, ticket: string, pin: string | undefined, signal: AbortSignal, id: string) {
    for (let attempts = 0;; attempts++) {
        const started = Date.now();
        try {
            const result = await client.loginStatus(base, ticket, signal, pin);
            if (typeof result.status !== 'string') throw new ChannelError('WECHAT_LOGIN_STATE', '微信未返回有效的登录状态。');
            return result;
        } catch (error) {
            if (!(error instanceof ChannelError) || !error.retryable) throw error;
            if (!pin && error.code === 'WECHAT_TIMEOUT') return {status: 'wait'};
            audit('login.poll-retry', id, started, error);
            await delay(Math.min(10_000, 1000 * 2 ** Math.min(attempts, 4)), undefined, {signal});
        }
    }
}

function credentials(status: LoginStatus, base: string): Credentials {
    const {ilink_bot_id: accountId, ilink_user_id: senderId, bot_token: token} = status;
    if (![accountId, senderId, token].every(value => typeof value === 'string' && value.trim()))
        throw new ChannelError('WECHAT_BINDING_INCOMPLETE', '微信未返回令牌、Bot ID 或扫码用户 ID，请重新绑定。');
    return {accountId: accountId!, senderId: senderId!, token: token!, baseUrl: wechatOrigin(status.baseurl || base)};
}
