import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const snapshotManager = require('../modules/blueprint/snapshotManager.js');
const projectStore = require('../modules/blueprint/projectStore.js');

test('M3 snapshotManager：独立裸仓 snapshots.git 捕获、列表与 diff，完全不污染用户主 .git', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-m3-snap-'));
    try {
        // 初始化用户自己的 git 仓库
        execFileSync('git', ['init', '-b', 'main'], { cwd: baseDir, windowsHide: true });
        execFileSync('git', ['config', 'user.name', 'User'], { cwd: baseDir, windowsHide: true });
        execFileSync('git', ['config', 'user.email', 'user@example.com'], { cwd: baseDir, windowsHide: true });
        await fs.writeFile(path.join(baseDir, 'README.md'), 'hello\n', 'utf8');
        execFileSync('git', ['add', 'README.md'], { cwd: baseDir, windowsHide: true });
        execFileSync('git', ['commit', '-m', 'user init'], { cwd: baseDir, windowsHide: true });
        const userHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: baseDir, windowsHide: true }).toString().trim();

        // 第一次快照
        const snap1 = await snapshotManager.captureSnapshot({ workspacePath: baseDir, label: 'turn-1-start' });
        assert.equal(snap1.created, true);
        assert.ok(snap1.commit);

        // 无变更重复快照应跳过
        const snapNoop = await snapshotManager.captureSnapshot({ workspacePath: baseDir, label: 'noop' });
        assert.equal(snapNoop.created, false);

        // 修改文件后再次快照
        await fs.writeFile(path.join(baseDir, 'src.txt'), 'v2 content\n', 'utf8');
        const snap2 = await snapshotManager.captureSnapshot({ workspacePath: baseDir, label: 'turn-1-end' });
        assert.equal(snap2.created, true);
        assert.notEqual(snap2.commit, snap1.commit);

        const list = await snapshotManager.listSnapshots({ workspacePath: baseDir, limit: 10 });
        assert.equal(list.length, 2);
        assert.equal(list[0].label, 'turn-1-end');
        assert.equal(list[1].label, 'turn-1-start');

        const diffText = await snapshotManager.diffSnapshot({ workspacePath: baseDir, commit: snap2.commit });
        assert.match(diffText, /src\.txt/);

        // 确认用户主仓库 HEAD 未被触碰
        const userHeadAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: baseDir, windowsHide: true }).toString().trim();
        assert.equal(userHeadAfter, userHeadBefore);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('M3 节点多版本叠（createNodeVersion / switchNodeVersion）与上下文 Fork（buildInheritedContextMessages）', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-m3-ver-'));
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
            workspace: { id: 'ws_m3', alias: 'M3测试', path: wsPath, enabled: true },
            name: 'M3版本测试',
            controllerAgentId: 'agent_ctrl',
            createTopic,
            appDataRoot: appData,
        });
        const { node } = await projectStore.addInternalNode({
            workspacePath: wsPath,
            workId: work.id,
            name: '架构节点',
            agentId: 'agent_arch',
            createTopic,
            appDataRoot: appData,
        });
        const v1Topic = node.topicId;
        assert.equal(node.topicVersions.length, 1);

        const v2Res = await projectStore.createNodeVersion({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: node.id,
            label: '方案B',
            createTopic,
            appDataRoot: appData,
        });
        assert.equal(v2Res.version, 2);
        assert.notEqual(v2Res.topicId, v1Topic);
        assert.equal(v2Res.node.topicVersions.length, 2);

        const backV1 = await projectStore.switchNodeVersion({
            workspacePath: wsPath,
            workId: work.id,
            nodeId: node.id,
            version: 1,
            appDataRoot: appData,
        });
        assert.equal(backV1.topicId, v1Topic);
        assert.equal(backV1.node.topicId, v1Topic);

        const forked = projectStore.buildInheritedContextMessages(node, [
            { role: 'user', content: '请设计模块接口' },
            { role: 'assistant', content: '接口定义如下：...' },
        ]);
        assert.equal(forked.length, 3);
        assert.match(forked[0].content, /蓝图上下文继承/);
        assert.equal(forked[2].role, 'assistant');
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});
