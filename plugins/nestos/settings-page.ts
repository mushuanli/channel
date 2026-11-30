import {COMMAND_MENU} from '../../core/gateway.ts';

const zh = {
    title: '个人微信', loading: '正在读取通道状态…', project: '项目', agent: 'Agent',
    controls: '允许在微信中审批和控制该项目的任务', connect: '连接微信', save: '保存设置',
    unlink: '解除绑定', reconnect: '重新配对', cancel: '取消扫码', confirmUnlink: '解除微信绑定？',
    menu: '在微信打开 Bot 聊天，发送 <strong>?</strong> 查看操作菜单。',
    commands: '<code>/n</code> 新建会话 · <code>/l</code> 查看会话 · <code>/r 1</code> 切换到列表第 1 个会话',
    all: '完整命令', scan: '用自己的微信扫码。', qr: '微信配对二维码', pin: '微信显示的 PIN', submit: '提交 PIN',
    starting: '正在获取微信二维码…', waitingScan: '等待微信扫码', waitingPin: '等待输入 PIN',
    running: '微信通道已连接', stopped: '已绑定，通道未运行', unpaired: '微信尚未绑定', failed: '通道请求失败'
};
const en: typeof zh = {
    title: 'Personal WeChat', loading: 'Loading channel status…', project: 'Project', agent: 'Agent',
    controls: 'Allow task approvals and controls for this project in WeChat', connect: 'Connect WeChat', save: 'Save settings',
    unlink: 'Disconnect', reconnect: 'Pair again', cancel: 'Cancel pairing', confirmUnlink: 'Disconnect WeChat?',
    menu: 'Open the bot chat in WeChat and send <strong>?</strong> for the command menu.',
    commands: '<code>/n</code> New session · <code>/l</code> List sessions · <code>/r 1</code> Switch to the first session',
    all: 'All commands', scan: 'Scan with your personal WeChat account.', qr: 'WeChat pairing QR code', pin: 'PIN shown in WeChat', submit: 'Submit PIN',
    starting: 'Getting the WeChat QR code…', waitingScan: 'Waiting for you to scan', waitingPin: 'Waiting for PIN',
    running: 'WeChat connected', stopped: 'Paired, channel stopped', unpaired: 'WeChat is not paired', failed: 'Channel request failed'
};
const englishCommands = [
    ['/new or /n', 'Create and switch to a new session'],
    ['/list [page] or /l [page] or /sessions [page]', 'List sessions in the current project'],
    ['/resume <index or session ID> [branch] or /r <index or session ID> [branch]', 'Switch sessions, for example /r 1'],
    ['/projects', 'List authorized projects'],
    ['/use <project ID or name>', 'Switch projects'],
    ['/agents', 'List available agents'],
    ['/agent <agent ID or name>', 'Switch agents'],
    ['/tasks', 'List tasks for this session'],
    ['/status <task or receipt ID>', 'Check progress or a message result'],
    ['/approvals', 'List pending approvals'],
    ['/approve <task ID>', 'Request approval'],
    ['/reject <task ID>', 'Request rejection'],
    ['/stop <task ID>', 'Request cancellation'],
    ['/continue <task ID>', 'Resume a paused task'],
    ['/confirm <code>', 'Confirm a task action'],
    ['/help /h /menu /start /? ?', 'Show all commands'],
] as const;

export function settingsPage(nonce: string, ownerId: string, english = false) {
    const copy = english ? en : zh, commands = english ? englishCommands : COMMAND_MENU;
    return `<!doctype html>
<html lang="${english ? 'en' : 'zh-CN'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${copy.title}</title><style nonce="${nonce}">
:root{color-scheme:light dark;font:15px system-ui,sans-serif}body{margin:0;color:CanvasText;background:Canvas}
main{max-width:560px;margin:0 auto;padding:clamp(16px,5vw,34px)}h1{font-size:24px;margin:0 0 16px}
form,section{display:grid;gap:13px}label{display:grid;gap:5px}label:has(input[type=checkbox]){display:flex;align-items:center;gap:8px}
select,input,button{font:inherit;padding:7px 10px;border:1px solid GrayText;border-radius:5px;background:Canvas;color:CanvasText}
button{cursor:pointer}button:disabled{cursor:wait}button.primary{background:#176842;color:white;border-color:#176842}
.actions{display:flex;gap:8px;flex-wrap:wrap}.status{min-height:1.5em;margin:0 0 12px}.error{color:light-dark(#a22323,#ff9191)}
img{width:220px;height:220px;max-width:100%;background:white}p{margin:0 0 8px}section{margin-top:16px}[hidden]{display:none!important}
</style></head>
<body><main data-owner="${ownerId}"><h1>${copy.title}</h1><p id="status" class="status" role="status">${copy.loading}</p><p id="error" class="error" role="alert"></p>
<form id="settings" hidden>
<label>${copy.project}<select id="projects" required></select></label><label>${copy.agent}<select id="agents" required></select></label>
<label><input id="controls" type="checkbox">${copy.controls}</label>
<div class="actions"><button class="primary" id="connect" type="button">${copy.connect}</button><button id="save" type="button" hidden>${copy.save}</button><button id="unlink" type="button" hidden>${copy.unlink}</button></div>
</form>
<section id="wechat-menu" hidden><p>${copy.menu}</p>
<p>${copy.commands}</p>
<details><summary>${copy.all}</summary><ul>${commands.map(([command, detail]) => `<li><code>${command.replaceAll('<', '&lt;')}</code> ${detail}</li>`).join('')}</ul></details></section>
<section id="scan" hidden><p>${copy.scan}</p><img id="qr" alt="${copy.qr}"></section>
<form id="verify" hidden><label>${copy.pin}<input id="pin" autocomplete="off" inputmode="numeric" pattern="[0-9]{1,12}" required></label><div><button class="primary">${copy.submit}</button></div></form>
</main><script nonce="${nonce}">(${settingsScript.toString()})(${JSON.stringify(copy)})</script></body></html>`;
}

// Kept as standalone browser code so the plugin can serve its own settings.
function settingsScript(copy: typeof zh) {
    const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    const status = byId('status'), error = byId('error'), qr = byId<HTMLImageElement>('qr');
    const project = byId<HTMLSelectElement>('projects'), agent = byId<HTMLSelectElement>('agents');
    const controls = byId<HTMLInputElement>('controls'), pin = byId<HTMLInputElement>('pin');
    const connect = byId<HTMLButtonElement>('connect'), save = byId<HTMLButtonElement>('save'), unlink = byId<HTMLButtonElement>('unlink');
    const owner = document.querySelector('main')!.dataset.owner!;
    let pending: number | undefined, attempt = '', busy = false;
    const request = async (suffix = '', body?: object) => {
        const response = await fetch('/api/channel' + suffix, {cache: 'no-store', method: body ? 'POST' : 'GET',
            headers: {'Content-Type': 'application/json', 'X-NestOS-User': owner}, body: body && JSON.stringify(body)});
        const data = await response.json();
        if (!response.ok) throw new Error(data.error?.message ?? copy.failed);
        return data;
    };
    const report = (failure: unknown) => {error.textContent = failure instanceof Error ? failure.message : copy.failed;};
    const render = (data: {bound: boolean; running: boolean; failure?: string; pairing?: {id: string; phase: string; qr?: string; reason?: string}}) => {
        const pairing = data.pairing, phase = pairing?.phase, active = ['starting', 'scan', 'pin'].includes(phase ?? '');
        attempt = pairing?.id ?? '';
        status.textContent = active ? ({starting: copy.starting, scan: copy.waitingScan, pin: copy.waitingPin}[phase!] ?? '')
            : data.running ? copy.running : data.bound ? copy.stopped : copy.unpaired;
        error.textContent = pairing?.reason || data.failure || '';
        byId('wechat-menu').hidden = !data.running || active;
        byId('scan').hidden = phase !== 'scan' || !pairing?.qr;
        if (phase === 'scan' && pairing?.qr) qr.src = pairing.qr;
        else qr.removeAttribute('src');
        byId('verify').hidden = phase !== 'pin';
        connect.textContent = data.bound ? copy.reconnect : copy.connect;
        save.hidden = !data.bound;
        unlink.hidden = !data.bound && !active;
        unlink.textContent = active ? copy.cancel : copy.unlink;
        connect.disabled = active || !agent.value;
        save.disabled = active || !agent.value;
        window.clearTimeout(pending);
        if (active) pending = window.setTimeout(() => refresh().catch(report), 1200);
    };
    const replace = (select: HTMLSelectElement, items: Array<{id: string; name: string}>, selected?: string) => {
        select.replaceChildren(...items.map(item => new Option(item.name, item.id, false, item.id === selected)));
    };
    const refresh = async (catalog = false, selection?: string) => {
        const data = await request('/status' + (catalog ? '?catalog=1' + (selection ? '&project=' + encodeURIComponent(selection) : '') : ''));
        if (catalog) {
            replace(project, data.projects, data.selected);
            replace(agent, data.agents, data.preferences?.agentId);
            if (!selection) controls.checked = !!data.preferences?.controls;
            byId('settings').hidden = false;
        }
        render(data);
    };
    const mutate = async (command: string, extra: object = {}, catalog = false) => {
        if (busy) return;
        busy = true;
        error.textContent = '';
        try {await request('', {command, ...extra}); await refresh(catalog);}
        catch (failure) {report(failure);}
        finally {busy = false;}
    };
    const preferences = () => ({projectId: project.value, agentId: agent.value, controls: controls.checked});
    project.onchange = () => {connect.disabled = save.disabled = true; void refresh(true, project.value).catch(report);};
    connect.onclick = () => {void mutate('begin', preferences());};
    save.onclick = () => {void mutate('save', preferences(), true);};
    unlink.onclick = () => {
        if (unlink.textContent === copy.cancel) void mutate('cancel', {}, true);
        else if (window.confirm(copy.confirmUnlink)) void mutate('unlink', {}, true);
    };
    byId('verify').onsubmit = event => {
        event.preventDefault();
        const value = pin.value;
        pin.value = '';
        void mutate('pin', {attempt, pin: value});
    };
    window.addEventListener('pagehide', () => window.clearTimeout(pending), {once: true});
    void refresh(true).catch(report);
}
