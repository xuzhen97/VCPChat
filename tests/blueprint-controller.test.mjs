// BlueprintController 分布式工具插件单元测试（S3.2）
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const projectStore = require('../modules/blueprint/projectStore.js');
const { createNodeRunner, BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL } = require('../modules/blueprint/nodeRunner.js');
const { createPromptInjector } = require('../modules/blueprint/promptInjector.js');
const controllerService = require('../VCPDistributedServer/Plugin/BlueprintController/BlueprintControllerService.js');

const projectRoot = path.resolve(import.meta.dirname, '..');

function createHarness() {
    const histories = new Map();
    const historyKey = (scope) => `${scope.itemType}:${scope.itemId}:${scope.topicId}`;
    const historyQueue = {
        async read(scope) { return histories.get(historyKey(scope)) || []; },
        async mutate(scope, fn) {
            const k = historyKey(scope);
            const next = await fn([...(histories.get(k) || [])]);
            histories.set(k, Array.isArray(next) ? next : []);
            return histories.get(k);
        },
        async run(_scope, fn) { return fn(); },
    };
    let topicSeq = 0;
    const createTopic = async ({ agentId, topicName }) => {
        topicSeq += 1;
        const scope = { itemType: 'agent', itemId: agentId, topicId: `topic_ctrl_t_${topicSeq}` };
        histories.set(historyKey(scope), []);
        return { success: true, scope, topic: { id: scope.topicId, name: topicName } };
    };
    const submitted = [];
    const admission = {
        async submit(payload) {
            submitted.push(payload);
            const k = historyKey(payload.scope);
            const list = histories.get(k) || [];
            if (!list.some((m) => m && m.id === payload.message.id)) {
                list.push(payload.message);
            }
            histories.set(k, list);
            return { accepted: true, via: 'mock' };
        },
    };
    return { histories, historyKey, historyQueue, createTopic, admission, submitted };
}

test('BlueprintController manifest 符合 hybridservice/direct 契约且未初始化宿主持久安全降级', async () => {
    const manifestPath = path.join(projectRoot, 'VCPDistributedServer', 'Plugin', 'BlueprintController', 'plugin-manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    assert.equal(manifest.name, 'BlueprintController');
    assert.equal(manifest.pluginType, 'hybridservice');
    assert.equal(manifest.communication?.protocol, 'direct');
    const cmds = manifest.capabilities?.invocationCommands?.map((c) => c.command) || [];
    for (const expected of [
        'GetWorkStatus', 'ListNodes', 'GetArtifact', 'PublishArtifact',
        'SendNote', 'ReplyNote', 'AskUser', 'ProposeNodes',
    ]) {
        assert.ok(cmds.includes(expected), `manifest 缺少命令 ${expected}`);
    }

    const prevBridge = globalThis[BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL];
    delete globalThis[BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL];
    try {
        await controllerService.initialize({});
        const noCmd = await controllerService.processToolCall({});
        assert.equal(noCmd.status, 'error');
        const noHost = await controllerService.processToolCall({ command: 'GetWorkStatus' });
        assert.equal(noHost.status, 'error');
        assert.match(noHost.error, /尚未就绪/);
    } finally {
        if (prevBridge) globalThis[BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL] = prevBridge;
    }
});

test('S3.2 BlueprintController 全套工具闭环：查询/读取/发布/纸条/提问/方案及同轮协议块去重', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-ctrl-'));
    const wsDir = path.join(tmpBase, 'workspace');
    const appDataDir = path.join(tmpBase, 'appData');
    await fs.mkdir(path.join(wsDir, 'docs'), { recursive: true });
    await fs.mkdir(appDataDir, { recursive: true });
    await fs.writeFile(path.join(wsDir, 'docs', 'style.md'), '# 美术风格 v1\n冷青像素风', 'utf8');

    const harness = createHarness();
    const events = [];
    let activeRef = null;
    const runner = createNodeRunner({
        getTopicAdmission: () => harness.admission,
        getHistoryQueue: () => harness.historyQueue,
        appDataRoot: appDataDir,
        listAgents: async () => [
            { id: 'agent_nova', name: 'Nova' },
            { id: 'agent_art', name: '主美' },
        ],
        getActiveWorkRef: () => activeRef,
        emitEvent: (ev) => events.push(ev),
    });

    const prevBridge = globalThis[BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL];
    globalThis[BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL] = {
        isReady: () => true,
        executeToolCommand: (cmd, args, ctx) => runner.executeToolCommand(cmd, args, ctx),
    };
    await controllerService.initialize({});

    try {
        const work = await projectStore.createWork({
            workspace: { id: 'ws_ctrl', alias: 'CtrlWS', path: wsDir },
            name: '插件工具闭环',
            goal: '验证 BlueprintController',
            controllerAgentId: 'agent_nova',
            controllerAgentName: 'Nova',
            createTopic: harness.createTopic,
            appDataRoot: appDataDir,
        });
        activeRef = { workspacePath: wsDir, workId: work.id };
        const n1Res = await projectStore.addInternalNode({
            workspacePath: wsDir,
            workId: work.id,
            name: '风格规范节点',
            description: '制定风格契约',
            agentId: 'agent_art',
            agentName: '主美',
            createTopic: harness.createTopic,
            appDataRoot: appDataDir,
        });
        const n2Res = await projectStore.addInternalNode({
            workspacePath: wsDir,
            workId: work.id,
            name: '场景搭建节点',
            description: '搭建主场景',
            agentId: 'agent_scene',
            agentName: '场景师',
            parentId: n1Res.node.id,
            createTopic: harness.createTopic,
            appDataRoot: appDataDir,
        });
        runner.syncWork(n2Res.state);

        // promptInjector 同步注入 BlueprintController 使用引导
        const injector = createPromptInjector();
        injector.indexWork(n2Res.state);
        const injected = injector.handleRequestMessages(
            [{ role: 'system', content: '你是主美' }],
            { agentId: 'agent_art', topicId: n1Res.node.topicId }
        );
        assert.match(injected[0].content, /BlueprintController/);
        assert.match(injected[0].content, new RegExp(`work_id:\\s*"${work.id}"`));

        // 1. GetWorkStatus & ListNodes（通过 trusted vcpContext.topicId 自动识别 N1）
        const n1Ctx = { vcpContext: { agentId: 'agent_art', topicId: n1Res.node.topicId } };
        const statusRes = await controllerService.processToolCall({ command: 'GetWorkStatus' }, n1Ctx);
        assert.equal(statusRes.status, 'success');
        assert.equal(statusRes.callerNode.id, n1Res.node.id);
        assert.equal(statusRes.nodes.length, 3);

        const listRes = await controllerService.processToolCall({ command: 'ListNodes', work_id: work.id }, {});
        assert.equal(listRes.status, 'success');
        assert.equal(listRes.nodes.length, 3);

        // 2. PublishArtifact 越界路径当场返回 error（允许模型同轮修正），修正后成功登记并可 GetArtifact read_content
        const badPub = await controllerService.processToolCall({
            command: 'PublishArtifact',
            name: '越界文件',
            path: '../outside.md',
        }, n1Ctx);
        assert.equal(badPub.status, 'error');

        // 模拟 N1 正在进行一轮工具调用（onRequestStart 开启工具去重跟踪）
        const turnMsgId = 'msg_n1_turn_1';
        runner.onRequestStart(turnMsgId, { itemType: 'agent', agentId: 'agent_art', topicId: n1Res.node.topicId });

        const okPub = await controllerService.processToolCall({
            command: 'PublishArtifact',
            artifact_id: 'art_style_doc',
            kind: 'spec',
            name: '风格规范',
            path: 'docs/style.md',
            summary: '第一版冷青风格',
        }, n1Ctx);
        assert.equal(okPub.status, 'success');
        assert.equal(okPub.artifact.version, 1);

        // N2 绑定输入并测试 GetArtifact(read_content=true)
        const bound = await projectStore.setNodeInputArtifacts({
            workspacePath: wsDir,
            workId: work.id,
            nodeId: n2Res.node.id,
            artifactIds: ['art_style_doc'],
            appDataRoot: appDataDir,
        });
        runner.syncWork(bound.state);

        const gotArt = await controllerService.processToolCall({
            command: 'GetArtifact',
            artifact_id: 'art_style_doc',
            read_content: 'true',
        }, { vcpContext: { topicId: n2Res.node.topicId, agentId: 'agent_scene' } });
        assert.equal(gotArt.status, 'success');
        assert.match(gotArt.preview.textContent, /冷青像素风/);

        // 3. SendNote + ReplyNote（N1 -> N2 -> N1 回执）
        const sent = await controllerService.processToolCall({
            command: 'SendNote',
            to_node_id: 'N2',
            content: '请确认场景分辨率？',
            want_reply: 'true',
        }, n1Ctx);
        assert.equal(sent.status, 'success');
        assert.equal(sent.note.toNodeId, n2Res.node.id);
        assert.equal(sent.note.status, 'awaiting_reply');

        const rep = await controllerService.processToolCall({
            command: 'ReplyNote',
            note_id: sent.note.id,
            reply: '统一 1080p',
        }, { vcpContext: { topicId: n2Res.node.topicId, agentId: 'agent_scene' } });
        assert.equal(rep.status, 'success');
        assert.equal(rep.note.status, 'replied');
        const n1MsgsAfterReply = await harness.historyQueue.read({
            itemType: 'agent',
            itemId: 'agent_art',
            topicId: n1Res.node.topicId,
        });
        assert.ok(n1MsgsAfterReply.some((m) => String(m.content).includes('统一 1080p')));

        // 4. AskUser & ProposeNodes
        const askRes = await controllerService.processToolCall({
            command: 'AskUser',
            title: '灯光色调选型',
            question: '夜景更偏蓝还是偏紫？',
            options: '["冷蓝","幽紫"]',
        }, n1Ctx);
        assert.equal(askRes.status, 'success');

        const propRes = await controllerService.processToolCall({
            command: 'ProposeNodes',
            title: '扩展模块方案',
            summary: '拆分前端与音效',
            nodes: JSON.stringify([
                { name: '音效设计', description: '战斗 SFX', agentName: '主美', parentRef: 'N0' },
                { name: 'UI动效', description: '技能条动效', parentRef: 'N0' },
            ]),
        }, n1Ctx);
        assert.equal(propRes.status, 'success');
        assert.equal(propRes.proposal.nodeCount, 2);

        // 5. 同轮助手终稿如果又误带了重复 <<<[BLUEPRINT_*]>>> 文本块，onTurnPersisted 必须去重（不重复升版、不重复建项）
        const finalAssistantMsg = {
            id: turnMsgId,
            role: 'assistant',
            content: [
                '本轮已通过 BlueprintController 完成登记。',
                '<<<[BLUEPRINT_PUBLISH_ARTIFACT]>>>',
                JSON.stringify({ id: 'art_style_doc', kind: 'spec', name: '风格规范', path: 'docs/style.md', summary: '重复块应跳过' }),
                '<<<[END_BLUEPRINT_PUBLISH_ARTIFACT]>>>',
                '<<<[BLUEPRINT_ASK_USER]>>>',
                JSON.stringify({ title: '灯光色调选型', question: '夜景更偏蓝还是偏紫？', options: ['冷蓝', '幽紫'] }),
                '<<<[END_BLUEPRINT_ASK_USER]>>>',
                '<<<[BLUEPRINT_SEND_NOTE]>>>',
                JSON.stringify({ toNodeId: 'N2', content: '请确认场景分辨率？', wantReply: true }),
                '<<<[END_BLUEPRINT_SEND_NOTE]>>>',
                '<<<[BLUEPRINT_SEND_NOTE]>>>',
                JSON.stringify({ to_node_id: n2Res.node.id, content: '请确认场景分辨率？\n', wantReply: true }),
                '<<<[END_BLUEPRINT_SEND_NOTE]>>>',
                '<<<[BLUEPRINT_PROPOSE_NODES]>>>',
                JSON.stringify({ title: '扩展模块方案', summary: '重复方案', nodes: [{ name: '多余节点' }] }),
                '<<<[END_BLUEPRINT_PROPOSE_NODES]>>>',
            ].join('\n'),
        };
        await runner.onTurnPersisted({ itemType: 'agent', itemId: 'agent_art', topicId: n1Res.node.topicId }, finalAssistantMsg);

        const afterState = await projectStore.readWorkState(wsDir, work.id);
        assert.equal(afterState.artifacts.find((a) => a.id === 'art_style_doc')?.version, 1, '同轮重复文本块不应触发制品二次升版');
        assert.equal(afterState.inbox.filter((i) => i.title === '灯光色调选型').length, 1, '同轮重复 AskUser 不应重复入收件箱');
        assert.equal(afterState.notes.filter((n) => n.content === '请确认场景分辨率？').length, 1, '同轮重复 SendNote 不应重复派发');
        assert.equal(afterState.proposals.filter((p) => p.title === '扩展模块方案').length, 1, '同轮重复 ProposeNodes 不应重复生成');
        assert.equal(afterState.nodes.find((n) => n.id === n1Res.node.id)?.status, 'waiting', '有待处理 AskUser/ProposeNodes 时 N1 应进入 waiting');

        // 6. SubmitCompletion 交卷验收 → 用户通过结项 → N1 进入 done 且名下草案制品升级为 approved
        const submitRes = await controllerService.processToolCall({
            command: 'SubmitCompletion',
            title: '验收 N1 风格规范',
            summary: '风格规范与扩展方案均已准备完毕',
        }, n1Ctx);
        assert.equal(submitRes.status, 'success');
        assert.equal(submitRes.nodeStatus, 'waiting');

        const reviewItem = (await projectStore.readWorkState(wsDir, work.id)).inbox.find((i) => i.kind === 'completion_review');
        assert.ok(reviewItem, '应创建 completion_review 收件箱项');

        const approvedRes = await runner.answerInboxItem({
            workspacePath: wsDir,
            workId: work.id,
            inboxId: reviewItem.id,
            decision: 'approved',
            replyText: '验收通过',
        });
        const doneNode = approvedRes.state.nodes.find((n) => n.id === n1Res.node.id);
        assert.equal(doneNode.status, 'done');
        assert.equal(doneNode.completionSummary, '风格规范与扩展方案均已准备完毕');
        assert.equal(approvedRes.state.artifacts.find((a) => a.id === 'art_style_doc')?.status, 'approved');

        // 控制话题回执仍应总结工具阶段登记的制品、提问与最终结项通知
        const ctrlMsgs = await harness.historyQueue.read({
            itemType: 'agent',
            itemId: work.controlTopic.agentId,
            topicId: work.controlTopic.topicId,
        });
        assert.ok(ctrlMsgs.some((m) => String(m.content).includes('风格规范') && String(m.content).includes('灯光色调选型')));
        assert.ok(ctrlMsgs.some((m) => String(m.content).includes('节点已完成') && String(m.content).includes('风格规范与扩展方案均已准备完毕')));
    } finally {
        if (prevBridge === undefined) delete globalThis[BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL];
        else globalThis[BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL] = prevBridge;
        runner.clear();
        await fs.rm(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }).catch(() => {});
    }
});
