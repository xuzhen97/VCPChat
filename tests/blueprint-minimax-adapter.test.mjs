// 蓝图外部执行器 MiniMax Code (mcode CLI) 适配器与集成单测（S3.1）
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const {
    MCODE_MODES,
    MCODE_EFFORTS,
    probeMcodeAvailability,
    parseMcodeConfigYaml,
    readMcodeConfigModels,
    parseMcodeProvidersJson,
    listMcodeModels,
    resolveMcodePermissionPolicy,
    resolveMcodePromptMode,
    buildMcodeCliArgs,
    buildMcodePromptBundle,
    parseMcodeStreamOutput,
    createMcodeStreamParser,
} = require('../modules/blueprint/minimaxCodeAdapter.js');
const { resolveExecutablePath, createExternalRunner } = require('../modules/blueprint/externalRunner.js');
const projectStore = require('../modules/blueprint/projectStore.js');
const { createNodeRunner } = require('../modules/blueprint/nodeRunner.js');

const waitFor = async (predicate, timeoutMs = 8000, stepMs = 40) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const val = await predicate();
        if (val) return val;
        await new Promise((r) => setTimeout(r, stepMs));
    }
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
};

test('resolveMcodePermissionPolicy 与 buildMcodeCliArgs 构造 mcode exec 无头参数', () => {
    assert.deepEqual(MCODE_MODES, ['analyze', 'patch', 'write']);
    assert.deepEqual(MCODE_EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(resolveMcodePermissionPolicy('analyze'), 'smart');
    assert.equal(resolveMcodePermissionPolicy('patch'), 'smart');
    assert.equal(resolveMcodePermissionPolicy('write'), 'full');
    assert.equal(resolveMcodePromptMode({ mode: 'analyze', node: {} }), 'work');
    assert.equal(resolveMcodePromptMode({ mode: 'analyze', node: { worktreePath: 'D:/repo/.blueprint/wt' } }), 'coding');

    const cwdPath = path.resolve(os.tmpdir(), 'bp mcode space dir');
    const sysPath = path.resolve(os.tmpdir(), 'bp mcode sys.md');
    const args = buildMcodeCliArgs({
        mode: 'write',
        model: 'minimax/MiniMax-M4',
        effort: 'max',
        timeoutSec: 240,
        sessionId: 'sess_mcode_01',
        cwd: cwdPath,
        promptMode: 'coding',
        systemPromptFile: sysPath,
        useStdin: true,
    });

    assert.deepEqual(args, [
        'exec',
        '--output-format', 'stream-json',
        '--permission', 'full',
        '--prompt-mode', 'coding',
        '--cwd', cwdPath,
        '--timeout', '240s',
        '--model', 'minimax/MiniMax-M4',
        '--effort', 'max',
        '--session', 'sess_mcode_01',
        '--append-system-prompt-file', sysPath,
        '--input', '-',
    ]);

    // 未显式传 effort 或传无效值时，不附加 --effort（避免 mcode 启动前校验报错退出）
    const noEffort = buildMcodeCliArgs({ mode: 'analyze', effort: 'turbo' });
    assert.ok(!noEffort.includes('--effort'));
});

test('buildMcodePromptBundle 拆分系统约束文件与 stdin 任务指令', () => {
    const bundle = buildMcodePromptBundle({
        work: { id: 'w1', name: '青丘测试', goal: '打磨战斗模块', workspace: { alias: 'Game', path: 'D:\\ws\\game' } },
        node: {
            id: 'node_c1',
            code: 'N2',
            name: '战斗状态机',
            description: '实现角色受击与格挡判定',
            worktreePath: 'D:\\ws\\game\\.blueprint\\worktrees\\node_c1',
            forgeProjectId: 'pf_mcode_1',
            staleReasons: [{ artifactName: '动作规范', path: 'docs/anim.md', fromVersion: 1, toVersion: 3 }],
        },
        resolvedPacks: {
            master: { kind: 'master', id: 'master_fullstack_engineer', name: '全栈工程总监', content: '优先保证单测通过。' },
            skills: [{ kind: 'skill', id: 'skill_test', name: '隔离提交', content: '只在 worktree 内写代码。' }],
        },
        inputArtifacts: [{ name: '美术规范', version: 2, path: 'docs/art.md', summary: '像素尺寸契约' }],
        userPrompt: '实现格挡反击逻辑',
        mode: 'analyze',
    });

    assert.match(bundle.systemText, /\[蓝图外部节点任务单 \(minimax-code\)\]/);
    assert.match(bundle.systemText, /只读分析模式 \(analyze\)/);
    assert.match(bundle.systemText, /全栈工程总监/);
    assert.match(bundle.systemText, /只在 worktree 内写代码/);
    assert.match(bundle.systemText, /BLUEPRINT_PUBLISH_ARTIFACT/);
    assert.match(bundle.userText, /v1 → v3/);
    assert.match(bundle.userText, /docs\/art\.md/);
    assert.match(bundle.userText, /实现格挡反击逻辑/);
});

test('parseMcodeConfigYaml 与 listMcodeModels 优先读取 config.yaml 中的 Token Plan 模型（M4 / DeepSeek-Flash-1214 / M3.1-Flash / M3）', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-mcode-models-'));
    const dataDir = path.join(tmpDir, 'mcode-data');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, 'config.yaml'), [
        'defaultModel: minimax/MiniMax-M3.1-Flash',
        'provider:',
        '  minimax:',
        '    name: MiniMax',
        '    models:',
        '      DeepSeek-Flash:',
        '        name: DeepSeek-Flash-1214',
        '        thinking:',
        '          effortOptions: [low, medium, high, xhigh, max, default]',
        '      MiniMax-M3:',
        '        name: MiniMax-M3',
        '      MiniMax-M3.1-Flash:',
        '        name: M3.1-Flash',
        '        thinking:',
        '          effortOptions: [default, low, medium, high, xhigh, max]',
        '      MiniMax-M4:',
        '        name: M4',
        '        thinking:',
        '          effortOptions: [low, medium, high, xhigh, max, default]',
        '    model_order:',
        '      - MiniMax-M4',
        '      - DeepSeek-Flash',
        '      - MiniMax-M3.1-Flash',
        '      - MiniMax-M3',
    ].join('\n'), 'utf8');

    const cfgSnap = readMcodeConfigModels({ dataDir });
    assert.equal(cfgSnap.defaultModel, 'minimax/MiniMax-M3.1-Flash');
    assert.deepEqual(
        cfgSnap.models.map((m) => m.id),
        ['minimax/MiniMax-M4', 'minimax/DeepSeek-Flash', 'minimax/MiniMax-M3.1-Flash', 'minimax/MiniMax-M3']
    );
    assert.equal(cfgSnap.models[1].name, 'DeepSeek-Flash-1214');
    assert.equal(cfgSnap.models[2].isDefault, true);
    assert.deepEqual(cfgSnap.models[3].effortOptions, []);

    const snap = parseMcodeProvidersJson(JSON.stringify({
        minimaxModelSource: 'token_plan',
        providers: [
            { providerId: 'minimax_oauth', name: 'MiniMax OAuth', kind: 'minimax-oauth', active: true, enabled: true, models: [] },
            {
                providerId: 'work_gw',
                name: 'Work Gateway',
                kind: 'custom',
                active: false,
                enabled: true,
                models: [{ modelId: 'deep-reasoner-1', displayName: 'Deep Reasoner' }],
            },
        ],
    }), cfgSnap);
    assert.equal(snap.minimaxModelSource, 'token_plan');
    assert.equal(snap.models[0].id, 'minimax/MiniMax-M4');
    assert.ok(snap.models.some((m) => m.id === 'minimax/DeepSeek-Flash' && m.name === 'DeepSeek-Flash-1214'));
    assert.ok(snap.models.some((m) => m.id === 'custom_provider:work_gw/deep-reasoner-1'));

    try {
        const script = path.join(tmpDir, 'fake-mcode.cjs');
        await fs.writeFile(script, [
            'const args = process.argv.slice(2);',
            'if (args[0] === "--version") { console.log("0.8.9"); process.exit(0); }',
            'if (args[0] === "provider" && args[1] === "list") {',
            '  console.log(JSON.stringify({ minimaxModelSource: "token_plan", providers: [{ providerId: "minimax_oauth", name: "MiniMax OAuth", active: true, enabled: true, models: [] }] }));',
            '}',
        ].join('\n'), 'utf8');
        const fakeBin = process.platform === 'win32'
            ? path.join(tmpDir, 'mcode-fake.cmd')
            : path.join(tmpDir, 'mcode-fake');
        const body = process.platform === 'win32'
            ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
            : `#!/usr/bin/env sh\n"${process.execPath}" "${script}" "$@"\n`;
        await fs.writeFile(fakeBin, body, 'utf8');
        if (process.platform !== 'win32') await fs.chmod(fakeBin, 0o755);

        const probe = await probeMcodeAvailability({ bin: fakeBin, cwd: tmpDir });
        assert.equal(probe.available, true);
        assert.match(probe.versionOutput, /0\.8\.9/);

        const modelsRes = await listMcodeModels({ bin: fakeBin, cwd: tmpDir, dataDir });
        assert.equal(modelsRes.success, true);
        assert.equal(modelsRes.minimaxModelSource, 'token_plan');
        assert.equal(modelsRes.defaultModel, 'minimax/MiniMax-M3.1-Flash');
        assert.deepEqual(
            modelsRes.models.map((m) => m.id),
            ['minimax/MiniMax-M4', 'minimax/DeepSeek-Flash', 'minimax/MiniMax-M3.1-Flash', 'minimax/MiniMax-M3']
        );
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('parseMcodeStreamOutput 与 createMcodeStreamParser 解析 schemaVersion=1 流事件且不重复拼接', () => {
    const events = [
        JSON.stringify({ schemaVersion: 1, type: 'exec.started', sessionId: 'sess_mc_77' }),
        JSON.stringify({ schemaVersion: 1, type: 'session.started', sessionId: 'sess_mc_77' }),
        JSON.stringify({ schemaVersion: 1, type: 'turn.started', sessionId: 'sess_mc_77' }),
        JSON.stringify({ schemaVersion: 1, type: 'item.started', item: { id: 'm1:reasoning', type: 'reasoning', contentDelta: '思考中...' } }),
        JSON.stringify({ schemaVersion: 1, type: 'item.started', item: { id: 'm1:tool:0', type: 'tool_call', toolCall: { name: 'read_file' } } }),
        JSON.stringify({ schemaVersion: 1, type: 'item.completed', item: { id: 'm1:tool:0', type: 'tool_call', toolCall: { name: 'read_file' } } }),
        JSON.stringify({ schemaVersion: 1, type: 'item.started', item: { id: 'm1:message', type: 'agent_message', contentDelta: '已检查，' } }),
        JSON.stringify({ schemaVersion: 1, type: 'item.updated', item: { id: 'm1:message', type: 'agent_message', contentDelta: 'MCODE_PROVIDER_API_KEY=secret_value_123456 不可泄露' } }),
        JSON.stringify({ schemaVersion: 1, type: 'item.completed', item: { id: 'm1:message', type: 'agent_message', content: '已检查，MCODE_PROVIDER_API_KEY=secret_value_123456 不可泄露' } }),
        JSON.stringify({ schemaVersion: 1, type: 'turn.completed', sessionId: 'sess_mc_77', model: { providerId: 'minimax_oauth', modelId: 'MiniMax-M2.7' }, usage: { totalTokens: 42 } }),
        JSON.stringify({ schemaVersion: 1, type: 'exec.completed', result: { schemaVersion: 1, type: 'exec.result', sessionId: 'sess_mc_77', status: 'succeeded', output: '已检查，MCODE_PROVIDER_API_KEY=secret_value_123456 不可泄露', usage: { totalTokens: 42 } } }),
        '=== 完成 exitCode=0 durationMs=88 ===',
    ].join('\n');

    const parsed = parseMcodeStreamOutput(events);
    assert.equal(parsed.sessionId, 'sess_mc_77');
    assert.deepEqual(parsed.toolCalls, ['read_file']);
    assert.deepEqual(parsed.errors, []);
    assert.deepEqual(parsed.usage, { totalTokens: 42 });
    assert.doesNotMatch(parsed.text, /secret_value_123456/);
    assert.match(parsed.text, /\*\*\*MASKED\*\*\*/);

    const streamedTools = [];
    const streamedText = [];
    const streamedInits = [];
    const streamedResults = [];
    const parser = createMcodeStreamParser({
        onInit: (info) => streamedInits.push(info.conversationId),
        onToolStep: (s) => streamedTools.push(s.toolName),
        onTextDelta: (d) => streamedText.push(d),
        onResult: (r) => streamedResults.push(r),
    });
    parser.pushChunk(events.slice(0, 180));
    parser.pushChunk(events.slice(180));
    parser.flush();

    assert.deepEqual(streamedInits, ['sess_mc_77']);
    assert.deepEqual(streamedTools, ['read_file']);
    assert.equal(streamedText.join(''), '已检查，***MASKED*** 不可泄露');
    assert.equal(streamedResults.length, 1);
    assert.equal(streamedResults[0].status, 'succeeded');
});

test('externalRunner 支持 %USERPROFILE%/.minimax-code 探测及带空格工作目录的 Windows .cmd 参数传递', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-mcode-bin-'));
    const fakeProfile = path.join(baseDir, 'userprofile');
    const fakeMcodeDir = path.join(fakeProfile, '.minimax-code');
    const spacedWsDir = path.join(baseDir, 'ws with space');
    const jobRoot = path.join(baseDir, 'jobs');
    await fs.mkdir(fakeMcodeDir, { recursive: true });
    await fs.mkdir(spacedWsDir, { recursive: true });

    const scriptPath = path.join(baseDir, 'echo-args.cjs');
    await fs.writeFile(
        scriptPath,
        'const chunks=[]; process.stdin.on("data", c=>chunks.push(c)); process.stdin.on("end", ()=>console.log(JSON.stringify({ args: process.argv.slice(2), stdin: Buffer.concat(chunks).toString("utf8") })));',
        'utf8'
    );
    const binName = process.platform === 'win32' ? 'mcode-probe.cmd' : 'mcode-probe';
    const binPath = path.join(fakeMcodeDir, binName);
    const binBody = process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`
        : `#!/usr/bin/env sh\n"${process.execPath}" "${scriptPath}" "$@"\n`;
    await fs.writeFile(binPath, binBody, 'utf8');
    if (process.platform !== 'win32') await fs.chmod(binPath, 0o755);

    const prevProfile = process.env.USERPROFILE;
    const prevHome = process.env.HOME;
    if (process.platform === 'win32') process.env.USERPROFILE = fakeProfile;
    else process.env.HOME = fakeProfile;

    const runner = createExternalRunner({ jobRoot, maxConcurrent: 1, defaultTimeoutSec: 20 });
    try {
        const located = resolveExecutablePath('mcode-probe', { PATH: '' });
        assert.equal(located.found, true);
        assert.ok(located.resolved.includes('.minimax-code'));

        const job = runner.submitJob({
            workId: 'w_space',
            nodeId: 'n_space',
            adapter: 'minimax-code',
            mode: 'analyze',
            command: located.resolved,
            args: ['exec', '--cwd', spacedWsDir, '--input', '-'],
            stdinText: '多行提示词\n保留 "引号"',
            cwd: spacedWsDir,
            allowedRoots: [spacedWsDir],
        });
        const done = await runner.waitForJob(job.jobId);
        assert.equal(done.status, 'completed');
        const q = await runner.queryJob(job.jobId);
        const jsonLine = q.outputTail.split(/\r?\n/).find((l) => l.trim().startsWith('{'));
        assert.ok(jsonLine, '应输出完整 JSON 参数回显');
        const parsed = JSON.parse(jsonLine);
        assert.equal(parsed.args[0], 'exec');
        assert.equal(parsed.args[1], '--cwd');
        assert.equal(parsed.args[2], spacedWsDir);
        assert.equal(parsed.stdin, '多行提示词\n保留 "引号"');
    } finally {
        if (process.platform === 'win32') {
            if (prevProfile === undefined) delete process.env.USERPROFILE;
            else process.env.USERPROFILE = prevProfile;
        } else {
            if (prevHome === undefined) delete process.env.HOME;
            else process.env.HOME = prevHome;
        }
        await runner.shutdown({ cancelRunning: true });
        await fs.rm(baseDir, { recursive: true, force: true });
    }
});

test('S3.1 minimax-code 外部节点通过 nodeRunner 闭环执行（stdin 传参 + 系统提示文件清理 + 会话续跑 + 制品发布）', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-mcode-e2e-'));
    const wsDir = path.join(tmpBase, 'workspace');
    const appDataDir = path.join(tmpBase, 'appData');
    await fs.mkdir(wsDir, { recursive: true });
    await fs.mkdir(appDataDir, { recursive: true });

    const scriptPath = path.join(tmpBase, 'fake-mcode-cli.cjs');
    await fs.writeFile(scriptPath, `
const fs = require('fs');
const args = process.argv.slice(2);
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
    const stdinText = Buffer.concat(chunks).toString('utf8');
    const idxSys = args.indexOf('--append-system-prompt-file');
    const sysText = idxSys >= 0 ? fs.readFileSync(args[idxSys + 1], 'utf8') : '';
    const idxSess = args.indexOf('--session');
    const prevSess = idxSess >= 0 ? args[idxSess + 1] : '';
    const nextSess = prevSess || 'sess_mcode_round1';
    const answer = [
        '已完成分析，收到系统约束长度=' + sysText.length + '，收到指令=' + stdinText.includes('请审查战斗系统'),
        '会话=' + nextSess,
        '<<<[BLUEPRINT_PUBLISH_ARTIFACT]>>>',
        JSON.stringify({ kind: 'spec', name: 'mcode_combat_review', path: 'docs/combat-review.md', summary: '战斗系统审计结论' }),
        '<<<[END_BLUEPRINT_PUBLISH_ARTIFACT]>>>',
    ].join('\\n');
    console.log(JSON.stringify({ schemaVersion: 1, type: 'session.started', sessionId: nextSess }));
    console.log(JSON.stringify({ schemaVersion: 1, type: 'item.started', item: { id: 'i1:t0', type: 'tool_call', toolCall: { name: 'bash' } } }));
    console.log(JSON.stringify({ schemaVersion: 1, type: 'item.updated', item: { id: 'i1:msg', type: 'agent_message', contentDelta: answer } }));
    console.log(JSON.stringify({ schemaVersion: 1, type: 'item.completed', item: { id: 'i1:msg', type: 'agent_message', content: answer } }));
    console.log(JSON.stringify({ schemaVersion: 1, type: 'exec.completed', result: { schemaVersion: 1, type: 'exec.result', sessionId: nextSess, status: 'succeeded', output: answer } }));
});
    `.trim(), 'utf8');

    const fakeMcode = process.platform === 'win32'
        ? path.join(tmpBase, 'mcode.cmd')
        : path.join(tmpBase, 'mcode');
    const binContent = process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`
        : `#!/usr/bin/env sh\n"${process.execPath}" "${scriptPath}" "$@"\n`;
    await fs.writeFile(fakeMcode, binContent, 'utf8');
    if (process.platform !== 'win32') await fs.chmod(fakeMcode, 0o755);

    const histories = new Map();
    const historyKey = (scope) => `${scope.itemType}:${scope.itemId}:${scope.topicId}`;
    const historyQueue = {
        async read(scope) { return histories.get(historyKey(scope)) || []; },
        async mutate(scope, fn) {
            const k = historyKey(scope);
            const cur = [...(histories.get(k) || [])];
            const next = await fn(cur);
            histories.set(k, Array.isArray(next) ? next : cur);
            return histories.get(k);
        },
        async run(_scope, fn) { return fn(); },
    };
    let topicSeq = 0;
    const createTopic = async ({ agentId, topicName }) => {
        topicSeq += 1;
        const scope = { itemType: 'agent', itemId: agentId, topicId: `topic_mc_${topicSeq}` };
        histories.set(historyKey(scope), []);
        return { success: true, scope, topic: { id: scope.topicId, name: topicName } };
    };
    const admissionCalls = [];
    const admission = {
        async submit(payload) {
            admissionCalls.push(payload);
            const k = historyKey(payload.scope);
            const cur = histories.get(k) || [];
            cur.push(payload.message);
            histories.set(k, cur);
            return { accepted: true, via: 'mock' };
        },
    };
    const events = [];
    const runner = createNodeRunner({
        getTopicAdmission: () => admission,
        getHistoryQueue: () => historyQueue,
        mcodeCommand: fakeMcode,
        emitEvent: (ev) => events.push(ev),
    });

    try {
        const work = await projectStore.createWork({
            workspace: { id: 'ws_mc', alias: 'MC', path: wsDir },
            name: 'MCode 闭环验证',
            controllerAgentId: 'agent_nova',
            controllerAgentName: 'Nova',
            createTopic,
            appDataRoot: appDataDir,
        });
        const added = await projectStore.addExternalNode({
            workspacePath: wsDir,
            workId: work.id,
            name: '战斗系统审计',
            adapter: 'mcode', // 测试 mcode -> minimax-code 别名规范化
            mode: 'analyze',
            agentId: '_blueprint_agy',
            createTopic,
            appDataRoot: appDataDir,
        });
        assert.equal(added.node.external.adapter, 'minimax-code');
        assert.match(added.node.topicTitle, /\[MINIMAX-CODE\]/);
        runner.syncWork(added.state);

        await runner.startNode({
            workspacePath: wsDir,
            workId: work.id,
            nodeId: added.node.id,
            promptText: '请审查战斗系统',
        });

        await waitFor(async () => {
            const st = await projectStore.readWorkState(wsDir, work.id);
            const nd = st.nodes.find((n) => n.id === added.node.id);
            return nd?.external?.lastJobStatus === 'completed'
                && nd.external?.sessionId === 'sess_mcode_round1'
                && nd.status !== 'running'
                && nd.status !== 'queued'
                ? st
                : null;
        });
        const firstJobId = (await projectStore.readWorkState(wsDir, work.id))
            .nodes.find((n) => n.id === added.node.id)?.external?.lastJobId;

        // 第二轮续跑应通过 --session sess_mcode_round1 恢复会话
        await runner.resumeNode({
            workspacePath: wsDir,
            workId: work.id,
            nodeId: added.node.id,
        });
        await waitFor(async () => {
            const k = historyKey({
                itemType: 'agent',
                itemId: added.node.agentId,
                topicId: added.node.topicId,
            });
            const msgs = histories.get(k) || [];
            const extReplies = msgs.filter((m) => m.role === 'assistant');
            const st = await projectStore.readWorkState(wsDir, work.id);
            const nd = st.nodes.find((n) => n.id === added.node.id);
            return extReplies.length >= 2
                && nd?.external?.lastJobId !== firstJobId
                && nd?.external?.lastJobStatus === 'completed'
                && nd.status !== 'running'
                && nd.status !== 'queued'
                && msgs.some((m) => String(m.content).includes('会话=sess_mcode_round1'))
                ? extReplies
                : null;
        });

        const finalState = await projectStore.readWorkState(wsDir, work.id);
        assert.equal(finalState.artifacts.length, 1);
        assert.equal(finalState.artifacts[0].name, 'mcode_combat_review');

        // 外部节点自身话题绝不能把工作单/回执经 admission 唤醒 LLM（允许总控话题收到 triggerPolicy='none' 的回执）
        assert.equal(
            admissionCalls.filter((c) => c.scope?.topicId === added.node.topicId).length,
            0
        );
        assert.ok(admissionCalls.every((c) => c.triggerPolicy === 'none'));

        // 临时系统提示词文件在执行结束后应已自动清理
        const promptsDir = path.join(projectStore.getWorkDir(wsDir, work.id), 'jobs', 'prompts');
        const leftoverFiles = await fs.readdir(promptsDir).catch(() => []);
        assert.equal(leftoverFiles.length, 0);

        // 控制话题中应产生带 MCODE 标识的回执
        const ctrlMsgs = histories.get(historyKey({
            itemType: 'agent',
            itemId: finalState.controlTopic.agentId,
            topicId: finalState.controlTopic.topicId,
        })) || [];
        assert.ok(ctrlMsgs.some((m) => String(m.name || '').includes('MCODE')));
        assert.ok(events.some((e) => e.type === 'stream-event' && e.payload?.context?.agentName === 'MCODE'));
    } finally {
        runner.clear();
        await fs.rm(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }).catch(() => {});
    }
});
