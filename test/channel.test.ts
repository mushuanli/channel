import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import type {ChannelApplication, SessionListItem, TaskControl} from '../core/application.ts';
import type {Address, Turn, TurnResult} from '../core/types.ts';
import {ChannelGateway, COMMAND_MENU} from '../core/gateway.ts';
import {ChannelStore} from '../core/store.ts';
import {WeChatAdapter} from '../plugins/wechat/adapter.ts';
import {WeChatClient, WECHAT_BASE} from '../plugins/wechat/client.ts';
import {login} from '../plugins/wechat/login.ts';

const address = {accountId: 'bot', conversationId: 'person', senderId: 'person'};
const credentials = {accountId: 'bot', senderId: 'person', baseUrl: WECHAT_BASE, token: 'strong-token-marker'};
const scope = {ownerId: 'admin', target: 'https://nestos.test', projects: ['work'], agents: ['assistant'], controls: true};
const signal = new AbortController().signal;

function fixture(t: TestContext) {
    const directory = mkdtempSync(join(tmpdir(), 'channel-test-')), key = randomBytes(32);
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    let store = new ChannelStore(directory, key);
    t.after(() => store.close());
    const submissions: Turn[] = [], operations: TaskControl[] = [];
    const approval = {action: 'approve', taskId: 'task', epoch: 2, interactionId: 'approval', revision: 42} as const;
    const stopTask = {action: 'stop', taskId: 'task', epoch: 2} as const;
    const sessions: SessionListItem[] = [{id: 'existing-first', name: '第一条会话'}, {id: 'existing-second', name: '第二条会话'}];
    let result: TurnResult | undefined;
    const app: ChannelApplication = {
        projects: async () => [{id: 'work', name: 'Work'}, {id: 'private', name: 'Private'}],
        agents: async () => [], sessions: async () => sessions, open: async (_project, id, branch = 'main') =>
            ({id, branch, title: sessions.find(item => item.id === id)?.name}),
        create: async () => ({id: 'created', branch: 'main'}),
        submit: async turn => {submissions.push(turn); return true;},
        result: async () => result, tasks: async () => [], approvals: async () => [],
        task: async () => ({id: 'task', name: 'Task', status: 'waiting', controls: [
            {label: 'Approve', control: approval}, {label: 'Stop', control: stopTask}]}),
        control: async (_session, control) => {operations.push(control);}
    };
    const outbound: string[] = [];
    const adapter = new WeChatAdapter(new WeChatClient(async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        outbound.push(body.msg.item_list[0].text_item.text);
        return Response.json({ret: 0});
    }), credentials, {receive: async () => {}, cursor: () => '', checkpoint: () => {}});
    store.pair(credentials, scope.target, {ownerId: scope.ownerId, address, projectId: 'work', agentId: 'assistant'});
    let gateway = new ChannelGateway(store, app, scope, () => adapter);
    return {directory, key, get store() {return store;}, outbound, submissions, operations, address, sessions,
        result: (value: TurnResult) => {result = value;},
        restart: () => {store.close(); store = new ChannelStore(directory, key); gateway = new ChannelGateway(store, app, scope, () => adapter);},
        watch: (stop: AbortSignal) => gateway.watch(stop),
        send: (id: string, text: string, changes: Partial<Address> = {}) =>
            gateway.receive({...address, id, text, replyContext: 'sensitive-context-marker', ...changes}, signal)};
}

test('shows the full menu for greetings and shortcuts and resumes the last delivered list by index', async t => {
    const f = fixture(t);
    await f.send('intro', '你好');
    const menu = f.outbound.at(-1)!;
    assert.match(menu, /NestOS 操作菜单/);
    for (const [command] of COMMAND_MENU) assert.ok(menu.includes(command), command);
    for (const [index, shortcut] of ['/help', '/h', '?', '？'].entries()) {
        await f.send('help-' + index, shortcut);
        assert.equal(f.outbound.at(-1), menu);
    }
    assert.equal(f.submissions.length, 0);
    await f.send('no-list', '/resume 1');
    assert.match(f.outbound.at(-1)!, /请先发送 \/list/);
    await f.send('list', '/list');
    assert.match(f.outbound.at(-1)!, /1\. 第一条会话/);
    f.sessions.reverse();
    f.restart();
    await f.send('resume', '/resume 1 alternate');
    assert.equal(f.store.binding?.sessionId, 'existing-first');
    assert.equal(f.store.binding?.branch, 'alternate');
    await f.send('new', '/new');
    assert.equal(f.store.binding?.sessionId, 'created');
    assert.match(f.outbound.at(-1)!, /已创建会话/);
    await f.send('stop', '/stop task');
    assert.match(f.outbound.at(-1)!, /\/confirm/);
});

test('lists titles and unnamed sessions without exposing UUIDs or changing index resolution', async t => {
    const f = fixture(t), uuid = '10afbc20-0604-4af4-8dd0-123456abcdef';
    f.sessions.push({id: uuid, name: uuid, createdAt: Date.UTC(2026, 10, 30, 9, 25)},
        {id: 'named-legacy', name: '周报 (' + uuid + ')'});
    await f.send('list-by-name', '/list');
    const list = f.outbound.at(-1)!;
    assert.match(list, /1\. 第一条会话/);
    assert.match(list, /3\. 未命名会话 ·/);
    assert.match(list, /4\. 周报\n/);
    assert.ok(!list.includes(uuid));
    await f.send('indexed-resume', '/resume 3');
    assert.match(f.outbound.at(-1)!, /已切换到会话 未命名会话/);
    assert.ok(!f.outbound.at(-1)!.includes(uuid));
    assert.equal(f.store.binding?.sessionId, uuid);
});

test('denies foreign senders and preserves the exact session, cursor and message identity across restart', async t => {
    const f = fixture(t);
    await f.send('denied', 'foreign', {senderId: 'other'});
    await f.send('denied-conversation', 'foreign', {conversationId: 'other'});
    assert.deepEqual(f.outbound, []);
    await f.send('projects', '/projects');
    assert.equal(f.outbound.at(-1), 'work · Work');
    await f.send('bind', '/resume desktop-session alternate');
    await f.send('live', 'first prompt');
    f.store.cursor = 'cursor-after-batch';
    f.restart();
    await f.send('live', 'duplicate');
    assert.equal(f.store.cursor, 'cursor-after-batch');
    assert.equal(f.submissions.length, 1);
    assert.match(f.submissions[0].id, /^[0-9a-f-]{36}$/);
    assert.equal(f.submissions[0].sessionId, 'desktop-session');
    assert.equal(f.submissions[0].branch, 'alternate');
    const data = Buffer.concat(['channel.sqlite', 'channel.sqlite-wal'].map(name => readFileSync(join(f.directory, name))));
    for (const secret of ['strong-token-marker', 'sensitive-context-marker', 'cursor-after-batch', 'first prompt'])
        assert.ok(!data.includes(secret));
});

test('requires a one-time confirmation scoped to the selected session', async t => {
    const f = fixture(t);
    await f.send('resume', '/resume shared');
    await f.send('challenge', '/approve task');
    const reply = f.outbound.at(-1)!;
    const code = /\/confirm (\S+)/.exec(reply)?.[1];
    assert.ok(code);
    assert.equal(f.operations.length, 0);
    await f.send('wrong', '/confirm fake');
    assert.equal(f.operations.length, 0);
    await f.send('confirm', '/confirm ' + code);
    await f.send('repeat', '/confirm ' + code);
    assert.deepEqual(f.operations.map(op => [op.action, op.interactionId, op.revision]), [['approve', 'approval', 42]]);
    await f.send('challenge-2', '/approve task');
    const another = /\/confirm (\S+)/.exec(f.outbound.at(-1)!)?.[1];
    await f.send('switch', '/resume different');
    await f.send('stale', '/confirm ' + another);
    assert.equal(f.operations.length, 1);
});

test('delivers a durable terminal result and a separately enqueued report when a context exists', async t => {
    const f = fixture(t);
    const producer = new ChannelStore(f.directory, f.key, 'producer');
    t.after(() => producer.close());
    const report = {id: 'report-01', projectId: 'work', text: 'Daily report'};
    assert.equal(producer.enqueue(report), 'queued');
    assert.equal(producer.enqueue(report), 'queued');
    assert.throws(() => producer.enqueue({...report, text: 'different'}), {code: 'CHANNEL_NOTICE_ID_CONFLICT'});
    const rejected = {id: 'other-01', projectId: 'private', text: 'Do not forward'};
    producer.enqueue(rejected);
    const first = new AbortController();
    const withoutContext = f.watch(first.signal);
    first.abort();
    await withoutContext;
    assert.equal(f.outbound.length, 0);
    await f.send('submit', '请开始任务');
    f.result({status: 'completed', terminal: true, text: 'Final result'});
    f.restart();
    const stop = new AbortController();
    const watching = f.watch(stop.signal);
    try {
        for (let i = 0; i < 20 && !f.outbound.some(text => text.includes('Final result')); i++)
            await new Promise(resolve => setTimeout(resolve, 15));
    } finally {stop.abort(); await watching;}
    assert.equal(f.store.turn(f.submissions[0].id)?.state, 'completed');
    assert.ok(f.outbound.includes(report.text));
    assert.equal(producer.notification(report.id)?.state, 'delivered');
    assert.equal(producer.notification(rejected.id)?.state, 'rejected');
    assert.equal(f.outbound.some(item => item.includes(rejected.text)), false);
});

test('only one receiver opens a profile at a time', t => {
    const f = fixture(t);
    assert.throws(() => new ChannelStore(f.directory, f.key));
    f.restart();
    assert.equal(f.store.binding?.ownerId, 'admin');
});

test('QR login uses server-driven PIN and validates the destination before sending credentials', async () => {
    const calls: Array<[URL, RequestInit | undefined]> = [];
    const responses = [
        {qrcode: 'short-lived', qrcode_img_content: 'https://weixin.qq.com/qr'},
        {status: 'confirmed_but_need_verifycode'},
        {status: 'confirmed', ilink_bot_id: 'bot', ilink_user_id: 'person', bot_token: 'strong-token-marker', baseurl: WECHAT_BASE}
    ];
    const api = new WeChatClient(async (input, init) => {
        calls.push([new URL(String(input)), init]);
        return Response.json(responses.shift());
    });
    const qr: string[] = [];
    const saved = await login(api, {showQr: url => qr.push(url), askPin: async () => '012345'}, true, signal);
    assert.deepEqual(saved, credentials);
    assert.equal(qr.length, 1);
    assert.equal(calls[0][1]?.method, 'POST');
    assert.equal(new Headers(calls[2][1]?.headers).has('Authorization'), false);
    assert.equal(calls[2][0].searchParams.get('verify_code'), '012345');
    await assert.rejects(api.updates({...credentials, baseUrl: 'https://weixin.qq.com.bad.test'}, '', signal, 5000), {code: 'WECHAT_ORIGIN_INVALID'});
    assert.equal(calls.length, 3);
});

test('poll preserves uint64 message IDs, ignores group echoes and stops on invalid credentials', async () => {
    const messages: string[] = [];
    let cursor = '';
    const fields = '"from_user_id":"person","message_type":1,"message_state":2,"context_token":"ticket","item_list":[{"type":1,"text_item":{"text":"hello"}}]';
    const api = new WeChatClient(async (_url, init) => {
        assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer ' + credentials.token);
        const data = JSON.parse(String(init?.body));
        if (data.get_updates_buf) return Response.json({errcode: -14});
        return new Response('{"get_updates_buf":"c1","msgs":[{"message_id":18446744073709551615,' + fields + '},{"message_id":"g1","group_id":"group",' + fields + '}]}');
    });
    const adapter = new WeChatAdapter(api, credentials, {cursor: () => cursor, checkpoint: value => {cursor = value;},
        receive: async message => {messages.push(message.id);}});
    await assert.rejects(adapter.run(signal), {code: 'WECHAT_REAUTHENTICATE'});
    assert.equal(cursor, 'c1');
    assert.deepEqual(messages, ['18446744073709551615']);
    assert.equal(adapter.health().status, 'reauthenticate');
});
