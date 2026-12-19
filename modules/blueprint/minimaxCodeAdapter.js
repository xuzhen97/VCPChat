'use strict';

/**
 * 蓝图外部执行器 MiniMax Code（mcode CLI）适配器（S3.1）
 *
 * 协议对齐 @minimax-ai/code (0.8.x)：
 * - probeMcodeAvailability: 检测本机 mcode 可执行文件及版本（支持 %USERPROFILE%\.minimax-code）
 * - listMcodeModels: 解析 mcode provider list --json 并汇总 MiniMax Token Plan / API Key / 自定义模型
 * - buildMcodeCliArgs: 构造 mcode exec --output-format stream-json --permission --prompt-mode --cwd --session --append-system-prompt-file --input -
 * - buildMcodePromptBundle: 拆分系统约束提示文件与 stdin 任务指令（规避 Windows .cmd 命令行转义与长度上限）
 * - parseMcodeStreamOutput / createMcodeStreamParser: 解析 schemaVersion=1 NDJSON 事件流
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('js-yaml');
const { checkCliBinary, buildIsolatedEnv, redactSecrets } = require('./externalRunner');
const {
    buildExternalTaskSections,
    extractTextFromContent,
    stripRunnerBoundaryFooter,
} = require('./externalPromptUtils');

const MCODE_MODES = Object.freeze(['analyze', 'patch', 'write']);
const MCODE_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
// 对齐 @minimax-ai/code 0.8.9 内置 ft 表与官方 minimax provider 前缀
const MCODE_BUILTIN_MODELS = Object.freeze([
    { id: 'minimax/MiniMax-M4', name: 'M4', providerId: 'minimax', effortOptions: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'minimax/MiniMax-M3.1-Flash', name: 'M3.1-Flash', providerId: 'minimax', effortOptions: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'minimax/MiniMax-M3', name: 'MiniMax-M3', providerId: 'minimax', effortOptions: [] },
]);

function resolveMcodeDataDir({ dataDir = '', env = process.env } = {}) {
    if (typeof dataDir === 'string' && dataDir.trim()) return path.resolve(dataDir.trim());
    const envDir = env?.MINIMAX_DATA_DIR || process.env.MINIMAX_DATA_DIR;
    if (typeof envDir === 'string' && envDir.trim()) return path.resolve(envDir.trim());
    const home = env?.USERPROFILE || env?.HOME || process.env.USERPROFILE || process.env.HOME || os.homedir();
    return path.join(home, '.minimax');
}

function parseMcodeConfigYaml(rawYaml = '') {
    const text = typeof rawYaml === 'string' ? rawYaml.trim() : '';
    if (!text) return { defaultModel: '', models: [] };
    let doc;
    try {
        doc = yaml.load(text);
    } catch {
        return { defaultModel: '', models: [] };
    }
    if (!doc || typeof doc !== 'object') return { defaultModel: '', models: [] };

    const defaultModel = typeof doc.defaultModel === 'string' ? doc.defaultModel.trim() : '';
    const models = [];
    const seen = new Set();
    const pushModel = (entry) => {
        if (!entry?.id || seen.has(entry.id)) return;
        seen.add(entry.id);
        models.push(entry);
    };

    const collectProviderGroup = (groupObj, idPrefix = '') => {
        if (!groupObj || typeof groupObj !== 'object') return;
        for (const [rawPid, pCfg] of Object.entries(groupObj)) {
            if (!pCfg || typeof pCfg !== 'object') continue;
            if (pCfg.enabled === false || pCfg.withdrawn === true) continue;
            const pid = idPrefix ? `${idPrefix}${rawPid}` : rawPid;
            const pModels = pCfg.models && typeof pCfg.models === 'object' ? pCfg.models : {};
            const rawOrder = Array.isArray(pCfg.model_order) ? pCfg.model_order : [];
            const keys = [
                ...rawOrder.filter((k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(pModels, k)),
                ...Object.keys(pModels).filter((k) => !rawOrder.includes(k)),
            ];
            for (const mKey of keys) {
                const mCfg = pModels[mKey];
                if (!mCfg || typeof mCfg !== 'object') continue;
                const fullId = mKey.includes('/') ? mKey : `${pid}/${mKey}`;
                const displayName = String(mCfg.name || mCfg.displayName || mKey).trim();
                const rawEfforts = Array.isArray(mCfg.thinking?.effortOptions) ? mCfg.thinking.effortOptions : [];
                const effortOptions = rawEfforts.filter((e) => MCODE_EFFORTS.includes(String(e || '').trim()));
                pushModel({
                    id: fullId,
                    name: fullId === defaultModel ? `${displayName} (当前默认)` : displayName,
                    providerId: pid,
                    effortOptions,
                    isDefault: fullId === defaultModel,
                });
            }
        }
    };

    collectProviderGroup(doc.provider, '');
    collectProviderGroup(doc.custom_provider, 'custom_provider:');

    return { defaultModel, models };
}

function readMcodeConfigModels({ dataDir = '', env = process.env } = {}) {
    const dir = resolveMcodeDataDir({ dataDir, env });
    const cfgPath = path.join(dir, 'config.yaml');
    if (!fs.existsSync(cfgPath)) return { defaultModel: '', models: [] };
    try {
        const raw = fs.readFileSync(cfgPath, 'utf8');
        return parseMcodeConfigYaml(raw);
    } catch {
        return { defaultModel: '', models: [] };
    }
}

function buildMcodeEnvOverrides(env = {}) {
    return {
        MCODE_DISABLE_TELEMETRY: '1',
        ...(env && typeof env === 'object' ? env : {}),
    };
}

function probeMcodeAvailability({ bin = 'mcode', cwd = process.cwd(), proxyUrl = '', env = {} } = {}) {
    const cleanBin = typeof bin === 'string' && bin.trim() ? bin.trim() : 'mcode';
    const isolatedEnv = buildIsolatedEnv({
        envOverrides: buildMcodeEnvOverrides(env),
        proxyUrl,
        stripHostApiKeys: true,
    });
    return checkCliBinary(cleanBin, { cwd, env: isolatedEnv, versionArgs: ['--version'], timeoutMs: 5000 });
}

function parseMcodeProvidersJson(rawText = '', configSnapshot = null) {
    const cfgModels = Array.isArray(configSnapshot?.models) ? configSnapshot.models : [];
    const defaultModel = typeof configSnapshot?.defaultModel === 'string' ? configSnapshot.defaultModel : '';
    const text = String(rawText || '').trim();
    let parsed = null;
    if (text) {
        const startIdx = text.indexOf('{');
        const jsonSlice = startIdx >= 0 ? text.slice(startIdx) : text;
        try {
            parsed = JSON.parse(jsonSlice);
        } catch {
            parsed = null;
        }
    }
    const providers = Array.isArray(parsed?.providers) ? parsed.providers : [];
    const models = [];
    const seen = new Set();
    const pushModel = (entry) => {
        const cleanId = typeof entry?.id === 'string' ? entry.id.trim() : '';
        if (!cleanId || seen.has(cleanId)) return;
        seen.add(cleanId);
        models.push({
            id: cleanId,
            name: entry.name || cleanId,
            ...(entry.providerId ? { providerId: entry.providerId } : {}),
            ...(Array.isArray(entry.effortOptions) ? { effortOptions: entry.effortOptions } : {}),
            ...(entry.isDefault ? { isDefault: true } : {}),
        });
    };

    // 1. 优先保留 config.yaml 中精确解析出来的实际可用模型（含 Token Plan 的 M4 / DeepSeek-Flash-1214 / M3.1-Flash / M3）
    for (const cm of cfgModels) {
        pushModel(cm);
    }

    // 2. 补充 mcode provider list --json 中额外出现的自定义模型
    for (const provider of providers) {
        if (!provider || typeof provider !== 'object' || provider.enabled === false) continue;
        const providerId = String(provider.providerId || '').trim();
        const providerName = String(provider.name || providerId).trim();
        const providerModels = Array.isArray(provider.models) ? provider.models : [];

        for (const m of providerModels) {
            const modelId = String(m?.modelId || m?.id || '').trim();
            if (!modelId) continue;
            const prefix = provider.kind === 'custom' && !providerId.startsWith('custom_provider:')
                ? `custom_provider:${providerId}`
                : providerId;
            const fullId = modelId.includes('/') || !prefix ? modelId : `${prefix}/${modelId}`;
            const display = String(m?.displayName || m?.name || modelId).trim();
            pushModel({
                id: fullId,
                name: `${display} [${providerName}${provider.active ? ' · 当前' : ''}]`,
                providerId: prefix,
            });
        }
    }

    // 3. 若本机 config.yaml 尚未写入任何 MiniMax 模型（首次未打开 TUI 前），用内置 minimax/* 预设保底
    if (!models.some((m) => m.id.startsWith('minimax/'))) {
        for (const builtin of MCODE_BUILTIN_MODELS) {
            pushModel(builtin);
        }
    }

    return {
        minimaxModelSource: String(parsed?.minimaxModelSource || '').trim(),
        defaultModel,
        providers,
        models,
    };
}

async function listMcodeModels({
    bin = 'mcode',
    cwd = process.cwd(),
    proxyUrl = '',
    env = {},
    dataDir = '',
    timeoutMs = 12000,
} = {}) {
    const cleanBin = typeof bin === 'string' && bin.trim() ? bin.trim() : 'mcode';
    const isolatedEnv = buildIsolatedEnv({
        envOverrides: buildMcodeEnvOverrides(env),
        proxyUrl,
        stripHostApiKeys: true,
    });
    const configSnapshot = readMcodeConfigModels({ dataDir, env: isolatedEnv });
    const res = await checkCliBinary(cleanBin, {
        cwd,
        env: isolatedEnv,
        versionArgs: ['provider', 'list', '--json'],
        timeoutMs,
    });
    if (!res.available) {
        return {
            success: false,
            models: [],
            resolvedPath: res.resolvedPath || '',
            error: res.error || '获取 mcode provider 与模型列表失败',
        };
    }
    const parsed = parseMcodeProvidersJson(res.versionOutput || '', configSnapshot);
    return {
        success: true,
        models: parsed.models,
        providers: parsed.providers,
        defaultModel: parsed.defaultModel,
        minimaxModelSource: parsed.minimaxModelSource,
        resolvedPath: res.resolvedPath || '',
    };
}

function resolveMcodePermissionPolicy(mode = 'analyze') {
    if (mode === 'write') return 'full';
    // mcode exec 不支持 ask；analyze 与 patch 均采用 smart，并配合 systemPrompt 只读/补丁约束
    return 'smart';
}

function resolveMcodePromptMode({ node = {}, mode = 'analyze' } = {}) {
    if (node?.worktreePath || mode === 'write' || mode === 'patch') {
        return 'coding';
    }
    return 'work';
}

function buildMcodeCliArgs({
    mode = 'analyze',
    model = '',
    effort = '',
    timeoutSec = 600,
    sessionId = '',
    cwd = '',
    promptMode = 'work',
    systemPromptFile = '',
    outputFormat = 'stream-json',
    useStdin = true,
    promptArg = '',
} = {}) {
    const cleanPromptMode = ['tui', 'coding', 'work'].includes(promptMode) ? promptMode : 'work';
    const args = [
        'exec',
        '--output-format', outputFormat || 'stream-json',
        '--permission', resolveMcodePermissionPolicy(mode),
        '--prompt-mode', cleanPromptMode,
    ];

    if (typeof cwd === 'string' && cwd.trim()) {
        args.push('--cwd', path.resolve(cwd.trim()));
    }
    const sec = Number.parseInt(timeoutSec, 10);
    if (Number.isFinite(sec) && sec > 0) {
        args.push('--timeout', `${sec}s`);
    }
    if (typeof model === 'string' && model.trim()) {
        args.push('--model', model.trim());
    }
    if (typeof effort === 'string' && MCODE_EFFORTS.includes(effort.trim())) {
        args.push('--effort', effort.trim());
    }
    if (typeof sessionId === 'string' && sessionId.trim()) {
        args.push('--session', sessionId.trim());
    }
    if (typeof systemPromptFile === 'string' && systemPromptFile.trim()) {
        args.push('--append-system-prompt-file', path.resolve(systemPromptFile.trim()));
    }
    if (useStdin !== false) {
        args.push('--input', '-');
    } else if (typeof promptArg === 'string' && promptArg.trim()) {
        args.push(promptArg.trim());
    }
    return args;
}

function buildMcodePromptBundle({
    work = {},
    node = {},
    userPrompt = '',
    inputArtifacts = [],
    mode = 'analyze',
    resolvedPacks = null,
} = {}) {
    return buildExternalTaskSections({
        adapterLabel: 'minimax-code',
        work,
        node,
        userPrompt,
        inputArtifacts,
        mode,
        resolvedPacks,
    });
}

function extractMcodeToolName(toolCall) {
    if (!toolCall || typeof toolCall !== 'object') return 'tool';
    return String(
        toolCall.name
        || toolCall.toolName
        || toolCall.function?.name
        || toolCall.tool?.name
        || toolCall.kind
        || 'tool'
    );
}

function formatMcodeErrorText(errObj) {
    if (!errObj) return '';
    if (typeof errObj === 'string') return errObj;
    if (typeof errObj === 'object') {
        const msg = errObj.message || errObj.reason || '';
        const code = errObj.code ? `[${errObj.code}] ` : '';
        if (msg) return `${code}${msg}`;
        return JSON.stringify(errObj);
    }
    return String(errObj);
}

function parseMcodeStreamOutput(rawText = '') {
    const cleaned = stripRunnerBoundaryFooter(rawText);
    if (!cleaned) {
        return {
            sessionId: '',
            text: '',
            toolCalls: [],
            errors: [],
            usage: null,
            model: null,
            modelReplacement: null,
            parsedJsonLines: 0,
        };
    }

    let sessionId = '';
    let finalResultText = '';
    const itemDeltaBuffers = new Map();
    const completedMessages = [];
    const deltaFallback = [];
    const plainLines = [];
    const toolCalls = [];
    const errors = [];
    let usage = null;
    let model = null;
    let modelReplacement = null;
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

        const sid = obj.sessionId || obj.session_id || obj.result?.sessionId;
        if (typeof sid === 'string' && sid.trim()) {
            sessionId = sid.trim();
        }
        const lineUsage = obj.usage || obj.result?.usage;
        if (lineUsage && typeof lineUsage === 'object') {
            usage = lineUsage;
        }
        const lineModel = obj.model || obj.result?.model;
        if (lineModel && typeof lineModel === 'object') {
            model = lineModel;
        }

        const eventType = obj.type;
        if (eventType === 'model.replaced') {
            modelReplacement = obj;
            continue;
        }

        if (eventType === 'turn.failed') {
            const errText = formatMcodeErrorText(obj.error);
            if (errText) errors.push(errText);
            continue;
        }

        if (eventType === 'exec.completed' || eventType === 'exec.result') {
            const res = eventType === 'exec.completed' ? (obj.result || {}) : obj;
            if (typeof res.output === 'string' && res.output.trim()) {
                finalResultText = res.output;
            } else if (res.output && typeof res.output === 'object') {
                finalResultText = JSON.stringify(res.output, null, 2);
            }
            if (res.status && res.status !== 'succeeded') {
                const errText = formatMcodeErrorText(res.error) || `mcode exec status=${res.status}`;
                errors.push(errText);
            } else if (res.error) {
                const errText = formatMcodeErrorText(res.error);
                if (errText) errors.push(errText);
            }
            continue;
        }

        if ((eventType === 'item.started' || eventType === 'item.updated' || eventType === 'item.completed')
            && obj.item && typeof obj.item === 'object') {
            const item = obj.item;
            const itemId = String(item.id || `item_${parsedJsonLines}`);
            if (item.type === 'tool_call') {
                toolCalls.push(extractMcodeToolName(item.toolCall));
            } else if (item.type === 'agent_message') {
                if (typeof item.contentDelta === 'string' && item.contentDelta) {
                    const prev = itemDeltaBuffers.get(itemId) || '';
                    itemDeltaBuffers.set(itemId, prev + item.contentDelta);
                    deltaFallback.push(item.contentDelta);
                }
                if (eventType === 'item.completed') {
                    const msgText = extractTextFromContent(item.content);
                    if (msgText) completedMessages.push(msgText);
                }
            }
            continue;
        }

        if (eventType === 'error' || obj.error) {
            const errText = formatMcodeErrorText(obj.error || obj.message);
            if (errText) errors.push(errText);
        }
    }

    let text = '';
    if (finalResultText) {
        text = finalResultText;
    } else if (completedMessages.length > 0) {
        text = completedMessages.join('\n\n');
    } else if (itemDeltaBuffers.size > 0) {
        text = [...itemDeltaBuffers.values()].join('\n\n');
    } else if (deltaFallback.length > 0) {
        text = deltaFallback.join('');
    } else if (plainLines.length > 0) {
        text = plainLines.join('\n');
    }

    return {
        sessionId,
        text: redactSecrets(text.trim()),
        toolCalls: [...new Set(toolCalls)],
        errors: errors.map((e) => redactSecrets(e)),
        usage,
        model,
        modelReplacement,
        parsedJsonLines,
    };
}

/**
 * 状态化流式 NDJSON 行解析器：实时将 mcode exec --output-format stream-json 增量转译为工具步骤与文本增量。
 */
function createMcodeStreamParser({
    onInit = null,
    onToolStep = null,
    onReasoningDelta = null,
    onTextDelta = null,
    onResult = null,
} = {}) {
    let remainder = '';
    const seenToolSteps = new Set();
    const seenTextItems = new Set();
    let initSent = false;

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

        if (!initSent && (obj.type === 'session.started' || obj.type === 'session.resumed') && obj.sessionId) {
            initSent = true;
            onInit?.({ conversationId: String(obj.sessionId) });
            return;
        }

        if ((obj.type === 'item.started' || obj.type === 'item.updated' || obj.type === 'item.completed')
            && obj.item && typeof obj.item === 'object') {
            const item = obj.item;
            const itemId = String(item.id || '');
            if (item.type === 'tool_call') {
                const toolName = extractMcodeToolName(item.toolCall);
                const key = `${itemId || seenToolSteps.size}:${toolName}`;
                if (!seenToolSteps.has(key)) {
                    seenToolSteps.add(key);
                    onToolStep?.({
                        stepIndex: seenToolSteps.size,
                        toolName,
                        state: obj.type === 'item.completed' ? 'DONE' : 'ACTIVE',
                    });
                }
                return;
            }
            if (item.type === 'reasoning') {
                const delta = typeof item.contentDelta === 'string' ? item.contentDelta : '';
                if (delta) onReasoningDelta?.(redactSecrets(delta));
                return;
            }
            if (item.type === 'agent_message') {
                if (typeof item.contentDelta === 'string' && item.contentDelta) {
                    if (itemId) seenTextItems.add(itemId);
                    onTextDelta?.(redactSecrets(item.contentDelta));
                    return;
                }
                if (obj.type === 'item.completed' && (!itemId || !seenTextItems.has(itemId))) {
                    const full = extractTextFromContent(item.content);
                    if (full) {
                        if (itemId) seenTextItems.add(itemId);
                        onTextDelta?.(redactSecrets(full));
                    }
                }
                return;
            }
        }

        if (obj.type === 'exec.completed' && obj.result && typeof obj.result === 'object') {
            onResult?.(obj.result);
        } else if (obj.type === 'exec.result') {
            onResult?.(obj);
        }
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
    MCODE_MODES,
    MCODE_EFFORTS,
    MCODE_BUILTIN_MODELS,
    resolveMcodeDataDir,
    parseMcodeConfigYaml,
    readMcodeConfigModels,
    probeMcodeAvailability,
    parseMcodeProvidersJson,
    listMcodeModels,
    resolveMcodePermissionPolicy,
    resolveMcodePromptMode,
    buildMcodeCliArgs,
    buildMcodePromptBundle,
    parseMcodeStreamOutput,
    createMcodeStreamParser,
};
