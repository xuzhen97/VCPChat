// 蓝图工作台 S1.2e 模块边界单测：
// 1) topicBridge.createTopicWithMessage（建空话题 / 建题+附件+入场推进）
// 2) topicBridge.interruptTopic（取消排队 + 中断主窗口请求）
// 3) topicBridge.createMainWindowBridge + renderer/index.js 双向桥接 RPC 与来源校验
// 4) topicBridge.resolveWorkspaceService 默认兜底
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const {
    createTopicWithMessage,
    ensureTopicUserSeed,
    interruptTopic,
    createMainWindowBridge,
    resolveWorkspaceService,
    MAIN_BRIDGE_COMMAND,
    MAIN_BRIDGE_REPLY,
} = require('../modules/blueprint/topicBridge.js');
const { install } = await import('../modules/blueprint/renderer/index.js');

test('createTopicWithMessage 支持建空话题与建题+中央入场推进', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-topic-bridge-'));
    try {
        const agentId = 'agent_worker';
        const configPath = path.join(tempDir, 'config.json');
        await fs.writeFile(configPath, JSON.stringify({ id: agentId, name: 'Worker', topics: [] }), 'utf8');

        const agentConfigManager = {
            getAgentPaths: () => ({ configPath }),
            runAgentOperation: async (_id, fn) => fn(),
            writeAgentConfig: async (_id, nextConfig) => {
                await fs.writeFile(configPath, JSON.stringify(nextConfig, null, 2), 'utf8');
            },
        };
        const replaced = [];
        const historyQueue = {
            replace: async (scope, entries) => { replaced.push({ scope, entries }); },
        };
        const submitted = [];
        const topicAdmission = {
            submit: async (payload) => {
                submitted.push(payload);
                return { success: true, queued: true, entryId: 'entry_1' };
            },
        };

        // 1. 建空话题（不触发入场）
        const emptyRes = await createTopicWithMessage({
            agentConfigManager,
            historyQueue,
            topicAdmission,
            agentId,
            topicName: '控制话题',
            creatorSource: 'feature:Blueprint',
        });
        assert.equal(emptyRes.success, true);
        assert.equal(emptyRes.messageId, null);
        assert.equal(submitted.length, 0);
        assert.equal(replaced.length, 1);

        // 2. 建话题并提交用户任务单（triggerPolicy=reply，自定义 invitePrompt + attachments）
        const activeRes = await createTopicWithMessage({
            agentConfigManager,
            historyQueue,
            topicAdmission,
            agentId,
            topicName: '节点任务',
            message: {
                role: 'user',
                content: '请产出风格契约',
                attachments: [{ type: 'image/png', src: 'file:///C:/style.png', name: 'style.png' }],
            },
            creatorSource: 'feature:Blueprint',
            triggerPolicy: 'reply',
            invitePrompt: '[系统提示:] 请按蓝图契约执行。',
            requestId: 'req_1',
        });
        assert.equal(activeRes.success, true);
        assert.ok(activeRes.messageId);
        assert.equal(submitted.length, 1);
        assert.equal(submitted[0].scope.topicId, activeRes.scope.topicId);
        assert.equal(submitted[0].message.role, 'user');
        assert.equal(submitted[0].message.content, '请产出风格契约');
        assert.equal(submitted[0].message.attachments.length, 1);
        assert.equal(submitted[0].triggerPolicy, 'reply');
        assert.equal(submitted[0].invitePrompt, '[系统提示:] 请按蓝图契约执行。');

        const savedConfig = JSON.parse(await fs.readFile(configPath, 'utf8'));
        assert.equal(savedConfig.topics.length, 2);
        assert.equal(savedConfig.topics[0].name, '节点任务');
        assert.equal(savedConfig.topics[1].name, '控制话题');
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test('interruptTopic 同时清理排队消息并触发中断通道', async () => {
    const calls = [];
    const scope = { itemType: 'agent', itemId: 'agent_1', topicId: 'topic_1' };
    const topicAdmission = {
        cancelPending: async (targetScope) => {
            calls.push(['cancelPending', targetScope]);
            return { success: true, cancelled: 2 };
        },
    };
    const interruptRequest = async (messageId) => {
        calls.push(['interrupt', messageId]);
        return { success: true };
    };

    const res = await interruptTopic({ topicAdmission, interruptRequest, scope, messageId: 'msg_running' });
    assert.equal(res.success, true);
    assert.deepEqual(res.cancelled, { success: true, cancelled: 2 });
    assert.deepEqual(res.interrupted, { success: true });
    assert.deepEqual(calls, [
        ['cancelPending', scope],
        ['interrupt', 'msg_running'],
    ]);
});

test('createMainWindowBridge 与 renderer/index.js 双向代理 topicAdmission 与 interruptVcpRequest 且校验主框架来源', async () => {
    const ipcHandlers = new Map();
    let commandListener = null;
    const mainFrame = { url: 'file:///index.html' };
    const mainWindow = {
        isDestroyed: () => false,
        webContents: {
            isDestroyed: () => false,
            mainFrame,
            send(channel, payload) {
                assert.equal(channel, MAIN_BRIDGE_COMMAND);
                assert.equal(typeof commandListener, 'function');
                void commandListener(payload);
            },
        },
    };
    const ipcMain = {
        handle(channel, fn) { ipcHandlers.set(channel, fn); },
        removeHandler(channel) { ipcHandlers.delete(channel); },
    };
    const bridge = createMainWindowBridge({
        getMainWindow: () => mainWindow,
        ipcMain,
        isMainFrameOf: (win, event) => Boolean(win) && event?.sender === win.webContents && event?.senderFrame === win.webContents.mainFrame,
        timeoutMs: 2000,
    });

    const recorded = [];
    const prevWindow = globalThis.window;
    globalThis.window = {
        nextUiApps: { register() {} },
        addEventListener() {},
    };
    try {
        install({
            chatAPI: {
                blueprintOpen() {},
                onBlueprintMainBridgeCommand(fn) { commandListener = fn; },
                blueprintMainBridgeReady: async () => ({ success: true }),
                blueprintMainBridgeReply: (requestId, result) => ipcHandlers.get(MAIN_BRIDGE_REPLY)(
                    { sender: mainWindow.webContents, senderFrame: mainFrame },
                    requestId,
                    result
                ),
                topicAdmissionSubmit: async (req) => {
                    recorded.push(['submit', req]);
                    return { success: true, queued: true };
                },
                topicAdmissionResume: async (scope) => {
                    recorded.push(['resume', scope]);
                    return { success: true };
                },
                topicAdmissionCancelPending: async (scope) => {
                    recorded.push(['cancel', scope]);
                    return { success: true, cancelled: 1 };
                },
                interruptVcpRequest: async (payload) => {
                    recorded.push(['interrupt', payload]);
                    return { success: true };
                },
            },
        });

        // 拒绝非主窗口主框架伪造回执
        const forbidden = await ipcHandlers.get(MAIN_BRIDGE_REPLY)(
            { sender: {}, senderFrame: mainFrame },
            'req_fake',
            { ok: true }
        );
        assert.equal(forbidden.code, 'FORBIDDEN');

        const scope = { itemType: 'agent', itemId: 'agent_1', topicId: 'topic_1' };
        assert.deepEqual(await bridge.topicAdmission.submit({ scope, triggerPolicy: 'reply' }), { success: true, queued: true });
        assert.deepEqual(await bridge.topicAdmission.resume(scope), { success: true });
        assert.deepEqual(await bridge.topicAdmission.cancelPending(scope), { success: true, cancelled: 1 });
        assert.deepEqual(await bridge.interruptRequest('msg_9'), { success: true });
        assert.equal(recorded.length, 4);
    } finally {
        bridge.dispose();
        if (prevWindow === undefined) delete globalThis.window;
        else globalThis.window = prevWindow;
    }

    assert.equal(typeof resolveWorkspaceService({})?.list, 'function');
});

test('createTopicWithMessage seedOnly 与 ensureTopicUserSeed 解除纯回执话题的永久未读状态', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-unread-seed-'));
    try {
        const agentId = 'agent_ctrl';
        const configPath = path.join(tempDir, 'config.json');
        const historyStore = new Map();
        await fs.writeFile(
            configPath,
            JSON.stringify({
                id: agentId,
                name: 'Nova',
                topics: [
                    { id: 'topic_legacy', name: '[蓝图:格斗小游戏] 做个小游戏', createdAt: 1000, unread: true, unreadSource: 'sponsor' },
                ],
            }),
            'utf8'
        );
        historyStore.set('topic_legacy', [
            { id: 'msg_r1', role: 'assistant', content: '[蓝图节点回执] N1 完成', timestamp: 2000 },
            { id: 'msg_r2', role: 'assistant', content: '[蓝图节点回执] N2 完成', timestamp: 3000 },
        ]);

        const agentConfigManager = {
            getAgentPaths: () => ({ configPath }),
            runAgentOperation: async (_id, fn) => fn(),
            writeAgentConfig: async (_id, nextConfig) => {
                await fs.writeFile(configPath, JSON.stringify(nextConfig, null, 2), 'utf8');
            },
        };
        const historyQueue = {
            run: async (_scope, fn) => fn(),
            read: async (scope) => historyStore.get(scope.topicId) || [],
            replace: async (scope, list) => { historyStore.set(scope.topicId, list); },
        };
        let admissionCalls = 0;
        const topicAdmission = {
            submit: async () => { admissionCalls += 1; return { success: true }; },
        };

        // 1. seedOnly 写入初始 user 立项锚点，不触发 LLM admission
        const seeded = await createTopicWithMessage({
            agentConfigManager,
            historyQueue,
            topicAdmission,
            agentId,
            topicName: '[蓝图:新工作] N0',
            message: { role: 'user', content: '[蓝图立项] 新工作' },
            seedOnly: true,
        });
        assert.equal(admissionCalls, 0);
        assert.equal(historyStore.get(seeded.scope.topicId).length, 1);
        assert.equal(historyStore.get(seeded.scope.topicId)[0].role, 'user');

        // 2. 修复仅有 assistant 回执的旧话题：补入 user 锚点且清除 unread=true
        const healed = await ensureTopicUserSeed({
            historyQueue,
            agentConfigManager,
            agentId,
            topicId: 'topic_legacy',
            seedText: '[蓝图立项] 工作「做个小游戏」已创建。',
            workId: 'work_1',
            nodeId: 'node_root',
            createdAt: 1000,
        });
        assert.equal(healed.seeded, true);
        assert.equal(healed.clearedUnread, true);

        const nextHistory = historyStore.get('topic_legacy');
        assert.equal(nextHistory.length, 3);
        assert.equal(nextHistory[0].role, 'user');
        assert.equal(nextHistory[0].timestamp, 1000);
        assert.match(nextHistory[0].content, /蓝图立项/);

        const cfgAfter = JSON.parse(await fs.readFile(configPath, 'utf8'));
        const legacyTopic = cfgAfter.topics.find((t) => t.id === 'topic_legacy');
        assert.equal(legacyTopic.unread, false);
        assert.equal(legacyTopic.unreadSource, undefined);

        // 3. 再次调用幂等不重复插入
        const second = await ensureTopicUserSeed({
            historyQueue,
            agentConfigManager,
            agentId,
            topicId: 'topic_legacy',
            seedText: '重复提示',
            workId: 'work_1',
            nodeId: 'node_root',
        });
        assert.equal(second.seeded, false);
        assert.equal(second.clearedUnread, false);
        assert.equal(historyStore.get('topic_legacy').length, 3);
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test('ensureTopicUserSeed 接入真实 HistoryMutationQueue 时不发生同 scope 队列重入死锁', async () => {
    const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-real-hmq-'));
    const hmq = new HistoryMutationQueue({ userDataDir: tempDir });
    try {
        const agentId = '_Agent_real_1';
        const topicId = 'topic_real_1';
        const scope = { itemType: 'agent', itemId: agentId, topicId };
        await hmq.write(scope, [
            { id: 'msg_a1', role: 'assistant', content: '[蓝图节点回执] N2 美术设计完成', timestamp: 2000 },
        ]);

        const agentDir = path.join(tempDir, agentId);
        const configPath = path.join(agentDir, 'config.json');
        await fs.writeFile(configPath, JSON.stringify({
            id: agentId,
            topics: [{ id: topicId, name: '[蓝图:格斗] N2', unread: true }],
        }, null, 2), 'utf8');
        const agentConfigManager = {
            getAgentPaths: () => ({ configPath }),
            runAgentOperation: async (_id, fn) => fn(),
            writeAgentConfig: async (_id, nextConfig) => {
                await fs.writeFile(configPath, JSON.stringify(nextConfig, null, 2), 'utf8');
            },
        };

        const res = await Promise.race([
            ensureTopicUserSeed({
                historyQueue: hmq,
                agentConfigManager,
                agentId,
                topicId,
                seedText: '[蓝图节点] N2 美术设计 已纳入工作「做个小游戏」。',
                workId: 'work_real',
                nodeId: 'node_n2',
                createdAt: 1000,
            }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('ensureTopicUserSeed 发生队列死锁超时')), 2500)),
        ]);

        assert.equal(res.seeded, true);
        assert.equal(res.clearedUnread, true);
        const saved = await hmq.read(scope);
        assert.equal(saved.length, 2);
        assert.equal(saved[0].role, 'user');
        assert.match(saved[0].content, /美术设计/);
    } finally {
        await hmq.dispose();
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});
