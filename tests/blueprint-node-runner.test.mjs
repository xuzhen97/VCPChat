// 蓝图工作台 S0.6 单测：单内部节点执行闭环（开始推进、流式/终稿落盘状态流转、控制话题幂等回执、暂停与恢复）。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const projectStore = require('../modules/blueprint/projectStore.js');
const {
    createNodeRunner,
    buildTurnEventDigest,
    EXTERNAL_AGY_AVATAR_URL,
    BLUEPRINT_SYSTEM_AVATAR_URL,
} = require('../modules/blueprint/nodeRunner.js');

async function createSampleWork(baseDir, { autoWake = false } = {}) {
    const wsPath = path.join(baseDir, 'ws-game');
    const appDataRoot = path.join(baseDir, 'AppData');
    await fs.mkdir(wsPath, { recursive: true });
    let seq = 0;
    const createTopic = async (opts) => ({
        success: true,
        scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
        topic: { id: `topic_${seq}`, name: opts.topicName },
    });
    const work = await projectStore.createWork({
        workspace: { id: 'ws_1', alias: '格斗小游戏', path: wsPath, enabled: true },
        name: '做个小游戏',
        goal: '定好核心玩法并落地原型',
        controllerAgentId: 'agent_ctrl',
        controllerAgentName: '总控',
        autoWake,
        createTopic,
        appDataRoot,
    });
    const { state, node } = await projectStore.addInternalNode({
        workspacePath: wsPath,
        workId: work.id,
        name: '讨论玩法',
        description: '产出核心玩法提案',
        agentId: 'agent_worker',
        agentName: '策划',
        createTopic,
        appDataRoot,
    });
    return { wsPath, state, node };
}

test('startNode 经中央入场推进，onTurnPersisted 回落 idle 且普通回合不回执控制话题', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-run-'));
    try {
        const { wsPath, state, node } = await createSampleWork(baseDir, { autoWake: false });
        const submitted = [];
        const events = [];
        const admission = {
            submit: async (req) => {
                submitted.push(req);
                return { success: true, queued: true, entryId: `e_${submitted.length}` };
            },
            resume: async () => ({ success: true }),
        };
        const runner = createNodeRunner({
            getTopicAdmission: () => admission,
            interruptTopic: async () => ({ success: true }),
            emitEvent: (ev) => events.push(ev),
        });
        runner.syncWork(state);

        // 1. 开始节点（留空 promptText 自动拼默认任务单）
        const started = await runner.startNode({ workspacePath: wsPath, workId: state.id, nodeId: node.id });
        assert.equal(started.node.status, 'running');
        assert.equal(submitted.length, 1);
        assert.equal(submitted[0].scope.topicId, node.topicId);
        assert.equal(submitted[0].message.role, 'user');
        assert.equal(submitted[0].triggerPolicy, 'reply');
        assert.match(submitted[0].message.content, /讨论玩法/);

        // 2. 模拟主进程发出 chat:request-start 与 stream chunk，验证 stream-event 转发与 activeMessageId 记录
        runner.onRequestStart('msg_stream_1', { agentId: node.agentId, topicId: node.topicId });
        assert.equal(runner.getActiveMessageId(node.topicId), 'msg_stream_1');
        runner.onStreamPayload({
            type: 'data',
            messageId: 'msg_stream_1',
            chunk: { choices: [{ delta: { content: '片段1' } }] },
            context: { agentId: node.agentId, topicId: node.topicId },
        });
        assert.ok(events.some((ev) => ev.type === 'stream-event' && ev.payload?.type === 'data' && ev.payload?.messageId === 'msg_stream_1'));

        // 支持纯图片附件消息发送（不写 promptText 时保持空正文而非覆盖为默认任务提示）
        const picAttachment = [{ type: 'image/png', src: 'file:///C:/moodboard.png', name: 'moodboard.png' }];
        const withImg = await runner.startNode({
            workspacePath: wsPath,
            workId: state.id,
            nodeId: node.id,
            promptText: '',
            attachments: picAttachment,
        });
        assert.equal(withImg.message.content, '');
        assert.equal(withImg.message.attachments.length, 1);
        assert.equal(submitted.at(-1).message.attachments[0].src, 'file:///C:/moodboard.png');

        // 3. 模拟终稿落盘 chat:turn-persisted：普通回复无硬事件 → 不逐回合回执控制话题（N14）
        const scope = { itemType: 'agent', itemId: node.agentId, topicId: node.topicId };
        await runner.onTurnPersisted(scope, { id: 'msg_done_1', role: 'assistant', content: '已完成格斗玩法提案。' });
        assert.equal(runner.getActiveMessageId(node.topicId), null);
        assert.equal(submitted.length, 2);
        assert.ok(!submitted.some((s) => s.scope.topicId === state.controlTopic.topicId));
        const plainTurnEv = events.find((e) => e.type === 'turn-persisted' && e.messageId === 'msg_done_1');
        assert.equal(plainTurnEv?.receiptPosted, false);

        // 重复通知同一 messageId 幂等
        await runner.onTurnPersisted(scope, { id: 'msg_done_1', role: 'assistant', content: '已完成格斗玩法提案。' });
        assert.equal(submitted.length, 2);

        const persisted = await projectStore.readWorkState(wsPath, state.id);
        const persistedWorker = persisted.nodes.find((n) => n.id === node.id);
        assert.equal(persistedWorker.status, 'idle');
        assert.ok(events.some((ev) => ev.type === 'turn-persisted' && ev.nodeId === node.id));

        // N0 入口节点自身完成回合时不自写重复回执
        await runner.onTurnPersisted(
            { itemType: 'agent', itemId: 'agent_ctrl', topicId: state.controlTopic.topicId },
            { id: 'msg_root_1', role: 'assistant', content: '总控回复' }
        );
        assert.equal(submitted.length, 2);

        // 并发上限校验：将上限设为 1，运行 N0 后再启动 N1 应被拦截
        await projectStore.updateWorkSettings({ workspacePath: wsPath, workId: state.id, maxConcurrentNodes: 1 });
        await runner.startNode({ workspacePath: wsPath, workId: state.id, nodeId: 'node_root', promptText: '先讨论玩法' });
        await assert.rejects(
            () => runner.startNode({ workspacePath: wsPath, workId: state.id, nodeId: node.id }),
            /最大并行节点上限/
        );
        // 节点带契约附件且未输入新消息时，startNode 自动随默认任务单带上契约附件
        await projectStore.updateWorkSettings({ workspacePath: wsPath, workId: state.id, maxConcurrentNodes: 3 });
        await projectStore.updateNodeState({
            workspacePath: wsPath,
            workId: state.id,
            nodeId: node.id,
            patch: {
                descriptionAttachments: [{ type: 'image/png', src: 'file:///C:/contract_ref.png', name: 'contract_ref.png', size: 100 }],
            },
        });
        const withContractAtt = await runner.startNode({
            workspacePath: wsPath,
            workId: state.id,
            nodeId: node.id,
        });
        assert.match(withContractAtt.message.content, /契约附件（1 个）：contract_ref\.png/);
        assert.equal(withContractAtt.message.attachments.length, 1);
        assert.equal(withContractAtt.message.attachments[0].src, 'file:///C:/contract_ref.png');
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('pauseNode 携带 activeMessageId 调用 interruptTopic，resumeNode 调用 admission.resume', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-pause-'));
    try {
        const { wsPath, state, node } = await createSampleWork(baseDir, { autoWake: true });
        const interruptCalls = [];
        const resumeCalls = [];
        const admission = {
            submit: async () => ({ success: true }),
            resume: async (scope) => {
                resumeCalls.push(scope);
                return { success: true };
            },
        };
        const runner = createNodeRunner({
            getTopicAdmission: () => admission,
            interruptTopic: async (opts) => {
                interruptCalls.push(opts);
                return { success: true };
            },
        });
        runner.syncWork(state);
        runner.onRequestStart('msg_active_9', { agentId: node.agentId, topicId: node.topicId });

        const paused = await runner.pauseNode({ workspacePath: wsPath, workId: state.id, nodeId: node.id });
        assert.equal(paused.node.status, 'idle');
        assert.equal(interruptCalls.length, 1);
        assert.equal(interruptCalls[0].messageId, 'msg_active_9');
        assert.equal(interruptCalls[0].scope.topicId, node.topicId);
        assert.equal(runner.getActiveMessageId(node.topicId), null);

        const resumed = await runner.resumeNode({ workspacePath: wsPath, workId: state.id, nodeId: node.id });
        assert.equal(resumed.node.status, 'running');
        assert.equal(resumeCalls.length, 1);
        assert.equal(resumeCalls[0].topicId, node.topicId);
        await new Promise((resolve) => setTimeout(resolve, 40));
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('原生 chat:stream-payload(end) 结合 historyQueue 轮询自动完成终稿落盘（普通回合不回执控制话题）', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-stream-end-'));
    try {
        const { wsPath, state, node } = await createSampleWork(baseDir, { autoWake: false });
        const submitted = [];
        const events = [];
        const topicHistory = [];
        let reads = 0;
        const historyQueue = {
            run: async (_scope, fn) => fn(),
            read: async () => {
                reads += 1;
                if (reads === 1) {
                    // 第一次读取模拟流结束瞬间渲染器终稿尚未落盘，应短轮询等待真实终稿
                    return [{ id: 'msg_stream_end', role: 'assistant', content: '', isThinking: true }];
                }
                return [...topicHistory];
            },
        };
        const admission = {
            submit: async (req) => {
                submitted.push(req);
                return { success: true, queued: true };
            },
        };
        const runner = createNodeRunner({
            getTopicAdmission: () => admission,
            interruptTopic: async () => ({ success: true }),
            getHistoryQueue: () => historyQueue,
            emitEvent: (ev) => events.push(ev),
        });
        runner.syncWork(state);
        runner.onRequestStart('msg_stream_end', { agentId: node.agentId, topicId: node.topicId });
        topicHistory.push({
            id: 'msg_stream_end',
            role: 'assistant',
            content: '已完成流式渲染并正式写入历史。',
            isThinking: false,
        });
        runner.onStreamPayload({
            type: 'end',
            aborted: false,
            messageId: 'msg_stream_end',
            context: { agentId: node.agentId, topicId: node.topicId },
        });

        const deadline = Date.now() + 2000;
        let persisted = null;
        while (Date.now() < deadline) {
            persisted = events.find((ev) => ev.type === 'turn-persisted' && ev.messageId === 'msg_stream_end');
            if (persisted) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.ok(persisted, '应等来终稿落盘的 turn-persisted 事件');
        assert.equal(persisted.receiptPosted, false);
        // 普通文本回复无关键事件 → 零回执
        assert.equal(submitted.length, 0);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('节点单独设置 model 时经 getBackgroundTransport 携带覆盖模型执行并写入历史（普通回合不回执控制话题）', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-model-override-'));
    try {
        const wsPath = path.join(baseDir, 'ws-game');
        const appDataRoot = path.join(baseDir, 'AppData');
        const agentDir = path.join(baseDir, 'Agents', 'agent_worker');
        await fs.mkdir(wsPath, { recursive: true });
        await fs.mkdir(agentDir, { recursive: true });
        const configPath = path.join(agentDir, 'config.json');
        await fs.writeFile(configPath, JSON.stringify({
            id: 'agent_worker',
            name: '美术主美',
            model: 'default-agent-model',
            streamOutput: true,
        }), 'utf8');

        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
            topic: { id: `topic_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_1', alias: '格斗小游戏', path: wsPath, enabled: true },
            name: '美术蓝图',
            goal: '验证模型覆盖',
            controllerAgentId: 'agent_ctrl',
            controllerAgentName: '总控',
            autoWake: false,
            createTopic,
            appDataRoot,
        });
        const { state, node } = await projectStore.addInternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '原画设计',
            description: '用指定视觉模型出概念',
            agentId: 'agent_worker',
            agentName: '美术主美',
            model: 'custom-vision-model',
            createTopic,
            appDataRoot,
        });

        const topicHistories = new Map();
        const submitted = [];
        const sendCalls = [];
        const historyQueue = {
            run: async (_scope, fn) => fn(),
            read: async (scope) => [...(topicHistories.get(scope.topicId) || [])],
            mutate: async (scope, fn) => {
                const next = fn([...(topicHistories.get(scope.topicId) || [])]);
                topicHistories.set(scope.topicId, next);
                return { history: [...next] };
            },
        };
        const admission = {
            submit: async (req) => {
                submitted.push(req);
                const list = topicHistories.get(req.scope.topicId) || [];
                list.push(req.message);
                topicHistories.set(req.scope.topicId, list);
                return { success: true, queued: true };
            },
        };
        const runner = createNodeRunner({
            getTopicAdmission: () => admission,
            interruptTopic: async () => ({ success: true }),
            getHistoryQueue: () => historyQueue,
            getAgentConfigManager: () => ({ getAgentPaths: () => ({ configPath }) }),
            readSettings: async () => ({ vcpServerUrl: 'http://127.0.0.1:6005/v1/chat/completions', vcpApiKey: 'k' }),
            resolveConversationContext: async () => ({ success: true, rules: [] }),
            expandWorkspacePlaceholders: async (text) => ({ success: true, text }),
            getBackgroundTransport: () => ({
                send: async (_signal, _url, _key, _messages, modelConfig, _id, _group, _ctx) => {
                    sendCalls.push(modelConfig);
                    return {
                        response: {
                            choices: [{ message: { content: '已按 custom-vision-model 产出风格设定。' }, finish_reason: 'stop' }],
                            usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
                        },
                    };
                },
                interrupt: async () => ({ success: true }),
            }),
        });
        runner.syncWork(state);

        await runner.startNode({ workspacePath: wsPath, workId: state.id, nodeId: node.id, promptText: '开始画风格图' });
        await new Promise((resolve) => setTimeout(resolve, 120));

        assert.equal(submitted[0].triggerPolicy, 'none');
        assert.equal(sendCalls.length, 1);
        assert.equal(sendCalls[0].model, 'custom-vision-model');
        assert.equal(sendCalls[0].stream, false);

        const nodeMsgs = topicHistories.get(node.topicId) || [];
        assert.equal(nodeMsgs.length, 2);
        assert.equal(nodeMsgs[1].role, 'assistant');
        assert.match(nodeMsgs[1].content, /custom-vision-model/);

        // 普通回复无硬事件 → 只有初始写入的 1 条（triggerPolicy='none'），不写控制话题回执
        assert.equal(submitted.length, 1);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S1.3 助手终稿含 PublishArtifact 结构化块时幂等自动登记制品并写入控制话题回执', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-pub-art-'));
    try {
        const { wsPath, state, node } = await createSampleWork(baseDir, { autoWake: false });
        await fs.mkdir(path.join(wsPath, 'art'), { recursive: true });
        await fs.writeFile(path.join(wsPath, 'art', 'style-contract.json'), '{"palette":"warm"}', 'utf8');

        const submitted = [];
        const events = [];
        const runner = createNodeRunner({
            getTopicAdmission: () => ({
                submit: async (req) => {
                    submitted.push(req);
                    return { success: true, queued: true };
                },
            }),
            interruptTopic: async () => ({ success: true }),
            emitEvent: (ev) => events.push(ev),
        });
        runner.syncWork(state);

        const scope = { itemType: 'agent', itemId: node.agentId, topicId: node.topicId };
        const reply = [
            '已经完成美术风格规范并输出至工作区。',
            '<<<[BLUEPRINT_PUBLISH_ARTIFACT]>>>',
            '```json',
            '{"id":"style_contract","kind":"style-contract","name":"美术风格契约","path":"art/style-contract.json","summary":"暖色调赛璐璐风格规范"}',
            '```',
            '<<<[END_BLUEPRINT_PUBLISH_ARTIFACT]>>>',
        ].join('\n');
        await runner.onTurnPersisted(scope, { id: 'msg_art_1', role: 'assistant', content: reply });

        const latest = await projectStore.readWorkState(wsPath, state.id);
        assert.equal(latest.artifacts.length, 1);
        assert.equal(latest.artifacts[0].id, 'style_contract');
        assert.equal(latest.artifacts[0].path, 'art/style-contract.json');
        assert.equal(latest.artifacts[0].fileExists, true);
        assert.equal(latest.artifacts[0].hash.length, 64);

        const persistedEv = events.find((e) => e.type === 'turn-persisted');
        assert.equal(persistedEv.publishedArtifacts.length, 1);
        assert.equal(submitted.length, 1);
        assert.match(submitted[0].message.content, /已登记制品/);
        assert.match(submitted[0].message.content, /art\/style-contract\.json/);
        // N14：回执只列关键事件摘要，不复读回复正文
        assert.doesNotMatch(submitted[0].message.content, /已经完成美术风格规范并输出至工作区/);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S1.4 节点间纸条问答：解析 SendNote 派发至收件节点 Topic，收件完成回合后一张只回一次回执', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-note-flow-'));
    try {
        const wsPath = path.join(baseDir, 'ws-game');
        const appDataRoot = path.join(baseDir, 'AppData');
        await fs.mkdir(wsPath, { recursive: true });
        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
            topic: { id: `topic_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_1', alias: '美术管线', path: wsPath, enabled: true },
            name: '纸条协作',
            controllerAgentId: 'agent_ctrl',
            controllerAgentName: '总控',
            autoWake: false,
            createTopic,
            appDataRoot,
        });
        const n1 = await projectStore.addInternalNode({
            workspacePath: wsPath, workId: work.id, name: '风格规范', agentId: 'agent_style', agentName: '主美', createTopic, appDataRoot,
        });
        const n2 = await projectStore.addInternalNode({
            workspacePath: wsPath, workId: work.id, name: '场景搭建', agentId: 'agent_scene', agentName: '地编', createTopic, appDataRoot,
        });

        const submitted = [];
        const events = [];
        const runner = createNodeRunner({
            getTopicAdmission: () => ({
                submit: async (req) => {
                    submitted.push(req);
                    return { success: true, queued: true };
                },
            }),
            interruptTopic: async () => ({ success: true }),
            emitEvent: (ev) => events.push(ev),
            appDataRoot,
        });
        runner.syncWork(n2.state);

        // 1. N2 结束本轮，正文附带向 N1 提问的 BLUEPRINT_SEND_NOTE
        await runner.onTurnPersisted(
            { itemType: 'agent', itemId: n2.node.agentId, topicId: n2.node.topicId },
            {
                id: 'msg_n2_ask',
                role: 'assistant',
                content: [
                    '地面材质需要对齐光线基准，先给风格节点递一张纸条。',
                    '<<<[BLUEPRINT_SEND_NOTE]>>>',
                    '{"toNodeId":"N1","content":"地编材质粗糙度范围建议是多少？","wantReply":true}',
                    '<<<[END_BLUEPRINT_SEND_NOTE]>>>',
                ].join('\n'),
            }
        );

        const afterAsk = await projectStore.readWorkState(wsPath, work.id);
        assert.equal(afterAsk.notes.length, 1);
        const note = afterAsk.notes[0];
        assert.equal(note.fromNodeId, n2.node.id);
        assert.equal(note.toNodeId, n1.node.id);
        assert.equal(note.status, 'awaiting_reply');

        // N1 独立 Topic 应该收到 triggerPolicy='reply' 的纸条派发 + 控制话题收 1 条 N2 回执
        const noteDispatch = submitted.find((s) => s.scope.topicId === n1.node.topicId);
        assert.ok(noteDispatch);
        assert.equal(noteDispatch.triggerPolicy, 'reply');
        assert.match(noteDispatch.message.content, /地编材质粗糙度范围建议是多少/);

        // 2. N1 回复完毕：回执应写回 N2 的独立 Topic（默认 triggerPolicy='none'）且状态变为 replied
        await runner.onTurnPersisted(
            { itemType: 'agent', itemId: n1.node.agentId, topicId: n1.node.topicId },
            {
                id: 'msg_n1_ans',
                role: 'assistant',
                content: [
                    '建议控制在 0.65 - 0.85 之间。',
                    '<<<[BLUEPRINT_REPLY_NOTE]>>>',
                    JSON.stringify({ noteId: note.id, reply: '地面粗糙度统一 0.65~0.85。' }),
                    '<<<[END_BLUEPRINT_REPLY_NOTE]>>>',
                ].join('\n'),
            }
        );

        const afterAns = await projectStore.readWorkState(wsPath, work.id);
        assert.equal(afterAns.notes[0].status, 'replied');
        assert.equal(afterAns.notes[0].replyContent, '地面粗糙度统一 0.65~0.85。');

        const replyDeliveries = submitted.filter((s) => s.scope.topicId === n2.node.topicId);
        assert.equal(replyDeliveries.length, 1);
        assert.equal(replyDeliveries[0].triggerPolicy, 'none');
        assert.match(replyDeliveries[0].message.content, /地面粗糙度统一 0\.65~0\.85/);

        // 3. 验证“一张只回一次”：N1 再次结束新的一轮不应重复回执同一张纸条
        await runner.onTurnPersisted(
            { itemType: 'agent', itemId: n1.node.agentId, topicId: n1.node.topicId },
            { id: 'msg_n1_next', role: 'assistant', content: '继续处理其他风格规范。' }
        );
        const replyDeliveriesAfter = submitted.filter((s) => s.scope.topicId === n2.node.topicId);
        assert.equal(replyDeliveriesAfter.length, 1);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S1.5 收件箱与关键制品审批门：AskUser+关键制品自动入箱，审批放行前拦截下游启动，放行与回复写回 [用户回了]', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-gate-flow-'));
    try {
        const wsPath = path.join(baseDir, 'ws-gate');
        const appDataRoot = path.join(baseDir, 'AppData');
        await fs.mkdir(path.join(wsPath, 'art'), { recursive: true });
        await fs.writeFile(path.join(wsPath, 'art', 'style-contract.json'), '{"style":"anime"}', 'utf8');

        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
            topic: { id: `topic_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_g', alias: '审批门测试', path: wsPath, enabled: true },
            name: '美术管线',
            controllerAgentId: 'agent_ctrl',
            autoWake: false,
            createTopic,
            appDataRoot,
        });
        const n1 = await projectStore.addInternalNode({
            workspacePath: wsPath, workId: work.id, name: '美术风格契约', agentId: 'agent_art', createTopic, appDataRoot,
        });
        const n2 = await projectStore.addInternalNode({
            workspacePath: wsPath, workId: work.id, name: '角色模型', agentId: 'agent_model', createTopic, appDataRoot,
        });

        const submitted = [];
        const events = [];
        const runner = createNodeRunner({
            getTopicAdmission: () => ({
                submit: async (req) => {
                    submitted.push(req);
                    return { success: true, queued: true };
                },
            }),
            interruptTopic: async () => ({ success: true }),
            emitEvent: (ev) => events.push(ev),
            appDataRoot,
        });
        runner.syncWork(n2.state);

        // 1. N1 发布关键制品 style-contract（草案待批）且附带 AskUser 提问 -> 自动生成 2 条收件箱待办
        await runner.onTurnPersisted(
            { itemType: 'agent', itemId: n1.node.agentId, topicId: n1.node.topicId },
            {
                id: 'msg_n1_deliver',
                role: 'assistant',
                content: [
                    '风格规范初稿完成，同时需确认角色配色饱和度偏好。',
                    '<<<[BLUEPRINT_PUBLISH_ARTIFACT]>>>',
                    '{"id":"style_contract","kind":"style-contract","name":"美术风格契约","path":"art/style-contract.json","summary":"低饱和国风赛璐璐"}',
                    '<<<[END_BLUEPRINT_PUBLISH_ARTIFACT]>>>',
                    '<<<[BLUEPRINT_ASK_USER]>>>',
                    '{"title":"主色调饱和度拍板","question":"偏高饱和明快还是低饱和水墨？","options":["高饱和明快","低饱和水墨"]}',
                    '<<<[END_BLUEPRINT_ASK_USER]>>>',
                ].join('\n'),
            }
        );

        let curState = await projectStore.readWorkState(wsPath, work.id);
        assert.equal(curState.inbox.length, 2);
        const approvalItem = curState.inbox.find((i) => i.kind === 'artifact_approval');
        const questionItem = curState.inbox.find((i) => i.kind === 'question');
        assert.ok(approvalItem);
        assert.ok(questionItem);

        // 绑定 style_contract 为 N2 输入依赖
        const bound = await projectStore.setNodeInputArtifacts({
            workspacePath: wsPath, workId: work.id, nodeId: n2.node.id, inputArtifactIds: ['style_contract'], appDataRoot,
        });
        runner.syncWork(bound.state);

        // 2. N2 在审批门放行前尝试启动 -> 应被严格拦截！
        await assert.rejects(
            () => runner.startNode({ workspacePath: wsPath, workId: work.id, nodeId: n2.node.id, promptText: '开始建模' }),
            /审批门拦截/
        );

        // 3. N1 自身有未答复提问时直接空指令点开始 -> 被提问门拦截；用户答复收件箱 -> 写回 [用户回了] 且唤醒 N1
        await assert.rejects(
            () => runner.startNode({ workspacePath: wsPath, workId: work.id, nodeId: n1.node.id, promptText: '' }),
            /收件箱拦截/
        );
        const ansRes = await runner.answerInboxItem({
            workspacePath: wsPath,
            workId: work.id,
            inboxId: questionItem.id,
            decision: 'answered',
            replyText: '选低饱和水墨风。',
            wakeNode: true,
        });
        assert.equal(ansRes.item.status, 'answered');
        const n1Msgs = submitted.filter((s) => s.scope.topicId === n1.node.topicId);
        assert.equal(n1Msgs.length, 1);
        assert.match(n1Msgs[0].message.content, /\[用户回了\]/);
        assert.match(n1Msgs[0].message.content, /低饱和水墨风/);
        assert.equal(n1Msgs[0].triggerPolicy, 'reply');

        // 4. 审批放行关键制品 -> 状态变为 approved，写入 [用户回了] 通知，下游 N2 立即解锁可正常启动！
        const apRes = await runner.answerInboxItem({
            workspacePath: wsPath,
            workId: work.id,
            inboxId: approvalItem.id,
            decision: 'approved',
            replyText: '准予放行',
        });
        assert.equal(apRes.artifact.status, 'approved');

        const startedN2 = await runner.startNode({ workspacePath: wsPath, workId: work.id, nodeId: n2.node.id, promptText: '按风格契约建主角' });
        assert.equal(startedN2.node.status, 'running');
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S1.6 上游发布新版本制品自动传播过期并幂等通知受影响下游 Topic 与控制话题，下游完成回合后核销过期标记', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-stale-runner-'));
    try {
        const wsPath = path.join(baseDir, 'ws-stale');
        const appDataRoot = path.join(baseDir, 'AppData');
        await fs.mkdir(path.join(wsPath, 'art'), { recursive: true });
        await fs.writeFile(path.join(wsPath, 'art', 'style.json'), '{"tone":"cold"}', 'utf8');
        await fs.writeFile(path.join(wsPath, 'art', 'model.json'), '{"rig":"humanoid"}', 'utf8');

        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
            topic: { id: `topic_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_s', alias: '版本传播', path: wsPath, enabled: true },
            name: '美宣管线',
            controllerAgentId: 'agent_ctrl',
            controllerAgentName: '总控',
            autoWake: false,
            createTopic,
            appDataRoot,
        });
        const n1 = await projectStore.addInternalNode({
            workspacePath: wsPath, workId: work.id, name: '美术风格', agentId: 'agent_art', agentName: '主美', createTopic, appDataRoot,
        });
        const n2 = await projectStore.addInternalNode({
            workspacePath: wsPath, workId: work.id, name: '角色建模', agentId: 'agent_model', agentName: '建模师', createTopic, appDataRoot,
        });

        await projectStore.upsertArtifact({
            workspacePath: wsPath, workId: work.id, ownerNodeId: n1.node.id,
            id: 'art_style', kind: 'style-contract', name: '风格契约', path: 'art/style.json', status: 'approved', appDataRoot,
        });
        await projectStore.upsertArtifact({
            workspacePath: wsPath, workId: work.id, ownerNodeId: n2.node.id,
            id: 'art_model', kind: 'model-manifest', name: '角色清单', path: 'art/model.json', status: 'approved', appDataRoot,
        });
        const bound = await projectStore.setNodeInputArtifacts({
            workspacePath: wsPath, workId: work.id, nodeId: n2.node.id, inputArtifactIds: ['art_style'], appDataRoot,
        });

        const submitted = [];
        const events = [];
        const runner = createNodeRunner({
            getTopicAdmission: () => ({
                submit: async (req) => {
                    submitted.push(req);
                    return { success: true, queued: true };
                },
            }),
            interruptTopic: async () => ({ success: true }),
            emitEvent: (ev) => events.push(ev),
            appDataRoot,
        });
        runner.syncWork(bound.state);

        // 1. N1 更新风格文件并发布 v2 声明块 -> 应自动标过期 N2 及其制品，并向 N2 Topic 与 N0 控制话题投递通知
        await fs.writeFile(path.join(wsPath, 'art', 'style.json'), '{"tone":"warm"}', 'utf8');
        await runner.onTurnPersisted(
            { itemType: 'agent', itemId: n1.node.agentId, topicId: n1.node.topicId },
            {
                id: 'msg_style_v2',
                role: 'assistant',
                content: [
                    '风格基调调整为暖色调，已更新 style.json。',
                    '<<<[BLUEPRINT_PUBLISH_ARTIFACT]>>>',
                    '{"id":"art_style","kind":"style-contract","name":"风格契约","path":"art/style.json","summary":"暖色调 v2"}',
                    '<<<[END_BLUEPRINT_PUBLISH_ARTIFACT]>>>',
                ].join('\n'),
            }
        );

        const afterProp = await projectStore.readWorkState(wsPath, work.id);
        const n2After = afterProp.nodes.find((n) => n.id === n2.node.id);
        const modelArtAfter = afterProp.artifacts.find((a) => a.id === 'art_model');
        assert.equal(n2After.staleReasons.length, 1);
        assert.equal(n2After.staleReasons[0].toVersion, 2);
        assert.equal(modelArtAfter.status, 'stale');

        const n2Notices = submitted.filter((s) => s.scope.topicId === n2.node.topicId);
        assert.equal(n2Notices.length, 1);
        assert.equal(n2Notices[0].triggerPolicy, 'none');
        assert.match(n2Notices[0].message.content, /\[蓝图上游版本变更通知\]/);
        assert.match(n2Notices[0].message.content, /v1 → v2/);

        const ctrlStaleNotices = submitted.filter(
            (s) => s.scope.topicId === work.controlTopic.topicId && /\[蓝图版本传播\]/.test(s.message.content)
        );
        assert.equal(ctrlStaleNotices.length, 1);
        assert.equal(ctrlStaleNotices[0].message.name, '蓝图协同 · Blueprint');
        assert.equal(ctrlStaleNotices[0].message.avatarUrl, BLUEPRINT_SYSTEM_AVATAR_URL);
        assert.ok(events.some((e) => e.type === 'stale-propagated'));

        // 2. 下游 N2 完成新回合重跑后，自动核销其过期标记（staleReasons 清空，输入版本同步至 v2）
        await runner.onTurnPersisted(
            { itemType: 'agent', itemId: n2.node.agentId, topicId: n2.node.topicId },
            { id: 'msg_model_rerun', role: 'assistant', content: '已按风格契约 v2 重调材质并输出完成。' }
        );
        const finalState = await projectStore.readWorkState(wsPath, work.id);
        const n2Final = finalState.nodes.find((n) => n.id === n2.node.id);
        assert.equal(n2Final.staleReasons.length, 0);
        assert.equal(n2Final.inputArtifactVersions.art_style, 2);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S1.7 解析 N0 总控 BLUEPRINT_PROPOSE_NODES 分工方案（支持 Agent 名解析、确认建节点不开工）', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-propose-runner-'));
    try {
        const wsPath = path.join(baseDir, 'ws-prop-runner');
        const appDataRoot = path.join(baseDir, 'AppData');
        await fs.mkdir(wsPath, { recursive: true });
        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
            topic: { id: `topic_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_pr', alias: '总控拆解', path: wsPath, enabled: true },
            name: '农庄小游戏',
            controllerAgentId: 'agent_ctrl',
            controllerAgentName: '总控策划',
            autoWake: false,
            createTopic,
            appDataRoot,
        });

        const submitted = [];
        const events = [];
        const runner = createNodeRunner({
            getTopicAdmission: () => ({
                submit: async (req) => {
                    submitted.push(req);
                    return { success: true, queued: true };
                },
            }),
            interruptTopic: async () => ({ success: true }),
            listAgents: async () => [
                { id: 'agent_ctrl', name: '总控策划' },
                { id: 'agent_art_real', name: '主美' },
                { id: 'agent_model_real', name: '建模师' },
            ],
            emitEvent: (ev) => events.push(ev),
            appDataRoot,
        });
        runner.syncWork(work);

        // N0 总控终稿输出 BLUEPRINT_PROPOSE_NODES
        await runner.onTurnPersisted(
            { itemType: 'agent', itemId: 'agent_ctrl', topicId: work.controlTopic.topicId },
            {
                id: 'msg_n0_prop',
                role: 'assistant',
                content: [
                    '已为您拆解前两阶段节点分工：',
                    '<<<[BLUEPRINT_PROPOSE_NODES]>>>',
                    '{"title":"美术与模型拆解","summary":"风格先行，模型紧随","nodes":[{"key":"s1","name":"美术风格设定","description":"定下色板与比例","agentName":"主美"},{"key":"m1","name":"角色3D模型","description":"按风格建主角","agentName":"建模师","parentRef":"s1"}]}',
                    '<<<[END_BLUEPRINT_PROPOSE_NODES]>>>',
                ].join('\n'),
            }
        );

        const afterProp = await projectStore.readWorkState(wsPath, work.id);
        assert.equal(afterProp.proposals.length, 1);
        const prop = afterProp.proposals[0];
        assert.equal(prop.status, 'pending');
        assert.equal(prop.items[0].agentId, 'agent_art_real');
        assert.equal(prop.items[1].agentId, 'agent_model_real');
        assert.equal(afterProp.nodes.length, 1); // 仅提方案，未自动建节点
        const ev = events.find((e) => e.type === 'turn-persisted');
        assert.equal(ev.createdProposals.length, 1);

        // 用户确认建节点：新建 N1/N2，保持 idle 不自动开工（submitted 无任何开工消息）
        const applied = await projectStore.applyNodeProposal({
            workspacePath: wsPath,
            workId: work.id,
            proposalId: prop.id,
            createTopic,
            appDataRoot,
        });
        assert.equal(applied.createdNodes.length, 2);
        assert.equal(applied.createdNodes[0].agentId, 'agent_art_real');
        assert.equal(applied.createdNodes[0].status, 'idle');
        assert.equal(applied.createdNodes[1].parentId, applied.createdNodes[0].id);
        assert.equal(submitted.length, 0);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S2.2 外部 agy 节点闭环：Topic 仅记账、stream-json 解析、session 续聊、制品登记与 pauseNode 取消', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-s22-runner-'));
    const wsPath = path.join(baseDir, 'ws');
    const appData = path.join(baseDir, 'appdata');
    await fs.mkdir(path.join(wsPath, 'art'), { recursive: true });
    await fs.writeFile(path.join(wsPath, 'art', 'ext-style.md'), '# ext style\n', 'utf8');

    const { createExternalRunner } = require('../modules/blueprint/externalRunner.js');
    const fakeScript = path.join(baseDir, 'fake-agy.cjs');
    const captureLog = path.join(baseDir, 'invocations.jsonl');
    await fs.writeFile(fakeScript, `
const fs = require('fs');
const argv = process.argv.slice(2);
const printArg = argv.find((a) => a.startsWith('--print=')) || '';
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ argv, prompt: printArg.slice('--print='.length) }) + '\\n', 'utf8');
if (printArg.includes('--slow-sleep')) {
    console.log(JSON.stringify({ event: 'init', conversation_id: 'agy_sess_slow' }));
    setTimeout(() => process.exit(0), 10000);
} else {
    const isTurn2 = argv.includes('--resume');
    console.log(JSON.stringify({ event: 'init', conversation_id: 'agy_sess_42' }));
    console.log(JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: 'agy_sess_42', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_file' },
    }));
    console.log(JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: 'agy_sess_42', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_file' },
    }));
    console.log(JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: 'agy_sess_42', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: '流式设计片段' },
    }));
    console.log(JSON.stringify({
        event: 'result',
        result: {
            conversation_id: 'agy_sess_42',
            status: 'SUCCESS',
            response: isTurn2
                ? '第二轮续聊完成'
                : '已完成外部规范输出\\n<<<[BLUEPRINT_PUBLISH_ARTIFACT]>>>\\n{"kind":"style-contract","name":"外部规范","path":"art/ext-style.md","summary":"agy 生成"}\\n<<<[END_BLUEPRINT_PUBLISH_ARTIFACT]>>>',
            usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 },
        },
    }));
}
`, 'utf8');

    const submitted = [];
    const topicHistories = new Map();
    const emitted = [];
    const waitForEvent = (predicate, timeoutMs = 8000) => new Promise((resolve, reject) => {
        const already = emitted.find(predicate);
        if (already) return resolve(already);
        let check = null;
        const timer = setTimeout(() => {
            if (check) clearInterval(check);
            reject(new Error('等待事件超时'));
        }, timeoutMs);
        check = setInterval(() => {
            const found = emitted.find(predicate);
            if (found) {
                clearInterval(check);
                clearTimeout(timer);
                resolve(found);
            }
        }, 20);
    });

    const createTopic = async ({ agentId, topicName }) => {
        const id = `topic_${Math.random().toString(36).slice(2, 10)}`;
        topicHistories.set(id, []);
        return { success: true, scope: { itemId: agentId, topicId: id }, topic: { id, name: topicName } };
    };

    const runner = createNodeRunner({
        getTopicAdmission: () => ({
            submit: async (payload) => {
                submitted.push(payload);
                return { success: true, accepted: true };
            },
        }),
        getHistoryQueue: () => ({
            read: async (scope) => [...(topicHistories.get(scope.topicId) || [])],
            mutate: async (scope, transform) => {
                const current = topicHistories.get(scope.topicId) || [];
                const next = await transform([...current]);
                topicHistories.set(scope.topicId, next);
                return next;
            },
        }),
        interruptTopic: async () => ({ success: true }),
        appDataRoot: appData,
        agyCommand: process.execPath,
        externalRunnerFactory: (opts) => {
            const real = createExternalRunner(opts);
            return {
                ...real,
                submitJob: (jobOpts) => real.submitJob({
                    ...jobOpts,
                    command: process.execPath,
                    args: [fakeScript, ...(jobOpts.args || [])],
                }),
            };
        },
        emitEvent: (ev) => emitted.push(ev),
    });

    try {
        const work = await projectStore.createWork({
            workspace: { id: 'ws1', alias: 'ArtWS', path: wsPath },
            name: 'AGY测试',
            controllerAgentId: 'agent_ctrl',
            controllerAgentName: '总控',
            createTopic,
            appDataRoot: appData,
        });
        const { node: extNode } = await projectStore.addExternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '风格规范',
            description: '用 agy 产出风格文件',
            adapter: 'agy',
            mode: 'write',
            effort: 'high',
            createTopic,
            appDataRoot: appData,
        });

        await runner.startNode({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: extNode.id,
            promptText: '生成风格契约文件',
        });

        const turn1Ev = await waitForEvent((e) => e.type === 'turn-persisted' && e.nodeId === extNode.id);
        assert.equal(turn1Ev.publishedArtifacts.length, 1);
        assert.equal(turn1Ev.publishedArtifacts[0].path, 'art/ext-style.md');

        const extStreamEvents = emitted.filter((e) => e.type === 'stream-event' && e.nodeId === extNode.id);
        assert.equal(extStreamEvents[0]?.payload?.type, 'start');
        assert.equal(extStreamEvents[0]?.payload?.agentName, 'AGY');
        const streamedText = extStreamEvents
            .filter((e) => e.payload?.type === 'data')
            .map((e) => e.payload?.chunk?.choices?.[0]?.delta?.content || '')
            .join('');
        assert.equal((streamedText.match(/write_file/g) || []).length, 1);
        assert.match(streamedText, /流式设计片段/);
        assert.equal(extStreamEvents[extStreamEvents.length - 1]?.payload?.type, 'end');

        // 外部节点绝不经 topicAdmission.submit 提交消息（防止 VCP admission 对 role=user 强制触发主线 Agent）；记录只落 historyQueue
        const accidentalAdmissionForExt = submitted.filter((s) => s.scope?.topicId === extNode.topicId);
        assert.equal(accidentalAdmissionForExt.length, 0);

        const extHistory = topicHistories.get(extNode.topicId) || [];
        assert.equal(extHistory.length, 2);
        assert.equal(extHistory[0].role, 'user');
        assert.equal(extHistory[1].role, 'assistant');
        assert.equal(extHistory[1].name, 'AGY');
        assert.equal(extHistory[1].avatarUrl, EXTERNAL_AGY_AVATAR_URL);
        assert.match(extHistory[1].content, /已完成外部规范输出/);

        // 控制话题收到回执
        const ctrlReceipt = submitted.find((s) => s.scope?.topicId === work.controlTopic.topicId);
        assert.ok(ctrlReceipt);
        assert.match(ctrlReceipt.message.content, /风格规范/);
        assert.match(ctrlReceipt.message.name, /N\d+\s+风格规范\s+·\s+AGY/);
        assert.equal(ctrlReceipt.message._metadata?.sourceKind, 'node-receipt');
        assert.equal(ctrlReceipt.message.avatarUrl, EXTERNAL_AGY_AVATAR_URL);

        // 第二轮应自动带上 --resume agy_sess_42
        const evOffset = emitted.length;
        await runner.startNode({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: extNode.id,
            promptText: '补充细节',
        });
        const turn2Ev = await waitForEvent(
            (e, idx = emitted.indexOf(e)) => idx >= evOffset && e.type === 'turn-persisted' && e.nodeId === extNode.id
        );
        // style-contract 属关键制品，turn1 已入收件箱待审批 → 节点保持 waiting
        assert.equal(turn2Ev.status, 'waiting');

        const invLines = (await fs.readFile(captureLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
        assert.equal(invLines.length, 2);
        assert.ok(invLines[0].argv.includes('--mode'));
        assert.equal(invLines[0].argv[invLines[0].argv.indexOf('--mode') + 1], 'auto');
        assert.ok(invLines[0].argv.some((a) => a.startsWith('--print=')));
        assert.ok(!invLines[0].argv.includes('--resume'));
        assert.ok(invLines[1].argv.includes('--resume'));
        assert.equal(invLines[1].argv[invLines[1].argv.indexOf('--resume') + 1], 'agy_sess_42');

        // 测试取消运行中的外部节点
        const { node: slowNode } = await projectStore.addExternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '慢任务',
            adapter: 'agy',
            mode: 'analyze',
            createTopic,
            appDataRoot: appData,
        });
        await runner.startNode({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: slowNode.id,
            promptText: '--slow-sleep',
        });
        await waitForEvent((e) => e.type === 'node-status' && e.nodeId === slowNode.id && e.status === 'running');
        const paused = await runner.pauseNode({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: slowNode.id,
        });
        assert.equal(paused.node.status, 'idle');
        assert.equal(paused.node.external.lastJobStatus, 'canceled');
    } finally {
        runner.clear();
        await new Promise((r) => setTimeout(r, 120));
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('N14 回执最小化：buildTurnEventDigest 只列结构化关键事件，空事件不回执', () => {
    const lines = buildTurnEventDigest({
        publishedArtifacts: [{ name: '美术风格契约', version: 2, path: 'art/style.json', status: 'draft' }],
        createdInboxItems: [{ title: '灯光色调选型', id: 'inbox_1' }],
        createdProposals: [{ title: '扩展方案', items: [{}, {}] }],
    });
    assert.equal(lines.length, 3);
    assert.match(lines[0], /已登记制品：美术风格契约 v2（art\/style\.json，draft）/);
    assert.match(lines[1], /收件箱待办：灯光色调选型（inbox_1）/);
    assert.match(lines[2], /分工方案：扩展方案（2 个建议节点，待确认）/);
    assert.deepEqual(buildTurnEventDigest({}), []);
});

test('N14 结项回执只回关键结果（摘要截断 + 定稿制品），收件箱状态编辑通过同样补发', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-n14-done-'));
    try {
        const { wsPath, state, node } = await createSampleWork(baseDir, { autoWake: false });
        await fs.mkdir(path.join(wsPath, 'art'), { recursive: true });
        await fs.writeFile(path.join(wsPath, 'art', 'style.json'), '{"ok":true}', 'utf8');

        const submitted = [];
        const runner = createNodeRunner({
            getTopicAdmission: () => ({
                submit: async (req) => { submitted.push(req); return { success: true }; },
            }),
            interruptTopic: async () => ({ success: true }),
        });
        runner.syncWork(state);

        await projectStore.upsertArtifact({
            workspacePath: wsPath,
            workId: state.id,
            ownerNodeId: node.id,
            kind: 'spec',
            name: '美术风格契约',
            path: 'art/style.json',
            summary: '关键结果',
        });

        const longSummary = `结论：${'关键结论'.repeat(120)}`;
        await runner.completeNode({ workspacePath: wsPath, workId: state.id, nodeId: node.id, summary: longSummary });

        const doneMsg = submitted.find((s) => s.scope.topicId === state.controlTopic.topicId && /节点已完成/.test(s.message.content));
        assert.ok(doneMsg, '结项回执应写入控制话题');
        assert.match(doneMsg.message.content, /结项回执：\n结论：/);
        assert.match(doneMsg.message.content, /定稿制品：\n- \[approved\] 美术风格契约（`art\/style\.json`）/);
        assert.ok(doneMsg.message.content.length < 600, '结项摘要应截断（COMPLETION_SUMMARY_MAX=400）');

        // 收件箱状态编辑路径（N7）：completion_review 置 approved 同样补发结项回执
        const reviewItem = await projectStore.createInboxItem({
            workspacePath: wsPath,
            workId: state.id,
            kind: 'completion_review',
            nodeId: node.id,
            title: '验收完成：讨论玩法',
            prompt: '关键结果已交付',
            options: ['通过并标记完成', '打回继续修改'],
        });
        await projectStore.updateNodeState({
            workspacePath: wsPath,
            workId: state.id,
            nodeId: node.id,
            patch: { status: 'waiting' },
        });
        const before = submitted.length;
        const upd = await runner.updateInboxItemStatus({
            workspacePath: wsPath,
            workId: state.id,
            inboxId: reviewItem.item.id,
            status: 'approved',
        });
        assert.equal(upd.node.status, 'done');
        const statusDoneMsg = submitted.slice(before).find((s) => /节点已完成/.test(s.message?.content || ''));
        assert.ok(statusDoneMsg, '状态编辑通过路径也应补发结项回执');
        assert.match(statusDoneMsg.message.content, /关键结果已交付/);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S2.3 nodeRunner 自动区分文档节点与编码节点，派发前准备 worktree + V 工程并支持合并与清理', async () => {
    const { execFile } = require('node:child_process');
    const gitRun = (cwd, args) => new Promise((resolve, reject) => {
        execFile('git', args, { cwd, windowsHide: true, encoding: 'utf8' }, (err, stdout = '', stderr = '') => {
            if (err) reject(new Error(stderr || err.message));
            else resolve(String(stdout).trim());
        });
    });

    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-s23-runner-'));
    try {
        const wsPath = path.join(baseDir, 'ws-repo');
        const appDataRoot = path.join(baseDir, 'AppData');
        await fs.mkdir(wsPath, { recursive: true });
        await gitRun(wsPath, ['init']);
        await fs.writeFile(path.join(wsPath, 'package.json'), '{"name":"fight-game"}\n', 'utf8');
        await gitRun(wsPath, ['add', '.']);
        await gitRun(wsPath, ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'init']);

        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_s23_${++seq}` },
            topic: { id: `topic_s23_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_s23', alias: '格斗仓库', path: wsPath, enabled: true },
            name: '格斗开发',
            goal: '完成战斗模块编码',
            controllerAgentId: 'agent_ctrl',
            controllerAgentName: '总控',
            autoWake: false,
            createTopic,
            appDataRoot,
        });
        const { node: docNode } = await projectStore.addInternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '故事与世界观',
            description: '撰写角色背景故事',
            agentId: 'agent_doc',
            agentName: '文案',
            createTopic,
            appDataRoot,
        });
        const { state, node: codeNode } = await projectStore.addInternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '核心战斗模块编码',
            description: '编写 src/battle.js 引擎代码',
            agentId: 'agent_coder',
            agentName: '主程',
            createTopic,
            appDataRoot,
        });

        const forgeCalls = [];
        const forgeService = {
            ensureRuntime() {},
            async processToolCall(args) {
                forgeCalls.push(args);
                if (args.command === 'CreateProject') {
                    return { details: { project: { id: 'pf_runner_1', root: wsPath } } };
                }
                if (args.command === 'GetProject') {
                    return { details: { project: { id: args.projectId } } };
                }
                return { details: { ok: true } };
            },
        };
        const submitted = [];
        const events = [];
        const runner = createNodeRunner({
            getTopicAdmission: () => ({
                submit: async (req) => {
                    submitted.push(req);
                    return { success: true, entryId: `e_${submitted.length}` };
                },
            }),
            emitEvent: (ev) => events.push(ev),
            forgeService,
            getWorkspaceService: () => ({}),
        });
        runner.syncWork(state);

        // 1. 文档节点派发：不创建 worktree 与 V 工程
        const docStarted = await runner.startNode({ workspacePath: wsPath, workId: work.id, nodeId: docNode.id });
        assert.equal(docStarted.node.worktreePath, null);
        assert.equal(docStarted.node.forgeProjectId, null);
        assert.equal(forgeCalls.length, 0);

        // 2. 编码节点派发：自动创建独立 worktree + branch + V 工程
        const codeStarted = await runner.startNode({ workspacePath: wsPath, workId: work.id, nodeId: codeNode.id });
        assert.ok(codeStarted.node.worktreePath);
        assert.equal(codeStarted.node.isolation.status, 'ready');
        assert.match(codeStarted.node.isolation.branch, /^bp\//);
        assert.equal(codeStarted.node.forgeProjectId, 'pf_runner_1');
        assert.ok(events.some((e) => e.type === 'node-isolation-updated' && e.nodeId === codeNode.id && e.isolation?.status === 'ready'));

        // 在独立 worktree 内产出代码文件
        const wtFile = path.join(codeStarted.node.worktreePath, 'src', 'battle.js');
        await fs.mkdir(path.dirname(wtFile), { recursive: true });
        await fs.writeFile(wtFile, 'export const combo = 3;\n', 'utf8');

        const isoStatus = await runner.getIsolationStatus({ workspacePath: wsPath, workId: work.id, nodeId: codeNode.id });
        assert.equal(isoStatus.exists, true);
        assert.equal(isoStatus.hasChanges, true);

        // 合并回主工作区并清理
        const merged = await runner.mergeIsolation({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: codeNode.id,
            removeAfterMerge: true,
        });
        assert.equal(merged.merge.merged, true);
        assert.equal(merged.node.isolation.status, 'merged');
        assert.equal(merged.node.worktreePath, null);
        assert.equal(await fs.readFile(path.join(wsPath, 'src', 'battle.js'), 'utf8'), 'export const combo = 3;\n');

        // 手动再准备一次隔离并调用 cleanupIsolation
        const rePrepared = await runner.prepareNodeIsolation({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: docNode.id,
            mode: 'isolated',
        });
        assert.ok(rePrepared.node.worktreePath);
        assert.equal(rePrepared.node.isolation.mode, 'isolated');
        const cleaned = await runner.cleanupIsolation({ workspacePath: wsPath, workId: work.id, nodeId: docNode.id, deleteBranch: true });
        assert.equal(cleaned.removed, true);
        assert.equal(cleaned.node.worktreePath, null);
        assert.equal(cleaned.node.isolation.status, 'none');
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});
