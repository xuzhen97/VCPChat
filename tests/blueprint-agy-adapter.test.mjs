// 蓝图外部执行器 agy 适配器单元测试（S2.2）
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const {
    AGY_MODES,
    AGY_EFFORTS,
    probeAgyAvailability,
    parseAgyModelsOutput,
    listAgyModels,
    modelSupportsEffortFlag,
    resolveAgyExecutionMode,
    buildAgyCliArgs,
    buildAgyTaskPrompt,
    parseAgyStreamOutput,
    createAgyStreamParser,
} = require('../modules/blueprint/agyAdapter.js');

test('resolveAgyExecutionMode 与 buildAgyCliArgs 构造完整 headless 参数', () => {
    assert.deepEqual(AGY_MODES, ['analyze', 'patch', 'write']);
    assert.deepEqual(AGY_EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(resolveAgyExecutionMode('analyze'), 'plan');
    assert.equal(resolveAgyExecutionMode('patch'), 'plan');
    assert.equal(resolveAgyExecutionMode('write'), 'auto');

    const baseDir = path.resolve(os.tmpdir(), 'bp-agy-dir-a');
    const args = buildAgyCliArgs({
        mode: 'write',
        model: 'claude-opus-4-6',
        effort: 'high',
        timeoutSec: 180,
        sessionId: 'conv_abc_123',
        skipPermissions: true,
        outputFormat: 'stream-json',
        addDirs: [baseDir, `${baseDir}${path.sep}`],
        promptArg: '请执行重构',
    });

    assert.deepEqual(args, [
        '--output-format', 'stream-json',
        '--mode', 'auto',
        '--print-timeout', '180s',
        '--model', 'claude-opus-4-6',
        '--effort', 'high',
        '--resume', 'conv_abc_123',
        '--dangerously-skip-permissions',
        '--add-dir', baseDir,
        '--print=请执行重构',
    ]);

    const emptyPromptArgs = buildAgyCliArgs({ mode: 'analyze', outputFormat: 'stream-json' });
    assert.equal(emptyPromptArgs[0], '--output-format');
    assert.equal(emptyPromptArgs[emptyPromptArgs.length - 1], '--print');

    // 自带强度后缀或 orchestrator 模型自动省略 --effort，避免 agy 拒绝执行
    assert.equal(modelSupportsEffortFlag('gemini-4-neon-high'), false);
    assert.equal(modelSupportsEffortFlag('gemini-pro-orchestrator'), false);
    assert.equal(modelSupportsEffortFlag('gemini-4-custom'), true);
    const builtInArgs = buildAgyCliArgs({
        mode: 'analyze',
        model: 'gemini-4-neon-high',
        effort: 'medium',
    });
    assert.ok(!builtInArgs.includes('--effort'));
    const defaultNoEffort = buildAgyCliArgs({ mode: 'analyze' });
    assert.ok(!defaultNoEffort.includes('--effort'));
});

test('buildAgyTaskPrompt 注入模式约束、依赖制品、过期警告与协作块协议', () => {
    const prompt = buildAgyTaskPrompt({
        work: {
            id: 'work_1',
            name: '农田demo',
            goal: '完成风格契约',
            workspace: { alias: 'Farm', path: 'D:\\ws\\farm' },
        },
        node: {
            id: 'node_1',
            code: 'N1',
            name: '程序重构',
            description: '重构控制器代码',
            forgeProjectId: 'pf_123',
            staleReasons: [
                { artifactName: '风格规范', path: 'art/style.md', fromVersion: 1, toVersion: 2 },
            ],
        },
        inputArtifacts: [
            { name: '主线规则', version: 3, path: 'docs/rules.md', summary: '核心循环规则' },
        ],
        userPrompt: '请整理脚本目录结构',
        mode: 'analyze',
    });

    assert.match(prompt, /只读分析模式 \(analyze\)/);
    assert.match(prompt, /关联 V 工程 projectId：pf_123/);
    assert.match(prompt, /v1 → v2/);
    assert.match(prompt, /docs\/rules\.md/);
    assert.match(prompt, /请整理脚本目录结构/);
    assert.match(prompt, /BLUEPRINT_PUBLISH_ARTIFACT/);
    assert.match(prompt, /BLUEPRINT_SEND_NOTE/);
    assert.match(prompt, /BLUEPRINT_ASK_USER/);
});

test('parseAgyStreamOutput 解析 NDJSON 事件流、工具轨迹、密钥脱敏并支持纯文本回退', () => {
    const ndjson = [
        JSON.stringify({ type: 'system', session_id: 'sess_agy_99' }),
        JSON.stringify({ type: 'tool_use', name: 'read_file', id: 'tc1' }),
        JSON.stringify({ type: 'content_block_delta', delta: { text: '部分' } }),
        JSON.stringify({
            type: 'result',
            conversation_id: 'sess_agy_99',
            result: '已完成分析，token sk-abcdefghijklmnopqrstuvwxyz123456 不可泄露',
            usage: { input_tokens: 10, output_tokens: 20 },
        }),
        '=== 完成 exitCode=0 durationMs=120 ===',
    ].join('\n');

    const parsed = parseAgyStreamOutput(ndjson);
    assert.equal(parsed.sessionId, 'sess_agy_99');
    assert.deepEqual(parsed.toolCalls, ['read_file']);
    assert.equal(parsed.parsedJsonLines, 4);
    assert.deepEqual(parsed.usage, { input_tokens: 10, output_tokens: 20 });
    assert.doesNotMatch(parsed.text, /sk-abcdefghijklmnopqrstuvwxyz123456/);
    assert.match(parsed.text, /\*\*\*MASKED\*\*\*/);

    const fallback = parseAgyStreamOutput('普通文本输出行1\n普通文本输出行2\n=== 完成 exitCode=0 durationMs=5 ===');
    assert.equal(fallback.parsedJsonLines, 0);
    assert.equal(fallback.text, '普通文本输出行1\n普通文本输出行2');

    // 实机 agy.EXE 1.5.18 NDJSON 事件流（init + step_update + result）
    const realShape = parseAgyStreamOutput([
        JSON.stringify({ event: 'init', conversation_id: '0f91b2d2-03b9-4d7e-a0e4-fede4dee195f' }),
        JSON.stringify({ event: 'step_update', step_update: { conversation_id: '0f91b2d2-03b9-4d7e-a0e4-fede4dee195f', step_type: 'tool', tool_name: 'view_file' } }),
        JSON.stringify({ event: 'step_update', step_update: { conversation_id: '0f91b2d2-03b9-4d7e-a0e4-fede4dee195f', step_type: 'agent_response', text_delta: 'OK\n' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: '0f91b2d2-03b9-4d7e-a0e4-fede4dee195f', status: 'SUCCESS', response: 'OK\n', usage: { input_tokens: 14, output_tokens: 2, total_tokens: 16 } } }),
    ].join('\n'));
    assert.equal(realShape.sessionId, '0f91b2d2-03b9-4d7e-a0e4-fede4dee195f');
    assert.deepEqual(realShape.toolCalls, ['view_file']);
    assert.equal(realShape.text, 'OK');
    assert.deepEqual(realShape.usage, { input_tokens: 14, output_tokens: 2, total_tokens: 16 });
    assert.deepEqual(realShape.errors, []);

    const realErrShape = parseAgyStreamOutput(JSON.stringify({
        event: 'result',
        result: { conversation_id: 'c1', status: 'ERROR', response: '', error: 'model not found' },
    }));
    assert.deepEqual(realErrShape.errors, ['model not found']);
});

test('probeAgyAvailability 可探测自定义脚本版本并对缺失命令返回不可用', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-agy-probe-'));
    try {
        const fakeBin = process.platform === 'win32'
            ? path.join(tmpDir, 'agy-fake.cmd')
            : path.join(tmpDir, 'agy-fake');
        const body = process.platform === 'win32'
            ? '@echo off\r\necho 1.5.18-test\r\n'
            : '#!/usr/bin/env sh\necho "1.5.18-test"\n';
        await fs.writeFile(fakeBin, body, 'utf8');
        if (process.platform !== 'win32') await fs.chmod(fakeBin, 0o755);

        const ok = await probeAgyAvailability({ bin: fakeBin, cwd: tmpDir });
        assert.equal(ok.available, true);
        assert.match(ok.versionOutput, /1\.5\.18-test/);

        const miss = await probeAgyAvailability({ bin: path.join(tmpDir, 'nonexistent-agy-bin'), cwd: tmpDir });
        assert.equal(miss.available, false);
        assert.ok(miss.error);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('parseAgyModelsOutput 与 listAgyModels 解析 agy models 列表输出', async () => {
    const parsed = parseAgyModelsOutput([
        'Fetching available models...',
        'gemini-4-neon-high\tGemini 4 Neon (High)',
        'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
        'gemini-4-neon-high\tGemini 4 Neon (High)',
    ].join('\n'));
    assert.deepEqual(parsed, [
        { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { id: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
    ]);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-agy-models-'));
    try {
        const script = path.join(tmpDir, 'fake-models.cjs');
        await fs.writeFile(script, [
            'console.error("Fetching available models...");',
            'console.log("gemini-4-carbon-medium\\tGemini 4 Carbon (Medium)");',
            'console.log("claude-opus-5-5-high\\tClaude Opus 5.5 (High)");',
        ].join('\n'), 'utf8');
        const fakeBin = process.platform === 'win32'
            ? path.join(tmpDir, 'agy-models.cmd')
            : path.join(tmpDir, 'agy-models');
        const body = process.platform === 'win32'
            ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
            : `#!/usr/bin/env sh\n"${process.execPath}" "${script}" "$@"\n`;
        await fs.writeFile(fakeBin, body, 'utf8');
        if (process.platform !== 'win32') await fs.chmod(fakeBin, 0o755);

        const res = await listAgyModels({ bin: fakeBin, cwd: tmpDir });
        assert.equal(res.success, true);
        assert.deepEqual(res.models, [
            { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
            { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
        ]);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('createAgyStreamParser 增量行缓冲解析并去重重复 tool step_index', () => {
    const tools = [];
    const deltas = [];
    const results = [];
    const parser = createAgyStreamParser({
        onToolStep: (step) => tools.push(step.toolName),
        onTextDelta: (d) => deltas.push(d),
        onResult: (r) => results.push(r),
    });

    const lines = [
        JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', tool_name: 'view_file', state: 'ACTIVE' } }),
        JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', tool_name: 'view_file', state: 'DONE' } }),
        JSON.stringify({ event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', text_delta: '第一段' } }),
        JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '第一段' } }),
    ].join('\n') + '\n';

    const cut1 = 42;
    const cut2 = lines.length - 15;
    parser.pushChunk(lines.slice(0, cut1));
    parser.pushChunk(lines.slice(cut1, cut2));
    parser.pushChunk(lines.slice(cut2));
    parser.flush();

    assert.deepEqual(tools, ['view_file']);
    assert.deepEqual(deltas, ['第一段']);
    assert.equal(results.length, 1);
    assert.equal(results[0].status, 'SUCCESS');
});

test('S2.4 buildAgyTaskPrompt 为外部节点注入大师卡与技能包提示', () => {
    const prompt = buildAgyTaskPrompt({
        work: { id: 'w1', name: '工程', workspace: { alias: 'Repo', path: 'D:/repo' } },
        node: { id: 'n1', code: 'N1', name: '后端接口' },
        resolvedPacks: {
            master: { kind: 'master', id: 'master_fullstack_engineer', name: '核心模块工程师', content: '先写接口契约再编码。' },
            skills: [{ kind: 'skill', id: 'skill_test', name: '回归自检', content: '提交前跑完 npm run test:features。' }],
        },
        userPrompt: '实现 S2.4',
        mode: 'write',
    });
    assert.match(prompt, /\[专家大师卡：核心模块工程师 \(master_fullstack_engineer\)\]/);
    assert.match(prompt, /先写接口契约再编码/);
    assert.match(prompt, /技能「回归自检」\(skill_test\)/);
    assert.match(prompt, /提交前跑完 npm run test:features/);
});
