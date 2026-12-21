'use strict';

// M4 工作时长并集统计与自动停机护栏（CC BY-NC-SA 4.0 原创实现）：
// - 合并各节点重叠的运行区间 [startMs, endMs]，避免并发节点重复累加耗时
// - 支持设置 autoStopMinutes 上限，超限时触发自动全停信号

const fs = require('fs-extra');
const path = require('path');

function getMetricsFilePath(workDir) {
    return path.join(path.resolve(workDir), 'metrics.json');
}

/** 合并重叠的时间区间，返回互不相交的升序区间数组。 */
function mergeIntervals(intervals = [], nowMs = Date.now()) {
    const valid = [];
    for (const item of intervals) {
        if (!item || !Number.isFinite(item.startMs)) continue;
        const start = Number(item.startMs);
        const end = Number.isFinite(item.endMs) ? Number(item.endMs) : nowMs;
        if (end <= start) continue;
        valid.push([start, end]);
    }
    if (valid.length === 0) return [];
    valid.sort((a, b) => a[0] - b[0]);
    const merged = [valid[0]];
    for (let i = 1; i < valid.length; i += 1) {
        const prev = merged[merged.length - 1];
        const cur = valid[i];
        if (cur[0] <= prev[1]) {
            prev[1] = Math.max(prev[1], cur[1]);
        } else {
            merged.push(cur);
        }
    }
    return merged;
}

function computeTotalWorkMs(intervals = [], nowMs = Date.now()) {
    const merged = mergeIntervals(intervals, nowMs);
    return merged.reduce((sum, [s, e]) => sum + (e - s), 0);
}

function evaluateAutoStop({ totalMs = 0, autoStopMinutes = 0 } = {}) {
    const limitMinutes = Number(autoStopMinutes) > 0 ? Number(autoStopMinutes) : 0;
    const elapsedMinutes = Math.max(0, totalMs) / 60000;
    return {
        enabled: limitMinutes > 0,
        shouldStop: limitMinutes > 0 && elapsedMinutes >= limitMinutes,
        elapsedMinutes: Number(elapsedMinutes.toFixed(2)),
        limitMinutes,
    };
}

async function readMetrics(workDir) {
    const file = getMetricsFilePath(workDir);
    if (!await fs.pathExists(file)) {
        return { intervals: [], updatedAt: 0 };
    }
    try {
        const raw = await fs.readJson(file);
        return {
            intervals: Array.isArray(raw?.intervals) ? raw.intervals : [],
            updatedAt: Number.isFinite(raw?.updatedAt) ? raw.updatedAt : 0,
        };
    } catch {
        return { intervals: [], updatedAt: 0 };
    }
}

async function recordIntervalStart(workDir, nodeId, startMs = Date.now()) {
    const data = await readMetrics(workDir);
    const hasOpen = data.intervals.some((it) => it && it.nodeId === nodeId && it.endMs == null);
    if (!hasOpen) {
        data.intervals.push({ nodeId, startMs, endMs: null });
        data.updatedAt = Date.now();
        await fs.ensureDir(path.dirname(getMetricsFilePath(workDir)));
        await fs.writeJson(getMetricsFilePath(workDir), data, { spaces: 2 });
    }
    return data;
}

async function recordIntervalEnd(workDir, nodeId, endMs = Date.now()) {
    const data = await readMetrics(workDir);
    let changed = false;
    for (let i = data.intervals.length - 1; i >= 0; i -= 1) {
        const it = data.intervals[i];
        if (it && it.nodeId === nodeId && it.endMs == null) {
            it.endMs = Math.max(it.startMs, endMs);
            changed = true;
            break;
        }
    }
    if (changed) {
        data.updatedAt = Date.now();
        await fs.ensureDir(path.dirname(getMetricsFilePath(workDir)));
        await fs.writeJson(getMetricsFilePath(workDir), data, { spaces: 2 });
    }
    return data;
}

module.exports = {
    getMetricsFilePath,
    mergeIntervals,
    computeTotalWorkMs,
    evaluateAutoStop,
    readMetrics,
    recordIntervalStart,
    recordIntervalEnd,
};
