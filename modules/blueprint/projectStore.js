'use strict';

// 蓝图工作台数据层（S0.3 概念对齐版）：
// - 第 1 层：复用 VCPChat 工作区（Workspace：id / alias / path），与 V 工程（ProjectForge）共享工作区根白名单
// - 第 2 层：蓝图 = 工作区里的“某一次工作（Work / 项目）”，同一工作区可存放多次独立工作：
//            `<workspacePath>/.blueprint/works/<workId>/state.json`
// - 第 3 层：工作内节点 = VCPChat 独立 Topic，并预留结合 V 工程（ProjectForge）的 `forgeProjectId` 字段
// - 最近打开记录保存在 `<appDataRoot>/Blueprint/recent-works.json`

const crypto = require('crypto');
const fs = require('fs-extra');
const path = require('path');
const { pathToFileURL } = require('node:url');
const {
    ISOLATION_MODES,
    ISOLATION_STATUSES,
    normalizeIsolationConfig,
} = require('./worktreeManager');

const SCHEMA_VERSION = 2;
const BLUEPRINT_DIR_NAME = '.blueprint';
const WORKS_DIR_NAME = 'works';
const STATE_FILE_NAME = 'state.json';
const RECENT_MAX = 20;
const WORK_ID_PATTERN = /^[A-Za-z0-9_-]{3,80}$/;

function getWorksRootDir(workspacePath) {
    return path.join(path.resolve(workspacePath), BLUEPRINT_DIR_NAME, WORKS_DIR_NAME);
}

function getWorkDir(workspacePath, workId) {
    if (typeof workId !== 'string' || !WORK_ID_PATTERN.test(workId)) {
        throw new TypeError('无效的蓝图工作 ID');
    }
    return path.join(getWorksRootDir(workspacePath), workId);
}

function getWorkStateFilePath(workspacePath, workId) {
    return path.join(getWorkDir(workspacePath, workId), STATE_FILE_NAME);
}

function getRecentFilePath(appDataRoot) {
    return path.join(path.resolve(appDataRoot), 'Blueprint', 'recent-works.json');
}

const fileWriteQueues = new Map();

function enqueueFileWrite(filePath, task) {
    const key = path.resolve(filePath);
    const prev = fileWriteQueues.get(key) || Promise.resolve();
    const run = prev.then(task);
    const settled = run.catch(() => {});
    fileWriteQueues.set(key, settled);
    return run.finally(() => {
        if (fileWriteQueues.get(key) === settled) {
            fileWriteQueues.delete(key);
        }
    });
}

async function atomicWriteJson(filePath, data) {
    return enqueueFileWrite(filePath, async () => {
        const targetPath = path.resolve(filePath);
        await fs.ensureDir(path.dirname(targetPath));
        const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 8)}.tmp`;
        await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
        let lastErr = null;
        for (let attempt = 0; attempt < 4; attempt += 1) {
            try {
                await fs.promises.rename(tmpPath, targetPath);
                return;
            } catch (error) {
                if (error?.code === 'EXDEV') {
                    await fs.move(tmpPath, targetPath, { overwrite: true });
                    return;
                }
                lastErr = error;
                if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') {
                    await fs.remove(tmpPath).catch(() => {});
                    throw error;
                }
                await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
            }
        }
        await fs.remove(tmpPath).catch(() => {});
        throw lastErr;
    });
}

async function assertExistingDirectory(dirPath, label = '工作区目录') {
    if (typeof dirPath !== 'string' || !dirPath.trim()) {
        throw new TypeError(`${label}路径不能为空`);
    }
    const resolved = path.resolve(dirPath.trim());
    let stat;
    try {
        stat = await fs.stat(resolved);
    } catch {
        throw new Error(`${label}不存在: ${resolved}`);
    }
    if (!stat.isDirectory()) {
        throw new Error(`${label}不是文件夹: ${resolved}`);
    }
    return resolved;
}

const ARTIFACT_STATUSES = new Set(['draft', 'approved', 'stale']);
const CRITICAL_ARTIFACT_KINDS = new Set(['style-contract', 'model-manifest', 'scene-manifest']);
const NOTE_STATUSES = new Set(['pending', 'awaiting_reply', 'sent', 'replied', 'error']);
const NOTE_MAX_CHARS = 2000;
const INBOX_KINDS = new Set(['question', 'artifact_approval', 'completion_review']);
const INBOX_STATUSES = new Set(['pending', 'answered', 'approved', 'rejected']);
const PROPOSAL_STATUSES = new Set(['pending', 'applied', 'dismissed']);
const NODE_TYPES = new Set(['internal', 'external']);
const NODE_STATUSES = new Set(['idle', 'running', 'waiting', 'error', 'done']);
const NODE_PIN_COLORS = new Set(['', 'amber', 'cyan', 'rose', 'emerald']);
const CANVAS_DIRECTIONS = new Set(['vertical', 'horizontal']);

/** 从助手原始文本中剥离蓝图协议块与代码块，提取首段 <= maxChars 的卡片一句话摘要（对齐参考版缩略）。 */
function extractBriefSummary(rawText, maxChars = 80) {
    if (typeof rawText !== 'string' || !rawText.trim()) return '';
    let text = rawText
        .replace(/<<<\[BLUEPRINT_[A-Z_]+\]>>>[\s\S]*?<<<\[END_BLUEPRINT_[A-Z_]+\]>>>/g, '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, ' ')
        .replace(/\r/g, '\n');
    const lines = text.split('\n')
        .map((line) => line.replace(/^\s{0,3}(?:#{1,6}\s*|[-*+]\s+|\d+\.\s+|>\s*)/, '').trim())
        .filter((line) => line.length > 0);
    if (lines.length === 0) return '';
    const first = lines[0].replace(/\s+/g, ' ').trim();
    if (first.length <= maxChars) return first;
    return `${first.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** 将历史/外部传入的节点状态归一为 5 态（idle/running/waiting/error/done）。 */
function normalizeNodeStatus(rawStatus, { hasPending = false } = {}) {
    const clean = typeof rawStatus === 'string' ? rawStatus.trim() : '';
    if (NODE_STATUSES.has(clean)) return clean;
    if (clean === 'queued') return 'running';
    if (clean === 'waiting_user') return 'waiting';
    if (clean === 'waiting_reply') return hasPending ? 'waiting' : 'idle';
    if (clean === 'paused' || clean === 'stopped' || clean === 'blocked') return 'idle';
    return 'idle';
}

/** 判断节点是否存在待用户处理的收件箱条目或分工提案。 */
function hasPendingUserAction(work, nodeId) {
    if (!work || !nodeId) return false;
    const hasPendingInbox = Array.isArray(work.inbox)
        && work.inbox.some((item) => item && item.nodeId === nodeId && item.status === 'pending');
    if (hasPendingInbox) return true;
    const hasPendingProposal = Array.isArray(work.proposals)
        && work.proposals.some((p) => p && p.sourceNodeId === nodeId && p.status === 'pending');
    return hasPendingProposal;
}
const EXTERNAL_ADAPTERS = new Set(['agy', 'minimax-code', 'codex', 'claude-code']);
const EXTERNAL_ADAPTER_ALIASES = Object.freeze({
    agy: 'agy',
    mcode: 'minimax-code',
    'minimax-code': 'minimax-code',
    minimax: 'minimax-code',
    codex: 'codex',
    claude: 'claude-code',
    'claude-code': 'claude-code',
});

function formatExternalAgentDisplayName(adapter = 'agy') {
    const clean = EXTERNAL_ADAPTER_ALIASES[String(adapter || '').trim().toLowerCase()] || 'agy';
    if (clean === 'minimax-code') return 'MiniMax Code (外部执行器)';
    if (clean === 'codex') return 'Codex (外部执行器)';
    if (clean === 'claude-code') return 'Claude Code (外部执行器)';
    return 'AGY (外部执行器)';
}

function normalizeFlowlockConfig(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const hb = Number.parseInt(src.heartbeatSeconds, 10);
    return {
        enabled: Boolean(src.enabled),
        heartbeatSeconds: Number.isFinite(hb) ? Math.max(2, Math.min(3600, hb)) : 10,
        prompt: typeof src.prompt === 'string' ? src.prompt.trim().slice(0, 1000) : '',
    };
}

function normalizeExternalConfig(raw, defaultAdapter = 'agy') {
    const src = raw && typeof raw === 'object' ? raw : {};
    const rawAdapter = typeof src.adapter === 'string' ? src.adapter.trim().toLowerCase() : '';
    const mappedAdapter = EXTERNAL_ADAPTER_ALIASES[rawAdapter] || rawAdapter;
    const adapter = EXTERNAL_ADAPTERS.has(mappedAdapter) ? mappedAdapter : defaultAdapter;
    const rawMode = typeof src.mode === 'string' ? src.mode.trim().toLowerCase() : '';
    const mode = ['analyze', 'patch', 'write'].includes(rawMode) ? rawMode : 'analyze';
    const rawEffort = typeof src.effort === 'string' ? src.effort.trim().toLowerCase() : '';
    const effort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(rawEffort) ? rawEffort : '';
    return {
        adapter,
        mode,
        model: typeof src.model === 'string' ? src.model.trim() : '',
        effort,
        binPath: typeof src.binPath === 'string' ? src.binPath.trim() : '',
        proxyUrl: typeof src.proxyUrl === 'string' ? src.proxyUrl.trim() : '',
        sessionId: typeof src.sessionId === 'string' ? src.sessionId.trim() : '',
        lastJobId: typeof src.lastJobId === 'string' ? src.lastJobId.trim() : '',
        lastJobStatus: typeof src.lastJobStatus === 'string' ? src.lastJobStatus.trim() : '',
    };
}

function resolveWorkspaceRelativePath(workspacePath, rawPath) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw new TypeError('制品路径不能为空');
    }
    const cleaned = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (path.isAbsolute(rawPath.trim()) || path.win32.isAbsolute(rawPath.trim())) {
        // 允许在当前工作区内传入绝对路径，但先校验它必须严格落在工作区内部
        const absInput = path.resolve(rawPath.trim());
        const absWs = path.resolve(workspacePath);
        const rel = path.relative(absWs, absInput);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new Error('制品路径必须位于当前 VCPChat 工作区内');
        }
        return { relPath: rel.replace(/\\/g, '/'), absPath: absInput };
    }
    const absWs = path.resolve(workspacePath);
    const absTarget = path.resolve(absWs, cleaned);
    const rel = path.relative(absWs, absTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error('制品路径不能越出当前 VCPChat 工作区');
    }
    return { relPath: rel.replace(/\\/g, '/'), absPath: absTarget };
}

async function computeFileDigest(absPath) {
    try {
        const stat = await fs.stat(absPath);
        if (!stat.isFile()) return { fileExists: false, hash: '', fileSize: 0 };
        const buf = await fs.readFile(absPath);
        const hash = crypto.createHash('sha256').update(buf).digest('hex');
        return { fileExists: true, hash, fileSize: stat.size };
    } catch {
        return { fileExists: false, hash: '', fileSize: 0 };
    }
}

function normalizeDescriptionAttachments(raw) {
    if (!Array.isArray(raw)) return [];
    const list = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const src = typeof item.src === 'string'
            ? item.src.trim()
            : (typeof item.localPath === 'string' ? item.localPath.trim() : '');
        const name = typeof item.name === 'string'
            ? item.name.trim()
            : (typeof item.originalName === 'string' ? item.originalName.trim() : '');
        if (!src && !name) continue;
        const normalized = {
            type: typeof item.type === 'string' && item.type.trim() ? item.type.trim() : 'application/octet-stream',
            src,
            name: name || '未命名附件',
            size: Number.isFinite(Number(item.size)) ? Math.max(0, Number(item.size)) : 0,
        };
        if (item.isLiveReference === true) normalized.isLiveReference = true;
        if (typeof item._clientEditUid === 'string' && item._clientEditUid.trim()) {
            normalized._clientEditUid = item._clientEditUid.trim();
        }
        if (item._fileManagerData && typeof item._fileManagerData === 'object') {
            normalized._fileManagerData = { ...item._fileManagerData };
        }
        list.push(normalized);
    }
    return list;
}

function makeRootNode(raw, now) {
    const ct = raw.controlTopic;
    return {
        id: 'node_root',
        code: 'N0',
        role: 'root',
        kind: 'plan',
        nodeType: 'internal',
        executor: 'vcp',
        external: null,
        name: raw.name || '总控入口',
        description: raw.goal || '总控入口节点：统筹目标、拆解分工与汇总回执',
        descriptionAttachments: normalizeDescriptionAttachments(raw.descriptionAttachments),
        parentId: null,
        order: 0,
        agentId: ct.agentId,
        agentName: ct.agentName || ct.agentId,
        model: typeof ct.model === 'string' ? ct.model : '',
        topicId: ct.topicId,
        topicTitle: ct.title || `[蓝图总控] ${raw.name || ''}`,
        status: 'idle',
        forgeProjectId: null,
        worktreePath: null,
        isolation: normalizeIsolationConfig({ mode: 'auto', status: 'none' }),
        masterId: typeof raw.rootMasterId === 'string' ? raw.rootMasterId.trim() : '',
        skillIds: Array.isArray(raw.rootSkillIds)
            ? [...new Set(raw.rootSkillIds.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()))]
            : [],
        inputArtifactIds: [],
        createdAt: raw.createdAt || now,
        updatedAt: raw.updatedAt || now,
    };
}

function normalizeWorkState(raw, resolvedWorkspacePath) {
    if (!raw || typeof raw !== 'object' || raw.schemaVersion !== SCHEMA_VERSION) {
        throw new Error('无效的蓝图工作状态文件（schemaVersion 不受支持）');
    }
    if (typeof raw.id !== 'string' || !WORK_ID_PATTERN.test(raw.id) || typeof raw.name !== 'string' || !raw.name.trim()) {
        throw new Error('无效的蓝图工作状态文件（缺少有效 id 或 name）');
    }
    const ws = raw.workspace && typeof raw.workspace === 'object' ? raw.workspace : {};
    const now = Date.now();
    let nodes = Array.isArray(raw.nodes) ? raw.nodes.filter((n) => n && typeof n === 'object').map((n) => ({ ...n })) : [];

    // 兼容升级：确保存在 N0 入口总控节点（绑定 controlTopic），并将历史无父节点自动挂到 N0 下
    const ct = raw.controlTopic;
    let rootNode = nodes.find((n) => n.role === 'root' || n.id === 'node_root' || (ct?.topicId && n.topicId === ct.topicId));
    if (!rootNode && ct?.agentId && ct?.topicId) {
        rootNode = makeRootNode(raw, now);
        nodes.unshift(rootNode);
    } else if (rootNode) {
        rootNode.role = 'root';
        rootNode.kind = rootNode.kind || 'plan';
        rootNode.code = rootNode.code || 'N0';
        rootNode.parentId = null;
        if (ct?.agentId && ct?.topicId) {
            rootNode.agentId = ct.agentId;
            rootNode.agentName = ct.agentName || rootNode.agentName || ct.agentId;
            rootNode.topicId = ct.topicId;
        }
    }

    let maxSeq = 0;
    for (const node of nodes) {
        if (typeof node.code === 'string' && /^N(\d+)$/.test(node.code)) {
            maxSeq = Math.max(maxSeq, Number(node.code.slice(1)));
        }
    }
    let nextSeq = Number.isInteger(raw.nextNodeSeq) && raw.nextNodeSeq > maxSeq ? raw.nextNodeSeq : maxSeq + 1;
    for (const node of nodes) {
        if (!node.code) {
            if (node.role === 'root') {
                node.code = 'N0';
            } else {
                node.code = `N${nextSeq++}`;
            }
        }
        if (rootNode && node.id !== rootNode.id && !node.parentId) {
            node.parentId = rootNode.id;
        }
        node.inputArtifactIds = Array.isArray(node.inputArtifactIds)
            ? [...new Set(node.inputArtifactIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
            : [];
        const isExternal = node.role !== 'root' && (
            node.nodeType === 'external'
            || node.kind === 'external'
            || Boolean(node.external && typeof node.external === 'object')
        );
        node.nodeType = isExternal ? 'external' : 'internal';
        if (!node.kind) {
            node.kind = isExternal ? 'external' : (node.role === 'root' ? 'plan' : 'internal');
        }
        node.external = isExternal ? normalizeExternalConfig(node.external) : null;
        node.executor = isExternal ? node.external.adapter : 'vcp';
        node.status = typeof node.status === 'string' && node.status.trim() ? node.status.trim() : 'idle';
        node.completionSummary = typeof node.completionSummary === 'string' ? node.completionSummary.trim() : '';
        node.briefSummary = typeof node.briefSummary === 'string' ? node.briefSummary.trim().slice(0, 120) : '';
        node.pinColor = NODE_PIN_COLORS.has(node.pinColor) ? node.pinColor : '';
        node.completedAt = Number.isFinite(node.completedAt) ? node.completedAt : null;
        node.isolation = normalizeIsolationConfig(node.isolation);
        node.flowlock = isExternal ? normalizeFlowlockConfig({ enabled: false }) : normalizeFlowlockConfig(node.flowlock);
        node.masterId = typeof node.masterId === 'string' ? node.masterId.trim() : '';
        node.activeTacticId = typeof node.activeTacticId === 'string' ? node.activeTacticId.trim() : '';
        node.frameworkOverrides = Array.isArray(node.frameworkOverrides) ? node.frameworkOverrides : [];
        node.topicVersions = Array.isArray(node.topicVersions) && node.topicVersions.length > 0
            ? node.topicVersions
                .filter((v) => v && typeof v === 'object' && typeof v.topicId === 'string' && v.topicId.trim())
                .map((v, idx) => ({
                    version: Number.isInteger(v.version) && v.version > 0 ? v.version : idx + 1,
                    topicId: v.topicId.trim(),
                    label: typeof v.label === 'string' && v.label.trim() ? v.label.trim() : `v${idx + 1}`,
                    createdAt: Number.isFinite(v.createdAt) ? v.createdAt : (node.createdAt || now),
                }))
            : (node.topicId
                ? [{ version: 1, topicId: node.topicId, label: 'v1', createdAt: node.createdAt || now }]
                : []);
        node.skillIds = Array.isArray(node.skillIds)
            ? [...new Set(node.skillIds.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()))]
            : [];
        node.descriptionAttachments = normalizeDescriptionAttachments(node.descriptionAttachments);
    }

    const rawArtifacts = Array.isArray(raw.artifacts) ? raw.artifacts.filter((a) => a && typeof a === 'object') : [];
    const artifactIdSet = new Set();
    const artifacts = [];
    for (const art of rawArtifacts) {
        if (typeof art.id !== 'string' || !art.id.trim()) continue;
        const id = art.id.trim();
        if (artifactIdSet.has(id)) continue;
        artifactIdSet.add(id);
        artifacts.push({
            id,
            kind: typeof art.kind === 'string' && art.kind.trim() ? art.kind.trim() : 'spec',
            name: typeof art.name === 'string' && art.name.trim() ? art.name.trim() : id,
            path: typeof art.path === 'string' ? art.path.trim().replace(/\\/g, '/') : '',
            summary: typeof art.summary === 'string' ? art.summary.trim() : '',
            version: Number.isInteger(art.version) && art.version > 0 ? art.version : 1,
            hash: typeof art.hash === 'string' ? art.hash : '',
            fileExists: Boolean(art.fileExists),
            fileSize: Number.isFinite(art.fileSize) ? art.fileSize : 0,
            ownerNodeId: typeof art.ownerNodeId === 'string' ? art.ownerNodeId : null,
            consumerNodeIds: [],
            requiresApproval: typeof art.requiresApproval === 'boolean'
                ? art.requiresApproval
                : CRITICAL_ARTIFACT_KINDS.has(typeof art.kind === 'string' ? art.kind.trim() : 'spec'),
            status: ARTIFACT_STATUSES.has(art.status) ? art.status : 'draft',
            staleSourceIds: [],
            _rawStaleSourceIds: Array.isArray(art.staleSourceIds) ? art.staleSourceIds : [],
            createdAt: Number.isFinite(art.createdAt) ? art.createdAt : now,
            updatedAt: Number.isFinite(art.updatedAt) ? art.updatedAt : now,
        });
    }
    for (const art of artifacts) {
        art.staleSourceIds = [...new Set(
            art._rawStaleSourceIds.filter((id) => typeof id === 'string' && artifactIdSet.has(id.trim()) && id.trim() !== art.id).map((id) => id.trim())
        )];
        delete art._rawStaleSourceIds;
    }
    const artifactMapById = new Map(artifacts.map((a) => [a.id, a]));
    const nodeMapById = new Map(nodes.map((n) => [n.id, n]));
    for (const node of nodes) {
        node.inputArtifactIds = node.inputArtifactIds.filter((id) => artifactIdSet.has(id));
        node.inputArtifactIds = node.inputArtifactIds.filter((artId) => {
            const targetArt = artifactMapById.get(artId);
            return targetArt && targetArt.ownerNodeId !== node.id;
        });
        const rawVersions = node.inputArtifactVersions && typeof node.inputArtifactVersions === 'object'
            ? node.inputArtifactVersions
            : {};
        const cleanVersions = {};
        for (const artId of node.inputArtifactIds) {
            const targetArt = artifactMapById.get(artId);
            if (!targetArt) continue;
            if (!targetArt.consumerNodeIds.includes(node.id)) {
                targetArt.consumerNodeIds.push(node.id);
            }
            const ver = rawVersions[artId];
            cleanVersions[artId] = Number.isInteger(ver) && ver > 0 ? ver : (targetArt.version || 1);
        }
        node.inputArtifactVersions = cleanVersions;
        const rawReasons = Array.isArray(node.staleReasons) ? node.staleReasons : [];
        node.staleReasons = rawReasons
            .filter((r) => r && typeof r === 'object' && typeof r.artifactId === 'string' && artifactIdSet.has(r.artifactId))
            .map((r) => ({
                artifactId: r.artifactId,
                artifactName: typeof r.artifactName === 'string' && r.artifactName ? r.artifactName : (artifactMapById.get(r.artifactId)?.name || r.artifactId),
                path: typeof r.path === 'string' ? r.path : (artifactMapById.get(r.artifactId)?.path || ''),
                fromVersion: Number.isInteger(r.fromVersion) && r.fromVersion > 0 ? r.fromVersion : 1,
                toVersion: Number.isInteger(r.toVersion) && r.toVersion > 0 ? r.toVersion : (artifactMapById.get(r.artifactId)?.version || 1),
                ownerNodeId: typeof r.ownerNodeId === 'string' && nodeMapById.has(r.ownerNodeId) ? r.ownerNodeId : (artifactMapById.get(r.artifactId)?.ownerNodeId || null),
                viaArtifactId: typeof r.viaArtifactId === 'string' && artifactIdSet.has(r.viaArtifactId) ? r.viaArtifactId : r.artifactId,
                viaNodeId: typeof r.viaNodeId === 'string' && nodeMapById.has(r.viaNodeId) ? r.viaNodeId : null,
                direct: r.direct !== false,
                detectedAt: Number.isFinite(r.detectedAt) ? r.detectedAt : now,
            }));
    }

    const rawNotes = Array.isArray(raw.notes) ? raw.notes.filter((n) => n && typeof n === 'object') : [];
    const nodeIdSet = new Set(nodes.map((n) => n.id));
    const notes = rawNotes
        .filter((n) => typeof n.id === 'string' && n.id.trim() && nodeIdSet.has(n.fromNodeId) && nodeIdSet.has(n.toNodeId))
        .map((n) => ({
            id: n.id.trim(),
            fromNodeId: n.fromNodeId,
            toNodeId: n.toNodeId,
            content: typeof n.content === 'string' ? n.content.slice(0, NOTE_MAX_CHARS) : '',
            wantReply: n.wantReply !== false,
            wakeSender: Boolean(n.wakeSender),
            status: NOTE_STATUSES.has(n.status) ? n.status : (n.wantReply !== false ? 'awaiting_reply' : 'sent'),
            dispatchMessageId: typeof n.dispatchMessageId === 'string' ? n.dispatchMessageId : '',
            replyContent: typeof n.replyContent === 'string' ? n.replyContent : '',
            replyMessageId: typeof n.replyMessageId === 'string' ? n.replyMessageId : '',
            error: typeof n.error === 'string' ? n.error : '',
            createdAt: Number.isFinite(n.createdAt) ? n.createdAt : now,
            updatedAt: Number.isFinite(n.updatedAt) ? n.updatedAt : now,
            repliedAt: Number.isFinite(n.repliedAt) ? n.repliedAt : null,
        }));

    const rawInbox = Array.isArray(raw.inbox) ? raw.inbox.filter((item) => item && typeof item === 'object') : [];
    const inbox = rawInbox
        .filter((item) => typeof item.id === 'string' && item.id.trim() && nodeIdSet.has(item.nodeId))
        .map((item) => ({
            id: item.id.trim(),
            kind: INBOX_KINDS.has(item.kind) ? item.kind : 'question',
            nodeId: item.nodeId,
            artifactId: typeof item.artifactId === 'string' && artifactIdSet.has(item.artifactId) ? item.artifactId : null,
            title: typeof item.title === 'string' ? item.title.trim() : '待处理事项',
            prompt: typeof item.prompt === 'string' ? item.prompt.trim() : '',
            options: Array.isArray(item.options)
                ? item.options.filter((opt) => typeof opt === 'string' && opt.trim()).map((opt) => opt.trim()).slice(0, 8)
                : [],
            status: INBOX_STATUSES.has(item.status) ? item.status : 'pending',
            replyText: typeof item.replyText === 'string' ? item.replyText : '',
            createdAt: Number.isFinite(item.createdAt) ? item.createdAt : now,
            updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : now,
            resolvedAt: Number.isFinite(item.resolvedAt) ? item.resolvedAt : null,
        }));

    const rawProposals = Array.isArray(raw.proposals) ? raw.proposals.filter((p) => p && typeof p === 'object') : [];
    const proposals = rawProposals
        .filter((p) => typeof p.id === 'string' && p.id.trim() && nodeIdSet.has(p.sourceNodeId))
        .map((p) => ({
            id: p.id.trim(),
            sourceNodeId: p.sourceNodeId,
            sourceMessageId: typeof p.sourceMessageId === 'string' ? p.sourceMessageId : '',
            title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : '节点分工方案',
            summary: typeof p.summary === 'string' ? p.summary.trim() : '',
            status: PROPOSAL_STATUSES.has(p.status) ? p.status : 'pending',
            items: (Array.isArray(p.items) ? p.items : [])
                .filter((it) => it && typeof it === 'object' && typeof it.name === 'string' && it.name.trim())
                .map((it, idx) => ({
                    key: typeof it.key === 'string' && it.key.trim() ? it.key.trim() : `item_${idx + 1}`,
                    parentRef: typeof it.parentRef === 'string' ? it.parentRef.trim() : '',
                    name: it.name.trim(),
                    description: typeof it.description === 'string' ? it.description.trim() : '',
                    agentId: typeof it.agentId === 'string' ? it.agentId.trim() : '',
                    agentName: typeof it.agentName === 'string' ? it.agentName.trim() : '',
                    model: typeof it.model === 'string' ? it.model.trim() : '',
                    inputArtifactIds: Array.isArray(it.inputArtifactIds)
                        ? it.inputArtifactIds.filter((id) => typeof id === 'string' && artifactIdSet.has(id))
                        : [],
                    createdNodeId: typeof it.createdNodeId === 'string' && nodeIdSet.has(it.createdNodeId) ? it.createdNodeId : null,
                })),
            createdNodeIds: Array.isArray(p.createdNodeIds) ? p.createdNodeIds.filter((id) => nodeIdSet.has(id)) : [],
            createdAt: Number.isFinite(p.createdAt) ? p.createdAt : now,
            updatedAt: Number.isFinite(p.updatedAt) ? p.updatedAt : now,
            appliedAt: Number.isFinite(p.appliedAt) ? p.appliedAt : null,
        }));

    for (const node of nodes) {
        const hasPending = inbox.some((item) => item.nodeId === node.id && item.status === 'pending')
            || proposals.some((p) => p.sourceNodeId === node.id && p.status === 'pending');
        node.status = normalizeNodeStatus(node.status, { hasPending });
    }

    return {
        ...raw,
        workspace: {
            id: typeof ws.id === 'string' ? ws.id : '',
            alias: typeof ws.alias === 'string' && ws.alias.trim()
                ? ws.alias.trim()
                : path.basename(resolvedWorkspacePath),
            path: resolvedWorkspacePath,
        },
        goal: typeof raw.goal === 'string' ? raw.goal : '',
        forgeProjectIds: Array.isArray(raw.forgeProjectIds) ? raw.forgeProjectIds : [],
        nextNodeSeq: Math.max(nextSeq, nodes.length),
        settings: {
            maxConcurrentNodes: 3,
            keepExternalAliveOnExit: false,
            canvasDirection: 'vertical',
            autoInboxOnTurnEnd: false,
            selectorModel: '',
            autoStopMinutes: 0,
            ...(raw.settings && typeof raw.settings === 'object' ? raw.settings : {}),
            keepExternalAliveOnExit: Boolean(raw.settings?.keepExternalAliveOnExit),
            canvasDirection: CANVAS_DIRECTIONS.has(raw.settings?.canvasDirection) ? raw.settings.canvasDirection : 'vertical',
            autoInboxOnTurnEnd: Boolean(raw.settings?.autoInboxOnTurnEnd),
            selectorModel: typeof raw.settings?.selectorModel === 'string' ? raw.settings.selectorModel.trim() : '',
            autoStopMinutes: Number.isFinite(Number(raw.settings?.autoStopMinutes)) && Number(raw.settings?.autoStopMinutes) > 0
                ? Number(raw.settings.autoStopMinutes)
                : 0,
        },
        nodes,
        artifacts,
        notes,
        inbox,
        proposals,
    };
}

async function readWorkState(workspacePath, workId) {
    const resolved = await assertExistingDirectory(workspacePath);
    const statePath = getWorkStateFilePath(resolved, workId);
    const pendingWrite = fileWriteQueues.get(path.resolve(statePath));
    if (pendingWrite) {
        await pendingWrite.catch(() => {});
    }
    if (!await fs.pathExists(statePath)) {
        throw new Error(`未找到该蓝图工作状态文件: ${statePath}`);
    }
    const raw = await fs.readJson(statePath);
    return normalizeWorkState(raw, resolved);
}

async function writeWorkState(workspacePath, workId, state) {
    const resolved = await assertExistingDirectory(workspacePath);
    const next = normalizeWorkState({
        ...state,
        id: workId,
        schemaVersion: SCHEMA_VERSION,
        updatedAt: Date.now(),
    }, resolved);
    await atomicWriteJson(getWorkStateFilePath(resolved, workId), next);
    return next;
}

/** 列出指定 VCPChat 工作区下的全部蓝图工作（按最近更新时间倒序）。 */
async function listWorksInWorkspace(workspacePath) {
    const resolved = await assertExistingDirectory(workspacePath);
    const root = getWorksRootDir(resolved);
    if (!await fs.pathExists(root)) return [];
    const entries = await fs.readdir(root, { withFileTypes: true });
    const loaded = await Promise.all(
        entries
            .filter((entry) => entry.isDirectory() && WORK_ID_PATTERN.test(entry.name))
            .map(async (entry) => {
                const statePath = getWorkStateFilePath(resolved, entry.name);
                if (!await fs.pathExists(statePath)) return null;
                try {
                    const state = normalizeWorkState(await fs.readJson(statePath), resolved);
                    return {
                        id: state.id,
                        name: state.name,
                        goal: state.goal,
                        workspaceId: state.workspace.id,
                        workspaceAlias: state.workspace.alias,
                        workspacePath: state.workspace.path,
                        controlAgentId: state.controlTopic?.agentId || null,
                        controlAgentName: state.controlTopic?.agentName || null,
                        controlTopicId: state.controlTopic?.topicId || null,
                        nodeCount: state.nodes.length,
                        createdAt: state.createdAt,
                        updatedAt: state.updatedAt,
                    };
                } catch {
                    // 跳过损坏条目，不影响其他工作列出
                    return null;
                }
            })
    );
    const works = loaded.filter(Boolean);
    works.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return works;
}

async function recordRecentWork(appDataRoot, state) {
    if (!appDataRoot || !state?.workspace?.path || !state?.id) return;
    const recentPath = getRecentFilePath(appDataRoot);
    let list = [];
    try {
        if (await fs.pathExists(recentPath)) {
            const loaded = await fs.readJson(recentPath);
            if (Array.isArray(loaded)) list = loaded;
        }
    } catch {
        list = [];
    }
    const resolvedWs = path.resolve(state.workspace.path);
    const filtered = list.filter((item) => {
        if (!item) return false;
        return !(path.resolve(String(item.workspacePath || '')) === resolvedWs && item.id === state.id);
    });
    filtered.unshift({
        id: state.id,
        name: state.name,
        workspaceId: state.workspace.id,
        workspaceAlias: state.workspace.alias,
        workspacePath: resolvedWs,
        controlAgentId: state.controlTopic?.agentId || null,
        controlAgentName: state.controlTopic?.agentName || null,
        controlTopicId: state.controlTopic?.topicId || null,
        updatedAt: state.updatedAt || Date.now(),
    });
    await atomicWriteJson(recentPath, filtered.slice(0, RECENT_MAX));
}

async function listRecentWorks(appDataRoot) {
    if (!appDataRoot) return [];
    const recentPath = getRecentFilePath(appDataRoot);
    if (!await fs.pathExists(recentPath)) return [];
    let loaded;
    try {
        loaded = await fs.readJson(recentPath);
    } catch {
        return [];
    }
    if (!Array.isArray(loaded)) return [];
    const validItems = loaded.filter((item) => (
        item && typeof item.workspacePath === 'string' && item.workspacePath.trim()
        && typeof item.id === 'string' && WORK_ID_PATTERN.test(item.id)
    ));
    return Promise.all(
        validItems.map(async (item) => ({
            ...item,
            exists: await fs.pathExists(getWorkStateFilePath(item.workspacePath, item.id)),
        }))
    );
}

const WORKSPACE_SCAN_IGNORE_DIRS = new Set([
    '.git',
    '.blueprint',
    '.projectforge',
    '.venv',
    'venv',
    'node_modules',
    '__pycache__',
    '.next',
    'dist',
    'build',
    'target',
    'coverage',
    '.cache',
]);

const WORKSPACE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.avif', '.ico']);
const WORKSPACE_VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v']);
const WORKSPACE_AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a']);
const WORKSPACE_WEB_EXTS = new Set(['.html', '.htm']);
const WORKSPACE_PDF_EXTS = new Set(['.pdf']);
const WORKSPACE_TEXT_EXTS = new Set([
    '.md', '.markdown', '.txt', '.log', '.csv', '.tsv',
    '.json', '.json5', '.jsonc', '.yaml', '.yml', '.toml', '.xml', '.ini', '.env', '.cfg', '.conf',
    '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.scss', '.less', '.vue', '.svelte',
    '.py', '.rs', '.go', '.java', '.kt', '.cs', '.c', '.cc', '.cpp', '.h', '.hpp',
    '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd', '.sql', '.glsl', '.wgsl', '.shader',
]);

function classifyWorkspaceFile(filePath) {
    const ext = path.extname(String(filePath || '')).toLowerCase();
    const extLabel = ext ? ext.slice(1).toUpperCase() : 'FILE';
    if (WORKSPACE_IMAGE_EXTS.has(ext)) {
        return { ext, extLabel, category: 'image', isText: false, isImage: true };
    }
    if (WORKSPACE_VIDEO_EXTS.has(ext)) {
        return { ext, extLabel, category: 'video', isText: false, isImage: false };
    }
    if (WORKSPACE_AUDIO_EXTS.has(ext)) {
        return { ext, extLabel, category: 'audio', isText: false, isImage: false };
    }
    if (WORKSPACE_WEB_EXTS.has(ext)) {
        return { ext, extLabel, category: 'web', isText: true, isImage: false };
    }
    if (WORKSPACE_PDF_EXTS.has(ext)) {
        return { ext, extLabel, category: 'pdf', isText: false, isImage: false };
    }
    if (WORKSPACE_TEXT_EXTS.has(ext)) {
        return { ext, extLabel, category: 'doc', isText: true, isImage: false };
    }
    return { ext, extLabel, category: 'other', isText: false, isImage: false };
}

async function readHeadUtf8Snippet(absPath, maxBytes = 1400, maxLines = 8, maxChars = 320) {
    let fh;
    try {
        fh = await fs.open(absPath, 'r');
        const buf = Buffer.allocUnsafe(maxBytes);
        const { bytesRead } = await fs.read(fh, buf, 0, maxBytes, 0);
        if (!bytesRead) return '';
        const slice = buf.subarray(0, bytesRead);
        if (slice.includes(0)) return ''; // 跳过含 NUL 字节的二进制文件
        const raw = slice.toString('utf8').replace(/\r\n/g, '\n').trim();
        if (!raw) return '';
        const lines = raw.split('\n').slice(0, maxLines).join('\n');
        return lines.length > maxChars ? `${lines.slice(0, maxChars).trimEnd()}…` : lines;
    } catch {
        return '';
    } finally {
        if (fh !== undefined) await fs.close(fh).catch(() => {});
    }
}

/** 安全扫描当前工作区文件列表并附带卡片级轻量预览摘要。 */
async function listWorkspaceFiles({ workspacePath, maxFiles = 400, maxDepth = 6 } = {}) {
    const resolvedWs = await assertExistingDirectory(workspacePath);
    const results = [];
    let truncated = false;

    async function walk(absDir, relPrefix, depth) {
        if (depth > maxDepth || results.length >= maxFiles) {
            if (results.length >= maxFiles) truncated = true;
            return;
        }
        let entries;
        try {
            entries = await fs.readdir(absDir, { withFileTypes: true });
        } catch {
            return;
        }
        const subDirs = [];
        const fileEntries = [];
        for (const entry of entries) {
            if (!entry || entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) {
                if (WORKSPACE_SCAN_IGNORE_DIRS.has(entry.name)) continue;
                subDirs.push(entry.name);
            } else if (entry.isFile()) {
                if (entry.name === '.DS_Store' || entry.name === 'Thumbs.db') continue;
                fileEntries.push(entry.name);
            }
        }
        await Promise.all(fileEntries.map(async (name) => {
            if (results.length >= maxFiles) {
                truncated = true;
                return;
            }
            const absPath = path.join(absDir, name);
            const relPath = relPrefix ? `${relPrefix}/${name}` : name;
            let stat;
            try {
                stat = await fs.stat(absPath);
                if (!stat.isFile()) return;
            } catch {
                return;
            }
            const meta = classifyWorkspaceFile(name);
            const textPreview = (meta.isText && stat.size > 0 && stat.size <= 512 * 1024)
                ? await readHeadUtf8Snippet(absPath)
                : '';
            results.push({
                relPath,
                name,
                dir: relPrefix,
                ext: meta.extLabel,
                category: meta.category,
                isText: meta.isText,
                isImage: meta.isImage,
                size: stat.size,
                mtimeMs: stat.mtimeMs,
                fileUrl: buildCacheBustedFileUrl(absPath, stat),
                textPreview,
            });
        }));
        for (const dirName of subDirs) {
            if (results.length >= maxFiles) {
                truncated = true;
                break;
            }
            const nextRel = relPrefix ? `${relPrefix}/${dirName}` : dirName;
            await walk(path.join(absDir, dirName), nextRel, depth + 1);
        }
    }

    await walk(resolvedWs, '', 0);
    results.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
    const trimmed = results.slice(0, maxFiles);
    return {
        workspacePath: resolvedWs,
        files: trimmed,
        truncated: truncated || results.length > maxFiles,
    };
}

function buildCacheBustedFileUrl(absPath, stat) {
    const base = pathToFileURL(absPath).href;
    if (!stat) return base;
    const ver = `${Math.trunc(stat.mtimeMs || 0)}-${Number(stat.size || 0)}`;
    return `${base}?v=${ver}`;
}

/** 安全读取工作区内单个文件用于右侧可视化预览窗。 */
async function readWorkspaceFilePreview({ workspacePath, relPath, maxBytes = 256 * 1024 } = {}) {
    const resolvedWs = await assertExistingDirectory(workspacePath);
    const resolved = resolveWorkspaceRelativePath(resolvedWs, relPath);
    let stat;
    try {
        stat = await fs.stat(resolved.absPath);
    } catch {
        throw new Error(`工作区文件不存在：${resolved.relPath}`);
    }
    if (!stat.isFile()) {
        throw new Error(`目标不是文件：${resolved.relPath}`);
    }
    const meta = classifyWorkspaceFile(resolved.relPath);
    let textContent = '';
    let truncated = false;
    if (meta.isText && stat.size > 0) {
        const readCap = Math.min(stat.size, maxBytes);
        truncated = stat.size > maxBytes;
        let fh;
        try {
            fh = await fs.open(resolved.absPath, 'r');
            const buf = Buffer.allocUnsafe(readCap);
            const { bytesRead } = await fs.read(fh, buf, 0, readCap, 0);
            textContent = buf.subarray(0, bytesRead).toString('utf8');
        } finally {
            if (fh !== undefined) await fs.close(fh).catch(() => {});
        }
    }
    return {
        relPath: resolved.relPath,
        name: path.basename(resolved.relPath),
        dir: path.posix.dirname(resolved.relPath) === '.' ? '' : path.posix.dirname(resolved.relPath),
        ext: meta.extLabel,
        category: meta.category,
        isText: meta.isText,
        isImage: meta.isImage,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        fileUrl: buildCacheBustedFileUrl(resolved.absPath, stat),
        truncated,
        textContent,
    };
}

/**
 * 在指定 VCPChat 工作区下新建一次蓝图工作，并为选定的总控 Agent 创建控制话题。
 * 同一工作区可多次新建，互不覆盖。
 */
async function createWork({
    workspace,
    name,
    goal = '',
    controllerAgentId,
    controllerAgentName = '',
    autoWake = false,
    rootMasterId = '',
    rootSkillIds = [],
    createTopic,
    appDataRoot = null,
} = {}) {
    if (!workspace || typeof workspace !== 'object') {
        throw new TypeError('必须选择一个已启用的 VCPChat 工作区');
    }
    const resolvedWs = await assertExistingDirectory(workspace.path, '工作区目录');
    const workName = typeof name === 'string' && name.trim() ? name.trim() : '';
    if (!workName) {
        throw new TypeError('请填写本次蓝图工作的名称');
    }
    if (typeof controllerAgentId !== 'string' || !controllerAgentId.trim()) {
        throw new TypeError('必须选择一个总控 Agent 以创建控制话题');
    }
    if (typeof createTopic !== 'function') {
        throw new Error('宿主 createTopic 能力未就绪');
    }

    const workId = `work_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    const wsAlias = typeof workspace.alias === 'string' && workspace.alias.trim()
        ? workspace.alias.trim()
        : path.basename(resolvedWs);
    const topicTitle = `[蓝图:${wsAlias}] ${workName}`;

    const created = await createTopic({
        agentId: controllerAgentId.trim(),
        topicName: topicTitle,
        creatorSource: 'feature:Blueprint',
    });
    if (!created?.success || !created.scope?.topicId) {
        throw new Error('创建控制话题失败');
    }

    const now = Date.now();
    const state = {
        schemaVersion: SCHEMA_VERSION,
        id: workId,
        name: workName,
        goal: typeof goal === 'string' ? goal.trim() : '',
        rootMasterId: typeof rootMasterId === 'string' ? rootMasterId.trim() : '',
        rootSkillIds: Array.isArray(rootSkillIds) ? rootSkillIds : [],
        workspace: {
            id: typeof workspace.id === 'string' ? workspace.id : '',
            alias: wsAlias,
            path: resolvedWs,
        },
        forgeProjectIds: [],
        createdAt: now,
        updatedAt: now,
        controlTopic: {
            agentId: created.scope.itemId,
            agentName: typeof controllerAgentName === 'string' && controllerAgentName.trim()
                ? controllerAgentName.trim()
                : created.scope.itemId,
            topicId: created.scope.topicId,
            title: created.topic?.name || topicTitle,
            autoWake: Boolean(autoWake),
        },
        settings: {
            maxConcurrentNodes: 3,
        },
        nodes: [],
        artifacts: [],
        notes: [],
        inbox: [],
    };

    const saved = await writeWorkState(resolvedWs, workId, state);
    await recordRecentWork(appDataRoot, saved);
    return saved;
}

/** 打开指定工作区中的某一次蓝图工作。 */
async function openWork({ workspacePath, workId, appDataRoot = null } = {}) {
    const state = await readWorkState(workspacePath, workId);
    await recordRecentWork(appDataRoot, state);
    return state;
}

/** 更新某次蓝图工作的控制话题设置（开关 autoWake 或重绑总控 Agent / 控制话题）。 */
async function updateControlTopic({
    workspacePath,
    workId,
    controllerAgentId = null,
    controllerAgentName = '',
    topicId = null,
    title = null,
    autoWake = undefined,
    createTopic = null,
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    let nextControl = current.controlTopic ? { ...current.controlTopic } : null;

    if (typeof controllerAgentId === 'string' && controllerAgentId.trim()) {
        const nextAgentId = controllerAgentId.trim();
        const nextAgentName = typeof controllerAgentName === 'string' && controllerAgentName.trim()
            ? controllerAgentName.trim()
            : nextAgentId;
        const defaultTitle = `[蓝图:${current.workspace.alias}] ${current.name}`;
        if (typeof topicId === 'string' && topicId.trim()) {
            nextControl = {
                agentId: nextAgentId,
                agentName: nextAgentName,
                topicId: topicId.trim(),
                title: typeof title === 'string' && title.trim() ? title.trim() : defaultTitle,
                autoWake: autoWake !== undefined ? Boolean(autoWake) : Boolean(nextControl?.autoWake),
            };
        } else {
            if (typeof createTopic !== 'function') {
                throw new Error('宿主 createTopic 能力未就绪');
            }
            const nextTitle = typeof title === 'string' && title.trim() ? title.trim() : defaultTitle;
            const created = await createTopic({
                agentId: nextAgentId,
                topicName: nextTitle,
                creatorSource: 'feature:Blueprint',
            });
            if (!created?.success || !created.scope?.topicId) {
                throw new Error('创建新控制话题失败');
            }
            nextControl = {
                agentId: created.scope.itemId,
                agentName: nextAgentName,
                topicId: created.scope.topicId,
                title: created.topic?.name || nextTitle,
                autoWake: autoWake !== undefined ? Boolean(autoWake) : Boolean(nextControl?.autoWake),
            };
        }
    } else if (autoWake !== undefined) {
        if (!nextControl) {
            throw new Error('当前蓝图工作尚未绑定控制话题');
        }
        nextControl.autoWake = Boolean(autoWake);
    }

    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        controlTopic: nextControl,
    });
    await recordRecentWork(appDataRoot, saved);
    return saved;
}

function extractMessageText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => {
                if (typeof part === 'string') return part;
                if (part && typeof part.text === 'string') return part.text;
                if (part && part.type === 'image_url') return '[图片]';
                return '';
            })
            .filter(Boolean)
            .join('\n');
    }
    return '';
}

async function createWorkerNode({
    workspacePath,
    workId,
    name,
    description = '',
    descriptionAttachments = [],
    nodeType = 'internal',
    externalConfig = null,
    agentId = '',
    agentName = '',
    model = '',
    parentId = null,
    forgeProjectId = null,
    isolationMode = 'auto',
    masterId = '',
    skillIds = [],
    createTopic,
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const nodeName = typeof name === 'string' && name.trim() ? name.trim() : '';
    if (!nodeName) throw new TypeError('请填写节点名称');

    const isExternal = nodeType === 'external';
    const resolvedAgentId = typeof agentId === 'string' && agentId.trim()
        ? agentId.trim()
        : (isExternal && current.controlTopic?.agentId ? current.controlTopic.agentId : '');
    if (!resolvedAgentId) {
        throw new TypeError(isExternal
            ? '缺少可用于挂载外部节点工作记录的话题 Agent'
            : '必须选择一个 Worker Agent');
    }
    if (typeof createTopic !== 'function') {
        throw new Error('宿主 createTopic 能力未就绪');
    }
    const rootNode = current.nodes.find((item) => item && (item.role === 'root' || item.id === 'node_root')) || null;
    const normalizedParentId = typeof parentId === 'string' && parentId.trim()
        ? parentId.trim()
        : (rootNode ? rootNode.id : null);
    if (normalizedParentId && !current.nodes.some((item) => item && item.id === normalizedParentId)) {
        throw new Error(`未找到父节点: ${normalizedParentId}`);
    }

    const normalizedExternal = isExternal ? normalizeExternalConfig(externalConfig) : null;
    const seq = Number.isInteger(current.nextNodeSeq) ? current.nextNodeSeq : current.nodes.length;
    const nodeCode = `N${seq}`;
    const siblingCount = current.nodes.filter((item) => (item.parentId || null) === normalizedParentId).length;
    const tagPrefix = isExternal ? `[${normalizedExternal.adapter.toUpperCase()}] ` : '';
    const topicTitle = `[蓝图:${current.name}] ${nodeCode} ${tagPrefix}${nodeName}`;
    const created = await createTopic({
        agentId: resolvedAgentId,
        topicName: topicTitle,
        creatorSource: 'feature:Blueprint',
    });
    if (!created?.success || !created.scope?.topicId) {
        throw new Error('创建节点独立话题失败');
    }

    const now = Date.now();
    const normalizedForgeId = typeof forgeProjectId === 'string' && forgeProjectId.trim()
        ? forgeProjectId.trim()
        : null;
    const resolvedAgentName = typeof agentName === 'string' && agentName.trim()
        ? agentName.trim()
        : (isExternal ? formatExternalAgentDisplayName(normalizedExternal?.adapter) : created.scope.itemId);
    const resolvedModel = isExternal
        ? (normalizedExternal.model || (typeof model === 'string' ? model.trim() : ''))
        : (typeof model === 'string' ? model.trim() : '');
    if (normalizedExternal && resolvedModel && !normalizedExternal.model) {
        normalizedExternal.model = resolvedModel;
    }

    const node = {
        id: `node_${now}_${crypto.randomUUID().slice(0, 8)}`,
        code: nodeCode,
        role: 'worker',
        name: nodeName,
        description: typeof description === 'string' ? description.trim() : '',
        descriptionAttachments: normalizeDescriptionAttachments(descriptionAttachments),
        kind: isExternal ? 'external' : 'internal',
        nodeType: isExternal ? 'external' : 'internal',
        executor: isExternal ? normalizedExternal.adapter : 'vcp',
        external: normalizedExternal,
        parentId: normalizedParentId,
        order: siblingCount,
        agentId: created.scope.itemId,
        agentName: resolvedAgentName,
        model: resolvedModel,
        topicId: created.scope.topicId,
        topicTitle: created.topic?.name || topicTitle,
        topicVersions: [{ version: 1, topicId: created.scope.topicId, label: 'v1', createdAt: now }],
        status: 'idle',
        forgeProjectId: normalizedForgeId,
        worktreePath: null,
        isolation: normalizeIsolationConfig({ mode: isolationMode, status: 'none' }),
        flowlock: normalizeFlowlockConfig({ enabled: false }),
        masterId: typeof masterId === 'string' ? masterId.trim() : '',
        skillIds: Array.isArray(skillIds)
            ? [...new Set(skillIds.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()))]
            : [],
        inputArtifactIds: [],
        createdAt: now,
        updatedAt: now,
    };

    const nextForgeIds = normalizedForgeId && !current.forgeProjectIds.includes(normalizedForgeId)
        ? [...current.forgeProjectIds, normalizedForgeId]
        : current.forgeProjectIds;

    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        nextNodeSeq: seq + 1,
        forgeProjectIds: nextForgeIds,
        nodes: [...current.nodes, node],
    });
    await recordRecentWork(appDataRoot, saved);
    return { state: saved, node };
}

/**
 * 在当前蓝图工作中创建一个内部节点：绑定选定的 Worker Agent，自动创建独立 VCPChat Topic，并预留 V 工程关联字段。
 */
async function addInternalNode(options = {}) {
    return createWorkerNode({
        ...options,
        nodeType: 'internal',
        externalConfig: null,
    });
}

/**
 * 在当前蓝图工作中创建一个外部节点（如 agy）：绑定独立 Topic 仅作工作记录存储，实际执行交由本地外部执行器。
 */
async function addExternalNode({
    adapter = 'agy',
    mode = 'analyze',
    model = '',
    effort = '',
    binPath = '',
    proxyUrl = '',
    ...rest
} = {}) {
    return createWorkerNode({
        ...rest,
        model,
        nodeType: 'external',
        externalConfig: {
            adapter,
            mode,
            model,
            effort,
            binPath,
            proxyUrl,
        },
    });
}

/**
 * 将工作模板预设树展开写入指定蓝图工作（仅建节点不开工，保留独立 Topic 与大师卡/技能包绑定）。
 */
async function applyTemplateNodes({
    workspacePath,
    workId,
    template = null,
    parentId = null,
    defaultAgentId = '',
    defaultAgentName = '',
    externalAgentId = '',
    createTopic,
    appDataRoot = null,
} = {}) {
    if (!template || typeof template !== 'object') {
        throw new Error('缺少有效的工作模板');
    }
    let latestState = await readWorkState(workspacePath, workId);
    const rootNode = latestState.nodes.find((item) => item && (item.role === 'root' || item.id === 'node_root')) || null;
    if (rootNode) {
        const rootPatch = {};
        if (!rootNode.masterId && template.rootMasterId) {
            rootPatch.masterId = template.rootMasterId;
        }
        if ((!Array.isArray(rootNode.skillIds) || rootNode.skillIds.length === 0)
            && Array.isArray(template.rootSkillIds) && template.rootSkillIds.length > 0) {
            rootPatch.skillIds = template.rootSkillIds;
        }
        if (Object.keys(rootPatch).length > 0) {
            const upd = await updateNodeState({
                workspacePath: latestState.workspace.path,
                workId: latestState.id,
                nodeId: rootNode.id,
                patch: rootPatch,
            });
            latestState = upd.state;
        }
    }

    const fallbackParentId = typeof parentId === 'string' && parentId.trim()
        ? parentId.trim()
        : (rootNode?.id || null);
    const workerAgentId = typeof defaultAgentId === 'string' && defaultAgentId.trim()
        ? defaultAgentId.trim()
        : (latestState.controlTopic?.agentId || '');
    const workerAgentName = typeof defaultAgentName === 'string' && defaultAgentName.trim()
        ? defaultAgentName.trim()
        : (latestState.controlTopic?.agentName || workerAgentId);

    const keyMap = new Map();
    const createdNodes = [];
    const tplNodes = Array.isArray(template.nodes) ? template.nodes : [];
    for (const item of tplNodes) {
        if (!item || !item.name) continue;
        const resolvedParentId = item.parentKey && keyMap.has(item.parentKey)
            ? keyMap.get(item.parentKey)
            : fallbackParentId;
        const isExternal = item.nodeType === 'external';
        const res = await createWorkerNode({
            workspacePath: latestState.workspace.path,
            workId: latestState.id,
            nodeType: isExternal ? 'external' : 'internal',
            name: item.name,
            description: item.description || '',
            externalConfig: isExternal
                ? { adapter: item.adapter || 'agy', mode: item.externalMode || 'analyze' }
                : null,
            agentId: isExternal ? (externalAgentId || workerAgentId) : workerAgentId,
            agentName: isExternal ? formatExternalAgentDisplayName(item.adapter || 'agy') : workerAgentName,
            parentId: resolvedParentId,
            isolationMode: item.isolationMode || 'auto',
            masterId: item.masterId || '',
            skillIds: Array.isArray(item.skillIds) ? item.skillIds : [],
            createTopic,
            appDataRoot,
        });
        latestState = res.state;
        createdNodes.push(res.node);
        if (item.key) {
            keyMap.set(item.key, res.node.id);
        }
    }

    return { state: latestState, createdNodes };
}

/** 只读读取节点对应 VCPChat 话题的对话历史（模块绝不复制或覆盖话题历史）。 */
async function readNodeHistory({
    workspacePath,
    workId,
    nodeId,
    historyQueue,
} = {}) {
    if (!historyQueue?.read) {
        throw new Error('宿主 historyQueue 未就绪');
    }
    const current = await readWorkState(workspacePath, workId);
    const node = current.nodes.find((item) => item && item.id === nodeId);
    if (!node) throw new Error(`未找到节点: ${nodeId}`);
    if (!node.agentId || !node.topicId) {
        throw new Error('该节点尚未绑定有效的 VCPChat 话题');
    }
    const rawHistory = await historyQueue.read({
        itemType: 'agent',
        itemId: node.agentId,
        topicId: node.topicId,
    });
    const messages = (Array.isArray(rawHistory) ? rawHistory : []).map((msg) => {
        if (!msg || typeof msg !== 'object') return null;
        return {
            ...msg,
            id: msg.id || '',
            role: msg.role || 'unknown',
            name: msg.name || '',
            content: extractMessageText(msg.content),
            timestamp: Number.isFinite(msg.timestamp) ? msg.timestamp : 0,
            isThinking: msg.isThinking === true,
            finishReason: msg.finishReason || '',
            ...(Array.isArray(msg.attachments) ? { attachments: msg.attachments } : {}),
            ...(Array.isArray(msg.assistantSegments) ? { assistantSegments: msg.assistantSegments } : {}),
        };
    }).filter(Boolean);
    return {
        nodeId: node.id,
        agentId: node.agentId,
        topicId: node.topicId,
        messages,
    };
}

/** 更新工作内单个节点的状态或运行元数据（如 status、lastError、forgeProjectId）。 */
async function updateNodeState({
    workspacePath,
    workId,
    nodeId,
    patch = {},
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    let updatedNode = null;
    const now = Date.now();
    const nextNodes = current.nodes.map((item) => {
        if (!item || item.id !== nodeId) return item;
        const hasPending = hasPendingUserAction(current, nodeId);
        const rawNextStatus = Object.prototype.hasOwnProperty.call(patch, 'status') ? patch.status : item.status;
        const nextStatus = normalizeNodeStatus(rawNextStatus, { hasPending });
        const nextExternal = Object.prototype.hasOwnProperty.call(patch, 'external')
            ? (patch.external && typeof patch.external === 'object'
                ? normalizeExternalConfig({ ...(item.external || {}), ...patch.external })
                : null)
            : item.external;
        const nextIsolation = Object.prototype.hasOwnProperty.call(patch, 'isolation')
            ? normalizeIsolationConfig({ ...(item.isolation || {}), ...(patch.isolation || {}) })
            : normalizeIsolationConfig(item.isolation);
        const nextMasterId = Object.prototype.hasOwnProperty.call(patch, 'masterId')
            ? (typeof patch.masterId === 'string' ? patch.masterId.trim() : '')
            : (typeof item.masterId === 'string' ? item.masterId.trim() : '');
        const rawSkillList = Object.prototype.hasOwnProperty.call(patch, 'skillIds')
            ? patch.skillIds
            : item.skillIds;
        const nextSkillIds = Array.isArray(rawSkillList)
            ? [...new Set(rawSkillList.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()))]
            : [];
        const nextFlowlock = Object.prototype.hasOwnProperty.call(patch, 'flowlock')
            ? (item.nodeType === 'external'
                ? normalizeFlowlockConfig({ enabled: false })
                : normalizeFlowlockConfig({ ...(item.flowlock || {}), ...(patch.flowlock || {}) }))
            : normalizeFlowlockConfig(item.nodeType === 'external' ? { enabled: false } : item.flowlock);
        const nextDescriptionAttachments = Object.prototype.hasOwnProperty.call(patch, 'descriptionAttachments')
            ? normalizeDescriptionAttachments(patch.descriptionAttachments)
            : normalizeDescriptionAttachments(item.descriptionAttachments);
        updatedNode = {
            ...item,
            ...patch,
            status: nextStatus,
            external: nextExternal,
            isolation: nextIsolation,
            flowlock: nextFlowlock,
            masterId: nextMasterId,
            skillIds: nextSkillIds,
            descriptionAttachments: nextDescriptionAttachments,
            id: item.id,
            updatedAt: now,
        };
        return updatedNode;
    });
    if (!updatedNode) {
        throw new Error(`未找到节点: ${nodeId}`);
    }
    const nextForgeIds = updatedNode.forgeProjectId && !current.forgeProjectIds.includes(updatedNode.forgeProjectId)
        ? [...current.forgeProjectIds, updatedNode.forgeProjectId]
        : current.forgeProjectIds;
    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        forgeProjectIds: nextForgeIds,
        nodes: nextNodes,
    });
    return { state: saved, node: updatedNode };
}

/** 收集节点及其全部后代节点 ID。 */
function collectSubtreeIds(nodes, rootId) {
    const ids = new Set();
    const walk = (id) => {
        if (ids.has(id)) return;
        ids.add(id);
        for (const item of nodes) {
            if (item && item.parentId === id) walk(item.id);
        }
    };
    walk(rootId);
    return ids;
}

/** 删除节点并连带删除其全部子节点（禁止删除 N0 总控入口节点）。 */
async function deleteNodeSubtree({
    workspacePath,
    workId,
    nodeId,
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const target = current.nodes.find((item) => item && item.id === nodeId);
    if (!target) throw new Error(`未找到节点: ${nodeId}`);
    if (target.role === 'root' || target.id === 'node_root') {
        throw new Error('N0 总控入口节点不可删除');
    }
    const removedSet = collectSubtreeIds(current.nodes, nodeId);
    const removedNodes = current.nodes.filter((item) => item && removedSet.has(item.id));
    const remaining = current.nodes.filter((item) => !removedSet.has(item.id));
    const remainingForgeSet = new Set(remaining.map((n) => n?.forgeProjectId).filter(Boolean));
    const removedForgeSet = new Set(
        removedNodes.map((n) => n?.forgeProjectId).filter((fid) => fid && !remainingForgeSet.has(fid)),
    );
    const nextForgeIds = (current.forgeProjectIds || []).filter((fid) => !removedForgeSet.has(fid));
    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        forgeProjectIds: nextForgeIds,
        nodes: remaining,
    });
    await recordRecentWork(appDataRoot, saved);
    return { state: saved, removedIds: [...removedSet] };
}

/** 移动节点到新的父节点下（不可移动 N0，不可移动到自身或自身后代下）。 */
async function moveNode({
    workspacePath,
    workId,
    nodeId,
    newParentId,
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const target = current.nodes.find((item) => item && item.id === nodeId);
    if (!target) throw new Error(`未找到节点: ${nodeId}`);
    if (target.role === 'root' || target.id === 'node_root') {
        throw new Error('N0 总控入口节点不可移动');
    }
    if (typeof newParentId !== 'string' || !newParentId.trim()) {
        throw new TypeError('必须指定目标父节点');
    }
    const parentId = newParentId.trim();
    if (!current.nodes.some((item) => item && item.id === parentId)) {
        throw new Error(`未找到目标父节点: ${parentId}`);
    }
    const subtree = collectSubtreeIds(current.nodes, nodeId);
    if (subtree.has(parentId)) {
        throw new Error('不能将节点移动到自身或其子节点下面');
    }
    const nextOrder = current.nodes.filter((item) => item.parentId === parentId && item.id !== nodeId).length;
    const now = Date.now();
    const nextNodes = current.nodes.map((item) => (
        item.id === nodeId ? { ...item, parentId, order: nextOrder, updatedAt: now } : item
    ));
    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        nodes: nextNodes,
    });
    await recordRecentWork(appDataRoot, saved);
    return { state: saved, node: saved.nodes.find((n) => n.id === nodeId) };
}

/** 更新工作级设置（如最大并行节点数 maxConcurrentNodes）。 */
async function updateWorkSettings({
    workspacePath,
    workId,
    maxConcurrentNodes,
    keepExternalAliveOnExit,
    canvasDirection,
    autoInboxOnTurnEnd,
    selectorModel,
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const nextSettings = { ...(current.settings || {}) };
    if (maxConcurrentNodes !== undefined) {
        const parsed = Number.parseInt(maxConcurrentNodes, 10);
        if (!Number.isFinite(parsed) || parsed < 1 || parsed > 16) {
            throw new RangeError('最大并发节点数必须在 1 到 16 之间');
        }
        nextSettings.maxConcurrentNodes = parsed;
    }
    if (keepExternalAliveOnExit !== undefined) {
        nextSettings.keepExternalAliveOnExit = Boolean(keepExternalAliveOnExit);
    }
    if (canvasDirection !== undefined) {
        if (!CANVAS_DIRECTIONS.has(canvasDirection)) {
            throw new TypeError(`不支持的画布方向: ${canvasDirection}`);
        }
        nextSettings.canvasDirection = canvasDirection;
    }
    if (autoInboxOnTurnEnd !== undefined) {
        nextSettings.autoInboxOnTurnEnd = Boolean(autoInboxOnTurnEnd);
    }
    if (selectorModel !== undefined) {
        nextSettings.selectorModel = typeof selectorModel === 'string' ? selectorModel.trim() : '';
    }
    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        settings: nextSettings,
    });
    await recordRecentWork(appDataRoot, saved);
    return saved;
}

/** 设置或清除节点卡片标记色（M1 对齐参考版标记）。 */
async function setNodePinColor({
    workspacePath,
    workId,
    nodeId,
    pinColor = '',
    appDataRoot = null,
} = {}) {
    const clean = typeof pinColor === 'string' ? pinColor.trim() : '';
    if (!NODE_PIN_COLORS.has(clean)) {
        throw new TypeError(`不支持的标记色: ${pinColor}`);
    }
    const res = await updateNodeState({
        workspacePath,
        workId,
        nodeId,
        patch: { pinColor: clean },
    });
    await recordRecentWork(appDataRoot, res.state);
    return res;
}

/**
 * 配置可选单路 Flowlock（S3.3 / N13）：
 * - 严禁挂载在外部 CLI 节点上；
 * - 严格校验同一 Agent（agentId）同时最多只有 1 个节点开启 Flowlock（单例约束）；
 * - 冲突时默认拒绝；takeover=true 则先关闭旧路（保留其心跳/提示词参数）再开启本节点，
 *   并通过 takeoverFrom 回传旧节点身份，供调用方停止其心流会话。
 */
async function setNodeFlowlock({
    workspacePath,
    workId,
    nodeId,
    enabled = false,
    heartbeatSeconds = 10,
    prompt = '',
    appDataRoot = null,
    takeover = false,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const target = current.nodes?.find((item) => item && item.id === nodeId);
    if (!target) {
        throw new Error(`未找到节点: ${nodeId}`);
    }
    if (enabled && target.nodeType === 'external') {
        throw new Error('外部 CLI 节点由本地执行器调度，不支持启用 VCPChat Flowlock');
    }
    let conflict = null;
    let conflictWorkId = current.id;
    if (enabled) {
        conflict = current.nodes.find((other) => (
            other
            && other.id !== target.id
            && other.agentId === target.agentId
            && other.flowlock?.enabled === true
        )) || null;
        if (!conflict) {
            // N13：同工作区跨工作的 agentId 级单例——同一 Agent 不能在其他蓝图工作同时挂着 Flowlock。
            try {
                const siblings = await listWorksInWorkspace(current.workspace.path);
                for (const summary of siblings) {
                    if (!summary || summary.id === current.id) continue;
                    const otherState = await readWorkState(current.workspace.path, summary.id).catch(() => null);
                    if (!otherState) continue;
                    const occupied = (otherState.nodes || []).find((n) => (
                        n && n.agentId === target.agentId && n.flowlock?.enabled === true
                    ));
                    if (occupied) {
                        conflict = occupied;
                        conflictWorkId = otherState.id;
                        break;
                    }
                }
            } catch {
                // 跨工作扫描失败不阻断本工作开关
            }
        }
        if (conflict && !takeover) {
            throw new Error(`Flowlock 为 agentId 级单例，同一 Agent 同时只能挂接一路（当前已由「${conflict.code ? `${conflict.code} ` : ''}${conflict.name}」占用）`);
        }
    }
    if (conflict && takeover) {
        // 接管：先释放旧路，保留其心跳/提示词参数，便于日后重新开启（可能位于其他蓝图工作）。
        await updateNodeState({
            workspacePath: current.workspace.path,
            workId: conflictWorkId,
            nodeId: conflict.id,
            patch: {
                flowlock: normalizeFlowlockConfig({
                    enabled: false,
                    heartbeatSeconds: conflict.flowlock?.heartbeatSeconds,
                    prompt: conflict.flowlock?.prompt,
                }),
            },
        });
    }
    const nextFlowlock = normalizeFlowlockConfig({
        enabled: Boolean(enabled),
        heartbeatSeconds,
        prompt,
    });
    const res = await updateNodeState({
        workspacePath: current.workspace.path,
        workId: current.id,
        nodeId: target.id,
        patch: { flowlock: nextFlowlock },
    });
    await recordRecentWork(appDataRoot, res.state);
    return {
        ...res,
        takeoverFrom: conflict
            ? {
                id: conflict.id,
                workId: conflictWorkId,
                code: conflict.code || '',
                name: conflict.name || '',
                agentId: conflict.agentId,
                topicId: conflict.topicId,
            }
            : null,
    };
}

/** 沿制品依赖图向下游进行版本过期传播（S1.6）：安全 BFS 防成环。 */
function propagateArtifactVersionChange({ work, changedArtifact, prevVersion, now = Date.now() }) {
    const nodes = (Array.isArray(work.nodes) ? work.nodes : []).map((n) => ({
        ...n,
        inputArtifactIds: Array.isArray(n.inputArtifactIds) ? [...n.inputArtifactIds] : [],
        inputArtifactVersions: { ...(n.inputArtifactVersions || {}) },
        staleReasons: Array.isArray(n.staleReasons) ? n.staleReasons.map((r) => ({ ...r })) : [],
    }));
    const artifacts = (Array.isArray(work.artifacts) ? work.artifacts : []).map((a) => ({
        ...a,
        staleSourceIds: Array.isArray(a.staleSourceIds) ? [...a.staleSourceIds] : [],
    }));

    const ownedArtsByNode = new Map();
    for (const art of artifacts) {
        if (!art.ownerNodeId) continue;
        const list = ownedArtsByNode.get(art.ownerNodeId) || [];
        list.push(art);
        ownedArtsByNode.set(art.ownerNodeId, list);
    }

    const visitedArtifacts = new Set([changedArtifact.id]);
    const affectedNodeMap = new Map();
    const staledArtSet = new Set();
    const queue = [{ sourceArtifact: changedArtifact, prevVer: prevVersion, direct: true }];

    while (queue.length > 0) {
        const { sourceArtifact, prevVer, direct } = queue.shift();
        const consumers = nodes.filter(
            (n) => n.id !== sourceArtifact.ownerNodeId && n.inputArtifactIds.includes(sourceArtifact.id)
        );
        for (const consumer of consumers) {
            const expectedFromVer = (consumer.inputArtifactVersions && consumer.inputArtifactVersions[sourceArtifact.id])
                || prevVer
                || Math.max(1, (sourceArtifact.version || 1) - 1);
            const reason = {
                artifactId: sourceArtifact.id,
                artifactName: sourceArtifact.name,
                path: sourceArtifact.path,
                fromVersion: expectedFromVer,
                toVersion: sourceArtifact.version || 1,
                ownerNodeId: sourceArtifact.ownerNodeId,
                viaArtifactId: changedArtifact.id,
                viaNodeId: changedArtifact.ownerNodeId,
                direct: Boolean(direct),
                detectedAt: now,
            };
            const existingIdx = consumer.staleReasons.findIndex((r) => r.artifactId === sourceArtifact.id);
            if (existingIdx >= 0) consumer.staleReasons[existingIdx] = reason;
            else consumer.staleReasons.push(reason);
            consumer.updatedAt = now;

            const aff = affectedNodeMap.get(consumer.id) || {
                nodeId: consumer.id,
                code: consumer.code || '',
                name: consumer.name || consumer.id,
                agentId: consumer.agentId || '',
                agentName: consumer.agentName || consumer.agentId || '',
                topicId: consumer.topicId || '',
                direct: Boolean(direct),
                reasons: [],
            };
            if (direct) aff.direct = true;
            aff.reasons.push(reason);
            affectedNodeMap.set(consumer.id, aff);

            const downstreamArts = ownedArtsByNode.get(consumer.id) || [];
            for (const dArt of downstreamArts) {
                dArt.status = 'stale';
                if (!dArt.staleSourceIds.includes(changedArtifact.id)) {
                    dArt.staleSourceIds.push(changedArtifact.id);
                }
                dArt.updatedAt = now;
                staledArtSet.add(dArt.id);
                if (!visitedArtifacts.has(dArt.id)) {
                    visitedArtifacts.add(dArt.id);
                    queue.push({ sourceArtifact: dArt, prevVer: dArt.version || 1, direct: false });
                }
            }
        }
    }

    return {
        nodes,
        artifacts,
        propagation: {
            changedArtifactId: changedArtifact.id,
            changedArtifactName: changedArtifact.name,
            path: changedArtifact.path,
            fromVersion: prevVersion,
            toVersion: changedArtifact.version || 1,
            affectedNodes: [...affectedNodeMap.values()],
            staledArtifactIds: [...staledArtSet],
        },
    };
}

/** 确认已核对节点过期输入，同步预期消费版本并清理过期标记。 */
async function ackNodeStale({
    workspacePath,
    workId,
    nodeId,
    maxDetectedAt = null,
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const targetNode = current.nodes.find((item) => item && item.id === nodeId);
    if (!targetNode) throw new Error(`未找到节点: ${nodeId}`);

    const now = Date.now();
    const artById = new Map(current.artifacts.map((a) => [a.id, a]));
    const beforeCount = Array.isArray(targetNode.staleReasons) ? targetNode.staleReasons.length : 0;
    const remainingReasons = (Array.isArray(targetNode.staleReasons) ? targetNode.staleReasons : []).filter((r) => (
        maxDetectedAt != null && Number.isFinite(r.detectedAt) && r.detectedAt > maxDetectedAt
    ));
    const clearedCount = beforeCount - remainingReasons.length;
    const stillStaleArtIds = new Set(remainingReasons.map((r) => r.artifactId));
    const nextVersions = { ...(targetNode.inputArtifactVersions || {}) };
    for (const artId of targetNode.inputArtifactIds || []) {
        if (!stillStaleArtIds.has(artId) && artById.has(artId)) {
            nextVersions[artId] = artById.get(artId).version || 1;
        }
    }

    const nextNodes = current.nodes.map((item) => (
        item.id === targetNode.id
            ? { ...item, staleReasons: remainingReasons, inputArtifactVersions: nextVersions, updatedAt: now }
            : item
    ));
    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        nodes: nextNodes,
    });
    await recordRecentWork(appDataRoot, saved);
    return {
        state: saved,
        node: saved.nodes.find((item) => item.id === targetNode.id),
        clearedCount,
    };
}

/** 从蓝图工作状态导出只读依赖图与过期摘要（S1.6）。 */
function buildDependencyGraph(workState) {
    const nodes = Array.isArray(workState?.nodes) ? workState.nodes : [];
    const artifacts = Array.isArray(workState?.artifacts) ? workState.artifacts : [];
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const edges = [];

    for (const art of artifacts) {
        if (!art?.ownerNodeId) continue;
        const consumerIds = Array.isArray(art.consumerNodeIds) ? art.consumerNodeIds : [];
        for (const consumerId of consumerIds) {
            const consumer = nodeMap.get(consumerId);
            if (!consumer) continue;
            const consumedVersion = consumer.inputArtifactVersions?.[art.id] ?? null;
            const hasReason = Array.isArray(consumer.staleReasons)
                && consumer.staleReasons.some((r) => r.artifactId === art.id || r.viaArtifactId === art.id);
            const isStale = art.status === 'stale'
                || hasReason
                || (consumedVersion != null && consumedVersion < (art.version || 1));
            edges.push({
                id: `${art.id}->${consumerId}`,
                artifactId: art.id,
                artifactName: art.name,
                kind: art.kind || 'spec',
                path: art.path,
                version: art.version || 1,
                status: art.status || 'draft',
                fromNodeId: art.ownerNodeId,
                toNodeId: consumerId,
                consumedVersion,
                isStale,
            });
        }
    }

    return {
        edges,
        staleNodes: nodes.filter((n) => Array.isArray(n.staleReasons) && n.staleReasons.length > 0),
        staleArtifacts: artifacts.filter((a) => a && a.status === 'stale'),
    };
}

/** 登记或更新输出制品（S1.3/S1.6）：校验工作区路径、算 SHA-256，版本递增时自动传播过期至下游。 */
async function upsertArtifact({
    workspacePath,
    workId,
    ownerNodeId,
    id = '',
    kind = 'spec',
    name = '',
    path: artifactPath,
    summary = '',
    status = null,
    requiresApproval = undefined,
    bumpVersion = false,
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const owner = current.nodes.find((item) => item && item.id === ownerNodeId);
    if (!owner) {
        throw new Error(`未找到产出节点: ${ownerNodeId}`);
    }
    const { relPath, absPath } = resolveWorkspaceRelativePath(current.workspace.path, artifactPath);
    const digest = await computeFileDigest(absPath);
    const cleanId = typeof id === 'string' ? id.trim() : '';
    const existingIdx = current.artifacts.findIndex((item) => (
        (cleanId && item.id === cleanId) || (item.ownerNodeId === owner.id && item.path === relPath)
    ));
    const prev = existingIdx >= 0 ? current.artifacts[existingIdx] : null;
    const now = Date.now();
    const resolvedId = prev?.id || (cleanId && /^[A-Za-z0-9_.-]{2,80}$/.test(cleanId) ? cleanId : `art_${now}_${crypto.randomUUID().slice(0, 6)}`);
    const cleanSummary = typeof summary === 'string' ? summary.trim() : (prev?.summary || '');
    const cleanKind = typeof kind === 'string' && kind.trim() ? kind.trim() : (prev?.kind || 'spec');
    const cleanName = typeof name === 'string' && name.trim() ? name.trim() : (prev?.name || path.posix.basename(relPath));
    const nextRequiresApproval = typeof requiresApproval === 'boolean'
        ? requiresApproval
        : (prev ? Boolean(prev.requiresApproval) : CRITICAL_ARTIFACT_KINDS.has(cleanKind));

    const prevVersion = prev?.version || 1;
    let nextVersion = 1;
    let versionBumped = false;
    if (prev) {
        const hashChanged = Boolean(digest.hash && prev.hash && digest.hash !== prev.hash);
        const newlyMaterialized = Boolean(!prev.fileExists && digest.fileExists);
        const pathChanged = Boolean(prev.path && prev.path !== relPath);
        const summaryUpdatedWithoutHash = Boolean(!digest.hash && !prev.hash && cleanSummary && cleanSummary !== prev.summary);
        if (bumpVersion || hashChanged || newlyMaterialized || pathChanged || summaryUpdatedWithoutHash) {
            nextVersion = prevVersion + 1;
            versionBumped = true;
        } else {
            nextVersion = prevVersion;
        }
    }

    let nextStatus = status != null && ARTIFACT_STATUSES.has(status)
        ? status
        : (prev?.status || 'draft');
    if (versionBumped && status == null && (prev?.status === 'approved' || prev?.status === 'stale')) {
        nextStatus = 'draft';
    }

    const nextArtifact = {
        id: resolvedId,
        kind: cleanKind,
        name: cleanName,
        path: relPath,
        summary: cleanSummary,
        version: nextVersion,
        hash: digest.hash,
        fileExists: digest.fileExists,
        fileSize: digest.fileSize,
        ownerNodeId: owner.id,
        consumerNodeIds: prev?.consumerNodeIds || [],
        requiresApproval: nextRequiresApproval,
        status: nextStatus,
        staleSourceIds: versionBumped ? [] : (prev?.staleSourceIds || []),
        createdAt: prev?.createdAt || now,
        updatedAt: now,
    };

    const baseArtifacts = [...current.artifacts];
    if (existingIdx >= 0) baseArtifacts[existingIdx] = nextArtifact;
    else baseArtifacts.push(nextArtifact);

    let nextNodes = current.nodes;
    let nextArtifacts = baseArtifacts;
    let propagation = null;
    if (versionBumped) {
        const propRes = propagateArtifactVersionChange({
            work: { ...current, artifacts: baseArtifacts },
            changedArtifact: nextArtifact,
            prevVersion,
            now,
        });
        nextNodes = propRes.nodes;
        nextArtifacts = propRes.artifacts;
        propagation = propRes.propagation;
    }

    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        nodes: nextNodes,
        artifacts: nextArtifacts,
    });
    await recordRecentWork(appDataRoot, saved);
    const persistedArtifact = saved.artifacts.find((item) => item.id === resolvedId) || nextArtifact;
    return { state: saved, artifact: persistedArtifact, versionBumped, propagation };
}

/** 绑定指定节点依赖的输入制品 ID 列表，供提示词契约注入与依赖展示。 */
async function setNodeInputArtifacts({
    workspacePath,
    workId,
    nodeId,
    inputArtifactIds = [],
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const targetNode = current.nodes.find((item) => item && item.id === nodeId);
    if (!targetNode) throw new Error(`未找到节点: ${nodeId}`);
    if (!Array.isArray(inputArtifactIds)) {
        throw new TypeError('inputArtifactIds 必须是数组');
    }
    const artifactMap = new Map(current.artifacts.map((art) => [art.id, art]));
    const cleanedIds = [];
    for (const rawId of inputArtifactIds) {
        if (typeof rawId !== 'string' || !rawId.trim()) continue;
        const artId = rawId.trim();
        const art = artifactMap.get(artId);
        if (!art) throw new Error(`未找到制品: ${artId}`);
        if (art.ownerNodeId === targetNode.id) {
            throw new Error(`节点不能把自身产出的制品「${art.name}」设为输入依赖`);
        }
        if (!cleanedIds.includes(artId)) cleanedIds.push(artId);
    }

    const now = Date.now();
    const prevVersions = targetNode.inputArtifactVersions && typeof targetNode.inputArtifactVersions === 'object'
        ? targetNode.inputArtifactVersions
        : {};
    const nextVersions = {};
    for (const artId of cleanedIds) {
        const art = artifactMap.get(artId);
        nextVersions[artId] = Number.isInteger(prevVersions[artId]) && prevVersions[artId] > 0
            ? prevVersions[artId]
            : (art?.version || 1);
    }
    const cleanedSet = new Set(cleanedIds);
    const nextReasons = (Array.isArray(targetNode.staleReasons) ? targetNode.staleReasons : [])
        .filter((r) => cleanedSet.has(r.artifactId));

    const nextNodes = current.nodes.map((item) => (
        item.id === targetNode.id
            ? {
                ...item,
                inputArtifactIds: cleanedIds,
                inputArtifactVersions: nextVersions,
                staleReasons: nextReasons,
                updatedAt: now,
            }
            : item
    ));
    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        nodes: nextNodes,
    });
    await recordRecentWork(appDataRoot, saved);
    return { state: saved, node: saved.nodes.find((item) => item.id === targetNode.id) };
}

/** 更新制品状态（draft / approved / stale）。 */
async function updateArtifactStatus({
    workspacePath,
    workId,
    artifactId,
    status,
    appDataRoot = null,
} = {}) {
    if (!ARTIFACT_STATUSES.has(status)) {
        throw new TypeError('制品状态仅支持 draft / approved / stale');
    }
    const current = await readWorkState(workspacePath, workId);
    const target = current.artifacts.find((item) => item && item.id === artifactId);
    if (!target) throw new Error(`未找到制品: ${artifactId}`);
    const now = Date.now();
    const nextArtifacts = current.artifacts.map((item) => (
        item.id === artifactId ? { ...item, status, updatedAt: now } : item
    ));
    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        artifacts: nextArtifacts,
    });
    await recordRecentWork(appDataRoot, saved);
    return { state: saved, artifact: saved.artifacts.find((item) => item.id === artifactId) };
}

/** 从蓝图工作台账中删除指定制品，并自动解除下游节点的输入引用。 */
async function removeArtifact({
    workspacePath,
    workId,
    artifactId,
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    if (!current.artifacts.some((item) => item && item.id === artifactId)) {
        throw new Error(`未找到制品: ${artifactId}`);
    }
    const nextArtifacts = current.artifacts.filter((item) => item.id !== artifactId);
    const nextNodes = current.nodes.map((item) => ({
        ...item,
        inputArtifactIds: Array.isArray(item.inputArtifactIds)
            ? item.inputArtifactIds.filter((id) => id !== artifactId)
            : [],
    }));
    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        nodes: nextNodes,
        artifacts: nextArtifacts,
        inbox: current.inbox.filter((item) => item.artifactId !== artifactId),
    });
    await recordRecentWork(appDataRoot, saved);
    return { state: saved };
}

function resolveNodeRef(nodes, ref) {
    if (typeof ref !== 'string' || !ref.trim()) return null;
    const target = ref.trim();
    const byId = nodes.find((n) => n && n.id === target);
    if (byId) return byId;
    const upper = target.toUpperCase();
    const byCode = nodes.find((n) => n && typeof n.code === 'string' && n.code.toUpperCase() === upper);
    if (byCode) return byCode;
    return nodes.find((n) => n && n.name === target) || null;
}

/** 创建节点间点对点纸条（S1.4）：最多 2000 字，不允许自发自收。 */
async function createNote({
    workspacePath,
    workId,
    fromNodeId,
    toNodeId,
    content,
    wantReply = true,
    wakeSender = false,
    id = '',
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const fromNode = resolveNodeRef(current.nodes, fromNodeId);
    if (!fromNode) throw new Error(`未找到发件节点: ${fromNodeId}`);
    const toNode = resolveNodeRef(current.nodes, toNodeId);
    if (!toNode) throw new Error(`未找到收件节点: ${toNodeId}`);
    if (fromNode.id === toNode.id) {
        throw new Error('不能给自己发送纸条');
    }
    const cleanText = typeof content === 'string' ? content.trim() : '';
    if (!cleanText) throw new TypeError('纸条内容不能为空');
    if (cleanText.length > NOTE_MAX_CHARS) {
        throw new RangeError(`纸条内容不能超过 ${NOTE_MAX_CHARS} 字`);
    }

    const now = Date.now();
    const cleanId = typeof id === 'string' && /^[A-Za-z0-9_.-]{2,80}$/.test(id.trim())
        ? id.trim()
        : `note_${now}_${crypto.randomUUID().slice(0, 6)}`;
    const note = {
        id: cleanId,
        fromNodeId: fromNode.id,
        toNodeId: toNode.id,
        content: cleanText,
        wantReply: wantReply !== false,
        wakeSender: Boolean(wakeSender),
        status: 'pending',
        dispatchMessageId: '',
        replyContent: '',
        replyMessageId: '',
        error: '',
        createdAt: now,
        updatedAt: now,
        repliedAt: null,
    };
    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        notes: [...current.notes, note],
    });
    await recordRecentWork(appDataRoot, saved);
    return { state: saved, note: saved.notes.find((item) => item.id === cleanId) || note, fromNode, toNode };
}

/** 更新纸条状态与回执内容。 */
async function updateNote({
    workspacePath,
    workId,
    noteId,
    patch = {},
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    let updated = null;
    const now = Date.now();
    const nextNotes = current.notes.map((item) => {
        if (!item || item.id !== noteId) return item;
        updated = {
            ...item,
            ...patch,
            id: item.id,
            updatedAt: now,
        };
        return updated;
    });
    if (!updated) throw new Error(`未找到纸条: ${noteId}`);
    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        notes: nextNotes,
    });
    await recordRecentWork(appDataRoot, saved);
    return { state: saved, note: saved.notes.find((item) => item.id === noteId) || updated };
}

/** 创建或更新收件箱条目（S1.5）：支持节点主动提问与关键制品审批门；同 artifactId 未决审批去重复用。 */
async function createInboxItem({
    workspacePath,
    workId,
    kind = 'question',
    nodeId,
    artifactId = null,
    title = '',
    prompt = '',
    options = [],
    id = '',
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const node = resolveNodeRef(current.nodes, nodeId);
    if (!node) throw new Error(`未找到关联节点: ${nodeId}`);
    const resolvedKind = INBOX_KINDS.has(kind) ? kind : 'question';
    let resolvedArtifactId = null;
    if (artifactId) {
        const art = current.artifacts.find((a) => a.id === artifactId);
        if (!art) throw new Error(`未找到关联制品: ${artifactId}`);
        resolvedArtifactId = art.id;
    }

    const now = Date.now();
    const cleanTitle = typeof title === 'string' && title.trim() ? title.trim() : (resolvedKind === 'artifact_approval' ? '关键制品待审批' : `${node.name} 向您请求确认`);
    const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
    const cleanOptions = Array.isArray(options)
        ? options.filter((opt) => typeof opt === 'string' && opt.trim()).map((opt) => opt.trim()).slice(0, 8)
        : [];

    const nextInbox = [...current.inbox];
    let itemId = typeof id === 'string' && /^[A-Za-z0-9_.-]{2,80}$/.test(id.trim())
        ? id.trim()
        : `inbox_${now}_${crypto.randomUUID().slice(0, 6)}`;

    if (resolvedKind === 'artifact_approval' && resolvedArtifactId) {
        const existingIdx = nextInbox.findIndex((item) => (
            item.kind === 'artifact_approval' && item.artifactId === resolvedArtifactId && item.status === 'pending'
        ));
        if (existingIdx >= 0) {
            itemId = nextInbox[existingIdx].id;
            nextInbox[existingIdx] = {
                ...nextInbox[existingIdx],
                title: cleanTitle,
                prompt: cleanPrompt,
                options: cleanOptions,
                updatedAt: now,
            };
            const saved = await writeWorkState(current.workspace.path, current.id, { ...current, inbox: nextInbox });
            await recordRecentWork(appDataRoot, saved);
            return { state: saved, item: saved.inbox.find((i) => i.id === itemId), node };
        }
    }

    nextInbox.push({
        id: itemId,
        kind: resolvedKind,
        nodeId: node.id,
        artifactId: resolvedArtifactId,
        title: cleanTitle,
        prompt: cleanPrompt,
        options: cleanOptions,
        status: 'pending',
        replyText: '',
        createdAt: now,
        updatedAt: now,
        resolvedAt: null,
    });
    const saved = await writeWorkState(current.workspace.path, current.id, { ...current, inbox: nextInbox });
    await recordRecentWork(appDataRoot, saved);
    return { state: saved, item: saved.inbox.find((i) => i.id === itemId), node };
}

/** ????????????????????????????? approved??????????????? pending? */
async function resolveInboxItem({
    workspacePath,
    workId,
    inboxId,
    decision = 'answered',
    replyText = '',
    allowEmptyReply = false,
    appDataRoot = null,
} = {}) {
    if (!INBOX_STATUSES.has(decision)) {
        throw new TypeError('?????????? pending / answered / approved / rejected');
    }
    const current = await readWorkState(workspacePath, workId);
    const target = current.inbox.find((item) => item && item.id === inboxId);
    if (!target) throw new Error(`????????: ${inboxId}`);

    const cleanReply = typeof replyText === 'string' ? replyText.trim() : '';
    if (decision === 'answered' && !cleanReply && !allowEmptyReply) {
        throw new TypeError('???????');
    }
    const now = Date.now();
    const isPending = decision === 'pending';
    const nextInbox = current.inbox.map((item) => {
        if (item.id !== inboxId) return item;
        return {
            ...item,
            status: decision,
            replyText: cleanReply || (isPending ? '' : item.replyText || ''),
            updatedAt: now,
            resolvedAt: isPending ? null : (item.resolvedAt || now),
        };
    });

    let nextArtifacts = current.artifacts;
    if (target.artifactId && target.kind === 'artifact_approval') {
        const nextStatus = decision === 'approved' ? 'approved' : 'draft';
        nextArtifacts = current.artifacts.map((art) => (
            art.id === target.artifactId ? { ...art, status: nextStatus, updatedAt: now } : art
        ));
    }

    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        artifacts: nextArtifacts,
        inbox: nextInbox,
    });
    await recordRecentWork(appDataRoot, saved);
    return {
        state: saved,
        item: saved.inbox.find((i) => i.id === inboxId),
        artifact: target.artifactId ? saved.artifacts.find((a) => a.id === target.artifactId) || null : null,
        node: saved.nodes.find((n) => n.id === target.nodeId) || null,
    };
}

/** ??????????????? pending / answered / approved / rejected ?????????????????? */
async function updateInboxItemStatus({
    workspacePath,
    workId,
    inboxId,
    status,
    replyText,
    appDataRoot = null,
} = {}) {
    if (!INBOX_STATUSES.has(status)) {
        throw new TypeError('???????? pending / answered / approved / rejected');
    }
    const current = await readWorkState(workspacePath, workId);
    const target = current.inbox.find((item) => item && item.id === inboxId);
    if (!target) throw new Error(`????????: ${inboxId}`);

    const cleanReply = typeof replyText === 'string'
        ? replyText.trim()
        : (status === 'pending' ? '' : (target.replyText || ''));
    const res = await resolveInboxItem({
        workspacePath: current.workspace.path,
        workId: current.id,
        inboxId,
        decision: status,
        replyText: cleanReply,
        allowEmptyReply: true,
        appDataRoot,
    });
    let nextState = res.state;
    const ownerNode = nextState.nodes.find((n) => n && n.id === target.nodeId);
    if (ownerNode && ownerNode.status !== 'running') {
        if (target.kind === 'completion_review' && status === 'approved') {
            const doneRes = await completeNode({
                workspacePath: nextState.workspace.path,
                workId: nextState.id,
                nodeId: ownerNode.id,
                summary: target.prompt || ownerNode.completionSummary || '',
                appDataRoot,
            });
            nextState = doneRes.state;
        } else if (ownerNode.status !== 'done' && ownerNode.status !== 'error') {
            const nextNodeStatus = hasPendingUserAction(nextState, ownerNode.id) ? 'waiting' : 'idle';
            if (ownerNode.status !== nextNodeStatus) {
                const upd = await updateNodeState({
                    workspacePath: nextState.workspace.path,
                    workId: nextState.id,
                    nodeId: ownerNode.id,
                    patch: { status: nextNodeStatus, lastError: null },
                });
                nextState = upd.state;
            }
        }
    }
    await recordRecentWork(appDataRoot, nextState);
    return {
        state: nextState,
        item: nextState.inbox.find((i) => i.id === inboxId),
        artifact: target.artifactId ? nextState.artifacts.find((a) => a.id === target.artifactId) || null : null,
        node: nextState.nodes.find((n) => n.id === target.nodeId) || null,
    };
}

/** 评估节点启动前是否命中关键制品审批门或自身待回复提问门。 */
function checkNodeApprovalGates(work, node) {
    if (!work || !node) return { blocked: false, artifactGates: [], pendingQuestions: [] };
    const artifacts = Array.isArray(work.artifacts) ? work.artifacts : [];
    const artifactMap = new Map(artifacts.map((a) => [a.id, a]));
    const inbox = Array.isArray(work.inbox) ? work.inbox : [];
    const pendingApprovalByArt = new Set(
        inbox.filter((i) => i.kind === 'artifact_approval' && i.status === 'pending' && i.artifactId).map((i) => i.artifactId)
    );

    const artifactGates = [];
    for (const artId of (Array.isArray(node.inputArtifactIds) ? node.inputArtifactIds : [])) {
        const art = artifactMap.get(artId);
        if (!art) continue;
        if ((art.requiresApproval || pendingApprovalByArt.has(art.id)) && art.status !== 'approved') {
            const stLabel = art.status === 'stale' ? '过期' : '草案待审';
            artifactGates.push({
                artifactId: art.id,
                artifactName: art.name,
                version: art.version || 1,
                status: art.status,
                message: `审批门拦截：前置输入制品「${art.name}」（v${art.version || 1}）当前为「${stLabel}」，请先在收件箱审批放行`,
            });
        }
    }

    const pendingQuestions = inbox.filter((i) => i && i.nodeId === node.id && i.kind === 'question' && i.status === 'pending');
    return {
        blocked: artifactGates.length > 0,
        artifactGates,
        pendingQuestions,
    };
}

/** 登记分工建议方案（S1.7 ProposeNodes），等待用户确认后建节点（不开工）。 */
async function createNodeProposal({
    workspacePath,
    workId,
    sourceNodeId,
    sourceMessageId = '',
    title = '',
    summary = '',
    items = [],
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const sourceNode = current.nodes.find((n) => n && n.id === sourceNodeId);
    if (!sourceNode) throw new Error(`未找到提出分工方案的节点: ${sourceNodeId}`);
    if (!Array.isArray(items) || items.length === 0) {
        throw new TypeError('分工方案至少需要包含 1 个建议节点');
    }

    const artifactMap = new Map(current.artifacts.map((a) => [a.id, a]));
    const normalizedItems = [];
    for (let idx = 0; idx < items.length; idx++) {
        const rawItem = items[idx];
        if (!rawItem || typeof rawItem !== 'object') continue;
        const name = typeof rawItem.name === 'string' ? rawItem.name.trim() : '';
        if (!name) continue;
        const key = typeof rawItem.key === 'string' && rawItem.key.trim() ? rawItem.key.trim() : `item_${idx + 1}`;
        const rawInputs = Array.isArray(rawItem.inputArtifactIds) ? rawItem.inputArtifactIds : [];
        const inputArtifactIds = [...new Set(rawInputs.filter((id) => typeof id === 'string' && artifactMap.has(id.trim())).map((id) => id.trim()))];
        normalizedItems.push({
            key,
            parentRef: typeof rawItem.parentRef === 'string' ? rawItem.parentRef.trim() : '',
            name,
            description: typeof rawItem.description === 'string' ? rawItem.description.trim() : '',
            agentId: typeof rawItem.agentId === 'string' && rawItem.agentId.trim() ? rawItem.agentId.trim() : sourceNode.agentId,
            agentName: typeof rawItem.agentName === 'string' && rawItem.agentName.trim() ? rawItem.agentName.trim() : '',
            model: typeof rawItem.model === 'string' ? rawItem.model.trim() : '',
            inputArtifactIds,
            createdNodeId: null,
        });
    }
    if (normalizedItems.length === 0) {
        throw new TypeError('分工方案中缺少有效的节点名称');
    }

    const now = Date.now();
    const proposal = {
        id: `prop_${now}_${crypto.randomUUID().slice(0, 6)}`,
        sourceNodeId: sourceNode.id,
        sourceMessageId: typeof sourceMessageId === 'string' ? sourceMessageId.trim() : '',
        title: typeof title === 'string' && title.trim() ? title.trim() : `${sourceNode.code || ''} ${sourceNode.name} 分工方案`.trim(),
        summary: typeof summary === 'string' ? summary.trim() : '',
        status: 'pending',
        items: normalizedItems,
        createdNodeIds: [],
        createdAt: now,
        updatedAt: now,
        appliedAt: null,
    };

    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        proposals: [...(current.proposals || []), proposal],
    });
    await recordRecentWork(appDataRoot, saved);
    return { state: saved, proposal: saved.proposals.find((p) => p.id === proposal.id) || proposal };
}

/** 编辑待确认分工方案（M1 画布预览态直接增改删提案节点）。 */
async function updateNodeProposalItems({
    workspacePath,
    workId,
    proposalId,
    items,
    title,
    summary,
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const idx = (current.proposals || []).findIndex((p) => p && p.id === proposalId);
    if (idx < 0) throw new Error(`未找到分工方案: ${proposalId}`);
    const existing = current.proposals[idx];
    if (existing.status !== 'pending') {
        throw new Error(`分工方案「${existing.title}」已不是待确认状态，无法编辑`);
    }
    const artifactMap = new Map(current.artifacts.map((a) => [a.id, a]));
    const sourceNode = current.nodes.find((n) => n && n.id === existing.sourceNodeId);
    const nextItems = Array.isArray(items)
        ? items
            .filter((it) => it && typeof it === 'object' && typeof it.name === 'string' && it.name.trim())
            .map((it, i) => ({
                key: typeof it.key === 'string' && it.key.trim() ? it.key.trim() : `item_${i + 1}`,
                parentRef: typeof it.parentRef === 'string' ? it.parentRef.trim() : '',
                name: it.name.trim(),
                description: typeof it.description === 'string' ? it.description.trim() : '',
                agentId: typeof it.agentId === 'string' && it.agentId.trim() ? it.agentId.trim() : (sourceNode?.agentId || ''),
                agentName: typeof it.agentName === 'string' ? it.agentName.trim() : '',
                model: typeof it.model === 'string' ? it.model.trim() : '',
                inputArtifactIds: Array.isArray(it.inputArtifactIds)
                    ? [...new Set(it.inputArtifactIds.filter((id) => typeof id === 'string' && artifactMap.has(id.trim())).map((id) => id.trim()))]
                    : [],
                createdNodeId: null,
            }))
        : existing.items;
    if (nextItems.length === 0) {
        throw new TypeError('分工方案至少保留 1 个节点，若不需要请直接撤回方案');
    }
    const updatedProposal = {
        ...existing,
        title: typeof title === 'string' && title.trim() ? title.trim() : existing.title,
        summary: typeof summary === 'string' ? summary.trim() : existing.summary,
        items: nextItems,
        updatedAt: Date.now(),
    };
    const nextProposals = current.proposals.map((p, i) => (i === idx ? updatedProposal : p));
    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        proposals: nextProposals,
    });
    await recordRecentWork(appDataRoot, saved);
    return { state: saved, proposal: saved.proposals.find((p) => p.id === proposalId) || updatedProposal };
}

/** 用户确认分工方案：创建选中节点与独立 Topic，按需绑定输入制品，但不自动启动。 */
async function applyNodeProposal({
    workspacePath,
    workId,
    proposalId,
    selectedKeys = null,
    agentOverrides = null,
    createTopic,
    appDataRoot = null,
} = {}) {
    if (typeof createTopic !== 'function') {
        throw new Error('缺少 createTopic 建题能力，无法落地分工节点');
    }
    const initial = await readWorkState(workspacePath, workId);
    const proposal = (initial.proposals || []).find((p) => p && p.id === proposalId);
    if (!proposal) throw new Error(`未找到分工方案: ${proposalId}`);
    if (proposal.status === 'applied') {
        throw new Error(`分工方案「${proposal.title}」已确认建完，请勿重复创建`);
    }

    const selectedSet = Array.isArray(selectedKeys) && selectedKeys.length > 0
        ? new Set(selectedKeys.map((k) => String(k).trim()))
        : null;
    const chosenItems = proposal.items.filter((it) => !selectedSet || selectedSet.has(it.key));
    if (chosenItems.length === 0) {
        throw new Error('请至少勾选 1 个拟建节点');
    }

    const overrides = agentOverrides && typeof agentOverrides === 'object' ? agentOverrides : {};
    const aliasToNodeId = new Map();
    const createdNodes = [];
    const createdItemNodeMap = new Map();
    let latestState = initial;

    for (const item of chosenItems) {
        let resolvedParentId = proposal.sourceNodeId || 'node_root';
        if (item.parentRef) {
            if (aliasToNodeId.has(item.parentRef)) {
                resolvedParentId = aliasToNodeId.get(item.parentRef);
            } else {
                const matchedExisting = resolveNodeRef(latestState.nodes, item.parentRef);
                if (matchedExisting) resolvedParentId = matchedExisting.id;
            }
        }
        const ov = overrides[item.key] && typeof overrides[item.key] === 'object' ? overrides[item.key] : {};
        const targetAgentId = (typeof ov.agentId === 'string' && ov.agentId.trim()) || item.agentId;
        const targetAgentName = (typeof ov.agentName === 'string' && ov.agentName.trim()) || item.agentName || targetAgentId;
        const targetModel = typeof ov.model === 'string' ? ov.model.trim() : (item.model || '');

        const addRes = await addInternalNode({
            workspacePath: latestState.workspace.path,
            workId: latestState.id,
            parentId: resolvedParentId,
            name: item.name,
            description: item.description,
            agentId: targetAgentId,
            agentName: targetAgentName,
            model: targetModel,
            createTopic,
            appDataRoot,
        });
        latestState = addRes.state;
        const newNode = addRes.node;
        if (Array.isArray(item.inputArtifactIds) && item.inputArtifactIds.length > 0) {
            const bindRes = await setNodeInputArtifacts({
                workspacePath: latestState.workspace.path,
                workId: latestState.id,
                nodeId: newNode.id,
                inputArtifactIds: item.inputArtifactIds,
                appDataRoot,
            });
            latestState = bindRes.state;
        }
        aliasToNodeId.set(item.key, newNode.id);
        aliasToNodeId.set(item.name, newNode.id);
        createdNodes.push(newNode);
        createdItemNodeMap.set(item.key, newNode.id);
    }

    const now = Date.now();
    const nextProposals = (latestState.proposals || []).map((p) => {
        if (p.id !== proposal.id) return p;
        return {
            ...p,
            status: 'applied',
            createdNodeIds: createdNodes.map((n) => n.id),
            items: p.items.map((it) => ({
                ...it,
                createdNodeId: createdItemNodeMap.get(it.key) || it.createdNodeId || null,
            })),
            updatedAt: now,
            appliedAt: now,
        };
    });

    const saved = await writeWorkState(latestState.workspace.path, latestState.id, {
        ...latestState,
        proposals: nextProposals,
    });
    await recordRecentWork(appDataRoot, saved);
    return {
        state: saved,
        proposal: saved.proposals.find((p) => p.id === proposal.id),
        createdNodes,
    };
}

/** 忽略或驳回分工方案，不创建任何节点。 */
async function dismissNodeProposal({
    workspacePath,
    workId,
    proposalId,
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const proposal = (current.proposals || []).find((p) => p && p.id === proposalId);
    if (!proposal) throw new Error(`未找到分工方案: ${proposalId}`);
    if (proposal.status === 'applied') {
        throw new Error('已应用的分工方案不可忽略');
    }
    const now = Date.now();
    const nextProposals = current.proposals.map((p) => (
        p.id === proposalId ? { ...p, status: 'dismissed', updatedAt: now } : p
    ));
    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        proposals: nextProposals,
    });
    await recordRecentWork(appDataRoot, saved);
    return {
        state: saved,
        proposal: saved.proposals.find((p) => p.id === proposalId),
    };
}

/** 将节点标记为已完成（done），写入结项回执并将名下草案制品自动升级为定稿（approved）。 */
async function completeNode({
    workspacePath,
    workId,
    nodeId,
    summary = '',
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const targetNode = resolveNodeRef(current.nodes, nodeId);
    if (!targetNode) throw new Error(`未找到节点: ${nodeId}`);
    const now = Date.now();
    const cleanSummary = typeof summary === 'string' && summary.trim()
        ? summary.trim()
        : (targetNode.completionSummary || '');
    const approvedArtifactIds = [];
    const nextArtifacts = (current.artifacts || []).map((art) => {
        if (!art || art.ownerNodeId !== targetNode.id) return art;
        if (art.status === 'draft') {
            approvedArtifactIds.push(art.id);
            return { ...art, status: 'approved', updatedAt: now };
        }
        return art;
    });
    const nextInbox = (current.inbox || []).map((item) => {
        if (!item || item.nodeId !== targetNode.id || item.status !== 'pending') return item;
        if (item.kind === 'completion_review') {
            return { ...item, status: 'approved', resolvedAt: now, updatedAt: now };
        }
        return item;
    });
    const nextNodes = current.nodes.map((item) => {
        if (!item || item.id !== targetNode.id) return item;
        return {
            ...item,
            status: 'done',
            lastError: null,
            completionSummary: cleanSummary,
            completedAt: now,
            updatedAt: now,
        };
    });
    const saved = await writeWorkState(current.workspace.path, current.id, {
        ...current,
        nodes: nextNodes,
        artifacts: nextArtifacts,
        inbox: nextInbox,
    });
    await recordRecentWork(appDataRoot, saved);
    return {
        state: saved,
        node: saved.nodes.find((n) => n.id === targetNode.id),
        approvedArtifactIds,
    };
}

/** 重新打开已完成节点，回落至 idle（或存在挂起待办时回落至 waiting）。 */
async function reopenNode({
    workspacePath,
    workId,
    nodeId,
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const targetNode = resolveNodeRef(current.nodes, nodeId);
    if (!targetNode) throw new Error(`未找到节点: ${nodeId}`);
    const nextStatus = hasPendingUserAction(current, targetNode.id) ? 'waiting' : 'idle';
    const res = await updateNodeState({
        workspacePath: current.workspace.path,
        workId: current.id,
        nodeId: targetNode.id,
        patch: { status: nextStatus, lastError: null },
    });
    await recordRecentWork(appDataRoot, res.state);
    return res;
}

/** 为同一节点槽位创建新会话版本并切换过去（保留历史版本叠，对齐参考版 版本叠）。 */
async function createNodeVersion({
    workspacePath,
    workId,
    nodeId,
    label = '',
    createTopic,
    appDataRoot = null,
} = {}) {
    if (typeof createTopic !== 'function') {
        throw new TypeError('createNodeVersion 缺少 createTopic 回调');
    }
    const current = await readWorkState(workspacePath, workId);
    const target = current.nodes.find((n) => n && n.id === nodeId);
    if (!target) throw new Error(`未找到节点: ${nodeId}`);

    const versions = Array.isArray(target.topicVersions) ? target.topicVersions : [];
    const nextVer = versions.reduce((m, v) => Math.max(m, Number(v.version) || 0), 0) + 1;
    const verLabel = typeof label === 'string' && label.trim() ? label.trim() : `v${nextVer}`;
    const topicTitle = `[蓝图:${current.name}] ${target.name} (${verLabel})`;
    const created = await createTopic({
        agentId: target.agentId,
        topicName: topicTitle,
        initialPrompt: '',
    });
    const newTopicId = created?.scope?.topicId || created?.topic?.id;
    if (!newTopicId) {
        throw new Error('创建新版本独立话题失败');
    }
    const nextVersions = [
        ...versions,
        { version: nextVer, topicId: newTopicId, label: verLabel, createdAt: Date.now() },
    ];
    const res = await updateNodeState({
        workspacePath: current.workspace.path,
        workId: current.id,
        nodeId: target.id,
        patch: {
            topicId: newTopicId,
            topicTitle,
            topicVersions: nextVersions,
            status: 'idle',
            lastError: null,
        },
    });
    await recordRecentWork(appDataRoot, res.state);
    return { ...res, version: nextVer, topicId: newTopicId };
}

/** 切换节点到版本叠中的某个历史会话版本。 */
async function switchNodeVersion({
    workspacePath,
    workId,
    nodeId,
    version,
    appDataRoot = null,
} = {}) {
    const current = await readWorkState(workspacePath, workId);
    const target = current.nodes.find((n) => n && n.id === nodeId);
    if (!target) throw new Error(`未找到节点: ${nodeId}`);
    const verNum = Number.parseInt(version, 10);
    const found = (target.topicVersions || []).find((v) => v && v.version === verNum);
    if (!found) throw new Error(`未找到节点 ${target.name} 的第 ${version} 版会话`);
    const res = await updateNodeState({
        workspacePath: current.workspace.path,
        workId: current.id,
        nodeId: target.id,
        patch: {
            topicId: found.topicId,
        },
    });
    await recordRecentWork(appDataRoot, res.state);
    return { ...res, version: found.version, topicId: found.topicId };
}

/** 构造可供子节点继承的父节点上下文前缀消息（M3 上下文 Fork）。 */
function buildInheritedContextMessages(sourceNode, sourceHistory = [], maxMessages = 16) {
    if (!Array.isArray(sourceHistory) || sourceHistory.length === 0) return [];
    const usable = sourceHistory
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
        .slice(-Math.max(2, maxMessages))
        .map((m) => ({
            role: m.role,
            name: m.name || (m.role === 'assistant' ? (sourceNode?.agentName || 'assistant') : 'User'),
            content: extractMessageText(m.content),
            timestamp: m.timestamp || Date.now(),
            id: `fork_${crypto.randomUUID().slice(0, 10)}`,
            inheritedFromNodeId: sourceNode?.id || '',
        }))
        .filter((m) => m.content && m.content.trim().length > 0);
    if (usable.length === 0) return [];
    const headerMsg = {
        role: 'user',
        name: 'Blueprint',
        content: `[蓝图上下文继承] 以下为自节点「${sourceNode?.code || ''} ${sourceNode?.name || ''}」继承的只读历史前缀，供参考延续，修改不会影响原节点。`,
        timestamp: Date.now(),
        id: `fork_hdr_${crypto.randomUUID().slice(0, 8)}`,
        inheritedFromNodeId: sourceNode?.id || '',
    };
    return [headerMsg, ...usable];
}

module.exports = {
    SCHEMA_VERSION,
    ARTIFACT_STATUSES,
    CRITICAL_ARTIFACT_KINDS,
    NOTE_STATUSES,
    NOTE_MAX_CHARS,
    INBOX_KINDS,
    INBOX_STATUSES,
    PROPOSAL_STATUSES,
    NODE_TYPES,
    NODE_STATUSES,
    NODE_PIN_COLORS,
    CANVAS_DIRECTIONS,
    extractBriefSummary,
    normalizeNodeStatus,
    hasPendingUserAction,
    completeNode,
    reopenNode,
    setNodePinColor,
    createNodeVersion,
    switchNodeVersion,
    buildInheritedContextMessages,
    EXTERNAL_ADAPTERS,
    BLUEPRINT_DIR_NAME,
    WORKS_DIR_NAME,
    STATE_FILE_NAME,
    getWorksRootDir,
    getWorkDir,
    getWorkStateFilePath,
    getRecentFilePath,
    EXTERNAL_ADAPTERS,
    formatExternalAgentDisplayName,
    normalizeExternalConfig,
    normalizeFlowlockConfig,
    readWorkState,
    writeWorkState,
    listWorksInWorkspace,
    listRecentWorks,
    createWork,
    openWork,
    updateControlTopic,
    addInternalNode,
    addExternalNode,
    applyTemplateNodes,
    ISOLATION_MODES,
    ISOLATION_STATUSES,
    normalizeIsolationConfig,
    readNodeHistory,
    updateNodeState,
    deleteNodeSubtree,
    moveNode,
    updateWorkSettings,
    setNodeFlowlock,
    upsertArtifact,
    setNodeInputArtifacts,
    updateArtifactStatus,
    removeArtifact,
    ackNodeStale,
    buildDependencyGraph,
    propagateArtifactVersionChange,
    createNote,
    updateNote,
    resolveNodeRef,
    createInboxItem,
    resolveInboxItem,
    updateInboxItemStatus,
    checkNodeApprovalGates,
    createNodeProposal,
    updateNodeProposalItems,
    applyNodeProposal,
    dismissNodeProposal,
    resolveWorkspaceRelativePath,
    computeFileDigest,
    classifyWorkspaceFile,
    listWorkspaceFiles,
    readWorkspaceFilePreview,
    collectSubtreeIds,
    extractMessageText,
};
