// 蓝图工作台 S2.3 单测：编码节点三层隔离（自动识别 + git worktree 创建/状态/合并/清理 + ProjectForge 绑定）。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const {
    ISOLATION_MODES,
    ISOLATION_STATUSES,
    normalizeIsolationConfig,
    shouldUseCodeIsolation,
    probeGitRepo,
    ensureNodeWorktree,
    getNodeWorktreeStatus,
    mergeNodeWorktree,
    removeNodeWorktree,
    provisionNodeIsolation,
} = require('../modules/blueprint/worktreeManager.js');

function gitExec(cwd, args) {
    return new Promise((resolve, reject) => {
        execFile('git', args, { cwd, windowsHide: true, encoding: 'utf8' }, (err, stdout = '', stderr = '') => {
            if (err) {
                reject(new Error(`git ${args.join(' ')} failed: ${stderr || err.message}`));
                return;
            }
            resolve(String(stdout).trim());
        });
    });
}

test('shouldUseCodeIsolation 自动识别编码/代码制品/外部写入节点与非编码文档节点', () => {
    assert.deepEqual([...ISOLATION_MODES], ['auto', 'isolated', 'shared']);
    assert.ok(ISOLATION_STATUSES.has('ready'));
    assert.deepEqual(normalizeIsolationConfig({ mode: 'invalid', status: 'bad' }), {
        mode: 'auto',
        status: 'none',
        branch: '',
        worktreeRelPath: '',
        baseCommit: '',
        lastMergedAt: null,
        reason: '',
    });

    const work = {
        id: 'work_1',
        name: '格斗游戏',
        artifacts: [
            { id: 'art_code_1', kind: 'code', ownerNodeId: 'node_by_artifact' },
            { id: 'art_doc_1', kind: 'doc', ownerNodeId: 'node_story' },
        ],
    };

    assert.equal(shouldUseCodeIsolation(work, { id: 'node_root', role: 'root', name: '前端编码' }).useIsolation, false);
    assert.equal(shouldUseCodeIsolation(work, { id: 'node_story', name: '故事与世界观', description: '撰写剧情设定' }).useIsolation, false);
    assert.equal(shouldUseCodeIsolation(work, {
        id: 'node_art_ext',
        name: '美术设计',
        description: '输出视觉色板规范',
        nodeType: 'external',
        external: { mode: 'write' },
    }).useIsolation, false);

    assert.equal(shouldUseCodeIsolation(work, {
        id: 'node_hud',
        name: '战斗 HUD 开发',
        description: '实现血条与按键响应',
    }).useIsolation, true);
    assert.equal(shouldUseCodeIsolation(work, {
        id: 'node_by_artifact',
        name: '产出汇总',
        description: '常规任务',
    }).useIsolation, true);
    assert.equal(shouldUseCodeIsolation(work, {
        id: 'node_ext_write',
        name: '核心系统',
        description: '整理逻辑',
        nodeType: 'external',
        external: { mode: 'write' },
    }).useIsolation, true);

    // 手动覆盖优先于自动识别
    assert.equal(shouldUseCodeIsolation(work, {
        id: 'node_forced_shared',
        name: '前端编码重构',
        isolation: { mode: 'shared' },
    }).useIsolation, false);
    assert.equal(shouldUseCodeIsolation(work, {
        id: 'node_forced_iso',
        name: '文案策划',
        isolation: { mode: 'isolated' },
    }).useIsolation, true);
});

test('非 Git 工作区平滑降级为 unavailable，同时自动绑定独立 ProjectForge projectId 并支持复用', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-wt-nogit-'));
    try {
        const calls = [];
        const forgeService = {
            ensureRuntime() {},
            async processToolCall(args, ctx) {
                calls.push({ args, ctx });
                if (args.command === 'CreateProject') {
                    return {
                        content: [{ type: 'text', text: 'created' }],
                        details: { project: { id: 'pf_auto_99', root: path.join(tmpDir, 'src') } },
                    };
                }
                if (args.command === 'GetProject') {
                    return { details: { project: { id: args.projectId } } };
                }
                if (args.command === 'RegisterWorkTopic') {
                    return { details: { registered: true } };
                }
                throw new Error(`unexpected command: ${args.command}`);
            },
        };

        const work = {
            id: 'work_nogit',
            name: '原型测试',
            workspace: { id: 'ws_nogit', alias: 'NoGit', path: tmpDir },
        };
        const codeNode = {
            id: 'node_dev_1',
            code: 'N1',
            name: '战斗系统编码',
            description: '实现连招状态机',
            topicId: 'topic_dev_1',
            agentName: 'Codex',
            isolation: { mode: 'auto' },
        };

        const first = await provisionNodeIsolation({ work, node: codeNode, forgeService });
        assert.equal(first.enabled, true);
        assert.equal(first.worktreePath, null);
        assert.equal(first.forgeProjectId, 'pf_auto_99');
        assert.equal(first.isolation.status, 'unavailable');
        assert.match(first.isolation.reason, /Git/);
        assert.equal(calls.some((c) => c.args.command === 'CreateProject'), true);
        assert.equal(calls.some((c) => c.args.command === 'RegisterWorkTopic' && c.args.projectId === 'pf_auto_99' && c.args.topicId === 'topic_dev_1'), true);

        calls.length = 0;
        const second = await provisionNodeIsolation({
            work,
            node: { ...codeNode, forgeProjectId: first.forgeProjectId },
            forgeService,
        });
        assert.equal(second.forgeProjectId, 'pf_auto_99');
        assert.equal(calls.some((c) => c.args.command === 'GetProject' && c.args.projectId === 'pf_auto_99'), true);
        assert.equal(calls.some((c) => c.args.command === 'CreateProject'), false);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('Git 仓库中完成 worktree 幂等创建、改动查询、自动提交合并回主分支与安全清理（含冲突回滚）', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-wt-git-'));
    try {
        await gitExec(repoDir, ['init']);
        await fs.writeFile(path.join(repoDir, 'README.md'), '# Fight Game\n', 'utf8');
        await gitExec(repoDir, ['add', '.']);
        await gitExec(repoDir, ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'init']);

        const probe = await probeGitRepo(repoDir);
        assert.equal(probe.isGitRepo, true);
        assert.equal(probe.hasHeadCommit, true);

        const forgeCalls = [];
        const forgeService = {
            ensureRuntime() {},
            async processToolCall(args) {
                forgeCalls.push(args);
                if (args.command === 'CreateProject') {
                    return { details: { project: { id: 'pf_git_1', root: repoDir } } };
                }
                return { details: { ok: true } };
            },
        };

        const work = {
            id: 'work_alpha1',
            name: '格斗引擎',
            workspace: { id: 'ws_git', alias: 'FightRepo', path: repoDir },
        };
        const node = {
            id: 'node_combat_js',
            code: 'N2',
            name: '编写核心战斗模块',
            description: '实现 src/combat.js',
            topicId: 'topic_n2',
            isolation: { mode: 'auto' },
        };

        const res1 = await provisionNodeIsolation({ work, node, forgeService });
        assert.equal(res1.enabled, true);
        assert.equal(res1.isolation.status, 'ready');
        assert.equal(res1.forgeProjectId, 'pf_git_1');
        assert.ok(res1.worktreePath.endsWith(path.join('.blueprint', 'worktrees', 'node_combat_js')));
        assert.match(res1.isolation.branch, /^bp\/alpha1\/n2$/);
        const createProjCall = forgeCalls.find((c) => c.command === 'CreateProject');
        assert.equal(createProjCall.dir, '.blueprint/worktrees/node_combat_js');

        // 幂等复用 worktree
        const reused = await ensureNodeWorktree({
            workspacePath: repoDir,
            workId: work.id,
            nodeId: node.id,
            nodeCode: node.code,
        });
        assert.equal(reused.ok, true);
        assert.equal(reused.reused, true);
        assert.equal(reused.worktreePath, res1.worktreePath);

        // 在 worktree 内写新代码文件，主工作区此时不应看见该文件
        await fs.mkdir(path.join(res1.worktreePath, 'src'), { recursive: true });
        await fs.writeFile(path.join(res1.worktreePath, 'src', 'combat.js'), 'export const dmg = 42;\n', 'utf8');
        await assert.rejects(() => fs.access(path.join(repoDir, 'src', 'combat.js')));

        const status = await getNodeWorktreeStatus({
            workspacePath: repoDir,
            worktreePath: res1.worktreePath,
            branch: res1.isolation.branch,
            baseCommit: res1.isolation.baseCommit,
        });
        assert.equal(status.exists, true);
        assert.equal(status.hasChanges, true);
        assert.ok(status.dirtyCount >= 1);

        // 合并回主工作区并清理 worktree + 分支
        const merged = await mergeNodeWorktree({
            workspacePath: repoDir,
            worktreePath: res1.worktreePath,
            branch: res1.isolation.branch,
            nodeName: node.name,
            nodeCode: node.code,
            removeAfterMerge: true,
        });
        assert.equal(merged.merged, true);
        assert.equal(merged.autoCommitted, true);
        assert.equal(merged.removed, true);
        assert.ok(merged.mergedCommit);
        const mergedFile = await fs.readFile(path.join(repoDir, 'src', 'combat.js'), 'utf8');
        assert.equal(mergedFile, 'export const dmg = 42;\n');
        await assert.rejects(() => fs.access(res1.worktreePath));

        // 冲突场景：merge --abort 自动恢复，主工作区保持干净
        const wtConflict = await ensureNodeWorktree({
            workspacePath: repoDir,
            workId: work.id,
            nodeId: 'node_conflict',
            nodeCode: 'N3',
        });
        assert.equal(wtConflict.ok, true);
        await fs.writeFile(path.join(wtConflict.worktreePath, 'README.md'), '# Branch Side\n', 'utf8');
        await fs.writeFile(path.join(repoDir, 'README.md'), '# Main Side\n', 'utf8');
        await gitExec(repoDir, ['add', 'README.md']);
        await gitExec(repoDir, ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'main change']);

        await assert.rejects(
            () => mergeNodeWorktree({
                workspacePath: repoDir,
                worktreePath: wtConflict.worktreePath,
                branch: wtConflict.branch,
                nodeCode: 'N3',
            }),
            /冲突|失败/
        );
        const mainAfterAbort = await gitExec(repoDir, ['status', '--porcelain', '--', '.', ':!.blueprint']);
        assert.equal(mainAfterAbort, '');
        assert.equal(await fs.readFile(path.join(repoDir, 'README.md'), 'utf8'), '# Main Side\n');

        const cleaned = await removeNodeWorktree({
            workspacePath: repoDir,
            worktreePath: wtConflict.worktreePath,
            branch: wtConflict.branch,
            deleteBranch: true,
        });
        assert.equal(cleaned.removed, true);
    } finally {
        await fs.rm(repoDir, { recursive: true, force: true });
    }
});

test('acceptNodeForgeProject 与 deleteNodeForgeProject 调用 ProjectForge gui 接口并安全处理缺省与已删除工程', async () => {
    const { acceptNodeForgeProject, deleteNodeForgeProject } = require('../modules/blueprint/worktreeManager.js');
    const calls = [];
    const mockForge = {
        ensureRuntime() {},
        gui: {
            async acceptProject(id, sig) {
                calls.push({ op: 'accept', id, sig });
            },
            async deleteProject(id, maid) {
                calls.push({ op: 'delete', id, maid });
                if (id === 'pf_gone') throw new Error('Project not found');
            },
        },
    };

    const skipRes = await acceptNodeForgeProject({ forgeProjectId: '', forgeService: mockForge });
    assert.equal(skipRes.ok, true);
    assert.equal(skipRes.skipped, true);

    const accRes = await acceptNodeForgeProject({ forgeProjectId: 'pf_1', signature: '银月', forgeService: mockForge });
    assert.equal(accRes.ok, true);
    assert.equal(accRes.skipped, false);

    const delRes = await deleteNodeForgeProject({ forgeProjectId: 'pf_1', maid: '银月', forgeService: mockForge });
    assert.equal(delRes.ok, true);

    const goneRes = await deleteNodeForgeProject({ forgeProjectId: 'pf_gone', forgeService: mockForge });
    assert.equal(goneRes.ok, true);
    assert.equal(goneRes.alreadyGone, true);

    assert.deepEqual(calls, [
        { op: 'accept', id: 'pf_1', sig: '银月' },
        { op: 'delete', id: 'pf_1', maid: '银月' },
        { op: 'delete', id: 'pf_gone', maid: 'Blueprint' },
    ]);
});
