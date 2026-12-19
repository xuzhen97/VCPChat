// 蓝图本地外部执行器底座（S2.1）单测：并发 1 FIFO 排队、进程树强杀清理、超时终止、allowedRoots、环境隔离与日志脱敏。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const {
    redactSecrets,
    assertAllowedWorkingDir,
    buildIsolatedEnv,
    resolveExecutablePath,
    isProcessAlive,
    checkCliBinary,
    createExternalRunner,
} = require('../modules/blueprint/externalRunner.js');

const waitFor = async (predicate, timeoutMs = 6000, stepMs = 40) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const val = await predicate();
        if (val) return val;
        await new Promise((r) => setTimeout(r, stepMs));
    }
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
};

test('S2.1 allowedRoots 边界校验、环境隔离与密钥脱敏', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-ext-guard-'));
    const wsDir = path.join(baseDir, 'ws');
    const subDir = path.join(wsDir, 'sub');
    const outsideDir = path.join(baseDir, 'outside');
    await fs.mkdir(subDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    try {
        const safe = assertAllowedWorkingDir(subDir, [wsDir]);
        assert.ok(safe.endsWith('sub'));

        assert.throws(
            () => assertAllowedWorkingDir(outsideDir, [wsDir]),
            /allowedRoots/
        );
        assert.throws(
            () => assertAllowedWorkingDir(wsDir, []),
            /allowedRoots/
        );

        const isolated = buildIsolatedEnv({
            baseEnv: {
                PATH: process.env.PATH,
                OPENAI_API_KEY: 'sk-should-be-stripped-1234567890',
                ANTHROPIC_API_KEY: 'sk-ant-should-be-stripped-123456',
            },
            envOverrides: { CUSTOM_FLAG: 'yes' },
        });
        assert.equal(isolated.OPENAI_API_KEY, undefined);
        assert.equal(isolated.ANTHROPIC_API_KEY, undefined);
        assert.equal(isolated.CUSTOM_FLAG, 'yes');

        const masked = redactSecrets('Authorization: Bearer secret_token_abcdefg sk-abcdefghijklmnopqrstuvwx OPENAI_API_KEY=sk-1234567890abcdef');
        assert.doesNotMatch(masked, /secret_token_abcdefg/);
        assert.doesNotMatch(masked, /sk-abcdefghijklmnopqrstuvwx/);
        assert.match(masked, /\*\*\*MASKED\*\*\*/);
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S2.1 默认并发 1 FIFO 排队、排队取消、密钥脱敏查询与 CLI 自检', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-ext-queue-'));
    const wsDir = path.join(baseDir, 'ws');
    const jobRoot = path.join(baseDir, 'jobs');
    await fs.mkdir(wsDir, { recursive: true });

    const runner = createExternalRunner({ jobRoot, maxConcurrent: 1, defaultTimeoutSec: 30 });
    try {
        const probe = await checkCliBinary(process.execPath, { cwd: wsDir });
        assert.equal(probe.available, true);
        assert.match(probe.versionOutput, /^v\d+/);

        const missingProbe = await checkCliBinary('__nonexistent_blueprint_cli_xyz__', { cwd: wsDir });
        assert.equal(missingProbe.available, false);

        const j1 = runner.submitJob({
            workId: 'work_test',
            nodeId: 'node_1',
            adapter: 'custom',
            mode: 'analyze',
            command: process.execPath,
            args: ['-e', 'console.log("token=sk-secretvalue1234567890abcdef"); setTimeout(() => { console.log("j1-done"); }, 220);'],
            cwd: wsDir,
            allowedRoots: [wsDir],
        });
        const j2 = runner.submitJob({
            workId: 'work_test',
            nodeId: 'node_2',
            adapter: 'custom',
            mode: 'analyze',
            command: process.execPath,
            args: ['-e', 'console.log("j2-should-cancel");'],
            cwd: wsDir,
            allowedRoots: [wsDir],
        });
        const j3 = runner.submitJob({
            workId: 'work_test',
            nodeId: 'node_3',
            adapter: 'custom',
            mode: 'analyze',
            command: process.execPath,
            args: ['-e', 'console.log("j3-done");'],
            cwd: wsDir,
            allowedRoots: [wsDir],
        });

        assert.equal(j1.status, 'running');
        assert.equal(j2.status, 'queued');
        assert.equal(j3.status, 'queued');

        const q2 = await runner.queryJob(j2.jobId);
        assert.equal(q2.queuePosition, 0);

        const canceledJ2 = await runner.cancelJob(j2.jobId, { reason: '测试取消排队项' });
        assert.equal(canceledJ2.status, 'canceled');

        const [done1, done3] = await Promise.all([
            runner.waitForJob(j1.jobId),
            runner.waitForJob(j3.jobId),
        ]);
        assert.equal(done1.status, 'completed');
        assert.equal(done3.status, 'completed');
        assert.ok(done3.startedAt >= done1.completedAt, 'j3 应在 j1 完成后才出队启动');

        const q1 = await runner.queryJob(j1.jobId);
        assert.doesNotMatch(q1.outputTail, /sk-secretvalue1234567890abcdef/);
        assert.match(q1.outputTail, /\*\*\*MASKED\*\*\*/);
        assert.match(q1.outputTail, /j1-done/);

        const all = runner.listJobs({ workId: 'work_test' });
        assert.equal(all.length, 3);
    } finally {
        await runner.shutdown({ cancelRunning: true });
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S2.1 取消运行中任务清理整棵进程树（无孤儿孙进程）且超时强杀落盘', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-ext-kill-'));
    const wsDir = path.join(baseDir, 'ws');
    const jobRoot = path.join(baseDir, 'jobs');
    await fs.mkdir(wsDir, { recursive: true });
    const pidFile = path.join(wsDir, 'grandchild.pid');

    const runner = createExternalRunner({ jobRoot, maxConcurrent: 1, defaultTimeoutSec: 10 });
    try {
        // 父子孙进程树验证
        const parentScript = [
            'const { spawn } = require("child_process");',
            'const fs = require("fs");',
            `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });`,
            `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), 'utf8');`,
            'setInterval(() => {}, 1000);',
        ].join(' ');

        const job = runner.submitJob({
            workId: 'work_kill',
            nodeId: 'node_kill',
            command: process.execPath,
            args: ['-e', parentScript],
            cwd: wsDir,
            allowedRoots: [wsDir],
            timeoutSec: 20,
        });

        const grandchildPid = await waitFor(async () => {
            try {
                const raw = await fs.readFile(pidFile, 'utf8');
                const num = Number(raw.trim());
                return Number.isInteger(num) && num > 0 ? num : null;
            } catch {
                return null;
            }
        });
        assert.equal(isProcessAlive(grandchildPid), true, '孙进程应在取消前存活');

        const canceled = await runner.cancelJob(job.jobId, { reason: '强杀进程树验证' });
        assert.equal(canceled.status, 'canceled');
        assert.equal(canceled.canceled, true);

        await waitFor(() => !isProcessAlive(grandchildPid), 5000, 50);
        assert.equal(isProcessAlive(grandchildPid), false, '取消后孙进程必须一并清理，不能留孤儿进程');

        // 超时强杀验证
        const slowJob = runner.submitJob({
            workId: 'work_timeout',
            nodeId: 'node_timeout',
            command: process.execPath,
            args: ['-e', 'setInterval(() => {}, 1000)'],
            cwd: wsDir,
            allowedRoots: [wsDir],
            timeoutSec: 1,
        });
        const timed = await runner.waitForJob(slowJob.jobId);
        assert.equal(timed.status, 'timeout');
        assert.equal(timed.timedOut, true);
    } finally {
        await runner.shutdown({ cancelRunning: true });
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S2.1 agy 适配增强：stdinText 多行管道输入、proxyUrl 透传与 Windows agy 路径发现', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-ext-agy-'));
    const wsDir = path.join(baseDir, 'ws');
    const jobRoot = path.join(baseDir, 'jobs');
    const fakeLocalAppData = path.join(baseDir, 'LocalAppData');
    const fakeAgyBinDir = path.join(fakeLocalAppData, 'agy', 'bin');
    await fs.mkdir(wsDir, { recursive: true });
    await fs.mkdir(fakeAgyBinDir, { recursive: true });
    const fakeBinName = process.platform === 'win32' ? 'agy-probe.cmd' : 'agy-probe';
    await fs.writeFile(path.join(fakeAgyBinDir, fakeBinName), 'echo ok\r\n', 'utf8');

    const prevLocalAppData = process.env.LOCALAPPDATA;
    if (process.platform === 'win32') process.env.LOCALAPPDATA = fakeLocalAppData;

    const runner = createExternalRunner({ jobRoot, maxConcurrent: 1, defaultTimeoutSec: 15 });
    try {
        if (process.platform === 'win32') {
            const found = resolveExecutablePath('agy-probe', { PATH: '' });
            assert.equal(found.found, true);
            assert.equal(found.isWindowsBatch, true);
            assert.ok(found.resolved.toLowerCase().endsWith('agy-probe.cmd'));
        }

        const proxiedEnv = buildIsolatedEnv({
            baseEnv: { PATH: process.env.PATH },
            proxyUrl: 'http://127.0.0.1:7890',
        });
        assert.equal(proxiedEnv.https_proxy, 'http://127.0.0.1:7890');
        assert.equal(proxiedEnv.HTTPS_PROXY, 'http://127.0.0.1:7890');
        assert.equal(proxiedEnv.no_proxy, 'localhost,127.0.0.1');

        const promptPayload = '第一行：请按规范输出\n第二行：保留 "引号" 与 %变量% 原样传输';
        const job = runner.submitJob({
            workId: 'work_agy',
            nodeId: 'node_agy',
            adapter: 'agy',
            mode: 'analyze',
            command: process.execPath,
            args: ['-e', 'const chunks=[]; process.stdin.on("data", c => chunks.push(c)); process.stdin.on("end", () => process.stdout.write("STDIN:" + Buffer.concat(chunks).toString("utf8")));'],
            stdinText: promptPayload,
            cwd: wsDir,
            allowedRoots: [wsDir],
        });
        const done = await runner.waitForJob(job.jobId);
        assert.equal(done.status, 'completed');
        const q = await runner.queryJob(job.jobId);
        assert.match(q.outputTail, /STDIN:第一行：请按规范输出/);
        assert.match(q.outputTail, /保留 "引号" 与 %变量% 原样传输/);
    } finally {
        if (process.platform === 'win32') {
            if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
            else process.env.LOCALAPPDATA = prevLocalAppData;
        }
        await runner.shutdown({ cancelRunning: true });
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});
