export const settingsPage = (nonce: string, ownerId: string) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>个人微信</title><style nonce="${nonce}">
:root{color-scheme:light dark;font:15px system-ui,sans-serif}body{margin:0;color:CanvasText;background:Canvas}
main{max-width:560px;margin:0 auto;padding:clamp(16px,5vw,34px)}h1{font-size:24px;margin:0 0 16px}
form,section{display:grid;gap:13px}label{display:grid;gap:5px}label:has(input[type=checkbox]){display:flex;align-items:center;gap:8px}
select,input,button{font:inherit;padding:7px 10px;border:1px solid GrayText;border-radius:5px;background:Canvas;color:CanvasText}
button{cursor:pointer}button:disabled{cursor:wait}button.primary{background:#176842;color:white;border-color:#176842}
.actions{display:flex;gap:8px;flex-wrap:wrap}.status{min-height:1.5em;margin:0 0 12px}.error{color:light-dark(#a22323,#ff9191)}
img{width:220px;height:220px;max-width:100%;background:white}p{margin:0 0 8px}section{margin-top:16px}[hidden]{display:none!important}
</style></head>
<body><main data-owner="${ownerId}"><h1>个人微信</h1><p id="status" class="status" role="status">正在读取通道状态…</p><p id="error" class="error" role="alert"></p>
<form id="settings" hidden>
<label>项目<select id="projects" required></select></label><label>Agent<select id="agents" required></select></label>
<label><input id="controls" type="checkbox">允许在微信中审批和控制该项目的任务</label>
<div class="actions"><button class="primary" id="connect" type="button">连接微信</button><button id="save" type="button" hidden>保存设置</button><button id="unlink" type="button" hidden>解除绑定</button></div>
</form>
<section id="scan" hidden><p>用自己的微信扫码。</p><img id="qr" alt="微信配对二维码"></section>
<form id="verify" hidden><label>微信显示的 PIN<input id="pin" autocomplete="off" inputmode="numeric" pattern="[0-9]{1,12}" required></label><div><button class="primary">提交 PIN</button></div></form>
</main><script nonce="${nonce}">(${settingsScript.toString()})()</script></body></html>`;

// Kept as standalone browser code so the plugin can serve its own settings.
function settingsScript() {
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
        if (!response.ok) throw new Error(data.error?.message ?? '通道请求失败');
        return data;
    };
    const report = (failure: unknown) => {error.textContent = failure instanceof Error ? failure.message : '通道请求失败';};
    const render = (data: {bound: boolean; running: boolean; failure?: string; pairing?: {id: string; phase: string; qr?: string; reason?: string}}) => {
        const pairing = data.pairing, phase = pairing?.phase, active = ['starting', 'scan', 'pin'].includes(phase ?? '');
        attempt = pairing?.id ?? '';
        status.textContent = active ? ({starting: '正在获取微信二维码…', scan: '等待微信扫码', pin: '等待输入 PIN'}[phase!] ?? '')
            : data.running ? '微信通道已连接' : data.bound ? '已绑定，通道未运行' : '微信尚未绑定';
        error.textContent = pairing?.reason || data.failure || '';
        byId('scan').hidden = phase !== 'scan' || !pairing?.qr;
        if (phase === 'scan' && pairing?.qr) qr.src = pairing.qr;
        else qr.removeAttribute('src');
        byId('verify').hidden = phase !== 'pin';
        connect.textContent = data.bound ? '重新配对' : '连接微信';
        save.hidden = !data.bound;
        unlink.hidden = !data.bound && !active;
        unlink.textContent = active ? '取消扫码' : '解除绑定';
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
        if (unlink.textContent === '取消扫码') void mutate('cancel', {}, true);
        else if (window.confirm('解除微信绑定？')) void mutate('unlink', {}, true);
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
