'use strict';

// M4 Claude Code 外部 CLI 适配器（CC BY-NC-SA 4.0 原创实现）：
// - 封装 claude -p --output-format stream-json --verbose / --resume

const {
    buildExternalTaskSections,
    extractTextFromContent,
    stripRunnerBoundaryFooter,
} = require('./externalPromptUtils');
const { probeCliBinary, redactSecrets } = require('./externalRunner');

function resolveClaudePermissionMode(mode) {
    return mode === 'write' || mode === 'patch' ? 'acceptEdits' : 'plan';
}

function buildClaudeCliArgs({
    mode = 'analyze',
    model = '',
    sessionId = '',
} = {}) {
    const args = [
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--permission-mode', resolveClaudePermissionMode(mode),
    ];
    if (model && typeof model === 'string' && model.trim()) {
        args.push('--model', model.trim());
    }
    if (sessionId && typeof sessionId === 'string' && sessionId.trim()) {
        args.push('--resume', sessionId.trim());
    }
    return args;
}

function buildClaudeTaskPrompt({ work, node, promptText = '', resolvedPacks = null } = {}) {
    const mode = node?.external?.mode || 'analyze';
    const sections = buildExternalTaskSections({
        work,
        node,
        mode,
        promptText,
        resolvedPacks,
        roleHeader: '[蓝图外部节点 · Claude Code CLI 执行契约]',
    });
    return sections.join('\n');
}

function createClaudeStreamParser() {
    let buffer = '';
    let sessionId = '';
    let assistantText = '';
    let resultText = '';
    const toolEvents = [];

    function pushLine(line) {
        const trimmed = line.trim();
        if (!trimmed) return [];
        const emitted = [];
        try {
            const obj = JSON.parse(trimmed);
            if (obj.session_id) sessionId = String(obj.session_id);
            if (obj.type === 'system' && obj.subtype === 'init') {
                emitted.push({ type: 'init', sessionId });
            } else if (obj.type === 'assistant' && obj.message) {
                const content = obj.message.content;
                if (Array.isArray(content)) {
                    for (const part of content) {
                        if (part?.type === 'text' && part.text) {
                            assistantText = assistantText ? `${assistantText}\n${part.text}` : part.text;
                            emitted.push({ type: 'delta', text: part.text });
                        } else if (part?.type === 'tool_use') {
                            toolEvents.push({ name: String(part.name || 'tool'), status: 'called' });
                            emitted.push({ type: 'tool', name: String(part.name || 'tool'), status: 'called' });
                        }
                    }
                } else {
                    const txt = extractTextFromContent(content);
                    if (txt) {
                        assistantText = assistantText ? `${assistantText}\n${txt}` : txt;
                        emitted.push({ type: 'delta', text: txt });
                    }
                }
            } else if (obj.type === 'result') {
                if (typeof obj.result === 'string' && obj.result.trim()) {
                    resultText = obj.result.trim();
                }
                emitted.push({ type: 'result', sessionId });
            }
        } catch {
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
            const finalBody = resultText || assistantText;
            return {
                sessionId,
                text: redactSecrets(finalBody.trim()),
                toolEvents: [...toolEvents],
            };
        },
    };
}

function parseClaudeStreamOutput(rawOutput) {
    const parser = createClaudeStreamParser();
    parser.push(rawOutput);
    parser.flush();
    return parser.getState();
}

async function probeClaudeAvailability({ binPath = 'claude', env } = {}) {
    return probeCliBinary({ command: binPath || 'claude', args: ['--version'], env });
}

module.exports = {
    resolveClaudePermissionMode,
    buildClaudeCliArgs,
    buildClaudeTaskPrompt,
    createClaudeStreamParser,
    parseClaudeStreamOutput,
    probeClaudeAvailability,
};
