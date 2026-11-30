import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createCertificates, loadCertificates, startHost} from '../../apps/node-host/src/http/index.ts';
import {openCliApplication} from '../../apps/cli/src/application-host.ts';
import {connectNestOS} from '../plugins/nestos/connect.ts';

const root = await mkdtemp(join(tmpdir(), 'nestos-channel-'));
const certs = join(root, 'certs'), data = join(root, 'data'), audit = join(root, 'audit.jsonl');
const stop = AbortSignal.timeout(30_000);
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== 'channel-llm.invalid') return originalFetch(input, init);
    const chunk = (delta: object, finish: string | null) =>
        'data: ' + JSON.stringify({id: 'fixture-stream', choices: [{index: 0, delta, finish_reason: finish}]}) + '\n\n';
    return new Response(chunk({role: 'assistant', content: 'fixture reply'}, null) + chunk({}, 'stop') + 'data: [DONE]\n\n',
        {headers: {'content-type': 'text/event-stream'}});
};

try {
    await createCertificates(certs, ['127.0.0.1']);
    const host = await startHost({root: data, sidecar: join(data, '_meta'), authDir: join(root, 'auth'),
        auditFile: audit, certificates: await loadCertificates(certs), staticDir: root, port: 0, host: '127.0.0.1', backlog: 32});
    try {await exercise((host.server.address() as {port: number}).port);}
    finally {await host.close();}
} finally {
    globalThis.fetch = originalFetch;
    await rm(root, {recursive: true, force: true});
}

async function exercise(port: number) {
    const origin = 'https://127.0.0.1:' + port;
    const identity = {clientCert: join(certs, 'client.crt'), clientKey: join(certs, 'client.key'), caCert: join(certs, 'ca.crt')};
    await assert.rejects(connectNestOS(origin, 'wrong-user', identity, stop), {code: 'NESTOS_IDENTITY_MISMATCH'});
    const desktop = await openCliApplication({connect: origin, ...identity});
    try {
        const {projects, agentService: config} = desktop.client.services;
        const project = await projects.create('Channel acceptance');
        const other = await projects.create('Different project');
        await config.saveProvider({id: 'channel-fixture', name: 'Fixture', implementation: 'openai-compatible', apiKey: 'fixture',
            baseURL: 'https://channel-llm.invalid/v1', models: [{id: 'fixture-model', name: 'Fixture model'}]});
        await config.saveConnection({id: 'channel-fixture', name: 'Fixture', providerId: 'channel-fixture',
            tiers: {optimal: 'fixture-model'}});
        await config.setDefaultConnection('channel-fixture');
        const existing = await projects.sessions.create('Existing desktop conversation', project.path);
        const channel = await connectNestOS(origin, 'admin', identity, stop);
        try {await exerciseChannel(channel.app, existing, project.project.id, other.project.id, desktop.client);}
        finally {await channel.close();}
    } finally {await desktop.close();}
}

async function exerciseChannel(app: Awaited<ReturnType<typeof connectNestOS>>['app'], existing: string, projectId: string,
    otherId: string, desktop: Awaited<ReturnType<typeof openCliApplication>>['client']) {
    assert.ok((await app.sessions(projectId)).some(item => item.id === existing));
    await assert.rejects(app.open(otherId, existing), {code: 'CHANNEL_SESSION_SCOPE'});
    const created = await app.create(projectId, randomUUID());
    assert.equal((await desktop.services.sessionRepository.getManifest(created.id)).id, created.id);
    const agent = (await app.agents(projectId)).find(agent => agent.id === 'default') ?? (await app.agents(projectId))[0];
    assert.ok(agent, 'Expected an available published Agent');
    const before = await count();
    const start = performance.now();
    const session = await app.open(projectId, existing);
    const turn = {id: randomUUID(), projectId, sessionId: existing, branch: session.branch, agentId: agent.id};
    assert.equal(await app.submit(turn, 'fixture prompt'), true);
    const elapsedMs = Math.round(performance.now() - start);
    const after = await count();
    const calls = after.rpc - before.rpc, httpRequests = after.http - before.http;
    console.log(JSON.stringify({test: 'shared-session-submit', elapsedMs, logicalRpc: calls, httpRequests,
        fixture: {projects: 2, sessions: 2, turn: 'first', connection: 'existing', llm: 'synthetic', concurrentTraffic: 0, node: process.version}}));
    assert.ok(calls > 0 && calls < 30 && httpRequests > 0 && elapsedMs < 5000);
    for (;;) {
        stop.throwIfAborted();
        const result = await app.result(turn);
        if (result?.terminal) {assert.deepEqual(result, {status: 'completed', text: 'fixture reply', terminal: true}); break;}
        await delay(100, undefined, {signal: stop});
    }
    const visible = await desktop.backend.sessionResponse(existing, {operationId: turn.id});
    assert.equal(visible?.text, 'fixture reply');
    assert.ok((await app.tasks(existing)).length > 0);
    await exerciseControl(app, existing, desktop);
}

async function exerciseControl(app: Awaited<ReturnType<typeof connectNestOS>>['app'], sessionId: string,
    desktop: Awaited<ReturnType<typeof openCliApplication>>['client']) {
    const handle = await desktop.services.kernel.kernel.openSession(sessionId);
    const fixture = await handle.submit({program: {kind: 'flow.human', version: '1'},
        input: {requestId: 'reply', prompt: 'Fixture only'}, deferStart: true});
    const task = await app.task(sessionId, fixture.id);
    const cancel = task.controls.find(entry => entry.control.action === 'stop')?.control;
    assert.ok(cancel);
    await assert.rejects(app.control(sessionId, {...cancel, epoch: cancel.epoch + 1}, randomUUID()), {code: 'CHANNEL_TASK_STALE'});
    await app.control(sessionId, cancel, randomUUID());
    assert.equal((await app.task(sessionId, fixture.id)).status, 'cancelled');
}

async function count() {
    await delay(50);
    const entries = (await readFile(audit, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const post = entries.filter(item => item.event === 'application.complete');
    return {http: entries.filter(item => ['request.complete', 'request.aborted'].includes(item.event)).length, rpc: post.reduce((sum, item) => sum + (item.rpcBatchSize ?? 0), 0)};
}
