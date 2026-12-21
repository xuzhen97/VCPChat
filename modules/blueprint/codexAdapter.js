'use strict';

// M4 Codex 外部 CLI 适配器（CC BY-NC-SA 4.0 原创实现）：
// - 封装 codex exec --json / resume，与 agyAdapter / minimaxCodeAdapter 保持一致接口契约

const {
    buildExternalTaskSections,
    extractTextFromContent,
    stripRunnerBoundaryFooter,
} = require('./externalPromptUtils');
const { probeCliBinary, redactSecrets } = require('./externalRunner');

function resolveCodexSandbox(mode) {
    return mode === 'write' || mode === 'patch' ? 'workspace-write' : 'read-only';
}

function buildCodexCliArgs({
    mode = 'analyze',
    model = '',
    sessionId = '',
    cwd = '',
} = {}) {
    const cleanSession = typeof sessionId === 'string' ? sessionId.trim() : '';
    const args = cleanSession
        ? ['exec', 'resume', cleanSession, '--json']
        : ['exec', '--json', '--sandbox', resolveCodexSandbox(mode)];
    if (model && typeof model === 'string' && model.trim()) {
        args.push('--model', model.trim());
    }
    if (!cleanSession && cwd && typeof cwd === 'string' && cwd.trim()) {
        args.push('-C', cwd.trim());
    }
    args.push('-');
    return args;
}

function buildCodexTaskPrompt({ work, node, promptText = '', resolvedPacks = null } = {}) {
    const mode = node?.external?.mode || 'analyze';
    const sections = buildExternalTaskSections({
        work,
        node,
        mode,
        promptText,
        resolvedPacks,
        roleHeader: '[蓝图外部节点 · Codex CLI 执行契约]',
    });
    return sections.join('\n');
}

function createCodexStreamParser() {
    let buffer = '';
    let sessionId = '';
    let assistantText = '';
    const toolEvents = [];

    function pushLine(line) {
        const trimmed = line.trim();
        if (!trimmed) return [];
        const emitted = [];
        try {
            const obj = JSON.parse(trimmed);
            if (obj.type === 'thread.started' && obj.thread_id) {
                sessionId = String(obj.thread_id);
                emitted.push({ type: 'init', sessionId });
            } else if (obj.type === 'item.completed' && obj.item) {
                const it = obj.item;
                if (it.type === 'agent_message') {
                    const txt = extractTextFromContent(it.text || it.content || '');
                    if (txt) {
                        assistantText = assistantText ? `${assistantText}\n${txt}` : txt;
                        emitted.push({ type: 'delta', text: txt });
                    }
                } else if (it.type === 'command_execution' || it.type === 'mcp_tool_call') {
                    const name = it.command || it.tool || it.type;
                    toolEvents.push({ name: String(name), status: it.status || 'completed' });
                    emitted.push({ type: 'tool', name: String(name), status: it.status || 'completed' });
                }
            } else if (obj.type === 'turn.completed') {
                emitted.push({ type: 'result', sessionId });
            }
        } catch {
            // 非 JSON 行作纯文本回退
            const clean = stripRunnerBoundaryFooter(trimmed);
            if (clean) {
                assistantText = assistantText ? `${assistantText}\n${clean}` : clean;
                emitted.push({ type: 'delta', text: clean });
            }
        }
        return emitted;
    }

    return {
        push(chunk) {
            buffer += String(chunk || '');
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            const out = [];
            for (const line of lines) out.push(...pushLine(line));
            return out;
        },
        flush() {
            const out = buffer ? pushLine(buffer) : [];
            buffer = '';
            return out;
        },
        getState() {
            return {
                sessionId,
                text: redactSecrets(assistantText.trim()),
                toolEvents: [...toolEvents],
            };
        },
    };
}

function parseCodexStreamOutput(rawOutput) {
    const parser = createCodexStreamParser();
    parser.push(rawOutput);
    parser.flush();
    return parser.getState();
}

async function probeCodexAvailability({ binPath = 'codex', env } = {}) {
    return probeCliBinary({ command: binPath || 'codex', args: ['--version'], env });
}

module.exports = {
    resolveCodexSandbox,
    buildCodexCliArgs,
    buildCodexTaskPrompt,
    createCodexStreamParser,
    parseCodexStreamOutput,
    probeCodexAvailability,
};
