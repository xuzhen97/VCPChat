'use strict';

/**
 * 蓝图外部执行器 agy（Antigravity CLI）适配器（S2.2）
 *
 * Adapted from VCPToolBox Plugin/AICodeWorker (CC BY-NC-SA 4.0)
 * Rewritten for local agy.exe (1.5.x) headless execution:
 * - probeAgyAvailability: 检测本机 agy 可执行文件及版本
 * - buildAgyCliArgs: 构造 --print / --output-format stream-json / --mode / --resume / --add-dir / --dangerously-skip-permissions 参数
 * - buildAgyTaskPrompt: 构造包含蓝图上下文、工作模式约束与协作协议块的完整任务单
 * - parseAgyStreamOutput: 解析 stream-json NDJSON 事件流（提取 sessionId、正文回答、工具轨迹、错误信息），兼容纯文本回退
 */

const path = require('path');
const { checkCliBinary, buildIsolatedEnv, redactSecrets } = require('./externalRunner');
const {
    buildExternalTaskSections,
    extractTextFromContent,
    stripRunnerBoundaryFooter,
} = require('./externalPromptUtils');

const AGY_MODES = Object.freeze(['analyze', 'patch', 'write']);
const AGY_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

function probeAgyAvailability({ bin = 'agy', cwd = process.cwd(), proxyUrl = '', env = {} } = {}) {
    const cleanBin = typeof bin === 'string' && bin.trim() ? bin.trim() : 'agy';
    const isolatedEnv = buildIsolatedEnv({ envOverrides: env, proxyUrl, stripHostApiKeys: true });
    return checkCliBinary(cleanBin, { cwd, env: isolatedEnv, versionArgs: ['--version'], timeoutMs: 5000 });
}

function parseAgyModelsOutput(rawText = '') {
    const models = [];
    const seen = new Set();
    const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/^fetching\b/i.test(line)) continue;
        let id = '';
        let name = '';
        const tabIdx = line.indexOf('\t');
        if (tabIdx > 0) {
            id = line.slice(0, tabIdx).trim();
            name = line.slice(tabIdx + 1).trim();
        } else {
            const wsMatch = /^([A-Za-z0-9._:/-]+)\s{2,}(.+)$/.exec(line) || /^([A-Za-z0-9._:/-]+)$/.exec(line);
            if (!wsMatch) continue;
            id = wsMatch[1].trim();
            name = (wsMatch[2] || id).trim();
        }
        if (!id || seen.has(id) || /\s/.test(id)) continue;
        seen.add(id);
        models.push({ id, name: name || id });
    }
    return models;
}

async function listAgyModels({
    bin = 'agy',
    cwd = process.cwd(),
    proxyUrl = '',
    env = {},
    timeoutMs = 12000,
} = {}) {
    const cleanBin = typeof bin === 'string' && bin.trim() ? bin.trim() : 'agy';
    const isolatedEnv = buildIsolatedEnv({ envOverrides: env, proxyUrl, stripHostApiKeys: true });
    const res = await checkCliBinary(cleanBin, {
        cwd,
        env: isolatedEnv,
        versionArgs: ['models'],
        timeoutMs,
    });
    if (!res.available) {
        return {
            success: false,
            models: [],
            resolvedPath: res.resolvedPath || '',
            error: res.error || '获取 agy 模型列表失败',
        };
    }
    const models = parseAgyModelsOutput(res.versionOutput || '');
    return {
        success: true,
        models,
        resolvedPath: res.resolvedPath || '',
    };
}

function resolveAgyExecutionMode(mode = 'analyze') {
    if (mode === 'write') return 'auto';
    if (mode === 'patch') return 'plan';
    return 'plan';
}

function modelSupportsEffortFlag(model = '') {
    const clean = typeof model === 'string' ? model.trim() : '';
    if (!clean) return true;
    // agy 多数模型 ID 已内嵌 -low/-medium/-high/-xhigh，或类似 orchestrator 不接受 --effort
    if (/-(?:low|medium|high|xhigh|max)$/i.test(clean)) return false;
    if (/^gemini-pro-orchestrator/i.test(clean)) return false;
    return true;
}

function buildAgyCliArgs({
    mode = 'analyze',
    model = '',
    effort = '',
    timeoutSec = 600,
    sessionId = '',
    skipPermissions = true,
    outputFormat = 'stream-json',
    addDirs = [],
    promptArg = '',
} = {}) {
    const args = [];
    args.push('--output-format', outputFormat || 'stream-json');
    args.push('--mode', resolveAgyExecutionMode(mode));

    const sec = Number.parseInt(timeoutSec, 10);
    if (Number.isFinite(sec) && sec > 0) {
        args.push('--print-timeout', `${sec}s`);
    }
    if (typeof model === 'string' && model.trim()) {
        args.push('--model', model.trim());
    }
    if (typeof effort === 'string' && AGY_EFFORTS.includes(effort.trim()) && modelSupportsEffortFlag(model)) {
        args.push('--effort', effort.trim());
    }
    if (typeof sessionId === 'string' && sessionId.trim()) {
        args.push('--resume', sessionId.trim());
    }
    if (skipPermissions !== false) {
        args.push('--dangerously-skip-permissions');
    }
    const cleanDirs = [...new Set(
        (Array.isArray(addDirs) ? addDirs : [])
            .filter((d) => typeof d === 'string' && d.trim())
            .map((d) => path.resolve(d.trim()))
    )];
    for (const dir of cleanDirs) {
        args.push('--add-dir', dir);
    }
    // agy.EXE 的 --print 会把紧随其后的参数当成 prompt，因此放到所有选项末尾并采用 --print=<prompt>
    if (typeof promptArg === 'string' && promptArg.trim()) {
        args.push(`--print=${promptArg}`);
    } else {
        args.push('--print');
    }
    return args;
}

function buildAgyTaskPrompt({
    work = {},
    node = {},
    userPrompt = '',
    inputArtifacts = [],
    mode = 'analyze',
    resolvedPacks = null,
} = {}) {
    return buildExternalTaskSections({
        adapterLabel: 'agy',
        work,
        node,
        userPrompt,
        inputArtifacts,
        mode,
        resolvedPacks,
    }).combinedText;
}

/**
 * 解析 `agy --output-format stream-json` 的 NDJSON 输出（并兼容普通纯文本回退）。
 * 自动去除执行器尾部追加的 `=== 完成 ... ===` 边界行，并对密钥进行脱敏。
 */
function parseAgyStreamOutput(rawText = '') {
    const cleaned = stripRunnerBoundaryFooter(rawText);

    if (!cleaned) {
        return {
            sessionId: '',
            text: '',
            toolCalls: [],
            errors: [],
            usage: null,
            parsedJsonLines: 0,
        };
    }

    let sessionId = '';
    let finalResultText = '';
    const assistantMessages = [];
    const deltaChunks = [];
    const plainLines = [];
    const toolCalls = [];
    const errors = [];
    let usage = null;
    let parsedJsonLines = 0;

    for (const rawLine of cleaned.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        if (!line.startsWith('{') || !line.endsWith('}')) {
            plainLines.push(rawLine);
            continue;
        }
        let obj;
        try {
            obj = JSON.parse(line);
        } catch {
            plainLines.push(rawLine);
            continue;
        }
        if (!obj || typeof obj !== 'object') continue;
        parsedJsonLines += 1;

        const sid = obj.conversationId
            || obj.conversation_id
            || obj.sessionId
            || obj.session_id
            || obj.step_update?.conversation_id
            || obj.result?.conversation_id;
        if (typeof sid === 'string' && sid.trim()) {
            sessionId = sid.trim();
        }
        const lineUsage = obj.usage || obj.result?.usage || obj.step_update?.usage;
        if (lineUsage && typeof lineUsage === 'object') {
            usage = lineUsage;
        }

        if (obj.event === 'init') {
            continue;
        }

        if (obj.event === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
            const step = obj.step_update;
            if (step.step_type === 'tool') {
                const toolName = step.tool_name || step.tool_info?.name || 'tool';
                toolCalls.push(String(toolName));
            } else if (step.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
                deltaChunks.push(step.text_delta);
            }
            continue;
        }

        if (obj.event === 'result' || obj.type === 'result') {
            const r = obj.result;
            if (r && typeof r === 'object' && !Array.isArray(r)) {
                if (typeof r.response === 'string' && r.response) {
                    finalResultText = r.response;
                }
                if (r.status === 'ERROR' || r.error) {
                    const errStr = typeof r.error === 'string' ? r.error : JSON.stringify(r.error || 'agy 执行返回 ERROR');
                    if (errStr) errors.push(errStr);
                }
                if (!finalResultText && Array.isArray(r.denied_actions) && r.denied_actions.length > 0) {
                    const deniedNames = r.denied_actions.map((d) => d?.display_name || d?.action).filter(Boolean).join('、');
                    errors.push(`agy 执行被权限策略拦截（${deniedNames || 'denied_actions'}）`);
                }
            } else {
                const resText = extractTextFromContent(r ?? obj.text ?? obj.message?.content ?? obj.output);
                if (resText) finalResultText = resText;
            }
            continue;
        }

        if (obj.type === 'error' || obj.error) {
            const errText = typeof obj.error === 'string'
                ? obj.error
                : (obj.error?.message || obj.message || JSON.stringify(obj.error || obj));
            if (errText) errors.push(String(errText));
            continue;
        }

        if (obj.type === 'tool_use' || obj.type === 'tool_call') {
            const toolName = obj.name || obj.tool_name || obj.tool?.name || 'tool';
            toolCalls.push(String(toolName));
            continue;
        }

        if (obj.type === 'assistant' || obj.role === 'assistant') {
            const msgText = extractTextFromContent(obj.message?.content ?? obj.content ?? obj.text);
            if (msgText) assistantMessages.push(msgText);
            continue;
        }

        if (obj.type === 'content_block_delta' || obj.type === 'delta' || obj.delta) {
            const dText = extractTextFromContent(obj.delta?.text ?? obj.delta?.content ?? obj.delta ?? obj.text);
            if (dText) deltaChunks.push(dText);
            continue;
        }

        if (typeof obj.text === 'string' && obj.text) {
            deltaChunks.push(obj.text);
        } else if (typeof obj.content === 'string' && obj.content) {
            deltaChunks.push(obj.content);
        }
    }

    let text = '';
    if (finalResultText) {
        text = finalResultText;
    } else if (assistantMessages.length > 0) {
        text = assistantMessages.join('\n\n');
    } else if (deltaChunks.length > 0) {
        text = deltaChunks.join('');
    } else if (plainLines.length > 0) {
        text = plainLines.join('\n');
    }

    return {
        sessionId,
        text: redactSecrets(text.trim()),
        toolCalls: [...new Set(toolCalls)],
        errors: errors.map((e) => redactSecrets(e)),
        usage,
        parsedJsonLines,
    };
}

/**
 * 状态化流式 NDJSON 行解析器：实时将 agy.EXE 的 stdout 增量转译为工具步骤与文本增量。
 */
function createAgyStreamParser({
    onInit = null,
    onToolStep = null,
    onTextDelta = null,
    onResult = null,
} = {}) {
    let remainder = '';
    const seenToolSteps = new Set();

    function processLine(rawLine) {
        const line = String(rawLine || '').trim();
        if (!line) return;
        if (!line.startsWith('{') || !line.endsWith('}')) {
            if (!/^=== (?:完成|任务超时|任务已取消)/.test(line)) {
                onTextDelta?.(`${rawLine}\n`);
            }
            return;
        }
        let obj;
        try {
            obj = JSON.parse(line);
        } catch {
            onTextDelta?.(`${rawLine}\n`);
            return;
        }
        if (!obj || typeof obj !== 'object') return;

        if (obj.event === 'init') {
            onInit?.({
                conversationId: obj.conversation_id || '',
                init: obj.init || null,
            });
            return;
        }

        if (obj.event === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
            const step = obj.step_update;
            if (step.step_type === 'tool') {
                const toolName = step.tool_name || step.tool_info?.name || 'tool';
                const stepKey = `${step.step_index ?? ''}:${toolName}`;
                if (!seenToolSteps.has(stepKey)) {
                    seenToolSteps.add(stepKey);
                    onToolStep?.({ stepIndex: step.step_index ?? null, toolName: String(toolName), state: step.state || '' });
                }
            } else if (step.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
                onTextDelta?.(redactSecrets(step.text_delta));
            }
            return;
        }

        if (obj.event === 'result' && obj.result && typeof obj.result === 'object') {
            onResult?.(obj.result);
            return;
        }

        if (obj.type === 'tool_use' || obj.type === 'tool_call') {
            const toolName = obj.name || obj.tool_name || obj.tool?.name || 'tool';
            const stepKey = `legacy:${obj.id || toolCallsCountPlaceholder(seenToolSteps.size)}:${toolName}`;
            if (!seenToolSteps.has(stepKey)) {
                seenToolSteps.add(stepKey);
                onToolStep?.({ stepIndex: null, toolName: String(toolName), state: 'ACTIVE' });
            }
            return;
        }

        if (obj.type === 'content_block_delta' || obj.type === 'delta' || obj.delta) {
            const dText = extractTextFromContent(obj.delta?.text ?? obj.delta?.content ?? obj.delta ?? obj.text);
            if (dText) onTextDelta?.(redactSecrets(dText));
        }
    }

    function toolCallsCountPlaceholder(n) {
        return `idx_${n}`;
    }

    function pushChunk(chunk = '') {
        if (!chunk) return;
        remainder += String(chunk).replace(/\r\n/g, '\n');
        let idx;
        while ((idx = remainder.indexOf('\n')) !== -1) {
            const line = remainder.slice(0, idx);
            remainder = remainder.slice(idx + 1);
            processLine(line);
        }
    }

    function flush() {
        if (remainder.trim()) {
            processLine(remainder);
        }
        remainder = '';
    }

    return { pushChunk, flush };
}

module.exports = {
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
};
