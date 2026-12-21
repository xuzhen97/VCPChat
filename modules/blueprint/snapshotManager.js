'use strict';

// M3 非侵入式轮次快照管理器（CC BY-NC-SA 4.0 原创实现）：
// - 使用独立的 <workspace>/.blueprint/snapshots.git（GIT_DIR + GIT_WORK_TREE）记录工作区快照
// - 完全不触碰用户工作区自带的 .git 目录与暂存区
// - 自动排除 .git / .blueprint / node_modules / 大体积媒体与归档文件

const { execFile } = require('child_process');
const fs = require('fs-extra');
const path = require('path');

const SNAPSHOT_DIR_NAME = 'snapshots.git';
const DEFAULT_EXCLUDES = [
    '.git/',
    '.blueprint/',
    '.projectforge/',
    'node_modules/',
    '.venv/',
    'dist/',
    'build/',
    'target/',
    '*.mp4',
    '*.mov',
    '*.avi',
    '*.mkv',
    '*.zip',
    '*.7z',
    '*.tar.gz',
    '*.exe',
    '*.dll',
    '*.dmg',
];

function getSnapshotGitDir(workspacePath) {
    return path.join(path.resolve(workspacePath), '.blueprint', SNAPSHOT_DIR_NAME);
}

function runGit(args, { workspacePath, gitDir, timeoutMs = 15000 } = {}) {
    return new Promise((resolve, reject) => {
        execFile('git', args, {
            cwd: path.resolve(workspacePath),
            env: {
                ...process.env,
                GIT_DIR: gitDir,
                GIT_WORK_TREE: path.resolve(workspacePath),
                GIT_AUTHOR_NAME: 'Blueprint Snapshot',
                GIT_AUTHOR_EMAIL: 'snapshot@vcpchat.local',
                GIT_COMMITTER_NAME: 'Blueprint Snapshot',
                GIT_COMMITTER_EMAIL: 'snapshot@vcpchat.local',
            },
            timeout: timeoutMs,
            windowsHide: true,
            maxBuffer: 4 * 1024 * 1024,
        }, (err, stdout, stderr) => {
            if (err) {
                const msg = (stderr || stdout || err.message || '').trim();
                const wrapped = new Error(msg || `git ${args[0]} failed`);
                wrapped.code = err.code;
                wrapped.stdout = stdout;
                wrapped.stderr = stderr;
                reject(wrapped);
                return;
            }
            resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

async function ensureSnapshotRepo(workspacePath) {
    const resolvedWs = path.resolve(workspacePath);
    const gitDir = getSnapshotGitDir(resolvedWs);
    await fs.ensureDir(path.dirname(gitDir));
    if (!await fs.pathExists(path.join(gitDir, 'HEAD'))) {
        await new Promise((resolve, reject) => {
            execFile('git', ['init', '--bare', gitDir], {
                cwd: resolvedWs,
                windowsHide: true,
                timeout: 10000,
            }, (err, stdout, stderr) => {
                if (err) reject(new Error((stderr || stdout || err.message).trim()));
                else resolve();
            });
        });
    }
    const excludePath = path.join(gitDir, 'info', 'exclude');
    await fs.ensureDir(path.dirname(excludePath));
    await fs.writeFile(excludePath, `${DEFAULT_EXCLUDES.join('\n')}\n`, 'utf8');
    return gitDir;
}

async function captureSnapshot({ workspacePath, label = 'snapshot' } = {}) {
    if (!workspacePath) throw new TypeError('workspacePath 不能为空');
    const resolvedWs = path.resolve(workspacePath);
    const gitDir = await ensureSnapshotRepo(resolvedWs);
    const cleanLabel = String(label || 'snapshot').replace(/[\r\n]+/g, ' ').trim().slice(0, 140) || 'snapshot';

    await runGit(['add', '-A'], { workspacePath: resolvedWs, gitDir });
    let hasChanges = true;
    try {
        await runGit(['diff', '--cached', '--quiet'], { workspacePath: resolvedWs, gitDir });
        hasChanges = false;
    } catch {
        hasChanges = true;
    }
    if (!hasChanges) {
        return { created: false, commit: '', label: cleanLabel };
    }
    await runGit(['commit', '-m', cleanLabel], { workspacePath: resolvedWs, gitDir });
    const rev = await runGit(['rev-parse', '--short', 'HEAD'], { workspacePath: resolvedWs, gitDir });
    return {
        created: true,
        commit: rev.stdout.trim(),
        label: cleanLabel,
    };
}

async function listSnapshots({ workspacePath, limit = 30 } = {}) {
    if (!workspacePath) return [];
    const resolvedWs = path.resolve(workspacePath);
    const gitDir = getSnapshotGitDir(resolvedWs);
    if (!await fs.pathExists(path.join(gitDir, 'HEAD'))) return [];
    const maxCount = Math.max(1, Math.min(200, Number.parseInt(limit, 10) || 30));
    try {
        const res = await runGit(
            ['log', `-n`, String(maxCount), '--pretty=format:%h%x09%ct%x09%s'],
            { workspacePath: resolvedWs, gitDir },
        );
        return res.stdout
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => {
                const [commit, ts, ...rest] = line.split('\t');
                return {
                    commit: (commit || '').trim(),
                    timestamp: Number(ts) ? Number(ts) * 1000 : 0,
                    label: rest.join('\t').trim(),
                };
            });
    } catch {
        return [];
    }
}

async function diffSnapshot({ workspacePath, commit } = {}) {
    if (!workspacePath || !commit) return '';
    const resolvedWs = path.resolve(workspacePath);
    const gitDir = getSnapshotGitDir(resolvedWs);
    if (!await fs.pathExists(path.join(gitDir, 'HEAD'))) return '';
    const cleanCommit = String(commit).trim();
    if (!/^[a-fA-F0-9]{4,40}$/.test(cleanCommit)) {
        throw new TypeError('无效的快照 commit 标识');
    }
    const res = await runGit(['show', '--stat', '--oneline', cleanCommit], { workspacePath: resolvedWs, gitDir });
    return res.stdout.trim();
}

module.exports = {
    SNAPSHOT_DIR_NAME,
    getSnapshotGitDir,
    ensureSnapshotRepo,
    captureSnapshot,
    listSnapshots,
    diffSnapshot,
};
