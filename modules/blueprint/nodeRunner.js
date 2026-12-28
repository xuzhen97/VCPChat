'use strict';

// 蓝图内部节点执行器（S0.6 / S1.2e）：
// - 默认模型：通过 VCPChat 中央入场 topicAdmission.submit(triggerPolicy='reply') 显式推进，支持原生流式
// - 节点单独覆盖模型：先经 topicAdmission(triggerPolicy='none') 写盘用户消息，再通过 chatHandlers.getBackgroundChatTransport() + singleChatRequestOrchestrator 按节点模型调度，零修改 chatHandlers.js
// - 暂停：记录 activeMessageId，调用 interruptTopic（清排队 + 中断请求）并 abort 本地覆盖控制器
// - 熔断恢复：调用 topicAdmission.resume(scope)
// - 完成回执：监听原生 hostHooks（chat:stream-payload type='end' / chat:full-response）并结合 historyQueue.read 确认终稿已落盘，零修改 topicMessageAdmissionHost / hostHooks

const crypto = require('crypto');
const path = require('path');
const fs = require('fs-extra');
const projectStore = require('./projectStore');
const { createExternalRunner } = require('./externalRunner');
const { ensureTopicUserSeed } = require('./topicBridge');
const { resolveNodePacks, listPacks } = require('./packStore');
const frameworkStore = require('./frameworkStore');
const tacticSelector = require('./tacticSelector');
const worktreeManager = require('./worktreeManager');
const {
    buildAgyCliArgs,
    buildAgyTaskPrompt,
    parseAgyStreamOutput,
    createAgyStreamParser,
    probeAgyAvailability,
    listAgyModels,
} = require('./agyAdapter');
const {
    probeMcodeAvailability,
    listMcodeModels,
    resolveMcodePromptMode,
    buildMcodeCliArgs,
    buildMcodePromptBundle,
    parseMcodeStreamOutput,
    createMcodeStreamParser,
} = require('./minimaxCodeAdapter');

const BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL = Symbol.for('vcpchat.blueprint.controllerBridge');
const DEFAULT_INVITE_PROMPT = '[系统提示:] 请按蓝图工作上下文推进本节点当前任务。';
const RECEIPT_PREVIEW_MAX = 600;
// N14 回执最小化：结项回执只带关键结论摘要，超长截断（不回执过程正文）
const COMPLETION_SUMMARY_MAX = 400;
const PERSIST_POLL_DELAYS_MS = [25, 40, 60, 80, 120, 160, 200, 250, 300, 350, 400, 500];
const EXTERNAL_AGY_AVATAR_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
    + '<rect width="64" height="64" rx="14" fill="#1d72b8"/>'
    + '<rect x="3" y="3" width="58" height="58" rx="12" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="2"/>'
    + '<text x="32" y="39" text-anchor="middle" font-family="Segoe UI,Arial,sans-serif" font-size="20" font-weight="700" fill="#ffffff" letter-spacing="1">AGY</text>'
    + '</svg>'
)}`;
const EXTERNAL_MCODE_AVATAR_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
    + '<rect width="64" height="64" rx="14" fill="#107c6e"/>'
    + '<rect x="3" y="3" width="58" height="58" rx="12" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="2"/>'
    + '<text x="32" y="39" text-anchor="middle" font-family="Segoe UI,Arial,sans-serif" font-size="16" font-weight="700" fill="#ffffff" letter-spacing="0.5">MCODE</text>'
    + '</svg>'
)}`;
const BLUEPRINT_SYSTEM_AVATAR_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
    + '<rect width="64" height="64" rx="14" fill="#4e5d78"/>'
    + '<rect x="3" y="3" width="58" height="58" rx="12" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="2"/>'
    + '<text x="32" y="39" text-anchor="middle" font-family="Segoe UI,Arial,sans-serif" font-size="22" font-weight="700" fill="#ffffff" letter-spacing="1">BP</text>'
    + '</svg>'
)}`;
const BLUEPRINT_SYSTEM_AVATAR_COLOR = 'rgb(78, 93, 120)';

const EXTERNAL_ADAPTER_META = Object.freeze({
    agy: {
        id: 'agy',
        displayName: 'AGY',
        avatarUrl: EXTERNAL_AGY_AVATAR_URL,
        avatarColor: 'rgb(29, 114, 184)',
    },
    'minimax-code': {
        id: 'minimax-code',
        displayName: 'MCODE',
        avatarUrl: EXTERNAL_MCODE_AVATAR_URL,
        avatarColor: 'rgb(16, 124, 110)',
    },
});

function getExternalAdapterMeta(adapter = 'agy') {
    const key = String(adapter || '').trim().toLowerCase();
    return EXTERNAL_ADAPTER_META[key] || EXTERNAL_ADAPTER_META.agy;
}

function formatReceiptSpeakerLabel(entry = {}) {
    const nodePrefix = `${entry.nodeCode ? `${entry.nodeCode} ` : ''}${entry.nodeName || entry.nodeId || '子节点'}`.trim();
    const actor = entry.nodeType === 'external'
        ? getExternalAdapterMeta(entry.externalAdapter).displayName
        : (entry.agentName || entry.agentId || '').trim();
    return actor ? `${nodePrefix} · ${actor}` : nodePrefix;
}

const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isCompletedAssistantMessage(msg, messageId = '') {
    if (!msg || msg.role !== 'assistant' || msg.isThinking === true || msg.isPendingStream === true) {
        return false;
    }
    if (messageId) return msg.id === messageId;
    return typeof msg.id === 'string' && Boolean(msg.id);
}

function normalizeContextUsage(usage) {
    if (!usage || typeof usage !== 'object') return null;
    const total = Number(usage.total_tokens ?? usage.totalTokens);
    const prompt = Number(usage.prompt_tokens ?? usage.promptTokens ?? usage.input_tokens);
    const completion = Number(usage.completion_tokens ?? usage.completionTokens ?? usage.output_tokens);
    if (!Number.isFinite(total) && !Number.isFinite(prompt) && !Number.isFinite(completion)) return null;
    return {
        ...(Number.isFinite(prompt) ? { promptTokens: prompt } : {}),
        ...(Number.isFinite(completion) ? { completionTokens: completion } : {}),
        ...(Number.isFinite(total) ? { totalTokens: total } : {}),
    };
}

function stripToolProtocolNoise(text) {
    return String(text || '')
        .replace(/<<<\[ROLE_DIVIDE_USER\]>>>[\s\S]*?<<<\[END_ROLE_DIVIDE_USER\]>>>/g, ' ')
        .replace(/<<<\[VCP_TOOL_BATCH_START:[^\]]*\]>>>[\s\S]*?<<<\[VCP_TOOL_BATCH_END:[^\]]*\]>>>/g, ' ')
        .replace(/<<<\[VCP_TOOL_BATCH_START:[^\]]*\]>>>[\s\S]*/g, ' ')
        .replace(/<<<\[TOOL_REQUEST\]>>>[\s\S]*?<<<\[END_TOOL_REQUEST\]>>>/g, ' ')
        .replace(/<think>[\s\S]*?<\/think>/gi, ' ');
}

function extractTaggedJsonItems(rawText, startTag, endTag) {
    const text = stripToolProtocolNoise(rawText);
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`${esc(startTag)}([\\s\\S]*?)${esc(endTag)}`, 'g');
    const items = [];
    let match;
    while ((match = pattern.exec(text)) !== null) {
        const inner = String(match[1] || '')
            .trim()
            .replace(/^```(?:json)?\s*/i, '')
            .replace(/\s*```$/i, '')
            .trim();
        if (!inner) continue;
        try {
            const parsed = JSON.parse(inner);
            const list = Array.isArray(parsed) ? parsed : [parsed];
            for (const entry of list) {
                if (entry && typeof entry === 'object') items.push(entry);
            }
        } catch {
            // 忽略单块畸形 JSON，不影响整轮回复落盘
        }
    }
    return items;
}

function extractPublishArtifactBlocks(rawText) {
    return extractTaggedJsonItems(rawText, '<<<[BLUEPRINT_PUBLISH_ARTIFACT]>>>', '<<<[END_BLUEPRINT_PUBLISH_ARTIFACT]>>>')
        .map((item) => {
            const artPath = typeof item.path === 'string' ? item.path.trim() : '';
            if (!artPath) return null;
            return {
                id: typeof item.id === 'string' ? item.id.trim() : '',
                kind: typeof item.kind === 'string' ? item.kind.trim() : 'spec',
                name: typeof item.name === 'string' ? item.name.trim() : '',
                path: artPath,
                summary: typeof item.summary === 'string' ? item.summary.trim() : '',
                status: typeof item.status === 'string' ? item.status.trim() : null,
                ...(typeof item.requiresApproval === 'boolean' ? { requiresApproval: item.requiresApproval } : {}),
            };
        })
        .filter(Boolean);
}

function extractAskUserBlocks(rawText) {
    return extractTaggedJsonItems(rawText, '<<<[BLUEPRINT_ASK_USER]>>>', '<<<[END_BLUEPRINT_ASK_USER]>>>')
        .map((item) => {
            const prompt = typeof item.question === 'string'
                ? item.question.trim()
                : (typeof item.prompt === 'string' ? item.prompt.trim() : '');
            const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : '';
            if (!prompt && !title) return null;
            return {
                title: title || '需要您拍板确认',
                prompt: prompt || title,
                options: Array.isArray(item.options) ? item.options : [],
            };
        })
        .filter(Boolean);
}

function normalizeNoteDedupText(text) {
    return String(text || '')
        .replace(/\s+/g, ' ')
        .trim();
}

function extractSendNoteBlocks(rawText) {
    return extractTaggedJsonItems(rawText, '<<<[BLUEPRINT_SEND_NOTE]>>>', '<<<[END_BLUEPRINT_SEND_NOTE]>>>')
        .map((item) => {
            const toNodeId = typeof item.toNodeId === 'string'
                ? item.toNodeId.trim()
                : (typeof item.to_node_id === 'string'
                    ? item.to_node_id.trim()
                    : (typeof item.to_node === 'string'
                        ? item.to_node.trim()
                        : (typeof item.to === 'string' ? item.to.trim() : '')));
            const content = typeof item.content === 'string' ? item.content.trim() : '';
            if (!toNodeId || !content) return null;
            return {
                toNodeId,
                content,
                wantReply: item.wantReply !== false,
                wakeSender: Boolean(item.wakeSender),
            };
        })
        .filter(Boolean);
}

function extractReplyNoteBlocks(rawText) {
    return extractTaggedJsonItems(rawText, '<<<[BLUEPRINT_REPLY_NOTE]>>>', '<<<[END_BLUEPRINT_REPLY_NOTE]>>>')
        .map((item) => {
            const noteId = typeof item.noteId === 'string' ? item.noteId.trim() : '';
            const reply = typeof item.reply === 'string' ? item.reply.trim() : '';
            if (!noteId || !reply) return null;
            return { noteId, reply };
        })
        .filter(Boolean);
}

function normalizeProposedItem(rawItem, idx) {
    if (!rawItem || typeof rawItem !== 'object') return null;
    const name = typeof rawItem.name === 'string' ? rawItem.name.trim() : '';
    if (!name) return null;
    const description = typeof rawItem.description === 'string'
        ? rawItem.description.trim()
        : (typeof rawItem.desc === 'string' ? rawItem.desc.trim() : (typeof rawItem.contract === 'string' ? rawItem.contract.trim() : ''));
    const agentId = typeof rawItem.agentId === 'string' ? rawItem.agentId.trim() : (typeof rawItem.agent === 'string' ? rawItem.agent.trim() : '');
    const agentName = typeof rawItem.agentName === 'string' ? rawItem.agentName.trim() : '';
    const model = typeof rawItem.model === 'string' ? rawItem.model.trim() : '';
    const parentRef = typeof rawItem.parentRef === 'string'
        ? rawItem.parentRef.trim()
        : (typeof rawItem.parentNodeId === 'string' ? rawItem.parentNodeId.trim() : (typeof rawItem.parent === 'string' ? rawItem.parent.trim() : ''));
    const inputArtifactIds = Array.isArray(rawItem.inputArtifactIds)
        ? rawItem.inputArtifactIds
        : (Array.isArray(rawItem.inputs) ? rawItem.inputs : []);
    return {
        key: typeof rawItem.key === 'string' && rawItem.key.trim() ? rawItem.key.trim() : `item_${idx + 1}`,
        name,
        description,
        agentId,
        agentName,
        model,
        parentRef,
        inputArtifactIds,
    };
}

function extractProposeNodesBlocks(rawText) {
    const rawEntries = extractTaggedJsonItems(rawText, '<<<[BLUEPRINT_PROPOSE_NODES]>>>', '<<<[END_BLUEPRINT_PROPOSE_NODES]>>>');
    const proposals = [];
    const looseNodes = [];
    for (const entry of rawEntries) {
        const list = Array.isArray(entry.nodes) ? entry.nodes : (Array.isArray(entry.items) ? entry.items : null);
        if (list) {
            const items = list.map((it, i) => normalizeProposedItem(it, i)).filter(Boolean);
            if (items.length > 0) {
                proposals.push({
                    title: typeof entry.title === 'string' ? entry.title.trim() : '',
                    summary: typeof entry.summary === 'string' ? entry.summary.trim() : '',
                    items,
                });
            }
        } else {
            const single = normalizeProposedItem(entry, looseNodes.length);
            if (single) looseNodes.push(single);
        }
    }
    if (looseNodes.length > 0) {
        proposals.push({ title: '', summary: '', items: looseNodes });
    }
    return proposals;
}

function extractSubmitCompletionBlocks(rawText) {
    return extractTaggedJsonItems(rawText, '<<<[BLUEPRINT_SUBMIT_COMPLETION]>>>', '<<<[END_BLUEPRINT_SUBMIT_COMPLETION]>>>')
        .map((item) => {
            const summary = typeof item.summary === 'string'
                ? item.summary.trim()
                : (typeof item.conclusion === 'string' ? item.conclusion.trim() : '');
            if (!summary) return null;
            return {
                title: typeof item.title === 'string' ? item.title.trim() : '',
                summary,
            };
        })
        .filter(Boolean);
}

function stripBlueprintProtocolBlocks(text) {
    return String(text || '')
        .replace(/<<<\[BLUEPRINT_(?:PUBLISH_ARTIFACT|ASK_USER|SEND_NOTE|PROPOSE_NODES|SUBMIT_COMPLETION)\]>>>[\s\S]*?<<<\[END_BLUEPRINT_(?:PUBLISH_ARTIFACT|ASK_USER|SEND_NOTE|PROPOSE_NODES|SUBMIT_COMPLETION)\]>>>/g, '')
        .replace(/<<<\[BLUEPRINT_REPLY_NOTE:[^\]]*\]>>>[\s\S]*?<<<\[END_BLUEPRINT_REPLY_NOTE\]>>>/g, '');
}

/** N14 回执最小化：逐回合回执只列结构化关键事件（制品/收件箱/方案），不复读节点回复正文。 */
function buildTurnEventDigest({ publishedArtifacts = [], createdInboxItems = [], createdProposals = [] } = {}) {
    const lines = [];
    if (publishedArtifacts.length > 0) {
        lines.push(`已登记制品：${publishedArtifacts.map((a) => `${a.name} v${a.version}（${a.path}，${a.status}）`).join('；')}`);
    }
    if (createdInboxItems.length > 0) {
        lines.push(`收件箱待办：${createdInboxItems.map((i) => `${i.title}（${i.id}）`).join('；')}`);
    }
    if (createdProposals.length > 0) {
        lines.push(`分工方案：${createdProposals.map((p) => `${p.title}（${p.items.length} 个建议节点，待确认）`).join('；')}`);
    }
    return lines;
}

function summarizeText(text, maxLen = RECEIPT_PREVIEW_MAX) {
    const cleaned = stripBlueprintProtocolBlocks(stripToolProtocolNoise(text)).replace(/\s+/g, ' ').trim();
    if (!cleaned) return '（本轮已执行工具，无正文输出）';
    return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

function buildDefaultTaskMessage(work, node) {
    const parts = [`请开始执行蓝图工作「${work.name}」中的节点「${node.name}」。`];
    if (work.goal) parts.push(`工作目标：${work.goal}`);
    if (node.description) parts.push(`节点职责与契约：${node.description}`);
    const contractAtts = Array.isArray(node.descriptionAttachments) ? node.descriptionAttachments : [];
    if (contractAtts.length > 0) {
        parts.push(`契约附件（${contractAtts.length} 个）：${contractAtts.map((a) => a.name || a.src).filter(Boolean).join('、')}`);
    }
    return parts.join('\n');
}

function createNodeRunner({
    getTopicAdmission,
    interruptTopic,
    getHistoryQueue = () => null,
    getAgentConfigManager = () => null,
    readSettings = null,
    getBackgroundTransport = () => null,
    preferNativeModelOverride = false,
    appDataRoot = null,
    fileManager = null,
    resolveConversationContext = null,
    expandWorkspacePlaceholders = null,
    listAgents = null,
    getWorkspaceService = null,
    forgeService = null,
    getPackRegistry = () => [],
    externalRunnerFactory = null,
    agyCommand = '',
    mcodeCommand = '',
    getActiveWorkRef = () => null,
    onTriggerFlowlock = null,
    onStopFlowlock = null,
    getFlowlockStatus = null,
    emitEvent = () => {},
    onWorkStateUpdated = () => {},
    logger = console,
} = {}) {
    // topicId -> { workspacePath, workId, nodeId, agentId, topicId, nodeName, agentName }
    const topicIndex = new Map();
    // topicId -> activeMessageId（由 chat:request-start 记录，供暂停使用）
    const activeMessageIds = new Map();
    // topicId -> { controller, messageId }（仅当节点独立覆盖模型走后台调度时使用）
    const localOverrideRuns = new Map();
    // 本模块自行接管落盘的 override messageId，避免 onFullResponse 重复轮询
    const localOverrideMessageIds = new Set();
    // `${topicId}:${messageId}` -> Promise（防止重复轮询触发两次 onTurnPersisted）
    const pendingCompletionWaits = new Map();
    // topicId -> { text, lastEmitAt }（实时流式预览缓存，节流推给蓝图对话抽屉）
    const streamBuffers = new Map();
    // topicId -> turnStartedAt（并发防误消过期标记：仅确认回合启动前已存在的过期条目）
    const turnStartTimes = new Map();
    // 幂等去重：防止同一条 assistant 终稿重复写回执到控制话题
    const postedReceipts = new Set();
    // workId -> externalRunner 实例（按蓝图工作隔离作业目录与 maxConcurrent=1 队列）
    const externalRunners = new Map();
    // topicId -> { workId, nodeId, jobId }
    const activeExternalJobs = new Map();
    // jobId -> { jobId, messageId, workId, nodeId, topicId, agentId, context, parser, started, ended, sawToolStep, inTextResponse, startTimer }
    const externalStreamStates = new Map();
    // topicId -> 本轮经 BlueprintController 实时执行的动作集合，用于在 onTurnPersisted 中对残留回复块去重
    const turnToolActions = new Map();
    // jobId -> Promise (防止同一 detached job 在多次打开工作/恢复时重复挂载监听)
    const watchedRecoveredJobs = new Set();

    function getTurnToolTracker(topicId, create = false) {
        if (!topicId) return null;
        let tracker = turnToolActions.get(topicId);
        if (!tracker && create) {
            tracker = {
                publishedArtifacts: [],
                publishedKeys: new Set(),
                createdInboxItems: [],
                askedKeys: new Set(),
                sentNotes: [],
                sentNoteKeys: new Set(),
                repliedNotes: [],
                createdProposals: [],
                proposedTitles: new Set(),
                propagations: [],
            };
            turnToolActions.set(topicId, tracker);
        }
        return tracker || null;
    }

    function ensureExternalStreamStarted(streamState) {
        if (!streamState || streamState.started || streamState.ended) return;
        if (streamState.startTimer) {
            clearTimeout(streamState.startTimer);
            streamState.startTimer = null;
        }
        streamState.started = true;
        emitEvent({
            type: 'stream-event',
            workId: streamState.workId,
            nodeId: streamState.nodeId,
            topicId: streamState.topicId,
            payload: {
                type: 'start',
                messageId: streamState.messageId,
                agentId: streamState.agentId,
                agentName: streamState.context?.agentName || 'AGY',
                topicId: streamState.topicId,
                context: streamState.context,
            },
        });
    }

    function emitExternalStreamDelta(streamState, delta) {
        if (!streamState || !delta || streamState.ended) return;
        ensureExternalStreamStarted(streamState);
        emitEvent({
            type: 'stream-event',
            workId: streamState.workId,
            nodeId: streamState.nodeId,
            topicId: streamState.topicId,
            payload: {
                type: 'data',
                messageId: streamState.messageId,
                chunk: { choices: [{ delta: { content: delta } }] },
                context: streamState.context,
            },
        });
    }

    function closeExternalStream(jobId, finishReason = 'completed') {
        const streamState = externalStreamStates.get(jobId);
        if (!streamState || streamState.ended) return;
        if (streamState.startTimer) {
            clearTimeout(streamState.startTimer);
            streamState.startTimer = null;
        }
        try {
            streamState.parser?.flush?.();
        } catch {}
        streamState.ended = true;
        externalStreamStates.delete(jobId);
        if (!streamState.started) return;
        emitEvent({
            type: 'stream-event',
            workId: streamState.workId,
            nodeId: streamState.nodeId,
            topicId: streamState.topicId,
            payload: {
                type: finishReason === 'error' ? 'error' : 'end',
                messageId: streamState.messageId,
                finishReason,
                aborted: finishReason === 'aborted',
                context: streamState.context,
            },
        });
    }

    function syncWork(workState) {
        if (!workState?.id || !workState.workspace?.path) return;
        for (const [topicId, entry] of topicIndex.entries()) {
            if (entry.workId === workState.id) topicIndex.delete(topicId);
        }
        const nodes = Array.isArray(workState.nodes) ? workState.nodes : [];
        for (const node of nodes) {
            if (!node?.topicId || !node?.agentId) continue;
            topicIndex.set(node.topicId, {
                workspacePath: workState.workspace.path,
                workId: workState.id,
                nodeId: node.id,
                nodeCode: node.code || '',
                agentId: node.agentId,
                topicId: node.topicId,
                nodeType: node.nodeType || 'internal',
                externalAdapter: node.external?.adapter || 'agy',
                nodeName: node.name,
                agentName: node.agentName || node.agentId,
            });
        }
        onWorkStateUpdated(workState);
    }

    async function resolveReceiptIdentity(entry = {}) {
        const name = formatReceiptSpeakerLabel(entry);
        if (entry.nodeType === 'external') {
            const meta = getExternalAdapterMeta(entry.externalAdapter);
            return {
                name,
                avatarUrl: meta.avatarUrl,
                avatarColor: meta.avatarColor,
            };
        }
        let avatarUrl = '';
        let avatarColor = '';
        if (entry.agentId && typeof listAgents === 'function') {
            try {
                const agents = await listAgents();
                const matched = Array.isArray(agents) ? agents.find((a) => a && a.id === entry.agentId) : null;
                if (matched?.avatarUrl) avatarUrl = String(matched.avatarUrl).trim();
                if (matched?.avatarColor) avatarColor = String(matched.avatarColor).trim();
            } catch {
                // 回退从本地 config 读取
            }
        }
        if ((!avatarUrl || !avatarColor) && entry.agentId && typeof getAgentConfigManager === 'function') {
            try {
                const mgr = getAgentConfigManager();
                const cfgPath = mgr?.getAgentPaths?.(entry.agentId)?.configPath;
                if (cfgPath && await fs.pathExists(cfgPath)) {
                    const agentCfg = await fs.readJson(cfgPath);
                    if (!avatarUrl && typeof agentCfg?.avatarUrl === 'string' && agentCfg.avatarUrl.trim()) {
                        avatarUrl = agentCfg.avatarUrl.trim();
                    }
                    if (!avatarColor && typeof (agentCfg?.avatarCalculatedColor || agentCfg?.avatarColor) === 'string') {
                        avatarColor = String(agentCfg.avatarCalculatedColor || agentCfg.avatarColor).trim();
                    }
                }
            } catch {
                // 保持默认兜底
            }
        }
        return { name, avatarUrl, avatarColor };
    }

    function getOrCreateExternalRunner(work) {
        if (!work?.id || !work.workspace?.path) {
            throw new Error('蓝图工作缺少有效工作区路径，无法初始化外部执行器');
        }
        const existing = externalRunners.get(work.id);
        if (existing) return existing;
        const factory = typeof externalRunnerFactory === 'function' ? externalRunnerFactory : createExternalRunner;
        const jobRoot = path.join(projectStore.getWorkDir(work.workspace.path, work.id), 'jobs');
        const runner = factory({
            jobRoot,
            maxConcurrent: 1,
            defaultTimeoutSec: Math.max(30, Number(work.settings?.externalTimeoutSec) || 600),
            redact: true,
            onJobOutput: (job, textChunk) => {
                const jid = job?.id || job?.jobId || '';
                const st = externalStreamStates.get(jid);
                if (st && !st.ended) {
                    st.parser.pushChunk(textChunk);
                }
            },
            onJobUpdated: (job) => {
                if (!job?.workId || !job?.nodeId) return;
                const jid = job.id || job.jobId || '';
                const entry = [...topicIndex.values()].find(
                    (item) => item.workId === job.workId && item.nodeId === job.nodeId
                );
                emitEvent({
                    type: 'external-job-updated',
                    workId: job.workId,
                    nodeId: job.nodeId,
                    topicId: entry?.topicId || '',
                    job,
                });
                if (entry && job.status === 'running') {
                    const st = externalStreamStates.get(jid);
                    if (st && !st.started && !st.startTimer) {
                        st.startTimer = setTimeout(() => ensureExternalStreamStarted(st), 20);
                    }
                    void persistStatus(entry, {
                        status: 'running',
                        lastError: null,
                        external: {
                            lastJobId: jid,
                            lastJobStatus: 'running',
                        },
                    }).then((updated) => {
                        if (updated) {
                            emitEvent({
                                type: 'node-status',
                                workId: entry.workId,
                                nodeId: entry.nodeId,
                                topicId: entry.topicId,
                                status: 'running',
                                state: updated.state,
                            });
                        }
                    });
                }
            },
            logger,
        });
        externalRunners.set(work.id, runner);
        return runner;
    }

    async function persistStatus(entry, patch) {
        try {
            const { state, node } = await projectStore.updateNodeState({
                workspacePath: entry.workspacePath,
                workId: entry.workId,
                nodeId: entry.nodeId,
                patch,
            });
            syncWork(state);
            return { state, node };
        } catch (error) {
            logger.warn?.('[BlueprintRunner] 更新节点状态失败:', error?.message || error);
            return null;
        }
    }

    async function appendExternalTopicMessage({ scope, message, admission, requestId = '', invitePrompt = '' }) {
        const historyQueue = typeof getHistoryQueue === 'function' ? getHistoryQueue() : null;
        if (historyQueue?.mutate) {
            await historyQueue.mutate(scope, (items) => {
                const list = Array.isArray(items) ? items : [];
                if (!list.some((item) => item && item.id === message.id)) {
                    list.push(message);
                }
                return list;
            });
            return { accepted: true, via: 'historyQueue' };
        }
        // 仅作无 historyQueue 注入时的兜底（且严禁把 role=user 提交给会强制自动回复的 admission）
        if (admission?.submit && message.role !== 'user') {
            return admission.submit({
                scope,
                message,
                requestId: requestId || crypto.randomUUID(),
                triggerPolicy: 'none',
                invitePrompt: invitePrompt || '[系统提示:] 已记录外部执行器工作日志。',
            });
        }
        return { accepted: false, via: 'skipped' };
    }

    const EXTERNAL_ADAPTER_HANDLERS = {
        agy: {
            ...EXTERNAL_ADAPTER_META.agy,
            getDefaultCommand: () => agyCommand || 'agy',
            probe: (opts) => probeAgyAvailability(opts),
            listModels: (opts) => listAgyModels(opts),
            parseOutput: (raw) => parseAgyStreamOutput(raw),
            createStreamParser: (hooks) => createAgyStreamParser(hooks),
            prepareLaunch: async ({ work, node, extCfg, userPromptText, inputArtifacts, resolvedPacks, timeoutSec, addDirs }) => {
                const rawPromptText = buildAgyTaskPrompt({
                    work,
                    node,
                    userPrompt: userPromptText,
                    inputArtifacts,
                    mode: extCfg.mode,
                    resolvedPacks,
                });
                const promptArg = rawPromptText.length <= 24000
                    ? rawPromptText
                    : `${rawPromptText.slice(0, 23900)}\n[提示过长已截断，完整文件请直接从工作区读取]`;
                const args = buildAgyCliArgs({
                    mode: extCfg.mode,
                    model: extCfg.model || node.model || '',
                    effort: extCfg.effort || '',
                    timeoutSec,
                    sessionId: extCfg.sessionId || '',
                    skipPermissions: true,
                    outputFormat: 'stream-json',
                    addDirs,
                    promptArg,
                });
                return { args, stdinText: '', env: {}, cleanupFiles: [] };
            },
        },
        'minimax-code': {
            ...EXTERNAL_ADAPTER_META['minimax-code'],
            getDefaultCommand: () => mcodeCommand || 'mcode',
            probe: (opts) => probeMcodeAvailability(opts),
            listModels: (opts) => listMcodeModels(opts),
            parseOutput: (raw) => parseMcodeStreamOutput(raw),
            createStreamParser: (hooks) => createMcodeStreamParser(hooks),
            prepareLaunch: async ({ work, node, extCfg, userPromptText, inputArtifacts, resolvedPacks, timeoutSec, jobId, cwd }) => {
                const bundle = buildMcodePromptBundle({
                    work,
                    node,
                    userPrompt: userPromptText,
                    inputArtifacts,
                    mode: extCfg.mode,
                    resolvedPacks,
                });
                const promptsDir = path.join(projectStore.getWorkDir(work.workspace.path, work.id), 'jobs', 'prompts');
                await fs.ensureDir(promptsDir);
                const sysPromptFile = path.join(promptsDir, `${jobId}-system.md`);
                await fs.writeFile(sysPromptFile, bundle.systemText, 'utf8');
                const args = buildMcodeCliArgs({
                    mode: extCfg.mode,
                    model: extCfg.model || node.model || '',
                    effort: extCfg.effort || '',
                    timeoutSec,
                    sessionId: extCfg.sessionId || '',
                    cwd,
                    promptMode: resolveMcodePromptMode({ node, mode: extCfg.mode }),
                    systemPromptFile: sysPromptFile,
                    outputFormat: 'stream-json',
                    useStdin: true,
                });
                return {
                    args,
                    stdinText: bundle.userText,
                    env: { MCODE_DISABLE_TELEMETRY: '1' },
                    cleanupFiles: [sysPromptFile],
                };
            },
        },
    };

    function getExternalAdapterHandler(adapter = 'agy') {
        const key = String(adapter || '').trim().toLowerCase();
        return EXTERNAL_ADAPTER_HANDLERS[key] || EXTERNAL_ADAPTER_HANDLERS.agy;
    }

    async function cleanupTempFiles(files = []) {
        for (const f of files) {
            if (typeof f !== 'string' || !f) continue;
            try { await fs.remove(f); } catch {}
        }
    }

    async function finalizeExternalJobOutput({
        entry,
        scope,
        runner,
        jobId,
        finalJob,
        admission,
        adapterHandler,
        queried = null,
    }) {
        const extDisplay = adapterHandler.displayName;
        const extId = adapterHandler.id;
        const currentActive = activeExternalJobs.get(scope.topicId);
        if (currentActive?.jobId === jobId) {
            activeExternalJobs.delete(scope.topicId);
        }

        const historyQueue = typeof getHistoryQueue === 'function' ? getHistoryQueue() : null;
        if (historyQueue?.read) {
            try {
                const existingHistory = await historyQueue.read(scope);
                if (Array.isArray(existingHistory) && existingHistory.some((m) => (
                    m && m.role === 'assistant' && m._metadata?.jobId === jobId
                ))) {
                    return;
                }
            } catch {}
        }

        let rawOutput = '';
        if (finalJob?.outputPath) {
            try {
                rawOutput = await fs.readFile(finalJob.outputPath, 'utf8');
            } catch {
                rawOutput = '';
            }
        }
        const q = queried || await runner.queryJob(jobId, { tailBytes: 256 * 1024 }).catch(() => null);
        if (!rawOutput) {
            rawOutput = q?.outputTail || '';
        }

        const parsed = adapterHandler.parseOutput(rawOutput);
        const finalStatus = finalJob?.status || (finalJob?.canceled ? 'canceled' : 'failed');
        const externalPatch = {
            lastJobId: jobId,
            lastJobStatus: finalStatus,
            ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
        };

        if (finalStatus === 'canceled' || finalJob?.canceled === true) {
            closeExternalStream(jobId, 'aborted');
            const cancelNote = `[外部执行器已停止] ${extDisplay} 任务 ${jobId} 已取消${finalJob?.error ? `：${finalJob.error}` : ''}`;
            await appendExternalTopicMessage({
                scope,
                admission,
                requestId: `bp_ext_cancel_${jobId}`,
                invitePrompt: '[系统提示:] 已记录外部执行器取消日志。',
                message: {
                    id: `msg_bp_ext_${jobId}_cancel`,
                    role: 'assistant',
                    name: extDisplay,
                    agentId: scope.itemId,
                    avatarUrl: adapterHandler.avatarUrl,
                    content: cancelNote,
                    timestamp: Date.now(),
                    isThinking: false,
                    finishReason: 'stop',
                    _metadata: { createdBy: 'feature:Blueprint', executor: extId, jobId, status: 'canceled' },
                },
            }).catch(() => {});
            const updated = await persistStatus(entry, {
                status: 'idle',
                lastError: null,
                external: externalPatch,
            });
            emitEvent({
                type: 'node-status',
                workId: entry.workId,
                nodeId: entry.nodeId,
                topicId: scope.topicId,
                status: 'idle',
                state: updated?.state || null,
            });
            return;
        }

        const logErrorLines = String(q?.logTail || '')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l && !/^\[[^\]]+\]\s*(?:spawn:|cwd\b)/.test(l));
        const hasFatalResultError = finalStatus !== 'completed' || (!parsed.text && parsed.errors.length > 0);
        if (hasFatalResultError) {
            closeExternalStream(jobId, 'error');
            const errDetail = parsed.errors[0]
                || finalJob?.error
                || logErrorLines[0]
                || `${extDisplay} 执行失败（status=${finalStatus}, exitCode=${finalJob?.exitCode ?? 'null'}）`;
            const bodyParts = [`[外部执行器异常 (${finalStatus})]`];
            if (parsed.text) bodyParts.push(parsed.text);
            bodyParts.push(`错误详情：${errDetail}`);
            await appendExternalTopicMessage({
                scope,
                admission,
                requestId: `bp_ext_err_${jobId}`,
                invitePrompt: '[系统提示:] 已记录外部执行器失败日志。',
                message: {
                    id: `msg_bp_ext_${jobId}_err`,
                    role: 'assistant',
                    name: extDisplay,
                    agentId: scope.itemId,
                    avatarUrl: adapterHandler.avatarUrl,
                    content: bodyParts.join('\n\n'),
                    timestamp: Date.now(),
                    isThinking: false,
                    finishReason: 'error',
                    _metadata: {
                        createdBy: 'feature:Blueprint',
                        executor: extId,
                        jobId,
                        status: finalStatus,
                        exitCode: finalJob?.exitCode,
                        ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
                    },
                },
            }).catch(() => {});
            const updated = await persistStatus(entry, {
                status: 'error',
                lastError: errDetail,
                external: { ...externalPatch, lastJobStatus: finalStatus === 'completed' ? 'failed' : finalStatus },
            });
            emitEvent({
                type: 'node-status',
                workId: entry.workId,
                nodeId: entry.nodeId,
                topicId: scope.topicId,
                status: 'error',
                error: errDetail,
                state: updated?.state || null,
            });
            return;
        }

        const fallbackToolMsg = parsed.toolCalls.length > 0
            ? `[${extDisplay} 执行完成] 已完成 ${parsed.toolCalls.length} 次本地工具调用（无额外文本输出）。`
            : `[${extDisplay} 执行完成] 任务 ${jobId} 已正常结束。`;
        const assistantContent = parsed.text || fallbackToolMsg;
        const assistantMsg = {
            id: `msg_bp_ext_${jobId}`,
            role: 'assistant',
            name: extDisplay,
            agentId: scope.itemId,
            avatarUrl: adapterHandler.avatarUrl,
            content: assistantContent,
            timestamp: Date.now(),
            isThinking: false,
            finishReason: 'completed',
            _metadata: {
                createdBy: 'feature:Blueprint',
                executor: extId,
                jobId,
                status: 'completed',
                toolCallsCount: parsed.toolCalls.length,
                ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
                ...(parsed.usage ? { usage: parsed.usage } : {}),
            },
        };
        closeExternalStream(jobId, 'completed');
        await persistStatus(entry, { external: externalPatch });
        await appendExternalTopicMessage({
            scope,
            admission,
            requestId: `bp_ext_done_${jobId}`,
            invitePrompt: `[系统提示:] 已将 ${extDisplay} 外部执行结果写入节点工作记录话题。`,
            message: assistantMsg,
        });
        await onTurnPersisted(scope, assistantMsg);
    }

    async function finalizeExternalJob({ entry, scope, runner, jobId, admission, adapter = 'agy', cleanupFiles = [] }) {
        const adapterHandler = getExternalAdapterHandler(adapter || entry?.externalAdapter || 'agy');
        let finalJob;
        try {
            finalJob = await runner.waitForJob(jobId);
        } catch (error) {
            await cleanupTempFiles(cleanupFiles);
            closeExternalStream(jobId, 'error');
            const msg = error?.message || String(error);
            activeExternalJobs.delete(scope.topicId);
            const updated = await persistStatus(entry, {
                status: 'error',
                lastError: msg,
                external: { lastJobId: jobId, lastJobStatus: 'failed' },
            });
            emitEvent({
                type: 'node-status',
                workId: entry.workId,
                nodeId: entry.nodeId,
                topicId: scope.topicId,
                status: 'error',
                error: msg,
                state: updated?.state || null,
            });
            return;
        }
        await cleanupTempFiles(cleanupFiles);
        await finalizeExternalJobOutput({ entry, scope, runner, jobId, finalJob, admission, adapterHandler });
    }

    async function dispatchExternalNodeTurn({ work, node, scope, message, admission }) {
        const extCfg = projectStore.normalizeExternalConfig(node.external);
        const adapterHandler = getExternalAdapterHandler(extCfg.adapter);
        const entry = topicIndex.get(node.topicId) || {
            workspacePath: work.workspace.path,
            workId: work.id,
            nodeId: node.id,
            nodeCode: node.code || '',
            agentId: node.agentId,
            topicId: node.topicId,
            nodeType: 'external',
            externalAdapter: adapterHandler.id,
            nodeName: node.name,
            agentName: node.agentName || node.agentId,
        };
        const inputIds = new Set(Array.isArray(node.inputArtifactIds) ? node.inputArtifactIds : []);
        const inputArtifacts = (Array.isArray(work.artifacts) ? work.artifacts : [])
            .filter((art) => art && inputIds.has(art.id));

        // 外部节点历史只直接写入 historyQueue，绝不调用 topicAdmission.submit（admission 对 role=user 会强制唤醒 VCP LLM）
        const receipt = await appendExternalTopicMessage({
            scope,
            message,
            admission,
            requestId: crypto.randomUUID(),
            invitePrompt: '[系统提示:] 已登记外部执行节点工作单，不触发 VCP 对话生成。',
        });

        const resolvedPacks = resolveNodePacks(
            typeof getPackRegistry === 'function' ? getPackRegistry() : [],
            node
        );
        const timeoutSec = Math.max(30, Number(work.settings?.externalTimeoutSec) || 600);
        const addDirs = [work.workspace.path];
        if (node.worktreePath) addDirs.push(node.worktreePath);
        const jobCwd = node.worktreePath || work.workspace.path;
        const runner = getOrCreateExternalRunner(work);
        turnStartTimes.set(node.topicId, Date.now());
        const jobId = `job_bp_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
        const launch = await adapterHandler.prepareLaunch({
            work,
            node,
            extCfg,
            userPromptText: projectStore.extractMessageText(message.content),
            inputArtifacts,
            resolvedPacks,
            timeoutSec,
            addDirs,
            jobId,
            cwd: jobCwd,
        });

        const streamContext = {
            agentId: node.agentId,
            agentName: adapterHandler.displayName,
            topicId: node.topicId,
            itemType: 'agent',
            avatarUrl: adapterHandler.avatarUrl,
            avatarColor: adapterHandler.avatarColor,
        };
        const streamState = {
            jobId,
            messageId: `stream_bp_ext_${jobId}`,
            workId: work.id,
            nodeId: node.id,
            topicId: node.topicId,
            agentId: node.agentId,
            context: streamContext,
            started: false,
            ended: false,
            sawToolStep: false,
            inTextResponse: false,
            startTimer: null,
            parser: null,
        };
        streamState.parser = adapterHandler.createStreamParser({
            onToolStep: ({ toolName }) => {
                streamState.sawToolStep = true;
                if (streamState.inTextResponse) {
                    emitExternalStreamDelta(streamState, '\n');
                    streamState.inTextResponse = false;
                }
                emitExternalStreamDelta(streamState, `> 🔧 执行工具：\`${toolName}\`\n`);
            },
            onTextDelta: (delta) => {
                if (streamState.sawToolStep && !streamState.inTextResponse) {
                    emitExternalStreamDelta(streamState, '\n');
                }
                streamState.inTextResponse = true;
                emitExternalStreamDelta(streamState, delta);
            },
        });
        externalStreamStates.set(jobId, streamState);

        let job;
        try {
            job = await runner.submitJob({
                jobId,
                workId: work.id,
                nodeId: node.id,
                adapter: adapterHandler.id,
                mode: extCfg.mode,
                command: extCfg.binPath || adapterHandler.getDefaultCommand(),
                args: launch.args,
                stdinText: launch.stdinText || '',
                cwd: jobCwd,
                allowedRoots: addDirs,
                env: launch.env || {},
                proxyUrl: extCfg.proxyUrl || '',
                stripHostApiKeys: true,
                timeoutSec,
                detachable: Boolean(work.settings?.keepExternalAliveOnExit),
            });
        } catch (error) {
            externalStreamStates.delete(jobId);
            await cleanupTempFiles(launch.cleanupFiles);
            throw error;
        }
        activeExternalJobs.set(node.topicId, {
            workId: work.id,
            nodeId: node.id,
            jobId: job.jobId,
            adapter: adapterHandler.id,
        });
        if (job.status === 'running' && !streamState.started && !streamState.startTimer) {
            streamState.startTimer = setTimeout(() => ensureExternalStreamStarted(streamState), 20);
        }

        const initialStatus = 'running';
        const updated = await projectStore.updateNodeState({
            workspacePath: work.workspace.path,
            workId: work.id,
            nodeId: node.id,
            patch: {
                status: initialStatus,
                lastError: null,
                external: {
                    lastJobId: job.jobId,
                    lastJobStatus: job.status,
                },
            },
        });
        syncWork(updated.state);
        emitEvent({
            type: 'node-status',
            workId: work.id,
            nodeId: node.id,
            topicId: node.topicId,
            status: initialStatus,
            state: updated.state,
        });
        emitEvent({
            type: 'external-job-updated',
            workId: work.id,
            nodeId: node.id,
            topicId: node.topicId,
            job,
        });

        void finalizeExternalJob({
            entry,
            scope,
            runner,
            jobId: job.jobId,
            admission,
            adapter: adapterHandler.id,
            cleanupFiles: launch.cleanupFiles,
        });
        return { state: updated.state, node: updated.node, message, receipt, job };
    }

    async function ensureNodeIsolationPrepared(work, node, { overrideMode = null } = {}) {
        if (!work?.id || !work?.workspace?.path || !node?.id) {
            return { state: work, node, provisioned: false };
        }
        let targetWork = work;
        let targetNode = node;
        if (overrideMode && worktreeManager.ISOLATION_MODES.has(overrideMode) && overrideMode !== node.isolation?.mode) {
            const updMode = await projectStore.updateNodeState({
                workspacePath: work.workspace.path,
                workId: work.id,
                nodeId: node.id,
                patch: { isolation: { mode: overrideMode } },
            });
            targetWork = updMode.state;
            targetNode = updMode.node;
            syncWork(targetWork);
        }

        const wsSvc = typeof getWorkspaceService === 'function' ? getWorkspaceService() : null;
        const result = await worktreeManager.provisionNodeIsolation({
            work: targetWork,
            node: targetNode,
            workspaceService: wsSvc,
            forgeService,
        });

        const prevWorktree = targetNode.worktreePath || null;
        const prevForgeId = targetNode.forgeProjectId || null;
        const prevIso = targetNode.isolation || {};
        const changed = prevWorktree !== (result.worktreePath || null)
            || prevForgeId !== (result.forgeProjectId || null)
            || prevIso.status !== result.isolation.status
            || prevIso.branch !== result.isolation.branch
            || prevIso.reason !== result.isolation.reason;

        if (!changed) {
            return { state: targetWork, node: targetNode, result };
        }

        const updated = await projectStore.updateNodeState({
            workspacePath: targetWork.workspace.path,
            workId: targetWork.id,
            nodeId: targetNode.id,
            patch: {
                worktreePath: result.worktreePath || null,
                forgeProjectId: result.forgeProjectId || null,
                isolation: result.isolation,
            },
        });
        syncWork(updated.state);
        emitEvent({
            type: 'node-isolation-updated',
            workId: targetWork.id,
            nodeId: targetNode.id,
            isolation: updated.node.isolation,
            forgeProjectId: updated.node.forgeProjectId,
            worktreePath: updated.node.worktreePath,
            state: updated.state,
        });
        return { state: updated.state, node: updated.node, result };
    }

    async function dispatchNodeMessage({
        work,
        node,
        message,
        invitePrompt = DEFAULT_INVITE_PROMPT,
        respectConcurrency = true,
        enforceGates = true,
        ignoreQuestionGate = false,
    }) {
        const admission = typeof getTopicAdmission === 'function' ? getTopicAdmission() : null;
        if (node.nodeType !== 'external' && !admission?.submit) {
            throw new Error('宿主 topicAdmission 服务未就绪');
        }
        if (enforceGates) {
            const gates = projectStore.checkNodeApprovalGates(work, node);
            if (gates.blocked) {
                throw new Error(gates.artifactGates[0].message);
            }
            if (!ignoreQuestionGate && gates.pendingQuestions.length > 0) {
                throw new Error(`收件箱拦截：节点「${node.name}」有待用户回复的提问「${gates.pendingQuestions[0].title}」，请先在收件箱回复或直接发送指令`);
            }
            // M1 对齐参考版「你开口」：用户直接发消息给节点时自动消掉该节点的待回复提问收件项
            if (ignoreQuestionGate && gates.pendingQuestions.length > 0) {
                for (const qItem of gates.pendingQuestions) {
                    try {
                        const resolvedQ = await projectStore.resolveInboxItem({
                            workspacePath: work.workspace.path,
                            workId: work.id,
                            itemId: qItem.id,
                            status: 'answered',
                            replyText: '用户已在节点对话中直接回复',
                            appDataRoot,
                        });
                        work = resolvedQ.state;
                        syncWork(work);
                    } catch (error) {
                        logger.warn?.('[BlueprintRunner] 自动消单提问收件项失败:', error?.message || error);
                    }
                }
            }
        }

        const isoPrepared = await ensureNodeIsolationPrepared(work, node);
        work = isoPrepared.state;
        node = isoPrepared.node;

        const scope = { itemType: 'agent', itemId: node.agentId, topicId: node.topicId };
        if (node.nodeType === 'external') {
            return dispatchExternalNodeTurn({ work, node, scope, message, admission });
        }

        // 与 VCPChat 原生心流锁互斥语义对齐：若该 Agent 已被其他话题的心流锁占用，禁止其他节点抢占运行
        if (typeof getFlowlockStatus === 'function' && node.agentId) {
            const flStat = await Promise.resolve(getFlowlockStatus(node.agentId)).catch(() => null);
            if (flStat?.locked && flStat.topicId && flStat.topicId !== node.topicId) {
                const holder = (work.nodes || []).find((n) => n && n.topicId === flStat.topicId);
                const holderLabel = holder ? `「${holder.code ? `${holder.code} ` : ''}${holder.name}」` : '其他话题';
                throw new Error(`心流锁互斥：Agent「${node.agentName || node.agentId}」当前正被${holderLabel}的心流锁占用，请先停止该心流锁再运行其他节点`);
            }
        }

        if (respectConcurrency && node.status !== 'running') {
            const maxConcurrent = Math.max(1, Number(work.settings?.maxConcurrentNodes) || 3);
            const runningOthers = work.nodes.filter((item) => item && item.id !== node.id && item.status === 'running');
            if (runningOthers.length >= maxConcurrent) {
                throw new Error(`已达到最大并行节点上限（${maxConcurrent}），请先暂停其他运行中节点或调高并发上限`);
            }
        }
        const overrideModel = typeof node.model === 'string' ? node.model.trim() : '';
        const central = (() => {
            if (!overrideModel || typeof getBackgroundTransport !== 'function') return null;
            try { return getBackgroundTransport(); } catch { return null; }
        })();
        const historyQueue = typeof getHistoryQueue === 'function' ? getHistoryQueue() : null;
        const agentConfigManager = typeof getAgentConfigManager === 'function' ? getAgentConfigManager() : null;

        // M2：轮前 Selector 动态阶段路由（当节点解析出 >=1 个 before_turn tactic 时，自动路由并更新 activeTacticId）
        try {
            const allPacks = await listPacks(appDataRoot).catch(() => []);
            const masterPack = node.masterId
                ? allPacks.find((p) => p && p.kind === 'master' && p.id === node.masterId) || null
                : null;
            const resolvedFw = frameworkStore.resolveNodeFramework({ node, masterPack });
            const tactics = resolvedFw.before_turn || [];
            if (tactics.length > 0) {
                let recentMessages = [];
                if (historyQueue?.read) {
                    const hist = await historyQueue.read(scope).catch(() => []);
                    recentMessages = (Array.isArray(hist) ? hist : []).slice(-6).map((m) => ({
                        role: m?.role || 'user',
                        text: projectStore.extractMessageText(m?.content),
                    }));
                }
                const bgTransport = typeof getBackgroundTransport === 'function'
                    ? (() => { try { return getBackgroundTransport(); } catch { return null; } })()
                    : null;
                const selRes = await tacticSelector.selectTacticForTurn({
                    tactics,
                    currentTacticId: node.activeTacticId || '',
                    recentMessages,
                    incomingMessage: projectStore.extractMessageText(message?.content),
                    model: work.settings?.selectorModel || node.model || '',
                    transport: bgTransport,
                });
                if (selRes.tacticId && selRes.tacticId !== (node.activeTacticId || '')) {
                    const tacUpd = await projectStore.updateNodeState({
                        workspacePath: work.workspace.path,
                        workId: work.id,
                        nodeId: node.id,
                        patch: { activeTacticId: selRes.tacticId },
                    });
                    work = tacUpd.state;
                    node = tacUpd.node;
                    syncWork(work);
                }
            }
        } catch (error) {
            logger.warn?.('[BlueprintRunner] 轮前 Selector 阶段路由降级:', error?.message || error);
        }
        // 若宿主支持 chat:request-model-config 钩子，直接走原生 admission 流式链路，
        // 由 promptInjector.handleRequestModelConfig 在发请求前透明覆写模型（保留完整流式+双端状态同步）；
        // 仅在独立单测等无原生钩子环境回退到后台非流式 runModelOverrideTurn。
        const useModelOverrideDispatch = Boolean(
            overrideModel && !preferNativeModelOverride && node.status !== 'running'
            && central?.send && historyQueue?.read && historyQueue?.mutate
            && agentConfigManager?.getAgentPaths && typeof readSettings === 'function'
        );

        const receipt = await admission.submit({
            scope,
            message,
            requestId: crypto.randomUUID(),
            triggerPolicy: useModelOverrideDispatch ? 'none' : 'reply',
            invitePrompt,
            ...(overrideModel ? { options: { model: overrideModel } } : {}),
        });

        if (node.flowlock?.enabled) {
            await armNodeFlowlockRequest(node, message.id).catch((err) => {
                logger.warn?.('[BlueprintRunner] 挂接单路 Flowlock 请求失败:', err?.message || err);
            });
        }

        const updated = await projectStore.updateNodeState({
            workspacePath: work.workspace.path,
            workId: work.id,
            nodeId: node.id,
            patch: { status: 'running', lastError: null },
        });
        turnStartTimes.set(node.topicId, Date.now());
        syncWork(updated.state);
        emitEvent({
            type: 'node-status',
            workId: work.id,
            nodeId: node.id,
            topicId: node.topicId,
            status: 'running',
            state: updated.state,
        });

        if (useModelOverrideDispatch) {
            const entry = topicIndex.get(node.topicId) || {
                workspacePath: work.workspace.path,
                workId: work.id,
                nodeId: node.id,
                agentId: node.agentId,
                nodeName: node.name,
                agentName: node.agentName || node.agentId,
            };
            const prev = localOverrideRuns.get(node.topicId);
            if (prev) prev.controller.abort();
            const controller = new AbortController();
            const localMessageId = `bp_model_${crypto.randomUUID()}`;
            localOverrideRuns.set(node.topicId, { controller, messageId: localMessageId });
            localOverrideMessageIds.add(localMessageId);
            activeMessageIds.set(node.topicId, localMessageId);
            void runModelOverrideTurn({
                entry,
                scope,
                userMessageId: message.id,
                overrideModel,
                localMessageId,
                controller,
                central,
                historyQueue,
                agentConfigManager,
            });
        }

        return { state: updated.state, node: updated.node, message, receipt };
    }

    async function startNode({ workspacePath, workId, nodeId, promptText = '', attachments = [] } = {}) {
        const work = await projectStore.readWorkState(workspacePath, workId);
        syncWork(work);
        const node = work.nodes.find((item) => item && item.id === nodeId);
        if (!node) throw new Error(`未找到节点: ${nodeId}`);

        const cleanPrompt = typeof promptText === 'string' ? promptText.trim() : '';
        const explicitAttachments = Array.isArray(attachments) ? attachments.filter((item) => item && typeof item === 'object') : [];
        const contractAttachments = !cleanPrompt && explicitAttachments.length === 0 && Array.isArray(node.descriptionAttachments)
            ? node.descriptionAttachments.filter((item) => item && typeof item === 'object')
            : [];
        const cleanAttachments = explicitAttachments.length > 0 ? explicitAttachments : contractAttachments;
        const content = cleanPrompt || (explicitAttachments.length > 0 ? '' : buildDefaultTaskMessage(work, node));
        const message = {
            id: `msg_${crypto.randomUUID()}`,
            role: 'user',
            content,
            ...(cleanAttachments.length > 0 ? { attachments: cleanAttachments } : {}),
            timestamp: Date.now(),
            isThinking: false,
            finishReason: 'completed',
        };
        return dispatchNodeMessage({
            work,
            node,
            message,
            invitePrompt: DEFAULT_INVITE_PROMPT,
            respectConcurrency: true,
            enforceGates: true,
            ignoreQuestionGate: Boolean(cleanPrompt || cleanAttachments.length > 0),
        });
    }

    /** 发送节点间点对点纸条（S1.4）：送入收件节点独立 Topic 并按需标记等待一次性回执。 */
    async function sendNote({
        workspacePath,
        workId,
        fromNodeId,
        toNodeId,
        content,
        wantReply = true,
        wakeSender = false,
        id = '',
    } = {}) {
        const created = await projectStore.createNote({
            workspacePath,
            workId,
            fromNodeId,
            toNodeId,
            content,
            wantReply,
            wakeSender,
            id,
            appDataRoot,
        });
        let work = created.state;
        const { note, fromNode, toNode } = created;
        syncWork(work);

        const fromLabel = `${fromNode.code ? `${fromNode.code} ` : ''}${fromNode.name}`.trim();
        const replyGuide = note.wantReply
            ? `\n（此纸条需要回复：请在本轮直接回应对方问题；亦可使用 <<<[BLUEPRINT_REPLY_NOTE]>>>{"noteId":"${note.id}","reply":"简要答复"}<<<[END_BLUEPRINT_REPLY_NOTE]>>> 指定回执，每张仅回一次。）`
            : '\n（此纸条仅作同步告知，无需回复。）';
        const dispatchMsg = {
            id: `msg_bp_note_${note.id}`,
            role: 'user',
            content: `[蓝图纸条 ${note.id}] 来自「${fromLabel}」（${fromNode.id}）：\n${note.content}${replyGuide}`,
            timestamp: Date.now(),
            isThinking: false,
            finishReason: 'completed',
            _metadata: { createdBy: 'feature:Blueprint', noteId: note.id, fromNodeId: fromNode.id, toNodeId: toNode.id },
        };

        try {
            const dispatched = await dispatchNodeMessage({
                work,
                node: toNode,
                message: dispatchMsg,
                invitePrompt: `[系统提示:] 收到来自节点「${fromLabel}」的点对点纸条（${note.id}），请围绕纸条问题结合本节点工作回应。`,
                respectConcurrency: toNode.status !== 'running',
                enforceGates: true,
                ignoreQuestionGate: true,
            });
            work = dispatched.state;
            const upd = await projectStore.updateNote({
                workspacePath: work.workspace.path,
                workId: work.id,
                noteId: note.id,
                patch: {
                    status: note.wantReply ? 'awaiting_reply' : 'sent',
                    dispatchMessageId: dispatchMsg.id,
                    error: '',
                },
                appDataRoot,
            });
            work = upd.state;
            syncWork(work);
            emitEvent({
                type: 'note-updated',
                workId: work.id,
                note: upd.note,
                state: work,
            });
            return { state: work, note: upd.note, dispatched: true };
        } catch (error) {
            const errMsg = error?.message || String(error);
            const upd = await projectStore.updateNote({
                workspacePath: work.workspace.path,
                workId: work.id,
                noteId: note.id,
                patch: { status: 'error', error: errMsg },
                appDataRoot,
            });
            work = upd.state;
            syncWork(work);
            emitEvent({
                type: 'note-updated',
                workId: work.id,
                note: upd.note,
                state: work,
            });
            throw error;
        }
    }

    async function runModelOverrideTurn({
        entry,
        scope,
        userMessageId,
        overrideModel,
        localMessageId,
        controller,
        central,
        historyQueue,
        agentConfigManager,
    }) {
        try {
            const [{ configPath }, settings, history, orchestratorMod] = await Promise.all([
                Promise.resolve(agentConfigManager.getAgentPaths(entry.agentId)),
                readSettings(),
                historyQueue.run(scope, () => historyQueue.read(scope)),
                import('../chat/singleChatRequestOrchestrator.js'),
            ]);
            if (!await fs.pathExists(configPath)) {
                throw new Error(`未找到目标 Agent 配置: ${entry.agentId}`);
            }
            const agentConfig = await fs.readJson(configPath);
            const getFm = () => fileManager || require('../fileManager');
            const orchestrator = orchestratorMod.createSingleChatRequestOrchestrator({
                tavernEngine: require('../tavernRulesEngine'),
                electronAPI: {
                    resolveConversationContext: resolveConversationContext || ((owner) => require('../services/conversationContext').resolve(owner)),
                    expandWorkspacePlaceholders: expandWorkspacePlaceholders || (async (text, snapshot) => ({
                        success: true,
                        text: await require('../ipc/workspaceHandlers').expandPlaceholders(text, snapshot),
                    })),
                    getFileAsBase64: (filePath) => getFm().getFileAsBase64(filePath),
                    getTextContent: (filePath, hint) => getFm().getTextContent(filePath, hint),
                    readLiveReference: (att) => getFm().readLiveReference(att),
                    sendToVCP: (...args) => central.send(controller.signal, ...args),
                },
            });
            const cleanHistory = (Array.isArray(history) ? history : []).filter((item) => item && !item.isThinking);
            const context = {
                agentId: entry.agentId,
                topicId: scope.topicId,
                itemType: 'agent',
                agentName: agentConfig.name || entry.agentName || entry.agentId,
                avatarUrl: agentConfig.avatarUrl,
                avatarColor: agentConfig.avatarCalculatedColor || agentConfig.avatarColor,
            };
            const prepared = await orchestrator.buildRequest({
                settings,
                agentConfig: { ...agentConfig, model: overrideModel },
                history: cleanHistory,
                messageId: localMessageId,
                context,
                currentUserMessageId: userMessageId,
                modelConfigOverrides: { model: overrideModel, stream: false },
            });
            controller.signal.throwIfAborted();
            const result = typeof orchestrator.sendPrepared === 'function'
                ? await orchestrator.sendPrepared(prepared, settings)
                : await central.send(
                    controller.signal, settings.vcpServerUrl, settings.vcpApiKey,
                    prepared.messages, prepared.modelConfig, prepared.messageId, false, prepared.context,
                );
            controller.signal.throwIfAborted();
            const response = result?.response ?? result;
            if (response?.error || !Array.isArray(response?.choices) || response.choices.length === 0) {
                throw new Error(response?.error || '模型覆盖调用未返回有效回复');
            }
            const contextUsage = normalizeContextUsage(response.usage);
            const assistantMessage = {
                id: localMessageId,
                role: 'assistant',
                name: agentConfig.name || entry.agentName || entry.agentId,
                agentId: entry.agentId,
                avatarUrl: agentConfig.avatarUrl,
                avatarColor: agentConfig.avatarCalculatedColor || agentConfig.avatarColor,
                content: response.choices[0]?.message?.content ?? '',
                timestamp: Date.now(),
                finishReason: response.choices[0]?.finish_reason || 'completed',
                isThinking: false,
                ...(contextUsage ? { contextUsage } : {}),
            };
            await historyQueue.mutate(scope, (items) => {
                const list = Array.isArray(items) ? items : [];
                if (!list.some((item) => item && item.id === assistantMessage.id)) {
                    list.push(assistantMessage);
                }
                return list;
            }, { requireExisting: true });
            await onTurnPersisted(scope, assistantMessage);
        } catch (error) {
            const isAborted = controller.signal.aborted || error?.name === 'AbortError' || /abort/i.test(error?.message || '');
            if (!isAborted) {
                logger.warn?.('[BlueprintRunner] 模型覆盖节点执行失败:', error?.message || error);
            }
            const status = isAborted ? 'idle' : 'error';
            const patch = isAborted
                ? { status: 'idle', lastError: null }
                : { status: 'error', lastError: String(error?.message || error) };
            const updated = await persistStatus(entry, patch);
            emitEvent({
                type: 'node-status',
                workId: entry.workId,
                nodeId: entry.nodeId,
                topicId: scope.topicId,
                status,
                ...(isAborted ? {} : { error: patch.lastError }),
                state: updated?.state || null,
            });
        } finally {
            const current = localOverrideRuns.get(scope.topicId);
            if (current && current.messageId === localMessageId) {
                localOverrideRuns.delete(scope.topicId);
            }
            if (activeMessageIds.get(scope.topicId) === localMessageId) {
                activeMessageIds.delete(scope.topicId);
            }
            localOverrideMessageIds.delete(localMessageId);
        }
    }

    async function pauseNode({ workspacePath, workId, nodeId } = {}) {
        const work = await projectStore.readWorkState(workspacePath, workId);
        const node = work.nodes.find((item) => item && item.id === nodeId);
        if (!node) throw new Error(`未找到节点: ${nodeId}`);

        if (node.nodeType === 'external') {
            const activeExt = activeExternalJobs.get(node.topicId);
            const targetJobId = activeExt?.jobId || node.external?.lastJobId || '';
            let result = { cancelled: false, jobId: targetJobId };
            if (targetJobId) {
                const runner = getOrCreateExternalRunner(work);
                result = await runner.cancelJob(targetJobId, { reason: '用户在蓝图暂停/停止节点' });
            }
            activeExternalJobs.delete(node.topicId);
            const updated = await projectStore.updateNodeState({
                workspacePath: work.workspace.path,
                workId: work.id,
                nodeId: node.id,
                patch: {
                    status: 'idle',
                    lastError: null,
                    ...(targetJobId ? { external: { lastJobId: targetJobId, lastJobStatus: 'canceled' } } : {}),
                },
            });
            syncWork(updated.state);
            emitEvent({
                type: 'node-status',
                workId: work.id,
                nodeId: node.id,
                topicId: node.topicId,
                status: 'idle',
                state: updated.state,
            });
            return { state: updated.state, node: updated.node, result };
        }

        if (typeof interruptTopic !== 'function') {
            throw new Error('宿主 interruptTopic 能力未就绪');
        }
        const scope = { itemType: 'agent', itemId: node.agentId, topicId: node.topicId };
        const localRun = localOverrideRuns.get(node.topicId);
        if (localRun) {
            localOverrideRuns.delete(node.topicId);
            localRun.controller.abort();
        }
        const activeMessageId = activeMessageIds.get(node.topicId) || localRun?.messageId || null;
        let result;
        if (localRun && typeof getBackgroundTransport === 'function') {
            try {
                const central = getBackgroundTransport();
                result = await central?.interrupt?.(activeMessageId);
            } catch {
                result = await interruptTopic({ scope, messageId: activeMessageId });
            }
        } else {
            result = await interruptTopic({ scope, messageId: activeMessageId });
        }
        activeMessageIds.delete(node.topicId);
        if (node.flowlock?.enabled) {
            await clearNodeFlowlockRequest(node).catch(() => {});
        }

        const updated = await projectStore.updateNodeState({
            workspacePath: work.workspace.path,
            workId: work.id,
            nodeId: node.id,
            patch: { status: 'idle', lastError: null },
        });
        syncWork(updated.state);
        emitEvent({
            type: 'node-status',
            workId: work.id,
            nodeId: node.id,
            topicId: node.topicId,
            status: 'idle',
            state: updated.state,
        });
        return { state: updated.state, node: updated.node, result };
    }

    async function resumeNode({ workspacePath, workId, nodeId } = {}) {
        const work = await projectStore.readWorkState(workspacePath, workId);
        const node = work.nodes.find((item) => item && item.id === nodeId);
        if (!node) throw new Error(`未找到节点: ${nodeId}`);

        if (node.nodeType === 'external') {
            const meta = getExternalAdapterMeta(node.external?.adapter);
            return startNode({
                workspacePath,
                workId,
                nodeId,
                promptText: `请继续推进本节点当前任务（若存在已保存的 ${meta.displayName} 会话，将自动尝试恢复上下文）。`,
            });
        }

        const admission = typeof getTopicAdmission === 'function' ? getTopicAdmission() : null;
        if (!admission?.resume) {
            throw new Error('宿主 topicAdmission.resume 未就绪');
        }

        const scope = { itemType: 'agent', itemId: node.agentId, topicId: node.topicId };
        const result = await admission.resume(scope);
        const updated = await projectStore.updateNodeState({
            workspacePath: work.workspace.path,
            workId: work.id,
            nodeId: node.id,
            patch: { status: 'running', lastError: null },
        });
        turnStartTimes.set(node.topicId, Date.now());
        syncWork(updated.state);
        emitEvent({
            type: 'node-status',
            workId: work.id,
            nodeId: node.id,
            topicId: node.topicId,
            status: 'running',
            state: updated.state,
        });
        return { state: updated.state, node: updated.node, result };
    }

    function onRequestStart(messageId, context) {
        if (!context?.topicId || !context?.agentId) return;
        const entry = topicIndex.get(context.topicId);
        if (!entry || entry.agentId !== context.agentId || entry.nodeType === 'external') return;
        if (typeof messageId === 'string' && messageId) {
            activeMessageIds.set(context.topicId, messageId);
        }
        turnToolActions.set(context.topicId, {
            publishedArtifacts: [],
            publishedKeys: new Set(),
            createdInboxItems: [],
            askedKeys: new Set(),
            sentNotes: [],
            sentNoteKeys: new Set(),
            repliedNotes: [],
            createdProposals: [],
            proposedTitles: new Set(),
            propagations: [],
        });
        streamBuffers.set(context.topicId, { text: '', lastEmitAt: 0 });
        emitEvent({
            type: 'stream-event',
            workId: entry.workId,
            nodeId: entry.nodeId,
            topicId: context.topicId,
            payload: {
                type: 'start',
                messageId: messageId || '',
                agentId: entry.agentId,
                agentName: entry.agentName,
                topicId: context.topicId,
            },
        });
        void persistStatus(entry, { status: 'running', lastError: null }).then((updated) => {
            if (updated?.node?.flowlock?.enabled === true && updated.node.nodeType !== 'external') {
                void armNodeFlowlockRequest(updated.node, messageId || '').catch((err) => {
                    logger.warn?.('[BlueprintRunner] onRequestStart 挂接单路 Flowlock 失败:', err?.message || err);
                });
            }
            emitEvent({
                type: 'node-status',
                workId: entry.workId,
                nodeId: entry.nodeId,
                topicId: context.topicId,
                status: 'running',
                messageId,
                state: updated?.state || null,
            });
        });
    }

    function onStreamPayload(payload) {
        const context = payload?.context;
        if (!context?.topicId || !context?.agentId) return;
        const entry = topicIndex.get(context.topicId);
        if (!entry || entry.agentId !== context.agentId || entry.nodeType === 'external') return;

        emitEvent({
            type: 'stream-event',
            workId: entry.workId,
            nodeId: entry.nodeId,
            topicId: context.topicId,
            payload: {
                type: payload.type,
                messageId: payload.messageId || activeMessageIds.get(context.topicId) || '',
                chunk: payload.chunk,
                error: payload.error,
                aborted: Boolean(payload.aborted),
                finishReason: payload.finishReason,
                context: {
                    agentId: entry.agentId,
                    agentName: entry.agentName,
                    topicId: context.topicId,
                    itemType: 'agent',
                },
            },
        });

        if (payload.type === 'data') {
            const delta = payload.chunk?.choices?.[0]?.delta?.content;
            if (typeof delta === 'string' && delta) {
                const buf = streamBuffers.get(context.topicId) || { text: '', lastEmitAt: 0 };
                buf.text += delta;
                const now = Date.now();
                if (now - buf.lastEmitAt >= 80) {
                    buf.lastEmitAt = now;
                    emitEvent({
                        type: 'stream-delta',
                        workId: entry.workId,
                        nodeId: entry.nodeId,
                        topicId: context.topicId,
                        text: buf.text,
                    });
                }
                streamBuffers.set(context.topicId, buf);
            }
            return;
        }

        if (payload.type === 'end' && !payload.aborted) {
            const msgId = payload.messageId || activeMessageIds.get(context.topicId) || '';
            activeMessageIds.delete(context.topicId);
            streamBuffers.delete(context.topicId);
            schedulePersistedCompletion({
                scope: { itemType: 'agent', itemId: entry.agentId, topicId: context.topicId },
                messageId: msgId,
            });
            return;
        }

        if (payload.type === 'end' && payload.aborted) {
            activeMessageIds.delete(context.topicId);
            streamBuffers.delete(context.topicId);
            void persistStatus(entry, { status: 'idle', lastError: null }).then((updated) => {
                emitEvent({
                    type: 'node-status',
                    workId: entry.workId,
                    nodeId: entry.nodeId,
                    topicId: context.topicId,
                    status: 'idle',
                    state: updated?.state || null,
                });
            });
            return;
        }

        if (payload.type === 'error') {
            activeMessageIds.delete(context.topicId);
            streamBuffers.delete(context.topicId);
            const errorText = payload.error || '节点执行发生错误';
            void persistStatus(entry, { status: 'error', lastError: String(errorText) }).then((updated) => {
                emitEvent({
                    type: 'node-status',
                    workId: entry.workId,
                    nodeId: entry.nodeId,
                    topicId: context.topicId,
                    status: 'error',
                    error: String(errorText),
                    state: updated?.state || null,
                });
            });
        }
    }

    function onHistoryWritten(written) {
        if (!written?.topicId || !written?.itemId) return;
        const entry = topicIndex.get(written.topicId);
        if (!entry || entry.agentId !== written.itemId) return;
        emitEvent({
            type: 'history-updated',
            workId: entry.workId,
            nodeId: entry.nodeId,
            topicId: written.topicId,
        });
    }

    function onFullResponse(messageId, context, response) {
        if (!context?.topicId || !context?.agentId) return;
        if (messageId && localOverrideMessageIds.has(messageId)) return;
        const entry = topicIndex.get(context.topicId);
        if (!entry || entry.agentId !== context.agentId || entry.nodeType === 'external') return;
        const fallbackContent = response?.choices?.[0]?.message?.content;
        schedulePersistedCompletion({
            scope: { itemType: 'agent', itemId: entry.agentId, topicId: context.topicId },
            messageId: messageId || activeMessageIds.get(context.topicId) || '',
            fallbackContent: typeof fallbackContent === 'string' || Array.isArray(fallbackContent) ? fallbackContent : '',
        });
    }

    function schedulePersistedCompletion({ scope, messageId = '', fallbackContent = '' }) {
        const waitKey = `${scope.topicId}:${messageId || 'latest'}`;
        if (pendingCompletionWaits.has(waitKey)) return pendingCompletionWaits.get(waitKey);

        const task = (async () => {
            const historyQueue = typeof getHistoryQueue === 'function' ? getHistoryQueue() : null;
            let persisted = null;
            if (historyQueue?.read) {
                const runRead = () => (typeof historyQueue.run === 'function'
                    ? historyQueue.run(scope, () => historyQueue.read(scope))
                    : historyQueue.read(scope));
                for (let attempt = 0; attempt <= PERSIST_POLL_DELAYS_MS.length; attempt += 1) {
                    try {
                        const history = await runRead();
                        const list = Array.isArray(history) ? history : [];
                        const match = messageId
                            ? list.find((msg) => isCompletedAssistantMessage(msg, messageId))
                            : [...list].reverse().find((msg) => isCompletedAssistantMessage(msg, ''));
                        if (match) {
                            persisted = match;
                            break;
                        }
                    } catch {
                        // 忽略瞬时读取错误并重试
                    }
                    if (attempt < PERSIST_POLL_DELAYS_MS.length) {
                        await waitMs(PERSIST_POLL_DELAYS_MS[attempt]);
                    }
                }
            }
            const resolvedMessage = persisted || {
                id: messageId || `turn_${Date.now()}`,
                role: 'assistant',
                content: fallbackContent || '',
            };
            await onTurnPersisted(scope, resolvedMessage);
        })().finally(() => {
            pendingCompletionWaits.delete(waitKey);
        });

        pendingCompletionWaits.set(waitKey, task);
        return task;
    }

    async function ensureTopicAnchor({ work, nodeId = '', agentId, topicId, seedText = '' } = {}) {
        const historyQueue = typeof getHistoryQueue === 'function' ? getHistoryQueue() : null;
        const agentConfigManager = typeof getAgentConfigManager === 'function' ? getAgentConfigManager() : null;
        if (!historyQueue?.read || (!historyQueue?.mutate && !historyQueue?.replace)) return;
        await ensureTopicUserSeed({
            historyQueue,
            agentConfigManager,
            agentId,
            topicId,
            seedText,
            workId: work?.id || '',
            nodeId,
            createdAt: work?.createdAt || null,
            forceWhenEmpty: true,
        }).catch(() => {});
    }

    /** S1.6：向上游变更受影响的下游节点 Topic 及 N0 控制话题幂等派发版本变更通知。 */
    async function notifyStalePropagation({ work, propagation } = {}) {
        if (!work?.id || !propagation?.changedArtifactId || !Array.isArray(propagation.affectedNodes) || propagation.affectedNodes.length === 0) {
            return { notifiedNodeIds: [] };
        }
        const admission = typeof getTopicAdmission === 'function' ? getTopicAdmission() : null;
        const notifiedNodeIds = [];
        const artName = propagation.changedArtifactName || propagation.changedArtifactId;
        const fromVer = propagation.fromVersion || 1;
        const toVer = propagation.toVersion || 2;

        for (const aff of propagation.affectedNodes) {
            const lockKey = `stale_notify:${work.id}:${aff.nodeId}:${propagation.changedArtifactId}:v${toVer}`;
            if (postedReceipts.has(lockKey)) continue;
            postedReceipts.add(lockKey);
            notifiedNodeIds.push(aff.nodeId);

            if (aff.topicId && aff.agentId && admission?.submit) {
                const modeLabel = aff.direct ? '直接依赖' : '上游链传递';
                const reasonLines = (aff.reasons || []).map((r) => (
                    `- ${r.artifactName}（${r.path}）：v${r.fromVersion} → v${r.toVersion}`
                )).join('\n');
                const noticeText = `[蓝图上游版本变更通知] ${modeLabel}制品「${artName}」（${propagation.path}）已从 v${fromVer} 升至 v${toVer}，当前节点相关输入/产出已标为版本过期，请先重新读取最新文件核对影响：\n${reasonLines}`;
                try {
                    await ensureTopicAnchor({
                        work,
                        nodeId: aff.nodeId,
                        agentId: aff.agentId,
                        topicId: aff.topicId,
                        seedText: `[蓝图节点] ${aff.name || aff.nodeId} 已纳入工作「${work.name}」。`,
                    });
                    await admission.submit({
                        scope: { itemType: 'agent', itemId: aff.agentId, topicId: aff.topicId },
                        message: {
                            id: `msg_bp_stale_${crypto.createHash('sha256').update(lockKey).digest('hex').slice(0, 20)}`,
                            role: 'assistant',
                            name: '蓝图协同 · Blueprint',
                            agentId: aff.agentId,
                            avatarUrl: BLUEPRINT_SYSTEM_AVATAR_URL,
                            avatarColor: BLUEPRINT_SYSTEM_AVATAR_COLOR,
                            content: noticeText,
                            timestamp: Date.now(),
                            isThinking: false,
                            finishReason: 'completed',
                            _metadata: {
                                createdBy: 'feature:Blueprint',
                                sourceKind: 'stale-propagation',
                                staleArtifactId: propagation.changedArtifactId,
                                toVersion: toVer,
                            },
                        },
                        requestId: `bp_stale_${crypto.createHash('sha256').update(lockKey).digest('hex').slice(0, 16)}`,
                        triggerPolicy: 'none',
                        invitePrompt: '[系统提示:] 上游依赖制品已升级，请结合新版本重启或核对当前节点产物。',
                    });
                } catch (error) {
                    logger.warn?.('[BlueprintRunner] 写入下游版本过期通知失败:', error?.message || error);
                }
            }
        }

        if (notifiedNodeIds.length > 0 && work.controlTopic?.agentId && work.controlTopic?.topicId && admission?.submit) {
            const ctrlKey = `stale_ctrl:${work.id}:${propagation.changedArtifactId}:v${toVer}`;
            if (!postedReceipts.has(ctrlKey)) {
                postedReceipts.add(ctrlKey);
                const targetNames = propagation.affectedNodes.map((n) => `${n.code || ''} ${n.name}`.trim()).join('、');
                const ctrlMsg = `[蓝图版本传播] 制品「${artName}」（${propagation.path}）升至 v${toVer}，已将下游节点（${targetNames}）标为依赖过期并同步通知。`;
                try {
                    await ensureTopicAnchor({
                        work,
                        nodeId: 'node_root',
                        agentId: work.controlTopic.agentId,
                        topicId: work.controlTopic.topicId,
                        seedText: work.goal ? `[蓝图立项] 工作「${work.name}」已创建\n工作目标：${work.goal}` : `[蓝图立项] 工作「${work.name}」已创建。`,
                    });
                    await admission.submit({
                        scope: {
                            itemType: 'agent',
                            itemId: work.controlTopic.agentId,
                            topicId: work.controlTopic.topicId,
                        },
                        message: {
                            id: `msg_bp_stale_ctrl_${crypto.createHash('sha256').update(ctrlKey).digest('hex').slice(0, 20)}`,
                            role: 'assistant',
                            name: '蓝图协同 · Blueprint',
                            agentId: work.controlTopic.agentId,
                            avatarUrl: BLUEPRINT_SYSTEM_AVATAR_URL,
                            avatarColor: BLUEPRINT_SYSTEM_AVATAR_COLOR,
                            content: ctrlMsg,
                            timestamp: Date.now(),
                            isThinking: false,
                            finishReason: 'completed',
                            _metadata: {
                                createdBy: 'feature:Blueprint',
                                sourceKind: 'stale-propagation',
                                staleArtifactId: propagation.changedArtifactId,
                                toVersion: toVer,
                            },
                        },
                        requestId: `bp_stale_ctrl_${crypto.createHash('sha256').update(ctrlKey).digest('hex').slice(0, 16)}`,
                        triggerPolicy: 'none',
                        invitePrompt: '[系统提示:] 上游制品升级已触发下游过期传播。',
                    });
                } catch (error) {
                    logger.warn?.('[BlueprintRunner] 写入控制话题版本传播记录失败:', error?.message || error);
                }
            }
        }

        emitEvent({
            type: 'stale-propagated',
            workId: work.id,
            propagation,
            notifiedNodeIds,
            state: work,
        });
        return { notifiedNodeIds };
    }

    async function runPublishArtifactAction(entry, block) {
        const upRes = await projectStore.upsertArtifact({
            workspacePath: entry.workspacePath,
            workId: entry.workId,
            ownerNodeId: entry.nodeId,
            id: block.id,
            kind: block.kind,
            name: block.name,
            path: block.path,
            summary: block.summary,
            status: block.status,
            ...(typeof block.requiresApproval === 'boolean' ? { requiresApproval: block.requiresApproval } : {}),
            appDataRoot,
        });
        let work = upRes.state;
        syncWork(work);
        emitEvent({
            type: 'artifacts-updated',
            workId: work.id,
            artifact: upRes.artifact,
            state: work,
        });
        if (upRes.versionBumped && upRes.propagation?.affectedNodes?.length > 0) {
            await notifyStalePropagation({ work, propagation: upRes.propagation });
        }
        let inboxItem = null;
        if (upRes.artifact.requiresApproval && upRes.artifact.status !== 'approved') {
            const apRes = await projectStore.createInboxItem({
                workspacePath: entry.workspacePath,
                workId: entry.workId,
                kind: 'artifact_approval',
                nodeId: entry.nodeId,
                artifactId: upRes.artifact.id,
                title: `审批关键制品「${upRes.artifact.name}」v${upRes.artifact.version}`,
                prompt: upRes.artifact.summary || `工作区相对路径：${upRes.artifact.path}`,
                options: ['放行通过', '退回修改'],
                appDataRoot,
            });
            work = apRes.state;
            syncWork(work);
            inboxItem = apRes.item;
            emitEvent({
                type: 'inbox-updated',
                workId: work.id,
                item: apRes.item,
                state: work,
            });
        }
        return {
            work,
            artifact: upRes.artifact,
            versionBumped: Boolean(upRes.versionBumped),
            propagation: upRes.propagation || null,
            inboxItem,
        };
    }

    async function runAskUserAction(entry, block) {
        const inRes = await projectStore.createInboxItem({
            workspacePath: entry.workspacePath,
            workId: entry.workId,
            kind: 'question',
            nodeId: entry.nodeId,
            title: block.title,
            prompt: block.prompt || block.question || '',
            options: Array.isArray(block.options) ? block.options : [],
            appDataRoot,
        });
        syncWork(inRes.state);
        emitEvent({
            type: 'inbox-updated',
            workId: inRes.state.id,
            item: inRes.item,
            state: inRes.state,
        });
        return { work: inRes.state, item: inRes.item };
    }

    async function runReplyNoteAction(entry, note, replyBody, messageId = '') {
        const replyLockKey = `note_reply:${note.id}`;
        if (postedReceipts.has(replyLockKey)) {
            return { work: null, note, duplicate: true };
        }
        postedReceipts.add(replyLockKey);
        const upd = await projectStore.updateNote({
            workspacePath: entry.workspacePath,
            workId: entry.workId,
            noteId: note.id,
            patch: {
                status: 'replied',
                replyContent: replyBody,
                replyMessageId: messageId || `tool_${crypto.randomUUID().slice(0, 8)}`,
                repliedAt: Date.now(),
            },
            appDataRoot,
        });
        const work = upd.state;
        syncWork(work);
        emitEvent({
            type: 'note-updated',
            workId: work.id,
            note: upd.note,
            state: work,
        });

        const admission = typeof getTopicAdmission === 'function' ? getTopicAdmission() : null;
        const fromNode = work.nodes?.find((n) => n.id === note.fromNodeId);
        if (fromNode?.agentId && fromNode?.topicId && admission?.submit) {
            const recipientLabel = entry.nodeName || entry.nodeId;
            const receiptIdentity = await resolveReceiptIdentity(entry);
            const receiptMsgId = `msg_bp_note_reply_${crypto.createHash('sha256').update(note.id).digest('hex').slice(0, 20)}`;
            const replyText = `[蓝图纸条回执 ${note.id}] 来自「${recipientLabel}」对「${note.content.slice(0, 48)}${note.content.length > 48 ? '…' : ''}」的回复：\n${replyBody}`;
            await admission.submit({
                scope: { itemType: 'agent', itemId: fromNode.agentId, topicId: fromNode.topicId },
                message: {
                    id: receiptMsgId,
                    role: note.wakeSender ? 'user' : 'assistant',
                    name: receiptIdentity.name,
                    agentId: entry.agentId,
                    ...(receiptIdentity.avatarUrl ? { avatarUrl: receiptIdentity.avatarUrl } : {}),
                    ...(receiptIdentity.avatarColor ? { avatarColor: receiptIdentity.avatarColor } : {}),
                    content: replyText,
                    timestamp: Date.now(),
                    isThinking: false,
                    finishReason: 'completed',
                    _metadata: {
                        createdBy: 'feature:Blueprint',
                        sourceKind: 'note-reply',
                        noteId: note.id,
                        replyFromNodeId: entry.nodeId,
                        sourceNodeId: entry.nodeId,
                        sourceNodeCode: entry.nodeCode || '',
                    },
                },
                requestId: `bp_note_reply_${note.id}`,
                triggerPolicy: note.wakeSender ? 'reply' : 'none',
                invitePrompt: `[系统提示:] 收到节点「${recipientLabel}」的纸条回复（${note.id}），请结合答复继续当前任务。`,
            });
        }
        return { work, note: upd.note, duplicate: false };
    }

    async function runProposeNodesAction(entry, work, block, messageId = '') {
        let availableAgents = [];
        if (typeof listAgents === 'function') {
            try {
                const rawList = await listAgents();
                if (Array.isArray(rawList)) availableAgents = rawList;
            } catch {
                availableAgents = [];
            }
        }
        const resolveProposedAgent = (item) => {
            const ref = (item.agentId || item.agentName || '').trim();
            if (ref) {
                const byList = availableAgents.find((a) => (
                    a && (a.id === ref || String(a.name || '').trim().toLowerCase() === ref.toLowerCase())
                ));
                if (byList) return { agentId: byList.id, agentName: byList.name || byList.id };
                const byWorkNode = (work?.nodes || []).find((n) => (
                    n && (n.agentId === ref || String(n.agentName || '').trim().toLowerCase() === ref.toLowerCase())
                ));
                if (byWorkNode) return { agentId: byWorkNode.agentId, agentName: byWorkNode.agentName || byWorkNode.agentId };
            }
            return { agentId: entry.agentId, agentName: item.agentName || entry.agentName || entry.agentId };
        };
        const resolvedItems = block.items.map((item) => {
            const agent = resolveProposedAgent(item);
            return { ...item, agentId: agent.agentId, agentName: agent.agentName };
        });
        const propRes = await projectStore.createNodeProposal({
            workspacePath: entry.workspacePath,
            workId: entry.workId,
            sourceNodeId: entry.nodeId,
            sourceMessageId: messageId || `tool_${crypto.randomUUID().slice(0, 8)}`,
            title: block.title,
            summary: block.summary,
            items: resolvedItems,
            appDataRoot,
        });
        syncWork(propRes.state);
        emitEvent({
            type: 'proposal-updated',
            workId: propRes.state.id,
            proposal: propRes.proposal,
            state: propRes.state,
        });
        return { work: propRes.state, proposal: propRes.proposal };
    }

    async function onTurnPersisted(scope, message) {
        if (!scope?.topicId || !scope?.itemId) return;
        const entry = topicIndex.get(scope.topicId);
        if (!entry || entry.agentId !== scope.itemId) return;

        const turnStartedAt = turnStartTimes.get(scope.topicId) ?? null;
        turnStartTimes.delete(scope.topicId);
        activeMessageIds.delete(scope.topicId);
        streamBuffers.delete(scope.topicId);
        const toolTracker = turnToolActions.get(scope.topicId) || null;
        turnToolActions.delete(scope.topicId);
        const updated = await persistStatus(entry, {
            status: 'idle',
            lastError: null,
            lastCompletedAt: Date.now(),
        });

        let work = updated?.state;
        const messageId = message?.id || '';
        const receiptKey = `${entry.workId}:${entry.nodeId}:${messageId}`;
        const rawMessageText = projectStore.extractMessageText(message?.content);
        const briefSummary = typeof projectStore.extractBriefSummary === 'function'
            ? projectStore.extractBriefSummary(rawMessageText, 80)
            : '';
        if (briefSummary) {
            try {
                const briefUpd = await projectStore.updateNodeState({
                    workspacePath: entry.workspacePath,
                    workId: entry.workId,
                    nodeId: entry.nodeId,
                    patch: { briefSummary },
                });
                work = briefUpd.state;
                syncWork(work);
            } catch (error) {
                logger.warn?.('[BlueprintRunner] 更新节点一句话摘要失败:', error?.message || error);
            }
        }

        // S1.6：若本节点带着版本过期告警完成了新回合，自动核销回合启动前已存在的过期标记
        const currentNodeBefore = work?.nodes?.find((n) => n && n.id === entry.nodeId);
        if (currentNodeBefore && Array.isArray(currentNodeBefore.staleReasons) && currentNodeBefore.staleReasons.length > 0) {
            try {
                const ackRes = await projectStore.ackNodeStale({
                    workspacePath: entry.workspacePath,
                    workId: entry.workId,
                    nodeId: entry.nodeId,
                    maxDetectedAt: turnStartedAt,
                    appDataRoot,
                });
                work = ackRes.state;
                syncWork(work);
            } catch (error) {
                logger.warn?.('[BlueprintRunner] 自动确认节点版本过期状态失败:', error?.message || error);
            }
        }

        // S1.3 / S1.6：幂等解析并自动登记助手终稿中附带的 PublishArtifact 声明块（跳过本轮工具已实时登记的同项）
        const publishedArtifacts = [...(toolTracker?.publishedArtifacts || [])];
        const createdInboxItems = [...(toolTracker?.createdInboxItems || [])];
        const propagations = [...(toolTracker?.propagations || [])];
        const publishBlocks = extractPublishArtifactBlocks(rawMessageText);
        if (publishBlocks.length > 0 && !postedReceipts.has(`art:${receiptKey}`)) {
            postedReceipts.add(`art:${receiptKey}`);
            for (const block of publishBlocks) {
                const dedupKey = String(block.id || block.path || block.name || '').trim().toLowerCase();
                if (toolTracker?.publishedKeys?.has(dedupKey)) continue;
                try {
                    const artRes = await runPublishArtifactAction(entry, block);
                    work = artRes.work;
                    publishedArtifacts.push(artRes.artifact);
                    if (artRes.versionBumped && artRes.propagation?.affectedNodes?.length > 0) {
                        propagations.push(artRes.propagation);
                    }
                    if (artRes.inboxItem) {
                        createdInboxItems.push(artRes.inboxItem);
                    }
                } catch (error) {
                    logger.warn?.('[BlueprintRunner] 自动登记制品失败:', error?.message || error);
                }
            }
        }

        // S1.5：幂等解析 AskUser 提问并写入收件箱（跳过本轮工具已实时提交的同问题）
        const askBlocks = extractAskUserBlocks(rawMessageText);
        if (askBlocks.length > 0 && !postedReceipts.has(`ask:${receiptKey}`)) {
            postedReceipts.add(`ask:${receiptKey}`);
            for (const block of askBlocks) {
                const askDedupKey = `${String(block.title || '').trim()}::${String(block.prompt || '').trim()}`;
                if (toolTracker?.askedKeys?.has(askDedupKey)) continue;
                try {
                    const inRes = await runAskUserAction(entry, block);
                    work = inRes.work;
                    createdInboxItems.push(inRes.item);
                } catch (error) {
                    logger.warn?.('[BlueprintRunner] 创建收件箱提问失败:', error?.message || error);
                }
            }
        }

        // S1.4a：回答寄给本节点的待回复纸条（一张只回一次，写回发件节点独立 Topic）
        const repliedNotes = [...(toolTracker?.repliedNotes || [])];
        const dispatchedNotes = [...(toolTracker?.sentNotes || [])];
        const admission = typeof getTopicAdmission === 'function' ? getTopicAdmission() : null;
        const awaitingNotes = Array.isArray(work?.notes)
            ? work.notes.filter((n) => n && n.toNodeId === entry.nodeId && n.status === 'awaiting_reply')
            : [];
        if (awaitingNotes.length > 0 && messageId) {
            const explicitReplies = new Map(
                extractReplyNoteBlocks(rawMessageText).map((item) => [item.noteId, item.reply])
            );
            const autoSummary = summarizeText(rawMessageText);
            for (const note of awaitingNotes) {
                const replyBody = explicitReplies.get(note.id) || autoSummary;
                try {
                    const repRes = await runReplyNoteAction(entry, note, replyBody, messageId);
                    if (repRes.duplicate) continue;
                    work = repRes.work;
                    repliedNotes.push(repRes.note);
                } catch (error) {
                    logger.warn?.('[BlueprintRunner] 写回纸条回执失败:', error?.message || error);
                }
            }
        }

        // S1.4b：幂等解析本节点回复附带的 BLUEPRINT_SEND_NOTE 纸条派发请求
        const sendNoteBlocks = extractSendNoteBlocks(rawMessageText);
        if (sendNoteBlocks.length > 0 && !postedReceipts.has(`note_send:${receiptKey}`)) {
            postedReceipts.add(`note_send:${receiptKey}`);
            const seenBlockKeys = new Set();
            for (const block of sendNoteBlocks) {
                const resolvedTarget = projectStore.resolveNodeRef(work?.nodes || [], block.toNodeId);
                const canonicalTargetId = resolvedTarget?.id || String(block.toNodeId || '').trim();
                const normContent = normalizeNoteDedupText(block.content);
                const rawKey = `${String(block.toNodeId || '').trim()}::${normContent}`;
                const canonicalKey = `${canonicalTargetId}::${normContent}`;
                if (seenBlockKeys.has(canonicalKey)) continue;
                if (toolTracker?.sentNoteKeys?.has(rawKey) || toolTracker?.sentNoteKeys?.has(canonicalKey)) continue;
                // 若本轮工具 SendNote 已向同一目标节点发送过内容高度一致/包含关系的纸条，也视为重复
                const alreadySentSameTarget = Array.isArray(toolTracker?.sentNotes)
                    && toolTracker.sentNotes.some((n) => {
                        if (!n || n.toNodeId !== canonicalTargetId) return false;
                        const prevNorm = normalizeNoteDedupText(n.content);
                        return prevNorm === normContent || (prevNorm.length >= 12 && normContent.includes(prevNorm)) || (normContent.length >= 12 && prevNorm.includes(normContent));
                    });
                if (alreadySentSameTarget) continue;
                seenBlockKeys.add(canonicalKey);
                try {
                    const sentRes = await sendNote({
                        workspacePath: entry.workspacePath,
                        workId: entry.workId,
                        fromNodeId: entry.nodeId,
                        toNodeId: block.toNodeId,
                        content: block.content,
                        wantReply: block.wantReply,
                        wakeSender: block.wakeSender,
                    });
                    work = sentRes.state;
                    dispatchedNotes.push(sentRes.note);
                } catch (error) {
                    logger.warn?.('[BlueprintRunner] 派发节点纸条失败:', error?.message || error);
                }
            }
        }

        // S1.7：幂等解析 BLUEPRINT_PROPOSE_NODES 分工方案（仅生成待确认方案，不自动建节点/不开工）
        const createdProposals = [...(toolTracker?.createdProposals || [])];
        const proposeBlocks = extractProposeNodesBlocks(rawMessageText);
        if (proposeBlocks.length > 0 && !postedReceipts.has(`prop:${receiptKey}`)) {
            postedReceipts.add(`prop:${receiptKey}`);
            for (const block of proposeBlocks) {
                if (toolTracker?.proposedTitles?.has(String(block.title || '').trim())) continue;
                try {
                    const propRes = await runProposeNodesAction(entry, work, block, messageId);
                    work = propRes.work;
                    createdProposals.push(propRes.proposal);
                } catch (error) {
                    logger.warn?.('[BlueprintRunner] 解析分工方案失败:', error?.message || error);
                }
            }
        }

        // N5：幂等解析 BLUEPRINT_SUBMIT_COMPLETION 交卷验收请求（创建 completion_review 收件箱项，节点进入 waiting）
        const completionBlocks = extractSubmitCompletionBlocks(rawMessageText);
        if (completionBlocks.length > 0 && !postedReceipts.has(`comp:${receiptKey}`)) {
            postedReceipts.add(`comp:${receiptKey}`);
            for (const block of completionBlocks) {
                if (toolTracker?.submittedCompletionSummaries?.has(block.summary)) continue;
                try {
                    const compTitle = block.title || `验收完成：${entry.nodeCode ? `${entry.nodeCode} ` : ''}${entry.nodeName}`.trim();
                    const createdComp = await projectStore.createInboxItem({
                        workspacePath: entry.workspacePath,
                        workId: entry.workId,
                        kind: 'completion_review',
                        nodeId: entry.nodeId,
                        title: compTitle,
                        prompt: block.summary,
                        options: ['通过并标记完成', '打回继续修改'],
                        appDataRoot,
                    });
                    const updComp = await projectStore.updateNodeState({
                        workspacePath: entry.workspacePath,
                        workId: entry.workId,
                        nodeId: entry.nodeId,
                        patch: { status: 'waiting', completionSummary: block.summary },
                    });
                    work = updComp.state;
                    syncWork(work);
                    createdInboxItems.push(createdComp.item);
                    emitEvent({
                        type: 'inbox-updated',
                        workId: entry.workId,
                        item: createdComp.item,
                        state: work,
                    });
                } catch (error) {
                    logger.warn?.('[BlueprintRunner] 解析交卷验收请求失败:', error?.message || error);
                }
            }
        }

        // M1：可选「轮次结束自动入收件箱」（对齐参考版 放收件：末尾问号为 question，否则为轻量审阅）
        const isControlSelf = work?.controlTopic?.topicId && work.controlTopic.topicId === scope.topicId;
        if (!isControlSelf
            && work?.settings?.autoInboxOnTurnEnd === true
            && createdInboxItems.length === 0
            && createdProposals.length === 0
            && briefSummary
            && messageId
            && !postedReceipts.has(`autoinbox:${receiptKey}`)) {
            postedReceipts.add(`autoinbox:${receiptKey}`);
            const hasPendingSame = Array.isArray(work?.inbox)
                && work.inbox.some((it) => it && it.nodeId === entry.nodeId && it.status === 'pending');
            if (!hasPendingSame) {
                const isQuestion = /[?？]\s*$/.test(briefSummary);
                try {
                    const autoItem = await projectStore.createInboxItem({
                        workspacePath: entry.workspacePath,
                        workId: entry.workId,
                        kind: isQuestion ? 'question' : 'completion_review',
                        nodeId: entry.nodeId,
                        title: isQuestion
                            ? `节点提问：${entry.nodeCode ? `${entry.nodeCode} ` : ''}${entry.nodeName}`.trim()
                            : `轮次待看：${entry.nodeCode ? `${entry.nodeCode} ` : ''}${entry.nodeName}`.trim(),
                        prompt: briefSummary,
                        options: isQuestion ? [] : ['通过并标记完成', '继续修改'],
                        appDataRoot,
                    });
                    work = autoItem.state;
                    syncWork(work);
                    createdInboxItems.push(autoItem.item);
                    emitEvent({
                        type: 'inbox-updated',
                        workId: entry.workId,
                        item: autoItem.item,
                        state: work,
                    });
                } catch (error) {
                    logger.warn?.('[BlueprintRunner] 自动生成轮次收件项失败:', error?.message || error);
                }
            }
        }

        // N14 回执最小化：普通回合的回复正文只留在节点话题与工作台，不再逐回合复读进控制话题。
        // 仅当本轮产出可追踪的硬事件（制品/收件箱待办/分工方案）才回执一条结构化事件摘要；
        // 节点间获取信息走 promptInjector 注入 + BlueprintController 只读查询 + 制品/纸条/收件箱通道。
        // 是否唤醒总控仍由 controlTopic.autoWake 决定。
        const digestLines = buildTurnEventDigest({ publishedArtifacts, createdInboxItems, createdProposals });
        let receiptPosted = false;
        if (!isControlSelf && work?.controlTopic?.agentId && work.controlTopic.topicId
            && admission?.submit && messageId && !postedReceipts.has(receiptKey)) {
            postedReceipts.add(receiptKey);
            if (digestLines.length > 0) {
                const nodeLabel = `${entry.nodeCode ? `${entry.nodeCode} ` : ''}${entry.nodeName || entry.nodeId}`.trim();
                const receiptContent = `[蓝图节点回执] 节点「${nodeLabel}」本轮关键事件：\n- ${digestLines.join('\n- ')}`;
                const receiptIdentity = await resolveReceiptIdentity(entry);
                try {
                    await ensureTopicAnchor({
                        work,
                        nodeId: 'node_root',
                        agentId: work.controlTopic.agentId,
                        topicId: work.controlTopic.topicId,
                        seedText: work.goal ? `[蓝图立项] 工作「${work.name}」已创建\n工作目标：${work.goal}` : `[蓝图立项] 工作「${work.name}」已创建。`,
                    });
                    await admission.submit({
                        scope: {
                            itemType: 'agent',
                            itemId: work.controlTopic.agentId,
                            topicId: work.controlTopic.topicId,
                        },
                        message: {
                            id: `msg_bp_receipt_${crypto.createHash('sha256').update(receiptKey).digest('hex').slice(0, 24)}`,
                            role: 'assistant',
                            name: receiptIdentity.name,
                            agentId: entry.agentId,
                            ...(receiptIdentity.avatarUrl ? { avatarUrl: receiptIdentity.avatarUrl } : {}),
                            ...(receiptIdentity.avatarColor ? { avatarColor: receiptIdentity.avatarColor } : {}),
                            content: receiptContent,
                            timestamp: Date.now(),
                            isThinking: false,
                            finishReason: 'completed',
                            _metadata: {
                                createdBy: 'feature:Blueprint',
                                sourceKind: 'node-receipt',
                                sourceNodeId: entry.nodeId,
                                sourceNodeCode: entry.nodeCode || '',
                                sourceNodeType: entry.nodeType || 'internal',
                                sourceTopicId: scope.topicId,
                            },
                        },
                        requestId: `bp_receipt_${messageId}`,
                        triggerPolicy: work.controlTopic.autoWake === true ? 'reply' : 'none',
                        invitePrompt: '[系统提示:] 蓝图子节点本轮产生了关键事件（见回执摘要），请结合工作目标决定是否审阅或推进下游节点。',
                    });
                    receiptPosted = true;
                } catch (error) {
                    logger.warn?.('[BlueprintRunner] 写入控制话题回执失败:', error?.message || error);
                }
            }
        }

        const finalNodeStatus = projectStore.hasPendingUserAction(work, entry.nodeId) ? 'waiting' : 'idle';
        const currentFinalNode = work?.nodes?.find((n) => n && n.id === entry.nodeId);
        if (currentFinalNode && currentFinalNode.status !== finalNodeStatus && currentFinalNode.status !== 'done') {
            const syncedStatus = await persistStatus(entry, {
                status: finalNodeStatus,
                lastError: null,
            });
            if (syncedStatus?.state) {
                work = syncedStatus.state;
            }
        }

        emitEvent({
            type: 'turn-persisted',
            workId: entry.workId,
            nodeId: entry.nodeId,
            topicId: scope.topicId,
            messageId,
            status: finalNodeStatus,
            publishedArtifacts,
            createdInboxItems,
            createdProposals,
            propagations,
            repliedNotes,
            dispatchedNotes,
            receiptPosted,
            receiptDigest: digestLines,
            state: work || null,
        });

        const persistedNode = work?.nodes?.find((n) => n && n.id === entry.nodeId);
        if (persistedNode && persistedNode.nodeType !== 'external' && persistedNode.flowlock?.enabled) {
            const textNoCode = String(rawMessageText || '').replace(/```[\s\S]*?```/g, '');
            const hasTerminalFlowlockCmd = /\[\[Flowlock::(?:Complete|Stop|Fail)\]\]/i.test(textNoCode);
            const isUpstreamErr = /^\s*\[(?:UPSTREAM_)?ERROR\]/i.test(String(rawMessageText || ''));
            const isTerminalState = persistedNode.status === 'waiting' || persistedNode.status === 'done' || persistedNode.status === 'error';
            if (hasTerminalFlowlockCmd || isUpstreamErr || isTerminalState) {
                try {
                    const offRes = await projectStore.setNodeFlowlock({
                        workspacePath: entry.workspacePath,
                        workId: entry.workId,
                        nodeId: entry.nodeId,
                        enabled: false,
                        heartbeatSeconds: persistedNode.flowlock.heartbeatSeconds || 10,
                        prompt: persistedNode.flowlock.prompt || '',
                        appDataRoot,
                    });
                    work = offRes.state;
                    syncWork(work);
                    await clearNodeFlowlockRequest(persistedNode).catch(() => {});
                    emitEvent({
                        type: 'node-status',
                        workId: entry.workId,
                        nodeId: entry.nodeId,
                        topicId: scope.topicId,
                        status: offRes.node?.status || persistedNode.status,
                        state: work,
                    });
                } catch (err) {
                    logger.warn?.('[BlueprintRunner] 自动关闭节点 Flowlock 失败:', err?.message || err);
                }
            } else if (typeof onTriggerFlowlock === 'function') {
                void Promise.resolve(onTriggerFlowlock(entry.agentId, scope.topicId, {
                    heartbeatSeconds: persistedNode.flowlock.heartbeatSeconds || 10,
                    prompt: persistedNode.flowlock.prompt || '',
                    startImmediately: true,
                    idleOnly: true,
                })).catch(() => {});
            }
        }
    }

    /** 处理收件箱条目并写回 [用户回了] 至关联节点 Topic（审批通过后放行下游）。 */
    async function answerInboxItem({
        workspacePath,
        workId,
        inboxId,
        decision = 'answered',
        replyText = '',
        wakeNode = true,
    } = {}) {
        const res = await projectStore.resolveInboxItem({
            workspacePath,
            workId,
            inboxId,
            decision,
            replyText,
            appDataRoot,
        });
        syncWork(res.state);

        const { item, artifact, node } = res;
        const admission = typeof getTopicAdmission === 'function' ? getTopicAdmission() : null;
        if (node?.agentId && node?.topicId && admission?.submit) {
            let noticeBody;
            if (item.kind === 'completion_review' && decision === 'approved') {
                noticeBody = `[用户回了] 节点结项验收通过：已确认「${node.name}」完成。${item.replyText ? `\n附言：${item.replyText}` : ''}`;
            } else if (item.kind === 'completion_review' && decision === 'rejected') {
                noticeBody = `[用户回了] 节点结项验收打回：请根据以下意见继续修改：\n${item.replyText || '请补充完善后重新提交完成。'}`;
            } else if (decision === 'approved') {
                noticeBody = `[用户回了] 关键制品审批放行：已批准「${artifact?.name || item.title}」${item.replyText ? `\n附言：${item.replyText}` : ''}`;
            } else if (decision === 'rejected') {
                noticeBody = `[用户回了] 关键制品审批驳回：请根据以下意见修改「${artifact?.name || item.title}」：\n${item.replyText || '请按需求调整后重新提交。'}`;
            } else {
                noticeBody = `[用户回了] 对「${item.title}」的答复：\n${item.replyText}`;
            }

            if (item.kind === 'completion_review' && decision === 'approved') {
                const doneRes = await completeNode({
                    workspacePath: res.state.workspace.path,
                    workId: res.state.id,
                    nodeId: node.id,
                    summary: item.prompt || node.completionSummary || '',
                });
                res.state = doneRes.state;
            }

            const shouldWake = Boolean(wakeNode && (decision === 'answered' || decision === 'rejected'));
            const scope = { itemType: 'agent', itemId: node.agentId, topicId: node.topicId };
            const msg = {
                id: `msg_bp_inbox_${crypto.randomUUID().slice(0, 12)}`,
                role: shouldWake ? 'user' : 'assistant',
                name: '用户',
                agentId: node.agentId,
                content: noticeBody,
                timestamp: Date.now(),
                isThinking: false,
                finishReason: 'completed',
                _metadata: { createdBy: 'feature:Blueprint', inboxId: item.id, decision },
            };
            if (shouldWake && node.nodeType === 'external') {
                const dispatched = await dispatchExternalNodeTurn({
                    work: res.state,
                    node,
                    scope,
                    message: msg,
                    admission,
                });
                res.state = dispatched.state;
            } else {
                await admission.submit({
                    scope,
                    message: msg,
                    requestId: `bp_inbox_${item.id}_${Date.now()}`,
                    triggerPolicy: shouldWake ? 'reply' : 'none',
                    invitePrompt: `[系统提示:] 用户已处理收件箱事项（${item.title}），请结合 [用户回了] 继续推进。`,
                });
                if (shouldWake) {
                    const updated = await projectStore.updateNodeState({
                        workspacePath: res.state.workspace.path,
                        workId: res.state.id,
                        nodeId: node.id,
                        patch: { status: 'running', lastError: null },
                    });
                    res.state = updated.state;
                    syncWork(res.state);
                } else if (!(item.kind === 'completion_review' && decision === 'approved')) {
                    const nextStatus = projectStore.hasPendingUserAction(res.state, node.id) ? 'waiting' : 'idle';
                    const updated = await projectStore.updateNodeState({
                        workspacePath: res.state.workspace.path,
                        workId: res.state.id,
                        nodeId: node.id,
                        patch: { status: nextStatus, lastError: null },
                    });
                    res.state = updated.state;
                    syncWork(res.state);
                }
            }
        }

        emitEvent({
            type: 'inbox-updated',
            workId: res.state.id,
            item: res.item,
            artifact: res.artifact,
            state: res.state,
        });
        return res;
    }

    /** ???????????????????????????????????? */
    async function updateInboxItemStatus({
        workspacePath,
        workId,
        inboxId,
        status,
        replyText,
    } = {}) {
        // N14：收件箱状态编辑（N7）同样可能把 completion_review 置为 approved 触发节点 done，
        // 与 answerInboxItem 路径统一补发一条结项回执（仅关键结果）。
        const before = await projectStore.readWorkState(workspacePath, workId).catch(() => null);
        const beforeItem = before?.inbox?.find((i) => i && i.id === inboxId) || null;
        const beforeNode = before?.nodes?.find((n) => n && n.id === beforeItem?.nodeId) || null;
        const willComplete = Boolean(beforeItem && beforeItem.kind === 'completion_review' && status === 'approved'
            && beforeNode && beforeNode.status !== 'done' && beforeNode.status !== 'running');
        const res = await projectStore.updateInboxItemStatus({
            workspacePath,
            workId,
            inboxId,
            status,
            replyText,
            appDataRoot,
        });
        syncWork(res.state);
        emitEvent({
            type: 'inbox-updated',
            workId: res.state.id,
            item: res.item,
            artifact: res.artifact,
            state: res.state,
        });
        if (willComplete && res.node && res.node.status === 'done') {
            await postCompletionReceipt(res.state, res.node);
        }
        return res;
    }

    async function queryExternalJob({ workspacePath, workId, jobId, tailBytes } = {}) {
        if (!workId || !workspacePath) throw new TypeError('缺少 workId 或 workspacePath');
        const runner = getOrCreateExternalRunner({ id: workId, workspace: { path: workspacePath } });
        if (jobId) {
            return runner.queryJob(jobId, { tailBytes });
        }
        return runner.listJobs({ workId });
    }

    async function probeExternalCli({ adapter = 'agy', bin = '', cwd = process.cwd(), proxyUrl = '' } = {}) {
        const key = String(adapter || 'agy').trim().toLowerCase();
        const handler = EXTERNAL_ADAPTER_HANDLERS[key];
        if (!handler) {
            return { available: false, command: bin || adapter, resolvedPath: '', versionOutput: '', error: `暂不支持外部执行器: ${adapter}` };
        }
        return handler.probe({
            bin: bin || handler.getDefaultCommand(),
            cwd,
            proxyUrl,
        });
    }

    async function listExternalModels({ adapter = 'agy', bin = '', cwd = process.cwd(), proxyUrl = '' } = {}) {
        const key = String(adapter || 'agy').trim().toLowerCase();
        const handler = EXTERNAL_ADAPTER_HANDLERS[key];
        if (!handler) {
            return { success: false, models: [], resolvedPath: '', error: `暂不支持外部执行器: ${adapter}` };
        }
        return handler.listModels({
            bin: bin || handler.getDefaultCommand(),
            cwd,
            proxyUrl,
        });
    }

    async function prepareNodeIsolation({ workspacePath, workId, nodeId, mode = null } = {}) {
        const work = await projectStore.readWorkState(workspacePath, workId);
        const node = work.nodes?.find((n) => n && n.id === nodeId);
        if (!node) throw new Error(`未找到节点: ${nodeId}`);
        return ensureNodeIsolationPrepared(work, node, { overrideMode: mode });
    }

    async function getIsolationStatus({ workspacePath, workId, nodeId } = {}) {
        const work = await projectStore.readWorkState(workspacePath, workId);
        const node = work.nodes?.find((n) => n && n.id === nodeId);
        if (!node) throw new Error(`未找到节点: ${nodeId}`);
        const decision = worktreeManager.shouldUseCodeIsolation(work, node);
        const wtStatus = await worktreeManager.getNodeWorktreeStatus({
            workspacePath: work.workspace.path,
            worktreePath: node.worktreePath,
            branch: node.isolation?.branch,
            baseCommit: node.isolation?.baseCommit,
        });
        return {
            nodeId: node.id,
            isolation: node.isolation,
            worktreePath: node.worktreePath,
            forgeProjectId: node.forgeProjectId,
            decision,
            ...wtStatus,
        };
    }

    async function mergeIsolation({ workspacePath, workId, nodeId, commitMessage = '', removeAfterMerge = false } = {}) {
        const work = await projectStore.readWorkState(workspacePath, workId);
        const node = work.nodes?.find((n) => n && n.id === nodeId);
        if (!node) throw new Error(`未找到节点: ${nodeId}`);
        if (!node.worktreePath || !node.isolation?.branch) {
            throw new Error('该节点尚未创建独立 Worktree 或分支，无需合并');
        }
        const mergeRes = await worktreeManager.mergeNodeWorktree({
            workspacePath: work.workspace.path,
            worktreePath: node.worktreePath,
            branch: node.isolation.branch,
            nodeName: node.name,
            nodeCode: node.code || '',
            commitMessage,
            removeAfterMerge,
        });
        const upd = await projectStore.updateNodeState({
            workspacePath: work.workspace.path,
            workId: work.id,
            nodeId: node.id,
            patch: {
                ...(removeAfterMerge ? { worktreePath: null } : {}),
                isolation: {
                    status: 'merged',
                    lastMergedAt: Date.now(),
                    reason: `已合并分支 ${node.isolation.branch} 回主工作区`,
                },
            },
        });
        syncWork(upd.state);
        emitEvent({
            type: 'node-isolation-updated',
            workId: work.id,
            nodeId: node.id,
            isolation: upd.node.isolation,
            forgeProjectId: upd.node.forgeProjectId,
            worktreePath: upd.node.worktreePath,
            state: upd.state,
        });
        return { state: upd.state, node: upd.node, merge: mergeRes };
    }

    async function cleanupIsolation({ workspacePath, workId, nodeId, deleteBranch = false } = {}) {
        const work = await projectStore.readWorkState(workspacePath, workId);
        const node = work.nodes?.find((n) => n && n.id === nodeId);
        if (!node) throw new Error(`未找到节点: ${nodeId}`);
        const rm = await worktreeManager.removeNodeWorktree({
            workspacePath: work.workspace.path,
            worktreePath: node.worktreePath,
            branch: node.isolation?.branch || '',
            deleteBranch,
        });
        const upd = await projectStore.updateNodeState({
            workspacePath: work.workspace.path,
            workId: work.id,
            nodeId: node.id,
            patch: {
                worktreePath: null,
                isolation: {
                    status: 'none',
                    ...(deleteBranch ? { branch: '' } : {}),
                    worktreeRelPath: '',
                    reason: '已清理节点 Worktree 工作目录',
                },
            },
        });
        syncWork(upd.state);
        emitEvent({
            type: 'node-isolation-updated',
            workId: work.id,
            nodeId: node.id,
            isolation: upd.node.isolation,
            forgeProjectId: upd.node.forgeProjectId,
            worktreePath: upd.node.worktreePath,
            state: upd.state,
        });
        return { state: upd.state, node: upd.node, removed: rm.removed };
    }

    function parseFlexibleBool(val, defaultValue = false) {
        if (typeof val === 'boolean') return val;
        if (typeof val === 'number') return val !== 0;
        if (typeof val === 'string') {
            const clean = val.trim().toLowerCase();
            if (['true', '1', 'yes', 'on'].includes(clean)) return true;
            if (['false', '0', 'no', 'off'].includes(clean)) return false;
        }
        return defaultValue;
    }

    function parseFlexibleArray(rawVal) {
        if (Array.isArray(rawVal)) return rawVal;
        if (typeof rawVal !== 'string') return [];
        const trimmed = rawVal.trim();
        if (!trimmed) return [];
        if (trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed);
                return Array.isArray(parsed) ? parsed : [];
            } catch {
                return [];
            }
        }
        return trimmed.split(/[,\n，]/).map((s) => s.trim()).filter(Boolean);
    }

    async function resolveControllerScope(args = {}, executionContext = {}) {
        const trustedTopicId = String(executionContext?.vcpContext?.topicId || executionContext?.topicId || '').trim();
        const trustedAgentId = String(executionContext?.vcpContext?.agentId || executionContext?.agentId || '').trim();
        const argTopicId = String(args.topic_id || args.topicId || '').trim();
        const topicHint = trustedTopicId || argTopicId;
        if (topicHint && topicIndex.has(topicHint)) {
            const hit = topicIndex.get(topicHint);
            const work = await projectStore.readWorkState(hit.workspacePath, hit.workId);
            syncWork(work);
            const node = work.nodes?.find((n) => n && n.id === hit.nodeId) || null;
            return { work, node, entry: hit };
        }

        const argWorkId = String(args.work_id || args.workId || '').trim();
        let workspacePath = String(args.workspace_path || args.workspacePath || '').trim();
        let workId = argWorkId;

        if (workId && !workspacePath) {
            for (const entry of topicIndex.values()) {
                if (entry.workId === workId) {
                    workspacePath = entry.workspacePath;
                    break;
                }
            }
        }
        if (!workId || !workspacePath) {
            const active = typeof getActiveWorkRef === 'function' ? getActiveWorkRef() : null;
            if (active?.workId && active?.workspacePath && (!workId || workId === active.workId)) {
                workId = active.workId;
                workspacePath = active.workspacePath;
            }
        }
        if ((!workId || !workspacePath) && appDataRoot) {
            try {
                const recent = await projectStore.listRecentWorks(appDataRoot);
                const list = Array.isArray(recent) ? recent : [];
                if (workId) {
                    const found = list.find((r) => r && r.workId === workId && r.workspacePath);
                    if (found) workspacePath = found.workspacePath;
                } else if (list.length === 1 && list[0]?.workId && list[0]?.workspacePath) {
                    workId = list[0].workId;
                    workspacePath = list[0].workspacePath;
                }
            } catch {}
        }

        if (!workId || !workspacePath) {
            throw new Error('无法确定目标蓝图工作，请传入 work_id，或在蓝图工作台打开一个工作后再调用');
        }
        const work = await projectStore.readWorkState(workspacePath, workId);
        syncWork(work);

        const nodeRef = String(args.node_id || args.nodeId || '').trim();
        let node = null;
        if (topicHint) {
            node = work.nodes?.find((n) => n && n.topicId === topicHint) || null;
        }
        if (!node && nodeRef) {
            node = projectStore.resolveNodeRef(work.nodes || [], nodeRef);
        }
        if (!node && trustedAgentId) {
            const agentMatches = (work.nodes || []).filter((n) => n && n.agentId === trustedAgentId);
            if (agentMatches.length === 1) node = agentMatches[0];
        }
        if (!node) {
            node = work.nodes?.find((n) => n && (n.role === 'root' || n.id === 'node_root')) || work.nodes?.[0] || null;
        }
        if (!node) {
            throw new Error(`蓝图工作 ${work.id} 中未找到有效节点`);
        }
        const entry = topicIndex.get(node.topicId) || {
            workspacePath: work.workspace.path,
            workId: work.id,
            nodeId: node.id,
            nodeCode: node.code || '',
            agentId: node.agentId,
            topicId: node.topicId,
            nodeType: node.nodeType || 'internal',
            externalAdapter: node.external?.adapter || 'agy',
            nodeName: node.name,
            agentName: node.agentName || node.agentId,
        };
        return { work, node, entry };
    }

    function compactNodeSummary(node, pendingInboxCount = 0) {
        return {
            id: node.id,
            code: node.code || '',
            name: node.name,
            role: node.role || 'worker',
            nodeType: node.nodeType || 'internal',
            executor: node.executor || (node.nodeType === 'external' ? (node.external?.adapter || 'agy') : 'vcp'),
            status: node.status || 'idle',
            parentId: node.parentId || null,
            description: node.description || '',
            inputArtifactIds: Array.isArray(node.inputArtifactIds) ? node.inputArtifactIds : [],
            worktreePath: node.worktreePath || null,
            forgeProjectId: node.forgeProjectId || null,
            pendingInboxCount,
        };
    }

    async function executeToolCommand(rawCommand, rawArgs = {}, executionContext = {}) {
        const command = String(rawCommand || rawArgs.command || '').trim();
        if (!command) {
            return { status: 'error', error: '缺少 BlueprintController command 参数' };
        }
        try {
            const { work, node, entry } = await resolveControllerScope(rawArgs, executionContext);
            const inbox = Array.isArray(work.inbox) ? work.inbox : [];
            const notes = Array.isArray(work.notes) ? work.notes : [];
            const proposals = Array.isArray(work.proposals) ? work.proposals : [];
            const artifacts = Array.isArray(work.artifacts) ? work.artifacts : [];

            if (command === 'GetWorkStatus') {
                const pendingInboxByNode = new Map();
                for (const item of inbox) {
                    if (item?.status === 'pending' && item.nodeId) {
                        pendingInboxByNode.set(item.nodeId, (pendingInboxByNode.get(item.nodeId) || 0) + 1);
                    }
                }
                const includeNotes = parseFlexibleBool(rawArgs.include_notes ?? rawArgs.includeNotes, false);
                return {
                    status: 'success',
                    workId: work.id,
                    workName: work.name,
                    goal: work.goal || '',
                    workspace: work.workspace,
                    callerNode: compactNodeSummary(node, pendingInboxByNode.get(node.id) || 0),
                    nodes: (work.nodes || []).map((n) => compactNodeSummary(n, pendingInboxByNode.get(n.id) || 0)),
                    artifacts: artifacts.map((a) => ({
                        id: a.id,
                        kind: a.kind,
                        name: a.name,
                        path: a.path,
                        version: a.version || 1,
                        status: a.status,
                        ownerNodeId: a.ownerNodeId,
                        summary: a.summary || '',
                        requiresApproval: Boolean(a.requiresApproval),
                    })),
                    pendingInbox: inbox.filter((i) => i && i.status === 'pending').map((i) => ({
                        id: i.id,
                        kind: i.kind,
                        nodeId: i.nodeId,
                        title: i.title,
                        prompt: i.prompt || '',
                    })),
                    pendingProposals: proposals.filter((p) => p && p.status === 'pending').map((p) => ({
                        id: p.id,
                        title: p.title,
                        itemCount: Array.isArray(p.items) ? p.items.length : 0,
                    })),
                    ...(includeNotes
                        ? {
                            recentNotes: notes
                                .filter((n) => n && (n.fromNodeId === node.id || n.toNodeId === node.id))
                                .slice(-10)
                                .map((n) => ({
                                    id: n.id,
                                    fromNodeId: n.fromNodeId,
                                    toNodeId: n.toNodeId,
                                    status: n.status,
                                    content: n.content,
                                    replyContent: n.replyContent || '',
                                })),
                        }
                        : {}),
                };
            }

            if (command === 'ListNodes') {
                return {
                    status: 'success',
                    workId: work.id,
                    workName: work.name,
                    callerNodeId: node.id,
                    nodes: (work.nodes || []).map((n) => compactNodeSummary(n)),
                };
            }

            if (command === 'GetArtifact') {
                const refId = String(rawArgs.artifact_id || rawArgs.artifactId || '').trim();
                const refName = String(rawArgs.name || '').trim().toLowerCase();
                const readContent = parseFlexibleBool(rawArgs.read_content ?? rawArgs.readContent, false);
                const maxBytes = Math.min(128 * 1024, Math.max(1024, Number.parseInt(rawArgs.max_bytes || rawArgs.maxBytes || 32768, 10) || 32768));

                if (!refId && !refName) {
                    return {
                        status: 'success',
                        workId: work.id,
                        inputArtifactIds: Array.isArray(node.inputArtifactIds) ? node.inputArtifactIds : [],
                        artifacts: artifacts.map((a) => ({
                            id: a.id,
                            kind: a.kind,
                            name: a.name,
                            path: a.path,
                            version: a.version || 1,
                            status: a.status,
                            ownerNodeId: a.ownerNodeId,
                            summary: a.summary || '',
                            fileExists: Boolean(a.fileExists),
                            hash: a.hash || '',
                        })),
                    };
                }
                const target = artifacts.find((a) => (
                    a && ((refId && a.id === refId) || (refName && String(a.name || '').trim().toLowerCase() === refName))
                ));
                if (!target) {
                    return { status: 'error', error: `未找到制品：${refId || rawArgs.name}` };
                }
                let preview = null;
                if (readContent && target.path) {
                    try {
                        preview = await projectStore.readWorkspaceFilePreview({
                            workspacePath: work.workspace.path,
                            relPath: target.path,
                            maxBytes,
                        });
                    } catch (err) {
                        preview = { error: err?.message || String(err) };
                    }
                }
                return {
                    status: 'success',
                    artifact: target,
                    ...(preview ? { preview } : {}),
                };
            }

            if (command === 'PublishArtifact') {
                const name = String(rawArgs.name || '').trim();
                const relPath = String(rawArgs.path || '').trim();
                if (!name || !relPath) {
                    return { status: 'error', error: 'PublishArtifact 必须同时提供 name 与相对工作区的 path' };
                }
                const block = {
                    ...(rawArgs.artifact_id || rawArgs.artifactId || rawArgs.id
                        ? { id: String(rawArgs.artifact_id || rawArgs.artifactId || rawArgs.id).trim() }
                        : {}),
                    kind: String(rawArgs.kind || 'spec').trim(),
                    name,
                    path: relPath,
                    summary: typeof rawArgs.summary === 'string' ? rawArgs.summary.trim() : '',
                    ...(rawArgs.status ? { status: String(rawArgs.status).trim() } : {}),
                    ...(rawArgs.requires_approval !== undefined || rawArgs.requiresApproval !== undefined
                        ? { requiresApproval: parseFlexibleBool(rawArgs.requires_approval ?? rawArgs.requiresApproval, false) }
                        : {}),
                };
                const res = await runPublishArtifactAction(entry, block);
                const tracker = getTurnToolTracker(entry.topicId, true);
                if (tracker) {
                    const key = String(block.id || block.path || block.name).trim().toLowerCase();
                    tracker.publishedKeys.add(key);
                    tracker.publishedKeys.add(String(res.artifact.path || '').trim().toLowerCase());
                    tracker.publishedArtifacts.push(res.artifact);
                    if (res.propagation?.affectedNodes?.length > 0) tracker.propagations.push(res.propagation);
                    if (res.inboxItem) tracker.createdInboxItems.push(res.inboxItem);
                }
                return {
                    status: 'success',
                    artifact: res.artifact,
                    versionBumped: res.versionBumped,
                    affectedNodes: res.propagation?.affectedNodes?.map((n) => n.id) || [],
                    inboxItemId: res.inboxItem?.id || null,
                };
            }

            if (command === 'SendNote') {
                const toRef = String(rawArgs.to_node_id || rawArgs.toNodeId || rawArgs.to_node || rawArgs.to || '').trim();
                const content = String(rawArgs.content || rawArgs.message || '').trim();
                if (!toRef || !content) {
                    return { status: 'error', error: 'SendNote 必须提供目标节点 to_node_id（如 N1）与 content' };
                }
                const wantReply = parseFlexibleBool(rawArgs.want_reply ?? rawArgs.wantReply, true);
                const wakeSender = parseFlexibleBool(rawArgs.wake_sender ?? rawArgs.wakeSender, false);
                const sentRes = await sendNote({
                    workspacePath: entry.workspacePath,
                    workId: entry.workId,
                    fromNodeId: entry.nodeId,
                    toNodeId: toRef,
                    content,
                    wantReply,
                    wakeSender,
                });
                const tracker = getTurnToolTracker(entry.topicId, true);
                if (tracker) {
                    const normContent = normalizeNoteDedupText(content);
                    tracker.sentNoteKeys.add(`${toRef}::${normContent}`);
                    tracker.sentNoteKeys.add(`${sentRes.note.toNodeId}::${normContent}`);
                    tracker.sentNotes.push(sentRes.note);
                }
                return {
                    status: 'success',
                    note: {
                        id: sentRes.note.id,
                        fromNodeId: sentRes.note.fromNodeId,
                        toNodeId: sentRes.note.toNodeId,
                        status: sentRes.note.status,
                        wantReply: sentRes.note.wantReply,
                    },
                };
            }

            if (command === 'ReplyNote') {
                const noteId = String(rawArgs.note_id || rawArgs.noteId || '').trim();
                const reply = String(rawArgs.reply || rawArgs.content || '').trim();
                if (!noteId || !reply) {
                    return { status: 'error', error: 'ReplyNote 必须提供 note_id 与 reply 内容' };
                }
                const targetNote = notes.find((n) => n && n.id === noteId);
                if (!targetNote) {
                    return { status: 'error', error: `未找到纸条：${noteId}` };
                }
                if (targetNote.toNodeId !== node.id) {
                    return { status: 'error', error: `纸条 ${noteId} 收件人为 ${targetNote.toNodeId}，当前节点 ${node.id} 无权代答` };
                }
                if (targetNote.status === 'replied') {
                    return { status: 'success', duplicate: true, note: targetNote };
                }
                const repRes = await runReplyNoteAction(entry, targetNote, reply);
                const tracker = getTurnToolTracker(entry.topicId, true);
                if (tracker && !repRes.duplicate) tracker.repliedNotes.push(repRes.note);
                return {
                    status: 'success',
                    duplicate: Boolean(repRes.duplicate),
                    note: repRes.note,
                };
            }

            if (command === 'AskUser') {
                const title = String(rawArgs.title || '').trim();
                const question = String(rawArgs.question || rawArgs.prompt || '').trim();
                if (!question && !title) {
                    return { status: 'error', error: 'AskUser 必须提供 title 或 question' };
                }
                const options = parseFlexibleArray(rawArgs.options);
                const itemBlock = {
                    title: title || question.slice(0, 48),
                    prompt: question || title,
                    options,
                };
                const res = await runAskUserAction(entry, itemBlock);
                const tracker = getTurnToolTracker(entry.topicId, true);
                if (tracker) {
                    tracker.askedKeys.add(`${itemBlock.title}::${itemBlock.prompt}`);
                    tracker.createdInboxItems.push(res.item);
                }
                return {
                    status: 'success',
                    inboxItem: {
                        id: res.item.id,
                        title: res.item.title,
                        status: res.item.status,
                    },
                };
            }

            if (command === 'ProposeNodes') {
                const title = String(rawArgs.title || '分工建议方案').trim();
                const summary = String(rawArgs.summary || '').trim();
                const rawNodes = parseFlexibleArray(rawArgs.nodes ?? rawArgs.items);
                const normalizedItems = rawNodes
                    .filter((item) => item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim())
                    .map((item) => ({
                        name: item.name.trim(),
                        description: typeof item.description === 'string' ? item.description.trim() : '',
                        agentId: typeof item.agentId === 'string' ? item.agentId.trim() : '',
                        agentName: typeof item.agentName === 'string' ? item.agentName.trim() : '',
                        model: typeof item.model === 'string' ? item.model.trim() : '',
                        parentRef: typeof item.parentRef === 'string' ? item.parentRef.trim() : '',
                    }));
                if (normalizedItems.length === 0) {
                    return { status: 'error', error: 'ProposeNodes 的 nodes 必须是非空节点对象数组（每项需含 name）' };
                }
                const propRes = await runProposeNodesAction(entry, work, { title, summary, items: normalizedItems });
                const tracker = getTurnToolTracker(entry.topicId, true);
                if (tracker) {
                    tracker.proposedTitles.add(title);
                    tracker.createdProposals.push(propRes.proposal);
                }
                return {
                    status: 'success',
                    proposal: {
                        id: propRes.proposal.id,
                        title: propRes.proposal.title,
                        status: propRes.proposal.status,
                        nodeCount: propRes.proposal.items.length,
                    },
                };
            }

            if (command === 'SubmitCompletion') {
                const summary = String(rawArgs.summary || rawArgs.conclusion || rawArgs.content || '').trim();
                if (!summary) {
                    return { status: 'error', error: 'SubmitCompletion 必须提供 summary（结项结论摘要）' };
                }
                const title = String(rawArgs.title || `验收完成：${node.code || ''} ${node.name}`).trim();
                const created = await projectStore.createInboxItem({
                    workspacePath: entry.workspacePath,
                    workId: entry.workId,
                    kind: 'completion_review',
                    nodeId: node.id,
                    title,
                    prompt: summary,
                    options: ['通过并标记完成', '打回继续修改'],
                    appDataRoot,
                });
                const updatedNodeRes = await projectStore.updateNodeState({
                    workspacePath: entry.workspacePath,
                    workId: entry.workId,
                    nodeId: node.id,
                    patch: { status: 'waiting', completionSummary: summary },
                });
                syncWork(updatedNodeRes.state);
                const tracker = getTurnToolTracker(entry.topicId, true);
                if (tracker) {
                    if (!tracker.submittedCompletionSummaries) tracker.submittedCompletionSummaries = new Set();
                    tracker.submittedCompletionSummaries.add(summary);
                    tracker.createdInboxItems.push(created.item);
                }
                emitEvent({
                    type: 'inbox-updated',
                    workId: entry.workId,
                    item: created.item,
                    state: updatedNodeRes.state,
                });
                return {
                    status: 'success',
                    inboxItem: {
                        id: created.item.id,
                        kind: created.item.kind,
                        title: created.item.title,
                        status: created.item.status,
                    },
                    nodeStatus: 'waiting',
                };
            }

            return { status: 'error', error: `不支持的 BlueprintController 命令：${command}` };
        } catch (error) {
            return {
                status: 'error',
                error: error?.message || String(error),
            };
        }
    }

    async function armNodeFlowlockRequest(node, initialMessageId = '') {
        const mgr = typeof getAgentConfigManager === 'function' ? getAgentConfigManager() : null;
        if (!mgr?.updateAgentConfig || !node?.agentId || !node?.topicId || !node.flowlock?.enabled) return null;
        const reqId = `bp_fl_${crypto.randomUUID()}`;
        const flowlockRequest = {
            requestId: reqId,
            requestedByAgentId: node.agentId,
            createdAt: Date.now(),
            heartbeatSeconds: node.flowlock.heartbeatSeconds || 10,
            prompt: node.flowlock.prompt || '请围绕蓝图契约与工作区文件继续推进本节点任务；完成后在答复末尾输出 [[Flowlock::Complete]] 结束心流。',
            status: 'pending',
            idleOnly: true,
            ...(initialMessageId ? { initialMessageId } : {}),
        };
        await mgr.updateAgentConfig(node.agentId, (existing = {}) => {
            const topics = Array.isArray(existing.topics) ? existing.topics : [];
            let touched = false;
            const nextTopics = topics.map((t) => {
                if (!t || t.id !== node.topicId) return t;
                touched = true;
                return { ...t, flowlockRequest };
            });
            return touched ? { ...existing, topics: nextTopics } : existing;
        });
        return flowlockRequest;
    }

    async function clearNodeFlowlockRequest(node) {
        const mgr = typeof getAgentConfigManager === 'function' ? getAgentConfigManager() : null;
        if (mgr?.updateAgentConfig && node?.agentId && node?.topicId) {
            await mgr.updateAgentConfig(node.agentId, (existing = {}) => {
                const topics = Array.isArray(existing.topics) ? existing.topics : [];
                let touched = false;
                const nextTopics = topics.map((t) => {
                    if (!t || t.id !== node.topicId || !t.flowlockRequest || t.flowlockRequest.status !== 'pending') return t;
                    touched = true;
                    return {
                        ...t,
                        flowlockRequest: {
                            ...t.flowlockRequest,
                            status: 'rejected',
                            rejectedAt: Date.now(),
                            rejectionReason: 'blueprint_paused_or_disabled',
                        },
                    };
                });
                return touched ? { ...existing, topics: nextTopics } : existing;
            }).catch(() => {});
        }
        if (typeof onStopFlowlock === 'function' && node?.agentId) {
            await onStopFlowlock(node.agentId, node.topicId).catch(() => {});
        }
    }

    async function evaluateDiskJobCompletion(runner, meta, adapterHandler) {
        let rawOutput = '';
        if (meta?.outputPath) {
            try { rawOutput = await fs.readFile(meta.outputPath, 'utf8'); } catch {}
        }
        const queried = await runner.queryJob(meta.id, { tailBytes: 256 * 1024 }).catch(() => null);
        if (!rawOutput) rawOutput = queried?.outputTail || '';
        const parsed = adapterHandler.parseOutput(rawOutput);
        const cleanOk = parsed.errors.length === 0
            && Boolean(parsed.text || parsed.toolCalls.length > 0 || parsed.sessionId);
        const settled = runner.markDiskJobSettled(meta.id, {
            status: cleanOk ? 'completed' : 'failed',
            recovered: true,
            ...(cleanOk ? {} : { error: parsed.errors[0] || '外部进程在宿主重启期间退出且未产出终稿' }),
        }) || {
            ...meta,
            status: cleanOk ? 'completed' : 'failed',
            recovered: true,
        };
        return { settled, queried };
    }

    async function recoverWorkState({ workspacePath, workId } = {}) {
        let work = await projectStore.readWorkState(workspacePath, workId);
        syncWork(work);

        const runner = getOrCreateExternalRunner(work);
        const admission = typeof getTopicAdmission === 'function' ? getTopicAdmission() : null;
        const reconciled = typeof runner.reconcileDiskJobs === 'function'
            ? runner.reconcileDiskJobs()
            : { aliveRunning: [], exitedRunning: [], canceledQueued: [] };

        const summary = {
            attachedAlive: 0,
            settledExited: 0,
            canceledQueued: 0,
            resetInterrupted: 0,
        };
        const aliveJobNodeIds = new Set();

        for (const meta of reconciled.aliveRunning) {
            if (meta.workId && meta.workId !== work.id) continue;
            const node = work.nodes?.find((n) => n && n.id === meta.nodeId);
            if (!node) continue;
            aliveJobNodeIds.add(node.id);
            const adapterHandler = getExternalAdapterHandler(meta.adapter || node.external?.adapter || 'agy');
            const scope = { itemType: 'agent', itemId: node.agentId, topicId: node.topicId };
            const entry = topicIndex.get(node.topicId) || {
                workspacePath: work.workspace.path,
                workId: work.id,
                nodeId: node.id,
                nodeCode: node.code || '',
                agentId: node.agentId,
                topicId: node.topicId,
                nodeType: 'external',
                externalAdapter: adapterHandler.id,
                nodeName: node.name,
                agentName: node.agentName || node.agentId,
            };
            activeExternalJobs.set(node.topicId, {
                workId: work.id,
                nodeId: node.id,
                jobId: meta.id,
                adapter: adapterHandler.id,
            });
            if (node.status !== 'running' || node.external?.lastJobId !== meta.id) {
                const upd = await projectStore.updateNodeState({
                    workspacePath: work.workspace.path,
                    workId: work.id,
                    nodeId: node.id,
                    patch: {
                        status: 'running',
                        lastError: null,
                        external: { lastJobId: meta.id, lastJobStatus: 'running' },
                    },
                });
                work = upd.state;
                syncWork(work);
                emitEvent({
                    type: 'node-status',
                    workId: work.id,
                    nodeId: node.id,
                    topicId: node.topicId,
                    status: 'running',
                    state: work,
                });
            }
            if (!watchedRecoveredJobs.has(meta.id) && typeof runner.watchDetachedJob === 'function') {
                watchedRecoveredJobs.add(meta.id);
                summary.attachedAlive += 1;
                const streamContext = {
                    agentId: node.agentId,
                    agentName: adapterHandler.displayName,
                    topicId: node.topicId,
                    itemType: 'agent',
                    avatarUrl: adapterHandler.avatarUrl,
                    avatarColor: adapterHandler.avatarColor,
                };
                const streamState = {
                    jobId: meta.id,
                    messageId: `stream_bp_ext_${meta.id}`,
                    workId: work.id,
                    nodeId: node.id,
                    topicId: node.topicId,
                    agentId: node.agentId,
                    context: streamContext,
                    started: false,
                    ended: false,
                    sawToolStep: false,
                    inTextResponse: false,
                    startTimer: null,
                    parser: adapterHandler.createStreamParser({
                        onToolStep: ({ toolName }) => {
                            streamState.sawToolStep = true;
                            if (streamState.inTextResponse) {
                                emitExternalStreamDelta(streamState, '\n');
                                streamState.inTextResponse = false;
                            }
                            emitExternalStreamDelta(streamState, `> 🔧 执行工具：\`${toolName}\`\n`);
                        },
                        onTextDelta: (delta) => {
                            if (streamState.sawToolStep && !streamState.inTextResponse) {
                                emitExternalStreamDelta(streamState, '\n');
                            }
                            streamState.inTextResponse = true;
                            emitExternalStreamDelta(streamState, delta);
                        },
                    }),
                };
                externalStreamStates.set(meta.id, streamState);
                void runner.watchDetachedJob(meta.id, {
                    onChunk: (chunk) => {
                        if (!streamState.ended) streamState.parser.pushChunk(chunk);
                    },
                }).then(async (latestMeta) => {
                    watchedRecoveredJobs.delete(meta.id);
                    const finalEval = (latestMeta && latestMeta.status !== 'running')
                        ? { settled: latestMeta, queried: null }
                        : await evaluateDiskJobCompletion(runner, latestMeta || meta, adapterHandler);
                    await finalizeExternalJobOutput({
                        entry,
                        scope,
                        runner,
                        jobId: meta.id,
                        finalJob: finalEval.settled,
                        admission,
                        adapterHandler,
                        queried: finalEval.queried,
                    });
                }).catch(() => {
                    watchedRecoveredJobs.delete(meta.id);
                });
            }
        }

        for (const meta of reconciled.exitedRunning) {
            if (meta.workId && meta.workId !== work.id) continue;
            const node = work.nodes?.find((n) => n && n.id === meta.nodeId);
            if (!node) continue;
            const adapterHandler = getExternalAdapterHandler(meta.adapter || node.external?.adapter || 'agy');
            const scope = { itemType: 'agent', itemId: node.agentId, topicId: node.topicId };
            const entry = topicIndex.get(node.topicId) || {
                workspacePath: work.workspace.path,
                workId: work.id,
                nodeId: node.id,
                nodeCode: node.code || '',
                agentId: node.agentId,
                topicId: node.topicId,
                nodeType: 'external',
                externalAdapter: adapterHandler.id,
                nodeName: node.name,
                agentName: node.agentName || node.agentId,
            };
            const { settled, queried } = await evaluateDiskJobCompletion(runner, meta, adapterHandler);
            await finalizeExternalJobOutput({
                entry,
                scope,
                runner,
                jobId: meta.id,
                finalJob: settled,
                admission,
                adapterHandler,
                queried,
            });
            work = await projectStore.readWorkState(workspacePath, workId);
            syncWork(work);
            summary.settledExited += 1;
        }

        for (const meta of reconciled.canceledQueued) {
            if (meta.workId && meta.workId !== work.id) continue;
            const node = work.nodes?.find((n) => n && n.id === meta.nodeId);
            if (!node || (node.status !== 'queued' && node.status !== 'running')) continue;
            const upd = await projectStore.updateNodeState({
                workspacePath: work.workspace.path,
                workId: work.id,
                nodeId: node.id,
                patch: {
                    status: 'idle',
                    lastError: '宿主重启前排队中的外部任务已中止，可点击继续重派',
                    external: { lastJobId: meta.id, lastJobStatus: 'canceled' },
                },
            });
            work = upd.state;
            syncWork(work);
            emitEvent({
                type: 'node-status',
                workId: work.id,
                nodeId: node.id,
                topicId: node.topicId,
                status: 'idle',
                state: work,
            });
            summary.canceledQueued += 1;
        }

        for (const node of [...(work.nodes || [])]) {
            if (!node || (node.status !== 'running' && node.status !== 'queued')) continue;
            if (node.nodeType === 'external') {
                if (aliveJobNodeIds.has(node.id) || activeExternalJobs.has(node.topicId)) continue;
            } else if (activeMessageIds.has(node.topicId) || localOverrideRuns.has(node.topicId)) {
                continue;
            }
            const upd = await projectStore.updateNodeState({
                workspacePath: work.workspace.path,
                workId: work.id,
                nodeId: node.id,
                patch: {
                    status: 'idle',
                    lastError: '上次会话未正常结束（宿主可能已重启），可点击继续恢复',
                },
            });
            work = upd.state;
            syncWork(work);
            emitEvent({
                type: 'node-status',
                workId: work.id,
                nodeId: node.id,
                topicId: node.topicId,
                status: 'idle',
                state: work,
            });
            summary.resetInterrupted += 1;
        }

        return { state: work, summary };
    }

    function clear({ keepDetachedJobs = false } = {}) {
        topicIndex.clear();
        activeMessageIds.clear();
        turnToolActions.clear();
        watchedRecoveredJobs.clear();
        for (const run of localOverrideRuns.values()) {
            run.controller.abort();
        }
        localOverrideRuns.clear();
        localOverrideMessageIds.clear();
        pendingCompletionWaits.clear();
        streamBuffers.clear();
        turnStartTimes.clear();
        postedReceipts.clear();
        for (const runner of externalRunners.values()) {
            void runner.shutdown({ cancelRunning: !keepDetachedJobs });
        }
        externalRunners.clear();
        activeExternalJobs.clear();
        for (const st of externalStreamStates.values()) {
            if (st?.startTimer) clearTimeout(st.startTimer);
        }
        externalStreamStates.clear();
    }

    /** N14：结项回执只回关键结果——结项结论（超长截断）+ 定稿制品，不复读过程正文。 */
    async function postCompletionReceipt(work, node) {
        if (!work || !node) return false;
        const admission = typeof getTopicAdmission === 'function' ? getTopicAdmission() : null;
        const isRoot = node.role === 'root' || node.id === 'node_root';
        if (isRoot || !work?.controlTopic?.agentId || !work?.controlTopic?.topicId || !admission?.submit) return false;
        const summaryRaw = typeof node.completionSummary === 'string' ? node.completionSummary.trim() : '';
        const summary = summaryRaw.length > COMPLETION_SUMMARY_MAX
            ? `${summaryRaw.slice(0, COMPLETION_SUMMARY_MAX).trimEnd()}…`
            : summaryRaw;
        const ownedArts = (work.artifacts || []).filter((a) => a && a.ownerNodeId === node.id);
        const artLines = ownedArts.length > 0
            ? `\n\n定稿制品：\n${ownedArts.map((a) => `- [${a.status}] ${a.name}（\`${a.path}\`）`).join('\n')}`
            : '';
        const summaryLine = summary ? `\n\n结项回执：\n${summary}` : '';
        const content = `✅ 节点已完成：${node.code || ''} ${node.name}${summaryLine}${artLines}`;
        try {
            await admission.submit({
                scope: {
                    itemType: 'agent',
                    itemId: work.controlTopic.agentId,
                    topicId: work.controlTopic.topicId,
                },
                message: {
                    id: `msg_bp_done_${node.id}_${Date.now()}`,
                    role: 'assistant',
                    name: `${node.code || ''} ${node.name}`.trim(),
                    agentId: node.agentId || work.controlTopic.agentId,
                    content,
                    timestamp: Date.now(),
                    isThinking: false,
                    finishReason: 'completed',
                    _metadata: {
                        createdBy: 'feature:Blueprint',
                        sourceKind: 'node-completed',
                        sourceNodeId: node.id,
                        sourceNodeCode: node.code || '',
                    },
                },
                requestId: `bp_done_${node.id}_${Date.now()}`,
                triggerPolicy: work.controlTopic.autoWake === true ? 'reply' : 'none',
                invitePrompt: '[系统提示:] 蓝图子节点已正式完成结项，请结合定稿制品与结项回执推进后续工作。',
            });
            return true;
        } catch (error) {
            logger.warn?.('[BlueprintRunner] 写入结项回执失败:', error?.message || error);
            return false;
        }
    }

    /** 手动或经审批将节点标记为完成（done），升级草案制品并向 N0 总控投递结项回执。 */
    async function completeNode({ workspacePath, workId, nodeId, summary = '' } = {}) {
        const res = await projectStore.completeNode({
            workspacePath,
            workId,
            nodeId,
            summary,
            appDataRoot,
        });
        syncWork(res.state);
        const work = res.state;
        const node = res.node;
        let forgeAcceptance = { ok: true, skipped: true };
        if (node?.forgeProjectId && typeof worktreeManager.acceptNodeForgeProject === 'function') {
            const wsSvc = typeof getWorkspaceService === 'function' ? getWorkspaceService() : null;
            forgeAcceptance = await worktreeManager.acceptNodeForgeProject({
                forgeProjectId: node.forgeProjectId,
                signature: node.agentName || node.agentId || 'Blueprint',
                workspaceService: wsSvc,
            }).catch((err) => ({ ok: false, forgeProjectId: node.forgeProjectId, reason: err?.message || String(err) }));
            if (!forgeAcceptance.ok) {
                logger.warn?.('[BlueprintRunner] 节点完成时自动验收 V 工程未成功:', forgeAcceptance.reason);
            }
        }
        emitEvent({
            type: 'node-status',
            workId: work.id,
            nodeId: node.id,
            topicId: node.topicId,
            status: 'done',
            state: work,
        });
        await postCompletionReceipt(work, node);
        return { ...res, forgeAcceptance };
    }

    /** 重新打开已完成节点。 */
    async function reopenNode({ workspacePath, workId, nodeId } = {}) {
        const res = await projectStore.reopenNode({
            workspacePath,
            workId,
            nodeId,
            appDataRoot,
        });
        syncWork(res.state);
        emitEvent({
            type: 'node-status',
            workId: res.state.id,
            nodeId: res.node.id,
            topicId: res.node.topicId,
            status: res.node.status,
            state: res.state,
        });
        return res;
    }

    return {
        syncWork,
        startNode,
        pauseNode,
        resumeNode,
        completeNode,
        reopenNode,
        sendNote,
        answerInboxItem,
        updateInboxItemStatus,
        notifyStalePropagation,
        recoverWorkState,
        armNodeFlowlockRequest,
        clearNodeFlowlockRequest,
        queryExternalJob,
        probeExternalCli,
        listExternalModels,
        prepareNodeIsolation,
        getIsolationStatus,
        mergeIsolation,
        cleanupIsolation,
        onRequestStart,
        onStreamPayload,
        onFullResponse,
        onHistoryWritten,
        onTurnPersisted,
        executeToolCommand,
        getActiveMessageId: (topicId) => activeMessageIds.get(topicId) || null,
        getActiveStreamSnapshot: (topicId) => {
            if (!topicId) return null;
            const messageId = activeMessageIds.get(topicId) || '';
            if (!messageId) return null;
            const buf = streamBuffers.get(topicId);
            const entry = topicIndex.get(topicId);
            return {
                messageId,
                text: typeof buf?.text === 'string' ? buf.text : '',
                agentId: entry?.agentId || '',
                agentName: entry?.agentName || '',
                topicId,
            };
        },
        clear,
    };
}

module.exports = {
    createNodeRunner,
    BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL,
    buildDefaultTaskMessage,
    summarizeText,
    buildTurnEventDigest,
    formatReceiptSpeakerLabel,
    EXTERNAL_AGY_AVATAR_URL,
    EXTERNAL_MCODE_AVATAR_URL,
    BLUEPRINT_SYSTEM_AVATAR_URL,
    extractPublishArtifactBlocks,
    extractSendNoteBlocks,
    extractReplyNoteBlocks,
    extractAskUserBlocks,
    extractProposeNodesBlocks,
};
