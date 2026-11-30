import assert from 'node:assert/strict';
import {X509Certificate} from 'node:crypto';
import {cp, mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Script} from 'node:vm';
import {createCertificates, createUserCertificate, loadCertificates, startHost} from '../../apps/node-host/src/http/index.ts';
import {openNodeHttpClient} from '../../apps/node-host/src/client/index.ts';

const root = await mkdtemp(join(tmpdir(), 'nestos-channel-web-'));
const data = join(root, 'data'), usersDir = join(data, 'home'), certs = join(root, 'certs'), ui = join(root, 'ui');
const originalFetch = globalThis.fetch;
const deadline = AbortSignal.timeout(40_000);
let tickets = 0;
const observed = new Set<string>(), scanned = new Set<number>();

globalThis.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== 'ilinkai.weixin.qq.com') return originalFetch(input, options);
    if (url.pathname.endsWith('/get_bot_qrcode')) {
        const qrcode = String(++tickets);
        return Response.json({qrcode, qrcode_img_content: 'https://weixin.qq.com/fixture/' + qrcode});
    }
    if (url.pathname.endsWith('/get_qrcode_status')) return simulatedLogin(url);
    if (url.pathname.endsWith('/getupdates')) {
        observed.add(new Headers(options?.headers).get('Authorization') ?? '');
        await delay(60_000, undefined, {signal: options?.signal ?? undefined});
    }
    throw new Error('Unexpected fixture endpoint');
};

try {
    await prepare();
    const connections = await Promise.all([identity(certs), identity(join(certs, 'users', 'alice'))]);
    const [admin, alice] = connections;
    try {
        await withHost(async port => {
            await inspectPage(admin, port);
            const [one, two] = await Promise.all([settings(admin, port, 'admin', '/status?catalog=1'),
                settings(alice, port, 'alice', '/status?catalog=1')]);
            await pair(admin, port, 'admin', one);
            assert.equal((await settings(alice, port, 'alice', '/status')).bound, false);
            await pair(alice, port, 'alice', two);
            const crossed = await alice.fetcher(url(port, '/status'), {headers: {'X-NestOS-User': 'admin'}});
            assert.equal(crossed.status, 403);
            const path = join(usersDir, 'alice', '.nestos', 'private', 'channel');
            assert.equal((await stat(join(path, 'state.key'))).mode & 0o777, 0o600);
            assert.equal((await stat(join(path, 'state'))).mode & 0o777, 0o700);
        });
        observed.clear();
        await withHost(async port => {
            await until(() => Promise.resolve(observed.size === 2));
            assert.equal((await settings(alice, port, 'alice', '/status')).running, true);
            await settings(alice, port, 'alice', '', {command: 'unlink'});
            assert.equal((await settings(alice, port, 'alice', '/status')).bound, false);
            assert.equal((await settings(admin, port, 'admin', '/status')).bound, true);
        });
        console.log(JSON.stringify({test: 'two-user-channel', qr: true, pin: true, restored: 2, isolated: true}));
    } finally {for (const connection of connections) connection.close();}
} finally {
    globalThis.fetch = originalFetch;
    await rm(root, {recursive: true, force: true});
}

function simulatedLogin(url: URL) {
    const ticket = Number(url.searchParams.get('qrcode'));
    const pin = url.searchParams.get('verify_code');
    if (!pin && !scanned.has(ticket)) {
        scanned.add(ticket);
        return Response.json({status: 'wait'});
    }
    if (!pin) return Response.json({status: 'need_verifycode'});
    assert.equal(pin, '2468');
    return Response.json({status: 'confirmed', ilink_bot_id: 'bot-' + ticket, ilink_user_id: 'person-' + ticket,
        bot_token: 'temporary-test-token-' + ticket});
}
async function prepare() {
    await createCertificates(certs, ['127.0.0.1']);
    const user = await createUserCertificate(certs, 'alice');
    const admin = new X509Certificate(await readFile(join(certs, 'client.crt'))).fingerprint256.replaceAll(':', '').toLowerCase();
    await writeFile(join(certs, 'clients.json'), JSON.stringify({[admin]: {userId: 'admin'}, [user.fingerprint]: {userId: 'alice'}}));
    await mkdir(ui);
    const release = join(data, 'bin', 'channel', 'current');
    await mkdir(release, {recursive: true});
    await cp(new URL('../dist/host.mjs', import.meta.url), join(release, 'host.mjs'));
}
async function withHost(test: (port: number) => Promise<void>) {
    const host = await startHost({root: data, usersDir, sidecar: join(root, 'meta'), authDir: join(root, 'auth'), staticDir: ui,
        auditFile: join(root, 'audit.jsonl'), certificates: await loadCertificates(certs), port: 0, host: '127.0.0.1', backlog: 32,
        channel: {wechat: true, verifyPin: true}});
    try {await test((host.server.address() as {port: number}).port);}
    finally {await host.close();}
}
function identity(directory: string) {
    return openNodeHttpClient({clientCert: join(directory, 'client.crt'), clientKey: join(directory, 'client.key'), caCert: join(certs, 'ca.crt')});
}
function url(port: number, suffix = '') {return 'https://127.0.0.1:' + port + '/api/channel' + suffix;}
type Connection = Awaited<ReturnType<typeof identity>>;
interface Status {bound: boolean; running: boolean; pairing?: {id: string; phase: string; qr?: string};
    selected?: string; agents?: Array<{id: string}>;}
async function settings(connection: Connection, port: number, user: string, suffix: string, body?: object): Promise<Status> {
    const response = await connection.fetcher(url(port, suffix), {method: body ? 'POST' : 'GET', signal: deadline,
        headers: {'X-NestOS-User': user, 'Content-Type': 'application/json'}, body: body && JSON.stringify(body)});
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data;
}
async function inspectPage(connection: Connection, port: number) {
    const page = await connection.fetcher(url(port));
    const source = await page.text(), script = /<script nonce="[^"]+">([\s\S]+)<\/script>/.exec(source)?.[1];
    assert.ok(script);
    new Script(script);
    assert.match(source, /连接微信/);
    assert.match(source, /完整命令/);
    assert.match(source, /\/resume/);
    assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'self'/);
    const english = await (await connection.fetcher(url(port, '?lang=en'))).text();
    assert.match(english, /<html lang="en">/);
    assert.match(english, /Connect WeChat/);
}
async function pair(connection: Connection, port: number, user: string, status: Status) {
    assert.ok(status.selected && status.agents?.length);
    await settings(connection, port, user, '', {command: 'begin', projectId: status.selected, agentId: status.agents[0].id});
    let qr = false;
    let attempt = '';
    await until(async () => {
        const view = (await settings(connection, port, user, '/status')).pairing;
        qr ||= view?.qr?.startsWith('data:image/png;base64,') === true;
        attempt = view?.phase === 'pin' ? view.id : '';
        return !!attempt;
    });
    assert.ok(qr);
    await settings(connection, port, user, '', {command: 'pin', attempt, pin: '2468'});
    await until(async () => (await settings(connection, port, user, '/status')).running);
    const payload = JSON.stringify(await settings(connection, port, user, '/status'));
    assert.ok(!payload.includes('temporary-test-token'));
}
async function until(test: () => Promise<boolean>) {
    while (!await test()) await delay(50, undefined, {signal: deadline});
}
