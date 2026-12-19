'use strict';

// 蓝图模块自有话题与工作区桥接（S1.2e）：
// 将原先放在核心/宿主层（main.js / featureTopicHelpers.js）的建题、中断、工作区获取与主窗口 topicAdmission RPC 全部收敛到模块内部。

const crypto = require('crypto');
const fs = require('fs-extra');

const MAIN_BRIDGE_COMMAND = 'blueprint:main-bridge-command';
const MAIN_BRIDGE_REPLY = 'blueprint:main-bridge-reply';
const MAIN_BRIDGE_READY = 'blueprint:main-bridge-ready';

function normalizeMessage(raw) {
    if (raw == null) return null;
    if (typeof raw === 'string') {
        const content = raw.trim();
        if (!content) throw new TypeError('message 不能为空');
        return {
            id: `msg_${crypto.randomUUID()}`,
            role: 'user',
            content,
            timestamp: Date.now(),
            isThinking: false,
            finishReason: 'completed',
        };
    }
    const hasAttachments = Array.isArray(raw.attachments) && raw.attachments.length > 0;
    const textContent = typeof raw.content === 'string' ? raw.content : '';
    if (typeof raw !== 'object' || (!textContent.trim() && !hasAttachments)) {
        throw new TypeError('message.content 与 attachments 不能同时为空');
    }
    const role = raw.role === 'assistant' ? 'assistant' : 'user';
    return {
        ...raw,
        id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `msg_${crypto.randomUUID()}`,
        role,
        content: textContent,
        timestamp: Number.isFinite(raw.timestamp) ? raw.timestamp : Date.now(),
        isThinking: false,
        finishReason: raw.finishReason || 'completed',
    };
}

/**
 * 在指定 Agent 下创建独立话题，并可选通过 topicAdmission 提交首条消息。
 */
async function createTopicWithMessage({
    agentConfigManager,
    historyQueue,
    topicAdmission,
    agentId,
    topicName,
    message = null,
    creatorSource = 'feature:Blueprint',
    triggerPolicy = 'none',
    seedOnly = false,
    invitePrompt = '',
    requestId = null,
} = {}) {
    if (!agentConfigManager || !historyQueue) {
        throw new Error('话题宿主依赖未就绪');
    }
    if (typeof agentId !== 'string' || !agentId.trim()) {
        throw new TypeError('agentId 不能为空');
    }
    if (typeof topicName !== 'string' || !topicName.trim()) {
        throw new TypeError('topicName 不能为空');
    }
    if (!['none', 'reply'].includes(triggerPolicy)) {
        throw new TypeError('triggerPolicy 仅支持 none 或 reply');
    }
    const normalizedId = agentId.trim();
    const normalizedName = topicName.trim();
    const normalizedMessage = normalizeMessage(message);
    if (normalizedMessage && !seedOnly && !topicAdmission?.submit) {
        throw new Error('topicAdmission 服务未就绪');
    }

    const timestamp = Date.now();
    const topicId = `topic_${timestamp}_${crypto.randomUUID()}`;
    const scope = { itemType: 'agent', itemId: normalizedId, topicId };

    const createdTopic = await agentConfigManager.runAgentOperation(normalizedId, async () => {
        const { configPath } = agentConfigManager.getAgentPaths(normalizedId);
        if (!await fs.pathExists(configPath)) {
            throw new Error(`未找到目标 Agent: ${normalizedId}`);
        }
        const config = await fs.readJson(configPath);
        const topics = Array.isArray(config.topics) ? config.topics : [];
        const initialHistory = (normalizedMessage && seedOnly) ? [normalizedMessage] : [];
        await historyQueue.replace(scope, initialHistory);
        const topic = {
            id: topicId,
            name: normalizedName,
            createdAt: timestamp,
            unread: false,
            creatorSource: typeof creatorSource === 'string' && creatorSource.trim() ? creatorSource.trim() : 'feature:Blueprint',
        };
        await agentConfigManager.writeAgentConfig(
            normalizedId,
            { ...config, topics: [topic, ...topics] },
            { requireExisting: true }
        );
        return topic;
    });

    let receipt = null;
    if (normalizedMessage && !seedOnly) {
        receipt = await topicAdmission.submit({
            scope,
            message: normalizedMessage,
            requestId: requestId || crypto.randomUUID(),
            triggerPolicy,
            invitePrompt: typeof invitePrompt === 'string' ? invitePrompt : '',
        });
    }

    return {
        success: true,
        scope,
        topic: createdTopic,
        messageId: normalizedMessage?.id || null,
        receipt,
    };
}

/**
 * 对齐 VCPChat 原生未读计算语义（countUnreadMessages 仅在存在 role:'user' 记录后清零）：
 * - 为蓝图自有话题（N0 立项 / 仅收到异步回执或传播通知的子话题）补写无副作用的 role:'user' 锚点
 * - 同步清除 topic.unread 持久化未读标志（若非手动保留）
 */
async function ensureTopicUserSeed({
    historyQueue = null,
    agentConfigManager = null,
    agentId = '',
    topicId = '',
    seedText = '',
    workId = '',
    nodeId = '',
    createdAt = null,
    forceWhenEmpty = false,
} = {}) {
    const cleanAgentId = typeof agentId === 'string' ? agentId.trim() : '';
    const cleanTopicId = typeof topicId === 'string' ? topicId.trim() : '';
    if (!cleanAgentId || !cleanTopicId) {
        return { seeded: false, clearedUnread: false };
    }

    let seeded = false;
    let clearedUnread = false;
    const scope = { itemType: 'agent', itemId: cleanAgentId, topicId: cleanTopicId };

    if (historyQueue?.read && (historyQueue?.write || historyQueue?.mutate || historyQueue?.replace)) {
        const text = typeof seedText === 'string' && seedText.trim()
            ? seedText.trim()
            : '[蓝图话题] 已由用户创建并纳入当前蓝图工作。';
        const seedId = `msg_bp_seed_${workId || cleanTopicId}${nodeId ? `_${nodeId}` : ''}`;
        const buildNextHistory = (raw) => {
            const history = Array.isArray(raw) ? raw : [];
            const hasUser = history.some((m) => m && m.role === 'user' && m.isThinking !== true);
            if (hasUser) return null;
            if (!forceWhenEmpty && history.length === 0) return null;
            if (history.some((m) => m && m.id === seedId)) return null;
            const firstTs = Number.isFinite(history[0]?.timestamp) ? history[0].timestamp : Date.now();
            const seedTs = Number.isFinite(createdAt)
                ? Math.min(createdAt, Math.max(1, firstTs - 1))
                : Math.max(1, firstTs - 1);
            const seedMsg = {
                id: seedId,
                role: 'user',
                name: '用户',
                content: text,
                timestamp: seedTs,
                isThinking: false,
                finishReason: 'completed',
                _metadata: {
                    createdBy: 'feature:Blueprint',
                    seedKind: 'topic-anchor',
                    ...(workId ? { workId } : {}),
                    ...(nodeId ? { nodeId } : {}),
                },
            };
            return [seedMsg, ...history];
        };

        try {
            // 注意：HistoryMutationQueue.run 对同一 scope 不可重入 replace/mutate，否则会永久自锁阻塞；
            // 有 run+write 时走单层锁内 write；无 write 时直接调用顶层 mutate/replace。
            if (typeof historyQueue.run === 'function' && typeof historyQueue.write === 'function') {
                seeded = await historyQueue.run(scope, async () => {
                    const raw = await historyQueue.read(scope).catch(() => []);
                    const nextHistory = buildNextHistory(raw);
                    if (!nextHistory) return false;
                    await historyQueue.write(scope, nextHistory);
                    return true;
                });
            } else {
                const initialRaw = await historyQueue.read(scope).catch(() => []);
                const initialNext = buildNextHistory(initialRaw);
                if (initialNext) {
                    if (typeof historyQueue.mutate === 'function') {
                        await historyQueue.mutate(scope, (current) => {
                            const checked = buildNextHistory(current);
                            if (checked) {
                                seeded = true;
                                return checked;
                            }
                            return Array.isArray(current) ? current : [];
                        });
                    } else {
                        await historyQueue.replace(scope, initialNext);
                        seeded = true;
                    }
                }
            }
        } catch {
            seeded = false;
        }
    }

    if (agentConfigManager?.runAgentOperation && agentConfigManager?.getAgentPaths && agentConfigManager?.writeAgentConfig) {
        try {
            clearedUnread = await agentConfigManager.runAgentOperation(cleanAgentId, async () => {
                const { configPath } = agentConfigManager.getAgentPaths(cleanAgentId);
                if (!configPath || !await fs.pathExists(configPath)) return false;
                const config = await fs.readJson(configPath);
                const topics = Array.isArray(config?.topics) ? config.topics : [];
                let changed = false;
                const nextTopics = topics.map((t) => {
                    if (t && t.id === cleanTopicId && t.unread === true) {
                        changed = true;
                        const { unreadSource: _drop, ...rest } = t;
                        return { ...rest, unread: false };
                    }
                    return t;
                });
                if (!changed) return false;
                await agentConfigManager.writeAgentConfig(
                    cleanAgentId,
                    { ...config, topics: nextTopics },
                    { requireExisting: true }
                );
                return true;
            });
        } catch {
            clearedUnread = false;
        }
    }

    return { seeded, clearedUnread };
}

/**
 * 暂停指定话题：取消中央入场排队消息，并在提供 messageId 时触发中断请求。
 */
async function interruptTopic({
    topicAdmission,
    interruptRequest,
    scope = null,
    messageId = null,
} = {}) {
    let cancelled = null;
    if (scope && topicAdmission?.cancelPending) {
        cancelled = await topicAdmission.cancelPending(scope);
    }
    let interrupted = null;
    if (typeof messageId === 'string' && messageId.trim()) {
        if (typeof interruptRequest !== 'function') {
            throw new Error('中断通道未就绪');
        }
        interrupted = await interruptRequest(messageId.trim());
    }
    return {
        success: true,
        cancelled,
        interrupted,
    };
}

/**
 * 直接复用 core 已导出的 workspaceService，无需修改 main.js 透传。
 */
function resolveWorkspaceService(host) {
    if (host?.workspaceService?.list) return host.workspaceService;
    try {
        return require('../ipc/workspaceHandlers').workspaceService || null;
    } catch {
        return null;
    }
}

/**
 * 通过 mainWindow 内已加载的 Feature 渲染入口（modules/blueprint/renderer/index.js）
 * 代理调用主窗口已暴露的 topicAdmission / interruptVcpRequest，无需在 main.js 新增任何扩展接口。
 */
function createMainWindowBridge({
    getMainWindow,
    ipcMain,
    isMainFrameOf,
    timeoutMs = 15000,
} = {}) {
    const pending = new Map();
    const handlers = [];
    let disposed = false;

    const registerHandler = (channel, fn) => {
        if (!ipcMain?.handle) return;
        ipcMain.handle(channel, fn);
        handlers.push(channel);
    };

    registerHandler(MAIN_BRIDGE_READY, (event) => {
        const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
        if (!isMainFrameOf?.(win, event)) return { success: false };
        return { success: true };
    });

    registerHandler(MAIN_BRIDGE_REPLY, (event, requestId, result) => {
        const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
        if (!isMainFrameOf?.(win, event)) return { success: false, code: 'FORBIDDEN' };
        const entry = pending.get(requestId);
        if (!entry) return { success: false, code: 'STALE_REQUEST' };
        clearTimeout(entry.timer);
        pending.delete(requestId);
        if (result?.ok) entry.resolve(result.data);
        else entry.reject(new Error(result?.error || '主窗口蓝图桥接调用失败'));
        return { success: true };
    });

    function call(action, payload) {
        if (disposed) return Promise.reject(new Error('蓝图主窗口桥接已释放'));
        const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
        if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) {
            return Promise.reject(new Error('VCPChat 主窗口不可用，无法推进或中断话题'));
        }
        const requestId = `bp_bridge_${crypto.randomUUID()}`;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(requestId);
                reject(new Error(`主窗口话题桥接超时（${action}），请确认主窗口已完成初始化`));
            }, timeoutMs);
            pending.set(requestId, { resolve, reject, timer });
            try {
                win.webContents.send(MAIN_BRIDGE_COMMAND, { requestId, action, payload });
            } catch (error) {
                clearTimeout(timer);
                pending.delete(requestId);
                reject(error);
            }
        });
    }

    const topicAdmission = {
        submit: (request) => call('admission-submit', request),
        resume: (scope) => call('admission-resume', scope),
        cancelPending: (scope) => call('admission-cancel-pending', scope),
    };

    const interruptRequest = (messageId) => call('interrupt-vcp-request', { messageId });

    function dispose() {
        disposed = true;
        for (const entry of pending.values()) {
            clearTimeout(entry.timer);
            entry.reject(new Error('蓝图主窗口桥接已关闭'));
        }
        pending.clear();
        for (const channel of handlers) {
            ipcMain?.removeHandler?.(channel);
        }
        handlers.length = 0;
    }

    return {
        topicAdmission,
        interruptRequest,
        call,
        dispose,
        MAIN_BRIDGE_COMMAND,
        MAIN_BRIDGE_REPLY,
        MAIN_BRIDGE_READY,
    };
}

module.exports = {
    normalizeMessage,
    createTopicWithMessage,
    ensureTopicUserSeed,
    interruptTopic,
    resolveWorkspaceService,
    createMainWindowBridge,
    MAIN_BRIDGE_COMMAND,
    MAIN_BRIDGE_REPLY,
    MAIN_BRIDGE_READY,
};
