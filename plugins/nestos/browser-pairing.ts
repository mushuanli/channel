import {randomUUID} from 'node:crypto';
import {toDataURL} from 'qrcode';
import {audit, ChannelError, userReason} from '../../core/diagnostics.ts';
import type {Credentials, WeChatClient} from '../wechat/client.ts';
import {login} from '../wechat/login.ts';

export class BrowserPairing {
    readonly id = randomUUID();
    private readonly stop = new AbortController();
    private input?: (pin: string) => void;
    private phase: 'starting' | 'scan' | 'pin' | 'complete' | 'failed' = 'starting';
    private qr?: Promise<string>;
    private reason?: string;
    readonly finished: Promise<void>;

    constructor(client: WeChatClient, verifyPin: boolean, confirm: (credentials: Credentials) => Promise<void>) {
        const started = Date.now();
        this.finished = login(client, {showQr: code => {
            this.qr = toDataURL(code, {width: 260, margin: 3}).catch(() => '');
            this.phase = 'scan';
        }, askPin: signal => this.waitForPin(signal)}, verifyPin, this.stop.signal).then(async credentials => {
            this.stop.signal.throwIfAborted();
            await confirm(credentials);
            this.phase = 'complete';
        }).catch(error => {
            this.phase = 'failed';
            if (!this.stop.signal.aborted) {
                this.reason = userReason(error, '微信配对失败');
                audit('browser.pairing', this.id, started, error);
            }
        }).finally(() => {this.qr = undefined;});
    }

    async view() {
        const phase = this.phase;
        const qr = phase === 'scan' ? await this.qr : undefined;
        return {id: this.id, phase, qr: qr || undefined, reason: this.reason};
    }

    submit(pin: string) {
        const input = this.input;
        if (!input || !/^\d{1,12}$/.test(pin)) throw new ChannelError('WECHAT_PIN_INVALID', '请在收到 PIN 提示后输入微信显示的数字。');
        input(pin);
    }

    async cancel() {
        this.stop.abort();
        await this.finished;
    }

    private waitForPin(signal: AbortSignal): Promise<string> {
        signal.throwIfAborted();
        this.phase = 'pin';
        this.qr = undefined;
        return new Promise((resolve, reject) => {
            const abort = () => {this.input = undefined; reject(signal.reason);};
            signal.addEventListener('abort', abort, {once: true});
            this.input = pin => {
                signal.removeEventListener('abort', abort);
                this.input = undefined;
                this.phase = 'starting';
                resolve(pin);
            };
        });
    }
}
