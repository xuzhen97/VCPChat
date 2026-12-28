'use strict';

// 蓝图工作台（应用功能模块，见 feature.json 和 docs/app-features.md）的主进程入口。
// S0.1：最小 Feature 骨架与独立窗口；
// S0.3：复用 VCPChat 工作区（Workspace）+ 工作区内多次蓝图工作（.blueprint/works/<workId>/state.json）+ 控制话题绑定。

const path = require('path');
const { pathToFileURL } = require('node:url');
const { vcpServerEndpoint } = require('../utils/vcpServerRoutes');
const projectStore = require('./projectStore');
const packStore = require('./packStore');
const snapshotManager = require('./snapshotManager');
const worktreeManager = require('./worktreeManager');
const { createPromptInjector } = require('./promptInjector');
const { createNodeRunner, BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL } = require('./nodeRunner');
const {
    resolveWorkspaceService,
    createMainWindowBridge,
    createTopicWithMessage,
    ensureTopicUserSeed,
    interruptTopic,
} = require('./topicBridge');

const OPEN = 'blueprint:open';
const STATUS = 'blueprint:status';
const WORKSPACES_LIST = 'blueprint:workspaces-list';
const AGENTS_LIST = 'blueprint:agents-list';
const MODELS_LIST = 'blueprint:models-list';
const WORKS_LIST = 'blueprint:works-list';
const WORKS_RECENT = 'blueprint:works-recent';
const WORK_GET_ACTIVE = 'blueprint:work-get-active';
const WORK_CREATE = 'blueprint:work-create';
const WORK_OPEN = 'blueprint:work-open';
const WORK_UPDATE_CONTROL = 'blueprint:work-update-control';
const NODE_CREATE = 'blueprint:node-create';
const NODE_HISTORY = 'blueprint:node-history';
const NODE_START = 'blueprint:node-start';
const NODE_PAUSE = 'blueprint:node-pause';
const NODE_RESUME = 'blueprint:node-resume';
const NODE_COMPLETE = 'blueprint:node-complete';
const NODE_REOPEN = 'blueprint:node-reopen';
const NODE_DELETE = 'blueprint:node-delete';
const NODE_MOVE = 'blueprint:node-move';
const NODE_MODEL = 'blueprint:node-model';
const NODE_DESCRIPTION = 'blueprint:node-description';
const NODE_ACK_STALE = 'blueprint:node-ack-stale';
const NODE_OPEN_IN_CHAT = 'blueprint:node-open-in-chat';
const WORK_SETTINGS = 'blueprint:work-settings';
const NODE_FLOWLOCK = 'blueprint:node-flowlock';
const FLOWLOCK_STATUS = 'blueprint:flowlock-status';
const ARTIFACT_PUBLISH = 'blueprint:artifact-publish';
const ARTIFACT_BIND_INPUTS = 'blueprint:artifact-bind-inputs';
const ARTIFACT_STATUS = 'blueprint:artifact-status';
const ARTIFACT_REMOVE = 'blueprint:artifact-remove';
const ARTIFACT_PICK_FILE = 'blueprint:artifact-pick-file';
const WORKSPACE_FILES_LIST = 'blueprint:workspace-files-list';
const WORKSPACE_FILE_READ = 'blueprint:workspace-file-read';
const WORKSPACE_REVEAL_FILE = 'blueprint:workspace-reveal-file';
const WORKSPACE_OPEN_FILE = 'blueprint:workspace-open-file';
const WORKSPACE_COPY_IMAGE = 'blueprint:workspace-copy-image';
const NOTE_SEND = 'blueprint:note-send';
const INBOX_RESOLVE = 'blueprint:inbox-resolve';
const INBOX_STATUS = 'blueprint:inbox-status';
const PROPOSAL_APPLY = 'blueprint:proposal-apply';
const PROPOSAL_DISMISS = 'blueprint:proposal-dismiss';
const PROPOSAL_UPDATE = 'blueprint:proposal-update';
const NODE_PIN = 'blueprint:node-pin';
const NODE_VERSION_CREATE = 'blueprint:node-version-create';
const NODE_VERSION_SWITCH = 'blueprint:node-version-switch';
const SNAPSHOTS_LIST = 'blueprint:snapshots-list';
const SNAPSHOT_CAPTURE = 'blueprint:snapshot-capture';
const EXTERNAL_PROBE = 'blueprint:external-probe';
const EXTERNAL_MODELS = 'blueprint:external-models';
const EXTERNAL_JOB_QUERY = 'blueprint:external-job-query';
const NODE_ISOLATION_PREPARE = 'blueprint:node-isolation-prepare';
const NODE_ISOLATION_STATUS = 'blueprint:node-isolation-status';
const NODE_ISOLATION_MERGE = 'blueprint:node-isolation-merge';
const NODE_ISOLATION_CLEANUP = 'blueprint:node-isolation-cleanup';
const PACKS_LIST = 'blueprint:packs-list';
const PACK_SAVE = 'blueprint:pack-save';
const PACK_IMPORT = 'blueprint:pack-import';
const PACK_DELETE = 'blueprint:pack-delete';
const PACK_SAVE_WORK_TEMPLATE = 'blueprint:pack-save-work-template';
const NODE_PACKS_UPDATE = 'blueprint:node-packs-update';
const TEMPLATE_APPLY = 'blueprint:template-apply';
const EXTERNAL_CARRIER_AGENT_ID = '_blueprint_agy';
const EXTERNAL_CARRIER_AGENT_NAME = 'AGY (外部执行器)';
const { EXTERNAL_AGY_AVATAR_URL } = require('./nodeRunner');

async function ensureExternalCarrierAgent(agentConfigManager) {
    if (!agentConfigManager?.getAgentPaths) return '';
    const fsExtra = require('fs-extra');
    const { agentPath, configPath } = agentConfigManager.getAgentPaths(EXTERNAL_CARRIER_AGENT_ID);
    if (await fsExtra.pathExists(configPath)) {
        return EXTERNAL_CARRIER_AGENT_ID;
    }
    await fsExtra.ensureDir(agentPath);
    const carrierConfig = {
        id: EXTERNAL_CARRIER_AGENT_ID,
        name: EXTERNAL_CARRIER_AGENT_NAME,
        model: '',
        avatar: EXTERNAL_AGY_AVATAR_URL,
        avatarCalculatedColor: 'rgb(29, 114, 184)',
        streamOutput: false,
        systemPrompt: '蓝图外部执行器（agy CLI）专用工作记录载体，仅用于存放工作记录，不参与 VCP 对话生成。',
        topics: [],
        isExternalCarrier: true,
        createdBy: 'feature:Blueprint',
    };
    const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
    await fsExtra.writeJson(tmpPath, carrierConfig, { spaces: 2 });
    await fsExtra.move(tmpPath, configPath, { overwrite: true });
    return EXTERNAL_CARRIER_AGENT_ID;
}
const ATTACHMENTS_SELECT = 'blueprint:attachments-select';
const ATTACHMENTS_DROP = 'blueprint:attachments-drop';
const ATTACHMENTS_PASTE = 'blueprint:attachments-paste';
const GET_FILE_BASE64 = 'blueprint:get-file-base64';
const GET_ORIGINAL_MESSAGE = 'blueprint:get-original-message';
const OPEN_EXTERNAL_URL = 'blueprint:open-external-url';
const MARK_TOPIC_READ = 'blueprint:mark-topic-read';
const EMBED_SYNC = 'blueprint:embed-sync';
const EMBED_READY = 'blueprint:embed-ready';
const EMBED_SWITCH_TOPIC = 'blueprint:embed-switch-topic';
const EMBED_STREAM_EVENT = 'blueprint:embed-stream-event';
const EMBED_INSERT_TEXT = 'blueprint:embed-insert-text';
const NODE_REQUEST_OPTIONS = 'blueprint:node-request-options';
const EVENT_CHANNEL = 'blueprint:event';

const WINDOW_FILE = path.join(__dirname, 'renderer', 'window.html');
const EMBED_CSS_FILE = path.join(__dirname, 'renderer', 'blueprint-embed.css');
const WINDOW_URL = pathToFileURL(WINDOW_FILE).href;

const isMainFrameOf = (win, event) => Boolean(win) && !win.isDestroyed()
    && event?.sender === win.webContents && event?.senderFrame === win.webContents.mainFrame;

/** 只认蓝图工作台窗口里的原页面（window.html 的主框架）。 */
function isBlueprintSender(win, event) {
    return isMainFrameOf(win, event) && event.senderFrame.url === WINDOW_URL;
}

/** 判定蓝图独立窗口导航目标：仅允许停留在 window.html（含锚点），其余全部拦截，http(s) 交由系统浏览器打开。 */
function resolveBlueprintNavigationAction(targetUrl, windowUrl = WINDOW_URL) {
    const nextUrl = String(targetUrl || '').trim();
    if (!nextUrl) return 'block';
    if (nextUrl === windowUrl || nextUrl.startsWith(`${windowUrl}#`)) {
        return 'allow';
    }
    if (/^https?:\/\//i.test(nextUrl)) {
        return 'open-external';
    }
    return 'block';
}

/** 最小状态握手处理器：校验调用方，返回模块骨架状态。 */
function createStatusHandler({ allowed, featureName = 'Blueprint', stage = 'S1.2' }) {
    return async (event) => {
        if (!allowed(event)) return { success: false, message: '此页面不能访问蓝图工作台。' };
        return {
            success: true,
            data: {
                feature: featureName,
                stage,
                ready: true,
            },
        };
    };
}

function resolveEnabledWorkspace(workspaceService, workspaceId) {
    if (!workspaceService?.list) {
        throw new Error('宿主工作区服务未就绪');
    }
    const workspaces = workspaceService.list();
    const target = workspaces.find((ws) => ws && ws.id === workspaceId);
    if (!target) throw new Error('未找到指定的 VCPChat 工作区');
    if (!target.enabled) throw new Error(`工作区「${target.alias || target.path}」未启用，请先在 VCPChat 工作区设置中启用`);
    return target;
}

function inferMimeHint(fileName, rawType = '') {
    if (rawType && rawType !== 'application/octet-stream') return rawType;
    const ext = path.extname(String(fileName || '')).toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'].includes(ext)) {
        return `image/${ext.slice(1).replace('jpg', 'jpeg').replace('svg', 'svg+xml')}`;
    }
    if (['.mp3', '.wav', '.ogg', '.flac', '.aac', '.aiff'].includes(ext)) {
        const sub = ext.slice(1);
        return `audio/${sub === 'mp3' ? 'mpeg' : sub}`;
    }
    if (['.mp4', '.webm', '.mov'].includes(ext)) {
        return `video/${ext.slice(1)}`;
    }
    if (['.md', '.txt', '.json', '.js', '.mjs', '.cjs', '.ts', '.css', '.html', '.py', '.rs'].includes(ext)) {
        return 'text/plain';
    }
    return rawType || 'application/octet-stream';
}

function findWorkspaceForFile(workspaceService, filePath) {
    if (!workspaceService?.list || typeof filePath !== 'string' || !filePath) return null;
    const resolvedFile = path.resolve(filePath);
    const list = workspaceService.list() || [];
    for (const ws of list) {
        if (!ws?.enabled || !ws?.path) continue;
        const wsRoot = path.resolve(ws.path);
        const rel = path.relative(wsRoot, resolvedFile);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            return { workspaceId: ws.id, alias: ws.alias || path.basename(wsRoot), relPath: rel.replace(/\\/g, '/') };
        }
    }
    return null;
}

async function storeOrReferenceAttachment({
    fileManager,
    workspaceService,
    filePath,
    displayName,
    fileTypeHint,
    agentId,
    topicId,
    linkMode = 'default',
}) {
    const workspace = findWorkspaceForFile(workspaceService, filePath);
    if (linkMode === 'source') {
        return fileManager.createLiveFileReference(filePath, displayName, fileTypeHint, {
            ...(workspace ? { workspace } : { external: true }),
            allowBinaryPathOnly: true,
        });
    }
    if (workspace && fileManager.isLiveReferenceCandidate?.(filePath, { workspace: true })) {
        try {
            return await fileManager.createLiveFileReference(filePath, displayName, fileTypeHint, { workspace });
        } catch {
            // 若命中二进制/超限，回退为常规附件存储
        }
    }
    return fileManager.storeFile(filePath, displayName, agentId, topicId, fileTypeHint);
}

function register(host) {
    const { app, BrowserWindow, WebContentsView, dialog, ipcMain, shell, clipboard, nativeImage } = require('electron');
    const { PRELOAD_ROLES, resolveAppPreload } = require('../services/preloadPaths');
    let blueprintWindow = null;
    let embedChatView = null;
    let embedChatReady = false;
    let embedChatVisible = false;
    let pendingEmbedScope = null;
    let unregisterEmbedAdmissionSender = null; // { agentId, topicId }
    let unregisterCoreChatWindow = null;
    let activeWorkRef = null; // { workspacePath, workId }
    const MODELS_CACHE_TTL_MS = 60 * 1000;
    let modelsCache = { url: '', models: [], fetchedAt: 0 };
    let externalModelsCache = new Map();
    let cachedPacks = [];
    const promptInjector = createPromptInjector();
    const refreshPackRegistry = async () => {
        cachedPacks = await packStore.listPacks({ appDataRoot: host.appDataRoot });
        promptInjector.setPacks(cachedPacks);
        return cachedPacks;
    };
    void refreshPackRegistry().catch(() => {});
    const workspaceService = resolveWorkspaceService(host);
    const mainBridge = (!host.topicAdmission || !host.interruptTopic)
        ? createMainWindowBridge({
            getMainWindow: () => host.mainWindow,
            ipcMain,
            isMainFrameOf,
        })
        : null;
    const getChatCore = () => (typeof host.chatCore === 'function' ? host.chatCore() : host.chatCore) || null;
    const coreTopicOf = scope => ({
        ownerType: scope?.itemType === 'group' ? 'group' : 'agent',
        ownerId: scope?.itemId,
        topicId: scope?.topicId,
    });
    // 聊天核心取代了旧的 TopicMessageAdmission 服务：把蓝图用到的 submit / resume / cancelPending
    // 映射到核心命令，并把节点提示词与模型覆盖并入 submit 的 options。
    const coreAdmission = {
        async submit(request = {}) {
            const core = getChatCore();
            if (!core?.command) throw new Error('聊天核心未启动');
            const { scope, message, triggerPolicy = 'none', invitePrompt = '', options = null } = request;
            const callerOptions = options && typeof options === 'object' ? options : {};
            const injected = message?.role === 'user' && scope?.itemType !== 'group'
                ? promptInjector.buildRequestOptions({ agentId: scope?.itemId, topicId: scope?.topicId })
                : null;
            const mergedOptions = { ...(injected || {}), ...callerOptions };
            const receipt = await core.command('submit', {
                topic: coreTopicOf(scope),
                message,
                trigger: triggerPolicy === 'reply' ? 'reply' : 'none',
                ...(invitePrompt ? { prompt: String(invitePrompt) } : {}),
                ...(Object.keys(mergedOptions).length ? { options: mergedOptions } : {}),
            });
            if (!receipt?.success) return receipt;
            return {
                success: true,
                queued: receipt.queued !== false,
                entryId: receipt.id ?? receipt.entryId ?? null,
                replayed: receipt.replayed === true,
            };
        },
        async resume(scope) {
            const core = getChatCore();
            if (!core?.command) throw new Error('聊天核心未启动');
            return core.command('resume', { topic: coreTopicOf(scope) });
        },
        async cancelPending(scope) {
            const core = getChatCore();
            if (!core?.command) throw new Error('聊天核心未启动');
            return core.command('stop', { topic: coreTopicOf(scope) });
        },
    };
    const getTopicAdmission = () => {
        if (getChatCore()?.command) return coreAdmission;
        return typeof host.topicAdmission === 'function'
            ? host.topicAdmission()
            : (host.topicAdmission || mainBridge?.topicAdmission || null);
    };
    const getAgentConfigManager = () => (typeof host.agentOps === 'function' ? host.agentOps()?.agentConfigManager : null) || null;
    const getHistoryQueue = () => (typeof host.historyQueue === 'function' ? host.historyQueue() : null);
    const createTopic = typeof host.createTopic === 'function'
        ? host.createTopic
        : (options) => createTopicWithMessage({
            agentConfigManager: getAgentConfigManager(),
            historyQueue: getHistoryQueue(),
            topicAdmission: getTopicAdmission(),
            ...options,
        });
    const interruptTopicFn = typeof host.interruptTopic === 'function'
        ? host.interruptTopic
        : (options) => interruptTopic({
            topicAdmission: getTopicAdmission(),
            interruptRequest: mainBridge?.interruptRequest,
            ...options,
        });
    const getBackgroundTransport = () => {
        if (typeof host.getBackgroundTransport === 'function') return host.getBackgroundTransport();
        try {
            return require('../ipc/chatHandlers').getBackgroundChatTransport();
        } catch {
            return null;
        }
    };
    const emitToWindow = (payload) => {
        if (blueprintWindow && !blueprintWindow.isDestroyed() && !blueprintWindow.webContents.isDestroyed()) {
            blueprintWindow.webContents.send(EVENT_CHANNEL, payload);
        }
    };
    // S3.3 单路 Flowlock：优先调用主进程的 flowlockService（start / stop / status），
    // 旧宿主没有该服务时再退回主窗口桥接。
    const getFlowlockService = () => (typeof host.flowlock === 'function' ? host.flowlock() : host.flowlock) || null;
    const triggerMainFlowlock = (action, payload) => {
        const flowlock = getFlowlockService();
        if (flowlock) {
            try {
                if (action === 'flowlock-start') {
                    const agentId = payload.agentId;
                    const topicId = payload.topicId;
                    if (!agentId || !topicId) return Promise.resolve({ started: false, locked: false, topicId: null });
                    if (flowlock.isTopicLocked?.(agentId, topicId)) {
                        return Promise.resolve({ started: true, alreadyActive: true, locked: true, topicId });
                    }
                    const prompt = typeof payload.prompt === 'string' && payload.prompt.trim() ? payload.prompt.trim() : null;
                    return Promise.resolve(flowlock.start(agentId, topicId, {
                        startImmediately: Boolean(payload.startImmediately),
                        delaySeconds: Number(payload.heartbeatSeconds) || 10,
                        prompt,
                        idleOnly: Boolean(payload.idleOnly),
                    })).then(result => ({
                        started: Boolean(result?.success),
                        message: result?.message || '',
                        locked: Boolean(flowlock.isAgentLocked?.(agentId)),
                        topicId: flowlock.getSession?.(agentId)?.topicId || null,
                    })).catch(error => {
                        console.warn('[Blueprint] Flowlock start 失败:', error?.message || error);
                        return null;
                    });
                }
                if (action === 'flowlock-stop') {
                    const agentId = payload.agentId;
                    const topicId = payload.topicId || '';
                    const session = agentId ? flowlock.getSession?.(agentId) : null;
                    const lockedTopicId = session?.status === 'active' ? session.topicId : null;
                    if (agentId && lockedTopicId && (!topicId || lockedTopicId === topicId)) {
                        return Promise.resolve(flowlock.stop(agentId)).then(() => ({ stopped: true, agentId }))
                            .catch(error => {
                                console.warn('[Blueprint] Flowlock stop 失败:', error?.message || error);
                                return null;
                            });
                    }
                    return Promise.resolve({ stopped: false, agentId: agentId || '', lockedTopicId });
                }
                if (action === 'flowlock-recover') return Promise.resolve(flowlock.recoverPendingRequests());
                if (action === 'flowlock-status') return Promise.resolve(flowlock.getSession(payload.agentId));
            } catch (error) {
                console.warn(`[Blueprint] Flowlock ${action} 失败:`, error?.message || error);
                return Promise.resolve(null);
            }
        }
        if (!mainBridge) {
            console.warn(`[Blueprint] 主窗口桥接不可用，已跳过 Flowlock ${action}（仅保留 flowlockRequest）`);
            return Promise.resolve(null);
        }
        return mainBridge.call(action, payload).catch((error) => {
            console.warn(`[Blueprint] Flowlock ${action} 失败:`, error?.message || error);
            return null;
        });
    };
    // dispose 时据此决定是否保留 detached 外部任务（settings.keepExternalAliveOnExit，按当前活跃工作）
    let latestWorkSettings = null;
    // 每个工作在每次宿主生命周期内只做一次重启恢复，避免 WORK_GET_ACTIVE 反复对账
    const recoveredWorkKeys = new Set();
    const recoverAfterOpen = async (state) => {
        const key = `${state.workspace.path}|${state.id}`;
        if (recoveredWorkKeys.has(key)) return { state, recovery: null };
        recoveredWorkKeys.add(key);
        try {
            const res = await nodeRunner.recoverWorkState({ workspacePath: state.workspace.path, workId: state.id });
            return { state: res?.state || state, recovery: res?.summary || null };
        } catch (error) {
            console.warn('[Blueprint] 重启恢复失败（不阻塞打开工作）:', error?.message || error);
            return { state, recovery: null };
        }
    };
    const nodeRunner = createNodeRunner({
        getTopicAdmission,
        interruptTopic: interruptTopicFn,
        getHistoryQueue,
        getAgentConfigManager,
        preferNativeModelOverride: Boolean(host.hooks?.on),
        onTriggerFlowlock: (agentId, topicId, opts = {}) => triggerMainFlowlock('flowlock-start', {
            agentId,
            topicId,
            heartbeatSeconds: opts.heartbeatSeconds || 10,
            prompt: opts.prompt || '',
            startImmediately: Boolean(opts.startImmediately),
            idleOnly: opts.idleOnly !== false,
        }),
        onStopFlowlock: (agentId, topicId) => triggerMainFlowlock('flowlock-stop', { agentId, topicId }),
        getFlowlockStatus: (agentId) => {
            const flowlock = getFlowlockService();
            if (flowlock) return Promise.resolve(flowlock.getSession(agentId));
            return mainBridge ? mainBridge.call('flowlock-status', { agentId }).catch(() => null) : Promise.resolve(null);
        },
        readSettings: host.readSettings,
        getBackgroundTransport,
        listAgents: async () => {
            const agentOps = typeof host.agentOps === 'function' ? host.agentOps() : null;
            if (!agentOps?.listAllOwners) return [];
            const owners = await agentOps.listAllOwners('agent');
            return Array.isArray(owners)
                ? owners
                    .filter((o) => o && o.id !== EXTERNAL_CARRIER_AGENT_ID && o.isExternalCarrier !== true)
                    .map((o) => ({
                        id: o.id,
                        name: o.name || o.id,
                        avatarUrl: o.avatarUrl || '',
                        avatarColor: o.avatarCalculatedColor || o.avatarColor || '',
                    }))
                : [];
        },
        appDataRoot: host.appDataRoot,
        getWorkspaceService: () => workspaceService,
        getPackRegistry: () => cachedPacks,
        getActiveWorkRef: () => (activeWorkRef ? { ...activeWorkRef } : null),
        emitEvent: emitToWindow,
        onWorkStateUpdated: (state) => {
            promptInjector.indexWork(state);
            if (state?.settings) latestWorkSettings = state.settings;
        },
    });
    const controllerBridge = {
        isReady: () => true,
        executeToolCommand: (command, args, executionContext) => nodeRunner.executeToolCommand(command, args, executionContext),
        getActiveWorkRef: () => (activeWorkRef ? { ...activeWorkRef } : null),
    };
    globalThis[BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL] = controllerBridge;
    const deferredEmbedRefreshTopics = new Set();
    const forwardEmbedStream = (payload) => {
        if (!embedChatReady || !embedChatView || embedChatView.webContents.isDestroyed() || !pendingEmbedScope) return;
        const ctx = payload?.context || {};
        const agentId = ctx.agentId || ctx.itemId || payload?.agentId || '';
        const topicId = ctx.topicId || payload?.topicId || '';
        if (agentId !== pendingEmbedScope.agentId || topicId !== pendingEmbedScope.topicId) return;
        const messageId = payload?.messageId || (typeof nodeRunner.getActiveMessageId === 'function' ? nodeRunner.getActiveMessageId(topicId) : '') || '';
        embedChatView.webContents.send(EMBED_STREAM_EVENT, {
            ...payload,
            messageId,
            context: {
                ...ctx,
                agentId,
                topicId,
                itemType: ctx.itemType || 'agent',
            },
        });
    };
    const sendEmbedSwitchTopic = (scope, extra = {}) => {
        if (!embedChatReady || !embedChatView || embedChatView.webContents.isDestroyed() || !scope?.topicId) return;
        const activeStream = typeof nodeRunner.getActiveStreamSnapshot === 'function'
            ? nodeRunner.getActiveStreamSnapshot(scope.topicId)
            : null;
        embedChatView.webContents.send(EMBED_SWITCH_TOPIC, {
            ...scope,
            ...extra,
            activeStream,
        });
    };
    const flushDeferredEmbedRefresh = (topicId) => {
        if (!topicId || !deferredEmbedRefreshTopics.has(topicId)) return;
        deferredEmbedRefreshTopics.delete(topicId);
        if (pendingEmbedScope && pendingEmbedScope.topicId === topicId) {
            sendEmbedSwitchTopic(pendingEmbedScope, { refresh: true });
        }
    };
    const offStartHook = host.hooks?.on?.('chat:request-start', (messageId, context) => {
        nodeRunner.onRequestStart(messageId, context);
        forwardEmbedStream({ type: 'start', messageId, context });
    });
    const offStreamHook = host.hooks?.on?.('chat:stream-payload', (payload) => {
        nodeRunner.onStreamPayload(payload);
        forwardEmbedStream(payload);
        if (payload?.type === 'end' || payload?.type === 'error') {
            const topicId = payload?.context?.topicId || payload?.topicId || '';
            if (topicId) {
                setTimeout(() => flushDeferredEmbedRefresh(topicId), 60);
                setTimeout(() => {
                    if (embedChatReady && embedChatView && !embedChatView.webContents.isDestroyed()
                        && pendingEmbedScope && pendingEmbedScope.topicId === topicId) {
                        const stillBusy = typeof nodeRunner.getActiveMessageId === 'function'
                            && Boolean(nodeRunner.getActiveMessageId(topicId));
                        if (!stillBusy) {
                            sendEmbedSwitchTopic(pendingEmbedScope, { refresh: true });
                        }
                    }
                }, 420);
            }
        }
    });
    const offFullResponseHook = host.hooks?.on?.('chat:full-response', (messageId, context, response) => (
        nodeRunner.onFullResponse(messageId, context, response)
    ));
    const offHistoryWrittenHook = host.hooks?.on?.('chat:history-written', (written) => {
        nodeRunner.onHistoryWritten(written);
        // 流式进行中禁止刷新嵌入视图：syncHistoryFromFile 的增量 DOM 更新会与活跃流投影竞态，
        // 若此时跳过则登记到 deferredEmbedRefreshTopics，待 end/error 收尾后立刻补刷终稿，避免吞掉终稿刷新。
        const embedStreamBusy = typeof nodeRunner.getActiveMessageId === 'function'
            && Boolean(nodeRunner.getActiveMessageId(written?.topicId));
        if (embedChatReady && embedChatView && !embedChatView.webContents.isDestroyed() && pendingEmbedScope
            && written?.itemId === pendingEmbedScope.agentId && written?.topicId === pendingEmbedScope.topicId) {
            if (embedStreamBusy || !embedChatVisible) {
                deferredEmbedRefreshTopics.add(written.topicId);
            } else {
                deferredEmbedRefreshTopics.delete(written.topicId);
                sendEmbedSwitchTopic(pendingEmbedScope, { refresh: true });
            }
        }
    });

    const registeredChannels = [];
    const handleChannel = (channel, fn) => {
        ipcMain.handle(channel, fn);
        registeredChannels.push(channel);
    };
    const guardBlueprint = (fn) => async (event, ...args) => {
        if (!isBlueprintSender(blueprintWindow, event)) {
            return { success: false, message: '此页面不能操作蓝图工作。' };
        }
        try {
            return await fn(...args);
        } catch (error) {
            return { success: false, message: error?.message || String(error) };
        }
    };

    function openWindow() {
        if (blueprintWindow && !blueprintWindow.isDestroyed()) {
            if (blueprintWindow.isMinimized()) blueprintWindow.restore();
            blueprintWindow.show();
            blueprintWindow.focus();
            return;
        }
        const win = new BrowserWindow({
            width: 1440,
            height: 900,
            minWidth: 960,
            minHeight: 600,
            title: '蓝图工作台',
            frame: false,
            ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
            backgroundColor: '#12171e',
            show: false,
            icon: path.join(host.projectRoot, 'assets', 'icon.png'),
            webPreferences: {
                preload: resolveAppPreload(app.getAppPath(), PRELOAD_ROLES.UTILITY),
                sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
                contextIsolation: true,
                nodeIntegration: false,
            },
        });
        blueprintWindow = win;
        win.setMenu(null);
        win.webContents.setWindowOpenHandler(({ url }) => {
            if (resolveBlueprintNavigationAction(url) === 'open-external') {
                void shell.openExternal(String(url));
            }
            return { action: 'deny' };
        });
        win.webContents.on('will-navigate', (event, targetUrl) => {
            const action = resolveBlueprintNavigationAction(targetUrl);
            if (action === 'allow') return;
            event.preventDefault();
            if (action === 'open-external') {
                void shell.openExternal(String(targetUrl));
            }
        });
        win.loadFile(WINDOW_FILE);
        win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });
        win.on('closed', () => {
            destroyEmbedChatView();
            if (blueprintWindow === win) blueprintWindow = null;
        });
    }

    function destroyEmbedChatView() {
        const view = embedChatView;
        embedChatView = null;
        embedChatReady = false;
        pendingEmbedScope = null;
        if (typeof unregisterEmbedAdmissionSender === 'function') {
            try { unregisterEmbedAdmissionSender(); } catch { /* ignore */ }
            unregisterEmbedAdmissionSender = null;
        }
        if (typeof unregisterCoreChatWindow === 'function') {
            try { unregisterCoreChatWindow(); } catch { /* ignore */ }
            unregisterCoreChatWindow = null;
        }
        if (!view) return;
        try {
            if (blueprintWindow && !blueprintWindow.isDestroyed()) {
                blueprintWindow.contentView?.removeChildView?.(view);
            }
        } catch { /* ignore */ }
        try {
            if (view.webContents && !view.webContents.isDestroyed()) {
                view.webContents.close?.();
            }
        } catch { /* ignore */ }
    }

    function ensureEmbedChatView() {
        if (!blueprintWindow || blueprintWindow.isDestroyed() || typeof WebContentsView !== 'function') return null;
        if (embedChatView && !embedChatView.webContents.isDestroyed()) return embedChatView;
        const view = new WebContentsView({
            webPreferences: {
                preload: resolveAppPreload(app.getAppPath(), PRELOAD_ROLES.CHAT),
                sandbox: false,
                contextIsolation: true,
                nodeIntegration: false,
            },
        });
        embedChatView = view;
        embedChatReady = false;
        unregisterEmbedAdmissionSender = typeof host.registerAdmissionSender === 'function'
            ? host.registerAdmissionSender(view.webContents)
            : null;
        const core = getChatCore();
        unregisterCoreChatWindow = typeof core?.registerChatWindow === 'function'
            ? core.registerChatWindow(view)
            : null;
        blueprintWindow.contentView.addChildView(view);
        view.setVisible?.(false);
        view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
        view.webContents.on('dom-ready', () => {
            if (view.webContents.isDestroyed()) return;
            try {
                const css = fs.readFileSync(EMBED_CSS_FILE, 'utf8');
                if (css) view.webContents.insertCSS(css).catch(() => {});
            } catch { /* ignore */ }
        });
        view.webContents.loadFile(path.join(host.projectRoot, 'main.html'), {
            query: { embed: 'blueprint' },
        }).catch((err) => {
            console.warn('[BlueprintEmbed] loadFile main.html failed:', err?.message || err);
        });
        return view;
    }

    handleChannel(EMBED_READY, (event) => {
        if (!embedChatView || embedChatView.webContents.isDestroyed() || event?.sender !== embedChatView.webContents) {
            return { success: false };
        }
        embedChatReady = true;
        if (pendingEmbedScope) {
            sendEmbedSwitchTopic(pendingEmbedScope);
        }
        return { success: true };
    });

    handleChannel(EMBED_SYNC, guardBlueprint(async (payload = {}) => {
        const visible = Boolean(payload?.visible);
        if (!visible) {
            embedChatVisible = false;
            if (embedChatView && !embedChatView.webContents.isDestroyed()) {
                embedChatView.setVisible?.(false);
                embedChatView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
            }
            return { success: true, visible: false };
        }
        const view = ensureEmbedChatView();
        if (!view) return { success: false, message: 'WebContentsView 不可用' };
        const raw = payload?.bounds || {};
        const x = Math.max(0, Math.round(Number(raw.x) || 0));
        const y = Math.max(0, Math.round(Number(raw.y) || 0));
        const width = Math.max(0, Math.round(Number(raw.width) || 0));
        const height = Math.max(0, Math.round(Number(raw.height) || 0));
        if (width < 40 || height < 40) {
            embedChatVisible = false;
            view.setVisible?.(false);
            return { success: true, visible: false };
        }
        const becameVisible = !embedChatVisible;
        embedChatVisible = true;
        view.setBounds({ x, y, width, height });
        view.setVisible?.(true);
        const agentId = typeof payload?.agentId === 'string' ? payload.agentId.trim() : '';
        const topicId = typeof payload?.topicId === 'string' ? payload.topicId.trim() : '';
        const nodeModel = typeof payload?.nodeModel === 'string' ? payload.nodeModel.trim() : '';
        const theme = payload?.theme === 'light' || payload?.theme === 'dark' ? payload.theme : '';
        if (agentId && topicId) {
            const changed = !pendingEmbedScope
                || pendingEmbedScope.agentId !== agentId
                || pendingEmbedScope.topicId !== topicId
                || (pendingEmbedScope.nodeModel || '') !== nodeModel
                || (theme && (pendingEmbedScope.theme || '') !== theme);
            const hasDeferred = deferredEmbedRefreshTopics.has(topicId);
            const forceRefresh = Boolean(payload?.refresh || becameVisible || hasDeferred);
            if (hasDeferred) deferredEmbedRefreshTopics.delete(topicId);
            pendingEmbedScope = {
                agentId,
                topicId,
                nodeModel,
                theme: theme || pendingEmbedScope?.theme || '',
            };
            if (embedChatReady && (changed || forceRefresh)) {
                sendEmbedSwitchTopic(pendingEmbedScope, {
                    refresh: forceRefresh && !changed,
                });
            }
        }
        return { success: true, visible: true };
    }));

    handleChannel(EMBED_INSERT_TEXT, guardBlueprint(async (payload = {}) => {
        const text = typeof payload?.text === 'string' ? payload.text : '';
        if (!text) return { success: false, message: '缺少要插入的引用文本' };
        if (!embedChatReady || !embedChatView || embedChatView.webContents.isDestroyed()) {
            return { success: false, message: '嵌入聊天视图尚未就绪' };
        }
        embedChatView.webContents.send(EMBED_INSERT_TEXT, { text });
        try { embedChatView.webContents.focus(); } catch {}
        return { success: true };
    }));

    handleChannel(OPEN, (event) => {
        if (!isMainFrameOf(host.mainWindow, event)) return { success: false };
        openWindow();
        return { success: true };
    });

    handleChannel(STATUS, createStatusHandler({
        allowed: (event) => isMainFrameOf(host.mainWindow, event) || isBlueprintSender(blueprintWindow, event),
        featureName: host.feature?.name || 'Blueprint',
        stage: 'S3.3',
    }));

    handleChannel(WORKSPACES_LIST, guardBlueprint(async () => {
        if (!workspaceService?.list) {
            return { success: false, message: '宿主 workspaceService 尚未就绪。' };
        }
        return {
            success: true,
            data: {
                workspaces: workspaceService.list(),
                activeWorkspaceId: workspaceService.getActiveWorkspaceId?.() || null,
            },
        };
    }));

    handleChannel(AGENTS_LIST, guardBlueprint(async () => {
        const agentOps = typeof host.agentOps === 'function' ? host.agentOps() : null;
        if (!agentOps?.listAllOwners) {
            return { success: false, message: '宿主 agentOps 尚未就绪。' };
        }
        const owners = await agentOps.listAllOwners('agent');
        const agents = owners
            .filter((owner) => owner && owner.id !== EXTERNAL_CARRIER_AGENT_ID && owner.isExternalCarrier !== true)
            .map((owner) => ({
            id: owner.id,
            name: owner.name || owner.id,
            model: typeof owner.model === 'string' ? owner.model : '',
            avatarUrl: owner.avatarUrl || null,
            avatarColor: owner.avatarCalculatedColor || owner.avatarColor || null,
            streamOutput: owner.streamOutput,
            topicCount: Array.isArray(owner.topics) ? owner.topics.length : 0,
        }));
        return { success: true, data: agents };
    }));

    handleChannel(MODELS_LIST, guardBlueprint(async (options = {}) => {
        const settings = typeof host.readSettings === 'function' ? await host.readSettings() : {};
        const serverUrl = typeof settings?.vcpServerUrl === 'string' ? settings.vcpServerUrl.trim() : '';
        if (!serverUrl) {
            return { success: true, data: [] };
        }
        const forceRefresh = Boolean(options?.forceRefresh);
        const now = Date.now();
        if (!forceRefresh
            && modelsCache.url === serverUrl
            && modelsCache.models.length > 0
            && (now - modelsCache.fetchedAt) < MODELS_CACHE_TTL_MS) {
            return { success: true, data: modelsCache.models, cached: true };
        }
        try {
            const modelsUrl = vcpServerEndpoint(serverUrl, 'models');
            const headers = settings.vcpApiKey ? { Authorization: `Bearer ${settings.vcpApiKey}` } : {};
            const response = await fetch(modelsUrl, {
                headers,
                signal: AbortSignal.timeout(4000),
            });
            if (!response.ok) {
                if (modelsCache.url === serverUrl && modelsCache.models.length > 0) {
                    return { success: true, data: modelsCache.models, cached: true, warning: `拉取模型列表失败 (HTTP ${response.status})` };
                }
                return { success: true, data: [], warning: `拉取模型列表失败 (HTTP ${response.status})` };
            }
            const body = await response.json().catch(() => null);
            const rawList = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
            const models = [...new Set(
                rawList
                    .map((item) => (typeof item === 'string' ? item : item?.id || item?.name || ''))
                    .filter((id) => typeof id === 'string' && id.trim())
                    .map((id) => id.trim())
            )].sort((a, b) => a.localeCompare(b));
            modelsCache = { url: serverUrl, models, fetchedAt: Date.now() };
            return { success: true, data: models };
        } catch (error) {
            if (modelsCache.url === serverUrl && modelsCache.models.length > 0) {
                return { success: true, data: modelsCache.models, cached: true, warning: error?.message || '已回退使用缓存模型列表' };
            }
            return { success: true, data: [], warning: error?.message || '无法连接 VCP 服务器获取模型列表' };
        }
    }));

    handleChannel(WORKS_LIST, guardBlueprint(async (workspaceId) => {
        const workspace = resolveEnabledWorkspace(workspaceService, workspaceId);
        const works = await projectStore.listWorksInWorkspace(workspace.path);
        return { success: true, data: works };
    }));

    handleChannel(WORKS_RECENT, guardBlueprint(async () => {
        const items = await projectStore.listRecentWorks(host.appDataRoot);
        return { success: true, data: items };
    }));

    async function healWorkTopicsReadState(work, { forceControlSeed = false } = {}) {
        if (!work?.id) return;
        const historyQueue = getHistoryQueue();
        const agentConfigManager = getAgentConfigManager();
        if (!historyQueue?.read || !agentConfigManager?.getAgentPaths) return;
        const nodes = Array.isArray(work.nodes) ? work.nodes : [];
        const tasks = [];
        if (work.controlTopic?.agentId && work.controlTopic?.topicId) {
            const ctrlSeedText = work.goal
                ? `[蓝图立项] 工作「${work.name}」已创建\n工作目标：${work.goal}`
                : `[蓝图立项] 工作「${work.name}」已创建，可直接在此沟通统筹或启动子节点。`;
            tasks.push(ensureTopicUserSeed({
                historyQueue,
                agentConfigManager,
                agentId: work.controlTopic.agentId,
                topicId: work.controlTopic.topicId,
                seedText: ctrlSeedText,
                workId: work.id,
                nodeId: 'node_root',
                createdAt: work.createdAt || null,
                forceWhenEmpty: forceControlSeed,
            }));
        }
        for (const node of nodes) {
            if (!node?.agentId || !node?.topicId) continue;
            if (work.controlTopic?.topicId && node.topicId === work.controlTopic.topicId) continue;
            tasks.push(ensureTopicUserSeed({
                historyQueue,
                agentConfigManager,
                agentId: node.agentId,
                topicId: node.topicId,
                seedText: `[蓝图节点] ${node.code ? `${node.code} ` : ''}${node.name} 已纳入工作「${work.name}」。`,
                workId: work.id,
                nodeId: node.id,
                createdAt: node.createdAt || work.createdAt || null,
                forceWhenEmpty: false,
            }));
        }
        await Promise.allSettled(tasks);
    }

    async function applyTemplateAndPrepare(state, template, parentId = null) {
        if (!template) return { state, createdNodes: [] };
        const hasExt = Array.isArray(template.nodes) && template.nodes.some((n) => n && n.nodeType === 'external');
        const extAgentId = hasExt ? await ensureExternalCarrierAgent(getAgentConfigManager()) : '';
        const applied = await projectStore.applyTemplateNodes({
            workspacePath: state.workspace.path,
            workId: state.id,
            template,
            parentId,
            defaultAgentId: state.controlTopic?.agentId || '',
            defaultAgentName: state.controlTopic?.agentName || '',
            externalAgentId: extAgentId,
            createTopic,
            appDataRoot: host.appDataRoot,
        });
        let latestState = applied.state;
        for (const node of applied.createdNodes) {
            if (worktreeManager.shouldUseCodeIsolation(latestState, node).useIsolation) {
                const iso = await nodeRunner.prepareNodeIsolation({
                    workspacePath: latestState.workspace.path,
                    workId: latestState.id,
                    nodeId: node.id,
                }).catch(() => null);
                if (iso?.state) latestState = iso.state;
            }
        }
        return { state: latestState, createdNodes: applied.createdNodes };
    }

    handleChannel(WORK_GET_ACTIVE, guardBlueprint(async () => {
        if (!activeWorkRef) return { success: true, data: null };
        if (cachedPacks.length === 0) await refreshPackRegistry().catch(() => {});
        const state = await projectStore.readWorkState(activeWorkRef.workspacePath, activeWorkRef.workId);
        await healWorkTopicsReadState(state);
        nodeRunner.syncWork(state);
        const recovered = await recoverAfterOpen(state);
        return { success: true, data: recovered.state, recovery: recovered.recovery };
    }));

    handleChannel(WORK_CREATE, guardBlueprint(async (payload = {}) => {
        const workspace = resolveEnabledWorkspace(workspaceService, payload.workspaceId);
        if (cachedPacks.length === 0) await refreshPackRegistry().catch(() => {});
        const templateId = typeof payload.templateId === 'string' ? payload.templateId.trim() : '';
        const template = templateId
            ? cachedPacks.find((p) => p && p.kind === 'template' && p.id === templateId) || null
            : null;
        if (templateId && !template) {
            throw new Error(`未找到指定的工作模板: ${templateId}`);
        }
        let state = await projectStore.createWork({
            workspace,
            name: payload.name,
            goal: payload.goal || template?.goal || '',
            controllerAgentId: payload.controllerAgentId,
            controllerAgentName: payload.controllerAgentName,
            autoWake: payload.autoWake,
            rootMasterId: template?.rootMasterId || '',
            rootSkillIds: template?.rootSkillIds || [],
            createTopic,
            appDataRoot: host.appDataRoot,
        });
        if (template) {
            const applied = await applyTemplateAndPrepare(state, template);
            state = applied.state;
        }
        activeWorkRef = { workspacePath: state.workspace.path, workId: state.id };
        await healWorkTopicsReadState(state, { forceControlSeed: true });
        nodeRunner.syncWork(state);
        return { success: true, data: state };
    }));

    handleChannel(WORK_OPEN, guardBlueprint(async (payload = {}) => {
        let workspacePath = payload.workspacePath;
        if (payload.workspaceId) {
            const workspace = resolveEnabledWorkspace(workspaceService, payload.workspaceId);
            workspacePath = workspace.path;
        }
        if (cachedPacks.length === 0) await refreshPackRegistry().catch(() => {});
        const state = await projectStore.openWork({
            workspacePath,
            workId: payload.workId,
            appDataRoot: host.appDataRoot,
        });
        activeWorkRef = { workspacePath: state.workspace.path, workId: state.id };
        await healWorkTopicsReadState(state);
        nodeRunner.syncWork(state);
        const recovered = await recoverAfterOpen(state);
        return { success: true, data: recovered.state, recovery: recovered.recovery };
    }));

    handleChannel(WORK_UPDATE_CONTROL, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        const state = await projectStore.updateControlTopic({
            workspacePath,
            workId,
            controllerAgentId: payload.controllerAgentId,
            controllerAgentName: payload.controllerAgentName,
            topicId: payload.topicId,
            title: payload.title,
            autoWake: payload.autoWake,
            createTopic,
            appDataRoot: host.appDataRoot,
        });
        activeWorkRef = { workspacePath: state.workspace.path, workId: state.id };
        nodeRunner.syncWork(state);
        return { success: true, data: state };
    }));

    handleChannel(NODE_CREATE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const isExternal = payload.nodeType === 'external';
        let externalAgentId = payload.agentId || '';
        let externalAgentName = payload.agentName || '';
        if (isExternal && !externalAgentId) {
            externalAgentId = await ensureExternalCarrierAgent(getAgentConfigManager());
            if (!externalAgentName) externalAgentName = projectStore.formatExternalAgentDisplayName(payload.adapter || 'agy');
        }
        const result = isExternal
            ? await projectStore.addExternalNode({
                workspacePath,
                workId,
                name: payload.name,
                description: payload.description,
                descriptionAttachments: Array.isArray(payload.descriptionAttachments) ? payload.descriptionAttachments : [],
                adapter: payload.adapter || 'agy',
                mode: payload.mode || 'analyze',
                model: payload.model || '',
                effort: payload.effort || '',
                binPath: payload.binPath || '',
                proxyUrl: payload.proxyUrl || '',
                agentId: externalAgentId,
                agentName: externalAgentName,
                parentId: payload.parentId,
                forgeProjectId: payload.forgeProjectId,
                isolationMode: payload.isolationMode || 'auto',
                masterId: payload.masterId || '',
                skillIds: Array.isArray(payload.skillIds) ? payload.skillIds : [],
                createTopic,
                appDataRoot: host.appDataRoot,
            })
            : await projectStore.addInternalNode({
                workspacePath,
                workId,
                name: payload.name,
                description: payload.description,
                descriptionAttachments: Array.isArray(payload.descriptionAttachments) ? payload.descriptionAttachments : [],
                agentId: payload.agentId,
                agentName: payload.agentName,
                model: payload.model,
                parentId: payload.parentId,
                forgeProjectId: payload.forgeProjectId,
                isolationMode: payload.isolationMode || 'auto',
                masterId: payload.masterId || '',
                skillIds: Array.isArray(payload.skillIds) ? payload.skillIds : [],
                createTopic,
                appDataRoot: host.appDataRoot,
            });
        nodeRunner.syncWork(result.state);
        // M3：若新建内部节点勾选了「继承上下文」，复制源节点已完成历史前缀到新 Topic
        if (!isExternal && payload.inheritContextFromNodeId && result.node?.topicId) {
            const historyQueue = typeof host.historyQueue === 'function' ? host.historyQueue() : null;
            const srcNode = (result.state.nodes || []).find((n) => n && n.id === payload.inheritContextFromNodeId);
            if (srcNode?.agentId && srcNode?.topicId && historyQueue?.read && historyQueue?.replace) {
                try {
                    const srcHist = await historyQueue.read({ itemType: 'agent', itemId: srcNode.agentId, topicId: srcNode.topicId });
                    const inherited = projectStore.buildInheritedContextMessages(srcNode, srcHist);
                    if (inherited.length > 0) {
                        await historyQueue.replace({ itemType: 'agent', itemId: result.node.agentId, topicId: result.node.topicId }, inherited);
                    }
                } catch {}
            }
        }
        if (worktreeManager.shouldUseCodeIsolation(result.state, result.node).useIsolation) {
            const iso = await nodeRunner.prepareNodeIsolation({
                workspacePath,
                workId,
                nodeId: result.node.id,
            }).catch(() => null);
            if (iso?.state && iso?.node) {
                return { success: true, data: { state: iso.state, node: iso.node } };
            }
        }
        return { success: true, data: result };
    }));

    handleChannel(NODE_HISTORY, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const historyQueue = typeof host.historyQueue === 'function' ? host.historyQueue() : null;
        const agentConfigManager = getAgentConfigManager();
        if (payload.nodeId && historyQueue?.read) {
            try {
                const state = await projectStore.readWorkState(workspacePath, workId);
                const targetNode = state.nodes?.find((n) => n && n.id === payload.nodeId);
                if (targetNode?.agentId && targetNode?.topicId) {
                    const isCtrl = targetNode.id === 'node_root' || state.controlTopic?.topicId === targetNode.topicId;
                    await ensureTopicUserSeed({
                        historyQueue,
                        agentConfigManager,
                        agentId: targetNode.agentId,
                        topicId: targetNode.topicId,
                        seedText: isCtrl
                            ? (state.goal ? `[蓝图立项] 工作「${state.name}」已创建\n工作目标：${state.goal}` : `[蓝图立项] 工作「${state.name}」已创建。`)
                            : `[蓝图节点] ${targetNode.code ? `${targetNode.code} ` : ''}${targetNode.name} 已纳入工作「${state.name}」。`,
                        workId: state.id,
                        nodeId: targetNode.id,
                        createdAt: targetNode.createdAt || state.createdAt || null,
                        forceWhenEmpty: false,
                    });
                }
            } catch {
                // 不阻塞历史读取
            }
        }
        const result = await projectStore.readNodeHistory({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            historyQueue,
        });
        const settings = typeof host.readSettings === 'function' ? await host.readSettings().catch(() => ({})) : {};
        return {
            success: true,
            data: {
                ...result,
                renderSettings: {
                    userName: settings?.userName || '用户',
                    userAvatarUrl: settings?.userAvatarUrl || '',
                    enableUserChatBubbleUi: settings?.enableUserChatBubbleUi !== false,
                    showUserMetaInChatBubbleUi: settings?.showUserMetaInChatBubbleUi !== false,
                    enableAiMessageButtons: false,
                    enableSmoothStreaming: true,
                    enableThoughtChainInjection: Boolean(settings?.enableThoughtChainInjection),
                    enableToolExecutionSummary: settings?.enableToolExecutionSummary !== false,
                    toolPresentationMode: settings?.toolPresentationMode || 'compact',
                },
            },
        };
    }));

    handleChannel(NODE_START, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const result = await nodeRunner.startNode({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            promptText: payload.promptText,
            attachments: payload.attachments,
        });
        return { success: true, data: result };
    }));

    handleChannel(NODE_PAUSE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const result = await nodeRunner.pauseNode({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
        });
        return { success: true, data: result };
    }));

    handleChannel(NODE_RESUME, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const result = await nodeRunner.resumeNode({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
        });
        return { success: true, data: result };
    }));

    handleChannel(NODE_COMPLETE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const result = await nodeRunner.completeNode({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            summary: payload.summary || '',
        });
        return { success: true, data: result };
    }));

    handleChannel(NODE_REOPEN, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const result = await nodeRunner.reopenNode({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
        });
        return { success: true, data: result };
    }));

    handleChannel(NODE_DELETE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        let worktreesToClean = [];
        let forgeProjectsToClean = [];
        let deletedEmbedActive = false;
        try {
            const beforeState = await projectStore.readWorkState(workspacePath, workId);
            const dropIds = projectStore.collectSubtreeIds(beforeState.nodes || [], payload.nodeId);
            const droppedNodes = (beforeState.nodes || []).filter((n) => n && dropIds.has(n.id));
            const survivingForgeIds = new Set(
                (beforeState.nodes || [])
                    .filter((n) => n && !dropIds.has(n.id) && n.forgeProjectId)
                    .map((n) => n.forgeProjectId),
            );
            worktreesToClean = droppedNodes
                .filter((n) => n.worktreePath)
                .map((n) => ({ worktreePath: n.worktreePath, branch: n.isolation?.branch || '' }));
            const seenForge = new Set();
            for (const n of droppedNodes) {
                if (n.forgeProjectId && !survivingForgeIds.has(n.forgeProjectId) && !seenForge.has(n.forgeProjectId)) {
                    seenForge.add(n.forgeProjectId);
                    forgeProjectsToClean.push({
                        forgeProjectId: n.forgeProjectId,
                        maid: n.agentName || n.agentId || 'Blueprint',
                    });
                }
            }
            if (pendingEmbedScope) {
                deletedEmbedActive = droppedNodes.some((n) => (
                    n.nodeType !== 'external'
                    && n.agentId === pendingEmbedScope.agentId
                    && n.topicId === pendingEmbedScope.topicId
                ));
            }
        } catch {
            worktreesToClean = [];
            forgeProjectsToClean = [];
        }
        const result = await projectStore.deleteNodeSubtree({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            appDataRoot: host.appDataRoot,
        });
        for (const wt of worktreesToClean) {
            await worktreeManager.removeNodeWorktree({
                workspacePath,
                worktreePath: wt.worktreePath,
                branch: wt.branch,
                deleteBranch: true,
            }).catch(() => {});
        }
        for (const fp of forgeProjectsToClean) {
            await worktreeManager.deleteNodeForgeProject({
                forgeProjectId: fp.forgeProjectId,
                maid: fp.maid,
                workspaceService,
            }).catch(() => {});
        }
        nodeRunner.syncWork(result.state);
        if (deletedEmbedActive) {
            pendingEmbedScope = null;
            if (embedChatView && !embedChatView.webContents.isDestroyed()) {
                try {
                    embedChatView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
                    if (typeof embedChatView.setVisible === 'function') embedChatView.setVisible(false);
                } catch {}
            }
        }
        return { success: true, data: result };
    }));

    handleChannel(NODE_MOVE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const result = await projectStore.moveNode({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            newParentId: payload.newParentId,
            appDataRoot: host.appDataRoot,
        });
        nodeRunner.syncWork(result.state);
        return { success: true, data: result };
    }));

    handleChannel(NODE_MODEL, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const model = typeof payload.model === 'string' ? payload.model.trim() : '';
        const workState = await projectStore.readWorkState(workspacePath, workId);
        const targetNode = workState.nodes?.find((n) => n && n.id === payload.nodeId);
        const patch = targetNode?.nodeType === 'external'
            ? { model, external: { model } }
            : { model };
        const result = await projectStore.updateNodeState({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            patch,
        });
        nodeRunner.syncWork(result.state);
        if (embedChatReady && embedChatView && !embedChatView.webContents.isDestroyed()
            && pendingEmbedScope
            && targetNode?.nodeType !== 'external'
            && targetNode?.agentId === pendingEmbedScope.agentId
            && targetNode?.topicId === pendingEmbedScope.topicId) {
            pendingEmbedScope = { ...pendingEmbedScope, nodeModel: model };
            embedChatView.webContents.send(EMBED_SWITCH_TOPIC, pendingEmbedScope);
        }
        return { success: true, data: result };
    }));

    handleChannel(NODE_DESCRIPTION, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId || !payload.nodeId) {
            return { success: false, message: '缺少工作或节点标识' };
        }
        const workState = await projectStore.readWorkState(workspacePath, workId);
        const targetNode = workState.nodes?.find((n) => n && n.id === payload.nodeId);
        if (!targetNode) return { success: false, message: `未找到节点: ${payload.nodeId}` };
        const patch = {};
        if (Object.prototype.hasOwnProperty.call(payload, 'description')) {
            patch.description = typeof payload.description === 'string' ? payload.description.trim() : '';
        }
        if (Object.prototype.hasOwnProperty.call(payload, 'descriptionAttachments')) {
            patch.descriptionAttachments = Array.isArray(payload.descriptionAttachments) ? payload.descriptionAttachments : [];
        }
        const result = await projectStore.updateNodeState({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            patch,
        });
        nodeRunner.syncWork(result.state);
        return { success: true, data: result };
    }));

    handleChannel(WORK_SETTINGS, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const state = await projectStore.updateWorkSettings({
            workspacePath,
            workId,
            maxConcurrentNodes: payload.maxConcurrentNodes,
            keepExternalAliveOnExit: payload.keepExternalAliveOnExit,
            canvasDirection: payload.canvasDirection,
            autoInboxOnTurnEnd: payload.autoInboxOnTurnEnd,
            appDataRoot: host.appDataRoot,
        });
        nodeRunner.syncWork(state);
        return { success: true, data: state };
    }));

    handleChannel(NODE_PIN, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId || !payload.nodeId) {
            return { success: false, message: '缺少工作或节点标识。' };
        }
        const res = await projectStore.setNodePinColor({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            pinColor: payload.pinColor || '',
            appDataRoot: host.appDataRoot,
        });
        nodeRunner.syncWork(res.state);
        return { success: true, data: res.state, node: res.node };
    }));

    handleChannel(NODE_VERSION_CREATE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId || !payload.nodeId) {
            return { success: false, message: '缺少工作或节点标识。' };
        }
        const res = await projectStore.createNodeVersion({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            label: payload.label || '',
            createTopic,
            appDataRoot: host.appDataRoot,
        });
        nodeRunner.syncWork(res.state);
        return { success: true, data: res };
    }));

    handleChannel(NODE_VERSION_SWITCH, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId || !payload.nodeId) {
            return { success: false, message: '缺少工作或节点标识。' };
        }
        const res = await projectStore.switchNodeVersion({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            version: payload.version,
            appDataRoot: host.appDataRoot,
        });
        nodeRunner.syncWork(res.state);
        return { success: true, data: res };
    }));

    handleChannel(SNAPSHOTS_LIST, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        if (!workspacePath) return { success: false, message: '请先打开一个蓝图工作。' };
        const list = await snapshotManager.listSnapshots({ workspacePath, limit: payload.limit });
        return { success: true, data: list };
    }));

    handleChannel(SNAPSHOT_CAPTURE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        if (!workspacePath) return { success: false, message: '请先打开一个蓝图工作。' };
        const res = await snapshotManager.captureSnapshot({ workspacePath, label: payload.label || 'manual snapshot' });
        return { success: true, data: res };
    }));

    // S3.3 / N13：节点级单路 Flowlock 开关（agentId 级单例；外部 CLI 节点禁止）。
    // 关闭：清除 pending 请求并停止该 Agent 心流；开启：运行中节点立即挂接请求；
    // takeover 接管：先释放旧节点配置，再停止旧节点的心流会话，让本节点可被认领。
    handleChannel(NODE_FLOWLOCK, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        if (!payload.nodeId) {
            return { success: false, message: '缺少节点 ID。' };
        }
        const current = await projectStore.readWorkState(workspacePath, workId);
        const prevNode = current.nodes?.find((n) => n && n.id === payload.nodeId);
        const res = await projectStore.setNodeFlowlock({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            enabled: payload.enabled,
            heartbeatSeconds: payload.heartbeatSeconds,
            prompt: payload.prompt,
            appDataRoot: host.appDataRoot,
            takeover: Boolean(payload.takeover),
        });
        nodeRunner.syncWork(res.state);
        if (res.takeoverFrom) {
            await nodeRunner.clearNodeFlowlockRequest({
                agentId: res.takeoverFrom.agentId,
                topicId: res.takeoverFrom.topicId,
            }).catch(() => {});
        }
        if (prevNode?.flowlock?.enabled === true && res.node?.flowlock?.enabled !== true) {
            await nodeRunner.clearNodeFlowlockRequest(res.node).catch(() => {});
        }
        let flowlockRuntime = null;
        if (res.node?.flowlock?.enabled === true) {
            const isRunning = res.node.status === 'running';
            const initialMessageId = isRunning ? (nodeRunner.getActiveMessageId(res.node.topicId) || '') : '';
            await nodeRunner.armNodeFlowlockRequest(res.node, initialMessageId).catch(() => {});
            // 点开蓝锁仅挂载并锁定该 Agent（startImmediately: false），绝不在用户未输入时擅自开跑；
            // 等用户发消息或点「开始」并完成本轮后，心流锁再按心跳自动续跑。
            flowlockRuntime = await triggerMainFlowlock('flowlock-start', {
                agentId: res.node.agentId,
                topicId: res.node.topicId,
                heartbeatSeconds: res.node.flowlock.heartbeatSeconds || 10,
                prompt: res.node.flowlock.prompt || '',
                startImmediately: false,
                idleOnly: !payload.takeover,
            });
        }
        return {
            success: true,
            data: res.state,
            node: res.node,
            takeoverFrom: res.takeoverFrom || null,
            flowlockRuntime,
        };
    }));

    // N13：查询主窗口 Flowlock 运行态（该 Agent 是否已锁、锁在哪个话题），供节点锁按钮回显占用/等待。
    handleChannel(FLOWLOCK_STATUS, guardBlueprint(async (payload = {}) => {
        const agentId = typeof payload.agentId === 'string' ? payload.agentId.trim() : '';
        if (!agentId) {
            return { success: false, message: '缺少 agentId。' };
        }
        const flowlock = getFlowlockService();
        if (flowlock) {
            const session = flowlock.getSession?.(agentId) || null;
            return {
                success: true,
                data: {
                    agentId,
                    locked: session?.status === 'active',
                    topicId: session?.status === 'active' ? session.topicId : null,
                },
            };
        }
        if (!mainBridge) {
            return { success: true, data: { agentId, locked: false, topicId: null, unavailable: true } };
        }
        const data = await mainBridge.call('flowlock-status', { agentId }).catch((error) => {
            console.warn('[Blueprint] Flowlock 状态查询失败:', error?.message || error);
            return null;
        });
        return { success: true, data: data || { agentId, locked: false, topicId: null, unavailable: true } };
    }));

    // 主窗口或嵌入视图发送节点话题消息时，按话题取节点提示词与模型覆盖，交给聊天核心的 submit options。
    handleChannel(NODE_REQUEST_OPTIONS, async (event, payload = {}) => {
        const mainWin = host.mainWindow;
        if (!isMainFrameOf(mainWin, event) && !isBlueprintSender(blueprintWindow, event)) {
            return { success: false, code: 'FORBIDDEN' };
        }
        const agentId = typeof payload.agentId === 'string' ? payload.agentId.trim() : '';
        const topicId = typeof payload.topicId === 'string' ? payload.topicId.trim() : '';
        if (!agentId || !topicId) return { success: true, options: null };
        const options = promptInjector.buildRequestOptions({ agentId, topicId });
        return { success: true, options: options || null };
    });

    handleChannel(ARTIFACT_PUBLISH, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        let res = await projectStore.upsertArtifact({
            workspacePath,
            workId,
            ownerNodeId: payload.ownerNodeId,
            id: payload.id,
            kind: payload.kind,
            name: payload.name,
            path: payload.path,
            summary: payload.summary,
            status: payload.status,
            ...(typeof payload.requiresApproval === 'boolean' ? { requiresApproval: payload.requiresApproval } : {}),
            bumpVersion: Boolean(payload.bumpVersion),
            appDataRoot: host.appDataRoot,
        });
        if (res.artifact?.requiresApproval && res.artifact.status !== 'approved') {
            const apRes = await projectStore.createInboxItem({
                workspacePath,
                workId,
                kind: 'artifact_approval',
                nodeId: res.artifact.ownerNodeId,
                artifactId: res.artifact.id,
                title: `审批关键制品「${res.artifact.name}」v${res.artifact.version}`,
                prompt: res.artifact.summary || `工作区相对路径：${res.artifact.path}`,
                options: ['放行通过', '退回修改'],
                appDataRoot: host.appDataRoot,
            });
            res = { ...res, state: apRes.state, inboxItem: apRes.item };
        }
        nodeRunner.syncWork(res.state);
        if (res.versionBumped && res.propagation?.affectedNodes?.length > 0) {
            const noteRes = await nodeRunner.notifyStalePropagation({ work: res.state, propagation: res.propagation });
            res = { ...res, notifiedNodeIds: noteRes.notifiedNodeIds };
        }
        return { success: true, data: res };
    }));

    handleChannel(NODE_ACK_STALE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const res = await projectStore.ackNodeStale({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            appDataRoot: host.appDataRoot,
        });
        nodeRunner.syncWork(res.state);
        return { success: true, data: res };
    }));

    handleChannel(ARTIFACT_BIND_INPUTS, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const res = await projectStore.setNodeInputArtifacts({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            inputArtifactIds: payload.inputArtifactIds,
            appDataRoot: host.appDataRoot,
        });
        nodeRunner.syncWork(res.state);
        return { success: true, data: res };
    }));

    handleChannel(ARTIFACT_STATUS, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const res = await projectStore.updateArtifactStatus({
            workspacePath,
            workId,
            artifactId: payload.artifactId,
            status: payload.status,
            appDataRoot: host.appDataRoot,
        });
        nodeRunner.syncWork(res.state);
        return { success: true, data: res };
    }));

    handleChannel(ARTIFACT_REMOVE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const res = await projectStore.removeArtifact({
            workspacePath,
            workId,
            artifactId: payload.artifactId,
            appDataRoot: host.appDataRoot,
        });
        nodeRunner.syncWork(res.state);
        return { success: true, data: res };
    }));

    handleChannel(ARTIFACT_PICK_FILE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        if (!workspacePath) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const openRes = await dialog.showOpenDialog(blueprintWindow, {
            title: '选择当前工作区内的交付制品文件',
            defaultPath: workspacePath,
            properties: ['openFile'],
        });
        if (openRes.canceled || !Array.isArray(openRes.filePaths) || openRes.filePaths.length === 0) {
            return { success: false, canceled: true };
        }
        const { relPath, absPath } = projectStore.resolveWorkspaceRelativePath(workspacePath, openRes.filePaths[0]);
        const digest = await projectStore.computeFileDigest(absPath);
        return { success: true, data: { relPath, ...digest } };
    }));

    handleChannel(WORKSPACE_FILES_LIST, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        if (!workspacePath) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const data = await projectStore.listWorkspaceFiles({
            workspacePath,
            maxFiles: payload.maxFiles,
            maxDepth: payload.maxDepth,
        });
        return { success: true, data };
    }));

    handleChannel(WORKSPACE_FILE_READ, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        if (!workspacePath) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const data = await projectStore.readWorkspaceFilePreview({
            workspacePath,
            relPath: payload.relPath,
            maxBytes: payload.maxBytes,
        });
        return { success: true, data };
    }));

    handleChannel(WORKSPACE_REVEAL_FILE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        if (!workspacePath) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const { relPath, absPath } = projectStore.resolveWorkspaceRelativePath(workspacePath, payload.relPath);
        const fsExtra = require('fs-extra');
        if (!await fsExtra.pathExists(absPath)) {
            return { success: false, message: `文件尚未生成或已被移动：${relPath}` };
        }
        shell.showItemInFolder(absPath);
        return { success: true, data: { relPath, absPath } };
    }));

    handleChannel(WORKSPACE_OPEN_FILE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        if (!workspacePath) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const { relPath, absPath } = projectStore.resolveWorkspaceRelativePath(workspacePath, payload.relPath);
        const fsExtra = require('fs-extra');
        if (!await fsExtra.pathExists(absPath)) {
            return { success: false, message: `文件尚未生成或已被移动：${relPath}` };
        }
        const errText = await shell.openPath(absPath);
        if (errText) {
            return { success: false, message: `打开文件失败：${errText}` };
        }
        return { success: true, data: { relPath, absPath } };
    }));

    handleChannel(WORKSPACE_COPY_IMAGE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        if (!workspacePath) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const { relPath, absPath } = projectStore.resolveWorkspaceRelativePath(workspacePath, payload.relPath);
        const fsExtra = require('fs-extra');
        if (!await fsExtra.pathExists(absPath)) {
            return { success: false, message: `图片不存在或已被移动：${relPath}` };
        }
        const img = nativeImage.createFromPath(absPath);
        if (!img || img.isEmpty()) {
            return { success: false, message: `无法解码图片：${relPath}` };
        }
        clipboard.writeImage(img);
        return { success: true, data: { relPath, size: img.getSize() } };
    }));

    handleChannel(NOTE_SEND, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const res = await nodeRunner.sendNote({
            workspacePath,
            workId,
            fromNodeId: payload.fromNodeId,
            toNodeId: payload.toNodeId,
            content: payload.content,
            wantReply: payload.wantReply !== false,
            wakeSender: Boolean(payload.wakeSender),
        });
        return { success: true, data: res };
    }));

    handleChannel(INBOX_RESOLVE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const res = await nodeRunner.answerInboxItem({
            workspacePath,
            workId,
            inboxId: payload.inboxId,
            decision: payload.decision,
            replyText: payload.replyText,
            wakeNode: payload.wakeNode !== false,
        });
        return { success: true, data: res };
    }));

    handleChannel(INBOX_STATUS, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '???????????' };
        }
        const res = await nodeRunner.updateInboxItemStatus({
            workspacePath,
            workId,
            inboxId: payload.inboxId,
            status: payload.status,
            replyText: payload.replyText,
        });
        return { success: true, data: res };
    }));

    handleChannel(PROPOSAL_APPLY, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const res = await projectStore.applyNodeProposal({
            workspacePath,
            workId,
            proposalId: payload.proposalId,
            selectedKeys: payload.selectedKeys,
            agentOverrides: payload.agentOverrides,
            createTopic,
            appDataRoot: host.appDataRoot,
        });
        let nextState = res.state;
        const sourceNodeId = res.proposal?.sourceNodeId;
        if (sourceNodeId) {
            const sourceNode = nextState.nodes?.find((n) => n && n.id === sourceNodeId);
            if (sourceNode && sourceNode.status === 'waiting' && !projectStore.hasPendingUserAction(nextState, sourceNodeId)) {
                const synced = await projectStore.updateNodeState({
                    workspacePath,
                    workId,
                    nodeId: sourceNodeId,
                    patch: { status: 'idle', lastError: null },
                });
                nextState = synced.state;
            }
        }
        nodeRunner.syncWork(nextState);
        return { success: true, data: { ...res, state: nextState } };
    }));

    handleChannel(PROPOSAL_UPDATE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId || !payload.proposalId) {
            return { success: false, message: '缺少工作或分工方案标识。' };
        }
        const res = await projectStore.updateNodeProposalItems({
            workspacePath,
            workId,
            proposalId: payload.proposalId,
            items: payload.items,
            title: payload.title,
            summary: payload.summary,
            appDataRoot: host.appDataRoot,
        });
        nodeRunner.syncWork(res.state);
        return { success: true, data: res.state, proposal: res.proposal };
    }));

    handleChannel(PROPOSAL_DISMISS, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const res = await projectStore.dismissNodeProposal({
            workspacePath,
            workId,
            proposalId: payload.proposalId,
            appDataRoot: host.appDataRoot,
        });
        let nextState = res.state;
        const sourceNodeId = res.proposal?.sourceNodeId;
        if (sourceNodeId) {
            const sourceNode = nextState.nodes?.find((n) => n && n.id === sourceNodeId);
            if (sourceNode && sourceNode.status === 'waiting' && !projectStore.hasPendingUserAction(nextState, sourceNodeId)) {
                const synced = await projectStore.updateNodeState({
                    workspacePath,
                    workId,
                    nodeId: sourceNodeId,
                    patch: { status: 'idle', lastError: null },
                });
                nextState = synced.state;
            }
        }
        nodeRunner.syncWork(nextState);
        return { success: true, data: { ...res, state: nextState } };
    }));

    handleChannel(EXTERNAL_PROBE, guardBlueprint(async (payload = {}) => {
        const probe = await nodeRunner.probeExternalCli({
            adapter: payload.adapter || 'agy',
            bin: payload.binPath || payload.bin || '',
            cwd: payload.workspacePath || activeWorkRef?.workspacePath || process.cwd(),
            proxyUrl: payload.proxyUrl || '',
        });
        return { success: true, data: probe };
    }));

    handleChannel(EXTERNAL_MODELS, guardBlueprint(async (payload = {}) => {
        const adapter = payload.adapter || 'agy';
        const bin = payload.binPath || payload.bin || '';
        const proxyUrl = payload.proxyUrl || '';
        const cacheKey = `${adapter}|${bin}|${proxyUrl}`;
        const forceRefresh = Boolean(payload.forceRefresh);
        const cachedEntry = externalModelsCache.get(cacheKey);
        const now = Date.now();
        if (!forceRefresh
            && cachedEntry
            && Array.isArray(cachedEntry.models)
            && cachedEntry.models.length > 0
            && (now - cachedEntry.fetchedAt) < MODELS_CACHE_TTL_MS) {
            return { success: true, data: { ...cachedEntry.extra, success: true, models: cachedEntry.models, cached: true } };
        }
        const res = await nodeRunner.listExternalModels({
            adapter,
            bin,
            cwd: payload.workspacePath || activeWorkRef?.workspacePath || process.cwd(),
            proxyUrl,
        });
        if (res?.success && Array.isArray(res.models) && res.models.length > 0) {
            externalModelsCache.set(cacheKey, {
                models: res.models,
                fetchedAt: Date.now(),
                extra: {
                    providers: res.providers,
                    minimaxModelSource: res.minimaxModelSource,
                    resolvedPath: res.resolvedPath,
                },
            });
            return { success: true, data: res };
        }
        if (cachedEntry && Array.isArray(cachedEntry.models) && cachedEntry.models.length > 0) {
            return {
                success: true,
                data: {
                    ...cachedEntry.extra,
                    success: true,
                    models: cachedEntry.models,
                    cached: true,
                    warning: res?.error || '已回退使用缓存模型列表',
                },
            };
        }
        return { success: true, data: res };
    }));

    handleChannel(EXTERNAL_JOB_QUERY, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const data = await nodeRunner.queryExternalJob({
            workspacePath,
            workId,
            jobId: payload.jobId,
            tailBytes: payload.tailBytes,
        });
        return { success: true, data };
    }));

    handleChannel(NODE_ISOLATION_PREPARE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const data = await nodeRunner.prepareNodeIsolation({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            mode: payload.mode || null,
        });
        return { success: true, data };
    }));

    handleChannel(NODE_ISOLATION_STATUS, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const data = await nodeRunner.getIsolationStatus({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
        });
        return { success: true, data };
    }));

    handleChannel(NODE_ISOLATION_MERGE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const data = await nodeRunner.mergeIsolation({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            commitMessage: payload.commitMessage || '',
            removeAfterMerge: Boolean(payload.removeAfterMerge),
        });
        return { success: true, data };
    }));

    handleChannel(NODE_ISOLATION_CLEANUP, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const data = await nodeRunner.cleanupIsolation({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            deleteBranch: Boolean(payload.deleteBranch),
        });
        return { success: true, data };
    }));

    handleChannel(PACKS_LIST, guardBlueprint(async (payload = {}) => {
        await refreshPackRegistry();
        const kind = typeof payload?.kind === 'string' && payload.kind.trim() ? payload.kind.trim() : null;
        const packs = kind ? cachedPacks.filter((p) => p.kind === kind) : cachedPacks;
        return { success: true, data: packs };
    }));

    handleChannel(PACK_SAVE, guardBlueprint(async (payload = {}) => {
        const packInput = payload?.pack && typeof payload.pack === 'object' ? payload.pack : payload;
        const saved = await packStore.saveUserPack({
            appDataRoot: host.appDataRoot,
            pack: packInput,
        });
        const packs = await refreshPackRegistry();
        return { success: true, data: { pack: saved, packs } };
    }));

    handleChannel(PACK_IMPORT, guardBlueprint(async (payload = {}) => {
        let targetPath = typeof payload?.filePath === 'string' ? payload.filePath.trim() : '';
        const kind = typeof payload?.kind === 'string' && payload.kind.trim() ? payload.kind.trim() : 'skill';
        if (!targetPath && typeof payload?.rawText === 'string' && payload.rawText.trim()) {
            const parsed = packStore.parseImportedPackContent({
                rawText: payload.rawText,
                fileName: payload.fileName || '',
                fallbackKind: kind,
            });
            const saved = await packStore.saveUserPack({ appDataRoot: host.appDataRoot, pack: parsed });
            const packs = await refreshPackRegistry();
            return { success: true, data: { pack: saved, packs } };
        }
        if (!targetPath) {
            const pick = await dialog.showOpenDialog(blueprintWindow, {
                title: '导入蓝图提示包（大师卡 / 技能 / 模板）',
                properties: ['openFile'],
                filters: [
                    { name: 'Markdown / JSON / 文本', extensions: ['md', 'json', 'txt'] },
                    { name: '所有文件', extensions: ['*'] },
                ],
            });
            if (pick.canceled || !pick.filePaths?.length) {
                return { success: false, canceled: true };
            }
            targetPath = pick.filePaths[0];
        }
        const saved = await packStore.importPackFromFile({
            appDataRoot: host.appDataRoot,
            filePath: targetPath,
            kind,
        });
        const packs = await refreshPackRegistry();
        return { success: true, data: { pack: saved, packs } };
    }));

    handleChannel(PACK_DELETE, guardBlueprint(async (payload = {}) => {
        const res = await packStore.deleteUserPack({
            appDataRoot: host.appDataRoot,
            kind: payload?.kind,
            id: payload?.id,
        });
        const packs = await refreshPackRegistry();
        return { success: true, data: { ...res, packs } };
    }));

    handleChannel(PACK_SAVE_WORK_TEMPLATE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const state = await projectStore.readWorkState(workspacePath, workId);
        const saved = await packStore.createTemplateFromWork(state, {
            appDataRoot: host.appDataRoot,
            id: payload.id || '',
            name: payload.name || '',
            summary: payload.summary || '',
        });
        const packs = await refreshPackRegistry();
        return { success: true, data: { pack: saved, packs } };
    }));

    handleChannel(NODE_PACKS_UPDATE, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        if (cachedPacks.length === 0) await refreshPackRegistry().catch(() => {});
        const patch = {};
        if (Object.prototype.hasOwnProperty.call(payload, 'masterId')) {
            patch.masterId = payload.masterId || '';
        }
        if (Object.prototype.hasOwnProperty.call(payload, 'skillIds')) {
            patch.skillIds = Array.isArray(payload.skillIds) ? payload.skillIds : [];
        }
        const updated = await projectStore.updateNodeState({
            workspacePath,
            workId,
            nodeId: payload.nodeId,
            patch,
        });
        nodeRunner.syncWork(updated.state);
        return { success: true, data: updated };
    }));

    handleChannel(TEMPLATE_APPLY, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        if (!workspacePath || !workId) {
            return { success: false, message: '请先打开一个蓝图工作。' };
        }
        const packs = cachedPacks.length > 0 ? cachedPacks : await refreshPackRegistry();
        const templateId = typeof payload.templateId === 'string' ? payload.templateId.trim() : '';
        const template = packs.find((p) => p && p.kind === 'template' && p.id === templateId);
        if (!template) {
            return { success: false, message: `未找到工作模板: ${templateId}` };
        }
        const current = await projectStore.readWorkState(workspacePath, workId);
        const applied = await applyTemplateAndPrepare(current, template, payload.parentId || null);
        await healWorkTopicsReadState(applied.state);
        nodeRunner.syncWork(applied.state);
        return { success: true, data: applied };
    }));

    handleChannel(NODE_OPEN_IN_CHAT, guardBlueprint(async (payload = {}) => {
        const workspacePath = payload.workspacePath || activeWorkRef?.workspacePath;
        const workId = payload.workId || activeWorkRef?.workId;
        let agentId = typeof payload.agentId === 'string' ? payload.agentId.trim() : '';
        let topicId = typeof payload.topicId === 'string' ? payload.topicId.trim() : '';
        if ((!agentId || !topicId) && workspacePath && workId && payload.nodeId) {
            const state = await projectStore.readWorkState(workspacePath, workId);
            const node = state.nodes?.find((n) => n && n.id === payload.nodeId);
            if (!node) return { success: false, message: `未找到节点: ${payload.nodeId}` };
            agentId = node.agentId;
            topicId = node.topicId;
        }
        if (!agentId || !topicId) {
            return { success: false, message: '缺少目标节点 Agent 或话题信息' };
        }
        const mainWin = host.mainWindow;
        if (!mainWin || mainWin.isDestroyed()) {
            return { success: false, message: 'VCPChat 主窗口不可用' };
        }
        if (mainWin.isMinimized()) mainWin.restore();
        mainWin.show();
        mainWin.focus();
        const data = await mainBridge.call('open-topic', { agentId, topicId });
        return { success: true, data };
    }));

    handleChannel(ATTACHMENTS_SELECT, guardBlueprint(async (payload = {}) => {
        const { agentId = 'blueprint_contract', topicId = 'blueprint_draft', linkMode = 'default' } = payload;
        const openRes = await dialog.showOpenDialog(blueprintWindow, {
            title: linkMode === 'source' ? '选择以源文件实时引用的文件' : '选择要发送的图片或文件',
            properties: ['openFile', 'multiSelections'],
        });
        if (openRes.canceled || !Array.isArray(openRes.filePaths) || openRes.filePaths.length === 0) {
            return { success: false, attachments: [] };
        }
        const fileManager = require('../fileManager');
        const attachments = [];
        for (const filePath of openRes.filePaths) {
            const name = path.basename(filePath);
            const mimeHint = inferMimeHint(name);
            try {
                const stored = await storeOrReferenceAttachment({
                    fileManager,
                    workspaceService,
                    filePath,
                    displayName: name,
                    fileTypeHint: mimeHint,
                    agentId,
                    topicId,
                    linkMode,
                });
                attachments.push(stored);
            } catch (error) {
                attachments.push({ name, error: error?.message || String(error) });
            }
        }
        return { success: true, attachments };
    }));

    handleChannel(ATTACHMENTS_DROP, guardBlueprint(async (payload = {}) => {
        const { agentId = 'blueprint_contract', topicId = 'blueprint_draft', files = [] } = payload;
        if (!Array.isArray(files) || files.length === 0) {
            return { success: false, message: '缺少附件数据' };
        }
        const fileManager = require('../fileManager');
        const results = [];
        for (const fileData of files) {
            const name = fileData?.name || 'pasted.png';
            const mimeHint = inferMimeHint(name, fileData?.type);
            try {
                if (typeof fileData?.path === 'string' && fileData.path) {
                    const stored = await storeOrReferenceAttachment({
                        fileManager,
                        workspaceService,
                        filePath: fileData.path,
                        displayName: name,
                        fileTypeHint: mimeHint,
                        agentId,
                        topicId,
                        linkMode: fileData.linkMode || 'default',
                    });
                    results.push({ success: true, attachment: stored, name });
                } else if (fileData?.data) {
                    const buf = Buffer.isBuffer(fileData.data) ? fileData.data : Buffer.from(fileData.data);
                    const stored = await fileManager.storeFile(buf, name, agentId, topicId, mimeHint);
                    results.push({ success: true, attachment: stored, name });
                } else {
                    results.push({ success: false, name, error: '文件内容或路径缺失' });
                }
            } catch (error) {
                results.push({ success: false, name, error: error?.message || String(error) });
            }
        }
        return { success: true, results };
    }));

    handleChannel(ATTACHMENTS_PASTE, guardBlueprint(async (payload = {}) => {
        const { agentId = 'blueprint_contract', topicId = 'blueprint_draft', fileData = {} } = payload;
        if (!fileData?.data) {
            return { success: false, message: '缺少剪贴板图片数据' };
        }
        const fileManager = require('../fileManager');
        const ext = String(fileData.extension || 'png').replace(/^\./, '').toLowerCase() || 'png';
        const name = `pasted_image_${Date.now()}.${ext}`;
        const mimeHint = inferMimeHint(name, `image/${ext === 'jpg' ? 'jpeg' : ext}`);
        const buf = Buffer.from(fileData.data, 'base64');
        const attachment = await fileManager.storeFile(buf, name, agentId, topicId, mimeHint);
        return { success: true, attachment };
    }));

    handleChannel(GET_FILE_BASE64, guardBlueprint(async (filePath) => {
        const fileManager = require('../fileManager');
        return fileManager.getFileAsBase64(filePath);
    }));

    handleChannel(GET_ORIGINAL_MESSAGE, guardBlueprint(async (payload = {}) => {
        const { itemId, itemType = 'agent', topicId, messageId } = payload;
        if (!itemId || !topicId || !messageId) {
            return { success: false, error: '无效的消息定位参数' };
        }
        const historyQueue = typeof host.historyQueue === 'function' ? host.historyQueue() : null;
        if (!historyQueue?.read) {
            return { success: false, error: '宿主 historyQueue 未就绪' };
        }
        const history = await historyQueue.read({ itemType, itemId, topicId });
        const msg = (Array.isArray(history) ? history : []).find((m) => m && m.id === messageId);
        if (!msg) return { success: false, error: '未找到目标消息' };
        return {
            success: true,
            content: msg.content,
            ...(msg.role === 'assistant' && Array.isArray(msg.assistantSegments)
                ? { assistantSegments: msg.assistantSegments }
                : {}),
        };
    }));

    handleChannel(OPEN_EXTERNAL_URL, guardBlueprint(async (payload = {}) => {
        const targetUrl = typeof payload === 'string' ? payload : String(payload?.url || '');
        if (resolveBlueprintNavigationAction(targetUrl) !== 'open-external') {
            return { success: false, message: '仅允许通过外部浏览器打开 http/https 链接' };
        }
        await shell.openExternal(targetUrl.trim());
        return { success: true };
    }));

    handleChannel(MARK_TOPIC_READ, async (event, payload = {}) => {
        const fromAllowed = isBlueprintSender(blueprintWindow, event) || isMainFrameOf(host.mainWindow, event);
        if (!fromAllowed) {
            return { success: false, message: '此页面不能操作蓝图话题已读状态。' };
        }
        const agentId = typeof payload?.agentId === 'string' ? payload.agentId.trim() : '';
        const topicId = typeof payload?.topicId === 'string' ? payload.topicId.trim() : '';
        if (!agentId || !topicId) {
            return { success: false, message: '缺少 agentId 或 topicId' };
        }
        const fsExtra = require('fs-extra');
        const historyQueue = getHistoryQueue();
        const agentConfigManager = getAgentConfigManager();
        let topicMeta = null;
        if (agentConfigManager?.getAgentPaths) {
            const { configPath } = agentConfigManager.getAgentPaths(agentId);
            if (configPath && await fsExtra.pathExists(configPath)) {
                const cfg = await fsExtra.readJson(configPath).catch(() => null);
                topicMeta = Array.isArray(cfg?.topics) ? cfg.topics.find((t) => t && t.id === topicId) : null;
            }
        }
        const title = String(topicMeta?.name || '');
        const isBlueprintTopic = topicMeta?.creatorSource === 'feature:Blueprint'
            || /^\[蓝图[:：]/.test(title.trim());
        if (!isBlueprintTopic) {
            return { success: true, seeded: false, clearedUnread: false, skipped: true };
        }
        const res = await ensureTopicUserSeed({
            historyQueue,
            agentConfigManager,
            agentId,
            topicId,
            seedText: `[蓝图话题] ${title || topicId} 已由用户打开并同步已读状态。`,
            createdAt: Number.isFinite(topicMeta?.createdAt) ? topicMeta.createdAt : null,
            forceWhenEmpty: false,
        });
        return { success: true, ...res };
    });

    return {
        dispose() {
            if (typeof offStartHook === 'function') offStartHook();
            if (typeof offStreamHook === 'function') offStreamHook();
            if (typeof offFullResponseHook === 'function') offFullResponseHook();
            if (typeof offHistoryWrittenHook === 'function') offHistoryWrittenHook();
            if (globalThis[BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL] === controllerBridge) {
                delete globalThis[BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL];
            }
            mainBridge?.dispose?.();
            nodeRunner.clear({ keepDetachedJobs: Boolean(latestWorkSettings?.keepExternalAliveOnExit) });
            promptInjector.clear();
            for (const channel of registeredChannels) {
                ipcMain.removeHandler(channel);
            }
            if (blueprintWindow && !blueprintWindow.isDestroyed()) blueprintWindow.close();
            destroyEmbedChatView();
        },
    };
}

module.exports = {
    register,
    createStatusHandler,
    resolveEnabledWorkspace,
    isMainFrameOf,
    isBlueprintSender,
    ensureExternalCarrierAgent,
    EXTERNAL_CARRIER_AGENT_ID,
    EXTERNAL_CARRIER_AGENT_NAME,
    OPEN,
    STATUS,
    WORKSPACES_LIST,
    AGENTS_LIST,
    MODELS_LIST,
    WORKS_LIST,
    WORKS_RECENT,
    WORK_GET_ACTIVE,
    WORK_CREATE,
    WORK_OPEN,
    WORK_UPDATE_CONTROL,
    NODE_CREATE,
    NODE_HISTORY,
    NODE_START,
    NODE_PAUSE,
    NODE_RESUME,
    NODE_DELETE,
    NODE_MOVE,
    NODE_MODEL,
    NODE_DESCRIPTION,
    WORK_SETTINGS,
    NODE_FLOWLOCK,
    FLOWLOCK_STATUS,
    ARTIFACT_PUBLISH,
    ARTIFACT_BIND_INPUTS,
    ARTIFACT_STATUS,
    ARTIFACT_REMOVE,
    ARTIFACT_PICK_FILE,
    NOTE_SEND,
    INBOX_RESOLVE,
    INBOX_STATUS,
    EXTERNAL_PROBE,
    EXTERNAL_MODELS,
    EXTERNAL_JOB_QUERY,
    NODE_ISOLATION_PREPARE,
    NODE_ISOLATION_STATUS,
    NODE_ISOLATION_MERGE,
    NODE_ISOLATION_CLEANUP,
    PACKS_LIST,
    PACK_SAVE,
    PACK_IMPORT,
    PACK_DELETE,
    PACK_SAVE_WORK_TEMPLATE,
    NODE_PACKS_UPDATE,
    TEMPLATE_APPLY,
    ATTACHMENTS_SELECT,
    ATTACHMENTS_DROP,
    ATTACHMENTS_PASTE,
    GET_FILE_BASE64,
    GET_ORIGINAL_MESSAGE,
    OPEN_EXTERNAL_URL,
    MARK_TOPIC_READ,
    EVENT_CHANNEL,
    WINDOW_FILE,
    WINDOW_URL,
    resolveBlueprintNavigationAction,
};
