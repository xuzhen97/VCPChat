'use strict';

// 蓝图 S2.3 编码节点三层隔离管理器（独立 git worktree + 独立 branch + 独立 ProjectForge projectId）：
// - 自动判断节点何时属于编码/工程任务，无需用户手工填写 worktree 路径或 V 工程 projectId
// - Git 操作全程 execFile + windowsHide:true + 路径边界校验；非 Git 仓库平滑降级并保留 V 工程自动创建

const { execFile } = require('child_process');
const fs = require('fs-extra');
const path = require('path');

const ISOLATION_MODES = new Set(['auto', 'isolated', 'shared']);
const ISOLATION_STATUSES = new Set(['none', 'ready', 'merged', 'unavailable', 'error']);

const CODING_KEYWORDS_RE = /(?:编码|代码|开发|重构|调试|修复|测试|脚本|后端|前端|全栈|接口|组件|模块|编译|构建|程序|引擎|架构|源码|插件|\bcode\b|\bdev\b|\bbuild\b|\bfix\b|\bbug\b|\brefactor\b|\bimplement\b|\bapi\b|\bui\b|\btest\b|\bworktree\b|\bprojectforge\b|\.(?:js|mjs|cjs|ts|tsx|jsx|py|rs|go|java|cpp|c|cs|html|css|vue|svelte)\b)/i;
const NON_CODE_ART_DOC_RE = /(?:故事|世界观|文案|剧本|美术|视觉|风格|原画|立绘|设定集|概念图|审阅|审查|汇总)/i;

function normalizeIsolationConfig(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const mode = ISOLATION_MODES.has(src.mode) ? src.mode : 'auto';
    const status = ISOLATION_STATUSES.has(src.status) ? src.status : 'none';
    return {
        mode,
        status,
        branch: typeof src.branch === 'string' ? src.branch.trim() : '',
        worktreeRelPath: typeof src.worktreeRelPath === 'string' ? src.worktreeRelPath.trim().replace(/\\/g, '/') : '',
        baseCommit: typeof src.baseCommit === 'string' ? src.baseCommit.trim() : '',
        lastMergedAt: Number.isFinite(src.lastMergedAt) ? src.lastMergedAt : null,
        reason: typeof src.reason === 'string' ? src.reason.trim() : '',
    };
}

function sanitizeGitSlug(value, fallback = 'item') {
    const slug = String(value || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32);
    return slug || fallback;
}

function isInsideDir(rootDir, targetPath) {
    const absRoot = path.resolve(rootDir);
    const absTarget = path.resolve(targetPath);
    const rel = path.relative(absRoot, absTarget);
    return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function runGit(cwd, args = [], timeoutMs = 20000) {
    return new Promise((resolve) => {
        execFile('git', args, {
            cwd,
            windowsHide: true,
            encoding: 'utf8',
            maxBuffer: 4 * 1024 * 1024,
            timeout: timeoutMs,
        }, (error, stdout = '', stderr = '') => {
            resolve({
                ok: !error,
                code: typeof error?.code === 'number' ? error.code : (error ? 1 : 0),
                stdout: String(stdout || '').trim(),
                stderr: String(stderr || '').trim(),
                error: error?.message || '',
            });
        });
    });
}

/** 根据节点定位、制品类型与执行模式自动判断是否需要三层编码隔离。 */
function shouldUseCodeIsolation(work, node) {
    if (!node || typeof node !== 'object') {
        return { useIsolation: false, useForge: false, reason: '缺少节点信息' };
    }
    const mode = ISOLATION_MODES.has(node.isolation?.mode) ? node.isolation.mode : 'auto';
    if (mode === 'shared') {
        return { useIsolation: false, useForge: false, reason: '已设为共享主工作区' };
    }
    if (mode === 'isolated') {
        return { useIsolation: true, useForge: true, reason: '已指定启用独立 Worktree 与 V 工程隔离' };
    }
    if (node.role === 'root' || node.id === 'node_root') {
        return { useIsolation: false, useForge: false, reason: '总控节点统筹全局，不独占 worktree' };
    }

    const artifacts = Array.isArray(work?.artifacts) ? work.artifacts : [];
    const inputIds = new Set(Array.isArray(node.inputArtifactIds) ? node.inputArtifactIds : []);
    const hasCodeArtifact = artifacts.some((art) => (
        art && art.kind === 'code' && (art.ownerNodeId === node.id || inputIds.has(art.id))
    ));
    if (hasCodeArtifact) {
        return { useIsolation: true, useForge: true, reason: '节点涉及代码类制品，自动开启三层隔离' };
    }

    const text = `${node.name || ''}\n${node.description || ''}`;
    if (CODING_KEYWORDS_RE.test(text)) {
        return { useIsolation: true, useForge: true, reason: '自动识别为编码/工程节点，开启 Worktree 与 V 工程隔离' };
    }

    if (node.nodeType === 'external' && (node.external?.mode === 'write' || node.external?.mode === 'patch')) {
        if (!NON_CODE_ART_DOC_RE.test(String(node.name || ''))) {
            return { useIsolation: true, useForge: true, reason: '外部写入模式节点默认启用 Worktree 与 V 工程防串改' };
        }
    }

    return { useIsolation: false, useForge: false, reason: '文档/策划/美术类节点默认共享工作区协同' };
}

/** 探测工作区 Git 仓库就绪情况（兼容无 git / 未初始化仓库 / 空仓库）。 */
async function probeGitRepo(workspacePath) {
    if (!workspacePath || !await fs.pathExists(workspacePath)) {
        return { gitAvailable: false, isGitRepo: false, hasHeadCommit: false, repoRoot: '', currentBranch: '', reason: '工作区路径不存在' };
    }
    const topRes = await runGit(workspacePath, ['rev-parse', '--show-toplevel']);
    if (!topRes.ok) {
        const missingGit = /ENOENT|not recognized|不是内部或外部命令/i.test(`${topRes.error} ${topRes.stderr}`);
        return {
            gitAvailable: !missingGit,
            isGitRepo: false,
            hasHeadCommit: false,
            repoRoot: '',
            currentBranch: '',
            reason: missingGit
                ? '本机未检测到 git 命令，已降级在主工作区运行。'
                : '当前工作区尚未初始化 Git 仓库（无 .git），已保留 V 工程绑定并降级主工作区运行。',
        };
    }
    const repoRoot = path.resolve(topRes.stdout);
    const headRes = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
    const branchRes = await runGit(repoRoot, ['branch', '--show-current']);
    return {
        gitAvailable: true,
        isGitRepo: true,
        hasHeadCommit: headRes.ok,
        headCommit: headRes.ok ? headRes.stdout : '',
        repoRoot,
        currentBranch: branchRes.ok ? branchRes.stdout : '',
        reason: headRes.ok ? '' : 'Git 仓库尚无初始提交（HEAD），暂无法派生 worktree，已保留 V 工程绑定。',
    };
}

/** 解析已注册的 git worktree 列表。 */
async function listGitWorktrees(repoRoot) {
    const res = await runGit(repoRoot, ['worktree', 'list', '--porcelain']);
    if (!res.ok || !res.stdout) return [];
    const items = [];
    let current = {};
    for (const rawLine of res.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) {
            if (current.path) items.push(current);
            current = {};
            continue;
        }
        if (line.startsWith('worktree ')) {
            current.path = path.resolve(line.slice('worktree '.length).trim());
        } else if (line.startsWith('HEAD ')) {
            current.head = line.slice('HEAD '.length).trim();
        } else if (line.startsWith('branch ')) {
            current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
        }
    }
    if (current.path) items.push(current);
    return items;
}

/** 为节点幂等创建（或复用）位于 <workspace>/.blueprint/worktrees/<nodeId> 的独立 git worktree。 */
async function ensureNodeWorktree({ workspacePath, workId, nodeId, nodeCode = '' } = {}) {
    const probe = await probeGitRepo(workspacePath);
    if (!probe.isGitRepo || !probe.hasHeadCommit) {
        return {
            ok: false,
            degraded: true,
            worktreePath: null,
            worktreeRelPath: '',
            branch: '',
            baseCommit: '',
            reason: probe.reason,
        };
    }

    const worktreesRoot = path.join(path.resolve(workspacePath), '.blueprint', 'worktrees');
    await fs.ensureDir(worktreesRoot);
    const safeNodeId = sanitizeGitSlug(nodeId, 'node');
    const worktreePath = path.resolve(worktreesRoot, safeNodeId);
    const worktreeRelPath = path.relative(path.resolve(workspacePath), worktreePath).replace(/\\/g, '/');
    const workSlug = sanitizeGitSlug(String(workId || 'work').replace(/^work_/, ''), 'work');
    const codeSlug = sanitizeGitSlug(nodeCode || safeNodeId, safeNodeId);
    const branch = `bp/${workSlug}/${codeSlug}`;

    const registered = await listGitWorktrees(probe.repoRoot);
    const existing = registered.find((wt) => path.resolve(wt.path).toLowerCase() === worktreePath.toLowerCase());
    if (existing && await fs.pathExists(worktreePath)) {
        return {
            ok: true,
            reused: true,
            worktreePath,
            worktreeRelPath,
            branch: existing.branch || branch,
            baseCommit: probe.headCommit,
            reason: '',
        };
    }

    if (await fs.pathExists(worktreePath)) {
        await fs.remove(worktreePath);
        await runGit(probe.repoRoot, ['worktree', 'prune']);
    }

    const branchExists = await runGit(probe.repoRoot, ['rev-parse', '--verify', `refs/heads/${branch}`]);
    const addArgs = branchExists.ok
        ? ['worktree', 'add', worktreePath, branch]
        : ['worktree', 'add', '-b', branch, worktreePath, 'HEAD'];
    const addRes = await runGit(probe.repoRoot, addArgs, 30000);
    if (!addRes.ok) {
        return {
            ok: false,
            degraded: true,
            worktreePath: null,
            worktreeRelPath: '',
            branch,
            baseCommit: probe.headCommit,
            reason: `创建 git worktree 失败：${addRes.stderr || addRes.error || '未知错误'}`,
        };
    }

    return {
        ok: true,
        reused: false,
        worktreePath,
        worktreeRelPath,
        branch,
        baseCommit: probe.headCommit,
        reason: '',
    };
}

/** 查询节点 worktree 的未提交改动与待合并提交计数。 */
async function getNodeWorktreeStatus({ workspacePath, worktreePath, branch, baseCommit = '' } = {}) {
    if (!worktreePath || !await fs.pathExists(worktreePath)) {
        return {
            exists: false,
            dirtyFiles: [],
            dirtyCount: 0,
            aheadCount: 0,
            reason: '节点尚未创建活跃 Worktree',
        };
    }
    const statusRes = await runGit(worktreePath, ['status', '--porcelain']);
    const dirtyFiles = statusRes.ok && statusRes.stdout
        ? statusRes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        : [];

    let aheadCount = 0;
    const probe = await probeGitRepo(workspacePath || worktreePath);
    if (probe.isGitRepo && probe.hasHeadCommit && branch) {
        const range = baseCommit ? `${baseCommit}..refs/heads/${branch}` : `HEAD..refs/heads/${branch}`;
        const aheadRes = await runGit(probe.repoRoot, ['rev-list', '--count', range]);
        if (aheadRes.ok) {
            const parsed = Number.parseInt(aheadRes.stdout, 10);
            if (Number.isFinite(parsed) && parsed > 0) aheadCount = parsed;
        }
    }

    return {
        exists: true,
        dirtyFiles,
        dirtyCount: dirtyFiles.length,
        aheadCount,
        hasChanges: dirtyFiles.length > 0 || aheadCount > 0,
        reason: '',
    };
}

/** 自动提交节点 worktree 未暂存改动并合并回主工作区当前分支（遇冲突自动 abort 不污染主仓）。 */
async function mergeNodeWorktree({
    workspacePath,
    worktreePath,
    branch,
    nodeName = '',
    nodeCode = '',
    commitMessage = '',
    removeAfterMerge = false,
} = {}) {
    const probe = await probeGitRepo(workspacePath);
    if (!probe.isGitRepo || !probe.hasHeadCommit) {
        throw new Error(probe.reason || '当前工作区不是有效的 Git 仓库，无法合并 Worktree');
    }
    if (!branch) {
        throw new Error('当前节点未绑定独立分支，无法合并');
    }

    const relBp = path
        .relative(probe.repoRoot, path.join(path.resolve(workspacePath), '.blueprint'))
        .replace(/\\/g, '/')
        .replace(/\/+$/, '');
    const mainDirty = await runGit(probe.repoRoot, ['status', '--porcelain']);
    const nonBlueprintDirty = mainDirty.ok && mainDirty.stdout
        ? mainDirty.stdout
            .split(/\r?\n/)
            .map((line) => line.replace(/\r$/, ''))
            .filter((line) => {
                if (!line.trim()) return false;
                const filePart = line.slice(3).trim().replace(/^"|"$/g, '').replace(/\\/g, '/');
                if (relBp && !relBp.startsWith('..') && (filePart === relBp || filePart.startsWith(`${relBp}/`))) {
                    return false;
                }
                return true;
            })
        : [];
    if (nonBlueprintDirty.length > 0) {
        throw new Error('主工作区存在未提交改动，请先暂存或提交主工作区后再合并节点分支');
    }

    let autoCommitted = false;
    if (worktreePath && await fs.pathExists(worktreePath)) {
        const wtDirty = await runGit(worktreePath, ['status', '--porcelain']);
        if (wtDirty.ok && wtDirty.stdout) {
            const addRes = await runGit(worktreePath, ['add', '-A']);
            if (!addRes.ok) {
                throw new Error(`暂存 Worktree 改动失败：${addRes.stderr || addRes.error}`);
            }
            const msg = String(commitMessage || '').trim()
                || `blueprint(${nodeCode || 'node'}): ${nodeName || branch} 交付合并`;
            const commitRes = await runGit(worktreePath, [
                '-c', 'user.name=Blueprint',
                '-c', 'user.email=blueprint@vcpchat.local',
                'commit', '-m', msg,
            ]);
            if (!commitRes.ok) {
                throw new Error(`提交 Worktree 改动失败：${commitRes.stderr || commitRes.error}`);
            }
            autoCommitted = true;
        }
    }

    const mergeRes = await runGit(probe.repoRoot, [
        '-c', 'user.name=Blueprint',
        '-c', 'user.email=blueprint@vcpchat.local',
        'merge', '--no-ff', branch, '-m', `blueprint: merge ${nodeCode || ''} ${nodeName || branch}`.trim(),
    ], 30000);

    if (!mergeRes.ok) {
        await runGit(probe.repoRoot, ['merge', '--abort']);
        throw new Error(`合并分支 ${branch} 发生冲突或失败，已自动回退保持主工作区干净：${mergeRes.stderr || mergeRes.stdout || mergeRes.error}`);
    }

    const mergedCommitRes = await runGit(probe.repoRoot, ['rev-parse', 'HEAD']);
    let removed = false;
    if (removeAfterMerge) {
        const rmRes = await removeNodeWorktree({
            workspacePath,
            worktreePath,
            branch,
            deleteBranch: true,
        });
        removed = rmRes.removed;
    }

    return {
        merged: true,
        autoCommitted,
        branch,
        mergedCommit: mergedCommitRes.ok ? mergedCommitRes.stdout : '',
        removed,
    };
}

/** 清理节点关联的 git worktree 与可选分支（安全校验绝不删工作区根目录）。 */
async function removeNodeWorktree({ workspacePath, worktreePath, branch = '', deleteBranch = false } = {}) {
    if (!workspacePath) return { removed: false };
    const wsAbs = path.resolve(workspacePath);
    let removed = false;
    const probe = await probeGitRepo(wsAbs).catch(() => null);

    if (worktreePath && isInsideDir(path.join(wsAbs, '.blueprint', 'worktrees'), worktreePath)) {
        const wtAbs = path.resolve(worktreePath);
        if (probe?.isGitRepo) {
            await runGit(probe.repoRoot, ['worktree', 'remove', '--force', wtAbs]);
            await runGit(probe.repoRoot, ['worktree', 'prune']);
        }
        if (await fs.pathExists(wtAbs)) {
            await fs.remove(wtAbs);
        }
        removed = true;
    }

    if (deleteBranch && branch && branch.startsWith('bp/') && probe?.isGitRepo) {
        await runGit(probe.repoRoot, ['branch', '-D', branch]);
    }

    return { removed };
}

function getDefaultForgeService() {
    try {
        return require('../../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
    } catch {
        return null;
    }
}

/** 自动为编码节点创建（或校验复用）独立 V 工程 projectId，并登记施工话题。 */
async function ensureNodeForgeProject({
    work,
    node,
    worktreeRelPath = '',
    workspaceService = null,
    forgeService = null,
} = {}) {
    const pf = forgeService || getDefaultForgeService();
    if (!pf?.processToolCall) {
        return { ok: false, forgeProjectId: node?.forgeProjectId || null, reason: '本机 ProjectForge 服务不可用' };
    }
    try {
        if (typeof pf.ensureRuntime === 'function') {
            pf.ensureRuntime({
                services: { workspaceService: workspaceService || undefined },
                logger: console,
            });
        }
        const maid = node?.agentName || node?.agentId || 'Blueprint';
        const existingId = typeof node?.forgeProjectId === 'string' ? node.forgeProjectId.trim() : '';
        if (existingId) {
            try {
                await pf.processToolCall({ command: 'GetProject', projectId: existingId }, { maid });
                return { ok: true, forgeProjectId: existingId, reused: true, reason: '' };
            } catch {
                // 原工程不存在则下方重建
            }
        }

        const wsRef = work?.workspace?.id || work?.workspace?.alias || work?.workspace?.path;
        if (!wsRef) {
            return { ok: false, forgeProjectId: null, reason: '缺少有效工作区标识，无法自动创建 V 工程' };
        }
        const title = `[蓝图:${work.name}] ${node.code ? `${node.code} ` : ''}${node.name}`.trim();
        const createArgs = {
            command: 'CreateProject',
            name: title.slice(0, 180),
            workspace: wsRef,
            ...(worktreeRelPath ? { dir: worktreeRelPath } : {}),
            todos: [node.description ? `完成契约：${node.description.slice(0, 120)}` : `完成节点「${node.name}」编码交付`],
        };
        const created = await pf.processToolCall(createArgs, { maid });
        const createdProj = created?.details?.project || created?.data?.project || created?.project || null;
        const createdId = createdProj?.id || '';
        if (!createdId) {
            return { ok: false, forgeProjectId: null, reason: 'V 工程创建未返回 projectId' };
        }
        if (node?.topicId) {
            await pf.processToolCall({
                command: 'RegisterWorkTopic',
                projectId: createdId,
                topicId: node.topicId,
            }, { maid }).catch(() => {});
        }
        return {
            ok: true,
            forgeProjectId: createdId,
            reused: false,
            forgeRoot: createdProj?.root || '',
            reason: '',
        };
    } catch (error) {
        return {
            ok: false,
            forgeProjectId: node?.forgeProjectId || null,
            reason: `自动绑定 V 工程失败：${error?.message || error}`,
        };
    }
}

/** 节点完成时自动验收关联 V 工程（ProjectForge acceptProject），异常隔离不阻塞结项主流程。 */
async function acceptNodeForgeProject({
    forgeProjectId = '',
    signature = 'Blueprint',
    workspaceService = null,
    forgeService = null,
} = {}) {
    const cleanId = typeof forgeProjectId === 'string' ? forgeProjectId.trim() : '';
    if (!cleanId) return { ok: true, skipped: true, forgeProjectId: null, reason: '' };
    const pf = forgeService || getDefaultForgeService();
    if (!pf?.gui?.acceptProject && !pf?.processToolCall) {
        return { ok: false, forgeProjectId: cleanId, reason: '本机 ProjectForge 服务不可用' };
    }
    try {
        if (typeof pf.ensureRuntime === 'function') {
            pf.ensureRuntime({
                services: { workspaceService: workspaceService || undefined },
                logger: console,
            });
        }
        const sig = typeof signature === 'string' && signature.trim() ? signature.trim() : 'Blueprint';
        if (typeof pf.gui?.acceptProject === 'function') {
            await pf.gui.acceptProject(cleanId, sig);
        } else {
            await pf.processToolCall({ command: 'AcceptProject', projectId: cleanId, signature: sig }, { maid: sig });
        }
        return { ok: true, skipped: false, forgeProjectId: cleanId, reason: '' };
    } catch (error) {
        return {
            ok: false,
            skipped: false,
            forgeProjectId: cleanId,
            reason: `V 工程验收失败：${error?.message || error}`,
        };
    }
}

/** 删除节点时同步删除其独占的 V 工程（ProjectForge deleteProject），异常隔离不阻塞删节点。 */
async function deleteNodeForgeProject({
    forgeProjectId = '',
    maid = 'Blueprint',
    workspaceService = null,
    forgeService = null,
} = {}) {
    const cleanId = typeof forgeProjectId === 'string' ? forgeProjectId.trim() : '';
    if (!cleanId) return { ok: true, skipped: true, forgeProjectId: null, reason: '' };
    const pf = forgeService || getDefaultForgeService();
    if (!pf?.gui?.deleteProject && !pf?.processToolCall) {
        return { ok: false, forgeProjectId: cleanId, reason: '本机 ProjectForge 服务不可用' };
    }
    try {
        if (typeof pf.ensureRuntime === 'function') {
            pf.ensureRuntime({
                services: { workspaceService: workspaceService || undefined },
                logger: console,
            });
        }
        const cleanMaid = typeof maid === 'string' && maid.trim() ? maid.trim() : 'Blueprint';
        if (typeof pf.gui?.deleteProject === 'function') {
            await pf.gui.deleteProject(cleanId, cleanMaid);
        } else {
            await pf.processToolCall({ command: 'DeleteProject', projectId: cleanId }, { maid: cleanMaid });
        }
        return { ok: true, skipped: false, forgeProjectId: cleanId, reason: '' };
    } catch (error) {
        const msg = String(error?.message || error);
        if (/not found|不存在|未找到/i.test(msg)) {
            return { ok: true, alreadyGone: true, forgeProjectId: cleanId, reason: '' };
        }
        return {
            ok: false,
            skipped: false,
            forgeProjectId: cleanId,
            reason: `删除 V 工程失败：${msg}`,
        };
    }
}

/**
 * 为节点执行 S2.3 隔离判定与按需落盘（git worktree + ProjectForge projectId）。
 * 始终保持幂等；非编码节点不会产生任何副作用或多余目录。
 */
async function provisionNodeIsolation({
    work,
    node,
    workspaceService = null,
    forgeService = null,
} = {}) {
    const decision = shouldUseCodeIsolation(work, node);
    const prev = normalizeIsolationConfig(node?.isolation);
    if (!decision.useIsolation) {
        return {
            enabled: false,
            worktreePath: null,
            forgeProjectId: node?.forgeProjectId || null,
            isolation: {
                ...prev,
                status: prev.status === 'merged' ? 'merged' : 'none',
                reason: decision.reason,
            },
        };
    }

    const wtRes = await ensureNodeWorktree({
        workspacePath: work.workspace.path,
        workId: work.id,
        nodeId: node.id,
        nodeCode: node.code || '',
    });

    const forgeRes = await ensureNodeForgeProject({
        work,
        node,
        worktreeRelPath: wtRes.ok ? wtRes.worktreeRelPath : '',
        workspaceService,
        forgeService,
    });

    const finalWorktreePath = wtRes.ok ? wtRes.worktreePath : null;
    const finalForgeId = forgeRes.forgeProjectId || node?.forgeProjectId || null;
    const reasons = [decision.reason, wtRes.reason, forgeRes.reason].filter(Boolean);

    return {
        enabled: true,
        worktreePath: finalWorktreePath,
        forgeProjectId: finalForgeId,
        isolation: {
            mode: prev.mode,
            status: wtRes.ok ? 'ready' : 'unavailable',
            branch: wtRes.branch || prev.branch || '',
            worktreeRelPath: wtRes.ok ? wtRes.worktreeRelPath : '',
            baseCommit: wtRes.baseCommit || prev.baseCommit || '',
            lastMergedAt: prev.lastMergedAt || null,
            reason: reasons.join('；'),
        },
    };
}

module.exports = {
    ISOLATION_MODES,
    ISOLATION_STATUSES,
    normalizeIsolationConfig,
    shouldUseCodeIsolation,
    probeGitRepo,
    listGitWorktrees,
    ensureNodeWorktree,
    getNodeWorktreeStatus,
    mergeNodeWorktree,
    removeNodeWorktree,
    ensureNodeForgeProject,
    acceptNodeForgeProject,
    deleteNodeForgeProject,
    provisionNodeIsolation,
};
