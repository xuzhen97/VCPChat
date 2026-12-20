// 蓝图工作台 S3.3 单测：detached 外部任务跨宿主重启恢复、recoverWorkState 结算幂等、单路 Flowlock 单例与挂接/清除。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const projectStore = require('../modules/blueprint/projectStore.js');
const { createNodeRunner } = require('../modules/blueprint/nodeRunner.js');
const { createExternalRunner, isProcessAlive } = require('../modules/blueprint/externalRunner.js');

const waitFor = async (predicate, timeoutMs = 8000, stepMs = 40) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const val = await predicate();
        if (val) return val;
        await new Promise((r) => setTimeout(r, stepMs));
    }
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
};

/** Windows 下子进程退出后句柄回收有延迟，rmdir 可能瞬态 EBUSY：带重试的清理。 */
const rmRetry = async (dir, attempts = 12) => {
    for (let i = 0; i < attempts; i += 1) {
        try {
            await fs.rm(dir, { recursive: true, force: true });
            return;
        } catch (error) {
            if (i === attempts - 1) throw error;
            await new Promise((r) => setTimeout(r, 100));
        }
    }
};

/** 伪造一份重启前遗留的外部任务磁盘台账（与 externalRunner.submitJob 写出的 meta 字段对齐）。 */
function buildDiskMeta(jobRoot, id, patch = {}) {
    const nowIso = new Date().toISOString();
    return {
        id,
        workId: '',
        nodeId: '',
        adapter: 'agy',
        mode: 'analyze',
        command: process.execPath,
        args: [],
        cwd: jobRoot,
        status: 'queued',
        pid: null,
        exitCode: null,
        signal: null,
        timedOut: false,
        canceled: false,
        error: '',
        outputPath: path.join(jobRoot, 'output', `${id}.txt`),
        logPath: path.join(jobRoot, 'logs', `${id}.log`),
        metaPath: path.join(jobRoot, 'meta', `${id}.json`),
        patchPath: path.join(jobRoot, 'patches', `${id}.patch`),
        createdAt: nowIso,
        startedAt: null,
        completedAt: null,
        updatedAt: nowIso,
        ...patch,
    };
}

const AGY_RESULT_LINES = (response) => [
    JSON.stringify({ event: 'init', conversation_id: 'agy_sess_recover' }),
    JSON.stringify({
        event: 'result',
        result: {
            conversation_id: 'agy_sess_recover',
            status: 'SUCCESS',
            response,
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
    }),
].join('\n');

test('S3.3 detachable 外部任务跨宿主重启：shutdown 不杀进程，新实例 reconcile 识别存活/已退出/排队并重连全量流式输出', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-recover-ext-'));
    const wsDir = path.join(baseDir, 'ws');
    const jobRoot = path.join(baseDir, 'jobs');
    await fs.mkdir(wsDir, { recursive: true });
    const stopFile = path.join(baseDir, 'stop-detached');
    const script = [
        'const fs = require("fs");',
        'console.log("recover-chunk-1");',
        'setTimeout(() => console.log("recover-chunk-2"), 400);',
        `const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(stopFile)})) { clearInterval(timer); console.log("recover-final"); process.exit(0); } }, 100);`,
        'setTimeout(() => process.exit(1), 15000);',
    ].join(' ');

    try {
        // 旧宿主：提交一个 detachable 任务，随后以"不取消运行中任务"的方式退出
        const oldHost = createExternalRunner({ jobRoot, maxConcurrent: 2, defaultTimeoutSec: 30 });
        const job = oldHost.submitJob({
            workId: 'work_recover',
            nodeId: 'node_alive',
            adapter: 'agy',
            mode: 'analyze',
            command: process.execPath,
            args: ['-e', script],
            cwd: wsDir,
            allowedRoots: [wsDir],
            detachable: true,
        });
        assert.equal(job.status, 'running');
        // 同宿主内的普通（非 detachable）管道任务：宿主退出时必须被取消落终态，不能假装续跑
        const pipeJob = oldHost.submitJob({
            workId: 'work_recover',
            nodeId: 'node_pipe',
            adapter: 'agy',
            mode: 'analyze',
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 5000)'],
            cwd: wsDir,
            allowedRoots: [wsDir],
        });
        assert.equal(pipeJob.status, 'running');
        const pipePid = await waitFor(async () => {
            const q = await oldHost.queryJob(pipeJob.jobId);
            return q?.meta?.pid && isProcessAlive(q.meta.pid) ? q.meta.pid : null;
        });
        const pid = await waitFor(async () => {
            const q = await oldHost.queryJob(job.jobId);
            return q?.meta?.pid && isProcessAlive(q.meta.pid) ? q.meta.pid : null;
        });
        await oldHost.shutdown({ cancelRunning: false });
        assert.equal(isProcessAlive(pid), true, 'shutdown({cancelRunning:false}) 不得杀死 detachable 子进程');
        await waitFor(() => !isProcessAlive(pipePid), 5000, 50);
        const pipeDisk = JSON.parse(await fs.readFile(path.join(jobRoot, 'meta', `${pipeJob.jobId}.json`), 'utf8'));
        assert.equal(pipeDisk.status, 'canceled', '非 detachable 任务在宿主退出时应落 canceled 终态');
        const diskAfterShutdown = JSON.parse(await fs.readFile(path.join(jobRoot, 'meta', `${job.jobId}.json`), 'utf8'));
        assert.equal(diskAfterShutdown.status, 'running', 'detachedOnShutdown 任务不写终态，留给重启后结算');

        // 伪造重启前遗留：排队未启动 + 已退出的 running
        const deadPid = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' }).pid;
        await fs.writeFile(
            path.join(jobRoot, 'meta', 'job_left_queued.json'),
            JSON.stringify(buildDiskMeta(jobRoot, 'job_left_queued', { workId: 'work_recover', nodeId: 'node_queued' }))
        );
        await fs.writeFile(
            path.join(jobRoot, 'meta', 'job_left_dead.json'),
            JSON.stringify(buildDiskMeta(jobRoot, 'job_left_dead', {
                workId: 'work_recover',
                nodeId: 'node_dead',
                status: 'running',
                pid: deadPid,
                startedAt: new Date().toISOString(),
            }))
        );

        // 新宿主实例：仅凭磁盘台账对账
        const newHost = createExternalRunner({ jobRoot, maxConcurrent: 1, defaultTimeoutSec: 30 });
        const reconciled = newHost.reconcileDiskJobs();
        assert.deepEqual(reconciled.aliveRunning.map((m) => m.id), [job.jobId]);
        assert.deepEqual(reconciled.exitedRunning.map((m) => m.id), ['job_left_dead']);
        assert.deepEqual(reconciled.canceledQueued.map((m) => m.id), ['job_left_queued']);
        const canceledQueued = JSON.parse(await fs.readFile(path.join(jobRoot, 'meta', 'job_left_queued.json'), 'utf8'));
        assert.equal(canceledQueued.status, 'canceled');
        assert.equal(canceledQueued.recovered, true);

        // 重连：从文件头拿到全量输出；用哨兵文件控制子进程退出，进程退出后 resolve；终态由调用方显式落盘
        const chunks = [];
        const aliveOutputPath = path.join(jobRoot, 'output', `${job.jobId}.txt`);
        const watchPromise = newHost.watchDetachedJob(job.jobId, { onChunk: (c) => chunks.push(c), pollIntervalMs: 60 });
        await waitFor(async () => (await fs.readFile(aliveOutputPath, 'utf8')).includes('recover-chunk-2'));
        await fs.writeFile(stopFile, '1', 'utf8');
        const finalMeta = await watchPromise;
        const text = chunks.join('');
        assert.match(text, /recover-chunk-1/);
        assert.match(text, /recover-chunk-2/);
        assert.match(text, /recover-final/);
        assert.equal(isProcessAlive(pid), false);
        assert.equal(finalMeta.status, 'running', 'watch 只负责观察，不擅自改写终态');
        const settled = newHost.markDiskJobSettled(job.jobId, { status: 'completed', recovered: true });
        assert.equal(settled.status, 'completed');
        assert.equal(settled.recovered, true);

        // 已终态的任务不再被重复捡起；未结算的已退出 running 仍会被报出，直到调用方落盘终态
        const again = newHost.reconcileDiskJobs();
        assert.deepEqual(again.exitedRunning.map((m) => m.id), ['job_left_dead']);
        assert.equal(again.aliveRunning.length + again.canceledQueued.length, 0);
        newHost.markDiskJobSettled('job_left_dead', { status: 'failed', recovered: true });
        const settledAll = newHost.reconcileDiskJobs();
        assert.equal(settledAll.aliveRunning.length + settledAll.exitedRunning.length + settledAll.canceledQueued.length, 0);
        await newHost.shutdown({ cancelRunning: false });
    } finally {
        await rmRetry(baseDir);
    }
});

test('S3.3 recoverWorkState：重连存活 detached job、结算已退出 job 写终稿、取消排队、重置孤儿 running，且重复调用幂等', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-recover-work-'));
    const wsPath = path.join(baseDir, 'ws-recover');
    const appDataRoot = path.join(baseDir, 'AppData');
    await fs.mkdir(wsPath, { recursive: true });
    const stopFile = path.join(baseDir, 'stop-alive');
    let seq = 0;
    const createTopic = async (opts) => {
        const id = `topic_${++seq}`;
        return { success: true, scope: { itemType: 'agent', itemId: opts.agentId, topicId: id }, topic: { id, name: opts.topicName } };
    };
    const histories = new Map();
    const submitted = [];
    const emitted = [];
    let aliveChild = null;

    const runner = createNodeRunner({
        getTopicAdmission: () => ({
            submit: async (req) => {
                submitted.push(req);
                return { success: true, accepted: true };
            },
            resume: async () => ({ success: true }),
        }),
        getHistoryQueue: () => ({
            read: async (scope) => [...(histories.get(scope.topicId) || [])],
            mutate: async (scope, transform) => {
                const next = await transform([...(histories.get(scope.topicId) || [])]);
                histories.set(scope.topicId, next);
                return next;
            },
        }),
        interruptTopic: async () => ({ success: true }),
        appDataRoot,
        emitEvent: (ev) => emitted.push(ev),
    });

    try {
        const work = await projectStore.createWork({
            workspace: { id: 'ws_1', alias: '恢复测试', path: wsPath, enabled: true },
            name: '重启恢复',
            goal: '验证宿主重启后的节点与外部任务恢复',
            controllerAgentId: 'agent_ctrl',
            controllerAgentName: '总控',
            autoWake: false,
            createTopic,
            appDataRoot,
        });
        const add = (opts) => projectStore.addExternalNode({
            workspacePath: wsPath, workId: work.id, adapter: 'agy', mode: 'analyze', createTopic, appDataRoot, ...opts,
        });
        const internal = await projectStore.addInternalNode({
            workspacePath: wsPath, workId: work.id, name: '内部孤儿', description: 'running 但无活动会话',
            agentId: 'agent_worker', agentName: '策划', createTopic, appDataRoot,
        });
        const extDead = await add({ name: '已退出外部', description: '宿主重启期间进程已退出' });
        const extQueued = await add({ name: '排队外部', description: '重启前仍在排队' });
        const extAlive = await add({ name: '存活外部', description: 'detached 进程仍在跑' });
        for (const [node, status] of [[internal.node, 'running'], [extDead.node, 'running'], [extQueued.node, 'queued'], [extAlive.node, 'running']]) {
            await projectStore.updateNodeState({ workspacePath: wsPath, workId: work.id, nodeId: node.id, patch: { status } });
        }

        // 伪造重启前遗留的作业目录
        const jobRoot = path.join(projectStore.getWorkDir(wsPath, work.id), 'jobs');
        for (const dir of ['meta', 'output', 'logs', 'patches']) await fs.mkdir(path.join(jobRoot, dir), { recursive: true });
        const writeMeta = (meta) => fs.writeFile(meta.metaPath, JSON.stringify(meta), 'utf8');

        await fs.writeFile(path.join(jobRoot, 'output', 'job_dead.txt'), AGY_RESULT_LINES('重启后结算的外部终稿'), 'utf8');
        await writeMeta(buildDiskMeta(jobRoot, 'job_dead', {
            workId: work.id, nodeId: extDead.node.id, status: 'running', pid: spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' }).pid,
            startedAt: new Date().toISOString(),
        }));
        await writeMeta(buildDiskMeta(jobRoot, 'job_queued', { workId: work.id, nodeId: extQueued.node.id }));

        const aliveScript = `const fs=require('fs');const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(stopFile)})){clearInterval(t);process.exit(0)}},100);setTimeout(()=>process.exit(0),8000)`;
        aliveChild = spawn(process.execPath, ['-e', aliveScript], { detached: true, stdio: 'ignore', windowsHide: true });
        aliveChild.unref();
        await fs.writeFile(path.join(jobRoot, 'output', 'job_alive.txt'), AGY_RESULT_LINES('存活任务重连后的终稿'), 'utf8');
        await writeMeta(buildDiskMeta(jobRoot, 'job_alive', {
            workId: work.id, nodeId: extAlive.node.id, status: 'running', pid: aliveChild.pid, startedAt: new Date().toISOString(),
        }));

        // 第一次恢复
        const first = await runner.recoverWorkState({ workspacePath: wsPath, workId: work.id });
        assert.deepEqual(first.summary, { attachedAlive: 1, settledExited: 1, canceledQueued: 1, resetInterrupted: 1 });
        const nodeById = new Map(first.state.nodes.map((n) => [n.id, n]));
        assert.equal(nodeById.get(internal.node.id).status, 'idle');
        assert.match(nodeById.get(internal.node.id).lastError, /宿主可能已重启/);
        assert.equal(nodeById.get(extQueued.node.id).status, 'idle');
        assert.equal(nodeById.get(extQueued.node.id).external.lastJobStatus, 'canceled');
        assert.equal(nodeById.get(extDead.node.id).status, 'idle');
        assert.equal(nodeById.get(extDead.node.id).external.lastJobId, 'job_dead');
        assert.equal(nodeById.get(extAlive.node.id).status, 'running');
        assert.equal(nodeById.get(extAlive.node.id).external.lastJobId, 'job_alive');

        const deadHistory = histories.get(extDead.node.topicId) || [];
        assert.equal(deadHistory.filter((m) => m.role === 'assistant').length, 1);
        assert.equal(deadHistory[0]._metadata.jobId, 'job_dead');
        assert.match(deadHistory[0].content, /重启后结算的外部终稿/);
        assert.ok(emitted.some((e) => e.type === 'turn-persisted' && e.nodeId === extDead.node.id));
        const deadMeta = JSON.parse(await fs.readFile(path.join(jobRoot, 'meta', 'job_dead.json'), 'utf8'));
        assert.equal(deadMeta.status, 'completed');
        assert.equal(deadMeta.recovered, true);

        // 第二次恢复：全部幂等，不重复写终稿
        const second = await runner.recoverWorkState({ workspacePath: wsPath, workId: work.id });
        assert.deepEqual(second.summary, { attachedAlive: 0, settledExited: 0, canceledQueued: 0, resetInterrupted: 0 });
        assert.equal((histories.get(extDead.node.topicId) || []).filter((m) => m.role === 'assistant').length, 1);

        // 存活任务退出后：watcher 结算并走 onTurnPersisted
        await fs.writeFile(stopFile, '1', 'utf8');
        await waitFor(() => emitted.some((e) => e.type === 'turn-persisted' && e.nodeId === extAlive.node.id));
        const aliveHistory = histories.get(extAlive.node.topicId) || [];
        assert.equal(aliveHistory.filter((m) => m.role === 'assistant').length, 1);
        assert.equal(aliveHistory[0]._metadata.jobId, 'job_alive');
        assert.match(aliveHistory[0].content, /存活任务重连后的终稿/);
        const aliveMeta = JSON.parse(await fs.readFile(path.join(jobRoot, 'meta', 'job_alive.json'), 'utf8'));
        assert.equal(aliveMeta.status, 'completed');
        const finalState = await projectStore.readWorkState(wsPath, work.id);
        assert.equal(finalState.nodes.find((n) => n.id === extAlive.node.id).status, 'idle');
    } finally {
        runner.clear({ keepDetachedJobs: false });
        if (aliveChild?.pid && isProcessAlive(aliveChild.pid)) {
            try { process.kill(aliveChild.pid); } catch {}
        }
        await rmRetry(baseDir);
    }
});

test('S3.3 setNodeFlowlock：外部节点拒绝、同 Agent 单例、关闭后可换路、心跳钳制，updateWorkSettings 透传 keepExternalAliveOnExit', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-flowlock-store-'));
    const wsPath = path.join(baseDir, 'ws-flow');
    const appDataRoot = path.join(baseDir, 'AppData');
    await fs.mkdir(wsPath, { recursive: true });
    try {
        let seq = 0;
        const createTopic = async (opts) => ({ success: true, scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` }, topic: { id: `topic_${seq}` } });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_1', alias: '单例', path: wsPath, enabled: true }, name: 'Flowlock 单例', goal: '',
            controllerAgentId: 'agent_ctrl', controllerAgentName: '总控', createTopic, appDataRoot,
        });
        const base = { workspacePath: wsPath, workId: work.id, appDataRoot };
        const n1 = (await projectStore.addInternalNode({ ...base, name: '一路', description: '', agentId: 'agent_worker', agentName: '策划', createTopic })).node;
        const n2 = (await projectStore.addInternalNode({ ...base, name: '二路', description: '', agentId: 'agent_worker', agentName: '策划', createTopic })).node;
        const ext = (await projectStore.addExternalNode({ ...base, name: '外部', description: '', adapter: 'agy', mode: 'analyze', createTopic })).node;
        assert.equal(n1.flowlock.enabled, false, '默认关闭');
        assert.equal(ext.flowlock.enabled, false);

        await assert.rejects(
            () => projectStore.setNodeFlowlock({ ...base, nodeId: ext.id, enabled: true }),
            /外部 CLI 节点/
        );
        const r1 = await projectStore.setNodeFlowlock({ ...base, nodeId: n1.id, enabled: true, heartbeatSeconds: 9999, prompt: '  继续推进  ' });
        assert.equal(r1.node.flowlock.enabled, true);
        assert.equal(r1.node.flowlock.heartbeatSeconds, 3600, '心跳上限钳制到 3600 秒');
        assert.equal(r1.node.flowlock.prompt, '继续推进');
        await assert.rejects(
            () => projectStore.setNodeFlowlock({ ...base, nodeId: n2.id, enabled: true }),
            /单例.*一路/
        );
        await projectStore.setNodeFlowlock({ ...base, nodeId: n1.id, enabled: false });
        const r2 = await projectStore.setNodeFlowlock({ ...base, nodeId: n2.id, enabled: true, heartbeatSeconds: 1 });
        assert.equal(r2.node.flowlock.enabled, true);
        assert.equal(r2.node.flowlock.heartbeatSeconds, 2, '心跳下限钳制到 2 秒');
        const r3 = await projectStore.setNodeFlowlock({ ...base, nodeId: ext.id, enabled: false, heartbeatSeconds: 30 });
        assert.equal(r3.node.flowlock.enabled, false);

        const s1 = await projectStore.updateWorkSettings({ ...base, keepExternalAliveOnExit: true });
        assert.equal(s1.settings.keepExternalAliveOnExit, true);
        assert.equal(s1.settings.maxConcurrentNodes, 3, '未传 maxConcurrentNodes 时保留原值');
        const s2 = await projectStore.updateWorkSettings({ ...base, maxConcurrentNodes: 5 });
        assert.equal(s2.settings.maxConcurrentNodes, 5);
        assert.equal(s2.settings.keepExternalAliveOnExit, true, '未传 keepExternalAliveOnExit 时保留原值');
        const reread = await projectStore.readWorkState(wsPath, work.id);
        assert.equal(reread.settings.keepExternalAliveOnExit, true, '设置持久化到磁盘');
    } finally {
        await rmRetry(baseDir);
    }
});

test('N13 setNodeFlowlock takeover：同 Agent 冲突选择接管时关闭旧路并回传 takeoverFrom，旧路保留心跳与提示词', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-flowlock-takeover-'));
    const wsPath = path.join(baseDir, 'ws-takeover');
    const appDataRoot = path.join(baseDir, 'AppData');
    await fs.mkdir(wsPath, { recursive: true });
    try {
        let seq = 0;
        const createTopic = async (opts) => ({ success: true, scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_${++seq}` }, topic: { id: `topic_${seq}` } });
        const work = await projectStore.createWork({
            workspace: { id: 'ws_1', alias: '接管', path: wsPath, enabled: true }, name: 'Flowlock 接管', goal: '',
            controllerAgentId: 'agent_ctrl', controllerAgentName: '总控', createTopic, appDataRoot,
        });
        const base = { workspacePath: wsPath, workId: work.id, appDataRoot };
        const n1 = (await projectStore.addInternalNode({ ...base, name: '旧路', description: '', agentId: 'agent_worker', agentName: '策划', createTopic })).node;
        const n2 = (await projectStore.addInternalNode({ ...base, name: '新路', description: '', agentId: 'agent_worker', agentName: '策划', createTopic })).node;

        await projectStore.setNodeFlowlock({ ...base, nodeId: n1.id, enabled: true, heartbeatSeconds: 45, prompt: '旧路提示' });
        const res = await projectStore.setNodeFlowlock({ ...base, nodeId: n2.id, enabled: true, heartbeatSeconds: 15, prompt: '新路提示', takeover: true });
        assert.equal(res.node.id, n2.id);
        assert.equal(res.node.flowlock.enabled, true);
        assert.equal(res.node.flowlock.heartbeatSeconds, 15);
        assert.equal(res.takeoverFrom.id, n1.id);
        assert.equal(res.takeoverFrom.name, '旧路');
        assert.equal(res.takeoverFrom.agentId, 'agent_worker');
        assert.equal(res.takeoverFrom.topicId, n1.topicId);

        const state = await projectStore.readWorkState(wsPath, work.id);
        const oldRoute = state.nodes.find((n) => n.id === n1.id);
        assert.equal(oldRoute.flowlock.enabled, false, '接管后旧路必须关闭');
        assert.equal(oldRoute.flowlock.heartbeatSeconds, 45, '旧路保留心跳参数');
        assert.equal(oldRoute.flowlock.prompt, '旧路提示', '旧路保留提示词');
        assert.equal(state.nodes.filter((n) => n.flowlock?.enabled === true).length, 1, '同一 Agent 仍严格单例');

        // N13：同工作区跨工作单例——另一个蓝图工作里同 Agent 的 Flowlock 也算占用
        const work2 = await projectStore.createWork({
            workspace: { id: 'ws_1', alias: '接管', path: wsPath, enabled: true }, name: 'Flowlock 接管-跨工作', goal: '',
            controllerAgentId: 'agent_ctrl', controllerAgentName: '总控', createTopic, appDataRoot,
        });
        const base2 = { workspacePath: wsPath, workId: work2.id, appDataRoot };
        const n3 = (await projectStore.addInternalNode({ ...base2, name: '跨工作节点', description: '', agentId: 'agent_worker', agentName: '策划', createTopic })).node;
        await assert.rejects(
            () => projectStore.setNodeFlowlock({ ...base2, nodeId: n3.id, enabled: true }),
            /单例.*新路/
        );
        const cross = await projectStore.setNodeFlowlock({ ...base2, nodeId: n3.id, enabled: true, takeover: true });
        assert.equal(cross.takeoverFrom.id, n2.id);
        assert.equal(cross.takeoverFrom.workId, work.id);
        const stateAfterCross = await projectStore.readWorkState(wsPath, work.id);
        assert.equal(stateAfterCross.nodes.find((n) => n.id === n2.id).flowlock.enabled, false, '跨工作接管后旧工作节点关闭');
        const state2 = await projectStore.readWorkState(wsPath, work2.id);
        assert.equal(state2.nodes.find((n) => n.id === n3.id).flowlock.enabled, true);
    } finally {
        await rmRetry(baseDir);
    }
});

test('S3.3 节点 Flowlock 挂接：start 写 pending 请求，onTurnPersisted 触发 onTriggerFlowlock，pause 置 rejected 并回调 onStopFlowlock', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-flowlock-runner-'));
    const wsPath = path.join(baseDir, 'ws-fl');
    const appDataRoot = path.join(baseDir, 'AppData');
    await fs.mkdir(wsPath, { recursive: true });
    const agentConfigs = new Map();
    let seq = 0;
    const createTopic = async (opts) => {
        const id = `topic_${++seq}`;
        const cur = agentConfigs.get(opts.agentId) || { id: opts.agentId, topics: [] };
        agentConfigs.set(opts.agentId, { ...cur, topics: [...cur.topics, { id }] });
        return { success: true, scope: { itemType: 'agent', itemId: opts.agentId, topicId: id }, topic: { id, name: opts.topicName } };
    };
    const triggered = [];
    const stopped = [];
    const runner = createNodeRunner({
        getTopicAdmission: () => ({ submit: async () => ({ success: true, accepted: true }), resume: async () => ({ success: true }) }),
        interruptTopic: async () => ({ success: true }),
        getAgentConfigManager: () => ({
            updateAgentConfig: async (agentId, fn) => {
                const next = await fn(agentConfigs.get(agentId) || { id: agentId, topics: [] });
                agentConfigs.set(agentId, next);
                return next;
            },
        }),
        onTriggerFlowlock: (agentId, topicId) => { triggered.push([agentId, topicId]); return Promise.resolve(true); },
        onStopFlowlock: (agentId, topicId) => { stopped.push([agentId, topicId]); return Promise.resolve(true); },
        appDataRoot,
        emitEvent: () => {},
    });
    try {
        const work = await projectStore.createWork({
            workspace: { id: 'ws_1', alias: '挂接', path: wsPath, enabled: true }, name: 'Flowlock 挂接', goal: '',
            controllerAgentId: 'agent_ctrl', controllerAgentName: '总控', autoWake: false, createTopic, appDataRoot,
        });
        const { node } = await projectStore.addInternalNode({
            workspacePath: wsPath, workId: work.id, name: '心跳节点', description: '', agentId: 'agent_worker', agentName: '策划', createTopic, appDataRoot,
        });
        const fl = await projectStore.setNodeFlowlock({
            workspacePath: wsPath, workId: work.id, nodeId: node.id, enabled: true, heartbeatSeconds: 20, prompt: '继续推进', appDataRoot,
        });
        runner.syncWork(fl.state);
        const topicCfg = () => agentConfigs.get(node.agentId).topics.find((t) => t.id === node.topicId);

        await runner.startNode({ workspacePath: wsPath, workId: work.id, nodeId: node.id });
        assert.equal(topicCfg().flowlockRequest.status, 'pending');
        assert.equal(topicCfg().flowlockRequest.heartbeatSeconds, 20);
        assert.equal(topicCfg().flowlockRequest.prompt, '继续推进');
        assert.equal(topicCfg().flowlockRequest.idleOnly, true);
        assert.equal(triggered.length, 0, 'start 只挂请求，不触发恢复');

        const scope = { itemType: 'agent', itemId: node.agentId, topicId: node.topicId };
        await runner.onTurnPersisted(scope, { id: 'msg_fl_1', role: 'assistant', content: '本轮完成' });
        assert.deepEqual(triggered, [[node.agentId, node.topicId]], '终稿落盘后触发主窗口 recoverPendingRequests');

        await runner.pauseNode({ workspacePath: wsPath, workId: work.id, nodeId: node.id });
        assert.equal(topicCfg().flowlockRequest.status, 'rejected');
        assert.equal(topicCfg().flowlockRequest.rejectionReason, 'blueprint_paused_or_disabled');
        assert.deepEqual(stopped, [[node.agentId, node.topicId]], '暂停时停止该 Agent 的心流');
    } finally {
        runner.clear();
        await rmRetry(baseDir);
    }
});
