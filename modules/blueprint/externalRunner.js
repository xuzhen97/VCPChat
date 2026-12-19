'use strict';

/**
 * 蓝图模块本地外部执行器底座（S2.1）
 *
 * Adapted from VCPToolBox Plugin/AICodeWorker (CC BY-NC-SA 4.0)
 * Rewritten for VCPChat Blueprint module local execution with:
 * - Windows 进程树清理（taskkill /PID <pid> /T /F）与 POSIX 进程组清理（process.kill(-pid)）
 * - windowsHide: true 防黑框弹出，Windows .cmd/.bat CLI 自动识别安全拉起
 * - allowedRoots 严格路径边界校验（realpath 防 symlink 越权）
 * - 文件持久化台账（meta/<jobId>.json、output/<jobId>.txt、logs/<jobId>.log）与密钥脱敏
 * - 并发上限（默认 1）FIFO 排队调度、超时强杀、队列/运行态取消与环境变量隔离
 */

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');

const JOB_MODES = Object.freeze(['analyze', 'patch', 'write']);
const JOB_STATUSES = Object.freeze(['queued', 'running', 'completed', 'failed', 'timeout', 'canceled']);
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'timeout', 'canceled']);

const DEFAULT_SENSITIVE_ENV_KEYS = [
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_BASE_URL',
    'GOOGLE_API_KEY',
    'GEMINI_API_KEY',
];

const SECRET_PATTERNS = [
    /(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GOOGLE_API_KEY|GEMINI_API_KEY|MINIMAX_API_KEY|MCODE_PROVIDER_API_KEY|x-api-key)\s*[=:]\s*["']?[A-Za-z0-9\-_.+/]{8,}["']?/gi,
    /Authorization\s*:\s*\S{8,}/gi,
    /Bearer\s+[A-Za-z0-9\-_.~+/]+=*/g,
    /sk-[A-Za-z0-9\-_]{16,}/g,
    /\b(?:password|token|secret)\b\s*[=:]\s*\S{6,}/gi,
];

function redactSecrets(text) {
    if (!text || typeof text !== 'string') return '';
    let out = text;
    for (const re of SECRET_PATTERNS) {
        out = out.replace(re, '***MASKED***');
    }
    return out;
}

function generateJobId() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const rand = crypto.randomBytes(3).toString('hex');
    return `job_${stamp}_${rand}`;
}

function resolveRealSync(targetPath) {
    const resolved = path.resolve(targetPath);
    try {
        return fs.realpathSync.native(resolved);
    } catch {
        return resolved;
    }
}

function isPathInsideRoot(targetPath, rootPath) {
    const realTarget = resolveRealSync(targetPath);
    const realRoot = resolveRealSync(rootPath);
    const rel = path.relative(realRoot, realTarget);
    return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function assertAllowedWorkingDir(cwd, allowedRoots = []) {
    if (typeof cwd !== 'string' || !cwd.trim()) {
        throw new Error('外部执行器缺少有效的 cwd 工作目录');
    }
    const resolvedCwd = path.resolve(cwd.trim());
    if (!fs.existsSync(resolvedCwd)) {
        throw new Error(`外部执行目录不存在：${resolvedCwd}`);
    }
    const stat = fs.statSync(resolvedCwd);
    if (!stat.isDirectory()) {
        throw new Error(`外部执行路径不是目录：${resolvedCwd}`);
    }
    const roots = Array.isArray(allowedRoots) ? allowedRoots.filter((r) => typeof r === 'string' && r.trim()) : [];
    if (roots.length === 0) {
        throw new Error('外部执行器未配置 allowedRoots 白名单，拒绝执行');
    }
    const allowed = roots.some((root) => isPathInsideRoot(resolvedCwd, root));
    if (!allowed) {
        throw new Error(`执行目录超出允许边界（allowedRoots）：${resolvedCwd}`);
    }
    return resolveRealSync(resolvedCwd);
}

function getExtraCliSearchDirs(env = process.env) {
    const extras = [];
    if (process.platform === 'win32') {
        const localAppData = env?.LOCALAPPDATA || process.env.LOCALAPPDATA || '';
        const userProfile = env?.USERPROFILE || process.env.USERPROFILE || '';
        const appData = env?.APPDATA || process.env.APPDATA || '';
        if (localAppData) extras.push(path.join(localAppData, 'agy', 'bin'));
        if (userProfile) {
            extras.push(path.join(userProfile, '.minimax-code'));
            extras.push(path.join(userProfile, '.local', 'bin'));
        }
        if (appData) extras.push(path.join(appData, 'npm'));
    } else {
        const home = env?.HOME || process.env.HOME || '';
        if (home) {
            extras.push(path.join(home, '.minimax-code'));
            extras.push(path.join(home, '.local', 'bin'));
        }
    }
    return extras;
}

function buildIsolatedEnv({
    baseEnv = process.env,
    envOverrides = {},
    stripHostApiKeys = true,
    proxyUrl = '',
} = {}) {
    const cleanEnv = { ...(baseEnv || {}) };
    if (stripHostApiKeys) {
        for (const key of DEFAULT_SENSITIVE_ENV_KEYS) {
            delete cleanEnv[key];
        }
    }
    cleanEnv.LANG = cleanEnv.LANG || 'C.UTF-8';
    cleanEnv.LC_ALL = cleanEnv.LC_ALL || 'C.UTF-8';
    cleanEnv.no_proxy = cleanEnv.no_proxy || 'localhost,127.0.0.1';
    cleanEnv.NO_PROXY = cleanEnv.NO_PROXY || 'localhost,127.0.0.1';

    const cleanProxy = typeof proxyUrl === 'string' ? proxyUrl.trim() : '';
    if (cleanProxy) {
        cleanEnv.http_proxy = cleanProxy;
        cleanEnv.https_proxy = cleanProxy;
        cleanEnv.HTTP_PROXY = cleanProxy;
        cleanEnv.HTTPS_PROXY = cleanProxy;
    }

    if (envOverrides && typeof envOverrides === 'object') {
        for (const [k, v] of Object.entries(envOverrides)) {
            if (typeof k !== 'string' || !k) continue;
            if (v === undefined || v === null) delete cleanEnv[k];
            else cleanEnv[k] = String(v);
        }
    }
    return cleanEnv;
}

function resolveExecutablePath(command, env = process.env) {
    if (typeof command !== 'string' || !command.trim()) {
        return { found: false, resolved: '', isWindowsBatch: false };
    }
    const raw = command.trim();
    const isWin = process.platform === 'win32';
    const hasSep = raw.includes('/') || raw.includes('\\');
    const pathExts = isWin
        ? (env?.PATHEXT || process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
        : [''];

    const checkCandidate = (candidate) => {
        try {
            if (!fs.existsSync(candidate)) return false;
            const st = fs.statSync(candidate);
            return st.isFile();
        } catch {
            return false;
        }
    };

    if (hasSep) {
        const abs = path.resolve(raw);
        if (checkCandidate(abs)) {
            return { found: true, resolved: abs, isWindowsBatch: isWin && /\.(cmd|bat)$/i.test(abs) };
        }
        if (isWin && !path.extname(abs)) {
            for (const ext of pathExts) {
                const withExt = `${abs}${ext}`;
                if (checkCandidate(withExt)) {
                    return { found: true, resolved: withExt, isWindowsBatch: /\.(cmd|bat)$/i.test(withExt) };
                }
            }
        }
        return { found: false, resolved: abs, isWindowsBatch: false };
    }

    const rawDirs = String(env?.PATH || env?.Path || process.env.PATH || '')
        .split(path.delimiter)
        .map((d) => d.trim().replace(/^"|"$/g, ''))
        .filter(Boolean);
    const pathDirs = [...new Set([...rawDirs, ...getExtraCliSearchDirs(env)])];

    for (const dir of pathDirs) {
        const base = path.join(dir, raw);
        if (!isWin || path.extname(raw)) {
            if (checkCandidate(base)) {
                return { found: true, resolved: base, isWindowsBatch: isWin && /\.(cmd|bat)$/i.test(base) };
            }
        } else {
            for (const ext of pathExts) {
                const candidate = `${base}${ext}`;
                if (checkCandidate(candidate)) {
                    return { found: true, resolved: candidate, isWindowsBatch: /\.(cmd|bat)$/i.test(candidate) };
                }
            }
        }
    }
    return { found: false, resolved: raw, isWindowsBatch: false };
}

function isProcessAlive(pid) {
    const num = Number(pid);
    if (!Number.isInteger(num) || num <= 0) return false;
    try {
        process.kill(num, 0);
        return true;
    } catch (error) {
        return error?.code === 'EPERM';
    }
}

/** Windows 使用 taskkill /PID /T /F 清理整棵进程树，POSIX 使用负 PID 进程组。 */
function killProcessTree(pid, { platform = process.platform, signal = 'SIGKILL' } = {}) {
    const num = Number(pid);
    if (!Number.isInteger(num) || num <= 0) {
        return Promise.resolve({ ok: false, reason: 'invalid-pid' });
    }
    if (platform === 'win32') {
        return new Promise((resolve) => {
            let settled = false;
            const finish = (res) => {
                if (settled) return;
                settled = true;
                resolve(res);
            };
            try {
                const killer = spawn('taskkill', ['/PID', String(num), '/T', '/F'], {
                    windowsHide: true,
                    stdio: 'ignore',
                });
                const timer = setTimeout(() => {
                    try { process.kill(num, 'SIGKILL'); } catch {}
                    finish({ ok: false, reason: 'taskkill-timeout' });
                }, 4000);
                killer.once('error', () => {
                    clearTimeout(timer);
                    try { process.kill(num, 'SIGKILL'); } catch {}
                    finish({ ok: false, reason: 'taskkill-error' });
                });
                killer.once('close', (code) => {
                    clearTimeout(timer);
                    if (code !== 0) {
                        try { process.kill(num, 'SIGKILL'); } catch {}
                    }
                    finish({ ok: code === 0, code });
                });
            } catch {
                try { process.kill(num, 'SIGKILL'); } catch {}
                finish({ ok: false, reason: 'spawn-error' });
            }
        });
    }

    try {
        process.kill(-num, signal);
        return Promise.resolve({ ok: true, group: true });
    } catch {
        try {
            process.kill(num, signal);
            return Promise.resolve({ ok: true, group: false });
        } catch (error) {
            return Promise.resolve({ ok: false, reason: error?.code || 'kill-failed' });
        }
    }
}

async function readTailText(filePath, maxBytes = 16384) {
    let fh;
    try {
        const stat = await fsp.stat(filePath);
        if (!stat.isFile() || stat.size <= 0) return '';
        const cap = Math.max(0, Number(maxBytes) || 16384);
        const readSize = Math.min(stat.size, cap);
        const startOffset = Math.max(0, stat.size - readSize);
        fh = await fsp.open(filePath, 'r');
        const buf = Buffer.allocUnsafe(readSize);
        const { bytesRead } = await fh.read(buf, 0, readSize, startOffset);
        const prefix = startOffset > 0 ? '…(前面日志已略)\n' : '';
        return `${prefix}${buf.subarray(0, bytesRead).toString('utf8')}`;
    } catch {
        return '';
    } finally {
        if (fh !== undefined) await fh.close().catch(() => {});
    }
}

function writeJsonAtomicSync(filePath, data) {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = `${JSON.stringify(data, null, 2)}\n`;
    fs.writeFileSync(tmp, payload, 'utf8');
    try {
        fs.renameSync(tmp, filePath);
    } catch {
        try { fs.writeFileSync(filePath, payload, 'utf8'); } finally {
            try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
        }
    }
}

function quoteWindowsCmdArg(arg) {
    const str = String(arg ?? '');
    if (str === '') return '""';
    if (!/[\s"&|<>^()%!]/.test(str)) return str;
    return `"${str.replace(/"/g, '\\"')}"`;
}

function spawnWithBatchSupport(command, args, spawnOptions, isWindowsBatch) {
    if (process.platform === 'win32' && isWindowsBatch) {
        const comSpec = spawnOptions?.env?.ComSpec || process.env.ComSpec || 'cmd.exe';
        const commandLine = [command, ...(Array.isArray(args) ? args : [])]
            .map(quoteWindowsCmdArg)
            .join(' ');
        return spawn(comSpec, ['/d', '/s', '/c', `"${commandLine}"`], {
            ...spawnOptions,
            shell: false,
            windowsVerbatimArguments: true,
        });
    }
    return spawn(command, args, spawnOptions);
}

function checkCliBinary(command, { cwd = process.cwd(), env = process.env, versionArgs = ['--version'], timeoutMs = 4000, maxOutputBytes = 65536 } = {}) {
    const located = resolveExecutablePath(command, env);
    if (!located.found) {
        return Promise.resolve({
            available: false,
            command,
            resolvedPath: located.resolved,
            error: `未在本机 PATH 或指定路径找到命令：${command}`,
        });
    }
    return new Promise((resolve) => {
        let out = '';
        let err = '';
        let settled = false;
        const done = (payload) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(payload);
        };
        let child;
        try {
            child = spawnWithBatchSupport(located.resolved, versionArgs, {
                cwd,
                env,
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            }, located.isWindowsBatch);
        } catch (error) {
            done({
                available: false,
                command,
                resolvedPath: located.resolved,
                error: error?.message || String(error),
            });
            return;
        }
        const timer = setTimeout(() => {
            void killProcessTree(child.pid);
            done({
                available: false,
                command,
                resolvedPath: located.resolved,
                error: `自检超时 (${timeoutMs}ms)`,
            });
        }, timeoutMs);

        child.stdout?.on('data', (chunk) => { if (out.length < maxOutputBytes) out += String(chunk); });
        child.stderr?.on('data', (chunk) => { if (err.length < maxOutputBytes) err += String(chunk); });
        child.once('error', (error) => {
            done({
                available: false,
                command,
                resolvedPath: located.resolved,
                error: error?.message || String(error),
            });
        });
        child.once('close', (code) => {
            done({
                available: code === 0,
                command,
                resolvedPath: located.resolved,
                exitCode: code,
                versionOutput: (out || err).trim(),
                ...(code === 0 ? {} : { error: (err || out || `退出码 ${code}`).trim() }),
            });
        });
    });
}

/**
 * 创建模块本地外部执行器实例。
 * @param {object} options
 * @param {string} options.jobRoot - 任务 meta/output/logs 持久化根目录
 * @param {number} [options.maxConcurrent=1] - 并发上限（默认 1，超限 FIFO 排队）
 * @param {number} [options.defaultTimeoutSec=600] - 默认超时秒数
 * @param {boolean} [options.redact=true] - 查询日志与输出时自动脱敏密钥
 */
function createExternalRunner({
    jobRoot,
    maxConcurrent = 1,
    defaultTimeoutSec = 600,
    redact = true,
    onJobUpdated = null,
    onJobOutput = null,
    onJobFinished = null,
    logger = console,
} = {}) {
    if (typeof jobRoot !== 'string' || !jobRoot.trim()) {
        throw new TypeError('createExternalRunner 需要提供有效的 jobRoot');
    }
    const resolvedJobRoot = path.resolve(jobRoot.trim());
    const concurrencyLimit = Math.max(1, Number.parseInt(maxConcurrent, 10) || 1);
    const fallbackTimeoutSec = Math.max(1, Number.parseInt(defaultTimeoutSec, 10) || 600);

    const metaDir = path.join(resolvedJobRoot, 'meta');
    const outputDir = path.join(resolvedJobRoot, 'output');
    const logsDir = path.join(resolvedJobRoot, 'logs');
    const patchesDir = path.join(resolvedJobRoot, 'patches');
    for (const d of [metaDir, outputDir, logsDir, patchesDir]) {
        if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
    }

    const jobs = new Map(); // jobId -> { meta, command, args, cwd, env, timeoutSec, isWindowsBatch, child, outFd, logFd, timeoutTimer, canceled, timedOut, waiters }
    const queue = []; // jobId[]
    const active = new Map(); // jobId -> jobRecord
    const activeWatchers = new Set(); // () => void (cleanup detached job watchers on shutdown)

    function pathsFor(jobId) {
        return {
            metaPath: path.join(metaDir, `${jobId}.json`),
            outputPath: path.join(outputDir, `${jobId}.txt`),
            logPath: path.join(logsDir, `${jobId}.log`),
            patchPath: path.join(patchesDir, `${jobId}.patch`),
        };
    }

    function persistMeta(record) {
        const snapshot = { ...record.meta };
        writeJsonAtomicSync(record.paths.metaPath, snapshot);
        try {
            onJobUpdated?.(snapshot);
        } catch (err) {
            logger.warn?.('[ExternalRunner] onJobUpdated error:', err?.message || err);
        }
        return snapshot;
    }

    function settleWaiters(record, snapshot) {
        while (record.waiters.length > 0) {
            const resolve = record.waiters.shift();
            try { resolve(snapshot); } catch {}
        }
    }

    function closeFds(record) {
        if (record.outFd !== null && record.outFd !== undefined) {
            try { fs.closeSync(record.outFd); } catch {}
            record.outFd = null;
        }
        if (record.logFd !== null && record.logFd !== undefined) {
            try { fs.closeSync(record.logFd); } catch {}
            record.logFd = null;
        }
    }

    function startNextJob(record) {
        const nowIso = new Date().toISOString();
        record.meta.status = 'running';
        record.meta.startedAt = nowIso;
        record.meta.updatedAt = nowIso;

        const outFd = fs.openSync(record.paths.outputPath, 'a');
        const logFd = fs.openSync(record.paths.logPath, 'a');
        record.outFd = outFd;
        record.logFd = logFd;

        try {
            fs.writeSync(
                logFd,
                `[${nowIso}] spawn: ${record.command} ${record.args.join(' ')}\n[cwd] ${record.cwd}\n`,
                null,
                'utf8'
            );
        } catch {}

        const usePipeStdin = typeof record.stdinText === 'string' && record.stdinText.length > 0;
        const wantLiveOutput = typeof onJobOutput === 'function' || typeof record.onStdoutChunk === 'function';
        const useDetachedDirectFd = Boolean(record.detachable);
        const stdoutDecoder = wantLiveOutput ? new StringDecoder('utf8') : null;
        let tailOffset = 0;
        let tailTimer = null;
        const emitStdoutText = (textChunk) => {
            if (!textChunk) return;
            const snap = { ...record.meta };
            try { onJobOutput?.(snap, textChunk); } catch {}
            try { record.onStdoutChunk?.(textChunk, snap); } catch {}
        };
        const flushOutputTail = () => {
            if (!wantLiveOutput || !useDetachedDirectFd) return;
            try {
                const st = fs.statSync(record.paths.outputPath);
                if (st.size <= tailOffset) return;
                const deltaSize = st.size - tailOffset;
                const fh = fs.openSync(record.paths.outputPath, 'r');
                try {
                    const buf = Buffer.allocUnsafe(deltaSize);
                    const bytesRead = fs.readSync(fh, buf, 0, deltaSize, tailOffset);
                    tailOffset += bytesRead;
                    if (bytesRead > 0) {
                        const text = stdoutDecoder.write(buf.subarray(0, bytesRead));
                        if (text) emitStdoutText(text);
                    }
                } finally {
                    fs.closeSync(fh);
                }
            } catch {}
        };
        let child;
        try {
            child = spawnWithBatchSupport(record.command, record.args, {
                cwd: record.cwd,
                env: record.env,
                stdio: [usePipeStdin ? 'pipe' : 'ignore', (wantLiveOutput && !useDetachedDirectFd) ? 'pipe' : outFd, logFd],
                windowsHide: true,
                detached: useDetachedDirectFd || process.platform !== 'win32',
            }, Boolean(record.isWindowsBatch));
            if (wantLiveOutput && !useDetachedDirectFd && child.stdout) {
                child.stdout.on('data', (chunk) => {
                    if (record.outFd !== null && record.outFd !== undefined) {
                        try { fs.writeSync(record.outFd, chunk); } catch {}
                    }
                    const text = stdoutDecoder.write(chunk);
                    if (text) emitStdoutText(text);
                });
            } else if (wantLiveOutput && useDetachedDirectFd) {
                tailTimer = setInterval(flushOutputTail, 80);
                tailTimer.unref?.();
                record.tailTimer = tailTimer;
            }
            if (usePipeStdin && child.stdin) {
                child.stdin.on('error', () => {});
                child.stdin.end(record.stdinText, 'utf8');
            }
        } catch (error) {
            if (tailTimer) clearInterval(tailTimer);
            closeFds(record);
            const endIso = new Date().toISOString();
            record.meta.status = 'failed';
            record.meta.exitCode = 1;
            record.meta.error = error?.message || String(error);
            record.meta.completedAt = endIso;
            record.meta.updatedAt = endIso;
            const snapshot = persistMeta(record);
            settleWaiters(record, snapshot);
            try { onJobFinished?.(snapshot); } catch {}
            pumpQueue();
            return;
        }

        record.child = child;
        record.meta.pid = child.pid || null;
        persistMeta(record);
        active.set(record.meta.id, record);

        record.timeoutTimer = setTimeout(() => {
            if (record.canceled || TERMINAL_STATUSES.has(record.meta.status)) return;
            record.timedOut = true;
            if (child.pid) {
                void killProcessTree(child.pid);
            }
        }, record.timeoutSec * 1000);

        let finished = false;
        const onFinalize = (exitCode, signal, spawnError = null) => {
            if (finished) return;
            finished = true;
            if (record.detachedOnShutdown) {
                if (tailTimer) clearInterval(tailTimer);
                closeFds(record);
                return;
            }
            if (tailTimer) {
                clearInterval(tailTimer);
                record.tailTimer = null;
                flushOutputTail();
            }
            if (stdoutDecoder) {
                try {
                    const tail = stdoutDecoder.end();
                    if (tail) emitStdoutText(tail);
                } catch {}
            }
            if (record.timeoutTimer) {
                clearTimeout(record.timeoutTimer);
                record.timeoutTimer = null;
            }
            active.delete(record.meta.id);
            closeFds(record);

            const endIso = new Date().toISOString();
            let finalStatus = 'failed';
            if (record.canceled) finalStatus = 'canceled';
            else if (record.timedOut) finalStatus = 'timeout';
            else if (!spawnError && exitCode === 0) finalStatus = 'completed';

            const footer = record.canceled
                ? `\n=== 任务已取消 (${endIso}) ===\n`
                : (record.timedOut
                    ? `\n=== 任务超时 (${record.timeoutSec}s) 已清理进程树 (${endIso}) ===\n`
                    : `\n=== 完成 (状态: ${finalStatus}, 退出码: ${exitCode ?? 'null'}, 时间: ${endIso}) ===\n`);
            try { fs.appendFileSync(record.paths.outputPath, footer, 'utf8'); } catch {}

            record.meta.status = finalStatus;
            record.meta.exitCode = typeof exitCode === 'number' ? exitCode : (finalStatus === 'completed' ? 0 : 1);
            record.meta.signal = signal || null;
            record.meta.timedOut = Boolean(record.timedOut);
            record.meta.canceled = Boolean(record.canceled);
            if (spawnError) {
                record.meta.error = spawnError.message || String(spawnError);
            } else if (record.timedOut && !record.meta.error) {
                record.meta.error = `任务执行超过 ${record.timeoutSec} 秒已超时终止`;
            }
            record.meta.completedAt = endIso;
            record.meta.updatedAt = endIso;

            const snapshot = persistMeta(record);
            settleWaiters(record, snapshot);
            try {
                onJobFinished?.(snapshot);
            } catch (err) {
                logger.warn?.('[ExternalRunner] onJobFinished error:', err?.message || err);
            }
            pumpQueue();
        };

        child.once('error', (error) => onFinalize(1, null, error));
        child.once('close', (code, signal) => onFinalize(code, signal, null));
    }

    function pumpQueue() {
        while (active.size < concurrencyLimit && queue.length > 0) {
            const nextId = queue.shift();
            const record = jobs.get(nextId);
            if (!record || record.canceled || record.meta.status !== 'queued') continue;
            startNextJob(record);
        }
    }

    function submitJob({
        workId = '',
        nodeId = '',
        adapter = 'agy',
        mode = 'analyze',
        command,
        args = [],
        stdinText = null,
        cwd,
        allowedRoots = [],
        env = {},
        proxyUrl = '',
        stripHostApiKeys = true,
        timeoutSec = fallbackTimeoutSec,
        jobId = '',
        detachable = false,
        onStdoutChunk = null,
    } = {}) {
        const cleanMode = JOB_MODES.includes(mode) ? mode : 'analyze';
        if (typeof command !== 'string' || !command.trim()) {
            throw new TypeError('submitJob 需要提供有效的 command');
        }
        const safeCwd = assertAllowedWorkingDir(cwd, allowedRoots);
        const cleanArgs = Array.isArray(args) ? args.map((item) => String(item)) : [];
        const cleanStdin = typeof stdinText === 'string' && stdinText.length > 0 ? stdinText : null;
        const cleanTimeout = Math.max(1, Number.parseInt(timeoutSec, 10) || fallbackTimeoutSec);
        const isolatedEnv = buildIsolatedEnv({ envOverrides: env, stripHostApiKeys, proxyUrl });
        const located = resolveExecutablePath(command.trim(), isolatedEnv);
        const resolvedCmd = located.found ? located.resolved : command.trim();

        const id = typeof jobId === 'string' && /^[A-Za-z0-9_.-]{4,80}$/.test(jobId.trim())
            ? jobId.trim()
            : generateJobId();
        if (jobs.has(id)) {
            throw new Error(`重复的外部任务 ID：${id}`);
        }
        const paths = pathsFor(id);
        const nowIso = new Date().toISOString();
        const meta = {
            id,
            workId: String(workId || ''),
            nodeId: String(nodeId || ''),
            adapter: String(adapter || 'custom'),
            mode: cleanMode,
            command: resolvedCmd,
            args: cleanArgs,
            cwd: safeCwd,
            status: 'queued',
            pid: null,
            exitCode: null,
            signal: null,
            timedOut: false,
            canceled: false,
            error: '',
            outputPath: paths.outputPath,
            logPath: paths.logPath,
            metaPath: paths.metaPath,
            patchPath: paths.patchPath,
            createdAt: nowIso,
            startedAt: null,
            completedAt: null,
            updatedAt: nowIso,
        };

        const record = {
            meta,
            paths,
            command: resolvedCmd,
            args: cleanArgs,
            stdinText: cleanStdin,
            cwd: safeCwd,
            env: isolatedEnv,
            isWindowsBatch: located.isWindowsBatch,
            detachable: Boolean(detachable),
            detachedOnShutdown: false,
            timeoutSec: cleanTimeout,
            child: null,
            outFd: null,
            logFd: null,
            tailTimer: null,
            timeoutTimer: null,
            canceled: false,
            timedOut: false,
            onStdoutChunk: typeof onStdoutChunk === 'function' ? onStdoutChunk : null,
            waiters: [],
        };
        jobs.set(id, record);
        const initialSnapshot = persistMeta(record);
        queue.push(id);
        pumpQueue();
        return {
            jobId: id,
            status: record.meta.status,
            meta: { ...record.meta } || initialSnapshot,
        };
    }

    function readDiskMeta(jobId) {
        const metaPath = pathsFor(jobId).metaPath;
        if (!fs.existsSync(metaPath)) return null;
        try {
            return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        } catch {
            return null;
        }
    }

    async function queryJob(jobId, { tailBytes = 16384 } = {}) {
        const record = jobs.get(jobId);
        const meta = record ? { ...record.meta } : readDiskMeta(jobId);
        if (!meta) return null;
        const rawOut = await readTailText(meta.outputPath, tailBytes);
        const rawLog = await readTailText(meta.logPath, tailBytes);
        const queuePosition = meta.status === 'queued' ? queue.indexOf(jobId) : -1;
        return {
            meta,
            alive: meta.status === 'running' ? isProcessAlive(meta.pid) : false,
            queuePosition,
            outputTail: redact ? redactSecrets(rawOut) : rawOut,
            logTail: redact ? redactSecrets(rawLog) : rawLog,
        };
    }

    function listDiskMetas() {
        const items = [];
        try {
            const entries = fs.readdirSync(metaDir, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
                const id = entry.name.slice(0, -5);
                const m = readDiskMeta(id);
                if (m) items.push(m);
            }
        } catch {}
        return items;
    }

    function listJobs({ workId = '', nodeId = '', status = '' } = {}) {
        const merged = new Map();
        for (const m of listDiskMetas()) {
            merged.set(m.id, m);
        }
        for (const [id, rec] of jobs.entries()) {
            merged.set(id, { ...rec.meta });
        }
        return [...merged.values()]
            .filter((m) => (!workId || m.workId === workId)
                && (!nodeId || m.nodeId === nodeId)
                && (!status || m.status === status))
            .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    }

    function markDiskJobSettled(jobId, patch = {}) {
        const disk = readDiskMeta(jobId);
        if (!disk) return null;
        const nowIso = new Date().toISOString();
        const updated = {
            ...disk,
            ...patch,
            completedAt: patch.completedAt || disk.completedAt || nowIso,
            updatedAt: nowIso,
        };
        writeJsonAtomicSync(pathsFor(jobId).metaPath, updated);
        return updated;
    }

    function reconcileDiskJobs() {
        const aliveRunning = [];
        const exitedRunning = [];
        const canceledQueued = [];
        for (const disk of listDiskMetas()) {
            if (!disk?.id || TERMINAL_STATUSES.has(disk.status)) continue;
            if (active.has(disk.id) || queue.includes(disk.id)) continue;
            if (disk.status === 'queued') {
                const updated = markDiskJobSettled(disk.id, {
                    status: 'canceled',
                    canceled: true,
                    error: '宿主已重启，排队未启动任务已取消',
                    recovered: true,
                });
                canceledQueued.push(updated || disk);
                continue;
            }
            if (disk.status === 'running') {
                if (disk.pid && isProcessAlive(disk.pid)) {
                    aliveRunning.push(disk);
                } else {
                    exitedRunning.push(disk);
                }
            }
        }
        return { aliveRunning, exitedRunning, canceledQueued };
    }

    function watchDetachedJob(jobId, { onChunk = null, pollIntervalMs = 200 } = {}) {
        const diskInit = readDiskMeta(jobId);
        if (!diskInit) return Promise.resolve(null);
        if (TERMINAL_STATUSES.has(diskInit.status)) return Promise.resolve(diskInit);

        const decoder = new StringDecoder('utf8');
        let offset = 0;
        let timer = null;
        let stopped = false;

        const drainOutput = () => {
            try {
                if (!diskInit.outputPath || !fs.existsSync(diskInit.outputPath)) return;
                const st = fs.statSync(diskInit.outputPath);
                if (st.size <= offset) return;
                const deltaSize = st.size - offset;
                const fh = fs.openSync(diskInit.outputPath, 'r');
                try {
                    const buf = Buffer.allocUnsafe(deltaSize);
                    const bytesRead = fs.readSync(fh, buf, 0, deltaSize, offset);
                    offset += bytesRead;
                    if (bytesRead > 0) {
                        const text = decoder.write(buf.subarray(0, bytesRead));
                        if (text) onChunk?.(text);
                    }
                } finally {
                    fs.closeSync(fh);
                }
            } catch {}
        };

        return new Promise((resolve) => {
            const finish = (metaSnap) => {
                if (stopped) return;
                stopped = true;
                if (timer) clearInterval(timer);
                activeWatchers.delete(abortWatch);
                drainOutput();
                const tail = decoder.end();
                if (tail) onChunk?.(tail);
                resolve(metaSnap);
            };
            const abortWatch = () => {
                finish(readDiskMeta(jobId) || diskInit);
            };
            activeWatchers.add(abortWatch);

            const tick = () => {
                if (stopped) return;
                drainOutput();
                const latest = readDiskMeta(jobId) || diskInit;
                if (TERMINAL_STATUSES.has(latest.status)) {
                    finish(latest);
                    return;
                }
                if (!latest.pid || !isProcessAlive(latest.pid)) {
                    finish(latest);
                }
            };
            tick();
            if (!stopped) {
                timer = setInterval(tick, Math.max(60, Number(pollIntervalMs) || 200));
                timer.unref?.();
            }
        });
    }

    function waitForJob(jobId) {
        const record = jobs.get(jobId);
        if (!record) {
            const disk = readDiskMeta(jobId);
            return Promise.resolve(disk);
        }
        if (TERMINAL_STATUSES.has(record.meta.status)) {
            return Promise.resolve({ ...record.meta });
        }
        return new Promise((resolve) => {
            record.waiters.push(resolve);
        });
    }

    async function cancelJob(jobId, { reason = '用户取消' } = {}) {
        const record = jobs.get(jobId);
        if (!record) {
            const disk = readDiskMeta(jobId);
            if (!disk) throw new Error(`未找到外部任务：${jobId}`);
            if (disk.status === 'running' && disk.pid) {
                await killProcessTree(disk.pid);
                const endIso = new Date().toISOString();
                const updated = {
                    ...disk,
                    status: 'canceled',
                    canceled: true,
                    error: reason,
                    completedAt: endIso,
                    updatedAt: endIso,
                };
                writeJsonAtomicSync(pathsFor(jobId).metaPath, updated);
                return updated;
            }
            return disk;
        }
        if (TERMINAL_STATUSES.has(record.meta.status)) {
            return { ...record.meta };
        }
        record.canceled = true;
        record.meta.error = reason;

        const qIdx = queue.indexOf(jobId);
        if (qIdx >= 0) {
            queue.splice(qIdx, 1);
            const endIso = new Date().toISOString();
            record.meta.status = 'canceled';
            record.meta.canceled = true;
            record.meta.completedAt = endIso;
            record.meta.updatedAt = endIso;
            const snapshot = persistMeta(record);
            settleWaiters(record, snapshot);
            try { onJobFinished?.(snapshot); } catch {}
            pumpQueue();
            return snapshot;
        }

        const waitDone = waitForJob(jobId);
        if (record.child?.pid) {
            await killProcessTree(record.child.pid);
        }
        return waitDone;
    }

    async function shutdown({ cancelRunning = false } = {}) {
        for (const stopWatcher of [...activeWatchers]) {
            try { stopWatcher(); } catch {}
        }
        activeWatchers.clear();
        while (queue.length > 0) {
            const qId = queue[0];
            await cancelJob(qId, { reason: '蓝图工作台关闭，取消排队任务' });
        }
        if (cancelRunning) {
            const runningIds = [...active.keys()];
            await Promise.all(runningIds.map((id) => cancelJob(id, { reason: '蓝图工作台关闭，停止运行中任务' })));
        } else {
            for (const rec of [...active.values()]) {
                if (!rec.detachable) {
                    // 非 detachable 任务依赖宿主管道与定时器，宿主退出后无法续跑：直接取消并落终态，避免 meta 永远停在 running
                    void cancelJob(rec.meta.id, { reason: '蓝图工作台关闭，停止不可续跑的任务' }).catch(() => {});
                    continue;
                }
                rec.detachedOnShutdown = true;
                if (rec.tailTimer) {
                    clearInterval(rec.tailTimer);
                    rec.tailTimer = null;
                }
                if (rec.timeoutTimer) {
                    clearTimeout(rec.timeoutTimer);
                    rec.timeoutTimer = null;
                }
                try { rec.child?.unref?.(); } catch {}
                closeFds(rec);
            }
            active.clear();
        }
    }

    return {
        jobRoot: resolvedJobRoot,
        maxConcurrent: concurrencyLimit,
        submitJob,
        queryJob,
        listJobs,
        waitForJob,
        cancelJob,
        reconcileDiskJobs,
        markDiskJobSettled,
        watchDetachedJob,
        shutdown,
        getStats: () => ({
            activeCount: active.size,
            queuedCount: queue.length,
            totalCount: jobs.size,
            maxConcurrent: concurrencyLimit,
        }),
    };
}

module.exports = {
    JOB_MODES,
    JOB_STATUSES,
    redactSecrets,
    isPathInsideRoot,
    assertAllowedWorkingDir,
    buildIsolatedEnv,
    resolveExecutablePath,
    isProcessAlive,
    killProcessTree,
    checkCliBinary,
    createExternalRunner,
};
