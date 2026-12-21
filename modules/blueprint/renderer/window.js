// 蓝图工作台独立窗口入口（S1.2c：工程图纸画布、N0 总控入口、多层树拓扑、复用 VCPChat 原生消息渲染与多模态图片/附件收发）。
import {
    createBlueprintChatHost,
    createBlueprintAttachmentController,
    ensureBlueprintChatAssets,
    resolveWorkspaceRelPathFromLink,
    classifyBlueprintMessage,
} from './vcpChatHost.mjs';

const api = window.utilityAPI || window.electronAPI || null;

const STATUS_LABEL = {
    idle: '空闲',
    running: '运行中',
    queued: '排队中',
    waiting: '待确认',
    waiting_reply: '待回复',
    error: '异常',
    done: '已完成',
    stopped: '已停止',
};

// N11: 节点左侧状态脊图标（viewBox 18，stroke 风格与侧栏图标一致）
const STATUS_ICON = {
    idle: '<circle cx="9" cy="9" r="3.5"/>',
    running: '<path d="M14.5 9A5.5 5.5 0 1 1 4.5 5.9"/><path d="M4.5 2.2v3.7h3.7"/>',
    queued: '<path d="M5 5.5h8M5 9h8M5 12.5h8"/>',
    waiting: '<circle cx="9" cy="9" r="6"/><path d="M9 5.5V9l2.5 1.5"/>',
    waiting_reply: '<path d="M6.8 7.2a2.2 2.2 0 1 1 2.7 1.9c-.6.2-1 .7-1 1.3"/><circle cx="8.5" cy="13.2" r=".9" fill="currentColor" stroke="none"/>',
    done: '<path d="m4.5 9.5 3 3 6-6.5"/>',
    stopped: '<rect x="5.5" y="5.5" width="7" height="7" rx="1" fill="currentColor" stroke="none"/>',
    error: '<path d="M9 4v6.2"/><circle cx="9" cy="13.4" r=".9" fill="currentColor" stroke="none"/>',
};

function statusIconSvg(status) {
    const body = STATUS_ICON[status] || STATUS_ICON.idle;
    return `<svg class="bp-node-spine-icon" viewBox="0 0 18 18" aria-hidden="true" data-status-icon="${STATUS_ICON[status] ? status : 'idle'}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
}

// N13：节点卡片头部工具区的心流锁开关。closed=已开启/占用，open=未开启。
function lockIconSvg(closed) {
    return closed
        ? `<svg viewBox="0 0 18 18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="8" width="11" height="7" rx="1.5"/><path d="M6 8V5.5a3 3 0 0 1 6 0V8"/></svg>`
        : `<svg viewBox="0 0 18 18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="8" width="11" height="7" rx="1.5"/><path d="M6 8V5.5a3 3 0 0 1 5.6-1.5"/></svg>`;
}

function flowlockLockIsClosed(state) {
    return state === 'on' || state === 'active' || state === 'busy';
}

// N13：Flowlock 运行态缓存（agentId -> { locked, topicId, at }），仅用于锁按钮的占用/等待回显。
const flowlockRuntime = new Map();
let flowlockRuntimeWorkId = '';
let flowlockRuntimeBusy = false;

function flowlockLockState(node) {
    if (!node || node.nodeType === 'external') return 'blocked';
    if (!node.flowlock?.enabled) return 'off';
    const rt = flowlockRuntime.get(node.agentId);
    if (!rt || !rt.locked) return 'on';
    return rt.topicId === node.topicId ? 'active' : 'busy';
}

function flowlockLockTitle(node, state) {
    if (state === 'blocked') return '外部 CLI 节点不支持心流锁';
    if (state === 'off') return '开启心流锁：终稿落盘后自动续跑（同一 Agent 同时仅一路）';
    if (state === 'active') return '心流锁占用中：该 Agent 的心流会话正在本节点运行';
    if (state === 'busy') return '心流锁等待中：该 Agent 的心流会话正在其他话题运行，空闲后自动接管';
    return '心流锁已开启：点击关闭';
}

async function refreshFlowlockRuntime(force = false) {
    if (!activeWork || flowlockRuntimeBusy) return;
    const agents = [...new Set((activeWork.nodes || [])
        .filter((n) => n && n.nodeType !== 'external' && n.flowlock?.enabled)
        .map((n) => n.agentId))];
    const now = Date.now();
    const due = agents.filter((agentId) => force
        || !flowlockRuntime.has(agentId)
        || now - (flowlockRuntime.get(agentId)?.at || 0) > 2000);
    if (!due.length) return;
    flowlockRuntimeBusy = true;
    try {
        await Promise.all(due.map(async (agentId) => {
            try {
                const res = await api?.blueprintFlowlockStatus?.({ agentId });
                if (res?.success) {
                    flowlockRuntime.set(agentId, {
                        locked: Boolean(res.data?.locked),
                        topicId: res.data?.topicId || '',
                        at: Date.now(),
                    });
                }
            } catch {
                // 查询失败保持旧运行态，不打断画布渲染。
            }
        }));
        applyFlowlockRuntimeToDom();
    } finally {
        flowlockRuntimeBusy = false;
    }
}

function syncDrawerFlowlockPill(node) {
    const pill = $('bp-drawer-flowlock-pill');
    if (!pill) return;
    if (!node || node.nodeType === 'external' || !node.flowlock?.enabled) {
        pill.hidden = true;
        pill.textContent = '';
        delete pill.dataset.lock;
        return;
    }
    const state = flowlockLockState(node);
    const hb = node.flowlock?.heartbeatSeconds || 10;
    pill.hidden = false;
    pill.dataset.lock = state;
    if (state === 'active') {
        pill.textContent = node.status === 'running'
            ? `🔒 心流锁运行中（${hb}s）`
            : `🔒 心流锁已激活 · 发消息后自动续跑（${hb}s）`;
        pill.title = '主窗口已锁定该 Agent：发消息或点「开始」完成本轮后将自动续跑；点击可关闭心流锁';
    } else if (state === 'busy') {
        pill.textContent = '🔒 心流锁等待中（已被其他话题占用）';
        pill.title = '该 Agent 正被其他话题的心流锁占用，空闲后自动接管；点击可关闭';
    } else {
        pill.textContent = `🔒 心流锁已开启 · 待命（${hb}s）`;
        pill.title = '心流锁已开启待命：发消息或点「开始」后自动接续；点击可关闭';
    }
}

function applyFlowlockRuntimeToDom() {
    document.querySelectorAll('.bp-card-lock[data-node-id]').forEach((btn) => {
        const node = (activeWork?.nodes || []).find((n) => n && n.id === btn.dataset.nodeId);
        if (!node) return;
        const state = flowlockLockState(node);
        btn.dataset.lock = state;
        btn.title = flowlockLockTitle(node, state);
        btn.setAttribute('aria-label', state === 'off' ? '开启心流锁' : '心流锁');
        btn.innerHTML = lockIconSvg(flowlockLockIsClosed(state));
    });
    const curNode = (activeWork?.nodes || []).find((n) => n && n.id === selectedNodeId);
    syncDrawerFlowlockPill(curNode);
}

// N13：节点卡片与信息面板共用的心流锁开关；同 Agent 冲突时询问是否接管（关闭旧路并停止其会话）。
async function toggleNodeFlowlock(node, { enabled, heartbeatSeconds, prompt } = {}) {
    if (!activeWork || !node) return null;
    if (node.nodeType === 'external') {
        setFeedback($('bp-studio-feedback'), '外部 CLI 节点不支持心流锁', 'error');
        return null;
    }
    const nextEnabled = typeof enabled === 'boolean' ? enabled : !node.flowlock?.enabled;
    let takeover = false;
    if (nextEnabled) {
        const conflict = (activeWork.nodes || []).find((n) => (
            n && n.id !== node.id && n.agentId === node.agentId && n.flowlock?.enabled === true
        ));
        if (conflict) {
            const ok = window.confirm(
                `同一 Agent「${node.agentName || node.agentId}」的心流锁已由节点「${conflict.code ? `${conflict.code} ` : ''}${conflict.name}」占用。\n\n`
                + '是否接管？接管会关闭该节点的心流锁，并停止该 Agent 当前的心流会话（不影响正在输出的本轮内容）。'
            );
            if (!ok) return null;
            takeover = true;
        }
    }
    const basePayload = {
        workspacePath: activeWork.workspace.path,
        workId: activeWork.id,
        nodeId: node.id,
        enabled: nextEnabled,
        heartbeatSeconds: typeof heartbeatSeconds === 'number' ? heartbeatSeconds : (node.flowlock?.heartbeatSeconds || 10),
        prompt: typeof prompt === 'string' ? prompt : (node.flowlock?.prompt || ''),
    };
    let res = await api?.blueprintSetNodeFlowlock?.({ ...basePayload, takeover });
    // N13：冲突可能来自其他蓝图工作（不在当前画布缓存里），后端以 agentId 级单例拒绝时同样提供接管确认。
    if (!res?.success && nextEnabled && !takeover && /占用/.test(String(res?.message || ''))) {
        const ok = window.confirm(`${res.message}\n\n是否接管？接管会关闭占用节点的心流锁，并停止该 Agent 当前的心流会话。`);
        if (ok) res = await api?.blueprintSetNodeFlowlock?.({ ...basePayload, takeover: true });
    }
    if (!res?.success) {
        setFeedback($('bp-studio-feedback'), res?.message || '更新心流锁失败', 'error');
        return null;
    }
    if (res.flowlockRuntime && typeof res.flowlockRuntime.locked === 'boolean') {
        flowlockRuntime.set(node.agentId, {
            locked: Boolean(res.flowlockRuntime.locked),
            topicId: res.flowlockRuntime.topicId || '',
            at: Date.now(),
        });
    }
    activeWork = res.data;
    renderActiveWork(activeWork);
    void refreshFlowlockRuntime(true);
    if (nextEnabled && res.takeoverFrom) {
        const from = res.takeoverFrom;
        setFeedback($('bp-studio-feedback'), `已接管心流锁：节点「${from.code ? `${from.code} ` : ''}${from.name}」已关闭`, 'ok');
    } else if (nextEnabled && res.flowlockRuntime?.started) {
        setFeedback($('bp-studio-feedback'), '心流锁已开启并锁定该 Agent（待命中：发消息或点「开始」后自动续跑）', 'ok');
    } else if (nextEnabled && res.flowlockRuntime && res.flowlockRuntime.started === false && res.flowlockRuntime.message) {
        setFeedback($('bp-studio-feedback'), `心流锁已登记，但主窗口未启动：${res.flowlockRuntime.message}`, 'error');
    } else {
        setFeedback($('bp-studio-feedback'), nextEnabled ? '已开启心流锁：终稿落盘后自动续跑' : '已关闭心流锁', 'ok');
    }
    return res;
}

let cachedWorkspaces = [];
let cachedAgents = [];
let cachedModels = [];
let cachedPacks = [];
let activePackTab = 'skill';
const cachedExternalModelsByAdapter = new Map();
const externalProbeCacheByAdapter = new Map();
const externalModelsStateByAdapter = new Map();

function getSelectedExtAdapter() {
    const val = $('bp-ext-adapter')?.value?.trim()?.toLowerCase();
    return val === 'minimax-code' ? 'minimax-code' : 'agy';
}

function getExternalAdapterShortLabel(adapter = 'agy') {
    return String(adapter || '').trim().toLowerCase() === 'minimax-code' ? 'MCODE' : 'AGY';
}

function getExternalAdapterDisplayName(adapter = 'agy') {
    return String(adapter || '').trim().toLowerCase() === 'minimax-code' ? 'MiniMax Code (mcode)' : 'agy';
}
let activeWork = null;
let selectedNodeId = null;
let manualSkin = null; // null | 'night' | 'paper'
let panX = 0;
let panY = 0;
let zoomScale = 1;
let chatHost = null;
let chatHostPromise = null;
let attachmentCtrl = null;
let createDescAttachmentCtrl = null;
let editDescAttachmentCtrl = null;

function ensureChatHost() {
    if (chatHost) return Promise.resolve(chatHost);
    if (chatHostPromise) return chatHostPromise;
    const historyEl = $('bp-history-list');
    const toast = (msg, kind = '') => setFeedback(
        $('bp-studio-feedback'),
        msg,
        kind === 'error' ? 'error' : (kind === 'success' ? 'ok' : '')
    );
    chatHostPromise = createBlueprintChatHost({
        container: historyEl,
        scrollHost: historyEl,
        rawApi: api,
        onToast: toast,
        onStartSend: (text) => { void triggerStartNode(selectedNodeId, text); },
        composer: {
            button: $('bp-node-start'),
            card: document.querySelector('.bp-vcp-composer-box'),
            input: $('bp-node-prompt'),
            onInterrupt: async () => {
                if (!selectedNodeId) return { success: false, error: '未选中节点' };
                await triggerPauseNode(selectedNodeId);
                return { success: true };
            },
        },
        onLinkClick: ({ href, rawHref }) => {
            const resolved = resolveWorkspaceRelPathFromLink({
                href,
                rawHref,
                workspacePath: activeWork?.workspace?.path || '',
            });
            if (resolved.matched && resolved.relPath) {
                void openWorkspaceFilePreview(resolved.relPath);
                return;
            }
            toast(`已拦截直接跳转，请通过工作区预览查看：${resolved.filePath || href || rawHref}`, 'error');
        },
        onSelectNode: (targetNodeId) => {
            if (!targetNodeId || !activeWork?.nodes?.some((n) => n && n.id === targetNodeId)) return;
            selectedNodeId = targetNodeId;
            activeChatSpeakerFilter = 'all';
            renderCanvasNodes();
            void openNodeDrawer();
        },
    }).then((host) => {
        chatHost = host;
        return host;
    }).catch((error) => {
        chatHostPromise = null;
        throw error;
    });
    return chatHostPromise;
}
let loadedNodeKey = '';
let activeDrawerTab = 'chat'; // 'chat' | 'info' | 'artifacts' | 'notes' | 'inbox' | 'deps'
let drawerCollapsed = false;
let activeArtSubtab = 'grid'; // 'grid' | 'tree' | 'manage'
let activePreviewRelPath = '';
let activeChatSpeakerFilter = 'all';
let workspaceFilesCache = { workspacePath: '', files: [], truncated: false, loadedAt: 0, loading: false };
let embedSyncRaf = 0;

function hasOpenModalDialog() {
    return Boolean(document.querySelector('dialog[open], [data-bp-popover-open="true"], .bp-modal:not([hidden])'));
}

function isUsingEmbeddedChatView(node) {
    return typeof api?.blueprintEmbedSync === 'function'
        && Boolean(node && node.nodeType !== 'external' && node.agentId && node.topicId);
}

function getEffectiveBlueprintTheme() {
    const isLight = manualSkin === 'paper'
        || (!manualSkin && document.body?.classList?.contains('light-theme'));
    return isLight ? 'light' : 'dark';
}

function syncEmbeddedChatView() {
    if (typeof api?.blueprintEmbedSync !== 'function') return;
    const drawer = $('bp-drawer');
    const chatPane = $('bp-pane-chat');
    const studioView = $('bp-studio-view');
    const node = activeWork?.nodes?.find((n) => n && n.id === selectedNodeId) || null;
    const isInternal = isUsingEmbeddedChatView(node);
    const shouldShow = Boolean(
        isInternal
        && activeWork
        && studioView && !studioView.hidden
        && drawer && !drawer.hidden
        && chatPane && !chatPane.hidden
        && activeDrawerTab === 'chat'
        && !drawerCollapsed
        && !hasOpenModalDialog()
    );
    if (!shouldShow) {
        void api.blueprintEmbedSync({ visible: false }).catch(() => {});
        return;
    }
    const rect = chatPane.getBoundingClientRect();
    void api.blueprintEmbedSync({
        visible: true,
        agentId: node.agentId,
        topicId: node.topicId,
        nodeModel: typeof node.model === 'string' ? node.model.trim() : '',
        theme: getEffectiveBlueprintTheme(),
        bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
    }).catch(() => {});
}

function scheduleEmbedChatSync() {
    if (embedSyncRaf) return;
    embedSyncRaf = requestAnimationFrame(() => {
        embedSyncRaf = 0;
        syncEmbeddedChatView();
    });
}

function wireEmbeddedChatViewObservers() {
    if (typeof api?.blueprintEmbedSync !== 'function') return () => {};
    const chatPane = $('bp-pane-chat');
    const ro = (typeof ResizeObserver === 'function' && chatPane)
        ? new ResizeObserver(() => scheduleEmbedChatSync())
        : null;
    if (ro && chatPane) ro.observe(chatPane);
    const onResize = () => scheduleEmbedChatSync();
    window.addEventListener('resize', onResize);
    // 监听任意 <dialog> 的 open 属性变化，弹窗打开时自动隐藏原生 WebContentsView 防止遮挡
    const mo = typeof MutationObserver === 'function'
        ? new MutationObserver(() => scheduleEmbedChatSync())
        : null;
    if (mo) {
        document.querySelectorAll('dialog').forEach((dlg) => {
            mo.observe(dlg, { attributes: true, attributeFilter: ['open'] });
        });
    }
    return () => {
        ro?.disconnect?.();
        mo?.disconnect?.();
        window.removeEventListener('resize', onResize);
        if (embedSyncRaf) {
            cancelAnimationFrame(embedSyncRaf);
            embedSyncRaf = 0;
        }
        void api.blueprintEmbedSync({ visible: false }).catch(() => {});
    };
}

function syncRailCollapseUI() {
    const drawer = $('bp-drawer');
    const isCollapsed = drawerCollapsed || !selectedNodeId;
    if (drawer && activeWork) {
        drawer.hidden = isCollapsed;
    }
    const toggleBtn = $('bp-rail-toggle');
    if (toggleBtn) {
        toggleBtn.setAttribute('aria-expanded', String(!isCollapsed));
        toggleBtn.dataset.tooltip = isCollapsed ? '展开侧栏面板' : '收起侧栏面板';
    }
    const collapseBtn = $('bp-rail-collapse-btn');
    if (collapseBtn) {
        collapseBtn.dataset.tooltip = isCollapsed ? '展开侧栏' : '收起侧栏';
        collapseBtn.setAttribute('aria-label', isCollapsed ? '展开侧栏' : '收起侧栏');
        collapseBtn.innerHTML = isCollapsed
            ? '<svg viewBox="0 0 18 18" aria-hidden="true"><rect x="2.5" y="3" width="13" height="12" rx="1.2"/><path d="M6.8 3v12M9.6 7l2 2-2 2"/></svg>'
            : '<svg viewBox="0 0 18 18" aria-hidden="true"><rect x="2.5" y="3" width="13" height="12" rx="1.2"/><path d="M6.8 3v12M11.6 7l-2 2 2 2"/></svg>';
    }
    scheduleEmbedChatSync();
}

function setDrawerCollapsed(collapsed) {
    drawerCollapsed = Boolean(collapsed);
    syncRailCollapseUI();
    requestAnimationFrame(drawBlueprintWires);
}

function $(id) {
    return document.getElementById(id);
}

function setFeedback(el, text, kind = '') {
    if (!el) return;
    el.textContent = text || '';
    el.dataset.kind = kind;
}

function formatStatus(status) {
    return STATUS_LABEL[status] || status || '空闲';
}

function wireWindowControls() {
    const controls = document.querySelector('.bp-win-controls');
    if (!controls) return;
    controls.querySelector('[data-action="minimize"]')?.addEventListener('click', () => api?.minimizeWindow?.());
    controls.querySelector('[data-action="maximize"]')?.addEventListener('click', () => api?.maximizeWindow?.());
    controls.querySelector('[data-action="close"]')?.addEventListener('click', () => {
        if (api?.closeWindow) api.closeWindow();
        else window.close();
    });
}

function wireTheme() {
    let revision = 0;
    const apply = (mode) => {
        if (mode !== 'dark' && mode !== 'light') return;
        document.body.classList.toggle('light-theme', mode === 'light');
        if (!manualSkin) {
            document.body.removeAttribute('data-bp-skin');
        }
        scheduleEmbedChatSync();
    };
    const off = api?.onThemeUpdated?.((mode) => {
        revision += 1;
        apply(mode);
    });
    api?.getCurrentTheme?.().then((mode) => {
        if (!revision) apply(mode);
    }).catch(() => {});

    $('bp-toggle-skin')?.addEventListener('click', () => {
        const isCurrentlyLight = manualSkin === 'paper'
            || (!manualSkin && document.body.classList.contains('light-theme'));
        manualSkin = isCurrentlyLight ? 'night' : 'paper';
        document.body.dataset.bpSkin = manualSkin;
        scheduleEmbedChatSync();
    });

    return () => {
        if (typeof off === 'function') off();
    };
}

async function checkHostStatus() {
    const statusEl = $('bp-status');
    const stageEl = $('bp-stage');
    if (!statusEl) return false;
    if (!api?.blueprintGetStatus) {
        statusEl.textContent = '请重启 VCPChat';
        statusEl.dataset.state = 'error';
        return false;
    }
    try {
        const result = await api.blueprintGetStatus();
        if (result?.success && result.data?.ready) {
            if (stageEl && result.data.stage) stageEl.textContent = result.data.stage;
            if (!api.blueprintListWorkspaces || !api.blueprintListAgents
                || !api.blueprintListModels || !api.blueprintStartNode) {
                statusEl.textContent = '需重启 VCPChat 加载新接口';
                statusEl.dataset.state = 'error';
                setFeedback($('bp-home-feedback'), '检测到主进程仍为旧版本，请重启 VCPChat 以启用最新蓝图接口。', 'error');
                return false;
            }
            statusEl.textContent = '已连接';
            statusEl.dataset.state = 'ready';
            return true;
        }
        statusEl.textContent = result?.message || '握手失败';
        statusEl.dataset.state = 'error';
        return false;
    } catch (error) {
        statusEl.textContent = error?.message || '通信异常';
        statusEl.dataset.state = 'error';
        return false;
    }
}

function populateAgentSelect(select) {
    if (!select) return;
    const prevValue = select.value;
    select.innerHTML = '';
    if (!cachedAgents.length) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = '暂无可用 Agent，请先在 VCPChat 创建';
        select.appendChild(opt);
        return;
    }
    for (const agent of cachedAgents) {
        const opt = document.createElement('option');
        opt.value = agent.id;
        opt.textContent = agent.model ? `${agent.name}（默认：${agent.model}）` : agent.name;
        select.appendChild(opt);
    }
    if (prevValue && cachedAgents.some((a) => a.id === prevValue)) {
        select.value = prevValue;
    }
}

function populateModelSelect() {
    const select = $('bp-node-model');
    const agentId = $('bp-node-agent')?.value?.trim();
    if (!select) return;
    const prevValue = select.value;
    const agent = cachedAgents.find((a) => a.id === agentId);
    const defaultLabel = agent?.model
        ? `跟随 Agent 默认（${agent.model}）`
        : '跟随 Agent 默认模型';

    select.innerHTML = '';
    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = defaultLabel;
    select.appendChild(defaultOpt);

    for (const modelId of cachedModels) {
        const opt = document.createElement('option');
        opt.value = modelId;
        opt.textContent = modelId;
        select.appendChild(opt);
    }
    if (prevValue && cachedModels.includes(prevValue)) {
        select.value = prevValue;
    }
}

async function loadAgents() {
    const agentRes = await api?.blueprintListAgents?.();
    if (agentRes?.success) {
        cachedAgents = Array.isArray(agentRes.data) ? agentRes.data : [];
    }
    populateAgentSelect($('bp-controller-agent'));
    populateAgentSelect($('bp-node-agent'));
    populateModelSelect();
}

async function loadModels({ forceRefresh = false } = {}) {
    const modelRes = await api?.blueprintListModels?.({ forceRefresh });
    if (modelRes?.success) {
        cachedModels = Array.isArray(modelRes.data) ? modelRes.data : [];
    }
    populateModelSelect();
    if (activeWork && selectedNodeId) {
        const current = activeWork.nodes?.find((n) => n.id === selectedNodeId);
        if (current) {
            populateDrawerModelSelect(current);
            populateInfoModelEditor(current);
        }
    }
}

async function loadAgentsAndModels({ forceRefreshModels = false } = {}) {
    await Promise.all([
        loadAgents(),
        loadModels({ forceRefresh: forceRefreshModels }),
    ]);
}

function renderSkillCheckboxes(container, selectedIds = [], onToggle = null) {
    if (!container) return;
    const selected = new Set(Array.isArray(selectedIds) ? selectedIds : []);
    const skills = cachedPacks.filter((p) => p && p.kind === 'skill');
    container.innerHTML = '';
    if (!skills.length) {
        container.innerHTML = '<p class="bp-empty-hint">暂无技能包，可点右上角「管理/导入提示包」添加。</p>';
        return;
    }
    for (const skill of skills) {
        const label = document.createElement('label');
        label.className = 'bp-skill-pill';
        label.title = skill.summary || skill.id;
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = skill.id;
        cb.checked = selected.has(skill.id);
        if (typeof onToggle === 'function') {
            cb.addEventListener('change', () => {
                const nextIds = [...container.querySelectorAll('input[type="checkbox"]:checked')]
                    .map((el) => el.value)
                    .filter(Boolean);
                onToggle(nextIds);
            });
        }
        const span = document.createElement('span');
        span.textContent = skill.name;
        label.appendChild(cb);
        label.appendChild(span);
        container.appendChild(label);
    }
}

function populateMasterSelect(select, emptyLabel = '不额外挂载大师卡') {
    if (!select) return;
    const prev = select.value;
    select.innerHTML = '';
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = emptyLabel;
    select.appendChild(noneOpt);
    const masters = cachedPacks.filter((p) => p && p.kind === 'master');
    for (const master of masters) {
        const opt = document.createElement('option');
        opt.value = master.id;
        const tag = master.source === 'user' ? (master.overridesBuiltin ? '用户覆写' : '用户') : '内置';
        opt.textContent = `${master.name}（${tag}）`;
        select.appendChild(opt);
    }
    if (prev && masters.some((m) => m.id === prev)) {
        select.value = prev;
    }
}

let draftTplNodes = [];

function renderTemplateNodeRows() {
    const listEl = $('bp-tpl-nodes-list');
    if (!listEl) return;
    listEl.innerHTML = '';
    if (!draftTplNodes.length) {
        listEl.innerHTML = '<p class="bp-empty-hint">暂无子节点，可点击右上角「+ 添加模板节点」搭设模板树。</p>';
        return;
    }
    const masters = cachedPacks.filter((p) => p && p.kind === 'master');
    draftTplNodes.forEach((item, idx) => {
        const box = document.createElement('div');
        box.className = 'bp-tpl-node-editor';
        box.innerHTML = `
            <div class="bp-tpl-node-grid">
                <input type="text" class="bp-tpl-n-name" placeholder="节点名称（必填）">
                <select class="bp-tpl-n-parent"></select>
                <div class="bp-deps-head-actions" style="justify-content:flex-end;">
                    <select class="bp-tpl-n-iso">
                        <option value="auto">隔离: 自动判别</option>
                        <option value="isolated">隔离: 独立 Worktree</option>
                        <option value="shared">隔离: 共享主工作区</option>
                    </select>
                    <button type="button" class="bp-cmd-btn bp-mini-link bp-tpl-n-del">删</button>
                </div>
            </div>
            <div class="bp-tpl-node-grid">
                <input type="text" class="bp-tpl-n-desc" placeholder="岗位职责与契约摘要">
                <select class="bp-tpl-n-type">
                    <option value="internal">执行: 内部 VCP Agent</option>
                    <option value="external:agy">执行: 外部 AGY CLI</option>
                    <option value="external:minimax-code">执行: 外部 MiniMax Code</option>
                </select>
                <select class="bp-tpl-n-master"></select>
            </div>
        `;
        const nameEl = box.querySelector('.bp-tpl-n-name');
        const parentEl = box.querySelector('.bp-tpl-n-parent');
        const isoEl = box.querySelector('.bp-tpl-n-iso');
        const descEl = box.querySelector('.bp-tpl-n-desc');
        const typeEl = box.querySelector('.bp-tpl-n-type');
        const masterEl = box.querySelector('.bp-tpl-n-master');

        nameEl.value = item.name || '';
        descEl.value = item.description || '';
        isoEl.value = item.isolationMode || 'auto';
        typeEl.value = item.nodeType === 'external'
            ? `external:${item.adapter === 'minimax-code' ? 'minimax-code' : 'agy'}`
            : 'internal';

        const rootOpt = document.createElement('option');
        rootOpt.value = '';
        rootOpt.textContent = '父节点: N0 总控入口';
        parentEl.appendChild(rootOpt);
        draftTplNodes.forEach((other, oIdx) => {
            if (oIdx === idx) return;
            const opt = document.createElement('option');
            opt.value = other.key;
            opt.textContent = `父节点: ${other.name || `节点 ${oIdx + 1}`}`;
            parentEl.appendChild(opt);
        });
        parentEl.value = item.parentKey && draftTplNodes.some((o, oIdx) => oIdx !== idx && o.key === item.parentKey)
            ? item.parentKey
            : '';

        const noMaster = document.createElement('option');
        noMaster.value = '';
        noMaster.textContent = '大师卡: 不挂载';
        masterEl.appendChild(noMaster);
        for (const m of masters) {
            const opt = document.createElement('option');
            opt.value = m.id;
            opt.textContent = `大师卡: ${m.name}`;
            masterEl.appendChild(opt);
        }
        masterEl.value = item.masterId || '';

        nameEl.addEventListener('input', () => { item.name = nameEl.value; });
        descEl.addEventListener('input', () => { item.description = descEl.value; });
        parentEl.addEventListener('change', () => { item.parentKey = parentEl.value || null; });
        isoEl.addEventListener('change', () => { item.isolationMode = isoEl.value; });
        typeEl.addEventListener('change', () => {
            if (typeEl.value.startsWith('external:')) {
                item.nodeType = 'external';
                item.adapter = typeEl.value.split(':')[1] || 'agy';
                if (!item.externalMode) item.externalMode = 'analyze';
            } else {
                item.nodeType = 'internal';
                item.adapter = '';
            }
        });
        masterEl.addEventListener('change', () => { item.masterId = masterEl.value; });
        box.querySelector('.bp-tpl-n-del').addEventListener('click', () => {
            const removedKey = item.key;
            draftTplNodes.splice(idx, 1);
            draftTplNodes.forEach((n) => { if (n.parentKey === removedKey) n.parentKey = null; });
            renderTemplateNodeRows();
        });
        listEl.appendChild(box);
    });
}

function openTemplateDialog(existingTpl = null) {
    const dlg = $('bp-template-dialog');
    if (!dlg) return;
    populateMasterSelect($('bp-tpl-root-master'), '不预设总控大师卡');
    setFeedback($('bp-tpl-dialog-feedback'), '');
    if (existingTpl) {
        if ($('bp-tpl-dialog-title')) {
            $('bp-tpl-dialog-title').textContent = existingTpl.source === 'builtin'
                ? `基于系统模板新建 / 另存：${existingTpl.name}`
                : `编辑工作模板：${existingTpl.name}`;
        }
        if ($('bp-tpl-edit-id')) $('bp-tpl-edit-id').value = existingTpl.source === 'user' ? existingTpl.id : '';
        if ($('bp-tpl-name')) $('bp-tpl-name').value = existingTpl.source === 'builtin' ? `${existingTpl.name}（自定义版）` : existingTpl.name;
        if ($('bp-tpl-summary')) $('bp-tpl-summary').value = existingTpl.summary || '';
        if ($('bp-tpl-goal')) $('bp-tpl-goal').value = existingTpl.goal || '';
        if ($('bp-tpl-root-master')) $('bp-tpl-root-master').value = existingTpl.rootMasterId || '';
        draftTplNodes = (Array.isArray(existingTpl.nodes) ? existingTpl.nodes : []).map((n, i) => ({
            key: n.key || `tpl_n_${i + 1}`,
            parentKey: n.parentKey || null,
            name: n.name || '',
            description: n.description || '',
            nodeType: n.nodeType === 'external' ? 'external' : 'internal',
            adapter: n.nodeType === 'external' ? (n.adapter || 'agy') : '',
            externalMode: n.externalMode || 'analyze',
            isolationMode: n.isolationMode || 'auto',
            masterId: n.masterId || '',
            skillIds: Array.isArray(n.skillIds) ? [...n.skillIds] : [],
        }));
    } else {
        if ($('bp-tpl-dialog-title')) $('bp-tpl-dialog-title').textContent = '新建工作模板';
        if ($('bp-tpl-edit-id')) $('bp-tpl-edit-id').value = '';
        if ($('bp-tpl-name')) $('bp-tpl-name').value = '';
        if ($('bp-tpl-summary')) $('bp-tpl-summary').value = '';
        if ($('bp-tpl-goal')) $('bp-tpl-goal').value = '';
        if ($('bp-tpl-root-master')) $('bp-tpl-root-master').value = '';
        draftTplNodes = [
            {
                key: 'step_1',
                parentKey: null,
                name: '需求与契约拆解',
                description: '明确任务范围与核心输入输出路径',
                nodeType: 'internal',
                isolationMode: 'shared',
                masterId: '',
                skillIds: ['skill_contract_handoff'],
            },
        ];
    }
    renderTemplateNodeRows();
    if (!dlg.open) dlg.showModal();
    $('bp-tpl-name')?.focus();
}

function renderHomeTemplatePreview(templateId = '') {
    const box = $('bp-home-tpl-preview');
    const titleEl = $('bp-home-tpl-preview-title');
    const treeEl = $('bp-home-tpl-preview-tree');
    if (!box || !treeEl) return;
    const cleanId = typeof templateId === 'string' ? templateId.trim() : '';
    const tpl = cleanId ? cachedPacks.find((p) => p && p.kind === 'template' && p.id === cleanId) : null;
    if (!tpl) {
        box.hidden = true;
        treeEl.innerHTML = '';
        return;
    }
    box.hidden = false;
    if (titleEl) {
        const nodesCount = Array.isArray(tpl.nodes) ? tpl.nodes.length : 0;
        titleEl.textContent = `模板「${tpl.name}」树预览（N0 + ${nodesCount} 节点）`;
    }
    treeEl.innerHTML = '';
    const rootRow = document.createElement('div');
    rootRow.className = 'bp-tpl-tree-row';
    rootRow.textContent = `N0 总控入口${tpl.rootMasterId ? `（大师: ${tpl.rootMasterId}）` : ''}`;
    treeEl.appendChild(rootRow);

    const tplNodes = Array.isArray(tpl.nodes) ? tpl.nodes : [];
    const byParent = new Map();
    const keySet = new Set(tplNodes.map((n) => n.key).filter(Boolean));
    for (const n of tplNodes) {
        const pk = n.parentKey && keySet.has(n.parentKey) ? n.parentKey : '__root__';
        if (!byParent.has(pk)) byParent.set(pk, []);
        byParent.get(pk).push(n);
    }
    const walk = (pk, depth) => {
        for (const n of (byParent.get(pk) || [])) {
            const row = document.createElement('div');
            row.className = 'bp-tpl-tree-row';
            row.style.paddingLeft = `${depth * 14}px`;
            const flags = [];
            if (n.nodeType === 'external') flags.push(getExternalAdapterShortLabel(n.adapter || 'agy'));
            if (n.isolationMode === 'isolated') flags.push('隔离编码');
            const badge = flags.length ? ` [${flags.join('·')}]` : '';
            row.textContent = `└─ ${n.name}${badge}${n.description ? ` — ${n.description}` : ''}`;
            treeEl.appendChild(row);
            if (n.key) walk(n.key, depth + 1);
        }
    };
    walk('__root__', 1);
}

function renderHomeTemplates() {
    const listEl = $('bp-home-templates-list');
    if (!listEl) return;
    const selectedId = $('bp-work-template')?.value?.trim() || '';
    const templates = cachedPacks.filter((p) => p && p.kind === 'template');
    listEl.innerHTML = '';
    if (!templates.length) {
        listEl.innerHTML = '<p class="bp-empty-hint">暂无工作模板，点击右上角「+ 新建模板」创建。</p>';
        renderHomeTemplatePreview('');
        return;
    }
    for (const tpl of templates) {
        const card = document.createElement('div');
        card.className = `bp-tpl-home-card${tpl.id === selectedId ? ' is-selected' : ''}`;
        const cnt = Array.isArray(tpl.nodes) ? tpl.nodes.length : 0;
        const srcText = tpl.source === 'user' ? '用户模板' : '系统预设';
        card.innerHTML = `
            <div class="bp-tpl-home-main">
                <div class="bp-tpl-home-title">
                    <span></span>
                    <span class="bp-pack-badge" data-source="${tpl.source}">${srcText}</span>
                    <span class="bp-mono bp-ext-model-hint">${cnt} 节点</span>
                </div>
                <div class="bp-tpl-home-meta"></div>
            </div>
            <div class="bp-tpl-home-acts"></div>
        `;
        card.querySelector('.bp-tpl-home-title > span').textContent = tpl.name;
        card.querySelector('.bp-tpl-home-meta').textContent = tpl.summary || tpl.goal || '无摘要说明';
        card.addEventListener('click', () => {
            const sel = $('bp-work-template');
            if (!sel) return;
            sel.value = sel.value === tpl.id ? '' : tpl.id;
            sel.dispatchEvent(new Event('change'));
        });

        const acts = card.querySelector('.bp-tpl-home-acts');
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'bp-cmd-btn bp-mini-link';
        editBtn.textContent = tpl.source === 'user' ? '编辑' : '复制新建';
        editBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            openTemplateDialog(tpl);
        });
        acts.appendChild(editBtn);

        if (tpl.source === 'user') {
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'bp-cmd-btn bp-mini-link';
            delBtn.textContent = '删除';
            delBtn.addEventListener('click', async (event) => {
                event.stopPropagation();
                const res = await api?.blueprintDeletePack?.({ kind: 'template', id: tpl.id });
                if (!res?.success) {
                    setFeedback($('bp-home-feedback'), res?.message || '删除模板失败', 'error');
                    return;
                }
                if (Array.isArray(res.data?.packs)) {
                    cachedPacks = res.data.packs;
                    populatePackSelectors();
                }
                setFeedback($('bp-home-feedback'), `已删除模板「${tpl.name}」`, 'ok');
            });
            acts.appendChild(delBtn);
        }
        listEl.appendChild(card);
    }
    renderHomeTemplatePreview(selectedId);
}

function populatePackSelectors() {
    const tplSelect = $('bp-work-template');
    if (tplSelect) {
        const prev = tplSelect.value;
        tplSelect.innerHTML = '';
        const blankOpt = document.createElement('option');
        blankOpt.value = '';
        blankOpt.textContent = '空白蓝图工作（仅创建 N0 总控入口）';
        tplSelect.appendChild(blankOpt);
        const templates = cachedPacks.filter((p) => p && p.kind === 'template');
        for (const tpl of templates) {
            const opt = document.createElement('option');
            opt.value = tpl.id;
            const cnt = Array.isArray(tpl.nodes) ? tpl.nodes.length : 0;
            opt.textContent = `${tpl.name}（预设 ${cnt} 节点）`;
            tplSelect.appendChild(opt);
        }
        if (prev && templates.some((t) => t.id === prev)) {
            tplSelect.value = prev;
        }
    }
    renderHomeTemplates();
    populateMasterSelect($('bp-node-master'));
    populateMasterSelect($('bp-tpl-root-master'), '不预设总控大师卡');
    if (!activeWork) {
        renderSkillCheckboxes($('bp-node-skills'), []);
    }
}

async function updateSelectedNodePacks(patch = {}) {
    if (!activeWork || !selectedNodeId || !api?.blueprintUpdateNodePacks) return;
    const res = await api.blueprintUpdateNodePacks({
        workspacePath: activeWork.workspace.path,
        workId: activeWork.id,
        nodeId: selectedNodeId,
        ...patch,
    });
    if (!res?.success) {
        setFeedback($('bp-packs-feedback'), res?.message || '更新大师卡/技能包失败', 'error');
        setFeedback($('bp-studio-feedback'), res?.message || '更新大师卡/技能包失败', 'error');
        return;
    }
    if (res.data?.state) {
        activeWork = res.data.state;
        renderCanvasNodes();
        const cur = activeWork.nodes?.find((n) => n.id === selectedNodeId);
        if (cur) syncDrawerHeader(cur);
    }
    setFeedback($('bp-packs-feedback'), '已更新当前节点挂载（按需自动注入）', 'ok');
    setFeedback($('bp-studio-feedback'), '已更新节点大师卡与技能包挂载（按需自动注入）', 'ok');
}

function updatePacksBadge(node) {
    const badge = $('bp-drawer-packs-count');
    if (!badge) return;
    const count = (node?.masterId ? 1 : 0) + (Array.isArray(node?.skillIds) ? node.skillIds.length : 0);
    badge.dataset.count = String(count);
    badge.textContent = String(count);
}

function renderDrawerPacks(node = null) {
    const currentNode = node || activeWork?.nodes?.find((n) => n.id === selectedNodeId) || null;
    updatePacksBadge(currentNode);

    if (activePackTab !== 'skill' && activePackTab !== 'master') {
        activePackTab = 'skill';
    }
    const skillCountAll = cachedPacks.filter((p) => p && p.kind === 'skill').length;
    const masterCountAll = cachedPacks.filter((p) => p && p.kind === 'master').length;
    const countLabel = { skill: `技能包 (${skillCountAll})`, master: `大师卡 (${masterCountAll})` };
    document.querySelectorAll('.bp-packs-tab[data-pack-tab]').forEach((btn) => {
        const k = btn.dataset.packTab;
        btn.classList.toggle('is-active', k === activePackTab);
        if (countLabel[k]) btn.textContent = countLabel[k];
    });

    if ($('bp-packs-scope-summary')) {
        if (!currentNode) {
            $('bp-packs-scope-summary').textContent = '请先选中节点后再按需启用技能规范与大师人设';
        } else {
            const masterName = currentNode.masterId
                ? (cachedPacks.find((p) => p && p.kind === 'master' && p.id === currentNode.masterId)?.name || currentNode.masterId)
                : '';
            const nSkills = Array.isArray(currentNode.skillIds) ? currentNode.skillIds.length : 0;
            const nodeTitle = `${currentNode.code || ''} ${currentNode.name}`.trim();
            const parts = [];
            if (masterName) parts.push(`大师：${masterName}`);
            if (nSkills > 0) parts.push(`已启用 ${nSkills} 个技能`);
            $('bp-packs-scope-summary').textContent = parts.length > 0
                ? `${nodeTitle} · ${parts.join(' · ')}`
                : `${nodeTitle} · 暂未挂载大师卡或技能包`;
        }
    }

    const listEl = $('bp-packs-list');
    if (!listEl) return;
    const kw = $('bp-packs-search')?.value?.trim().toLowerCase() || '';
    const items = cachedPacks.filter((p) => {
        if (!p || p.kind !== activePackTab) return false;
        if (!kw) return true;
        return `${p.name} ${p.id} ${p.summary || ''} ${p.content || ''}`.toLowerCase().includes(kw);
    });
    listEl.innerHTML = '';
    if (!items.length) {
        listEl.innerHTML = kw
            ? '<p class="bp-empty-hint">未找到匹配该关键词的提示包。</p>'
            : '<p class="bp-empty-hint">该分类暂无提示包，可点击右上角「导入」或「新建」添加。</p>';
        return;
    }

    const activeSkillSet = new Set(Array.isArray(currentNode?.skillIds) ? currentNode.skillIds : []);
    for (const pack of items) {
        const isMountedMaster = pack.kind === 'master' && currentNode?.masterId === pack.id;
        const isEnabledSkill = pack.kind === 'skill' && activeSkillSet.has(pack.id);
        const isEnabled = isMountedMaster || isEnabledSkill;
        const card = document.createElement('div');
        card.className = `bp-pack-card${isEnabled ? ' is-enabled' : ''}`;
        const badgeLabel = pack.source === 'user'
            ? (pack.overridesBuiltin ? '用户覆写' : '用户新建')
            : '系统内置';
        card.innerHTML = `
            <div class="bp-pack-card-head">
                <div class="bp-pack-card-title">
                    <strong></strong>
                    <span class="bp-pack-badge" data-source="${pack.source}"></span>
                    <span class="bp-mono bp-ext-model-hint"></span>
                </div>
                <div class="bp-pack-card-actions"></div>
            </div>
            <p class="bp-art-summary"></p>
            <pre class="bp-pack-card-preview"></pre>
        `;
        card.querySelector('strong').textContent = pack.name;
        card.querySelector('.bp-pack-badge').textContent = badgeLabel;
        card.querySelector('.bp-ext-model-hint').textContent = pack.id;
        card.querySelector('.bp-art-summary').textContent = pack.summary || (pack.sourcePath ? `来源：${pack.sourcePath}` : '无摘要');
        card.querySelector('.bp-pack-card-preview').textContent = pack.content || '';

        const actRow = card.querySelector('.bp-pack-card-actions');
        if (pack.kind === 'master' && currentNode) {
            const toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.className = `bp-cmd-btn bp-mini-link${isMountedMaster ? '' : ' bp-cmd-primary'}`;
            toggleBtn.textContent = isMountedMaster ? '已挂载 · 取消' : '挂载此大师卡';
            toggleBtn.addEventListener('click', () => {
                void updateSelectedNodePacks({ masterId: isMountedMaster ? '' : pack.id });
            });
            actRow.appendChild(toggleBtn);
        } else if (pack.kind === 'skill' && currentNode) {
            const toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.className = `bp-cmd-btn bp-mini-link${isEnabledSkill ? '' : ' bp-cmd-primary'}`;
            toggleBtn.textContent = isEnabledSkill ? '停用此 Skill' : '启用到本节点';
            toggleBtn.addEventListener('click', () => {
                const next = new Set(Array.isArray(currentNode.skillIds) ? currentNode.skillIds : []);
                if (isEnabledSkill) next.delete(pack.id);
                else next.add(pack.id);
                void updateSelectedNodePacks({ skillIds: [...next] });
            });
            actRow.appendChild(toggleBtn);
        }

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'bp-cmd-btn bp-mini-link';
        editBtn.textContent = pack.source === 'builtin' ? '覆写' : '编辑';
        editBtn.addEventListener('click', () => {
            if ($('bp-pack-editor')) $('bp-pack-editor').hidden = false;
            if ($('bp-pack-edit-id')) $('bp-pack-edit-id').value = pack.id;
            if ($('bp-pack-edit-name')) $('bp-pack-edit-name').value = pack.name;
            if ($('bp-pack-edit-summary')) $('bp-pack-edit-summary').value = pack.summary || '';
            if ($('bp-pack-edit-content')) $('bp-pack-edit-content').value = pack.content || '';
        });
        actRow.appendChild(editBtn);

        if (pack.source === 'user') {
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'bp-cmd-btn bp-mini-link';
            delBtn.textContent = pack.overridesBuiltin ? '恢复默认' : '删除';
            delBtn.addEventListener('click', async () => {
                const res = await api?.blueprintDeletePack?.({ kind: pack.kind, id: pack.id });
                if (!res?.success) {
                    setFeedback($('bp-packs-feedback'), res?.message || '删除失败', 'error');
                    return;
                }
                if (Array.isArray(res.data?.packs)) {
                    cachedPacks = res.data.packs;
                    populatePackSelectors();
                    renderDrawerPacks();
                    renderCanvasNodes();
                }
                setFeedback($('bp-packs-feedback'), pack.overridesBuiltin ? '已恢复系统默认提示包' : '已删除用户提示包', 'ok');
            });
            actRow.appendChild(delBtn);
        }
        listEl.appendChild(card);
    }
}

async function loadPacks() {
    if (!api?.blueprintListPacks) return;
    const res = await api.blueprintListPacks({});
    if (res?.success && Array.isArray(res.data)) {
        cachedPacks = res.data;
        populatePackSelectors();
        if (activeWork) {
            renderCanvasNodes();
            const cur = activeWork.nodes?.find((n) => n.id === selectedNodeId);
            if (cur) renderDrawerPacks(cur);
        }
    }
}

function populateExtModelSelect(adapter = getSelectedExtAdapter()) {
    const select = $('bp-ext-model');
    const hintEl = $('bp-ext-model-hint');
    if (!select) return;
    const prevValue = select.value;
    const models = cachedExternalModelsByAdapter.get(adapter) || [];
    const modelsState = externalModelsStateByAdapter.get(adapter) || { cacheKey: '', loading: false, error: '', source: '' };
    select.innerHTML = '';

    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = `跟随 ${getExternalAdapterDisplayName(adapter)} 默认模型`;
    select.appendChild(defOpt);

    for (const item of models) {
        if (!item?.id) continue;
        const opt = document.createElement('option');
        opt.value = item.id;
        opt.textContent = item.name && item.name !== item.id
            ? `${item.name} (${item.id})`
            : item.id;
        select.appendChild(opt);
    }
    if (prevValue && !models.some((m) => m.id === prevValue)) {
        const extra = document.createElement('option');
        extra.value = prevValue;
        extra.textContent = prevValue;
        select.appendChild(extra);
    }
    select.value = prevValue || '';
    syncExternalEffortControl(adapter);

    if (hintEl) {
        if (modelsState.loading) {
            hintEl.textContent = `正在从 ${getExternalAdapterDisplayName(adapter)} 拉取…`;
        } else if (modelsState.error) {
            hintEl.textContent = `拉取异常：${modelsState.error}`;
        } else if (models.length > 0) {
            const extraTag = modelsState.source ? ` · ${modelsState.source}` : '';
            hintEl.textContent = `已获取 ${models.length} 个模型${extraTag}`;
        } else {
            hintEl.textContent = '';
        }
    }
}

async function loadExternalModels({ adapter = getSelectedExtAdapter(), forceRefresh = false } = {}) {
    const isCurrentFormAdapter = adapter === getSelectedExtAdapter();
    const binPath = isCurrentFormAdapter ? ($('bp-ext-bin')?.value?.trim() || '') : '';
    const proxyUrl = isCurrentFormAdapter ? ($('bp-ext-proxy')?.value?.trim() || '') : '';
    const cacheKey = `${adapter}|${binPath}|${proxyUrl}`;
    const existingModels = cachedExternalModelsByAdapter.get(adapter) || [];
    const existingState = externalModelsStateByAdapter.get(adapter);
    if (!forceRefresh && existingState?.cacheKey === cacheKey && existingModels.length > 0) {
        if (isCurrentFormAdapter) populateExtModelSelect(adapter);
        return existingModels;
    }
    externalModelsStateByAdapter.set(adapter, { cacheKey, loading: true, error: '', source: '' });
    if (isCurrentFormAdapter) populateExtModelSelect(adapter);
    try {
        const res = await api?.blueprintListExternalModels?.({
            adapter,
            binPath,
            proxyUrl,
            workspacePath: activeWork?.workspace?.path || '',
            forceRefresh,
        });
        const data = res?.success ? res.data : null;
        if (data?.success && Array.isArray(data.models)) {
            cachedExternalModelsByAdapter.set(adapter, data.models);
            externalModelsStateByAdapter.set(adapter, {
                cacheKey,
                loading: false,
                error: data.warning || '',
                source: data.minimaxModelSource || '',
            });
        } else {
            externalModelsStateByAdapter.set(adapter, {
                cacheKey,
                loading: false,
                error: data?.error || res?.message || '无法拉取模型列表',
                source: '',
            });
        }
    } catch (error) {
        externalModelsStateByAdapter.set(adapter, {
            cacheKey,
            loading: false,
            error: error?.message || '拉取模型失败',
            source: '',
        });
    }
    if (adapter === getSelectedExtAdapter()) populateExtModelSelect(adapter);
    if (activeWork && selectedNodeId) {
        const current = activeWork.nodes?.find((n) => n.id === selectedNodeId);
        if (current?.nodeType === 'external' && (current.external?.adapter || 'agy') === adapter) {
            populateDrawerModelSelect(current);
            populateInfoModelEditor(current);
        }
    }
    return cachedExternalModelsByAdapter.get(adapter) || [];
}

async function loadWorkspaces() {
    const select = $('bp-workspace-select');
    if (!select || !api?.blueprintListWorkspaces) return;
    const res = await api.blueprintListWorkspaces();
    if (!res?.success) {
        setFeedback($('bp-home-feedback'), res?.message || '读取工作区失败', 'error');
        return;
    }
    const all = Array.isArray(res.data?.workspaces) ? res.data.workspaces : [];
    const enabled = all.filter((ws) => ws && ws.enabled);
    const activeId = res.data?.activeWorkspaceId || null;
    cachedWorkspaces = enabled;

    const prevValue = select.value;
    select.innerHTML = '';
    if (!enabled.length) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = '暂无已启用的 VCPChat 工作区，请先在主窗口添加并启用';
        select.appendChild(opt);
        renderWorkspaceWorks([]);
        return;
    }
    for (const ws of enabled) {
        const opt = document.createElement('option');
        opt.value = ws.id;
        const label = ws.alias ? `${ws.alias} — ${ws.path}` : ws.path;
        opt.textContent = ws.id === activeId ? `★ ${label}` : label;
        select.appendChild(opt);
    }
    if (prevValue && enabled.some((ws) => ws.id === prevValue)) {
        select.value = prevValue;
    } else if (activeId && enabled.some((ws) => ws.id === activeId)) {
        select.value = activeId;
    }
    await loadWorksForSelectedWorkspace();
}

function renderWorkspaceWorks(works) {
    const list = $('bp-workspace-works-list');
    const emptyEl = $('bp-ws-works-empty');
    const countEl = $('bp-ws-work-count');
    if (!list || !emptyEl) return;
    list.innerHTML = '';
    if (countEl) countEl.textContent = String(works.length);
    emptyEl.hidden = works.length > 0;
    for (const work of works) {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'bp-work-row';
        btn.innerHTML = '<strong></strong><span></span>';
        btn.querySelector('strong').textContent = work.name;
        btn.querySelector('span').textContent = `总控 ${work.controlAgentName || '未定'} · ${work.nodeCount || 0} 节点 · ${work.id}`;
        btn.addEventListener('click', () => void openWork({
            workspaceId: work.workspaceId,
            workspacePath: work.workspacePath,
            workId: work.id,
        }));
        li.appendChild(btn);
        list.appendChild(li);
    }
}

async function loadWorksForSelectedWorkspace() {
    const workspaceId = $('bp-workspace-select')?.value?.trim();
    if (!workspaceId || !api?.blueprintListWorks) {
        renderWorkspaceWorks([]);
        return;
    }
    const res = await api.blueprintListWorks(workspaceId);
    renderWorkspaceWorks(res?.success && Array.isArray(res.data) ? res.data : []);
}

async function loadRecentWorks() {
    const section = $('bp-recent-section');
    const list = $('bp-recent-list');
    if (!section || !list || !api?.blueprintListRecentWorks) return;
    const res = await api.blueprintListRecentWorks();
    const items = res?.success && Array.isArray(res.data) ? res.data : [];
    list.innerHTML = '';
    section.hidden = items.length === 0;
    for (const item of items) {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'bp-work-row';
        btn.disabled = !item.exists;
        btn.innerHTML = '<strong></strong><span></span>';
        btn.querySelector('strong').textContent = item.exists
            ? `[${item.workspaceAlias || '工作区'}] ${item.name}`
            : `${item.name}（文件缺失）`;
        btn.querySelector('span').textContent = `${item.workspacePath} · ${item.id}`;
        btn.addEventListener('click', () => void openWork({
            workspacePath: item.workspacePath,
            workId: item.id,
        }));
        li.appendChild(btn);
        list.appendChild(li);
    }
}

/* ---------- 画布平移与缩放 ---------- */
function applyCanvasTransform() {
    const stage = $('bp-stage-layer');
    const zoomLabel = $('bp-zoom-label');
    if (stage) {
        stage.style.transform = `translate(${panX}px, ${panY}px) scale(${zoomScale})`;
    }
    if (zoomLabel) {
        zoomLabel.textContent = `${Math.round(zoomScale * 100)}%`;
    }
}

function resetCanvasView() {
    panX = 0;
    panY = 0;
    zoomScale = 1;
    applyCanvasTransform();
    requestAnimationFrame(drawBlueprintWires);
}

function wireCanvasPanZoom() {
    const viewport = $('bp-canvas-viewport');
    if (!viewport) return;

    let dragging = false;
    let startClientX = 0;
    let startClientY = 0;
    let originPanX = 0;
    let originPanY = 0;

    viewport.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        if (event.target.closest('.bp-preview-pane, .bp-node-card, .bp-root-card, .bp-add-slot, .bp-zoom-hud, .bp-canvas-toast, button, input, label, select, textarea')) {
            return;
        }
        dragging = true;
        startClientX = event.clientX;
        startClientY = event.clientY;
        originPanX = panX;
        originPanY = panY;
        viewport.classList.add('is-panning');
        viewport.setPointerCapture?.(event.pointerId);
    });

    viewport.addEventListener('pointermove', (event) => {
        if (!dragging) return;
        panX = originPanX + (event.clientX - startClientX);
        panY = originPanY + (event.clientY - startClientY);
        applyCanvasTransform();
    });

    const stopDrag = () => {
        if (!dragging) return;
        dragging = false;
        viewport.classList.remove('is-panning');
    };
    viewport.addEventListener('pointerup', stopDrag);
    viewport.addEventListener('pointercancel', stopDrag);

    viewport.addEventListener('wheel', (event) => {
        if (event.target.closest('.bp-preview-pane, .bp-zoom-hud, .bp-canvas-toast')) {
            return;
        }
        if (event.ctrlKey || event.metaKey) {
            event.preventDefault();
            const factor = event.deltaY < 0 ? 1.1 : 0.9;
            zoomScale = Math.max(0.5, Math.min(1.8, Number((zoomScale * factor).toFixed(3))));
            applyCanvasTransform();
        } else {
            panX -= event.deltaX;
            panY -= event.deltaY;
            applyCanvasTransform();
        }
    }, { passive: false });

    $('bp-zoom-in')?.addEventListener('click', () => {
        zoomScale = Math.min(1.8, Number((zoomScale + 0.15).toFixed(2)));
        applyCanvasTransform();
    });
    $('bp-zoom-out')?.addEventListener('click', () => {
        zoomScale = Math.max(0.5, Number((zoomScale - 0.15).toFixed(2)));
        applyCanvasTransform();
    });
    $('bp-zoom-reset')?.addEventListener('click', resetCanvasView);
}

function wireDrawerResizer() {
    const resizer = $('bp-drawer-resizer');
    const drawer = $('bp-drawer');
    if (!resizer || !drawer) return;
    let active = false;
    resizer.addEventListener('pointerdown', (event) => {
        active = true;
        resizer.setPointerCapture?.(event.pointerId);
        event.preventDefault();
    });
    resizer.addEventListener('pointermove', (event) => {
        if (!active) return;
        const width = Math.max(340, Math.min(window.innerWidth * 0.72, event.clientX));
        drawer.style.width = `${Math.round(width)}px`;
        drawer.style.flexBasis = `${Math.round(width)}px`;
        requestAnimationFrame(drawBlueprintWires);
    });
    const endResize = () => { active = false; };
    resizer.addEventListener('pointerup', endResize);
    resizer.addEventListener('pointercancel', endResize);
}

/* ---------- 多层正交工程连线绘制（任意父 -> 子） ---------- */
function drawBlueprintWires() {
    const svg = $('bp-wires');
    const stage = $('bp-stage-layer');
    if (!svg || !stage || $('bp-studio-view')?.hidden) return;

    const stageRect = stage.getBoundingClientRect();
    const inv = 1 / (zoomScale || 1);
    const cardMap = new Map();
    stage.querySelectorAll('.bp-node-card[data-node-id]').forEach((card) => {
        cardMap.set(card.dataset.nodeId, card);
    });

    const isHorizontal = (activeWork?.settings?.canvasDirection || 'vertical') === 'horizontal';
    svg.innerHTML = '';
    for (const card of cardMap.values()) {
        const parentId = card.dataset.parentId;
        if (!parentId) continue;
        const parentCard = cardMap.get(parentId);
        if (!parentCard) continue;

        const pRect = parentCard.getBoundingClientRect();
        const cRect = card.getBoundingClientRect();
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        if (isHorizontal) {
            const startX = (pRect.right - stageRect.left) * inv;
            const startY = (pRect.top - stageRect.top + pRect.height / 2) * inv;
            const endX = (cRect.left - stageRect.left) * inv;
            const endY = (cRect.top - stageRect.top + cRect.height / 2) * inv;
            const midX = Math.round(startX + (endX - startX) * 0.55);
            path.setAttribute('d', `M ${startX} ${startY} H ${midX} V ${endY} H ${endX}`);
        } else {
            const startX = (pRect.left - stageRect.left + pRect.width / 2) * inv;
            const startY = (pRect.bottom - stageRect.top) * inv;
            const endX = (cRect.left - stageRect.left + cRect.width / 2) * inv;
            const endY = (cRect.top - stageRect.top) * inv;
            const midY = Math.round(startY + (endY - startY) * 0.58);
            path.setAttribute('d', `M ${startX} ${startY} V ${midY} H ${endX} V ${endY}`);
        }
        if (card.classList.contains('is-proposal-preview')) {
            path.classList.add('bp-wire-preview');
        }
        if (card.classList.contains('is-selected') || parentCard.classList.contains('is-selected')) {
            path.classList.add('is-active');
        }
        svg.appendChild(path);
    }

    // S1.6：绘制跨节点制品依赖有向虚线（Producer -> Consumer，过期时亮黄警示）
    const artifacts = Array.isArray(activeWork?.artifacts) ? activeWork.artifacts : [];
    const nodeById = new Map((activeWork?.nodes || []).map((n) => [n.id, n]));
    const drawnPairs = new Set();
    for (const art of artifacts) {
        if (!art?.ownerNodeId) continue;
        const fromCard = cardMap.get(art.ownerNodeId);
        if (!fromCard) continue;
        for (const consumerId of art.consumerNodeIds || []) {
            if (consumerId === art.ownerNodeId) continue;
            const pairKey = `${art.ownerNodeId}->${consumerId}`;
            if (drawnPairs.has(pairKey)) continue;
            const toCard = cardMap.get(consumerId);
            if (!toCard) continue;
            drawnPairs.add(pairKey);

            const consumer = nodeById.get(consumerId);
            const isStale = art.status === 'stale' || Boolean(
                consumer?.staleReasons?.some((r) => r.ownerNodeId === art.ownerNodeId || r.viaNodeId === art.ownerNodeId || r.artifactId === art.id)
            );
            const fRect = fromCard.getBoundingClientRect();
            const tRect = toCard.getBoundingClientRect();
            const x1 = (fRect.right - stageRect.left) * inv;
            const y1 = (fRect.top - stageRect.top + fRect.height * 0.45) * inv;
            const x2 = (tRect.left - stageRect.left) * inv;
            const y2 = (tRect.top - stageRect.top + tRect.height * 0.45) * inv;
            const dx = Math.max(36, Math.abs(x2 - x1) * 0.45);
            const depPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            depPath.setAttribute('d', `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`);
            depPath.classList.add('bp-wire-dep');
            if (isStale) depPath.classList.add('bp-wire-stale');
            svg.appendChild(depPath);
        }
    }
}

function updateHealthStrip(nodes) {
    let running = 0;
    let waiting = 0;
    let idle = 0;
    for (const n of nodes) {
        if (n.status === 'running') running += 1;
        else if (n.status === 'waiting') waiting += 1;
        else if (n.status === 'idle') idle += 1;
    }
    $('bp-count-running').textContent = String(running);
    $('bp-count-waiting').textContent = String(waiting);
    $('bp-count-idle').textContent = String(idle);

    const pendingInboxCount = Array.isArray(activeWork?.inbox)
        ? activeWork.inbox.filter((item) => item && item.status === 'pending').length
        : 0;
    const pendingPropCount = Array.isArray(activeWork?.proposals)
        ? activeWork.proposals.filter((p) => p && p.status === 'pending').length
        : 0;
    const pendingCount = pendingInboxCount + pendingPropCount;
    const inboxPill = $('bp-topbar-inbox');
    if (inboxPill) {
        inboxPill.dataset.hasPending = pendingCount > 0 ? 'true' : 'false';
        if ($('bp-topbar-inbox-count')) $('bp-topbar-inbox-count').textContent = String(pendingCount);
    }
}

function buildNodeCard(node) {
    const isRoot = node.role === 'root' || node.id === 'node_root';
    const isExternal = node.nodeType === 'external';
    const card = document.createElement('article');
    card.className = `bp-node-card${isRoot ? ' is-root' : ''}${isExternal ? ' is-external' : ''}`;
    card.dataset.nodeId = node.id;
    card.dataset.nodeType = isExternal ? 'external' : 'internal';
    if (node.parentId) card.dataset.parentId = node.parentId;
    card.dataset.status = node.status || 'idle';
    if (node.id === selectedNodeId) card.classList.add('is-selected');

    const roleTag = isRoot ? 'PLAN' : (isExternal ? getExternalAdapterShortLabel(node.external?.adapter || 'agy') : 'AGENT');
    const codeLabel = `${roleTag} ${node.code || ''}`.trim();
    const agentObj = cachedAgents.find((a) => a.id === node.agentId);
    const extAdapterName = getExternalAdapterDisplayName(node.external?.adapter || 'agy');
    const modelLabel = isExternal
        ? (node.external?.model || node.model || (node.external?.effort ? `默认 · 力度:${node.external.effort}` : `${extAdapterName} 默认模型`))
        : (node.model || (agentObj?.model ? `默认:${agentObj.model}` : '默认模型'));

    card.innerHTML = `
        <div class="bp-node-spine">${statusIconSvg(node.status)}</div>
        <div class="bp-node-body">
            <header class="bp-node-head">
                <span class="bp-node-num"></span>
                <span class="bp-node-head-tools">
                    <span class="bp-status-chip"></span>
                </span>
            </header>
            <div class="bp-node-identity">
                <h4 class="bp-node-title"></h4>
            </div>
            <div class="bp-node-identity">
                <span class="bp-chip bp-chip-agent"></span>
                <span class="bp-chip bp-chip-model"></span>
            </div>
            <p class="bp-node-desc"></p>
            <footer class="bp-node-foot">
                <span class="bp-node-meta-foot"></span>
                <div class="bp-card-btns">
                    <button type="button" class="bp-card-act"></button>
                </div>
            </footer>
        </div>
    `;

    card.querySelector('.bp-node-num').textContent = codeLabel;
    card.querySelector('.bp-node-title').textContent = node.name;
    const chip = card.querySelector('.bp-status-chip');
    chip.textContent = formatStatus(node.status);
    chip.dataset.status = node.status || 'idle';

    // N13：卡片头部工具区的心流锁开关（外部 CLI 节点禁用）。
    const lockState = flowlockLockState(node);
    const lockBtn = document.createElement('button');
    lockBtn.type = 'button';
    lockBtn.className = 'bp-card-lock';
    lockBtn.dataset.lock = lockState;
    lockBtn.dataset.nodeId = node.id;
    lockBtn.title = flowlockLockTitle(node, lockState);
    lockBtn.setAttribute('aria-label', lockState === 'off' ? '开启心流锁' : '心流锁');
    lockBtn.innerHTML = lockIconSvg(flowlockLockIsClosed(lockState));
    if (lockState === 'blocked') {
        lockBtn.disabled = true;
    } else {
        lockBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            void toggleNodeFlowlock(node);
        });
    }
    card.querySelector('.bp-node-head-tools')?.appendChild(lockBtn);
    card.querySelector('.bp-chip-agent').textContent = isExternal
        ? `本地 CLI · ${node.external?.mode || 'analyze'}`
        : (node.agentName || node.agentId);
    card.querySelector('.bp-chip-model').textContent = modelLabel;
    if (isExternal) {
        const extBadge = document.createElement('span');
        extBadge.className = 'bp-chip bp-chip-ext';
        extBadge.textContent = node.external?.sessionId ? '可续聊' : '独立工作';
        card.querySelectorAll('.bp-node-identity')[1]?.appendChild(extBadge);
    }
    if (node.worktreePath || node.isolation?.status === 'merged' || node.forgeProjectId) {
        const isoBadge = document.createElement('span');
        isoBadge.className = 'bp-chip bp-chip-iso';
        const isoSt = node.isolation?.status === 'merged' ? 'merged' : (node.worktreePath ? 'ready' : 'forge');
        isoBadge.dataset.isoStatus = isoSt;
        if (node.isolation?.status === 'merged') {
            isoBadge.textContent = node.forgeProjectId ? `已合并 · ${node.forgeProjectId}` : '已合并';
        } else if (node.worktreePath) {
            isoBadge.textContent = node.forgeProjectId ? `隔离树 · ${node.forgeProjectId}` : '隔离树';
        } else {
            isoBadge.textContent = `V工程 ${node.forgeProjectId}`;
        }
        isoBadge.title = [node.isolation?.branch, node.worktreePath, node.forgeProjectId ? `V工程:${node.forgeProjectId}` : ''].filter(Boolean).join(' · ');
        card.querySelectorAll('.bp-node-identity')[1]?.appendChild(isoBadge);
    }
    const skillCount = Array.isArray(node.skillIds) ? node.skillIds.length : 0;
    if (node.masterId || skillCount > 0) {
        const packBadge = document.createElement('span');
        packBadge.className = 'bp-chip bp-chip-pack';
        const masterObj = node.masterId
            ? cachedPacks.find((p) => p && p.kind === 'master' && p.id === node.masterId)
            : null;
        const parts = [];
        if (node.masterId) parts.push(`大师·${masterObj?.name || node.masterId}`);
        if (skillCount > 0) parts.push(`技能${skillCount}`);
        packBadge.textContent = parts.join(' · ');
        card.querySelectorAll('.bp-node-identity')[1]?.appendChild(packBadge);
    }
    const ownedArts = Array.isArray(activeWork?.artifacts)
        ? activeWork.artifacts.filter((art) => art && art.ownerNodeId === node.id)
        : [];
    const inputCount = Array.isArray(node.inputArtifactIds) ? node.inputArtifactIds.length : 0;
    if (ownedArts.length > 0 || inputCount > 0) {
        const artBadge = document.createElement('span');
        artBadge.className = 'bp-chip bp-chip-art';
        const parts = [];
        if (inputCount > 0) parts.push(`入${inputCount}`);
        if (ownedArts.length > 0) parts.push(`产${ownedArts.length}`);
        artBadge.textContent = `制品 ${parts.join('·')}`;
        card.querySelectorAll('.bp-node-identity')[1]?.appendChild(artBadge);
    }
    const awaitingNoteCount = Array.isArray(activeWork?.notes)
        ? activeWork.notes.filter((n) => n && n.toNodeId === node.id && n.status === 'awaiting_reply').length
        : 0;
    if (awaitingNoteCount > 0) {
        const noteBadge = document.createElement('span');
        noteBadge.className = 'bp-chip bp-chip-note';
        noteBadge.textContent = `纸条 待回${awaitingNoteCount}`;
        card.querySelectorAll('.bp-node-identity')[1]?.appendChild(noteBadge);
    }
    const inboxItems = Array.isArray(activeWork?.inbox) ? activeWork.inbox : [];
    const pendingForNode = inboxItems.filter((item) => item && item.nodeId === node.id && item.status === 'pending').length;
    if (pendingForNode > 0) {
        const pBadge = document.createElement('span');
        pBadge.className = 'bp-chip bp-chip-pending-inbox';
        pBadge.textContent = `待批${pendingForNode}`;
        card.querySelectorAll('.bp-node-identity')[1]?.appendChild(pBadge);
    }
    const artById = new Map((activeWork?.artifacts || []).map((a) => [a.id, a]));
    const pendingApprovalArts = new Set(
        inboxItems.filter((i) => i.kind === 'artifact_approval' && i.status === 'pending' && i.artifactId).map((i) => i.artifactId)
    );
    const hasGateBlock = (Array.isArray(node.inputArtifactIds) ? node.inputArtifactIds : []).some((artId) => {
        const art = artById.get(artId);
        return art && (art.requiresApproval || pendingApprovalArts.has(art.id)) && art.status !== 'approved';
    });
    if (hasGateBlock) {
        const gateBadge = document.createElement('span');
        gateBadge.className = 'bp-chip bp-chip-gate';
        gateBadge.textContent = '审批门 阻断';
        card.querySelectorAll('.bp-node-identity')[1]?.appendChild(gateBadge);
    }
    const staleReasons = Array.isArray(node.staleReasons) ? node.staleReasons : [];
    if (staleReasons.length > 0) {
        card.classList.add('is-stale');
        const staleBadge = document.createElement('span');
        staleBadge.className = 'bp-chip bp-chip-stale';
        staleBadge.textContent = `依赖过期 ${staleReasons.length}`;
        card.querySelectorAll('.bp-node-identity')[1]?.appendChild(staleBadge);
    }
    const pendingProps = Array.isArray(activeWork?.proposals)
        ? activeWork.proposals.filter((p) => p && p.sourceNodeId === node.id && p.status === 'pending').length
        : 0;
    if (node.activeTacticId) {
        const tacBadge = document.createElement('span');
        tacBadge.className = 'bp-chip bp-chip-tactic';
        tacBadge.textContent = `阶段:${node.activeTacticId}`;
        card.querySelectorAll('.bp-node-identity')[1]?.appendChild(tacBadge);
    }
    if (pendingProps > 0) {
        const propBadge = document.createElement('span');
        propBadge.className = 'bp-chip bp-chip-proposal';
        propBadge.textContent = `方案 待认${pendingProps}`;
        card.querySelectorAll('.bp-node-identity')[1]?.appendChild(propBadge);
    }
    card.querySelector('.bp-node-desc').textContent = node.briefSummary || node.description || (isRoot ? '入口总控节点，点击直接对话统筹目标与分工。' : '点击卡片打开对话栏。');
    if (node.pinColor) {
        card.dataset.pin = node.pinColor;
    }
    const PIN_CYCLE = ['', 'amber', 'cyan', 'rose', 'emerald'];
    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'bp-card-pin';
    pinBtn.dataset.pin = node.pinColor || '';
    pinBtn.title = node.pinColor ? `切换/清除卡片标记色（当前：${node.pinColor}）` : '给卡片添加颜色标记';
    pinBtn.setAttribute('aria-label', '卡片标记色');
    pinBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        if (!activeWork || !api?.blueprintNodePin) return;
        const curIdx = PIN_CYCLE.indexOf(node.pinColor || '');
        const nextPin = PIN_CYCLE[(curIdx + 1) % PIN_CYCLE.length];
        const res = await api.blueprintNodePin({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            nodeId: node.id,
            pinColor: nextPin,
        });
        if (res?.success && res.data) {
            activeWork = res.data;
            renderCanvasNodes();
        }
    });
    card.querySelector('.bp-node-head-tools').appendChild(pinBtn);
    const contractAttCount = Array.isArray(node.descriptionAttachments) ? node.descriptionAttachments.length : 0;
    const footMetaEl = card.querySelector('.bp-node-meta-foot');
    if (footMetaEl) {
        const footParts = [];
        if (contractAttCount > 0) footParts.push(`契约附件 ${contractAttCount}`);
        if (node.forgeProjectId) footParts.push(`V工程 ${node.forgeProjectId}`);
        footMetaEl.textContent = footParts.join(' · ') || (isExternal ? '外部 CLI' : 'VCP 节点');
    }

    const actBtn = card.querySelector('.bp-card-act');
    const isRunning = node.status === 'running';
    actBtn.textContent = isRunning ? '停止' : '开始';
    actBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        selectedNodeId = node.id;
        if (isRunning) void triggerPauseNode(node.id);
        else void triggerStartNode(node.id, '');
    });

    if (!isRoot) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'bp-card-del';
        delBtn.title = '删除此节点及其子节点';
        delBtn.textContent = '×';
        delBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            void triggerDeleteNode(node);
        });
        card.querySelector('.bp-node-head-tools').appendChild(delBtn);
    }

    if (!isRoot) {
        card.draggable = true;
        card.addEventListener('dragstart', (event) => {
            event.stopPropagation();
            card.classList.add('is-dragging');
            event.dataTransfer?.setData('text/x-blueprint-node-id', node.id);
            if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
        });
        card.addEventListener('dragend', () => {
            card.classList.remove('is-dragging');
            document.querySelectorAll('.bp-node-card.is-drop-target').forEach((el) => el.classList.remove('is-drop-target'));
        });
    }
    card.addEventListener('dragover', (event) => {
        if (!event.dataTransfer?.types?.includes('text/x-blueprint-node-id')) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        card.classList.add('is-drop-target');
    });
    card.addEventListener('dragleave', () => {
        card.classList.remove('is-drop-target');
    });
    card.addEventListener('drop', async (event) => {
        const draggedId = event.dataTransfer?.getData('text/x-blueprint-node-id');
        card.classList.remove('is-drop-target');
        if (!draggedId || draggedId === node.id || !activeWork || !api?.blueprintMoveNode) return;
        event.preventDefault();
        event.stopPropagation();
        const res = await api.blueprintMoveNode({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            nodeId: draggedId,
            newParentId: node.id,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '挪动节点失败', 'error');
            return;
        }
        activeWork = res.data?.state || res.data;
        renderCanvasNodes();
        setFeedback($('bp-studio-feedback'), `已将节点移动到「${node.name}」下方`, 'ok');
    });

    card.addEventListener('click', () => {
        selectedNodeId = node.id;
        drawerCollapsed = false;
        renderCanvasNodes();
        void openNodeDrawer();
    });
    return card;
}

function buildProposalPreviewCard(proposal, item, parentId, itemIndex) {
    const card = document.createElement('article');
    card.className = 'bp-node-card is-proposal-preview';
    card.dataset.nodeId = `prop_preview_${proposal.id}_${item.key || itemIndex}`;
    card.dataset.parentId = parentId;
    card.dataset.status = 'waiting';
    card.innerHTML = `
        <div class="bp-node-spine"></div>
        <div class="bp-node-body">
            <header class="bp-node-head">
                <span class="bp-node-num">PREVIEW · 提案</span>
                <span class="bp-node-head-tools">
                    <span class="bp-status-chip" data-status="waiting">待确认</span>
                </span>
            </header>
            <div class="bp-node-identity">
                <h4 class="bp-node-title"></h4>
            </div>
            <p class="bp-node-desc"></p>
            <footer class="bp-node-foot">
                <span class="bp-node-meta-foot"></span>
                <div class="bp-card-btns">
                    <button type="button" class="bp-card-act bp-prop-apply-btn">确认建节点</button>
                    <button type="button" class="bp-card-act bp-prop-dismiss-btn">撤回</button>
                </div>
            </footer>
        </div>
    `;
    card.querySelector('.bp-node-title').textContent = item.name || '未命名建议节点';
    card.querySelector('.bp-node-desc').textContent = item.description || '来自上游分工建议，确认后将创建为独立节点（不自动启动）。';
    card.querySelector('.bp-node-meta-foot').textContent = proposal.title || '分工提案';

    card.querySelector('.bp-prop-apply-btn')?.addEventListener('click', async (event) => {
        event.stopPropagation();
        if (!activeWork || !api?.blueprintProposalApply) return;
        const res = await api.blueprintProposalApply({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            proposalId: proposal.id,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '确认建节点失败', 'error');
            return;
        }
        activeWork = res.data?.state || res.data;
        renderCanvasNodes();
        if (activeDrawerTab === 'inbox') renderDrawerInbox();
        setFeedback($('bp-studio-feedback'), `已按提案创建 ${res.data?.createdNodes?.length || proposal.items?.length || 1} 个节点`, 'ok');
    });

    card.querySelector('.bp-prop-dismiss-btn')?.addEventListener('click', async (event) => {
        event.stopPropagation();
        if (!activeWork || !api?.blueprintProposalDismiss) return;
        const res = await api.blueprintProposalDismiss({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            proposalId: proposal.id,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '撤回提案失败', 'error');
            return;
        }
        activeWork = res.data?.state || res.data;
        renderCanvasNodes();
        if (activeDrawerTab === 'inbox') renderDrawerInbox();
        setFeedback($('bp-studio-feedback'), '已撤回该分工提案', 'ok');
    });

    card.addEventListener('click', () => {
        activeDrawerTab = 'inbox';
        drawerCollapsed = false;
        void openNodeDrawer();
        const propEl = document.querySelector(`.bp-art-item[data-proposal-id="${proposal.id}"]`);
        if (propEl) {
            propEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    });

    return card;
}

function renderTreeBranch(node, childrenMap, previewMap) {
    const branch = document.createElement('div');
    branch.className = 'bp-tree-branch';

    const wrap = document.createElement('div');
    wrap.className = 'bp-node-wrap';
    wrap.appendChild(buildNodeCard(node));

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'bp-add-child-btn';
    addBtn.title = `在「${node.code || ''} ${node.name}」下方添加子节点`;
    addBtn.textContent = '+';
    addBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        openAddNodeDialog(node.id);
    });
    wrap.appendChild(addBtn);
    branch.appendChild(wrap);

    const kids = childrenMap.get(node.id) || [];
    const previews = previewMap?.get(node.id) || [];
    if (kids.length > 0 || previews.length > 0) {
        const row = document.createElement('div');
        row.className = 'bp-tree-children';
        for (const child of kids) {
            row.appendChild(renderTreeBranch(child, childrenMap, previewMap));
        }
        for (const pv of previews) {
            const pvBranch = document.createElement('div');
            pvBranch.className = 'bp-tree-branch is-preview-branch';
            const pvWrap = document.createElement('div');
            pvWrap.className = 'bp-node-wrap';
            pvWrap.appendChild(buildProposalPreviewCard(pv.proposal, pv.item, node.id, pv.index));
            pvBranch.appendChild(pvWrap);
            row.appendChild(pvBranch);
        }
        branch.appendChild(row);
    }
    return branch;
}

function renderCanvasNodes() {
    const treeRoot = $('bp-tree-root');
    if (!treeRoot || !activeWork) return;
    const nodes = Array.isArray(activeWork.nodes) ? activeWork.nodes : [];
    const direction = activeWork.settings?.canvasDirection === 'horizontal' ? 'horizontal' : 'vertical';
    treeRoot.dataset.direction = direction;
    const dirBtn = $('bp-toggle-direction');
    if (dirBtn) dirBtn.textContent = direction === 'horizontal' ? '横向布局' : '纵向布局';
    updateHealthStrip(nodes);

    const childrenMap = new Map();
    const roots = [];
    for (const node of nodes) {
        if (!node.parentId || !nodes.some((n) => n.id === node.parentId)) {
            roots.push(node);
        } else {
            if (!childrenMap.has(node.parentId)) childrenMap.set(node.parentId, []);
            childrenMap.get(node.parentId).push(node);
        }
    }
    for (const list of childrenMap.values()) {
        list.sort((a, b) => (a.order || 0) - (b.order || 0));
    }

    // M1：把 pending 分工提案直接投影为画布灰色预览节点
    const previewMap = new Map();
    const pendingProposals = (activeWork.proposals || []).filter((p) => p && p.status === 'pending');
    for (const proposal of pendingProposals) {
        const fallbackParent = nodes.some((n) => n.id === proposal.sourceNodeId)
            ? proposal.sourceNodeId
            : (roots[0]?.id || 'node_root');
        (proposal.items || []).forEach((item, index) => {
            const refParent = item.parentRef
                ? nodes.find((n) => n.id === item.parentRef || n.code === item.parentRef)?.id
                : null;
            const targetParent = refParent || fallbackParent;
            if (!previewMap.has(targetParent)) previewMap.set(targetParent, []);
            previewMap.get(targetParent).push({ proposal, item, index });
        });
    }

    treeRoot.innerHTML = '';
    for (const root of roots) {
        treeRoot.appendChild(renderTreeBranch(root, childrenMap, previewMap));
    }
    requestAnimationFrame(drawBlueprintWires);
    void refreshFlowlockRuntime();
}

function populateDrawerModelSelect(node) {
    const select = $('bp-drawer-model');
    if (!select || !node) return;
    const isExternal = node.nodeType === 'external';
    select.hidden = false;
    select.innerHTML = '';

    if (isExternal) {
        const extAdapter = node.external?.adapter || 'agy';
        const currentModel = node.external?.model || node.model || '';
        const extModels = cachedExternalModelsByAdapter.get(extAdapter) || [];
        const extModelsState = externalModelsStateByAdapter.get(extAdapter);
        const defOpt = document.createElement('option');
        defOpt.value = '';
        defOpt.textContent = `默认: ${getExternalAdapterDisplayName(extAdapter)} 默认模型`;
        select.appendChild(defOpt);
        for (const item of extModels) {
            if (!item?.id) continue;
            const opt = document.createElement('option');
            opt.value = item.id;
            opt.textContent = item.name && item.name !== item.id
                ? `${item.name} (${item.id})`
                : item.id;
            select.appendChild(opt);
        }
        if (currentModel && !extModels.some((m) => m.id === currentModel)) {
            const extra = document.createElement('option');
            extra.value = currentModel;
            extra.textContent = currentModel;
            select.appendChild(extra);
        }
        select.value = currentModel;
        if (extModels.length === 0 && !extModelsState?.loading && !extModelsState?.error) {
            void loadExternalModels({ adapter: extAdapter, forceRefresh: false });
        }
        return;
    }

    const agent = cachedAgents.find((a) => a.id === node.agentId);
    const defaultLabel = agent?.model ? `默认: ${agent.model}` : '默认模型';
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = defaultLabel;
    select.appendChild(defOpt);
    for (const modelId of cachedModels) {
        const opt = document.createElement('option');
        opt.value = modelId;
        opt.textContent = modelId;
        select.appendChild(opt);
    }
    if (node.model && !cachedModels.includes(node.model)) {
        const extra = document.createElement('option');
        extra.value = node.model;
        extra.textContent = node.model;
        select.appendChild(extra);
    }
    select.value = node.model || '';
}

function getNodeModelValue(node) {
    if (!node) return '';
    if (node.nodeType === 'external') return node.external?.model || node.model || '';
    return node.model || '';
}

function populateInfoModelEditor(node) {
    const input = $('bp-info-model-input');
    const list = $('bp-info-model-options');
    if (!input || !list || !node) return;
    const isExternal = node.nodeType === 'external';
    const agent = cachedAgents.find((a) => a.id === node.agentId);
    const extAdapter = node.external?.adapter || 'agy';
    input.value = getNodeModelValue(node);
    input.placeholder = isExternal
        ? `跟随 ${getExternalAdapterDisplayName(extAdapter)} 默认模型`
        : (agent?.model ? `跟随 Agent 默认（${agent.model}）` : '跟随 Agent 默认模型');
    list.innerHTML = '';
    const seen = new Set();
    const addOption = (value, label = '') => {
        if (!value || seen.has(value)) return;
        seen.add(value);
        const opt = document.createElement('option');
        opt.value = value;
        if (label && label !== value) opt.label = label;
        list.appendChild(opt);
    };
    if (isExternal) {
        const extModels = cachedExternalModelsByAdapter.get(extAdapter) || [];
        for (const item of extModels) {
            if (!item?.id) continue;
            addOption(item.id, item.name && item.name !== item.id ? `${item.name} (${item.id})` : item.id);
        }
        const extModelsState = externalModelsStateByAdapter.get(extAdapter);
        if (extModels.length === 0 && !extModelsState?.loading && !extModelsState?.error) {
            void loadExternalModels({ adapter: extAdapter, forceRefresh: false });
        }
        return;
    }
    for (const modelId of cachedModels) addOption(modelId);
}

async function applyNodeModelEdit(nextModel) {
    if (!activeWork || !selectedNodeId) return false;
    const node = activeWork.nodes?.find((n) => n && n.id === selectedNodeId);
    if (!node) return false;
    const model = typeof nextModel === 'string' ? nextModel.trim() : '';
    const current = getNodeModelValue(node);
    const input = $('bp-info-model-input');
    if (model === current) {
        if (input) input.value = current;
        return true;
    }
    const res = await api?.blueprintUpdateNodeModel?.({
        workspacePath: activeWork.workspace.path,
        workId: activeWork.id,
        nodeId: selectedNodeId,
        model,
    });
    if (!res?.success) {
        setFeedback($('bp-studio-feedback'), res?.message || '更新节点模型失败', 'error');
        return false;
    }
    if (res.data?.state) {
        activeWork = res.data.state;
        renderCanvasNodes();
        const idx = activeWork.nodes?.findIndex((n) => n && n.id === selectedNodeId) ?? 0;
        const cur = activeWork.nodes?.[idx];
        if (cur) syncDrawerHeader(cur, idx);
    }
    setFeedback($('bp-studio-feedback'), model ? `节点模型已切换为 ${model}` : '已恢复跟随默认模型', 'ok');
    return true;
}

function updateComposerSendButton(node) {
    const btn = $('bp-node-start');
    if (!btn) return;
    // chatHost 就绪时以流式投影状态机为准（与主程序对话框状态模型一致），
    // 节点任务状态只作为 chatHost 未就绪时的兑底显示。
    if (chatHost?.updateSendButtonState) {
        chatHost.updateSendButtonState();
        return;
    }
    const isRunning = node?.status === 'running';
    btn.dataset.mode = isRunning ? 'stop' : 'send';
    btn.title = isRunning ? '点击停止当前任务' : '发送 / 启动（Enter）';
    btn.innerHTML = isRunning
        ? '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" stroke="none"/></svg>'
        : '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3m0 0-4 4m4-4 4 4"/></svg>';
}

function syncDrawerHeader(node, idx = 0) {
    const drawer = $('bp-drawer');
    if (!drawer || !node) return;
    syncRailCollapseUI();
    $('bp-drawer-index').textContent = node.code || `#${String(idx + 1).padStart(2, '0')}`;
    const statusChip = $('bp-drawer-status');
    statusChip.textContent = formatStatus(node.status);
    statusChip.dataset.status = node.status || 'idle';
    syncDrawerFlowlockPill(node);
    $('bp-drawer-name').textContent = node.name;
    const isExternal = node.nodeType === 'external';
    const agentObj = cachedAgents.find((a) => a.id === node.agentId);
    const extAdapter = node.external?.adapter || 'agy';
    const modelText = isExternal
        ? (node.external?.model || node.model || (node.external?.effort ? `默认 · 力度:${node.external.effort}` : `${getExternalAdapterDisplayName(extAdapter)} 默认模型`))
        : (node.model || (agentObj?.model ? `默认:${agentObj.model}` : '默认模型'));
    const forgeText = node.forgeProjectId ? ` · V工程:${node.forgeProjectId}` : '';
    const executorLabel = isExternal
        ? `${getExternalAdapterShortLabel(extAdapter)}(${node.external?.mode || 'analyze'})`
        : node.agentName;
    $('bp-drawer-meta').textContent = `${executorLabel} · ${modelText}${forgeText}`;

    const contractEl = $('bp-drawer-contract');
    const contractAtts = Array.isArray(node.descriptionAttachments) ? node.descriptionAttachments : [];
    if (node.description || contractAtts.length > 0) {
        renderContractSection(contractEl, node.description, contractAtts, { prefix: '职责与契约：' });
        contractEl.hidden = false;
    } else {
        contractEl.innerHTML = '';
        contractEl.hidden = true;
    }

    $('bp-node-pause').disabled = node.status !== 'running';
    $('bp-node-resume').disabled = false;
    const toggleDoneBtn = $('bp-node-toggle-done');
    if (toggleDoneBtn) {
        toggleDoneBtn.disabled = node.status === 'running';
        toggleDoneBtn.textContent = node.status === 'done' ? '重开' : '标记完成';
    }
    populateDrawerModelSelect(node);
    updateComposerSendButton(node);
    const runForm = $('bp-node-run-form');
    const promptEl = $('bp-node-prompt');
    const composerHint = $('bp-composer-hint');
    if (runForm) runForm.dataset.nodeKind = isExternal ? 'external' : 'internal';
    if (promptEl) {
        promptEl.placeholder = isExternal
            ? `输入 ${getExternalAdapterDisplayName(extAdapter)} 本地 CLI 任务指令... (Enter 派发，Shift+Enter 换行)`
            : '输入消息... (Enter 发送，Shift+Enter 换行；支持 Ctrl+V 粘贴截图或拖拽图片/文件)';
    }
    if (composerHint) {
        composerHint.textContent = isExternal
            ? `外部 CLI 任务 · ${executorLabel} · 回车派发本地执行`
            : '支持图片/附件 · 直连 VCPChat';
    }
    renderDrawerInfo(node);
    renderDrawerArtifacts(node);
    renderDrawerNotes(node);
    renderDrawerInbox(node);
    renderDrawerDeps(node);
    renderDrawerPacks(node);
    requestAnimationFrame(drawBlueprintWires);
}

function setDrawerTab(tabName) {
    activeDrawerTab = ['info', 'artifacts', 'notes', 'inbox', 'deps', 'packs'].includes(tabName) ? tabName : 'chat';
    document.querySelectorAll('[data-drawer-tab]').forEach((btn) => {
        const matched = btn.dataset.drawerTab === activeDrawerTab;
        btn.classList.toggle('is-active', matched);
        btn.setAttribute('aria-selected', String(matched));
    });
    if ($('bp-pane-chat')) $('bp-pane-chat').hidden = activeDrawerTab !== 'chat';
    if ($('bp-pane-info')) $('bp-pane-info').hidden = activeDrawerTab !== 'info';
    if ($('bp-pane-artifacts')) $('bp-pane-artifacts').hidden = activeDrawerTab !== 'artifacts';
    if ($('bp-pane-notes')) $('bp-pane-notes').hidden = activeDrawerTab !== 'notes';
    if ($('bp-pane-inbox')) $('bp-pane-inbox').hidden = activeDrawerTab !== 'inbox';
    if ($('bp-pane-deps')) $('bp-pane-deps').hidden = activeDrawerTab !== 'deps';
    if ($('bp-pane-packs')) $('bp-pane-packs').hidden = activeDrawerTab !== 'packs';
    if (activeDrawerTab === 'packs') {
        renderDrawerPacks();
    }
    scheduleEmbedChatSync();
    if (activeDrawerTab === 'artifacts' && activeWork?.workspace?.path) {
        if (workspaceFilesCache.workspacePath !== activeWork.workspace.path
            || !workspaceFilesCache.loadedAt
            || (Date.now() - workspaceFilesCache.loadedAt) > 15000) {
            void loadWorkspaceFiles();
        }
    }
}

function openContractAttachment(att) {
    if (!att) return;
    const theme = document.body?.classList?.contains('light-theme') ? 'light' : 'dark';
    const src = att.src || att.localPath || att._fileManagerData?.internalPath || '';
    const fileType = att.type || att._fileManagerData?.type || '';
    const title = att.name || att.originalName || '附件预览';
    if (fileType.startsWith('image/') && src && typeof api?.openImageViewer === 'function') {
        api.openImageViewer({ src, title, theme });
        return;
    }
    if (src && typeof api?.blueprintOpenExternalUrl === 'function') {
        void api.blueprintOpenExternalUrl({ url: src });
    } else if (src && typeof api?.sendOpenExternalLink === 'function') {
        api.sendOpenExternalLink(src);
    }
}

function renderContractAttachmentsList(container, attachments = []) {
    if (!container) return;
    const list = Array.isArray(attachments) ? attachments : [];
    container.innerHTML = '';
    if (list.length === 0) {
        container.hidden = true;
        return;
    }
    container.hidden = false;
    for (const att of list) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'bp-contract-att-chip';
        const src = att.src || att.localPath || att._fileManagerData?.internalPath || '';
        const type = att.type || att._fileManagerData?.type || '';
        const name = att.name || att.originalName || '未命名附件';
        chip.title = src ? `${name}\n${src}` : name;
        if (type.startsWith('image/') && src) {
            const img = document.createElement('img');
            img.className = 'bp-contract-att-thumb';
            img.src = src;
            img.alt = name;
            chip.appendChild(img);
        } else {
            const badge = document.createElement('span');
            badge.className = 'bp-contract-att-icon';
            badge.textContent = '📎';
            chip.appendChild(badge);
        }
        const label = document.createElement('span');
        label.className = 'bp-contract-att-name';
        label.textContent = name;
        chip.appendChild(label);
        chip.addEventListener('click', (event) => {
            event.stopPropagation();
            openContractAttachment(att);
        });
        container.appendChild(chip);
    }
}

function renderContractSection(container, description = '', attachments = [], { prefix = '' } = {}) {
    if (!container) return;
    container.innerHTML = '';
    const text = typeof description === 'string' ? description.trim() : '';
    const list = Array.isArray(attachments) ? attachments : [];
    if (text) {
        const p = document.createElement('div');
        p.className = 'bp-drawer-contract-text';
        p.textContent = prefix ? `${prefix}${text}` : text;
        container.appendChild(p);
    }
    if (list.length > 0) {
        const attWrap = document.createElement('div');
        attWrap.className = 'bp-contract-att-list';
        renderContractAttachmentsList(attWrap, list);
        container.appendChild(attWrap);
    }
}

function attachmentToStoredContractItem(att) {
    if (!att || typeof att !== 'object') return null;
    const fm = att._fileManagerData && typeof att._fileManagerData === 'object' ? att._fileManagerData : {};
    const src = att.src || att.localPath || fm.internalPath || '';
    const name = att.name || att.originalName || att.file?.name || fm.name || '未命名附件';
    if (!src && !name) return null;
    return {
        type: att.type || fm.type || att.file?.type || 'application/octet-stream',
        src,
        name,
        size: Number.isFinite(Number(att.size)) ? Number(att.size) : (Number.isFinite(Number(att.file?.size)) ? att.file.size : (Number(fm.size) || 0)),
        ...(att.isLiveReference === true || fm.isLiveReference === true ? { isLiveReference: true } : {}),
        ...(att._clientEditUid || fm._clientEditUid ? { _clientEditUid: att._clientEditUid || fm._clientEditUid } : {}),
        ...(Object.keys(fm).length > 0 ? { _fileManagerData: fm } : {}),
    };
}

function storedContractItemToPendingFile(item, idx = 0) {
    if (!item || typeof item !== 'object') return null;
    const src = item.src || item.localPath || item._fileManagerData?.internalPath || '';
    const name = item.name || item.originalName || '未命名附件';
    const type = item.type || item._fileManagerData?.type || 'application/octet-stream';
    const size = Number(item.size) || 0;
    const uid = item._clientEditUid || `bp_contract_${Date.now().toString(36)}_${idx}`;
    return {
        file: { name, type, size },
        localPath: src,
        originalName: name,
        isLiveReference: item.isLiveReference === true,
        _clientEditUid: uid,
        _fileManagerData: {
            ...(item._fileManagerData && typeof item._fileManagerData === 'object' ? item._fileManagerData : {}),
            name,
            type,
            size,
            internalPath: src,
            _clientEditUid: uid,
        },
    };
}

function setInfoDescEditorVisible(editing, node = null) {
    const descEl = $('bp-info-desc');
    const attEl = $('bp-info-desc-attachments');
    const editor = $('bp-info-desc-editor');
    const editBtn = $('bp-info-desc-edit-btn');
    if (!editor) return;
    editor.hidden = !editing;
    if (descEl) descEl.hidden = editing;
    if (editBtn) editBtn.hidden = editing;
    if (editing && node) {
        if (attEl) attEl.hidden = true;
        if ($('bp-info-desc-input')) $('bp-info-desc-input').value = node.description || '';
        editDescAttachmentCtrl?.clear?.();
        const pending = (Array.isArray(node.descriptionAttachments) ? node.descriptionAttachments : [])
            .map((item, idx) => storedContractItemToPendingFile(item, idx))
            .filter(Boolean);
        if (pending.length > 0) editDescAttachmentCtrl?.restore?.(pending);
        $('bp-info-desc-input')?.focus();
    } else if (node) {
        renderContractAttachmentsList(attEl, node.descriptionAttachments || []);
    }
}

async function saveNodeContractEdit() {
    if (!activeWork || !selectedNodeId) return false;
    const node = activeWork.nodes?.find((n) => n && n.id === selectedNodeId);
    if (!node) return false;
    const description = $('bp-info-desc-input')?.value?.trim() || '';
    const rawAttachments = editDescAttachmentCtrl?.toMessageAttachments?.() || [];
    const descriptionAttachments = rawAttachments.map(attachmentToStoredContractItem).filter(Boolean);
    const res = await api?.blueprintUpdateNodeDescription?.({
        workspacePath: activeWork.workspace.path,
        workId: activeWork.id,
        nodeId: selectedNodeId,
        description,
        descriptionAttachments,
    });
    if (!res?.success) {
        setFeedback($('bp-studio-feedback'), res?.message || '更新节点契约失败', 'error');
        return false;
    }
    if (res.data?.state) {
        activeWork = res.data.state;
        renderCanvasNodes();
        const idx = activeWork.nodes?.findIndex((n) => n && n.id === selectedNodeId) ?? 0;
        const cur = activeWork.nodes?.[idx];
        if (cur) {
            setInfoDescEditorVisible(false, cur);
            syncDrawerHeader(cur, idx);
        }
    }
    setFeedback($('bp-studio-feedback'), '已保存节点职责与契约', 'ok');
    return true;
}

function buildInfoNodeRow(targetNode, roleLabel = '') {
    const row = document.createElement('div');
    row.className = 'bp-info-child-row';
    row.title = `点击切换到 ${targetNode.code || ''} ${targetNode.name}`;
    row.innerHTML = `
        <div class="bp-info-child-left">
            <span class="bp-node-num"></span>
            <strong></strong>
        </div>
        <span class="bp-status-chip"></span>
    `;
    row.querySelector('.bp-node-num').textContent = roleLabel ? `${targetNode.code || ''} · ${roleLabel}` : (targetNode.code || '');
    row.querySelector('strong').textContent = targetNode.name;
    const chip = row.querySelector('.bp-status-chip');
    chip.textContent = formatStatus(targetNode.status);
    chip.dataset.status = targetNode.status || 'idle';
    row.addEventListener('click', () => {
        selectedNodeId = targetNode.id;
        drawerCollapsed = false;
        renderCanvasNodes();
        void openNodeDrawer();
    });
    return row;
}

function renderDrawerInfo(node) {
    if (!activeWork || !node) return;
    const nodes = Array.isArray(activeWork.nodes) ? activeWork.nodes : [];
    const parentNode = node.parentId ? nodes.find((n) => n && n.id === node.parentId) : null;
    const parentText = parentNode ? `${parentNode.code || ''} ${parentNode.name}`.trim() : '工作顶层';

    if ($('bp-info-breadcrumb')) {
        $('bp-info-breadcrumb').textContent = `${parentText} / ${node.code || ''}`;
    }
    if ($('bp-info-title')) $('bp-info-title').textContent = node.name;
    if ($('bp-info-status')) {
        $('bp-info-status').textContent = formatStatus(node.status);
        $('bp-info-status').dataset.status = node.status || 'idle';
    }
    if ($('bp-info-desc')) {
        const isRoot = node.role === 'root' || node.id === 'node_root';
        $('bp-info-desc').textContent = node.description || (isRoot
            ? '入口总控节点，负责统筹本次蓝图工作目标、拆分节点分工与汇总交接回执。'
            : '暂无岗位说明，可在创建节点或总控协作中补充职责与交付契约。');
    }
    setInfoDescEditorVisible(false, node);

    const isExternal = node.nodeType === 'external';
    const agentObj = cachedAgents.find((a) => a.id === node.agentId);
    const extAdapter = node.external?.adapter || 'agy';
    if ($('bp-info-agent')) {
        $('bp-info-agent').textContent = isExternal
            ? `外部 CLI: ${getExternalAdapterDisplayName(extAdapter)}（独立工作记录载体）`
            : `${node.agentName || node.agentId}（${node.agentId}）`;
    }
    populateInfoModelEditor(node);
    if ($('bp-info-ext-wrap') && $('bp-info-ext')) {
        if (isExternal) {
            const parts = [
                `模式:${node.external?.mode || 'analyze'}`,
            ];
            if (node.external?.effort) parts.push(`力度:${node.external.effort}`);
            if (node.external?.sessionId) parts.push(`会话:${node.external.sessionId}`);
            if (node.external?.lastJobId) parts.push(`作业:${node.external.lastJobId}(${node.external.lastJobStatus || '-'})`);
            $('bp-info-ext').textContent = parts.join(' · ');
            $('bp-info-ext-wrap').hidden = false;
        } else {
            $('bp-info-ext-wrap').hidden = true;
        }
    }
    // S3.3 单路 Flowlock：外部 CLI 节点禁止；同一 Agent 同时只能有一路开启
    const flowlock = node.flowlock || {};
    const flEnabled = $('bp-info-flowlock-enabled');
    if (flEnabled) {
        flEnabled.checked = Boolean(flowlock.enabled);
        flEnabled.disabled = isExternal;
        if ($('bp-info-flowlock-label')) {
            $('bp-info-flowlock-label').textContent = isExternal ? '外部 CLI 节点不支持' : (flowlock.enabled ? '已开启' : '关闭');
        }
        if ($('bp-info-flowlock-heartbeat')) $('bp-info-flowlock-heartbeat').value = String(flowlock.heartbeatSeconds || 10);
        if ($('bp-info-flowlock-prompt')) $('bp-info-flowlock-prompt').value = flowlock.prompt || '';
        if ($('bp-flowlock-fields')) $('bp-flowlock-fields').hidden = isExternal;
        const flowlockConflict = nodes.find((n) => n && n.id !== node.id && n.agentId === node.agentId && n.flowlock?.enabled === true);
        const flowlockNote = $('bp-info-flowlock-note');
        if (flowlockNote) {
            const conflictText = (!isExternal && !flowlock.enabled && flowlockConflict)
                ? `同一 Agent 已由「${flowlockConflict.code ? `${flowlockConflict.code} ` : ''}${flowlockConflict.name}」开启 Flowlock；开启时可选择接管（会关闭该节点的心流锁并停止其会话）。`
                : '';
            flowlockNote.textContent = conflictText;
            flowlockNote.hidden = !conflictText;
        }
    }
    if ($('bp-info-forge')) $('bp-info-forge').textContent = node.forgeProjectId || '尚未绑定（编码触发时自动关联）';
    const iso = node.isolation || {};
    const isRootNode = node.role === 'root' || node.id === 'node_root';
    if ($('bp-info-isolation-mode')) {
        $('bp-info-isolation-mode').value = iso.mode || 'auto';
        $('bp-info-isolation-mode').disabled = isRootNode;
    }
    if ($('bp-info-worktree')) {
        if (node.worktreePath) {
            $('bp-info-worktree').textContent = iso.branch
                ? `${iso.branch} · ${iso.worktreeRelPath || node.worktreePath}`
                : node.worktreePath;
        } else if (iso.status === 'merged') {
            $('bp-info-worktree').textContent = `已合并（${iso.branch || '已完成'}）`;
        } else {
            $('bp-info-worktree').textContent = '共享主工作区（未占用独立 worktree）';
        }
    }
    if ($('bp-info-iso-note')) {
        const noteText = iso.reason || '';
        $('bp-info-iso-note').textContent = noteText;
        $('bp-info-iso-note').hidden = !noteText;
    }
    if ($('bp-iso-prepare')) $('bp-iso-prepare').hidden = isRootNode;
    if ($('bp-iso-status')) $('bp-iso-status').hidden = !node.worktreePath;
    if ($('bp-iso-merge')) $('bp-iso-merge').hidden = !node.worktreePath || !iso.branch;
    if ($('bp-iso-cleanup')) $('bp-iso-cleanup').hidden = !node.worktreePath;

    const allArts = Array.isArray(activeWork.artifacts) ? activeWork.artifacts : [];
    const artById = new Map(allArts.map((a) => [a.id, a]));
    const inputArts = (Array.isArray(node.inputArtifactIds) ? node.inputArtifactIds : []).map((id) => artById.get(id)).filter(Boolean);
    const ownedArts = allArts.filter((a) => a && a.ownerNodeId === node.id);

    const renderArtBriefList = (el, list, emptyText) => {
        if (!el) return;
        el.innerHTML = '';
        if (!list.length) {
            el.innerHTML = `<p class="bp-empty-hint">${emptyText}</p>`;
            return;
        }
        for (const art of list) {
            const item = document.createElement('div');
            item.className = 'bp-art-item bp-art-clickable';
            item.title = '点击切换到「制品与契约」详情';
            item.innerHTML = `
                <div class="bp-art-item-top">
                    <div class="bp-art-title-wrap">
                        <strong></strong>
                        <span class="bp-art-kind"></span>
                    </div>
                    <span class="bp-art-ver"></span>
                </div>
                <div class="bp-art-path"></div>
            `;
            item.querySelector('strong').textContent = art.name;
            item.querySelector('.bp-art-kind').textContent = formatArtifactKindLabel(art.kind);
            item.querySelector('.bp-art-ver').textContent = `v${art.version || 1} · ${formatArtifactStatusLabel(art.status)}`;
            item.querySelector('.bp-art-path').textContent = art.path;
            item.addEventListener('click', () => setDrawerTab('artifacts'));
            el.appendChild(item);
        }
    };
    renderArtBriefList($('bp-info-inputs'), inputArts, '未绑定上游参考文件。');
    renderArtBriefList($('bp-info-outputs'), ownedArts, '本节点尚未登记交付物。');

    const parentWrap = $('bp-info-parent-wrap');
    const parentEl = $('bp-info-parent');
    if (parentWrap && parentEl) {
        parentEl.innerHTML = '';
        if (!parentNode) {
            parentWrap.hidden = true;
        } else {
            parentWrap.hidden = false;
            parentEl.appendChild(buildInfoNodeRow(parentNode, '上游'));
        }
    }

    const childrenEl = $('bp-info-children');
    if (childrenEl) {
        childrenEl.innerHTML = '';
        const children = nodes.filter((n) => n && n.parentId === node.id);
        if (!children.length) {
            childrenEl.innerHTML = '<p class="bp-empty-hint">暂无下游子节点，可点击右上角「+ 添加子节点」继续拆解。</p>';
        } else {
            for (const child of children) {
                childrenEl.appendChild(buildInfoNodeRow(child));
            }
        }
    }
}

function formatNoteStatusLabel(status) {
    if (status === 'replied') return '已回复';
    if (status === 'awaiting_reply') return '待回复';
    if (status === 'error') return '失败';
    return '已送达';
}

function buildNoteCardEl(note, currentNodeId, nodeNameById) {
    const fromLabel = nodeNameById.get(note.fromNodeId) || note.fromNodeId;
    const toLabel = nodeNameById.get(note.toNodeId) || note.toNodeId;
    const card = document.createElement('div');
    card.className = 'bp-art-item bp-art-clickable';
    card.innerHTML = `
        <div class="bp-art-item-top">
            <div class="bp-art-title-wrap">
                <strong></strong>
                <span class="bp-art-kind"></span>
            </div>
            <span class="bp-art-ver"></span>
        </div>
        <div class="bp-art-meta"></div>
        <p class="bp-art-summary"></p>
        <div class="bp-inbox-audit-bar" hidden></div>
        <div class="bp-note-reply-box" hidden></div>
    `;
    const dirTitle = note.toNodeId === currentNodeId
        ? `收到来自 ${fromLabel}`
        : (note.fromNodeId === currentNodeId ? `寄往 ${toLabel}` : `${fromLabel} → ${toLabel}`);
    card.querySelector('strong').textContent = dirTitle;
    card.querySelector('.bp-art-kind').textContent = note.wantReply ? '需回执' : '仅同步';
    card.querySelector('.bp-art-ver').textContent = formatNoteStatusLabel(note.status);
    const sendTime = formatShortTime(note.createdAt || note.updatedAt);
    const replyTime = note.repliedAt ? formatShortTime(note.repliedAt) : '';
    const metaParts = [`${fromLabel} → ${toLabel}`];
    if (sendTime) metaParts.push(`寄出 ${sendTime}`);
    if (replyTime) metaParts.push(`回执 ${replyTime}`);
    card.querySelector('.bp-art-meta').textContent = metaParts.join(' · ');

    const summaryEl = card.querySelector('.bp-art-summary');
    summaryEl.textContent = note.content || '';
    if ((note.content || '').length > 160) {
        summaryEl.classList.add('is-collapsible', 'is-collapsed');
        const bar = card.querySelector('.bp-inbox-audit-bar');
        if (bar) {
            bar.hidden = false;
            const toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.className = 'bp-cmd-btn bp-mini-link';
            toggleBtn.textContent = '展开全文';
            toggleBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const collapsed = summaryEl.classList.toggle('is-collapsed');
                toggleBtn.textContent = collapsed ? '展开全文' : '收起全文';
            });
            bar.appendChild(toggleBtn);
        }
    }
    const replyEl = card.querySelector('.bp-note-reply-box');
    if (note.replyContent) {
        replyEl.textContent = `回执：${note.replyContent}`;
        replyEl.hidden = false;
    } else if (note.error) {
        replyEl.textContent = `错误：${note.error}`;
        replyEl.hidden = false;
    }
    card.addEventListener('click', () => {
        const peerId = note.toNodeId === currentNodeId ? note.fromNodeId : note.toNodeId;
        if (peerId && peerId !== selectedNodeId) {
            selectedNodeId = peerId;
            renderCanvasNodes();
            void openNodeDrawer();
        }
    });
    return card;
}

function renderDrawerNotes(node) {
    if (!activeWork || !node) return;
    const nodes = Array.isArray(activeWork.nodes) ? activeWork.nodes : [];
    const nodeNameById = new Map(nodes.map((n) => [n.id, `${n.code || ''} ${n.name}`.trim()]));
    const notes = Array.isArray(activeWork.notes) ? activeWork.notes : [];
    const related = notes.filter((n) => n && (n.fromNodeId === node.id || n.toNodeId === node.id));
    if ($('bp-drawer-notes-count')) {
        $('bp-drawer-notes-count').textContent = String(related.length);
        $('bp-drawer-notes-count').dataset.count = String(related.length);
    }

    const targetSelect = $('bp-note-target');
    if (targetSelect) {
        const prevTarget = targetSelect.value;
        const others = nodes.filter((n) => n && n.id !== node.id);
        targetSelect.innerHTML = '';
        if (!others.length) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = '暂无其他节点，请先在画布添加节点';
            targetSelect.appendChild(opt);
        } else {
            for (const other of others) {
                const opt = document.createElement('option');
                opt.value = other.id;
                opt.textContent = `${other.code || ''} ${other.name}（${other.agentName || other.agentId}）`.trim();
                targetSelect.appendChild(opt);
            }
            if (prevTarget && others.some((o) => o.id === prevTarget)) {
                targetSelect.value = prevTarget;
            }
        }
    }

    const noteTimeMs = (n) => Math.max(Number(n?.updatedAt) || 0, Number(n?.repliedAt) || 0, Number(n?.createdAt) || 0);
    const notePriority = (n) => ((n?.status === 'awaiting_reply' || n?.status === 'pending' || n?.status === 'error') ? 0 : 1);
    const sortNotes = (list) => [...list].sort((a, b) => {
        const pa = notePriority(a);
        const pb = notePriority(b);
        if (pa !== pb) return pa - pb;
        return noteTimeMs(b) - noteTimeMs(a);
    });

    const otherNotes = notes.filter((n) => n && n.fromNodeId !== node.id && n.toNodeId !== node.id);
    const nodeSectionEl = $('bp-note-node-section');
    const nodeListEl = $('bp-note-node-list');
    if ($('bp-note-node-count')) $('bp-note-node-count').textContent = `${related.length} 条`;
    if (nodeSectionEl) nodeSectionEl.hidden = related.length === 0 && otherNotes.length > 0;
    if (nodeListEl) {
        nodeListEl.innerHTML = '';
        if (!related.length) {
            nodeListEl.innerHTML = '<p class="bp-empty-hint">该节点暂无纸条往来。</p>';
        } else {
            for (const note of sortNotes(related)) {
                nodeListEl.appendChild(buildNoteCardEl(note, node.id, nodeNameById));
            }
        }
    }

    const allSectionEl = $('bp-note-all-section');
    const allListEl = $('bp-note-all-list');
    if ($('bp-note-all-title')) {
        $('bp-note-all-title').textContent = related.length === 0 ? '全局纸条记录' : '其他节点纸条记录';
    }
    if ($('bp-note-all-count')) $('bp-note-all-count').textContent = `${otherNotes.length} 条`;
    if (allSectionEl) allSectionEl.hidden = otherNotes.length === 0;
    if (allListEl) {
        allListEl.innerHTML = '';
        for (const note of sortNotes(otherNotes)) {
            allListEl.appendChild(buildNoteCardEl(note, node.id, nodeNameById));
        }
    }
}

function formatInboxStatusLabel(status) {
    if (status === 'approved') return '已放行';
    if (status === 'rejected') return '已驳回';
    if (status === 'answered') return '已答复';
    return '待处理';
}

function getInboxStatusChoices(item) {
    if (item?.kind === 'artifact_approval' || item?.kind === 'completion_review') {
        return [
            { value: 'pending', label: '待处理' },
            { value: 'approved', label: '已放行' },
            { value: 'rejected', label: '已驳回' },
        ];
    }
    return [
        { value: 'pending', label: '待处理' },
        { value: 'answered', label: '已答复' },
        { value: 'approved', label: '已确认' },
        { value: 'rejected', label: '已驳回' },
    ];
}

function buildInboxCardEl(item, nodeNameById, artifactById) {
    const card = document.createElement('div');
    card.className = 'bp-art-item';
    const ownerLabel = nodeNameById.get(item.nodeId) || item.nodeId;
    const isApproval = item.kind === 'artifact_approval' || item.kind === 'completion_review';
    const isCompletionReview = item.kind === 'completion_review';
    const art = item.artifactId ? artifactById.get(item.artifactId) : null;

    card.innerHTML = `
        <div class="bp-art-item-top">
            <div class="bp-art-title-wrap">
                <strong></strong>
                <span class="bp-art-kind"></span>
            </div>
            <span class="bp-art-ver"></span>
        </div>
        <div class="bp-art-meta"></div>
        <p class="bp-art-summary"></p>
        <div class="bp-inbox-audit-bar" hidden></div>
        <div class="bp-inbox-options" hidden></div>
        <div class="bp-inbox-controls" hidden>
            <input type="text" class="bp-inbox-reply-input" placeholder="">
            <div class="bp-inbox-btn-row"></div>
        </div>
        <div class="bp-inbox-status-bar">
            <label class="bp-inbox-status-label">
                <span>状态</span>
                <select class="bp-inbox-status-select" aria-label="编辑收件箱条目状态"></select>
            </label>
            <button type="button" class="bp-cmd-btn bp-inbox-status-save" hidden>保存状态</button>
        </div>
        <div class="bp-note-reply-box" hidden></div>
    `;
    card.querySelector('strong').textContent = item.title;
    card.querySelector('.bp-art-kind').textContent = isCompletionReview
        ? '结项验收'
        : (isApproval ? '制品审批门' : '提问确认');
    const verEl = card.querySelector('.bp-art-ver');
    verEl.textContent = formatInboxStatusLabel(item.status);
    verEl.dataset.inboxStatus = item.status || 'pending';
    const timeStr = formatShortTime(item.updatedAt || item.createdAt || item.resolvedAt);
    card.querySelector('.bp-art-meta').textContent = art
        ? `节点：${ownerLabel} · ${art.path}（v${art.version || 1} · ${formatArtifactDigest(art)}）${timeStr ? ` · ${timeStr}` : ''}`
        : `节点：${ownerLabel} · ${item.id}${timeStr ? ` · ${timeStr}` : ''}`;
    const fullSummaryText = item.prompt || (art?.summary || '');
    const summaryEl = card.querySelector('.bp-art-summary');
    summaryEl.textContent = fullSummaryText;

    const auditBar = card.querySelector('.bp-inbox-audit-bar');
    if (auditBar) {
        const auditActions = [];
        if (art?.path) {
            const previewBtn = document.createElement('button');
            previewBtn.type = 'button';
            previewBtn.className = 'bp-cmd-btn bp-mini-link';
            previewBtn.textContent = '预览完整文件';
            previewBtn.addEventListener('click', () => void openWorkspaceFilePreview(art.path, art));
            auditActions.push(previewBtn);

            const revealBtn = document.createElement('button');
            revealBtn.type = 'button';
            revealBtn.className = 'bp-cmd-btn bp-mini-link';
            revealBtn.textContent = '定位文件';
            revealBtn.addEventListener('click', () => {
                if (!activeWork?.workspace?.path) return;
                void api?.blueprintRevealWorkspaceFile?.({
                    workspacePath: activeWork.workspace.path,
                    relPath: art.path,
                });
            });
            auditActions.push(revealBtn);
        }
        if (isCompletionReview && item.nodeId) {
            const nodeArtifacts = (activeWork?.artifacts || []).filter((a) => a && a.ownerNodeId === item.nodeId && a.path);
            for (const nArt of nodeArtifacts.slice(0, 4)) {
                const artBtn = document.createElement('button');
                artBtn.type = 'button';
                artBtn.className = 'bp-cmd-btn bp-mini-link';
                artBtn.textContent = `预览：${nArt.name || nArt.path}`;
                artBtn.title = nArt.path;
                artBtn.addEventListener('click', () => void openWorkspaceFilePreview(nArt.path, nArt));
                auditActions.push(artBtn);
            }
            const chatJumpBtn = document.createElement('button');
            chatJumpBtn.type = 'button';
            chatJumpBtn.className = 'bp-cmd-btn bp-mini-link';
            chatJumpBtn.textContent = '查看节点对话';
            chatJumpBtn.addEventListener('click', () => {
                selectedNodeId = item.nodeId;
                activeDrawerTab = 'chat';
                drawerCollapsed = false;
                renderCanvasNodes();
                void openNodeDrawer();
            });
            auditActions.push(chatJumpBtn);
        }
        if (fullSummaryText.length > 160) {
            summaryEl.classList.add('is-collapsible', 'is-collapsed');
            const toggleSummaryBtn = document.createElement('button');
            toggleSummaryBtn.type = 'button';
            toggleSummaryBtn.className = 'bp-cmd-btn bp-mini-link';
            toggleSummaryBtn.textContent = '展开全文';
            toggleSummaryBtn.addEventListener('click', () => {
                const collapsed = summaryEl.classList.toggle('is-collapsed');
                toggleSummaryBtn.textContent = collapsed ? '展开全文' : '收起全文';
            });
            auditActions.push(toggleSummaryBtn);
        }
        if (auditActions.length > 0) {
            auditBar.hidden = false;
            for (const btn of auditActions) auditBar.appendChild(btn);
        }
    }

    const statusSelect = card.querySelector('.bp-inbox-status-select');
    const statusSaveBtn = card.querySelector('.bp-inbox-status-save');
    if (statusSelect && statusSaveBtn) {
        const choices = getInboxStatusChoices(item);
        for (const ch of choices) {
            const opt = document.createElement('option');
            opt.value = ch.value;
            opt.textContent = ch.label;
            statusSelect.appendChild(opt);
        }
        statusSelect.value = choices.some((c) => c.value === item.status) ? item.status : 'pending';
        statusSelect.addEventListener('change', () => {
            statusSaveBtn.hidden = statusSelect.value === item.status;
        });
        statusSaveBtn.addEventListener('click', async () => {
            const nextStatus = statusSelect.value;
            statusSaveBtn.disabled = true;
            try {
                const res = await api?.blueprintInboxStatus?.({
                    workspacePath: activeWork.workspace.path,
                    workId: activeWork.id,
                    inboxId: item.id,
                    status: nextStatus,
                });
                if (!res?.success) {
                    setFeedback($('bp-studio-feedback'), res?.message || '更新收件箱状态失败', 'error');
                    return;
                }
                activeWork = res.data.state;
                renderCanvasNodes();
                const cur = activeWork.nodes?.find((n) => n.id === selectedNodeId);
                if (cur) syncDrawerHeader(cur);
                setFeedback($('bp-studio-feedback'), `已将「${item.title}」状态更新为「${formatInboxStatusLabel(nextStatus)}」`, 'ok');
            } finally {
                statusSaveBtn.disabled = false;
            }
        });
    }

    if (item.status === 'pending') {
        const controls = card.querySelector('.bp-inbox-controls');
        const input = card.querySelector('.bp-inbox-reply-input');
        const btnRow = card.querySelector('.bp-inbox-btn-row');
        controls.hidden = false;
        input.placeholder = isApproval ? '可选审批附言/修改意见' : '输入回复内容（点击下面选项可快速填入）';

        if (!isApproval && Array.isArray(item.options) && item.options.length > 0) {
            const optsEl = card.querySelector('.bp-inbox-options');
            optsEl.hidden = false;
            for (const optText of item.options) {
                const optBtn = document.createElement('button');
                optBtn.type = 'button';
                optBtn.className = 'bp-inbox-opt-btn';
                optBtn.textContent = optText;
                optBtn.addEventListener('click', () => {
                    input.value = optText;
                    input.focus();
                });
                optsEl.appendChild(optBtn);
            }
        }

        const submitDecision = async (decision) => {
            const res = await api?.blueprintInboxResolve?.({
                workspacePath: activeWork.workspace.path,
                workId: activeWork.id,
                inboxId: item.id,
                decision,
                replyText: input.value.trim(),
                wakeNode: true,
            });
            if (!res?.success) {
                setFeedback($('bp-studio-feedback'), res?.message || '处理收件箱失败', 'error');
                return;
            }
            activeWork = res.data.state;
            renderCanvasNodes();
            const cur = activeWork.nodes?.find((n) => n.id === selectedNodeId);
            if (cur) syncDrawerHeader(cur);
            setFeedback($('bp-studio-feedback'), `已处理「${item.title}」并写回节点话题`, 'ok');
        };

        if (isApproval) {
            const rejectBtn = document.createElement('button');
            rejectBtn.type = 'button';
            rejectBtn.className = 'bp-cmd-btn bp-cmd-danger';
            rejectBtn.textContent = '驳回修改';
            rejectBtn.addEventListener('click', () => void submitDecision('rejected'));

            const approveBtn = document.createElement('button');
            approveBtn.type = 'button';
            approveBtn.className = 'bp-cmd-btn bp-cmd-primary';
            approveBtn.textContent = '放行通过';
            approveBtn.addEventListener('click', () => void submitDecision('approved'));

            btnRow.appendChild(rejectBtn);
            btnRow.appendChild(approveBtn);
        } else {
            const ansBtn = document.createElement('button');
            ansBtn.type = 'button';
            ansBtn.className = 'bp-cmd-btn bp-cmd-primary';
            ansBtn.textContent = '回复并推进';
            ansBtn.addEventListener('click', () => void submitDecision('answered'));
            btnRow.appendChild(ansBtn);
        }
    } else if (item.replyText) {
        const resBox = card.querySelector('.bp-note-reply-box');
        resBox.textContent = `处理意见：${item.replyText}`;
        resBox.hidden = false;
    }

    return card;
}

function buildProposalCardEl(prop, nodeNameById) {
    const card = document.createElement('div');
    card.className = 'bp-art-item';
    card.dataset.proposalId = prop.id;
    const srcLabel = nodeNameById.get(prop.sourceNodeId) || prop.sourceNodeId;
    const statusText = prop.status === 'applied' ? '已建节点' : (prop.status === 'dismissed' ? '已忽略' : '待确认');

    card.innerHTML = `
        <div class="bp-art-item-top">
            <div class="bp-art-title-wrap">
                <strong></strong>
                <span class="bp-art-kind">分工方案</span>
            </div>
            <span class="bp-art-ver"></span>
        </div>
        <div class="bp-art-meta"></div>
        <p class="bp-art-summary" hidden></p>
        <div class="bp-prop-items"></div>
        <div class="bp-inbox-btn-row" hidden></div>
    `;
    card.querySelector('strong').textContent = prop.title;
    card.querySelector('.bp-art-ver').textContent = statusText;
    const propTime = formatShortTime(prop.updatedAt || prop.createdAt || prop.appliedAt);
    card.querySelector('.bp-art-meta').textContent = `提出节点：${srcLabel} · 建议 ${prop.items.length} 个节点${propTime ? ` · ${propTime}` : ''}`;
    if (prop.summary) {
        const sumEl = card.querySelector('.bp-art-summary');
        sumEl.textContent = prop.summary;
        sumEl.hidden = false;
    }

    const itemsEl = card.querySelector('.bp-prop-items');
    const rowControls = [];
    for (const item of prop.items) {
        const row = document.createElement('div');
        row.className = 'bp-prop-item-row';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = true;
        cb.disabled = prop.status !== 'pending';

        const main = document.createElement('div');
        main.className = 'bp-prop-item-main';
        const top = document.createElement('div');
        top.className = 'bp-prop-item-top';
        const nameEl = document.createElement('strong');
        nameEl.textContent = item.parentRef ? `${item.name}（父：${item.parentRef}）` : item.name;
        top.appendChild(nameEl);

        const agentSel = document.createElement('select');
        agentSel.className = 'bp-prop-agent-select';
        agentSel.disabled = prop.status !== 'pending';
        if (cachedAgents.length > 0) {
            for (const ag of cachedAgents) {
                const opt = document.createElement('option');
                opt.value = ag.id;
                opt.textContent = ag.name;
                agentSel.appendChild(opt);
            }
            if (item.agentId && cachedAgents.some((a) => a.id === item.agentId)) {
                agentSel.value = item.agentId;
            }
        } else {
            const opt = document.createElement('option');
            opt.value = item.agentId || '';
            opt.textContent = item.agentName || item.agentId || '默认 Agent';
            agentSel.appendChild(opt);
        }
        top.appendChild(agentSel);
        main.appendChild(top);

        if (item.description) {
            const desc = document.createElement('div');
            desc.className = 'bp-art-meta';
            desc.textContent = item.description;
            main.appendChild(desc);
        }
        if (item.createdNodeId) {
            const createdTag = document.createElement('div');
            createdTag.className = 'bp-art-meta';
            createdTag.textContent = `已创建：${nodeNameById.get(item.createdNodeId) || item.createdNodeId}（待命未开工）`;
            main.appendChild(createdTag);
        }

        row.appendChild(cb);
        row.appendChild(main);
        itemsEl.appendChild(row);
        rowControls.push({ item, cb, agentSel });
    }

    if (prop.status === 'pending') {
        const btnRow = card.querySelector('.bp-inbox-btn-row');
        btnRow.hidden = false;

        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'bp-cmd-btn';
        dismissBtn.textContent = '忽略方案';
        dismissBtn.addEventListener('click', async () => {
            const res = await api?.blueprintProposalDismiss?.({
                workspacePath: activeWork.workspace.path,
                workId: activeWork.id,
                proposalId: prop.id,
            });
            if (!res?.success) {
                setFeedback($('bp-studio-feedback'), res?.message || '忽略方案失败', 'error');
                return;
            }
            activeWork = res.data.state;
            renderCanvasNodes();
            const cur = activeWork.nodes?.find((n) => n.id === selectedNodeId);
            if (cur) syncDrawerHeader(cur);
            setFeedback($('bp-studio-feedback'), `已忽略分工方案「${prop.title}」`, 'ok');
        });

        const applyBtn = document.createElement('button');
        applyBtn.type = 'button';
        applyBtn.className = 'bp-cmd-btn bp-cmd-primary';
        applyBtn.textContent = '确认建节点（不开工）';
        applyBtn.addEventListener('click', async () => {
            const selectedKeys = rowControls.filter((r) => r.cb.checked).map((r) => r.item.key);
            if (!selectedKeys.length) {
                setFeedback($('bp-studio-feedback'), '请至少勾选 1 个拟建节点', 'error');
                return;
            }
            const agentOverrides = {};
            for (const r of rowControls) {
                const chosenId = r.agentSel.value;
                const ag = cachedAgents.find((a) => a.id === chosenId);
                if (chosenId) {
                    agentOverrides[r.item.key] = { agentId: chosenId, agentName: ag?.name || chosenId };
                }
            }
            applyBtn.disabled = true;
            setFeedback($('bp-studio-feedback'), '正在按分工方案创建节点与独立话题…');
            const res = await api?.blueprintProposalApply?.({
                workspacePath: activeWork.workspace.path,
                workId: activeWork.id,
                proposalId: prop.id,
                selectedKeys,
                agentOverrides,
            });
            applyBtn.disabled = false;
            if (!res?.success) {
                setFeedback($('bp-studio-feedback'), res?.message || '创建分工节点失败', 'error');
                return;
            }
            activeWork = res.data.state;
            renderCanvasNodes();
            const cur = activeWork.nodes?.find((n) => n.id === selectedNodeId);
            if (cur) syncDrawerHeader(cur);
            setFeedback($('bp-studio-feedback'), `已按方案新建 ${res.data.createdNodes?.length || 0} 个待命节点（未自动开工）`, 'ok');
        });

        btnRow.appendChild(dismissBtn);
        btnRow.appendChild(applyBtn);
    }

    return card;
}

function renderDrawerInbox(node) {
    if (!activeWork || !node) return;
    const nodes = Array.isArray(activeWork.nodes) ? activeWork.nodes : [];
    const nodeNameById = new Map(nodes.map((n) => [n.id, `${n.code || ''} ${n.name}`.trim()]));
    const artifactById = new Map((activeWork.artifacts || []).map((a) => [a.id, a]));
    const inbox = Array.isArray(activeWork.inbox) ? activeWork.inbox : [];
    const proposals = Array.isArray(activeWork.proposals) ? activeWork.proposals : [];
    const allPending = inbox.filter((i) => i && i.status === 'pending');
    const pendingProposals = proposals.filter((p) => p && p.status === 'pending');
    const totalPending = allPending.length + pendingProposals.length;
    const nodeItems = inbox.filter((i) => i && i.nodeId === node.id);
    const otherItems = inbox.filter((i) => i && i.nodeId !== node.id);
    const itemTimeMs = (entry) => Math.max(
        Number(entry?.updatedAt) || 0,
        Number(entry?.createdAt) || 0,
        Number(entry?.resolvedAt) || 0,
        Number(entry?.appliedAt) || 0,
    );
    const sortByPending = (list) => [...list].sort((a, b) => {
        const pa = a?.status === 'pending' ? 0 : 1;
        const pb = b?.status === 'pending' ? 0 : 1;
        if (pa !== pb) return pa - pb;
        return itemTimeMs(b) - itemTimeMs(a);
    });

    if ($('bp-drawer-inbox-count')) {
        $('bp-drawer-inbox-count').textContent = String(totalPending);
        $('bp-drawer-inbox-count').dataset.count = String(totalPending);
    }

    const propSectionEl = $('bp-proposals-section');
    const propListEl = $('bp-proposals-list');
    if ($('bp-proposals-count')) $('bp-proposals-count').textContent = `${proposals.length} 份`;
    if (propSectionEl) propSectionEl.hidden = proposals.length === 0;
    if (propListEl) {
        propListEl.innerHTML = '';
        for (const prop of sortByPending(proposals)) {
            propListEl.appendChild(buildProposalCardEl(prop, nodeNameById));
        }
    }

    const nodeSectionEl = $('bp-inbox-node-section');
    const nodeListEl = $('bp-inbox-node-list');
    if ($('bp-inbox-node-count')) $('bp-inbox-node-count').textContent = `${nodeItems.length} 项`;
    if (nodeSectionEl) {
        nodeSectionEl.hidden = nodeItems.length === 0 && (otherItems.length > 0 || proposals.length > 0);
    }
    if (nodeListEl) {
        nodeListEl.innerHTML = '';
        if (!nodeItems.length) {
            nodeListEl.innerHTML = '<p class="bp-empty-hint">本次蓝图工作暂无审批或提问待办。</p>';
        } else {
            for (const item of sortByPending(nodeItems)) {
                nodeListEl.appendChild(buildInboxCardEl(item, nodeNameById, artifactById));
            }
        }
    }

    const allSectionEl = $('bp-inbox-all-section');
    const allListEl = $('bp-inbox-all-list');
    if ($('bp-inbox-all-title')) {
        $('bp-inbox-all-title').textContent = nodeItems.length === 0 ? '全局待办与审批' : '其他节点待办与审批';
    }
    if ($('bp-inbox-all-count')) $('bp-inbox-all-count').textContent = `${otherItems.length} 项`;
    if (allSectionEl) allSectionEl.hidden = otherItems.length === 0;
    if (allListEl) {
        allListEl.innerHTML = '';
        for (const item of sortByPending(otherItems)) {
            allListEl.appendChild(buildInboxCardEl(item, nodeNameById, artifactById));
        }
    }
}

function renderDrawerDeps(node) {
    if (!activeWork || !node) return;
    const nodes = Array.isArray(activeWork.nodes) ? activeWork.nodes : [];
    const artifacts = Array.isArray(activeWork.artifacts) ? activeWork.artifacts : [];
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const artById = new Map(artifacts.map((a) => [a.id, a]));
    const nodeNameById = new Map(nodes.map((n) => [n.id, `${n.code || ''} ${n.name}`.trim()]));

    const staleNodes = nodes.filter((n) => Array.isArray(n.staleReasons) && n.staleReasons.length > 0);
    const staleArts = artifacts.filter((a) => a && a.status === 'stale');
    const depsBadge = $('bp-drawer-deps-count');
    if (depsBadge) {
        const alertCount = staleNodes.length + staleArts.length;
        depsBadge.textContent = String(alertCount);
        depsBadge.dataset.count = String(alertCount);
    }

    const nodeReasons = Array.isArray(node.staleReasons) ? node.staleReasons : [];
    const ackBtn = $('bp-deps-ack-btn');
    const rerunBtn = $('bp-deps-rerun-btn');
    if (ackBtn) ackBtn.hidden = nodeReasons.length === 0;
    if (rerunBtn) rerunBtn.hidden = nodeReasons.length === 0;

    const inputsEl = $('bp-deps-inputs-list');
    if (inputsEl) {
        inputsEl.innerHTML = '';
        const inputIds = Array.isArray(node.inputArtifactIds) ? node.inputArtifactIds : [];
        if (!inputIds.length) {
            inputsEl.innerHTML = '<p class="bp-empty-hint">该节点未绑定上游输入制品。</p>';
        } else {
            const versions = node.inputArtifactVersions || {};
            const reasonByArtId = new Map(nodeReasons.map((r) => [r.artifactId, r]));
            for (const artId of inputIds) {
                const art = artById.get(artId);
                if (!art) continue;
                const reason = reasonByArtId.get(art.id);
                const consumedVer = versions[art.id] ?? art.version ?? 1;
                const isStale = Boolean(reason) || art.status === 'stale' || consumedVer < (art.version || 1);
                const card = document.createElement('div');
                card.className = `bp-art-item bp-art-clickable${isStale ? ' is-stale' : ''}`;
                card.title = '点击跳转到上游产出节点';
                card.innerHTML = `
                    <div class="bp-art-item-top">
                        <div class="bp-art-title-wrap"><strong></strong><span class="bp-art-kind"></span></div>
                        <span class="bp-art-ver"></span>
                    </div>
                    <div class="bp-art-meta"></div>
                `;
                card.querySelector('strong').textContent = art.name;
                card.querySelector('.bp-art-kind').textContent = nodeNameById.get(art.ownerNodeId) || '未知';
                card.querySelector('.bp-art-ver').textContent = isStale
                    ? `过期（已用 v${reason?.fromVersion || consumedVer} → 最新 v${art.version || 1}）`
                    : `同步 v${art.version || 1}`;
                card.querySelector('.bp-art-meta').textContent = `${art.path} · ${formatArtifactStatusLabel(art.status)}`;
                card.addEventListener('click', () => {
                    if (art.ownerNodeId && art.ownerNodeId !== selectedNodeId) {
                        selectedNodeId = art.ownerNodeId;
                        drawerCollapsed = false;
                        renderCanvasNodes();
                        void openNodeDrawer();
                    }
                });
                inputsEl.appendChild(card);
            }
        }
    }

    const consumersEl = $('bp-deps-consumers-list');
    if (consumersEl) {
        consumersEl.innerHTML = '';
        const owned = artifacts.filter((a) => a && a.ownerNodeId === node.id);
        const consumerRows = [];
        for (const art of owned) {
            for (const cId of art.consumerNodeIds || []) {
                const cNode = nodeById.get(cId);
                if (cNode) consumerRows.push({ art, cNode });
            }
        }
        if (!consumerRows.length) {
            consumersEl.innerHTML = '<p class="bp-empty-hint">暂无下游节点消费本节点产出的制品。</p>';
        } else {
            for (const { art, cNode } of consumerRows) {
                const row = document.createElement('div');
                row.className = 'bp-info-child-row';
                row.innerHTML = `
                    <div class="bp-info-child-left">
                        <span class="bp-node-num"></span>
                        <strong></strong>
                    </div>
                    <span class="bp-art-kind"></span>
                `;
                row.querySelector('.bp-node-num').textContent = cNode.code || '';
                row.querySelector('strong').textContent = cNode.name;
                row.querySelector('.bp-art-kind').textContent = `依赖 ${art.name} v${art.version || 1}`;
                row.addEventListener('click', () => {
                    selectedNodeId = cNode.id;
                    drawerCollapsed = false;
                    renderCanvasNodes();
                    void openNodeDrawer();
                });
                consumersEl.appendChild(row);
            }
        }
    }

    const staleListEl = $('bp-deps-stale-list');
    if ($('bp-deps-stale-count')) $('bp-deps-stale-count').textContent = `${staleNodes.length + staleArts.length} 项`;
    if (staleListEl) {
        staleListEl.innerHTML = '';
        if (!staleNodes.length && !staleArts.length) {
            staleListEl.innerHTML = '<p class="bp-empty-hint">所有依赖节点与制品版本均已同步，无过期警报。</p>';
        } else {
            for (const sn of staleNodes) {
                const item = document.createElement('div');
                item.className = 'bp-art-item is-stale bp-art-clickable';
                item.innerHTML = `
                    <div class="bp-art-item-top">
                        <div class="bp-art-title-wrap"><strong></strong><span class="bp-art-kind">节点过期</span></div>
                        <span class="bp-art-ver"></span>
                    </div>
                    <div class="bp-art-meta"></div>
                `;
                item.querySelector('strong').textContent = `${sn.code || ''} ${sn.name}`.trim();
                item.querySelector('.bp-art-ver').textContent = `${sn.staleReasons.length} 项依赖变更`;
                item.querySelector('.bp-art-meta').textContent = sn.staleReasons
                    .map((r) => `${r.artifactName} v${r.fromVersion}→v${r.toVersion}`)
                    .join(' · ');
                item.addEventListener('click', () => {
                    selectedNodeId = sn.id;
                    drawerCollapsed = false;
                    renderCanvasNodes();
                    void openNodeDrawer();
                });
                staleListEl.appendChild(item);
            }
            for (const sa of staleArts) {
                const item = document.createElement('div');
                item.className = 'bp-art-item is-stale bp-art-clickable';
                item.innerHTML = `
                    <div class="bp-art-item-top">
                        <div class="bp-art-title-wrap"><strong></strong><span class="bp-art-kind">制品过期</span></div>
                        <span class="bp-art-ver"></span>
                    </div>
                    <div class="bp-art-meta"></div>
                `;
                item.querySelector('strong').textContent = sa.name;
                item.querySelector('.bp-art-ver').textContent = `v${sa.version || 1} · 过期`;
                item.querySelector('.bp-art-meta').textContent = `产出：${nodeNameById.get(sa.ownerNodeId) || '未知'} · ${sa.path}`;
                item.addEventListener('click', () => {
                    if (sa.ownerNodeId) {
                        selectedNodeId = sa.ownerNodeId;
                        drawerCollapsed = false;
                        renderCanvasNodes();
                        void openNodeDrawer();
                    }
                });
                staleListEl.appendChild(item);
            }
        }
    }

    const edgesListEl = $('bp-deps-edges-list');
    const allEdges = [];
    for (const art of artifacts) {
        for (const cId of art.consumerNodeIds || []) {
            const cNode = nodeById.get(cId);
            if (!cNode) continue;
            const consumedVer = cNode.inputArtifactVersions?.[art.id] ?? art.version ?? 1;
            const isStale = art.status === 'stale'
                || Boolean(cNode.staleReasons?.some((r) => r.artifactId === art.id || r.viaArtifactId === art.id))
                || consumedVer < (art.version || 1);
            allEdges.push({ art, cNode, isStale });
        }
    }
    if ($('bp-deps-edges-count')) $('bp-deps-edges-count').textContent = `${allEdges.length} 条`;
    if (edgesListEl) {
        edgesListEl.innerHTML = '';
        if (!allEdges.length) {
            edgesListEl.innerHTML = '<p class="bp-empty-hint">尚未绑定跨节点制品依赖边。可在「制品与契约」页签为节点勾选输入依赖。</p>';
        } else {
            for (const edge of allEdges) {
                const row = document.createElement('div');
                row.className = `bp-art-item bp-art-clickable${edge.isStale ? ' is-stale' : ''}`;
                row.innerHTML = `
                    <div class="bp-art-item-top">
                        <div class="bp-art-title-wrap"><strong></strong></div>
                        <span class="bp-art-ver"></span>
                    </div>
                    <div class="bp-art-meta"></div>
                `;
                row.querySelector('strong').textContent = `${nodeNameById.get(edge.art.ownerNodeId) || edge.art.ownerNodeId} → ${edge.cNode.code || ''} ${edge.cNode.name}`;
                row.querySelector('.bp-art-ver').textContent = edge.isStale ? `v${edge.art.version || 1} · 过期` : `v${edge.art.version || 1}`;
                row.querySelector('.bp-art-meta').textContent = `${edge.art.name}（${edge.art.path}）`;
                row.addEventListener('click', () => {
                    selectedNodeId = edge.cNode.id;
                    drawerCollapsed = false;
                    renderCanvasNodes();
                    void openNodeDrawer();
                });
                edgesListEl.appendChild(row);
            }
        }
    }
}

const ARTIFACT_KIND_LABEL = {
    'style-contract': '美术规范与风格',
    'model-manifest': '角色与模型清单',
    'scene-manifest': '场景与布局清单',
    spec: '设计文档 / 方案',
    code: '程序代码 / 脚本',
    asset: '图片与素材文件',
};

function formatArtifactKindLabel(kind) {
    return ARTIFACT_KIND_LABEL[kind] || '设计文档 / 方案';
}

function formatArtifactDigest(art) {
    if (!art?.fileExists) return '尚未生成文件';
    if (Number.isFinite(art?.fileSize) && art.fileSize > 0) return formatByteSize(art.fileSize);
    return art?.hash ? `校验 ${art.hash.slice(0, 8)}` : '已落地';
}

function formatArtifactStatusLabel(status) {
    if (status === 'approved') return '已确认';
    if (status === 'stale') return '需核对';
    return '待确认';
}

function formatByteSize(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatShortTime(ms) {
    if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return '';
    const d = new Date(Number(ms));
    const pad = (v) => String(v).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function inferArtifactKindFromFile(entry) {
    if (entry?.category === 'image') return 'asset';
    if (entry?.category === 'web') return 'code';
    const ext = String(entry?.ext || '').toUpperCase();
    if (['JS', 'MJS', 'CJS', 'TS', 'TSX', 'JSX', 'PY', 'RS', 'GO', 'CS', 'CPP', 'C', 'CSS', 'SH', 'PS1'].includes(ext)) {
        return 'code';
    }
    return 'spec';
}

function setArtifactsSubtab(subtab) {
    activeArtSubtab = ['tree', 'manage'].includes(subtab) ? subtab : 'grid';
    document.querySelectorAll('[data-art-subtab]').forEach((btn) => {
        btn.classList.toggle('is-active', btn.dataset.artSubtab === activeArtSubtab);
    });
    if ($('bp-art-subpane-grid')) $('bp-art-subpane-grid').hidden = activeArtSubtab !== 'grid';
    if ($('bp-art-subpane-tree')) $('bp-art-subpane-tree').hidden = activeArtSubtab !== 'tree';
    if ($('bp-art-subpane-manage')) $('bp-art-subpane-manage').hidden = activeArtSubtab !== 'manage';
}

async function loadWorkspaceFiles({ force = false } = {}) {
    const wsPath = activeWork?.workspace?.path;
    if (!wsPath || !api?.blueprintListWorkspaceFiles) return;
    if (workspaceFilesCache.loading && !force) return;
    workspaceFilesCache = { ...workspaceFilesCache, workspacePath: wsPath, loading: true };
    const summaryEl = $('bp-art-grid-summary');
    if (summaryEl && !workspaceFilesCache.loadedAt) summaryEl.textContent = '正在扫描工作区文件…';
    try {
        const res = await api.blueprintListWorkspaceFiles({ workspacePath: wsPath });
        if (activeWork?.workspace?.path !== wsPath) return;
        if (res?.success && res.data) {
            workspaceFilesCache = {
                workspacePath: wsPath,
                files: Array.isArray(res.data.files) ? res.data.files : [],
                truncated: Boolean(res.data.truncated),
                loadedAt: Date.now(),
                loading: false,
            };
        } else {
            workspaceFilesCache = { ...workspaceFilesCache, loading: false, loadedAt: Date.now() };
        }
    } catch {
        workspaceFilesCache = { ...workspaceFilesCache, loading: false, loadedAt: Date.now() };
    }
    const curNode = activeWork?.nodes?.find((n) => n.id === selectedNodeId);
    if (curNode) renderDrawerArtifacts(curNode);
}

function quotePathToChat(relPath) {
    if (!relPath) return;
    drawerCollapsed = false;
    syncRailCollapseUI();
    setDrawerTab('chat');
    const curNode = activeWork?.nodes?.find((n) => n.id === selectedNodeId);
    if (isUsingEmbeddedChatView(curNode) && typeof api?.blueprintEmbedInsertText === 'function') {
        void api.blueprintEmbedInsertText({ text: `@${relPath} ` }).then((res) => {
            if (res?.success) {
                setFeedback($('bp-studio-feedback'), `已把文件 ${relPath} 引用到当前对话输入框`, 'ok');
            } else {
                setFeedback($('bp-studio-feedback'), res?.message || '嵌入输入框尚未就绪', 'error');
            }
        });
        return;
    }
    const input = $('bp-node-prompt');
    const prefix = input?.value && !input.value.endsWith(' ') && !input.value.endsWith('\n') ? ' ' : '';
    if (input) {
        input.value = `${input.value || ''}${prefix}@${relPath} `;
        input.style.height = 'auto';
        input.style.height = `${Math.min(150, input.scrollHeight)}px`;
    }
    input?.focus();
    setFeedback($('bp-studio-feedback'), `已把文件 ${relPath} 引用到当前对话输入框`, 'ok');
}

async function revealWorkspaceFile(relPath) {
    if (!activeWork?.workspace?.path || !relPath) return;
    const res = await api?.blueprintRevealWorkspaceFile?.({
        workspacePath: activeWork.workspace.path,
        relPath,
    });
    if (!res?.success) {
        setFeedback($('bp-studio-feedback'), res?.message || '无法在资源管理器中定位该文件', 'error');
    }
}

function closeFilePreviewPane() {
    activePreviewRelPath = '';
    const pane = $('bp-file-preview-pane');
    if (pane) {
        pane.hidden = true;
        pane.classList.remove('is-expanded');
    }
}

let activeImageContextMenu = null;
function closeImageContextMenu() {
    if (activeImageContextMenu) {
        activeImageContextMenu.remove();
        activeImageContextMenu = null;
    }
}

function showImageContextMenu({ x = 0, y = 0, relPath = '', onZoom, onCopyImage, onOpenSystem, onReveal } = {}) {
    closeImageContextMenu();
    const menu = document.createElement('div');
    menu.className = 'bp-img-context-menu';
    const items = [
        ...(onZoom ? [{ label: '放大看图', action: onZoom }] : []),
        { label: '复制图片', action: onCopyImage },
        {
            label: '复制相对路径',
            action: () => {
                if (!relPath) return;
                navigator.clipboard?.writeText?.(relPath).catch(() => {});
                setFeedback($('bp-studio-feedback'), `已复制路径：${relPath}`, 'ok');
            },
        },
        { label: '系统默认程序打开', action: onOpenSystem },
        { label: '在资源管理器中定位', action: onReveal },
    ];
    for (const entry of items) {
        if (!entry.action) continue;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'bp-img-context-item';
        btn.textContent = entry.label;
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeImageContextMenu();
            void entry.action();
        });
        menu.appendChild(btn);
    }
    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    const clampedX = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
    const clampedY = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
    menu.style.left = `${clampedX}px`;
    menu.style.top = `${clampedY}px`;
    activeImageContextMenu = menu;

    const dismiss = () => {
        closeImageContextMenu();
        document.removeEventListener('pointerdown', onDocPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
    };
    const onDocPointerDown = (e) => {
        if (!menu.contains(e.target)) dismiss();
    };
    const onKeyDown = (e) => {
        if (e.key === 'Escape') dismiss();
    };
    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
}

function openImageLightbox({ fileUrl, name, relPath, onCopyImage, onOpenSystem, onReveal } = {}) {
    document.getElementById('bp-image-lightbox')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'bp-image-lightbox';
    overlay.className = 'bp-img-lightbox';
    overlay.innerHTML = `
        <div class="bp-img-lightbox-bar">
            <span class="bp-img-lightbox-title"></span>
            <div class="bp-img-lightbox-actions">
                <button type="button" class="bp-cmd-btn bp-mini-link" data-act="zoom-out">缩小</button>
                <span class="bp-img-lightbox-scale bp-mono">100%</span>
                <button type="button" class="bp-cmd-btn bp-mini-link" data-act="zoom-in">放大</button>
                <button type="button" class="bp-cmd-btn bp-mini-link" data-act="zoom-reset">1:1</button>
                <button type="button" class="bp-cmd-btn bp-mini-link" data-act="copy">复制图片</button>
                <button type="button" class="bp-cmd-btn bp-mini-link" data-act="open">系统打开</button>
                <button type="button" class="bp-cmd-btn bp-mini-link" data-act="reveal">定位文件</button>
                <button type="button" class="bp-cmd-btn" data-act="close">关闭</button>
            </div>
        </div>
        <div class="bp-img-lightbox-stage">
            <img class="bp-img-lightbox-img" alt="">
        </div>
    `;
    overlay.querySelector('.bp-img-lightbox-title').textContent = relPath || name || '图片预览';
    const stage = overlay.querySelector('.bp-img-lightbox-stage');
    const img = overlay.querySelector('.bp-img-lightbox-img');
    const scaleEl = overlay.querySelector('.bp-img-lightbox-scale');
    img.src = fileUrl || '';
    img.alt = name || '';

    let scale = 1;
    let panX = 0;
    let panY = 0;
    const applyTransform = () => {
        img.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
        if (scaleEl) scaleEl.textContent = `${Math.round(scale * 100)}%`;
    };
    const close = () => {
        document.removeEventListener('keydown', onKeyDown);
        overlay.remove();
    };
    const onKeyDown = (e) => {
        if (e.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKeyDown);

    overlay.querySelector('[data-act="zoom-out"]')?.addEventListener('click', () => {
        scale = Math.max(0.2, Number((scale - 0.25).toFixed(2)));
        applyTransform();
    });
    overlay.querySelector('[data-act="zoom-in"]')?.addEventListener('click', () => {
        scale = Math.min(5, Number((scale + 0.25).toFixed(2)));
        applyTransform();
    });
    overlay.querySelector('[data-act="zoom-reset"]')?.addEventListener('click', () => {
        scale = 1; panX = 0; panY = 0;
        applyTransform();
    });
    overlay.querySelector('[data-act="copy"]')?.addEventListener('click', () => void onCopyImage?.());
    overlay.querySelector('[data-act="open"]')?.addEventListener('click', () => void onOpenSystem?.());
    overlay.querySelector('[data-act="reveal"]')?.addEventListener('click', () => void onReveal?.());
    overlay.querySelector('[data-act="close"]')?.addEventListener('click', close);

    stage.addEventListener('wheel', (e) => {
        e.preventDefault();
        const step = e.deltaY < 0 ? 0.15 : -0.15;
        scale = Math.max(0.2, Math.min(5, Number((scale + step).toFixed(2))));
        applyTransform();
    }, { passive: false });

    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let basePanX = 0;
    let basePanY = 0;
    stage.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        dragging = true;
        moved = false;
        startX = e.clientX;
        startY = e.clientY;
        basePanX = panX;
        basePanY = panY;
    });
    stage.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
        if (moved) {
            panX = basePanX + dx;
            panY = basePanY + dy;
            applyTransform();
        }
    });
    stage.addEventListener('pointerup', (e) => {
        dragging = false;
        if (!moved && e.target === stage) close();
    });
    img.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showImageContextMenu({
            x: e.clientX,
            y: e.clientY,
            relPath,
            onCopyImage,
            onOpenSystem,
            onReveal,
        });
    });

    document.body.appendChild(overlay);
}

async function openWorkspaceFilePreview(relPath, artifact = null) {
    if (!activeWork?.workspace?.path || !relPath) return;
    const pane = $('bp-file-preview-pane');
    const body = $('bp-preview-body');
    if (!pane || !body) return;
    activePreviewRelPath = relPath;
    pane.hidden = false;
    const name = relPath.split('/').pop() || relPath;
    if ($('bp-preview-title')) $('bp-preview-title').textContent = artifact?.name || name;
    if ($('bp-preview-ext')) $('bp-preview-ext').textContent = (name.includes('.') ? name.split('.').pop().toUpperCase() : 'FILE');
    if ($('bp-preview-meta')) $('bp-preview-meta').textContent = relPath;
    body.innerHTML = '<p class="bp-empty-hint">正在读取文件内容…</p>';

    const res = await api?.blueprintReadWorkspaceFile?.({
        workspacePath: activeWork.workspace.path,
        relPath,
    });
    if (activePreviewRelPath !== relPath) return;
    if (!res?.success || !res.data) {
        body.innerHTML = `<p class="bp-feedback" data-kind="error">${res?.message || '无法读取该文件'}</p>`;
        return;
    }
    const data = res.data;
    if ($('bp-preview-ext')) $('bp-preview-ext').textContent = data.ext || 'FILE';
    if ($('bp-preview-meta')) {
        $('bp-preview-meta').textContent = `${data.relPath} · ${formatByteSize(data.size)}`;
    }
    body.innerHTML = '';

    if (data.category === 'image') {
        const copyImageAction = async () => {
            if (!activeWork?.workspace?.path) return;
            const copyRes = await api?.blueprintCopyWorkspaceImage?.({
                workspacePath: activeWork.workspace.path,
                relPath: data.relPath,
            });
            if (copyRes?.success) {
                setFeedback($('bp-studio-feedback'), `已复制图片到剪贴板：${data.name}`, 'ok');
            } else {
                setFeedback($('bp-studio-feedback'), copyRes?.message || '复制图片失败', 'error');
            }
        };
        const openSystemAction = async () => {
            if (!activeWork?.workspace?.path) return;
            const openRes = await api?.blueprintOpenWorkspaceFile?.({
                workspacePath: activeWork.workspace.path,
                relPath: data.relPath,
            });
            if (!openRes?.success) {
                setFeedback($('bp-studio-feedback'), openRes?.message || '打开图片失败', 'error');
            }
        };
        const revealAction = () => {
            if (!activeWork?.workspace?.path) return;
            void api?.blueprintRevealWorkspaceFile?.({
                workspacePath: activeWork.workspace.path,
                relPath: data.relPath,
            });
        };

        const toolbar = document.createElement('div');
        toolbar.className = 'bp-preview-image-actions';
        const zoomBtn = document.createElement('button');
        zoomBtn.type = 'button';
        zoomBtn.className = 'bp-cmd-btn bp-mini-link';
        zoomBtn.textContent = '放大看图';
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'bp-cmd-btn bp-mini-link';
        copyBtn.textContent = '复制图片';
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'bp-cmd-btn bp-mini-link';
        openBtn.textContent = '系统打开';
        toolbar.append(zoomBtn, copyBtn, openBtn);
        body.appendChild(toolbar);

        const wrap = document.createElement('div');
        wrap.className = 'bp-preview-image-wrap';
        const img = document.createElement('img');
        img.src = data.fileUrl;
        img.alt = data.name;
        img.title = '点击放大查看，右键可复制图片或打开';
        img.className = 'bp-preview-image-clickable';

        const openLightbox = () => openImageLightbox({
            fileUrl: data.fileUrl,
            name: data.name,
            relPath: data.relPath,
            onCopyImage: copyImageAction,
            onOpenSystem: openSystemAction,
            onReveal: revealAction,
        });
        const onContextMenu = (event) => {
            event.preventDefault();
            showImageContextMenu({
                x: event.clientX,
                y: event.clientY,
                relPath: data.relPath,
                onZoom: openLightbox,
                onCopyImage: copyImageAction,
                onOpenSystem: openSystemAction,
                onReveal: revealAction,
            });
        };

        zoomBtn.addEventListener('click', openLightbox);
        copyBtn.addEventListener('click', () => void copyImageAction());
        openBtn.addEventListener('click', () => void openSystemAction());
        img.addEventListener('click', openLightbox);
        img.addEventListener('contextmenu', onContextMenu);

        wrap.appendChild(img);
        body.appendChild(wrap);
        return;
    }
    if (data.category === 'video') {
        const video = document.createElement('video');
        video.className = 'bp-preview-media';
        video.controls = true;
        video.src = data.fileUrl;
        body.appendChild(video);
        return;
    }
    if (data.category === 'audio') {
        const audio = document.createElement('audio');
        audio.style.width = '100%';
        audio.controls = true;
        audio.src = data.fileUrl;
        body.appendChild(audio);
        return;
    }
    if (data.isText) {
        if (data.truncated) {
            const note = document.createElement('p');
            note.className = 'bp-art-hint';
            note.style.marginBottom = '8px';
            note.textContent = `文件较大（${formatByteSize(data.size)}），当前仅预览前 256 KiB；可用右上角「资源管理器」在外部编辑器查看全文。`;
            body.appendChild(note);
        }
        const ext = String(data.ext || '').toUpperCase();
        const isMarkdown = ext === 'MD' || ext === 'MARKDOWN';
        if (isMarkdown || (!globalThis.hljs && (data.textContent || '').length < 120000)) {
            await ensureBlueprintChatAssets({ doc: document }).catch(() => {});
            if (activePreviewRelPath !== relPath) return;
        }
        if (isMarkdown && globalThis.marked?.parse && globalThis.DOMPurify?.sanitize) {
            const md = document.createElement('div');
            md.className = 'bp-preview-markdown';
            const rawHtml = globalThis.marked.parse(data.textContent || '', { gfm: true, breaks: true });
            md.innerHTML = globalThis.DOMPurify.sanitize(rawHtml);
            if (globalThis.hljs?.highlightElement) {
                md.querySelectorAll('pre code').forEach((block) => {
                    try { globalThis.hljs.highlightElement(block); } catch { /* ignore */ }
                });
            }
            md.addEventListener('click', (event) => {
                const anchor = event.target?.closest?.('a[href]');
                if (!anchor) return;
                const href = anchor.getAttribute('href') || '';
                if (!href) return;
                event.preventDefault();
                if (/^https?:\/\//i.test(href)) {
                    void api?.blueprintOpenExternalUrl?.({ url: href });
                    return;
                }
                const targetRel = resolveWorkspaceRelPathFromLink(href, activeWork?.workspace?.path || '', relPath);
                if (targetRel) {
                    void openWorkspaceFilePreview(targetRel);
                }
            });
            body.appendChild(md);
            return;
        }
        let text = data.textContent || '';
        if (ext === 'JSON' && !data.truncated) {
            try {
                text = JSON.stringify(JSON.parse(text), null, 2);
            } catch {
                // 保持原文
            }
        }
        const pre = document.createElement('pre');
        pre.className = 'bp-preview-code';
        const code = document.createElement('code');
        code.textContent = text;
        pre.appendChild(code);
        body.appendChild(pre);
        if (globalThis.hljs?.highlightElement && text.length < 120000) {
            try { globalThis.hljs.highlightElement(code); } catch { /* ignore */ }
        }
        return;
    }
    const fallback = document.createElement('div');
    fallback.className = 'bp-art-section';
    fallback.innerHTML = `<p class="bp-art-summary">此文件类型（${data.ext || '二进制'}，${formatByteSize(data.size)}）暂不支持直接内联预览，可点击右上角「资源管理器」用系统默认程序打开。</p>`;
    body.appendChild(fallback);
}

async function quickRegisterWorkspaceFileAsArtifact(entry, node) {
    if (!activeWork || !node || !entry?.relPath) return;
    const kind = inferArtifactKindFromFile(entry);
    const res = await api?.blueprintArtifactPublish?.({
        workspacePath: activeWork.workspace.path,
        workId: activeWork.id,
        ownerNodeId: node.id,
        kind,
        name: entry.name,
        path: entry.relPath,
        summary: '',
        requiresApproval: false,
    });
    if (!res?.success) {
        setFeedback($('bp-studio-feedback'), res?.message || '设为交付物失败', 'error');
        return;
    }
    activeWork = res.data.state;
    renderCanvasNodes();
    const curNode = activeWork.nodes?.find((n) => n.id === node.id) || node;
    renderDrawerArtifacts(curNode);
    renderDrawerDeps(curNode);
    setFeedback($('bp-studio-feedback'), `已将「${entry.name}」登记为 ${curNode.code || ''} 交付物`, 'ok');
}

function buildUnifiedArtifactItems(node, allArts, nodeNameById) {
    const files = workspaceFilesCache.workspacePath === activeWork?.workspace?.path
        ? workspaceFilesCache.files
        : [];
    const artByPath = new Map();
    for (const art of allArts) {
        if (!art?.path) continue;
        if (!artByPath.has(art.path)) artByPath.set(art.path, art);
    }
    const inputSet = new Set(Array.isArray(node.inputArtifactIds) ? node.inputArtifactIds : []);
    const merged = [];
    const seenPaths = new Set();

    for (const f of files) {
        const art = artByPath.get(f.relPath) || null;
        seenPaths.add(f.relPath);
        merged.push({
            relPath: f.relPath,
            name: f.name,
            dir: f.dir || '',
            ext: f.ext || 'FILE',
            category: f.category || 'other',
            size: f.size || 0,
            mtimeMs: f.mtimeMs || 0,
            fileUrl: f.fileUrl || '',
            textPreview: f.textPreview || '',
            fileExists: true,
            artifact: art,
            ownerNodeId: art?.ownerNodeId || null,
            ownerLabel: art?.ownerNodeId ? (nodeNameById.get(art.ownerNodeId) || art.ownerNodeId) : '',
            isOwned: Boolean(art && art.ownerNodeId === node.id),
            isInput: Boolean(art && inputSet.has(art.id)),
        });
    }

    for (const art of allArts) {
        if (!art?.path || seenPaths.has(art.path)) continue;
        const extRaw = art.path.includes('.') ? art.path.split('.').pop().toUpperCase() : 'FILE';
        merged.push({
            relPath: art.path,
            name: art.path.split('/').pop() || art.name,
            dir: art.path.includes('/') ? art.path.slice(0, art.path.lastIndexOf('/')) : '',
            ext: extRaw,
            category: 'other',
            size: art.fileSize || 0,
            mtimeMs: art.updatedAt || 0,
            fileUrl: '',
            textPreview: art.summary || '',
            fileExists: Boolean(art.fileExists),
            artifact: art,
            ownerNodeId: art.ownerNodeId || null,
            ownerLabel: art.ownerNodeId ? (nodeNameById.get(art.ownerNodeId) || art.ownerNodeId) : '',
            isOwned: art.ownerNodeId === node.id,
            isInput: inputSet.has(art.id),
        });
    }

    const viewScope = $('bp-art-view-scope')?.value || 'all-files';
    const nodeScope = $('bp-art-node-scope')?.value || 'workspace';
    const typeFilter = $('bp-art-type-filter')?.value || 'all';
    const query = ($('bp-art-search')?.value || '').trim().toLowerCase();

    return merged.filter((item) => {
        if (viewScope === 'artifacts-only' && !item.artifact) return false;
        if (viewScope === 'inputs-only' && !item.isInput) return false;
        if (nodeScope === 'current-node' && !item.isOwned && !item.isInput) return false;
        if (typeFilter !== 'all' && item.category !== typeFilter) return false;
        if (query) {
            const hay = `${item.name} ${item.relPath} ${item.artifact?.name || ''} ${item.artifact?.summary || ''} ${item.textPreview || ''} ${item.ownerLabel || ''}`.toLowerCase();
            if (!hay.includes(query)) return false;
        }
        return true;
    });
}

function renderArtifactCardGrid(node, items, allArts, nodeNameById) {
    const strip = $('bp-art-inputs-strip');
    const chipsEl = $('bp-art-inputs-chips');
    const inputArts = allArts.filter((a) => a && (node.inputArtifactIds || []).includes(a.id));
    if (strip && chipsEl) {
        chipsEl.innerHTML = '';
        strip.hidden = inputArts.length === 0;
        for (const art of inputArts) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = `bp-art-input-chip${art.status === 'stale' ? ' is-stale' : ''}`;
            chip.title = `来自 ${nodeNameById.get(art.ownerNodeId) || '其他节点'} · 点击预览`;
            chip.textContent = `${art.name} (v${art.version || 1})`;
            chip.addEventListener('click', () => void openWorkspaceFilePreview(art.path, art));
            chipsEl.appendChild(chip);
        }
    }

    const summaryEl = $('bp-art-grid-summary');
    const gridEl = $('bp-art-grid');
    if (summaryEl) {
        if (workspaceFilesCache.loading && !workspaceFilesCache.loadedAt) {
            summaryEl.textContent = '正在扫描工作区文件…';
        } else {
            const regCount = items.filter((it) => Boolean(it.artifact)).length;
            summaryEl.textContent = `共 ${items.length} 项文件（其中已登记交付 ${regCount} 项${workspaceFilesCache.truncated ? '，已截断前 400 个' : ''}）`;
        }
    }
    if (!gridEl) return;
    gridEl.innerHTML = '';
    if (!items.length) {
        gridEl.innerHTML = '<p class="bp-empty-hint">当前筛选下没有匹配的文件或交付物。让节点产出文件，或点击上方「刷新」重新扫描工作区。</p>';
        return;
    }

    for (const item of items) {
        const art = item.artifact;
        const card = document.createElement('article');
        card.className = `bp-file-card${art ? ' is-artifact' : ''}${art?.status === 'stale' ? ' is-stale' : ''}`;

        const head = document.createElement('div');
        head.className = 'bp-file-card-head';
        const extBadge = document.createElement('span');
        extBadge.className = 'bp-file-ext-badge';
        extBadge.textContent = item.ext;
        const sizeEl = document.createElement('span');
        sizeEl.className = 'bp-file-size';
        sizeEl.textContent = item.fileExists ? formatByteSize(item.size) : '未落盘';
        head.append(extBadge, sizeEl);

        const preview = document.createElement('div');
        preview.className = 'bp-file-card-preview';
        preview.title = `点击预览 ${item.relPath}`;
        preview.addEventListener('click', () => void openWorkspaceFilePreview(item.relPath, art));
        if (item.fileExists && item.category === 'image' && item.fileUrl) {
            const img = document.createElement('img');
            img.loading = 'lazy';
            img.src = item.fileUrl;
            img.alt = item.name;
            preview.appendChild(img);
        } else if (item.textPreview) {
            const pre = document.createElement('pre');
            pre.className = 'bp-file-card-snippet';
            pre.textContent = item.textPreview;
            preview.appendChild(pre);
        } else {
            const ph = document.createElement('div');
            ph.className = 'bp-file-card-placeholder';
            ph.textContent = item.fileExists ? `点击打开 ${item.ext} 预览` : '等待节点写入文件';
            preview.appendChild(ph);
        }

        const body = document.createElement('div');
        body.className = 'bp-file-card-body';
        if (art) {
            const tags = document.createElement('div');
            tags.className = 'bp-file-card-tags';
            const ownerTag = document.createElement('span');
            ownerTag.className = 'bp-file-tag is-node';
            ownerTag.textContent = `${item.ownerLabel || '节点'} · v${art.version || 1}`;
            tags.appendChild(ownerTag);

            const kindTag = document.createElement('span');
            kindTag.className = 'bp-file-tag';
            kindTag.textContent = formatArtifactKindLabel(art.kind);
            tags.appendChild(kindTag);

            const stTag = document.createElement('span');
            stTag.className = `bp-file-tag${art.status === 'approved' ? ' is-approved' : (art.status === 'stale' ? ' is-stale' : '')}`;
            stTag.textContent = formatArtifactStatusLabel(art.status);
            tags.appendChild(stTag);
            body.appendChild(tags);
        }
        const title = document.createElement('div');
        title.className = 'bp-file-card-title';
        title.textContent = art?.name || item.name;
        title.title = art?.name ? `${art.name} (${item.relPath})` : item.relPath;
        const sub = document.createElement('div');
        sub.className = 'bp-file-card-sub';
        const timeStr = formatShortTime(item.mtimeMs);
        sub.textContent = timeStr ? `${item.relPath} · ${timeStr}` : item.relPath;
        sub.title = item.relPath;
        body.append(title, sub);

        const actions = document.createElement('div');
        actions.className = 'bp-file-card-actions';
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.textContent = '打开';
        openBtn.addEventListener('click', () => void openWorkspaceFilePreview(item.relPath, art));

        const quoteBtn = document.createElement('button');
        quoteBtn.type = 'button';
        quoteBtn.textContent = '引用';
        quoteBtn.title = '把文件路径引用到当前节点输入框';
        quoteBtn.addEventListener('click', () => quotePathToChat(item.relPath));

        const revealBtn = document.createElement('button');
        revealBtn.type = 'button';
        revealBtn.textContent = '资源管理器';
        revealBtn.title = '在本地文件夹中显示';
        revealBtn.addEventListener('click', () => void revealWorkspaceFile(item.relPath));

        actions.append(openBtn, quoteBtn, revealBtn);
        if (!art && item.fileExists) {
            const markBtn = document.createElement('button');
            markBtn.type = 'button';
            markBtn.textContent = '设为交付';
            markBtn.title = `登记为 ${node.code || ''} 节点的正式交付物`;
            markBtn.addEventListener('click', () => void quickRegisterWorkspaceFileAsArtifact(item, node));
            actions.appendChild(markBtn);
        }

        card.append(head, preview, body, actions);
        gridEl.appendChild(card);
    }
}

function renderArtifactTree(items) {
    const treeEl = $('bp-art-tree');
    if (!treeEl) return;
    treeEl.innerHTML = '';
    if (!items.length) {
        treeEl.innerHTML = '<p class="bp-empty-hint">暂无符合条件的文件。</p>';
        return;
    }
    const rootNode = { name: '', dirs: new Map(), files: [] };
    for (const item of items) {
        const parts = item.relPath.split('/').filter(Boolean);
        let cursor = rootNode;
        for (let i = 0; i < parts.length - 1; i += 1) {
            const seg = parts[i];
            if (!cursor.dirs.has(seg)) {
                cursor.dirs.set(seg, { name: seg, dirs: new Map(), files: [] });
            }
            cursor = cursor.dirs.get(seg);
        }
        cursor.files.push(item);
    }

    const renderDir = (dirObj, depth = 0) => {
        const frag = document.createDocumentFragment();
        const sortedDirs = [...dirObj.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
        for (const sub of sortedDirs) {
            const details = document.createElement('details');
            details.className = 'bp-tree-dir';
            if (depth < 2) details.open = true;
            const summary = document.createElement('summary');
            summary.className = 'bp-tree-dir-summary';
            summary.textContent = `📁 ${sub.name}`;
            details.appendChild(summary);
            details.appendChild(renderDir(sub, depth + 1));
            frag.appendChild(details);
        }
        const sortedFiles = [...dirObj.files].sort((a, b) => a.name.localeCompare(b.name));
        for (const item of sortedFiles) {
            const row = document.createElement('div');
            row.className = 'bp-tree-file-row';
            const main = document.createElement('div');
            main.className = 'bp-tree-file-main';
            main.addEventListener('click', () => void openWorkspaceFilePreview(item.relPath, item.artifact));
            const badge = document.createElement('span');
            badge.className = 'bp-file-ext-badge';
            badge.textContent = item.ext;
            const nameSpan = document.createElement('span');
            nameSpan.className = 'bp-tree-file-name';
            nameSpan.textContent = item.artifact ? `${item.name} · [${item.ownerLabel || '交付'}]` : item.name;
            main.append(badge, nameSpan);

            const ops = document.createElement('div');
            ops.className = 'bp-tree-file-ops';
            const qBtn = document.createElement('button');
            qBtn.type = 'button';
            qBtn.textContent = '引用';
            qBtn.addEventListener('click', () => quotePathToChat(item.relPath));
            const rBtn = document.createElement('button');
            rBtn.type = 'button';
            rBtn.textContent = '定位';
            rBtn.addEventListener('click', () => void revealWorkspaceFile(item.relPath));
            ops.append(qBtn, rBtn);
            row.append(main, ops);
            frag.appendChild(row);
        }
        return frag;
    };

    treeEl.appendChild(renderDir(rootNode, 0));
}

function renderDrawerArtifacts(node) {
    if (!activeWork || !node) return;
    const allArts = Array.isArray(activeWork.artifacts) ? activeWork.artifacts : [];
    const ownedArts = allArts.filter((a) => a && a.ownerNodeId === node.id);
    const inputIds = new Set(Array.isArray(node.inputArtifactIds) ? node.inputArtifactIds : []);
    const badgeEl = $('bp-drawer-artifact-count');
    if (badgeEl) {
        const artTotal = ownedArts.length + inputIds.size;
        badgeEl.textContent = String(artTotal);
        badgeEl.dataset.count = String(artTotal);
    }
    if ($('bp-art-manage-badge')) {
        $('bp-art-manage-badge').textContent = String(allArts.length);
    }

    const nodeNameById = new Map((activeWork.nodes || []).map((n) => [n.id, `${n.code || ''} ${n.name}`.trim()]));
    const visualItems = buildUnifiedArtifactItems(node, allArts, nodeNameById);
    renderArtifactCardGrid(node, visualItems, allArts, nodeNameById);
    renderArtifactTree(visualItems);

    const inputsEl = $('bp-art-inputs-list');
    if (inputsEl) {
        const candidates = allArts.filter((a) => a && a.ownerNodeId !== node.id);
        inputsEl.innerHTML = '';
        if (!candidates.length) {
            inputsEl.innerHTML = '<p class="bp-empty-hint">其他节点暂未登记可供引用的产出文件。</p>';
        } else {
            for (const art of candidates) {
                const row = document.createElement('label');
                row.className = 'bp-art-bind-row';
                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = inputIds.has(art.id);
                cb.addEventListener('change', async () => {
                    const nextSet = new Set(node.inputArtifactIds || []);
                    if (cb.checked) nextSet.add(art.id);
                    else nextSet.delete(art.id);
                    const res = await api?.blueprintArtifactBindInputs?.({
                        workspacePath: activeWork.workspace.path,
                        workId: activeWork.id,
                        nodeId: node.id,
                        inputArtifactIds: [...nextSet],
                    });
                    if (!res?.success) {
                        cb.checked = !cb.checked;
                        setFeedback($('bp-studio-feedback'), res?.message || '更新参考文件绑定失败', 'error');
                        return;
                    }
                    activeWork = res.data.state;
                    renderCanvasNodes();
                    renderDrawerArtifacts(activeWork.nodes.find((n) => n.id === node.id) || node);
                    setFeedback($('bp-studio-feedback'), '已更新上游参考文件，下次运行时将自动带入', 'ok');
                });
                const info = document.createElement('div');
                info.style.minWidth = '0';
                info.style.flex = '1';
                const title = document.createElement('div');
                title.innerHTML = `<strong></strong> <span class="bp-art-ver"></span> <span class="bp-art-kind"></span>`;
                title.querySelector('strong').textContent = art.name;
                title.querySelector('.bp-art-ver').textContent = `v${art.version || 1} · ${formatArtifactStatusLabel(art.status)}`;
                title.querySelector('.bp-art-kind').textContent = formatArtifactKindLabel(art.kind);
                const meta = document.createElement('div');
                meta.className = 'bp-art-path';
                meta.textContent = `${art.path}（来自：${nodeNameById.get(art.ownerNodeId) || '未知'} · ${formatArtifactDigest(art)}）`;
                info.appendChild(title);
                info.appendChild(meta);
                row.appendChild(cb);
                row.appendChild(info);
                inputsEl.appendChild(row);
            }
        }
    }

    const ownedEl = $('bp-art-owned-list');
    if (ownedEl) {
        ownedEl.innerHTML = '';
        if (!ownedArts.length) {
            ownedEl.innerHTML = '<p class="bp-empty-hint">该节点暂无正式登记的交付物；可在「卡片预览」对任意工作区文件点「设为交付」，或在下方填写。</p>';
        } else {
            for (const art of ownedArts) {
                const card = document.createElement('div');
                card.className = 'bp-art-item';
                card.innerHTML = `
                    <div class="bp-art-item-top">
                        <div class="bp-art-title-wrap">
                            <strong></strong>
                            <span class="bp-art-kind"></span>
                            <span class="bp-art-ver"></span>
                        </div>
                        <div class="bp-art-actions">
                            <select class="bp-art-status-select" title="确认状态">
                                <option value="draft">待确认</option>
                                <option value="approved">已确认</option>
                                <option value="stale">需核对</option>
                            </select>
                            <button type="button" class="bp-art-del-btn" title="移出交付列表">×</button>
                        </div>
                    </div>
                    <div class="bp-art-path bp-art-clickable" title="点击预览文件内容"></div>
                    <div class="bp-art-meta"></div>
                    <p class="bp-art-summary" hidden></p>
                `;
                card.querySelector('strong').textContent = art.name;
                card.querySelector('.bp-art-kind').textContent = formatArtifactKindLabel(art.kind);
                card.querySelector('.bp-art-ver').textContent = `v${art.version || 1}`;
                const pathEl = card.querySelector('.bp-art-path');
                pathEl.textContent = art.path;
                pathEl.addEventListener('click', () => void openWorkspaceFilePreview(art.path, art));
                const consumers = Array.isArray(art.consumerNodeIds) ? art.consumerNodeIds.length : 0;
                card.querySelector('.bp-art-meta').textContent = `${formatArtifactDigest(art)} · 下游引用 ${consumers} 处`;
                const sumEl = card.querySelector('.bp-art-summary');
                if (art.summary) {
                    sumEl.textContent = art.summary;
                    sumEl.hidden = false;
                }
                const stSelect = card.querySelector('.bp-art-status-select');
                stSelect.value = art.status || 'draft';
                stSelect.addEventListener('change', async () => {
                    const res = await api?.blueprintArtifactStatus?.({
                        workspacePath: activeWork.workspace.path,
                        workId: activeWork.id,
                        artifactId: art.id,
                        status: stSelect.value,
                    });
                    if (!res?.success) {
                        stSelect.value = art.status || 'draft';
                        setFeedback($('bp-studio-feedback'), res?.message || '更新状态失败', 'error');
                        return;
                    }
                    activeWork = res.data.state;
                    renderCanvasNodes();
                    renderDrawerArtifacts(activeWork.nodes.find((n) => n.id === node.id) || node);
                    setFeedback($('bp-studio-feedback'), `交付物「${art.name}」状态已更新`, 'ok');
                });
                card.querySelector('.bp-art-del-btn').addEventListener('click', async () => {
                    const res = await api?.blueprintArtifactRemove?.({
                        workspacePath: activeWork.workspace.path,
                        workId: activeWork.id,
                        artifactId: art.id,
                    });
                    if (!res?.success) {
                        setFeedback($('bp-studio-feedback'), res?.message || '移除失败', 'error');
                        return;
                    }
                    activeWork = res.data.state;
                    renderCanvasNodes();
                    renderDrawerArtifacts(activeWork.nodes.find((n) => n.id === node.id) || node);
                    setFeedback($('bp-studio-feedback'), `已将「${art.name}」移出交付列表`, 'ok');
                });
                ownedEl.appendChild(card);
            }
        }
    }

    const otherArts = allArts.filter((a) => a && a.ownerNodeId !== node.id);
    const allSectionEl = $('bp-art-all-section');
    const allEl = $('bp-art-all-list');
    if ($('bp-art-all-count')) $('bp-art-all-count').textContent = `${otherArts.length} 项`;
    if (allSectionEl) allSectionEl.hidden = otherArts.length === 0;
    if (allEl) {
        allEl.innerHTML = '';
        for (const art of otherArts) {
            const row = document.createElement('div');
            row.className = 'bp-art-item bp-art-clickable';
            row.title = '点击切换到产出节点';
            row.innerHTML = `
                    <div class="bp-art-item-top">
                        <div class="bp-art-title-wrap">
                            <strong></strong>
                            <span class="bp-art-ver"></span>
                        </div>
                        <span class="bp-art-kind"></span>
                    </div>
                    <div class="bp-art-meta"></div>
                `;
            row.querySelector('strong').textContent = art.name;
            row.querySelector('.bp-art-ver').textContent = `v${art.version || 1} · ${formatArtifactStatusLabel(art.status)}`;
            row.querySelector('.bp-art-kind').textContent = nodeNameById.get(art.ownerNodeId) || '未知节点';
            row.querySelector('.bp-art-meta').textContent = `${art.path} · ${formatArtifactDigest(art)}`;
            row.addEventListener('click', () => {
                if (art.ownerNodeId && art.ownerNodeId !== selectedNodeId) {
                    selectedNodeId = art.ownerNodeId;
                    renderCanvasNodes();
                    void openNodeDrawer();
                }
            });
            allEl.appendChild(row);
        }
    }
}

function renderControlSpeakerFilter(node, messages, host) {
    const bar = $('bp-chat-speaker-filter');
    if (!bar) return;
    const isControlNode = Boolean(activeWork?.controlTopic?.topicId && activeWork.controlTopic.topicId === node?.topicId)
        || node?.id === 'node_root';
    if (!isControlNode || !Array.isArray(messages) || messages.length === 0) {
        bar.hidden = true;
        bar.innerHTML = '';
        activeChatSpeakerFilter = 'all';
        host?.setSpeakerFilter?.('all');
        return;
    }
    const nodeById = new Map((activeWork?.nodes || []).map((n) => [n.id, n]));
    const bucketCounts = new Map();
    const bucketLabels = new Map();
    let controllerCount = 0;
    for (const msg of messages) {
        const info = classifyBlueprintMessage(msg);
        if (info.speakerKey === 'controller' || info.speakerKey === 'user') {
            if (info.speakerKey === 'controller') controllerCount += 1;
            continue;
        }
        bucketCounts.set(info.speakerKey, (bucketCounts.get(info.speakerKey) || 0) + 1);
        if (!bucketLabels.has(info.speakerKey)) {
            if (info.sourceNodeId && nodeById.has(info.sourceNodeId)) {
                const src = nodeById.get(info.sourceNodeId);
                const code = src.code ? `${src.code} ` : '';
                const extTag = src.nodeType === 'external' ? ` (${getExternalAdapterShortLabel(src.external?.adapter || 'agy')})` : '';
                bucketLabels.set(info.speakerKey, `${code}${src.name}${extTag}`.trim());
            } else {
                bucketLabels.set(info.speakerKey, info.speakerLabel || '子节点回执');
            }
        }
    }
    if (bucketCounts.size === 0) {
        bar.hidden = true;
        bar.innerHTML = '';
        activeChatSpeakerFilter = 'all';
        host?.setSpeakerFilter?.('all');
        return;
    }
    if (activeChatSpeakerFilter !== 'all' && activeChatSpeakerFilter !== 'controller' && !bucketCounts.has(activeChatSpeakerFilter)) {
        activeChatSpeakerFilter = 'all';
    }

    const chips = [
        { key: 'all', label: `全部 (${messages.length})` },
        { key: 'controller', label: `仅总控${controllerCount > 0 ? ` (${controllerCount})` : ''}` },
        ...[...bucketCounts.entries()].map(([key, count]) => ({
            key,
            label: `${bucketLabels.get(key)} (${count})`,
        })),
    ];

    bar.innerHTML = '';
    bar.hidden = false;
    for (const chip of chips) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `bp-chat-filter-chip${activeChatSpeakerFilter === chip.key ? ' is-active' : ''}`;
        btn.textContent = chip.label;
        btn.dataset.speakerKey = chip.key;
        btn.addEventListener('click', () => {
            activeChatSpeakerFilter = chip.key;
            for (const el of bar.querySelectorAll('.bp-chat-filter-chip')) {
                el.classList.toggle('is-active', el.dataset.speakerKey === chip.key);
            }
            host?.setSpeakerFilter?.(chip.key);
        });
        bar.appendChild(btn);
    }
    host?.setSpeakerFilter?.(activeChatSpeakerFilter);
}

async function openNodeDrawer({ forceReload = false } = {}) {
    const drawer = $('bp-drawer');
    if (!drawer || !activeWork) return;
    const nodes = Array.isArray(activeWork.nodes) ? activeWork.nodes : [];
    const idx = nodes.findIndex((n) => n.id === selectedNodeId);
    const node = idx >= 0 ? nodes[idx] : null;
    if (!node) {
        loadedNodeKey = '';
        drawer.hidden = true;
        chatHost?.clear?.();
        requestAnimationFrame(drawBlueprintWires);
        return;
    }

    const nextKey = `${activeWork.id}:${node.id}`;
    const scopeChanged = loadedNodeKey !== nextKey;
    loadedNodeKey = nextKey;
    if (scopeChanged) {
        attachmentCtrl?.clear?.();
    }

    syncDrawerHeader(node, idx);
    scheduleEmbedChatSync();

    // 内部节点走原生 WebContentsView 真身时，不再驱动被遮挡的底层 chatHost 拉取历史与重渲染
    if (isUsingEmbeddedChatView(node)) {
        if (scopeChanged && chatHost?.clear) chatHost.clear();
        return;
    }

    const listEl = $('bp-history-list');
    if (!forceReload && !scopeChanged && listEl?.children?.length > 0 && node.status === 'running') {
        return;
    }

    const agentObj = cachedAgents.find((a) => a.id === node.agentId) || { id: node.agentId, name: node.agentName };
    // chatHost 的 container 就是 listEl：禁止用 innerHTML 绕过 renderer 清 DOM，否则
    // messageDomCache / 流式投影 / 离屏观察者会持有悬空引用，重渲染与流式补建交错后留下重复气泡。
    if (chatHost?.clear) chatHost.clear();
    else listEl.replaceChildren();
    listEl.innerHTML = '<p class="bp-empty-hint">正在读取 VCPChat 话题历史…</p>';
    const [host, res] = await Promise.all([
        ensureChatHost().catch(() => null),
        api?.blueprintGetNodeHistory?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            nodeId: node.id,
        }),
    ]);
    if (loadedNodeKey !== nextKey) return;
    if (!res?.success) {
        listEl.innerHTML = `<p class="bp-feedback" data-kind="error">${res?.message || '读取历史失败'}</p>`;
        return;
    }
    host?.setScope({
        agent: agentObj,
        topicId: node.topicId,
        agentDirectory: cachedAgents,
        ...(res.data?.renderSettings ? { renderSettings: res.data.renderSettings } : {}),
    });
    const messages = Array.isArray(res.data?.messages) ? res.data.messages : [];
    renderControlSpeakerFilter(node, messages, host);
    if (!messages.length) {
        host?.clear?.();
        listEl.innerHTML = '<p class="bp-empty-hint">该节点对应的 VCPChat 话题暂无对话。在下方输入指令、粘贴截图或添加图片附件即可启动第一轮。</p>';
        return;
    }
    await host?.renderMessages?.(messages);
    listEl.querySelectorAll('.bp-empty-hint, .bp-feedback').forEach((el) => el.remove());
    renderControlSpeakerFilter(node, messages, host);
}

function renderActiveWork(work) {
    activeWork = work || null;
    if (flowlockRuntimeWorkId !== (activeWork?.id || '')) {
        flowlockRuntimeWorkId = activeWork?.id || '';
        flowlockRuntime.clear();
    }
    const homeView = $('bp-home-view');
    const studioView = $('bp-studio-view');
    const crumb = $('bp-work-crumb');
    const addBtn = $('bp-open-add-node');
    const saveTplBtn = $('bp-save-as-template');
    const healthStrip = $('bp-health-strip');
    const inboxPill = $('bp-topbar-inbox');
    const concWrap = $('bp-concurrency-wrap');
    const wakeWrap = $('bp-autowake-wrap');
    const keepAliveWrap = $('bp-keep-alive-wrap');

    if (!activeWork) {
        selectedNodeId = null;
        closeFilePreviewPane();
        workspaceFilesCache = { workspacePath: '', files: [], truncated: false, loadedAt: 0, loading: false };
        homeView.hidden = false;
        studioView.hidden = true;
        addBtn.hidden = true;
        if (saveTplBtn) saveTplBtn.hidden = true;
        healthStrip.hidden = true;
        if (inboxPill) inboxPill.hidden = true;
        if (concWrap) concWrap.hidden = true;
        if (wakeWrap) wakeWrap.hidden = true;
        if (keepAliveWrap) keepAliveWrap.hidden = true;
        crumb.textContent = '选择工作';
        renderHomeTemplates();
        return;
    }

    const enteringStudio = studioView.hidden;
    homeView.hidden = true;
    studioView.hidden = false;
    if (enteringStudio) drawerCollapsed = false;
    addBtn.hidden = false;
    if (saveTplBtn) saveTplBtn.hidden = false;
    healthStrip.hidden = false;
    if (inboxPill) inboxPill.hidden = false;
    if (concWrap) concWrap.hidden = false;
    if (wakeWrap) wakeWrap.hidden = false;
    if (keepAliveWrap) keepAliveWrap.hidden = false;
    if ($('bp-auto-inbox-wrap')) $('bp-auto-inbox-wrap').hidden = false;
    if ($('bp-toggle-direction')) $('bp-toggle-direction').hidden = false;
    crumb.textContent = `${activeWork.workspace?.alias || '工作区'} / ${activeWork.name}`;

    $('bp-active-autowake').checked = Boolean(activeWork.controlTopic?.autoWake);
    const maxConc = String(activeWork.settings?.maxConcurrentNodes || 3);
    if ($('bp-max-concurrent')) $('bp-max-concurrent').value = maxConc;
    if ($('bp-keep-external-alive')) $('bp-keep-external-alive').checked = Boolean(activeWork.settings?.keepExternalAliveOnExit);
    if ($('bp-auto-inbox')) $('bp-auto-inbox').checked = Boolean(activeWork.settings?.autoInboxOnTurnEnd);

    // 默认选中 N0 入口总控节点，打开即与总控对话
    if (!selectedNodeId || !activeWork.nodes?.some((n) => n.id === selectedNodeId)) {
        const root = activeWork.nodes?.find((n) => n.role === 'root' || n.id === 'node_root') || activeWork.nodes?.[0];
        selectedNodeId = root?.id || null;
    }

    renderCanvasNodes();
    if (selectedNodeId) {
        void openNodeDrawer();
    } else {
        $('bp-drawer').hidden = true;
    }
}

async function openWork(ref) {
    if (!api?.blueprintOpenWork) return;
    setFeedback($('bp-home-feedback'), '正在进入蓝图工作区…');
    try {
        const res = await api.blueprintOpenWork(ref);
        if (!res?.success || !res.data) {
            setFeedback($('bp-home-feedback'), res?.message || '打开工作失败', 'error');
            return;
        }
        setFeedback($('bp-home-feedback'), '');
        selectedNodeId = null;
        renderActiveWork(res.data);
        void loadRecentWorks();
        // S3.3：打开工作时的重启恢复摘要（仅在有实际恢复动作时提示）
        const rec = res.recovery;
        if (rec && (rec.attachedAlive || rec.settledExited || rec.canceledQueued || rec.resetInterrupted)) {
            const parts = [];
            if (rec.attachedAlive) parts.push(`重连 ${rec.attachedAlive} 个存活外部任务`);
            if (rec.settledExited) parts.push(`结算 ${rec.settledExited} 个已退出外部任务`);
            if (rec.canceledQueued) parts.push(`取消 ${rec.canceledQueued} 个排队任务`);
            if (rec.resetInterrupted) parts.push(`重置 ${rec.resetInterrupted} 个中断节点`);
            setFeedback($('bp-studio-feedback'), `已完成重启恢复：${parts.join('，')}`, 'ok');
        }
    } catch (error) {
        setFeedback($('bp-home-feedback'), error?.message || '打开工作异常', 'error');
    }
}

function populateParentSelect(preferredParentId = null) {
    const select = $('bp-node-parent');
    if (!select || !activeWork) return;
    const nodes = Array.isArray(activeWork.nodes) ? activeWork.nodes : [];
    select.innerHTML = '';
    for (const node of nodes) {
        const opt = document.createElement('option');
        opt.value = node.id;
        opt.textContent = `${node.code || ''} ${node.name}`.trim();
        select.appendChild(opt);
    }
    if (preferredParentId && nodes.some((n) => n.id === preferredParentId)) {
        select.value = preferredParentId;
    }
}

function syncExternalAdapterFormUI(adapter = getSelectedExtAdapter()) {
    const isMcode = adapter === 'minimax-code';
    const displayName = getExternalAdapterDisplayName(adapter);
    if ($('bp-ext-probe-btn')) $('bp-ext-probe-btn').textContent = isMcode ? '探测 mcode CLI' : '探测 agy CLI';
    if ($('bp-ext-mode-label')) $('bp-ext-mode-label').textContent = `执行模式（${isMcode ? 'mcode' : 'agy'}）`;
    const modeSelect = $('bp-ext-mode');
    if (modeSelect && modeSelect.options.length >= 3) {
        modeSelect.options[0].textContent = isMcode
            ? '只读分析 (analyze / smart+只读约束) — 仅读取与排查，不改源码'
            : '只读分析 (analyze / plan) — 仅读取与排查，不改源码';
        modeSelect.options[1].textContent = isMcode
            ? '补丁建议 (patch / smart+补丁约束) — 输出修改方案，不落盘'
            : '补丁建议 (patch / plan) — 输出修改方案，不落盘';
        modeSelect.options[2].textContent = isMcode
            ? '改写写入 (write / full) — 允许直接创建或修改工作区文件'
            : '改写写入 (write / auto) — 允许直接创建或修改工作区文件';
    }
    if ($('bp-ext-model-label')) {
        $('bp-ext-model-label').textContent = isMcode
            ? '指定模型（可留空走 mcode 当前认证/默认模型）'
            : '指定模型（多数模型已内置思考强度，留空由 agy 默认）';
    }
    if ($('bp-ext-bin-label')) $('bp-ext-bin-label').textContent = isMcode ? 'mcode 可执行文件路径（可选）' : 'agy 可执行文件路径（可选）';
    if ($('bp-ext-bin')) $('bp-ext-bin').placeholder = isMcode ? '留空自动查找 mcode.cmd / mcode' : '留空自动查找 agy.exe';
    if ($('bp-ext-models-refresh')) {
        $('bp-ext-models-refresh').title = isMcode
            ? '从本机 mcode provider list 重新探测认证与模型'
            : '从本机 agy models 重新拉取模型列表';
    }
    const maxOpt = $('bp-ext-effort')?.querySelector('option[value="max"]');
    if (maxOpt) maxOpt.hidden = false;
    if ($('bp-add-node-hint') && $('bp-node-type')?.value === 'external') {
        $('bp-add-node-hint').textContent = `节点将启动本机 ${displayName} CLI（FIFO 默认并发 1）执行任务；独立 VCPChat 话题仅用于沉淀输入输出工作记录，不调用 VCP 模型生成。`;
    }
}

async function runExternalProbe(force = false, adapter = getSelectedExtAdapter()) {
    const statusEl = $('bp-ext-probe-status');
    const binPath = $('bp-ext-bin')?.value?.trim() || '';
    const proxyUrl = $('bp-ext-proxy')?.value?.trim() || '';
    const shortName = adapter === 'minimax-code' ? 'mcode' : 'agy';
    const cachedProbe = externalProbeCacheByAdapter.get(adapter);
    if (!force && !binPath && !proxyUrl && cachedProbe) {
        if (statusEl && adapter === getSelectedExtAdapter()) {
            statusEl.dataset.ok = cachedProbe.available ? 'true' : 'false';
            statusEl.textContent = cachedProbe.available
                ? `已就绪 · ${cachedProbe.versionOutput || cachedProbe.resolvedPath}`
                : `未检测到 ${shortName}：${cachedProbe.error || '请在高级选项填写路径'}`;
        }
        return cachedProbe;
    }
    if (statusEl && adapter === getSelectedExtAdapter()) {
        statusEl.dataset.ok = '';
        statusEl.textContent = `正在探测本机 ${shortName} CLI…`;
    }
    const res = await api?.blueprintProbeExternalCli?.({
        adapter,
        binPath,
        workspacePath: activeWork?.workspace?.path || '',
        proxyUrl,
    });
    const probe = res?.success ? res.data : { available: false, error: res?.message || '探测失败' };
    if (!binPath && !proxyUrl) externalProbeCacheByAdapter.set(adapter, probe);
    if (statusEl && adapter === getSelectedExtAdapter()) {
        statusEl.dataset.ok = probe?.available ? 'true' : 'false';
        statusEl.textContent = probe?.available
            ? `已就绪 · ${probe.versionOutput || probe.resolvedPath}`
            : `未检测到 ${shortName}：${probe?.error || '请在高级选项填写完整路径'}`;
    }
    return probe;
}

function syncExternalEffortControl(adapter = getSelectedExtAdapter()) {
    const effortSelect = $('bp-ext-effort');
    if (!effortSelect) return;
    const modelId = $('bp-ext-model-custom')?.value?.trim() || $('bp-ext-model')?.value?.trim() || '';
    const models = cachedExternalModelsByAdapter.get(adapter) || [];
    const matched = modelId ? models.find((m) => m && m.id === modelId) : null;
    const hasFixedBehavior = adapter === 'agy'
        ? Boolean(
            modelId
            && (/-(?:low|medium|high|xhigh|max)$/i.test(modelId) || /^gemini-pro-orchestrator/i.test(modelId))
        )
        : Boolean(matched && Array.isArray(matched.effortOptions) && matched.effortOptions.length === 0);
    if (hasFixedBehavior) {
        effortSelect.value = '';
        effortSelect.disabled = true;
        effortSelect.title = '所选模型不支持额外 --effort 参数，默认自动沿用模型内置思考设置';
    } else {
        effortSelect.disabled = false;
        effortSelect.title = adapter === 'minimax-code'
            ? '支持 M4 / M3.1-Flash / DeepSeek-Flash-1214 的 low..max；若切换未声明强度选项的模型建议留空'
            : '';
    }
}

function setAddNodeType(nextType = 'internal') {
    const type = nextType === 'external' ? 'external' : 'internal';
    if ($('bp-node-type')) $('bp-node-type').value = type;
    document.querySelectorAll('#bp-node-type-toggle .bp-type-btn').forEach((btn) => {
        btn.classList.toggle('is-active', btn.dataset.nodeType === type);
    });
    if ($('bp-internal-agent-fields')) $('bp-internal-agent-fields').hidden = type === 'external';
    if ($('bp-external-agy-fields')) $('bp-external-agy-fields').hidden = type !== 'external';
    if ($('bp-add-node-hint')) {
        const adapter = getSelectedExtAdapter();
        $('bp-add-node-hint').textContent = type === 'external'
            ? `节点将启动本机 ${getExternalAdapterDisplayName(adapter)} CLI（FIFO 默认并发 1）执行任务；独立 VCPChat 话题仅用于沉淀输入输出工作记录，不调用 VCP 模型生成。`
            : '节点将自动在所选 Agent 下创建独立 VCPChat 话题实现并发隔离；若施工需要工程化管理，将由系统自动结合 V 工程处理。';
    }
    if (type === 'external') {
        const adapter = getSelectedExtAdapter();
        syncExternalAdapterFormUI(adapter);
        syncExternalEffortControl(adapter);
        void runExternalProbe(false, adapter);
        void loadExternalModels({ adapter, forceRefresh: false });
    }
}

function openAddNodeDialog(parentId = null) {
    const dialog = $('bp-add-node-dialog');
    if (!dialog) return;
    populateParentSelect(parentId);
    populateAgentSelect($('bp-node-agent'));
    populateModelSelect();
    populateMasterSelect($('bp-node-master'));
    renderSkillCheckboxes($('bp-node-skills'), []);
    createDescAttachmentCtrl?.clear?.();
    setAddNodeType('internal');
    if (!dialog.open) dialog.showModal();
    $('bp-node-name')?.focus();
}

async function triggerDeleteNode(node) {
    if (!activeWork || !node) return;
    const ok = window.confirm(`确定删除节点「${node.code || ''} ${node.name}」及其所有子节点吗？（不会删除 VCPChat 历史文件）`);
    if (!ok) return;
    const res = await api?.blueprintDeleteNode?.({
        workspacePath: activeWork.workspace.path,
        workId: activeWork.id,
        nodeId: node.id,
    });
    if (!res?.success) {
        setFeedback($('bp-studio-feedback'), res?.message || '删除节点失败', 'error');
        return;
    }
    activeWork = res.data?.state || activeWork;
    if (res.data?.removedIds?.includes(selectedNodeId)) {
        const root = activeWork.nodes?.find((n) => n.role === 'root' || n.id === 'node_root') || activeWork.nodes?.[0];
        selectedNodeId = root?.id || null;
    }
    renderCanvasNodes();
    if (selectedNodeId && !$('bp-drawer').hidden) void openNodeDrawer();
    setFeedback($('bp-studio-feedback'), `已删除节点及子树（共 ${res.data?.removedIds?.length || 1} 个）`, 'ok');
}

async function triggerStartNode(nodeId, promptText, pendingAttachments = []) {
    if (!activeWork || !nodeId) return false;
    setFeedback($('bp-studio-feedback'), '正在启动节点…');
    const res = await api?.blueprintStartNode?.({
        workspacePath: activeWork.workspace.path,
        workId: activeWork.id,
        nodeId,
        promptText,
        attachments: pendingAttachments,
    });
    if (!res?.success) {
        setFeedback($('bp-studio-feedback'), res?.message || '启动节点失败', 'error');
        return false;
    }
    if (res.data?.state) {
        activeWork = res.data.state;
        renderCanvasNodes();
    }
    if (selectedNodeId === nodeId && !$('bp-drawer').hidden) {
        const idx = activeWork.nodes?.findIndex((n) => n.id === nodeId) ?? 0;
        const node = activeWork.nodes?.[idx];
        if (node) syncDrawerHeader(node, idx);
        const listEl = $('bp-history-list');
        listEl?.querySelector('.bp-empty-hint')?.remove();
        if (res.data?.message) {
            const host = chatHost || await ensureChatHost();
            await host?.appendMessage?.(res.data.message);
        }
    }
    const startedStatus = res.data?.node?.status;
    setFeedback($('bp-studio-feedback'), startedStatus === 'running' && res.data?.node?.external?.lastJobStatus === 'queued'
        ? '已加入外部执行队列，排队等待运行…'
        : '已提交推进，节点运行中…', 'ok');
    return true;
}

async function triggerPauseNode(nodeId) {
    if (!activeWork || !nodeId) return;
    setFeedback($('bp-studio-feedback'), '正在暂停节点…');
    const res = await api?.blueprintPauseNode?.({
        workspacePath: activeWork.workspace.path,
        workId: activeWork.id,
        nodeId,
    });
    if (!res?.success) {
        setFeedback($('bp-studio-feedback'), res?.message || '暂停节点失败', 'error');
        return;
    }
    if (res.data?.state) {
        activeWork = res.data.state;
        renderCanvasNodes();
        if (selectedNodeId === nodeId && !$('bp-drawer').hidden) void openNodeDrawer();
    }
    setFeedback($('bp-studio-feedback'), '已暂停节点', 'ok');
}

function wireActions() {
    $('bp-work-crumb')?.addEventListener('click', () => {
        if (activeWork) {
            renderActiveWork(null);
            void Promise.all([loadWorksForSelectedWorkspace(), loadRecentWorks()]);
        }
    });

    $('bp-workspace-select')?.addEventListener('change', () => {
        setFeedback($('bp-home-feedback'), '');
        void loadWorksForSelectedWorkspace();
    });

    $('bp-refresh-all')?.addEventListener('click', () => {
        setFeedback($('bp-home-feedback'), '');
        void Promise.all([
            loadWorkspaces(),
            loadAgentsAndModels({ forceRefreshModels: true }),
            loadRecentWorks(),
        ]);
    });

    $('bp-work-template')?.addEventListener('change', (event) => {
        const tplId = event.target?.value?.trim() || '';
        const tpl = cachedPacks.find((p) => p && p.kind === 'template' && p.id === tplId);
        const goalEl = $('bp-work-goal');
        if (goalEl) {
            goalEl.placeholder = tpl?.goal || '简述本次工作要产出的核心制品与验收标准';
        }
        renderHomeTemplates();
        renderHomeTemplatePreview(tplId);
    });

    $('bp-create-work-form')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const workspaceId = $('bp-workspace-select')?.value?.trim();
        const name = $('bp-work-name')?.value?.trim();
        const goal = $('bp-work-goal')?.value?.trim() || '';
        const templateId = $('bp-work-template')?.value?.trim() || '';
        const controllerAgentId = $('bp-controller-agent')?.value?.trim();
        const selectedAgent = cachedAgents.find((a) => a.id === controllerAgentId);
        const autoWake = Boolean($('bp-control-autowake')?.checked);

        if (!workspaceId) {
            setFeedback($('bp-home-feedback'), '请先启用并选择一个 VCPChat 工作区', 'error');
            return;
        }
        if (!name || !controllerAgentId) {
            setFeedback($('bp-home-feedback'), '请填写工作名称并选择总控 Agent', 'error');
            return;
        }
        setFeedback($('bp-home-feedback'), templateId ? '正在按模板创建蓝图工作与初始节点树…' : '正在创建蓝图工作与控制话题…');
        const res = await api?.blueprintCreateWork?.({
            workspaceId,
            name,
            goal,
            templateId,
            controllerAgentId,
            controllerAgentName: selectedAgent?.name || controllerAgentId,
            autoWake,
        });
        if (!res?.success) {
            setFeedback($('bp-home-feedback'), res?.message || '创建失败', 'error');
            return;
        }
        $('bp-work-name').value = '';
        $('bp-work-goal').value = '';
        if ($('bp-work-template')) $('bp-work-template').value = '';
        setFeedback($('bp-home-feedback'), '');
        selectedNodeId = null;
        renderActiveWork(res.data);
        void Promise.all([loadWorksForSelectedWorkspace(), loadRecentWorks()]);
    });

    $('bp-active-autowake')?.addEventListener('change', async (event) => {
        if (!activeWork) return;
        const checked = Boolean(event.target.checked);
        const res = await api?.blueprintUpdateControlTopic?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            autoWake: checked,
        });
        if (!res?.success) {
            event.target.checked = !checked;
            setFeedback($('bp-studio-feedback'), res?.message || '更新失败', 'error');
            return;
        }
        activeWork = res.data;
        setFeedback($('bp-studio-feedback'), checked ? '已开启总控自动唤醒' : '已关闭总控自动唤醒', 'ok');
    });

    $('bp-max-concurrent')?.addEventListener('change', async (event) => {
        if (!activeWork) return;
        const val = Number(event.target.value);
        const res = await api?.blueprintUpdateSettings?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            maxConcurrentNodes: val,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '更新并发上限失败', 'error');
            return;
        }
        activeWork = res.data;
        setFeedback($('bp-studio-feedback'), `已设置最大并发上限：${val}`, 'ok');
    });

    // S3.3：退出时是否保留外部 CLI 任务续跑（detached），下次打开工作自动重连并结算
    $('bp-keep-external-alive')?.addEventListener('change', async (event) => {
        if (!activeWork) return;
        const checked = Boolean(event.target.checked);
        const res = await api?.blueprintUpdateSettings?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            keepExternalAliveOnExit: checked,
        });
        if (!res?.success) {
            event.target.checked = !checked;
            setFeedback($('bp-studio-feedback'), res?.message || '更新外部任务续跑设置失败', 'error');
            return;
        }
        activeWork = res.data;
        setFeedback($('bp-studio-feedback'), checked ? '已开启：退出时外部任务继续在后台运行' : '已关闭：退出时将停止外部任务', 'ok');
    });

    // M1：轮后自动入收件箱开关
    $('bp-auto-inbox')?.addEventListener('change', async (event) => {
        if (!activeWork) return;
        const checked = Boolean(event.target.checked);
        const res = await api?.blueprintUpdateSettings?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            autoInboxOnTurnEnd: checked,
        });
        if (!res?.success) {
            event.target.checked = !checked;
            setFeedback($('bp-studio-feedback'), res?.message || '更新自动收件设置失败', 'error');
            return;
        }
        activeWork = res.data;
        setFeedback($('bp-studio-feedback'), checked ? '已开启：节点自然结束一轮后自动进入收件箱' : '已关闭：仅显式提问/交卷进入收件箱', 'ok');
    });

    // M1：画布纵向 / 横向树形排布切换
    $('bp-toggle-direction')?.addEventListener('click', async () => {
        if (!activeWork) return;
        const cur = activeWork.settings?.canvasDirection === 'horizontal' ? 'horizontal' : 'vertical';
        const nextDir = cur === 'horizontal' ? 'vertical' : 'horizontal';
        const res = await api?.blueprintUpdateSettings?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            canvasDirection: nextDir,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '切换画布方向失败', 'error');
            return;
        }
        activeWork = res.data;
        renderCanvasNodes();
    });

    // 添加节点弹窗
    $('bp-open-add-node')?.addEventListener('click', () => openAddNodeDialog(selectedNodeId));
    const closeDialog = () => $('bp-add-node-dialog')?.close();
    $('bp-cancel-add-node')?.addEventListener('click', closeDialog);
    $('bp-cancel-add-node-btn')?.addEventListener('click', closeDialog);
    $('bp-node-agent')?.addEventListener('change', () => populateModelSelect());
    $('bp-node-type-toggle')?.addEventListener('click', (event) => {
        const btn = event.target.closest('.bp-type-btn');
        if (!btn) return;
        setAddNodeType(btn.dataset.nodeType || 'internal');
    });
    $('bp-ext-adapter')?.addEventListener('change', () => {
        const adapter = getSelectedExtAdapter();
        if ($('bp-ext-model')) $('bp-ext-model').value = '';
        if ($('bp-ext-model-custom')) $('bp-ext-model-custom').value = '';
        syncExternalAdapterFormUI(adapter);
        syncExternalEffortControl(adapter);
        populateExtModelSelect(adapter);
        void runExternalProbe(false, adapter);
        void loadExternalModels({ adapter, forceRefresh: false });
    });
    $('bp-ext-probe-btn')?.addEventListener('click', () => {
        const adapter = getSelectedExtAdapter();
        void runExternalProbe(true, adapter);
        void loadExternalModels({ adapter, forceRefresh: true });
    });
    $('bp-ext-models-refresh')?.addEventListener('click', () => {
        void loadExternalModels({ adapter: getSelectedExtAdapter(), forceRefresh: true });
    });
    $('bp-ext-model')?.addEventListener('change', () => syncExternalEffortControl());
    $('bp-ext-model-custom')?.addEventListener('input', () => syncExternalEffortControl());

    $('bp-node-create-form')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (!activeWork) return;
        const nodeType = $('bp-node-type')?.value === 'external' ? 'external' : 'internal';
        const parentId = $('bp-node-parent')?.value?.trim() || null;
        const name = $('bp-node-name')?.value?.trim();
        const description = $('bp-node-desc')?.value?.trim() || '';
        const descriptionAttachments = (createDescAttachmentCtrl?.toMessageAttachments?.() || [])
            .map(attachmentToStoredContractItem)
            .filter(Boolean);
        const isolationMode = $('bp-node-isolation-mode')?.value || 'auto';
        const masterId = $('bp-node-master')?.value?.trim() || '';
        const skillIds = [...document.querySelectorAll('#bp-node-skills input[type="checkbox"]:checked')]
            .map((el) => el.value)
            .filter(Boolean);
        if (!name) return;

        let payload;
        if (nodeType === 'external') {
            const adapter = getSelectedExtAdapter();
            const selectedModel = $('bp-ext-model-custom')?.value?.trim() || $('bp-ext-model')?.value?.trim() || '';
            payload = {
                workspacePath: activeWork.workspace.path,
                workId: activeWork.id,
                parentId,
                nodeType: 'external',
                adapter,
                name,
                description,
                descriptionAttachments,
                isolationMode,
                masterId,
                skillIds,
                mode: $('bp-ext-mode')?.value || 'analyze',
                effort: $('bp-ext-effort')?.value || '',
                model: selectedModel,
                binPath: $('bp-ext-bin')?.value?.trim() || '',
                proxyUrl: $('bp-ext-proxy')?.value?.trim() || '',
            };
        } else {
            const agentId = $('bp-node-agent')?.value?.trim();
            const model = $('bp-node-model')?.value?.trim() || '';
            const selectedAgent = cachedAgents.find((a) => a.id === agentId);
            if (!agentId) {
                setFeedback($('bp-studio-feedback'), '请选择执行 Agent', 'error');
                return;
            }
            payload = {
                workspacePath: activeWork.workspace.path,
                workId: activeWork.id,
                parentId,
                nodeType: 'internal',
                name,
                description,
                descriptionAttachments,
                isolationMode,
                masterId,
                skillIds,
                agentId,
                agentName: selectedAgent?.name || agentId,
                model,
            };
        }

        const res = await api?.blueprintCreateNode?.(payload);
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '创建节点失败', 'error');
            return;
        }
        $('bp-node-name').value = '';
        $('bp-node-desc').value = '';
        createDescAttachmentCtrl?.clear?.();
        if ($('bp-node-isolation-mode')) $('bp-node-isolation-mode').value = 'auto';
        if ($('bp-node-master')) $('bp-node-master').value = '';
        renderSkillCheckboxes($('bp-node-skills'), []);
        if ($('bp-ext-model')) $('bp-ext-model').value = '';
        if ($('bp-ext-model-custom')) $('bp-ext-model-custom').value = '';
        closeDialog();
        selectedNodeId = res.data?.node?.id || null;
        activeWork = res.data?.state || activeWork;
        renderCanvasNodes();
        void openNodeDrawer();
        setFeedback($('bp-studio-feedback'), `已创建节点「${res.data?.node?.name || name}」`, 'ok');
    });

    // 抽屉内与左侧纵向导航轨交互
    const openTabFromRail = (tabName) => {
        if (!activeWork) return;
        const needOpen = drawerCollapsed || $('bp-drawer')?.hidden;
        drawerCollapsed = false;
        if (!selectedNodeId && activeWork.nodes?.length) {
            const root = activeWork.nodes.find((n) => n.role === 'root' || n.id === 'node_root') || activeWork.nodes[0];
            selectedNodeId = root?.id || null;
            renderCanvasNodes();
        }
        setDrawerTab(tabName);
        if (needOpen && selectedNodeId) {
            void openNodeDrawer();
        } else {
            syncRailCollapseUI();
            requestAnimationFrame(drawBlueprintWires);
        }
    };

    document.querySelectorAll('[data-drawer-tab]').forEach((btn) => {
        btn.addEventListener('click', () => openTabFromRail(btn.dataset.drawerTab));
    });

    const toggleRailDrawer = () => {
        if (!activeWork) return;
        if (drawerCollapsed || $('bp-drawer')?.hidden) {
            openTabFromRail(activeDrawerTab || 'chat');
        } else {
            setDrawerCollapsed(true);
        }
    };
    $('bp-rail-toggle')?.addEventListener('click', toggleRailDrawer);
    $('bp-rail-collapse-btn')?.addEventListener('click', toggleRailDrawer);
    $('bp-rail-add-node')?.addEventListener('click', () => openAddNodeDialog(selectedNodeId));
    $('bp-info-goto-chat')?.addEventListener('click', () => setDrawerTab('chat'));
    $('bp-info-goto-artifacts')?.addEventListener('click', () => setDrawerTab('artifacts'));
    $('bp-info-add-child')?.addEventListener('click', () => openAddNodeDialog(selectedNodeId));

    const openSelectedNodeInVcpChat = async () => {
        if (!activeWork || !selectedNodeId) return;
        setFeedback($('bp-studio-feedback'), '正在切回 VCPChat 主窗口并定位节点话题…');
        const res = await api?.blueprintNodeOpenInChat?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            nodeId: selectedNodeId,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '跳转 VCPChat 话题失败', 'error');
            return;
        }
        setFeedback($('bp-studio-feedback'), '已在 VCPChat 主窗口打开该节点对应话题', 'ok');
    };
    $('bp-node-open-vcp')?.addEventListener('click', () => void openSelectedNodeInVcpChat());
    $('bp-info-open-vcp')?.addEventListener('click', () => void openSelectedNodeInVcpChat());

    const runNodeIsolationPrepare = async (overrideMode = null) => {
        if (!activeWork || !selectedNodeId) return;
        const res = await api?.blueprintPrepareNodeIsolation?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            nodeId: selectedNodeId,
            ...(overrideMode ? { mode: overrideMode } : {}),
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '更新隔离环境失败', 'error');
            return;
        }
        if (res.data?.state) {
            activeWork = res.data.state;
            renderCanvasNodes();
            const cur = activeWork.nodes?.find((n) => n.id === selectedNodeId);
            if (cur) syncDrawerHeader(cur);
        }
        const isoReason = res.data?.node?.isolation?.reason || '已完成环境隔离检查';
        setFeedback($('bp-studio-feedback'), isoReason, 'ok');
    };

    $('bp-info-isolation-mode')?.addEventListener('change', (event) => {
        void runNodeIsolationPrepare(event.target?.value || 'auto');
    });

    $('bp-info-model-apply')?.addEventListener('click', () => {
        void applyNodeModelEdit($('bp-info-model-input')?.value || '');
    });
    $('bp-info-model-reset')?.addEventListener('click', () => {
        const input = $('bp-info-model-input');
        if (input) input.value = '';
        void applyNodeModelEdit('');
    });
    $('bp-info-model-input')?.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        void applyNodeModelEdit(event.target.value || '');
    });
    $('bp-info-model-input')?.addEventListener('change', (event) => {
        void applyNodeModelEdit(event.target.value || '');
    });

    $('bp-info-desc-edit-btn')?.addEventListener('click', () => {
        const node = activeWork?.nodes?.find((n) => n && n.id === selectedNodeId);
        if (!node) return;
        setInfoDescEditorVisible(true, node);
    });
    $('bp-info-desc-cancel')?.addEventListener('click', () => {
        const node = activeWork?.nodes?.find((n) => n && n.id === selectedNodeId);
        setInfoDescEditorVisible(false, node || null);
    });
    $('bp-info-desc-save')?.addEventListener('click', () => {
        void saveNodeContractEdit();
    });

    // S3.3：节点级单路 Flowlock 开关与心跳参数（仅内部节点；冲突或外部节点由主进程拒绝并回显）
    const readFlowlockForm = () => ({
        heartbeatSeconds: Number($('bp-info-flowlock-heartbeat')?.value) || 10,
        prompt: $('bp-info-flowlock-prompt')?.value || '',
    });
    const applyNodeFlowlock = async (patch) => {
        const node = activeWork?.nodes?.find((n) => n && n.id === selectedNodeId);
        if (!node) return null;
        return toggleNodeFlowlock(node, { ...readFlowlockForm(), ...patch });
    };
    $('bp-info-flowlock-enabled')?.addEventListener('change', async (event) => {
        const enabled = Boolean(event.target.checked);
        const node = activeWork?.nodes?.find((n) => n && n.id === selectedNodeId);
        if (!node) {
            event.target.checked = !enabled;
            return;
        }
        const res = await toggleNodeFlowlock(node, { enabled, ...readFlowlockForm() });
        if (!res) {
            event.target.checked = !enabled;
        }
    });
    for (const id of ['bp-info-flowlock-heartbeat', 'bp-info-flowlock-prompt']) {
        $(id)?.addEventListener('change', async () => {
            const node = activeWork?.nodes?.find((n) => n && n.id === selectedNodeId);
            if (!node?.flowlock?.enabled) return;
            const res = await applyNodeFlowlock({ enabled: true });
            if (res) setFeedback($('bp-studio-feedback'), '已更新 Flowlock 心跳参数', 'ok');
        });
    }

    $('bp-home-import-tpl')?.addEventListener('click', async () => {
        const res = await api?.blueprintImportPack?.({ kind: 'template' });
        if (!res?.success) {
            if (!res?.canceled && res?.message) {
                setFeedback($('bp-home-feedback'), res.message, 'error');
            }
            return;
        }
        if (Array.isArray(res.data?.packs)) {
            cachedPacks = res.data.packs;
            populatePackSelectors();
            if (res.data?.pack?.id && $('bp-work-template')) {
                $('bp-work-template').value = res.data.pack.id;
                $('bp-work-template').dispatchEvent(new Event('change'));
            }
        }
        setFeedback($('bp-home-feedback'), `已导入工作模板「${res.data?.pack?.name || ''}」`, 'ok');
    });

    document.querySelectorAll('.bp-packs-tab[data-pack-tab]').forEach((btn) => {
        btn.addEventListener('click', () => {
            activePackTab = btn.dataset.packTab || 'skill';
            setFeedback($('bp-packs-feedback'), '');
            renderDrawerPacks();
        });
    });

    $('bp-packs-search')?.addEventListener('input', () => {
        renderDrawerPacks();
    });

    $('bp-pack-toggle-editor')?.addEventListener('click', () => {
        const ed = $('bp-pack-editor');
        if (!ed) return;
        ed.hidden = !ed.hidden;
        if (!ed.hidden) $('bp-pack-edit-name')?.focus();
    });
    $('bp-pack-edit-cancel')?.addEventListener('click', () => {
        if ($('bp-pack-editor')) $('bp-pack-editor').hidden = true;
    });

    $('bp-pack-editor')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const id = $('bp-pack-edit-id')?.value?.trim() || '';
        const name = $('bp-pack-edit-name')?.value?.trim() || '';
        const summary = $('bp-pack-edit-summary')?.value?.trim() || '';
        const content = $('bp-pack-edit-content')?.value?.trim() || '';
        if (!name || !content) return;
        const res = await api?.blueprintSavePack?.({
            kind: activePackTab === 'master' ? 'master' : 'skill',
            id,
            name,
            summary,
            content,
        });
        if (!res?.success) {
            setFeedback($('bp-packs-feedback'), res?.message || '保存失败', 'error');
            return;
        }
        if (Array.isArray(res.data?.packs)) {
            cachedPacks = res.data.packs;
            populatePackSelectors();
            renderDrawerPacks();
            if (activeWork) renderCanvasNodes();
        }
        $('bp-pack-editor').hidden = true;
        $('bp-pack-edit-id').value = '';
        $('bp-pack-edit-name').value = '';
        $('bp-pack-edit-summary').value = '';
        $('bp-pack-edit-content').value = '';
        setFeedback($('bp-packs-feedback'), `已保存提示包「${res.data?.pack?.name || name}」`, 'ok');
    });

    $('bp-pack-import-file')?.addEventListener('click', async () => {
        const res = await api?.blueprintImportPack?.({ kind: activePackTab });
        if (!res?.success) {
            if (!res?.canceled && res?.message) {
                setFeedback($('bp-packs-feedback'), res.message, 'error');
            }
            return;
        }
        if (Array.isArray(res.data?.packs)) {
            cachedPacks = res.data.packs;
            populatePackSelectors();
            renderDrawerPacks();
            if (activeWork) renderCanvasNodes();
        }
        setFeedback($('bp-packs-feedback'), `已导入「${res.data?.pack?.name || '提示包'}」`, 'ok');
    });

    $('bp-home-new-tpl')?.addEventListener('click', () => openTemplateDialog(null));
    $('bp-home-tpl-clear')?.addEventListener('click', () => {
        if ($('bp-work-template')) {
            $('bp-work-template').value = '';
            $('bp-work-template').dispatchEvent(new Event('change'));
        }
    });
    const closeTplDialog = () => $('bp-template-dialog')?.close();
    $('bp-close-tpl-dialog')?.addEventListener('click', closeTplDialog);
    $('bp-cancel-tpl-dialog')?.addEventListener('click', closeTplDialog);
    $('bp-tpl-add-node')?.addEventListener('click', () => {
        const idx = draftTplNodes.length + 1;
        draftTplNodes.push({
            key: `tpl_n_${Date.now().toString(36)}_${idx}`,
            parentKey: draftTplNodes[draftTplNodes.length - 1]?.key || null,
            name: `节点 ${idx}`,
            description: '',
            nodeType: 'internal',
            isolationMode: 'auto',
            masterId: '',
            skillIds: [],
        });
        renderTemplateNodeRows();
    });
    $('bp-template-form')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const id = $('bp-tpl-edit-id')?.value?.trim() || '';
        const name = $('bp-tpl-name')?.value?.trim() || '';
        const summary = $('bp-tpl-summary')?.value?.trim() || '';
        const goal = $('bp-tpl-goal')?.value?.trim() || '';
        const rootMasterId = $('bp-tpl-root-master')?.value?.trim() || '';
        const cleanNodes = draftTplNodes.filter((n) => n && n.name && n.name.trim());
        if (!name) return;
        const res = await api?.blueprintSavePack?.({
            kind: 'template',
            id,
            name,
            summary,
            goal,
            rootMasterId,
            nodes: cleanNodes,
        });
        if (!res?.success) {
            setFeedback($('bp-tpl-dialog-feedback'), res?.message || '保存模板失败', 'error');
            return;
        }
        if (Array.isArray(res.data?.packs)) {
            cachedPacks = res.data.packs;
            populatePackSelectors();
            if (res.data?.pack?.id && $('bp-work-template')) {
                $('bp-work-template').value = res.data.pack.id;
                $('bp-work-template').dispatchEvent(new Event('change'));
            }
        }
        closeTplDialog();
        setFeedback($('bp-home-feedback'), `已保存工作模板「${res.data?.pack?.name || name}」，可直接建工作复用`, 'ok');
    });

    $('bp-save-as-template')?.addEventListener('click', async () => {
        if (!activeWork) return;
        const res = await api?.blueprintSaveWorkTemplate?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '存为模板失败', 'error');
            return;
        }
        if (Array.isArray(res.data?.packs)) {
            cachedPacks = res.data.packs;
            populatePackSelectors();
        }
        setFeedback($('bp-studio-feedback'), `已将当前工作存为模板「${res.data?.pack?.name || ''}」，回到首页即可新建复用`, 'ok');
    });
    $('bp-iso-prepare')?.addEventListener('click', () => void runNodeIsolationPrepare());

    $('bp-iso-status')?.addEventListener('click', async () => {
        if (!activeWork || !selectedNodeId) return;
        const res = await api?.blueprintGetNodeIsolationStatus?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            nodeId: selectedNodeId,
        });
        if (!res?.success || !res.data) {
            setFeedback($('bp-studio-feedback'), res?.message || '检查 Worktree 状态失败', 'error');
            return;
        }
        const d = res.data;
        const summary = !d.exists
            ? (d.reason || '当前无活跃 Worktree')
            : `待提交变更 ${d.dirtyCount} 个文件，领先基础提交 ${d.aheadCount} 个 commit`;
        if ($('bp-info-iso-note')) {
            $('bp-info-iso-note').textContent = summary;
            $('bp-info-iso-note').hidden = false;
        }
        setFeedback($('bp-studio-feedback'), summary, 'ok');
    });

    $('bp-iso-merge')?.addEventListener('click', async () => {
        if (!activeWork || !selectedNodeId) return;
        const res = await api?.blueprintMergeNodeIsolation?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            nodeId: selectedNodeId,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '合并 Worktree 失败', 'error');
            return;
        }
        if (res.data?.state) {
            activeWork = res.data.state;
            renderCanvasNodes();
            const cur = activeWork.nodes?.find((n) => n.id === selectedNodeId);
            if (cur) syncDrawerHeader(cur);
        }
        setFeedback($('bp-studio-feedback'), `已合并分支 ${res.data?.merge?.branch || ''} 回主工作区`, 'ok');
    });

    $('bp-iso-cleanup')?.addEventListener('click', async () => {
        if (!activeWork || !selectedNodeId) return;
        const res = await api?.blueprintCleanupNodeIsolation?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            nodeId: selectedNodeId,
            deleteBranch: false,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '清理 Worktree 失败', 'error');
            return;
        }
        if (res.data?.state) {
            activeWork = res.data.state;
            renderCanvasNodes();
            const cur = activeWork.nodes?.find((n) => n.id === selectedNodeId);
            if (cur) syncDrawerHeader(cur);
        }
        setFeedback($('bp-studio-feedback'), '已清理节点 Worktree 目录', 'ok');
    });

    $('bp-art-pick')?.addEventListener('click', async () => {
        if (!activeWork) return;
        const res = await api?.blueprintArtifactPickFile?.({ workspacePath: activeWork.workspace.path });
        if (!res?.success) {
            if (!res?.canceled && res?.message) {
                setFeedback($('bp-studio-feedback'), res.message, 'error');
            }
            return;
        }
        if ($('bp-art-path')) $('bp-art-path').value = res.data.relPath;
        if ($('bp-art-name') && !$('bp-art-name').value.trim()) {
            const base = res.data.relPath.split('/').pop() || res.data.relPath;
            $('bp-art-name').value = base;
        }
    });

    $('bp-art-kind')?.addEventListener('change', (event) => {
        const critical = ['style-contract', 'model-manifest', 'scene-manifest'].includes(event.target.value);
        if ($('bp-art-requires-approval')) $('bp-art-requires-approval').checked = critical;
    });

    document.querySelectorAll('[data-art-subtab]').forEach((btn) => {
        btn.addEventListener('click', () => setArtifactsSubtab(btn.dataset.artSubtab));
    });
    $('bp-art-toggle-form')?.addEventListener('click', () => {
        setArtifactsSubtab('manage');
        $('bp-art-name')?.focus();
    });
    const rerenderArtifacts = () => {
        const cur = activeWork?.nodes?.find((n) => n.id === selectedNodeId);
        if (cur) renderDrawerArtifacts(cur);
    };
    $('bp-art-view-scope')?.addEventListener('change', rerenderArtifacts);
    $('bp-art-node-scope')?.addEventListener('change', rerenderArtifacts);
    $('bp-art-type-filter')?.addEventListener('change', rerenderArtifacts);
    $('bp-art-search')?.addEventListener('input', rerenderArtifacts);
    $('bp-art-refresh-files')?.addEventListener('click', () => void loadWorkspaceFiles({ force: true }));
    $('bp-preview-close')?.addEventListener('click', closeFilePreviewPane);
    $('bp-preview-expand')?.addEventListener('click', () => {
        $('bp-file-preview-pane')?.classList.toggle('is-expanded');
    });
    $('bp-preview-reveal')?.addEventListener('click', () => {
        if (activePreviewRelPath) void revealWorkspaceFile(activePreviewRelPath);
    });
    $('bp-preview-quote')?.addEventListener('click', () => {
        if (activePreviewRelPath) quotePathToChat(activePreviewRelPath);
    });

    $('bp-topbar-inbox')?.addEventListener('click', () => {
        if (!activeWork) return;
        const firstPending = (activeWork.inbox || []).find((i) => i && i.status === 'pending');
        const firstPendingProp = (activeWork.proposals || []).find((p) => p && p.status === 'pending');
        if (firstPending?.nodeId) {
            selectedNodeId = firstPending.nodeId;
        } else if (firstPendingProp?.sourceNodeId) {
            selectedNodeId = firstPendingProp.sourceNodeId;
        } else if (!selectedNodeId && activeWork.nodes?.length) {
            selectedNodeId = activeWork.nodes[0].id;
        }
        drawerCollapsed = false;
        renderCanvasNodes();
        void openNodeDrawer().then(() => setDrawerTab('inbox'));
    });

    $('bp-artifact-form')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (!activeWork || !selectedNodeId) return;
        const name = $('bp-art-name')?.value?.trim() || '';
        const kind = $('bp-art-kind')?.value?.trim() || 'spec';
        const artPath = $('bp-art-path')?.value?.trim() || '';
        const summary = $('bp-art-summary')?.value?.trim() || '';
        const requiresApproval = Boolean($('bp-art-requires-approval')?.checked);
        if (!artPath) return;

        const res = await api?.blueprintArtifactPublish?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            ownerNodeId: selectedNodeId,
            kind,
            name,
            path: artPath,
            summary,
            requiresApproval,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '登记制品失败', 'error');
            return;
        }
        activeWork = res.data.state;
        $('bp-art-name').value = '';
        $('bp-art-path').value = '';
        $('bp-art-summary').value = '';
        renderCanvasNodes();
        const curNode = activeWork.nodes?.find((n) => n.id === selectedNodeId);
        if (curNode) {
            renderDrawerArtifacts(curNode);
            renderDrawerInbox(curNode);
            renderDrawerDeps(curNode);
        }
        const art = res.data.artifact;
        const digestMsg = art?.fileExists ? `（已算哈希，v${art.version}）` : `（工作区文件尚未落盘，v${art?.version || 1}）`;
        const propCount = res.data?.propagation?.affectedNodes?.length || 0;
        const propMsg = propCount > 0 ? `，已标过期并通知 ${propCount} 个下游节点` : '';
        setFeedback($('bp-studio-feedback'), `已登记制品「${art?.name || name}」${digestMsg}${propMsg}`, 'ok');
    });

    $('bp-deps-ack-btn')?.addEventListener('click', async () => {
        if (!activeWork || !selectedNodeId) return;
        const res = await api?.blueprintNodeAckStale?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            nodeId: selectedNodeId,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '清除过期标记失败', 'error');
            return;
        }
        activeWork = res.data.state;
        renderCanvasNodes();
        const idx = activeWork.nodes?.findIndex((n) => n.id === selectedNodeId) ?? 0;
        const curNode = activeWork.nodes?.[idx];
        if (curNode) syncDrawerHeader(curNode, idx);
        setFeedback($('bp-studio-feedback'), '已确认核对上游新版本并清除本节点过期标记', 'ok');
    });

    $('bp-deps-rerun-btn')?.addEventListener('click', async () => {
        if (!activeWork || !selectedNodeId) return;
        const curNode = activeWork.nodes?.find((n) => n.id === selectedNodeId);
        const reasons = Array.isArray(curNode?.staleReasons) ? curNode.staleReasons : [];
        const summary = reasons.map((r) => `${r.artifactName}(${r.path}) v${r.fromVersion}->v${r.toVersion}`).join('；');
        const prompt = summary
            ? `上游制品已更新：${summary}。请重新读取工作区最新输入文件，核对影响并更新本节点产物。`
            : '请重新读取工作区最新输入文件并更新本节点产物。';
        setDrawerTab('chat');
        await triggerStartNode(selectedNodeId, prompt);
    });

    $('bp-note-form')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (!activeWork || !selectedNodeId) return;
        const toNodeId = $('bp-note-target')?.value?.trim() || '';
        const content = $('bp-note-content')?.value?.trim() || '';
        const wantReply = Boolean($('bp-note-want-reply')?.checked);
        const wakeSender = Boolean($('bp-note-wake-sender')?.checked);
        if (!toNodeId || !content) return;

        setFeedback($('bp-studio-feedback'), '正在向目标节点发送纸条…');
        const res = await api?.blueprintNoteSend?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            fromNodeId: selectedNodeId,
            toNodeId,
            content,
            wantReply,
            wakeSender,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '发送纸条失败', 'error');
            return;
        }
        activeWork = res.data.state;
        $('bp-note-content').value = '';
        renderCanvasNodes();
        const curNode = activeWork.nodes?.find((n) => n.id === selectedNodeId);
        if (curNode) renderDrawerNotes(curNode);
        setFeedback($('bp-studio-feedback'), `纸条已送达（${res.data.note?.id || ''}）`, 'ok');
    });

    $('bp-close-drawer')?.addEventListener('click', () => {
        setDrawerCollapsed(true);
    });
    $('bp-drawer-flowlock-pill')?.addEventListener('click', () => {
        const curNode = activeWork?.nodes?.find((n) => n && n.id === selectedNodeId);
        if (curNode && curNode.flowlock?.enabled) {
            void toggleNodeFlowlock(curNode, { enabled: false });
        }
    });

    $('bp-refresh-history')?.addEventListener('click', () => void openNodeDrawer({ forceReload: true }));
    $('bp-composer-refresh')?.addEventListener('click', () => void openNodeDrawer({ forceReload: true }));
    $('bp-node-pause')?.addEventListener('click', () => void triggerPauseNode(selectedNodeId));
    const triggerResume = async () => {
        if (!activeWork || !selectedNodeId) return;
        const res = await api?.blueprintResumeNode?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            nodeId: selectedNodeId,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '恢复队列失败', 'error');
            return;
        }
        if (res.data?.state) {
            activeWork = res.data.state;
            renderCanvasNodes();
            void openNodeDrawer({ forceReload: true });
        }
        setFeedback($('bp-studio-feedback'), '已恢复节点推进', 'ok');
    };
    $('bp-node-resume')?.addEventListener('click', () => void triggerResume());
    $('bp-composer-resume')?.addEventListener('click', () => void triggerResume());
    $('bp-node-toggle-done')?.addEventListener('click', async () => {
        if (!activeWork || !selectedNodeId) return;
        const node = activeWork.nodes?.find((n) => n && n.id === selectedNodeId);
        if (!node) return;
        const isDone = node.status === 'done';
        const res = isDone
            ? await api?.blueprintReopenNode?.({
                workspacePath: activeWork.workspace.path,
                workId: activeWork.id,
                nodeId: selectedNodeId,
            })
            : await api?.blueprintCompleteNode?.({
                workspacePath: activeWork.workspace.path,
                workId: activeWork.id,
                nodeId: selectedNodeId,
            });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || (isDone ? '重开节点失败' : '标记完成失败'), 'error');
            return;
        }
        if (res.data?.state) {
            activeWork = res.data.state;
            renderCanvasNodes();
            void openNodeDrawer({ forceReload: false });
        }
        setFeedback($('bp-studio-feedback'), isDone ? '已重新打开节点' : '已标记节点完成', 'ok');
    });

    $('bp-drawer-model')?.addEventListener('change', async (event) => {
        if (!activeWork || !selectedNodeId) return;
        const nextModel = event.target.value || '';
        const res = await api?.blueprintUpdateNodeModel?.({
            workspacePath: activeWork.workspace.path,
            workId: activeWork.id,
            nodeId: selectedNodeId,
            model: nextModel,
        });
        if (!res?.success) {
            setFeedback($('bp-studio-feedback'), res?.message || '切换模型失败', 'error');
            return;
        }
        if (res.data?.state) {
            activeWork = res.data.state;
            renderCanvasNodes();
            const idx = activeWork.nodes?.findIndex((n) => n.id === selectedNodeId) ?? 0;
            const node = activeWork.nodes?.[idx];
            if (node && !$('bp-drawer').hidden) syncDrawerHeader(node, idx);
        }
        setFeedback($('bp-studio-feedback'), nextModel ? `已切换节点模型为 ${nextModel}` : '已切回跟随 Agent 默认模型', 'ok');
    });

    async function submitNodePrompt() {
        const input = $('bp-node-prompt');
        const text = input?.value?.trim() || '';
        const attachmentsPayload = attachmentCtrl?.toMessageAttachments?.() || [];
        const takenFiles = attachmentCtrl?.take?.() || [];
        if (input) {
            input.value = '';
            input.style.height = 'auto';
        }
        const ok = await triggerStartNode(selectedNodeId, text, attachmentsPayload);
        if (!ok) {
            if (input && text) input.value = text;
            attachmentCtrl?.restore?.(takenFiles);
        }
    }

    $('bp-node-run-form')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (!selectedNodeId || !activeWork) return;
        // 点击行为由状态机当前模式决定（与主程序 handleAction 同构）：
        // interrupt → 中止当前回复；send / queue-send → 发送（后端 admission 排队）。
        const host = chatHost || await ensureChatHost().catch(() => null);
        if (host?.handleComposerAction) {
            await host.handleComposerAction({ onSend: () => submitNodePrompt() });
            return;
        }
        await submitNodePrompt();
    });

    $('bp-node-prompt')?.addEventListener('input', (event) => {
        const el = event.target;
        el.style.height = 'auto';
        el.style.height = `${Math.min(150, el.scrollHeight)}px`;
    });

    $('bp-node-prompt')?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            $('bp-node-run-form')?.requestSubmit();
        }
    });

    window.addEventListener('resize', () => requestAnimationFrame(drawBlueprintWires));
}

function wireBlueprintEvents() {
    const cleanups = [];
    if (typeof api?.onBlueprintEvent === 'function') {
        cleanups.push(api.onBlueprintEvent((event) => {
            if (!event || !activeWork || event.workId !== activeWork.id) return;
            if (event.type === 'stream-event') {
                if (event.nodeId === selectedNodeId && !$('bp-drawer').hidden) {
                    const curNode = activeWork.nodes?.find((n) => n.id === selectedNodeId);
                    if (isUsingEmbeddedChatView(curNode)) return;
                    const task = chatHost
                        ? chatHost.handleStreamEvent?.(event.payload)
                        : ensureChatHost().then((host) => host?.handleStreamEvent?.(event.payload));
                    // 渲染链异常不能静默吞掉：end 收尾失败会让气泡永久卡在流式态。
                    Promise.resolve(task).catch((error) => console.warn('[Blueprint] stream event handling failed:', error?.message || error));
                }
                return;
            }
            if (event.type === 'stream-delta') {
                return;
            }
            if (event.type === 'history-updated') {
                if (event.nodeId === selectedNodeId && !$('bp-drawer').hidden) {
                    const curNode = activeWork.nodes?.find((n) => n.id === selectedNodeId);
                    if (isUsingEmbeddedChatView(curNode)) return;
                    // 活跃流进行中禁止全量重载：chatHost.clear 会清掉流式投影状态，后续 chunk 补建
                    // 与 terminal 收尾竞态失效（气泡永久卡流式态）。流结束后 turn-persisted 会强制刷新。
                    if (chatHost?.hasActiveStream?.() === true || chatHost?.getComposerMode?.() === 'interrupt') return;
                    void openNodeDrawer({ forceReload: true });
                }
                return;
            }
            if (event.state) {
                activeWork = event.state;
                renderCanvasNodes();
                if (event.type === 'inbox-updated' && !$('bp-drawer').hidden) {
                    const cur = activeWork.nodes?.find((n) => n.id === selectedNodeId);
                    if (cur) renderDrawerInbox(cur);
                }
            }
            if (event.nodeId === selectedNodeId && !$('bp-drawer').hidden) {
                const idx = activeWork.nodes?.findIndex((n) => n.id === selectedNodeId) ?? 0;
                const node = activeWork.nodes?.[idx];
                if (node) syncDrawerHeader(node, idx);
                if (event.type === 'turn-persisted'
                    || (event.type === 'node-status' && node?.nodeType === 'external' && (event.status === 'error' || event.status === 'idle'))) {
                    void openNodeDrawer({ forceReload: true });
                }
            } else if (selectedNodeId && !$('bp-drawer').hidden && (event.type === 'turn-persisted' || event.type === 'stale-propagated')) {
                const curIdx = activeWork.nodes?.findIndex((n) => n.id === selectedNodeId) ?? -1;
                const curNode = curIdx >= 0 ? activeWork.nodes?.[curIdx] : null;
                const isViewingControl = Boolean(curNode) && (
                    curNode.id === 'node_root'
                    || (activeWork.controlTopic?.topicId && activeWork.controlTopic.topicId === curNode.topicId)
                );
                if (isViewingControl) {
                    syncDrawerHeader(curNode, curIdx);
                    void openNodeDrawer({ forceReload: true });
                }
            }
            if (event.type === 'stale-propagated') {
                const count = Array.isArray(event.propagation?.affectedNodes) ? event.propagation.affectedNodes.length : 0;
                const artName = event.propagation?.changedArtifactName || '上游制品';
                setFeedback($('bp-studio-feedback'), `「${artName}」已升至 v${event.propagation?.toVersion || 2}，已标过期并通知 ${count} 个下游节点`, 'ok');
                const cur = activeWork?.nodes?.find((n) => n.id === selectedNodeId);
                if (cur && !$('bp-drawer').hidden) syncDrawerHeader(cur);
                return;
            }
            if (event.type === 'turn-persisted') {
                if (activeDrawerTab === 'artifacts' && activeWork?.workspace?.path) {
                    void loadWorkspaceFiles({ force: true });
                } else {
                    workspaceFilesCache.loadedAt = 0;
                }
                const artCount = Array.isArray(event.publishedArtifacts) ? event.publishedArtifacts.length : 0;
                const inboxCount = Array.isArray(event.createdInboxItems) ? event.createdInboxItems.length : 0;
                const propProposalCount = Array.isArray(event.createdProposals) ? event.createdProposals.length : 0;
                const propCount = Array.isArray(event.propagations)
                    ? event.propagations.reduce((acc, p) => acc + (p.affectedNodes?.length || 0), 0)
                    : 0;
                const noteDispatched = Array.isArray(event.dispatchedNotes) ? event.dispatchedNotes.length : 0;
                const noteReplied = Array.isArray(event.repliedNotes) ? event.repliedNotes.length : 0;
                const extras = [];
                if (artCount > 0) extras.push(`登记 ${artCount} 项制品`);
                if (propProposalCount > 0) extras.push(`生成 ${propProposalCount} 份分工方案`);
                if (propCount > 0) extras.push(`通知 ${propCount} 个过期下游`);
                if (inboxCount > 0) extras.push(`生成 ${inboxCount} 项待审批/提问`);
                if (noteReplied > 0) extras.push(`回执 ${noteReplied} 张纸条`);
                if (noteDispatched > 0) extras.push(`派发 ${noteDispatched} 张纸条`);
                // N14：仅关键事件才回执控制话题，反馈文案按 receiptPosted 如实显示
                const receiptPosted = event.receiptPosted === true;
                const extrasText = extras.length > 0 ? `（${extras.join('、')}）` : '';
                const msg = receiptPosted
                    ? `节点已完成本轮回复${extrasText}，已写入关键事件回执`
                    : `节点已完成本轮回复${extrasText}`;
                setFeedback($('bp-studio-feedback'), msg, 'ok');
            } else if (event.status === 'error') {
                setFeedback($('bp-studio-feedback'), event.error || '节点执行报错', 'error');
            }
        }));
    }
    return () => cleanups.forEach((fn) => { if (typeof fn === 'function') fn(); });
}

async function bootstrap() {
    const toast = (msg, kind = '') => setFeedback($('bp-studio-feedback'), msg, kind === 'error' ? 'error' : (kind === 'success' ? 'ok' : ''));
    attachmentCtrl = createBlueprintAttachmentController({
        rawApi: api,
        attachBtn: $('bp-attach-btn'),
        previewArea: $('bp-attachment-preview'),
        textarea: $('bp-node-prompt'),
        dropTarget: $('bp-drawer'),
        getScope: () => {
            const node = activeWork?.nodes?.find((n) => n.id === selectedNodeId);
            return node ? { agentId: node.agentId, topicId: node.topicId } : null;
        },
        onToast: toast,
    });
    createDescAttachmentCtrl = createBlueprintAttachmentController({
        rawApi: api,
        attachBtn: $('bp-node-desc-attach-btn'),
        previewArea: $('bp-node-desc-attach-preview'),
        textarea: $('bp-node-desc'),
        dropTarget: $('bp-node-desc-dropzone'),
        getScope: () => {
            const agentId = $('bp-node-agent')?.value?.trim() || activeWork?.controlTopic?.agentId || 'blueprint_contract';
            const topicId = activeWork?.controlTopic?.topicId || 'blueprint_draft';
            return { agentId, topicId };
        },
        onToast: toast,
    });
    editDescAttachmentCtrl = createBlueprintAttachmentController({
        rawApi: api,
        attachBtn: $('bp-info-desc-attach-btn'),
        previewArea: $('bp-info-desc-attach-preview'),
        textarea: $('bp-info-desc-input'),
        dropTarget: $('bp-info-desc-editor'),
        getScope: () => {
            const node = activeWork?.nodes?.find((n) => n.id === selectedNodeId);
            return {
                agentId: node?.agentId || activeWork?.controlTopic?.agentId || 'blueprint_contract',
                topicId: node?.topicId || activeWork?.controlTopic?.topicId || 'blueprint_draft',
            };
        },
        onToast: toast,
    });
    wireWindowControls();
    const disposeTheme = wireTheme();
    const disposeEvents = wireBlueprintEvents();
    const disposeEmbedView = wireEmbeddedChatViewObservers();
    wireCanvasPanZoom();
    wireDrawerResizer();
    wireActions();
    // N13：Flowlock 运行态定时收敛（主窗口手动开/停心流后，锁按钮的占用/等待态也能回显）
    const flowlockRuntimeTimer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        void refreshFlowlockRuntime();
    }, 5000);
    window.addEventListener('pagehide', () => {
        clearInterval(flowlockRuntimeTimer);
        attachmentCtrl?.dispose?.();
        createDescAttachmentCtrl?.dispose?.();
        editDescAttachmentCtrl?.dispose?.();
        disposeEmbedView();
        disposeEvents();
        disposeTheme();
    }, { once: true });

    const statusPromise = checkHostStatus();
    const activePromise = api?.blueprintGetActiveWork?.().catch(() => null);
    const workspacesPromise = loadWorkspaces().catch(() => {});
    const agentsPromise = loadAgents().catch(() => {});
    const packsPromise = loadPacks().catch(() => {});
    const recentPromise = loadRecentWorks().catch(() => {});

    const ok = await statusPromise;
    if (!ok) return;

    const activeRes = await activePromise;
    if (activeRes?.success && activeRes.data) {
        renderActiveWork(activeRes.data);
    } else if (typeof api?.blueprintEmbedSync !== 'function') {
        const scheduleIdle = globalThis.requestIdleCallback || ((fn) => setTimeout(fn, 180));
        scheduleIdle(() => { void ensureChatHost().catch(() => {}); });
    }
    void loadModels().catch(() => {});
    await Promise.all([workspacesPromise, agentsPromise, packsPromise, recentPromise]);
}

void bootstrap();
