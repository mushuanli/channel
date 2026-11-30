import {randomUUID} from 'node:crypto';
import {openNodeHttpClient, type ClientIdentity} from '../../../apps/node-host/src/client/index.ts';
import {HttpViewClient, ViewExpiredError} from '../../../shared/app-transport/src/http/index.ts';
import {ChannelError} from '../../core/diagnostics.ts';
import {NestOSApplication} from './application.ts';

export async function connectNestOS(target: string, ownerId: string, identity: ClientIdentity, signal: AbortSignal) {
    const transport = await openNodeHttpClient(identity);
    let view: HttpViewClient | undefined;
    const lost = new AbortController();
    try {
        const response = await transport.fetcher(new URL('/api/identity', target), {signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])});
        if (!response.ok) throw new ChannelError('NESTOS_IDENTITY_HTTP_' + response.status, 'NestOS 身份核验失败，请检查 mTLS 配置。');
        const principal: {userId?: string} = await response.json();
        if (principal.userId !== ownerId) throw new ChannelError('NESTOS_IDENTITY_MISMATCH', 'NestOS 证书身份与配置的用户不一致。');
        const fetcher: typeof fetch = (url, init = {}) => {
            const headers = new Headers(init.headers);
            headers.set('X-NestOS-User', ownerId);
            const timeout = new URL((url instanceof Request ? url.url : String(url))).pathname.endsWith('/events') ? undefined : AbortSignal.timeout(12_000);
            const signals = [init.signal, timeout].filter((value): value is AbortSignal => !!value);
            return transport.fetcher(url, {...init, headers, signal: AbortSignal.any(signals)}).then(response => {
                if (response.status === 403) lost.abort();
                return response;
            });
        };
        view = new HttpViewClient(randomUUID(), new URL('/api/application', target).href, fetcher, error => {
            if (error instanceof ViewExpiredError) lost.abort();
        });
        const app = new NestOSApplication(await view.start(), target);
        return {app, lost: lost.signal, close: async () => {try {await view!.close();} finally {transport.close();}}};
    } catch (error) {
        try {await view?.close().catch(() => {});} finally {transport.close();}
        throw error;
    }
}
