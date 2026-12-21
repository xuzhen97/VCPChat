// 蓝图工作台 S0.3 单测（概念对齐版）：
// 复用 VCPChat 工作区、同一工作区支持多次蓝图工作（.blueprint/works/<workId>/state.json）、绑定总控 Agent 控制话题。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const projectStore = require('../modules/blueprint/projectStore.js');
const { resolveEnabledWorkspace } = require('../modules/blueprint/index.js');

test('同一 VCPChat 工作区可发起多次独立蓝图工作，互不覆盖并可列出', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-ws-'));
    const wsPath = path.join(baseDir, 'game-repo');
    const appDataRoot = path.join(baseDir, 'AppData');
    await fs.mkdir(wsPath, { recursive: true });

    try {
        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_ctrl_${++seq}` },
            topic: { id: `topic_ctrl_${seq}`, name: opts.topicName },
        });
        const workspace = { id: 'ws_1', alias: '游戏仓库', path: wsPath, enabled: true };

        const w1 = await projectStore.createWork({
            workspace,
            name: '新手村美术管线',
            goal: '完成风格契约、模型与场景整合',
            controllerAgentId: 'agent_director',
            controllerAgentName: '主控策划',
            createTopic,
            appDataRoot,
        });
        const w2 = await projectStore.createWork({
            workspace,
            name: '战斗 UI 改版',
            controllerAgentId: 'agent_director',
            controllerAgentName: '主控策划',
            createTopic,
            appDataRoot,
        });

        assert.notEqual(w1.id, w2.id);
        assert.equal(w1.schemaVersion, 2);
        assert.equal(w1.workspace.id, 'ws_1');
        assert.equal(w1.workspace.alias, '游戏仓库');
        assert.equal(w1.controlTopic.topicId, 'topic_ctrl_1');
        assert.equal(w2.controlTopic.topicId, 'topic_ctrl_2');
        assert.deepEqual(w1.forgeProjectIds, []);

        const inWs = await projectStore.listWorksInWorkspace(wsPath);
        assert.equal(inWs.length, 2);
        assert.ok(inWs.some((item) => item.id === w1.id && item.name === '新手村美术管线'));
        assert.ok(inWs.some((item) => item.id === w2.id && item.name === '战斗 UI 改版'));

        const recent = await projectStore.listRecentWorks(appDataRoot);
        assert.equal(recent.length, 2);
        assert.equal(recent[0].exists, true);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('openWork 与 updateControlTopic 支持读取、开关 autoWake 与重绑控制话题', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-open-'));
    const wsPath = path.join(baseDir, 'ws-a');
    const appDataRoot = path.join(baseDir, 'AppData');
    await fs.mkdir(wsPath, { recursive: true });

    try {
        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_ctrl_${++seq}` },
            topic: { id: `topic_ctrl_${seq}`, name: opts.topicName },
        });
        const workspace = { id: 'ws_a', alias: '工程A', path: wsPath, enabled: true };

        const created = await projectStore.createWork({
            workspace,
            name: '一次重构',
            controllerAgentId: 'agent_1',
            controllerAgentName: '一号总控',
            createTopic,
            appDataRoot,
        });

        const opened = await projectStore.openWork({ workspacePath: wsPath, workId: created.id, appDataRoot });
        assert.equal(opened.name, '一次重构');
        assert.equal(opened.controlTopic.topicId, 'topic_ctrl_1');

        const toggled = await projectStore.updateControlTopic({
            workspacePath: wsPath,
            workId: created.id,
            autoWake: true,
            appDataRoot,
        });
        assert.equal(toggled.controlTopic.autoWake, true);

        const rebound = await projectStore.updateControlTopic({
            workspacePath: wsPath,
            workId: created.id,
            controllerAgentId: 'agent_2',
            controllerAgentName: '二号总控',
            createTopic,
            appDataRoot,
        });
        assert.equal(rebound.controlTopic.agentId, 'agent_2');
        assert.equal(rebound.controlTopic.topicId, 'topic_ctrl_2');
        assert.equal(rebound.controlTopic.autoWake, true);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('resolveEnabledWorkspace 只放行已启用的 VCPChat 工作区', () => {
    const service = {
        list: () => [
            { id: 'ws_on', alias: '启用区', path: 'D:/a', enabled: true },
            { id: 'ws_off', alias: '停用区', path: 'D:/b', enabled: false },
        ],
    };
    assert.equal(resolveEnabledWorkspace(service, 'ws_on').alias, '启用区');
    assert.throws(() => resolveEnabledWorkspace(service, 'ws_off'), /未启用/);
    assert.throws(() => resolveEnabledWorkspace(service, 'ws_missing'), /未找到/);
});

test('addInternalNode 为节点创建独立 Topic 并记录可选 V 工程 ID，readNodeHistory 只读提取历史', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-node-'));
    const wsPath = path.join(baseDir, 'art-repo');
    const appDataRoot = path.join(baseDir, 'AppData');
    await fs.mkdir(wsPath, { recursive: true });

    try {
        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
            topic: { id: `topic_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_art', alias: '美术仓', path: wsPath, enabled: true },
            name: '角色制作',
            controllerAgentId: 'agent_ctrl',
            controllerAgentName: '总控',
            createTopic,
            appDataRoot,
        });

        const { state, node } = await projectStore.addInternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '美术风格契约',
            description: '产出 style-contract.json',
            agentId: 'agent_art',
            agentName: '美术主美',
            forgeProjectId: 'pf_proj_01',
            createTopic,
            appDataRoot,
        });

        assert.equal(node.kind, 'internal');
        assert.equal(node.code, 'N1');
        assert.equal(node.parentId, 'node_root');
        assert.equal(node.status, 'idle');
        assert.equal(node.agentId, 'agent_art');
        assert.equal(node.topicId, 'topic_2');
        assert.equal(node.forgeProjectId, 'pf_proj_01');
        assert.equal(state.nodes.length, 2);
        assert.equal(state.nodes[0].code, 'N0');
        assert.equal(state.nodes[0].role, 'root');
        assert.deepEqual(state.forgeProjectIds, ['pf_proj_01']);

        // 只读读取节点对应的 VCPChat 话题历史（含纯文本与多模态数组）
        const historyQueue = {
            read: async (scope) => {
                assert.deepEqual(scope, { itemType: 'agent', itemId: 'agent_art', topicId: 'topic_2' });
                return [
                    {
                        id: 'm1',
                        role: 'user',
                        content: '请产出风格契约',
                        timestamp: 1000,
                        attachments: [{ type: 'image/png', src: 'file:///C:/ref.png', name: 'ref.png' }],
                    },
                    {
                        id: 'm2',
                        role: 'assistant',
                        name: '美术主美',
                        content: [{ type: 'text', text: '已完成 style-contract.json' }, { type: 'image_url' }],
                        assistantSegments: [{ content: '已完成 style-contract.json' }],
                        timestamp: 2000,
                        finishReason: 'completed',
                    },
                ];
            },
        };
        const historyRes = await projectStore.readNodeHistory({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: node.id,
            historyQueue,
        });
        assert.equal(historyRes.messages.length, 2);
        assert.equal(historyRes.messages[0].content, '请产出风格契约');
        assert.equal(historyRes.messages[0].attachments?.[0]?.src, 'file:///C:/ref.png');
        assert.equal(historyRes.messages[1].content, '已完成 style-contract.json\n[图片]');
        assert.equal(historyRes.messages[1].assistantSegments?.length, 1);

        await assert.rejects(
            () => projectStore.readNodeHistory({ workspacePath: wsPath, workId: work.id, nodeId: 'node_missing', historyQueue }),
            /未找到节点/
        );

        // S1.2: 多层子树（N0 -> N1 -> N2）、移动防成环与删除连带子树
        const childRes = await projectStore.addInternalNode({
            workspacePath: wsPath,
            workId: work.id,
            parentId: node.id,
            name: '模型资产',
            agentId: 'agent_model',
            agentName: '建模师',
            createTopic,
            appDataRoot,
        });
        assert.equal(childRes.node.code, 'N2');
        assert.equal(childRes.node.parentId, node.id);

        await assert.rejects(
            () => projectStore.moveNode({ workspacePath: wsPath, workId: work.id, nodeId: node.id, newParentId: childRes.node.id }),
            /不能将节点移动到自身或其子节点下面/
        );
        await assert.rejects(
            () => projectStore.deleteNodeSubtree({ workspacePath: wsPath, workId: work.id, nodeId: 'node_root' }),
            /不可删除/
        );

        const delRes = await projectStore.deleteNodeSubtree({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: node.id,
            appDataRoot,
        });
        assert.equal(delRes.removedIds.length, 2);
        assert.equal(delRes.state.nodes.length, 1);
        assert.equal(delRes.state.nodes[0].code, 'N0');

        const updatedSettings = await projectStore.updateWorkSettings({
            workspacePath: wsPath,
            workId: work.id,
            maxConcurrentNodes: 5,
            appDataRoot,
        });
        assert.equal(updatedSettings.settings.maxConcurrentNodes, 5);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S1.3 制品登记表：路径安全越权拦截、SHA-256 计算、内容变更版本递增与输入依赖绑定', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-artifacts-'));
    try {
        const wsPath = path.join(baseDir, 'ws-art');
        const appDataRoot = path.join(baseDir, 'AppData');
        await fs.mkdir(path.join(wsPath, 'art'), { recursive: true });
        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
            topic: { id: `topic_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_art', alias: '游戏美术', path: wsPath, enabled: true },
            name: '新手村管线',
            controllerAgentId: 'agent_ctrl',
            createTopic,
            appDataRoot,
        });
        const artNodeRes = await projectStore.addInternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '美术风格契约',
            agentId: 'agent_art',
            createTopic,
            appDataRoot,
        });
        const modelNodeRes = await projectStore.addInternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '角色建模',
            agentId: 'agent_model',
            createTopic,
            appDataRoot,
        });

        // 1. 越权路径（工作区外）必须被拒绝
        await assert.rejects(
            () => projectStore.upsertArtifact({
                workspacePath: wsPath,
                workId: work.id,
                ownerNodeId: artNodeRes.node.id,
                name: '越权文件',
                path: '../outside.json',
                appDataRoot,
            }),
            /工作区/
        );

        // 2. 尚未落盘的文件先登记为 pending/v1
        const pub1 = await projectStore.upsertArtifact({
            workspacePath: wsPath,
            workId: work.id,
            ownerNodeId: artNodeRes.node.id,
            id: 'style_contract',
            kind: 'style-contract',
            name: '美术风格契约',
            path: 'art/style-contract.json',
            summary: '主色调与比例规范',
            appDataRoot,
        });
        assert.equal(pub1.artifact.version, 1);
        assert.equal(pub1.artifact.fileExists, false);
        assert.equal(pub1.artifact.hash, '');
        assert.equal(pub1.artifact.status, 'draft');

        // 3. 文件实际写入工作区并再次发布：自动计算 SHA-256 且版本升为 v2
        const styleFile = path.join(wsPath, 'art', 'style-contract.json');
        await fs.writeFile(styleFile, JSON.stringify({ palette: 'cel-shaded', unit: 'meter' }), 'utf8');
        const pub2 = await projectStore.upsertArtifact({
            workspacePath: wsPath,
            workId: work.id,
            ownerNodeId: artNodeRes.node.id,
            id: 'style_contract',
            kind: 'style-contract',
            name: '美术风格契约',
            path: './art\\style-contract.json',
            summary: '主色调与比例规范 v2',
            appDataRoot,
        });
        assert.equal(pub2.artifact.version, 2);
        assert.equal(pub2.artifact.fileExists, true);
        assert.equal(pub2.artifact.hash.length, 64);
        assert.equal(pub2.artifact.path, 'art/style-contract.json');

        // 4. 文件内容更新再发布：哈希变化并自动升为 v3
        await fs.writeFile(styleFile, JSON.stringify({ palette: 'cel-shaded-v2', unit: 'meter' }), 'utf8');
        const pub3 = await projectStore.upsertArtifact({
            workspacePath: wsPath,
            workId: work.id,
            ownerNodeId: artNodeRes.node.id,
            id: 'style_contract',
            path: 'art/style-contract.json',
            appDataRoot,
        });
        assert.equal(pub3.artifact.version, 3);
        assert.notEqual(pub3.artifact.hash, pub2.artifact.hash);

        // 5. 绑定下游节点输入依赖与状态更新（严禁自产自消）
        await assert.rejects(
            () => projectStore.setNodeInputArtifacts({
                workspacePath: wsPath,
                workId: work.id,
                nodeId: artNodeRes.node.id,
                inputArtifactIds: ['style_contract'],
                appDataRoot,
            }),
            /自身产出的制品/
        );
        const bound = await projectStore.setNodeInputArtifacts({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: modelNodeRes.node.id,
            inputArtifactIds: ['style_contract'],
            appDataRoot,
        });
        assert.deepEqual(bound.node.inputArtifactIds, ['style_contract']);
        assert.deepEqual(bound.state.artifacts[0].consumerNodeIds, [modelNodeRes.node.id]);

        const approved = await projectStore.updateArtifactStatus({
            workspacePath: wsPath,
            workId: work.id,
            artifactId: 'style_contract',
            status: 'approved',
            appDataRoot,
        });
        assert.equal(approved.artifact.status, 'approved');

        const removed = await projectStore.removeArtifact({
            workspacePath: wsPath,
            workId: work.id,
            artifactId: 'style_contract',
            appDataRoot,
        });
        assert.equal(removed.state.artifacts.length, 0);
        const updatedModelNode = removed.state.nodes.find((n) => n.id === modelNodeRes.node.id);
        assert.deepEqual(updatedModelNode.inputArtifactIds, []);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S1.4 纸条台账：校验 2000 字上限、禁自发自收、按 code 解析节点并持久化更新', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-notes-store-'));
    try {
        const wsPath = path.join(baseDir, 'ws-notes');
        const appDataRoot = path.join(baseDir, 'AppData');
        await fs.mkdir(wsPath, { recursive: true });
        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
            topic: { id: `topic_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_n', alias: '纸条测试', path: wsPath, enabled: true },
            name: '美术协同',
            controllerAgentId: 'agent_ctrl',
            createTopic,
            appDataRoot,
        });
        const n1 = await projectStore.addInternalNode({
            workspacePath: wsPath, workId: work.id, name: '风格规范', agentId: 'agent_art', createTopic, appDataRoot,
        });
        const n2 = await projectStore.addInternalNode({
            workspacePath: wsPath, workId: work.id, name: '角色模型', agentId: 'agent_model', createTopic, appDataRoot,
        });

        await assert.rejects(
            () => projectStore.createNote({
                workspacePath: wsPath, workId: work.id, fromNodeId: n1.node.id, toNodeId: 'N1', content: '自言自语', appDataRoot,
            }),
            /不能给自己发送纸条/
        );
        await assert.rejects(
            () => projectStore.createNote({
                workspacePath: wsPath, workId: work.id, fromNodeId: n1.node.id, toNodeId: n2.node.id, content: 'x'.repeat(2001), appDataRoot,
            }),
            /2000/
        );

        const created = await projectStore.createNote({
            workspacePath: wsPath,
            workId: work.id,
            fromNodeId: 'N2',
            toNodeId: 'n1',
            content: '请问角色身高比例单位是米还是厘米？',
            wantReply: true,
            appDataRoot,
        });
        assert.equal(created.note.fromNodeId, n2.node.id);
        assert.equal(created.note.toNodeId, n1.node.id);
        assert.equal(created.note.status, 'pending');

        const updated = await projectStore.updateNote({
            workspacePath: wsPath,
            workId: work.id,
            noteId: created.note.id,
            patch: { status: 'replied', replyContent: '统一采用米制，角色基准身高 1.72m。', repliedAt: Date.now() },
            appDataRoot,
        });
        assert.equal(updated.note.status, 'replied');
        assert.match(updated.note.replyContent, /1\.72m/);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S1.5 收件箱与审批门：关键制品待审批去重入箱、下游门禁阻断检查、放行后自动解锁', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-inbox-store-'));
    try {
        const wsPath = path.join(baseDir, 'ws-inbox');
        const appDataRoot = path.join(baseDir, 'AppData');
        await fs.mkdir(wsPath, { recursive: true });
        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
            topic: { id: `topic_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_i', alias: '审批流', path: wsPath, enabled: true },
            name: '美宣管线',
            controllerAgentId: 'agent_ctrl',
            createTopic,
            appDataRoot,
        });
        const n1 = await projectStore.addInternalNode({
            workspacePath: wsPath, workId: work.id, name: '美术风格契约', agentId: 'agent_art', createTopic, appDataRoot,
        });
        const n2 = await projectStore.addInternalNode({
            workspacePath: wsPath, workId: work.id, name: '角色建模', agentId: 'agent_model', createTopic, appDataRoot,
        });

        const pub = await projectStore.upsertArtifact({
            workspacePath: wsPath,
            workId: work.id,
            ownerNodeId: n1.node.id,
            id: 'style_contract',
            kind: 'style-contract',
            name: '风格规范',
            path: 'art/style-contract.json',
            appDataRoot,
        });
        assert.equal(pub.artifact.requiresApproval, true);
        await projectStore.setNodeInputArtifacts({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: n2.node.id,
            inputArtifactIds: ['style_contract'],
            appDataRoot,
        });

        // 连续两次提交同一关键制品的待审批项应自动去重复用
        const ap1 = await projectStore.createInboxItem({
            workspacePath: wsPath, workId: work.id, kind: 'artifact_approval', nodeId: n1.node.id, artifactId: 'style_contract', title: '审批风格 v1', appDataRoot,
        });
        const ap2 = await projectStore.createInboxItem({
            workspacePath: wsPath, workId: work.id, kind: 'artifact_approval', nodeId: n1.node.id, artifactId: 'style_contract', title: '审批风格 v1.1', appDataRoot,
        });
        assert.equal(ap2.state.inbox.length, 1);
        assert.equal(ap2.item.id, ap1.item.id);
        assert.equal(ap2.item.title, '审批风格 v1.1');

        const blockedGate = projectStore.checkNodeApprovalGates(ap2.state, ap2.state.nodes.find((n) => n.id === n2.node.id));
        assert.equal(blockedGate.blocked, true);
        assert.equal(blockedGate.artifactGates.length, 1);

        // 放行通过：制品自动变为 approved，下游审批门解除
        const approved = await projectStore.resolveInboxItem({
            workspacePath: wsPath,
            workId: work.id,
            inboxId: ap1.item.id,
            decision: 'approved',
            replyText: '赛璐璐风格确认，可以按此推进',
            appDataRoot,
        });
        assert.equal(approved.item.status, 'approved');
        assert.equal(approved.artifact.status, 'approved');
        const unblockedGate = projectStore.checkNodeApprovalGates(approved.state, approved.state.nodes.find((n) => n.id === n2.node.id));
        assert.equal(unblockedGate.blocked, false);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S1.6 依赖图与版本过期传播：上游升版触发 DAG 级联过期、buildDependencyGraph 与 ackNodeStale 核销', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-stale-dag-'));
    try {
        const wsPath = path.join(baseDir, 'ws-dag');
        const appDataRoot = path.join(baseDir, 'AppData');
        await fs.mkdir(path.join(wsPath, 'art'), { recursive: true });
        await fs.writeFile(path.join(wsPath, 'art', 'style.json'), '{"v":1}', 'utf8');
        await fs.writeFile(path.join(wsPath, 'art', 'model.json'), '{"poly":500}', 'utf8');
        await fs.writeFile(path.join(wsPath, 'art', 'scene.json'), '{"map":"village"}', 'utf8');

        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
            topic: { id: `topic_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_d', alias: '游戏美术DAG', path: wsPath, enabled: true },
            name: '美术管线DAG',
            controllerAgentId: 'agent_ctrl',
            createTopic,
            appDataRoot,
        });
        const nStyle = await projectStore.addInternalNode({ workspacePath: wsPath, workId: work.id, name: '美术风格', agentId: 'agent_art', createTopic, appDataRoot });
        const nModel = await projectStore.addInternalNode({ workspacePath: wsPath, workId: work.id, name: '角色建模', agentId: 'agent_model', createTopic, appDataRoot });
        const nScene = await projectStore.addInternalNode({ workspacePath: wsPath, workId: work.id, name: '场景搭建', agentId: 'agent_scene', createTopic, appDataRoot });

        // 1. 建立 风格 -> 模型 -> 场景 三级制品依赖链
        await projectStore.upsertArtifact({
            workspacePath: wsPath, workId: work.id, ownerNodeId: nStyle.node.id,
            id: 'art_style', kind: 'style-contract', name: '风格契约', path: 'art/style.json', status: 'approved', appDataRoot,
        });
        await projectStore.upsertArtifact({
            workspacePath: wsPath, workId: work.id, ownerNodeId: nModel.node.id,
            id: 'art_model', kind: 'model-manifest', name: '角色清单', path: 'art/model.json', status: 'approved', appDataRoot,
        });
        await projectStore.upsertArtifact({
            workspacePath: wsPath, workId: work.id, ownerNodeId: nScene.node.id,
            id: 'art_scene', kind: 'scene-manifest', name: '场景清单', path: 'art/scene.json', status: 'approved', appDataRoot,
        });
        await projectStore.setNodeInputArtifacts({
            workspacePath: wsPath, workId: work.id, nodeId: nModel.node.id, inputArtifactIds: ['art_style'], appDataRoot,
        });
        await projectStore.setNodeInputArtifacts({
            workspacePath: wsPath, workId: work.id, nodeId: nScene.node.id, inputArtifactIds: ['art_model'], appDataRoot,
        });

        // 2. 上游「风格契约」文件内容变更并重新发布 -> 升至 v2，状态回退 draft，且级联标过期 模型 与 场景
        await fs.writeFile(path.join(wsPath, 'art', 'style.json'), '{"v":2,"palette":"warm"}', 'utf8');
        const bumped = await projectStore.upsertArtifact({
            workspacePath: wsPath, workId: work.id, ownerNodeId: nStyle.node.id,
            id: 'art_style', kind: 'style-contract', name: '风格契约', path: 'art/style.json', appDataRoot,
        });
        assert.equal(bumped.versionBumped, true);
        assert.equal(bumped.artifact.version, 2);
        assert.equal(bumped.artifact.status, 'draft');
        assert.equal(bumped.propagation.affectedNodes.length, 2);
        assert.deepEqual(bumped.propagation.staledArtifactIds.sort(), ['art_model', 'art_scene']);

        const latest = bumped.state;
        const modelNode = latest.nodes.find((n) => n.id === nModel.node.id);
        const sceneNode = latest.nodes.find((n) => n.id === nScene.node.id);
        assert.equal(modelNode.staleReasons.length, 1);
        assert.equal(modelNode.staleReasons[0].fromVersion, 1);
        assert.equal(modelNode.staleReasons[0].toVersion, 2);
        assert.equal(modelNode.staleReasons[0].direct, true);
        assert.equal(sceneNode.staleReasons.length, 1);
        assert.equal(sceneNode.staleReasons[0].direct, false);

        const graph = projectStore.buildDependencyGraph(latest);
        assert.equal(graph.edges.length, 2);
        assert.equal(graph.staleNodes.length, 2);
        assert.equal(graph.staleArtifacts.length, 2);

        // 3. 核销角色建模节点过期状态后，其 staleReasons 清空且消费版本同步至 v2
        const acked = await projectStore.ackNodeStale({
            workspacePath: wsPath, workId: work.id, nodeId: nModel.node.id, appDataRoot,
        });
        assert.equal(acked.clearedCount, 1);
        assert.equal(acked.node.staleReasons.length, 0);
        assert.equal(acked.node.inputArtifactVersions.art_style, 2);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S1.7 分工方案工作流：createNodeProposal / applyNodeProposal（层级建节点不开工、防重复）/ dismissNodeProposal', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-prop-store-'));
    try {
        const wsPath = path.join(baseDir, 'ws-prop');
        const appDataRoot = path.join(baseDir, 'AppData');
        await fs.mkdir(wsPath, { recursive: true });
        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
            topic: { id: `topic_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_p', alias: '游戏流水线', path: wsPath, enabled: true },
            name: '新手村开发',
            controllerAgentId: 'agent_ctrl',
            controllerAgentName: '总控',
            createTopic,
            appDataRoot,
        });

        const propRes = await projectStore.createNodeProposal({
            workspacePath: wsPath,
            workId: work.id,
            sourceNodeId: 'node_root',
            title: '第一期三步分工',
            summary: '先定风格再并行模型与场景',
            items: [
                { key: 'style', name: '美术风格契约', description: '出 style.json', agentId: 'agent_art', agentName: '主美' },
                { key: 'model', name: '角色模型资产', description: '依风格做角色', parentRef: 'style', agentId: 'agent_model', agentName: '建模师' },
                { key: 'skipped', name: '暂缓音效包', description: '暂不勾选', agentId: 'agent_audio' },
            ],
            appDataRoot,
        });
        assert.equal(propRes.proposal.status, 'pending');
        assert.equal(propRes.proposal.items.length, 3);

        // 用户确认建前 2 个节点（不开工，均为 idle 状态）
        const applied = await projectStore.applyNodeProposal({
            workspacePath: wsPath,
            workId: work.id,
            proposalId: propRes.proposal.id,
            selectedKeys: ['style', 'model'],
            createTopic,
            appDataRoot,
        });
        assert.equal(applied.proposal.status, 'applied');
        assert.equal(applied.createdNodes.length, 2);
        assert.equal(applied.createdNodes[0].status, 'idle');
        assert.equal(applied.createdNodes[1].status, 'idle');
        assert.equal(applied.createdNodes[1].parentId, applied.createdNodes[0].id);

        // 防重复确认
        await assert.rejects(
            () => projectStore.applyNodeProposal({
                workspacePath: wsPath, workId: work.id, proposalId: propRes.proposal.id, createTopic, appDataRoot,
            }),
            /请勿重复创建/
        );

        // 另一份提案可被忽略
        const prop2 = await projectStore.createNodeProposal({
            workspacePath: wsPath,
            workId: work.id,
            sourceNodeId: 'node_root',
            title: '备选方案',
            items: [{ name: '测试节点' }],
            appDataRoot,
        });
        const dismissed = await projectStore.dismissNodeProposal({
            workspacePath: wsPath, workId: work.id, proposalId: prop2.proposal.id, appDataRoot,
        });
        assert.equal(dismissed.proposal.status, 'dismissed');
        assert.equal(dismissed.state.nodes.length, 3); // N0 + 2 个已建节点
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('工作区文件扫描与安全预览读取：过滤忽略目录、分类、文本摘要与防越权读取', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-wsfiles-'));
    const wsPath = path.join(baseDir, 'ws-art');
    await fs.mkdir(path.join(wsPath, 'docs'), { recursive: true });
    await fs.mkdir(path.join(wsPath, 'art'), { recursive: true });
    await fs.mkdir(path.join(wsPath, '.blueprint', 'works'), { recursive: true });
    await fs.mkdir(path.join(wsPath, 'node_modules', 'pkg'), { recursive: true });
    try {
        await fs.writeFile(path.join(wsPath, 'docs', '01-故事.md'), '# 第一章\n青禾村设定', 'utf8');
        await fs.writeFile(path.join(wsPath, 'art', 'hero.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
        await fs.writeFile(path.join(wsPath, '.blueprint', 'works', 'ignored.json'), '{}', 'utf8');
        await fs.writeFile(path.join(wsPath, 'node_modules', 'pkg', 'ignored.js'), 'x', 'utf8');

        const scan = await projectStore.listWorkspaceFiles({ workspacePath: wsPath });
        const rels = scan.files.map((f) => f.relPath).sort();
        assert.deepEqual(rels, ['art/hero.png', 'docs/01-故事.md']);
        const md = scan.files.find((f) => f.relPath === 'docs/01-故事.md');
        assert.equal(md.category, 'doc');
        assert.equal(md.ext, 'MD');
        assert.match(md.textPreview, /青禾村设定/);

        const png = scan.files.find((f) => f.relPath === 'art/hero.png');
        assert.equal(png.category, 'image');
        assert.equal(png.isImage, true);
        assert.match(png.fileUrl, /^file:\/\/.*\?v=\d+-\d+$/);

        const previewImg1 = await projectStore.readWorkspaceFilePreview({
            workspacePath: wsPath,
            relPath: 'art/hero.png',
        });
        await fs.writeFile(path.join(wsPath, 'art', 'hero.png'), Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]));
        const previewImg2 = await projectStore.readWorkspaceFilePreview({
            workspacePath: wsPath,
            relPath: 'art/hero.png',
        });
        assert.notEqual(previewImg1.fileUrl, previewImg2.fileUrl, '同路径图片覆盖后 fileUrl 应携带新版 mtime/size 防缓存');

        const preview = await projectStore.readWorkspaceFilePreview({
            workspacePath: wsPath,
            relPath: 'docs/01-故事.md',
            maxBytes: 6,
        });
        assert.equal(preview.truncated, true);
        assert.ok(preview.textContent.length > 0);

        await assert.rejects(
            () => projectStore.readWorkspaceFilePreview({ workspacePath: wsPath, relPath: '../escape.txt' }),
            /不能越出/
        );
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S2.2 addExternalNode 创建 [AGY] 话题绑定外部配置并支持运行态与增量合并', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-s22-store-'));
    const wsPath = path.join(baseDir, 'ws');
    const appData = path.join(baseDir, 'appdata');
    await fs.mkdir(wsPath, { recursive: true });
    try {
        const createdTopics = [];
        const createTopic = async ({ agentId, topicName }) => {
            const topicId = `topic_${createdTopics.length + 1}`;
            createdTopics.push({ agentId, topicName, topicId });
            return { success: true, scope: { itemId: agentId, topicId }, topic: { id: topicId, name: topicName } };
        };

        const work = await projectStore.createWork({
            workspace: { id: 'ws1', alias: 'Demo', path: wsPath },
            name: '外挂测试',
            controllerAgentId: 'agent_ctrl',
            controllerAgentName: '总控',
            createTopic,
            appDataRoot: appData,
        });

        const added = await projectStore.addExternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '代码梳理',
            description: '仅分析目录结构',
            adapter: 'agy',
            mode: 'patch',
            effort: 'high',
            model: 'gemini-3-pro',
            createTopic,
            appDataRoot: appData,
        });

        assert.equal(added.node.nodeType, 'external');
        assert.equal(added.node.kind, 'external');
        assert.equal(added.node.executor, 'agy');
        assert.equal(added.node.agentId, 'agent_ctrl');
        assert.match(added.node.topicTitle, /\[AGY\] 代码梳理/);
        assert.deepEqual(added.node.external, {
            adapter: 'agy',
            mode: 'patch',
            model: 'gemini-3-pro',
            effort: 'high',
            binPath: '',
            proxyUrl: '',
            sessionId: '',
            lastJobId: '',
            lastJobStatus: '',
        });

        const upd1 = await projectStore.updateNodeState({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: added.node.id,
            patch: { status: 'running', external: { lastJobId: 'job_1', lastJobStatus: 'queued' } },
        });
        assert.equal(upd1.node.status, 'running');
        assert.equal(upd1.node.external.mode, 'patch');
        assert.equal(upd1.node.external.lastJobId, 'job_1');

        const reloaded = await projectStore.readWorkState(wsPath, work.id);
        const found = reloaded.nodes.find((n) => n.id === added.node.id);
        assert.equal(found.nodeType, 'external');
        assert.equal(found.executor, 'agy');
        assert.equal(found.status, 'running');

        const defExt = await projectStore.addExternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '默认配置节点',
            createTopic,
            appDataRoot: appData,
        });
        assert.equal(defExt.node.external.effort, '');
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('N6 节点模型可编辑更换：updateNodeState 落盘 model 覆写与清空，外部节点同步 external.model', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-n6-model-'));
    const wsPath = path.join(baseDir, 'ws');
    const appData = path.join(baseDir, 'appdata');
    await fs.mkdir(wsPath, { recursive: true });
    try {
        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
            topic: { id: `topic_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_n6', alias: '模型测试', path: wsPath, enabled: true },
            name: '模型编辑',
            controllerAgentId: 'agent_ctrl',
            controllerAgentName: '总控',
            createTopic,
            appDataRoot: appData,
        });
        const { node: internalNode } = await projectStore.addInternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '内部节点',
            agentId: 'agent_a',
            model: 'deepseek-v4.1-flash-1214',
            createTopic,
            appDataRoot: appData,
        });
        assert.equal(internalNode.model, 'deepseek-v4.1-flash-1214');

        const switched = await projectStore.updateNodeState({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: internalNode.id,
            patch: { model: 'ark-code-latest' },
        });
        assert.equal(switched.node.model, 'ark-code-latest');
        let reloaded = await projectStore.readWorkState(wsPath, work.id);
        assert.equal(reloaded.nodes.find((n) => n.id === internalNode.id).model, 'ark-code-latest');

        const cleared = await projectStore.updateNodeState({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: internalNode.id,
            patch: { model: '' },
        });
        assert.equal(cleared.node.model, '');
        reloaded = await projectStore.readWorkState(wsPath, work.id);
        assert.equal(reloaded.nodes.find((n) => n.id === internalNode.id).model, '');

        const { node: extNode } = await projectStore.addExternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '外部节点',
            adapter: 'agy',
            model: 'gemini-3-pro',
            createTopic,
            appDataRoot: appData,
        });
        assert.equal(extNode.model, 'gemini-3-pro');
        assert.equal(extNode.external.model, 'gemini-3-pro');

        const extSwitched = await projectStore.updateNodeState({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: extNode.id,
            patch: { model: 'gemini-3-flash', external: { model: 'gemini-3-flash' } },
        });
        assert.equal(extSwitched.node.model, 'gemini-3-flash');
        assert.equal(extSwitched.node.external.model, 'gemini-3-flash');
        assert.equal(extSwitched.node.external.adapter, 'agy', '更换模型不应丢失外部适配器配置');

        const extCleared = await projectStore.updateNodeState({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: extNode.id,
            patch: { model: '', external: { model: '' } },
        });
        assert.equal(extCleared.node.model, '');
        assert.equal(extCleared.node.external.model, '');
        reloaded = await projectStore.readWorkState(wsPath, work.id);
        const extReloaded = reloaded.nodes.find((n) => n.id === extNode.id);
        assert.equal(extReloaded.model, '');
        assert.equal(extReloaded.external.model, '');
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('N5 5 态节点模型：旧状态静默迁移、hasPendingUserAction 与 completeNode/reopenNode 闭环', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-n5-state-'));
    const wsPath = path.join(baseDir, 'ws');
    const appData = path.join(baseDir, 'appdata');
    await fs.mkdir(wsPath, { recursive: true });
    try {
        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
            topic: { id: `topic_${seq}`, name: opts.topicName },
        });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_n5', alias: '状态测试', path: wsPath, enabled: true },
            name: '5态状态机',
            controllerAgentId: 'agent_ctrl',
            controllerAgentName: '总控',
            createTopic,
            appDataRoot: appData,
        });
        const { node: n1 } = await projectStore.addInternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '设计节点',
            agentId: 'agent_a',
            createTopic,
            appDataRoot: appData,
        });
        const { node: n2 } = await projectStore.addInternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '编码节点',
            agentId: 'agent_b',
            createTopic,
            appDataRoot: appData,
        });

        assert.equal(projectStore.normalizeNodeStatus('queued'), 'running');
        assert.equal(projectStore.normalizeNodeStatus('waiting_user'), 'waiting');
        assert.equal(projectStore.normalizeNodeStatus('waiting_reply', { hasPending: false }), 'idle');
        assert.equal(projectStore.normalizeNodeStatus('waiting_reply', { hasPending: true }), 'waiting');
        assert.equal(projectStore.normalizeNodeStatus('stopped'), 'idle');
        assert.equal(projectStore.normalizeNodeStatus('paused'), 'idle');
        assert.equal(projectStore.normalizeNodeStatus('blocked'), 'idle');

        // 旧状态写入磁盘再读出时自动归一
        const stateFile = path.join(wsPath, '.blueprint', 'works', work.id, 'state.json');
        const rawState = JSON.parse(await fs.readFile(stateFile, 'utf8'));
        rawState.nodes = rawState.nodes.map((n) => {
            if (n.id === n1.id) return { ...n, status: 'waiting_reply' };
            if (n.id === n2.id) return { ...n, status: 'stopped' };
            return n;
        });
        await fs.writeFile(stateFile, JSON.stringify(rawState, null, 2), 'utf8');
        const migrated = await projectStore.readWorkState(wsPath, work.id);
        assert.equal(migrated.nodes.find((n) => n.id === n1.id).status, 'idle');
        assert.equal(migrated.nodes.find((n) => n.id === n2.id).status, 'idle');

        // 登记草案制品并完成节点 → 自动升级为 approved 并写入结项回执
        await fs.mkdir(path.join(wsPath, 'docs'), { recursive: true });
        await fs.writeFile(path.join(wsPath, 'docs', 'spec.md'), '# Spec\n', 'utf8');
        await projectStore.upsertArtifact({
            workspacePath: wsPath,
            workId: work.id,
            ownerNodeId: n1.id,
            kind: 'spec',
            name: '设计稿',
            path: 'docs/spec.md',
            summary: '初版设计',
            appDataRoot: appData,
        });
        const doneRes = await projectStore.completeNode({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: n1.id,
            summary: '已完成核心设计文档',
            appDataRoot: appData,
        });
        assert.equal(doneRes.node.status, 'done');
        assert.equal(doneRes.node.completionSummary, '已完成核心设计文档');
        assert.ok(doneRes.node.completedAt > 0);
        assert.equal(doneRes.approvedArtifactIds.length, 1);
        assert.equal(doneRes.state.artifacts[0].status, 'approved');

        // 重开后回落 idle（如有未处理 inbox 则回落 waiting）
        const reopened = await projectStore.reopenNode({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: n1.id,
            appDataRoot: appData,
        });
        assert.equal(reopened.node.status, 'idle');
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});


test('N7 收件箱状态编辑：updateInboxItemStatus 支持状态切换并联动节点与制品状态', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-inbox-edit-'));
    const wsPath = path.join(baseDir, 'ws');
    const appData = path.join(baseDir, 'appdata');
    await fs.mkdir(wsPath, { recursive: true });
    await fs.mkdir(appData, { recursive: true });
    let seq = 0;
    const createTopic = async (opts) => ({ success: true, scope: { itemType: "agent", itemId: opts.agentId, topicId: `topic_${++seq}` }, topic: { id: `topic_${seq}`, name: opts.topicName } });

    try {
        const work = await projectStore.createWork({
            workspace: { id: 'ws_inbox', alias: '收件箱测试', path: wsPath, enabled: true },
            name: '收件箱状态编辑测试',
            controllerAgentId: 'agent_ctrl',
            createTopic,
            appDataRoot: appData,
        });
        const n1Res = await projectStore.addInternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '设计节点',
            agentId: 'agent_a',
            createTopic,
            appDataRoot: appData,
        });
        const n1 = n1Res.node;

        // 创建提问条目并置节点为 waiting
        const qRes = await projectStore.createInboxItem({
            workspacePath: wsPath,
            workId: work.id,
            kind: 'question',
            nodeId: n1.id,
            title: '请确认配色',
            prompt: '主色选冷色还是暖色？',
            appDataRoot: appData,
        });
        await projectStore.updateNodeState({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: n1.id,
            patch: { status: 'waiting' },
        });

        // 会话中已直接回复后，手动将收件箱状态编辑为 answered -> 节点应从 waiting 回落为 idle
        const answeredRes = await projectStore.updateInboxItemStatus({
            workspacePath: wsPath,
            workId: work.id,
            inboxId: qRes.item.id,
            status: 'answered',
            appDataRoot: appData,
        });
        assert.equal(answeredRes.item.status, 'answered');
        assert.ok(answeredRes.item.resolvedAt > 0);
        assert.equal(answeredRes.node.status, 'idle');

        // 也可手动改回 pending -> 节点联动回到 waiting
        const backPendingRes = await projectStore.updateInboxItemStatus({
            workspacePath: wsPath,
            workId: work.id,
            inboxId: qRes.item.id,
            status: 'pending',
            appDataRoot: appData,
        });
        assert.equal(backPendingRes.item.status, 'pending');
        assert.equal(backPendingRes.item.resolvedAt, null);
        assert.equal(backPendingRes.node.status, 'waiting');

        // 关键制品审批门：编辑为 approved 放行制品，编辑为 rejected 退回 draft
        const artRes = await projectStore.upsertArtifact({
            workspacePath: wsPath,
            workId: work.id,
            ownerNodeId: n1.id,
            kind: 'spec',
            name: '接口契约',
            path: 'docs/api.md',
            requiresApproval: true,
            appDataRoot: appData,
        });
        const apInbox = await projectStore.createInboxItem({
            workspacePath: wsPath,
            workId: work.id,
            kind: 'artifact_approval',
            nodeId: n1.id,
            artifactId: artRes.artifact.id,
            title: '审批接口契约',
            prompt: '请审批',
            appDataRoot: appData,
        });

        const appRes = await projectStore.updateInboxItemStatus({
            workspacePath: wsPath,
            workId: work.id,
            inboxId: apInbox.item.id,
            status: 'approved',
            appDataRoot: appData,
        });
        assert.equal(appRes.item.status, 'approved');
        assert.equal(appRes.artifact.status, 'approved');

        const rejRes = await projectStore.updateInboxItemStatus({
            workspacePath: wsPath,
            workId: work.id,
            inboxId: apInbox.item.id,
            status: 'rejected',
            appDataRoot: appData,
        });
        assert.equal(rejRes.item.status, 'rejected');
        assert.equal(rejRes.artifact.status, 'draft');
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('N9 节点契约附件：createWorkerNode 与 updateNodeState 规范化并持久化 descriptionAttachments', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-n9-contract-att-'));
    const wsPath = path.join(baseDir, 'ws');
    const appData = path.join(baseDir, 'appdata');
    await fs.mkdir(wsPath, { recursive: true });
    await fs.mkdir(appData, { recursive: true });
    let seq = 0;
    const createTopic = async (opts) => ({
        success: true,
        scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
        topic: { id: `topic_${seq}`, name: opts.topicName },
    });

    try {
        const work = await projectStore.createWork({
            workspace: { id: 'ws_n9', alias: 'N9测试', path: wsPath, enabled: true },
            name: 'N9契约附件测试',
            controllerAgentId: 'agent_ctrl',
            createTopic,
            appDataRoot: appData,
        });

        const { node } = await projectStore.addInternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: 'UI设计节点',
            description: '参考附图布局',
            descriptionAttachments: [
                { type: 'image/png', src: 'file:///C:/ref.png', name: 'ref.png', size: 2048 },
                { type: 'text/markdown', src: 'file:///C:/spec.md', name: 'spec.md', size: 512, isLiveReference: true },
            ],
            agentId: 'agent_ui',
            createTopic,
            appDataRoot: appData,
        });

        assert.equal(node.descriptionAttachments.length, 2);
        assert.equal(node.descriptionAttachments[0].name, 'ref.png');
        assert.equal(node.descriptionAttachments[1].isLiveReference, true);

        const updated = await projectStore.updateNodeState({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: node.id,
            patch: {
                description: '更新后的契约说明',
                descriptionAttachments: [
                    { type: 'image/jpeg', src: 'file:///C:/v2.jpg', name: 'v2.jpg', size: 1024 },
                ],
            },
        });
        assert.equal(updated.node.description, '更新后的契约说明');
        assert.equal(updated.node.descriptionAttachments.length, 1);
        assert.equal(updated.node.descriptionAttachments[0].name, 'v2.jpg');

        const reloaded = await projectStore.readWorkState(wsPath, work.id);
        const reloadedNode = reloaded.nodes.find((n) => n.id === node.id);
        assert.equal(reloadedNode.descriptionAttachments.length, 1);
        assert.equal(reloadedNode.descriptionAttachments[0].src, 'file:///C:/v2.jpg');
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('M1 数据层：extractBriefSummary、setNodePinColor、canvasDirection/autoInboxOnTurnEnd 与 updateNodeProposalItems', async () => {
    const brief = projectStore.extractBriefSummary('## 进展汇报\n<<<[BLUEPRINT_ASK_USER]>>>\n{"title":"x"}\n<<<[END_BLUEPRINT_ASK_USER]>>>\n已完成接口设计与验证，准备联调？', 80);
    assert.equal(brief, '进展汇报');
    const brief2 = projectStore.extractBriefSummary('```js\nconst a = 1;\n```\n- 第一步已完成。', 80);
    assert.equal(brief2, '第一步已完成。');

    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-m1-store-'));
    const wsPath = path.join(baseDir, 'ws');
    const appData = path.join(baseDir, 'appdata');
    await fs.mkdir(wsPath, { recursive: true });
    await fs.mkdir(appData, { recursive: true });
    let seq = 0;
    const createTopic = async (opts) => ({
        success: true,
        scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` },
        topic: { id: `topic_${seq}`, name: opts.topicName },
    });

    try {
        const work = await projectStore.createWork({
            workspace: { id: 'ws_m1', alias: 'M1测试', path: wsPath, enabled: true },
            name: 'M1测试工作',
            controllerAgentId: 'agent_ctrl',
            createTopic,
            appDataRoot: appData,
        });

        const settingsUpd = await projectStore.updateWorkSettings({
            workspacePath: wsPath,
            workId: work.id,
            canvasDirection: 'horizontal',
            autoInboxOnTurnEnd: true,
            appDataRoot: appData,
        });
        assert.equal(settingsUpd.settings.canvasDirection, 'horizontal');
        assert.equal(settingsUpd.settings.autoInboxOnTurnEnd, true);

        const pinRes = await projectStore.setNodePinColor({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: 'node_root',
            pinColor: 'cyan',
            appDataRoot: appData,
        });
        assert.equal(pinRes.node.pinColor, 'cyan');

        const propRes = await projectStore.createNodeProposal({
            workspacePath: wsPath,
            workId: work.id,
            sourceNodeId: 'node_root',
            title: '初版分工',
            items: [{ key: 'k1', name: '子任务A', description: '旧描述' }],
            appDataRoot: appData,
        });
        const edited = await projectStore.updateNodeProposalItems({
            workspacePath: wsPath,
            workId: work.id,
            proposalId: propRes.proposal.id,
            title: '修订版分工',
            items: [
                { key: 'k1', name: '子任务A-改', description: '新描述' },
                { key: 'k2', name: '子任务B', description: '新增项' },
            ],
            appDataRoot: appData,
        });
        assert.equal(edited.proposal.title, '修订版分工');
        assert.equal(edited.proposal.items.length, 2);
        assert.equal(edited.proposal.items[0].name, '子任务A-改');
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});
