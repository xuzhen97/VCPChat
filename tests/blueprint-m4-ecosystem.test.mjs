import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const codexAdapter = require('../modules/blueprint/codexAdapter.js');
const claudeAdapter = require('../modules/blueprint/claudeCodeAdapter.js');
const workMetrics = require('../modules/blueprint/workMetrics.js');
const projectStore = require('../modules/blueprint/projectStore.js');
const { handleMcpMessage, MCP_TOOLS } = await import('../modules/blueprint/blueprintMcpServer.mjs');

test('M4 codexAdapter：参数构造、JSONL 流式解析、纯文本回退与密钥脱敏', () => {
    const args1 = codexAdapter.buildCodexCliArgs({ mode: 'analyze', model: 'gpt-5-codex', cwd: 'D:/repo' });
    assert.deepEqual(args1, ['exec', '--json', '--sandbox', 'read-only', '--model', 'gpt-5-codex', '-C', 'D:/repo', '-']);
    const args2 = codexAdapter.buildCodexCliArgs({ mode: 'write', sessionId: 'thr_123' });
    assert.deepEqual(args2, ['exec', 'resume', 'thr_123', '--json', '-']);

    const parsed = codexAdapter.parseCodexStreamOutput([
        JSON.stringify({ type: 'thread.started', thread_id: 'thr_abc' }),
        JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'npm test', status: 'completed' } }),
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '测试全部通过，sk-secret1234567890123456' } }),
        JSON.stringify({ type: 'turn.completed' }),
    ].join('\n'));
    assert.equal(parsed.sessionId, 'thr_abc');
    assert.equal(parsed.toolEvents.length, 1);
    assert.match(parsed.text, /测试全部通过/);
    assert.doesNotMatch(parsed.text, /sk-secret1234567890123456/);
});

test('M4 claudeCodeAdapter：参数构造、stream-json 解析与会话续跑', () => {
    const args = claudeAdapter.buildClaudeCliArgs({ mode: 'write', model: 'claude-sonnet-4', sessionId: 'ses_9' });
    assert.deepEqual(args, ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--model', 'claude-sonnet-4', '--resume', 'ses_9']);

    const parsed = claudeAdapter.parseClaudeStreamOutput([
        JSON.stringify({ type: 'system', subtype: 'init', session_id: 'ses_9' }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }, { type: 'text', text: '已完成修改' }] } }),
        JSON.stringify({ type: 'result', session_id: 'ses_9', result: '最终结论：全部完成' }),
    ].join('\n'));
    assert.equal(parsed.sessionId, 'ses_9');
    assert.equal(parsed.toolEvents.length, 1);
    assert.equal(parsed.text, '最终结论：全部完成');
});

test('M4 blueprintMcpServer：initialize / tools/list / tools/call 标准 JSON-RPC 闭环', async () => {
    const initRes = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' }, async () => ({}));
    assert.equal(initRes.result.serverInfo.name, 'vcpchat-blueprint-mcp');

    const listRes = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, async () => ({}));
    assert.equal(listRes.result.tools.length, MCP_TOOLS.length);

    let captured = null;
    const callRes = await handleMcpMessage({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'blueprint_send_note', arguments: { to_node: 'N2', content: '请对齐字段' } },
    }, async (command, args) => {
        captured = { command, args };
        return { success: true, noteId: 'note_1' };
    });
    assert.equal(captured.command, 'SendNote');
    assert.equal(captured.args.to_node, 'N2');
    assert.equal(callRes.result.isError, false);
    assert.match(callRes.result.content[0].text, /note_1/);
});

test('M4 workMetrics：并集工时去重并发耗时、落盘记录与 autoStopMinutes 护栏判定', async () => {
    const intervals = [
        { nodeId: 'n1', startMs: 0, endMs: 60000 },
        { nodeId: 'n2', startMs: 30000, endMs: 90000 }, // 与 n1 重叠 30s -> 并集应为 90s
        { nodeId: 'n3', startMs: 120000, endMs: 180000 }, // 独立 60s -> 总计 150s (2.5m)
    ];
    const totalMs = workMetrics.computeTotalWorkMs(intervals);
    assert.equal(totalMs, 150000);

    const stopCheck1 = workMetrics.evaluateAutoStop({ totalMs, autoStopMinutes: 3 });
    assert.equal(stopCheck1.shouldStop, false);
    const stopCheck2 = workMetrics.evaluateAutoStop({ totalMs, autoStopMinutes: 2 });
    assert.equal(stopCheck2.shouldStop, true);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-m4-metrics-'));
    try {
        await workMetrics.recordIntervalStart(dir, 'n1', 1000);
        await workMetrics.recordIntervalEnd(dir, 'n1', 61000);
        const loaded = await workMetrics.readMetrics(dir);
        assert.equal(workMetrics.computeTotalWorkMs(loaded.intervals), 60000);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }

    assert.equal(projectStore.EXTERNAL_ADAPTERS.has('codex'), true);
    assert.equal(projectStore.EXTERNAL_ADAPTERS.has('claude-code'), true);
});
