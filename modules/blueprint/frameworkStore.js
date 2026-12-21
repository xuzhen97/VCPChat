'use strict';

// M2 分层框架槽位与阶段页（Tactic）解析器（CC BY-NC-SA 4.0 原创实现）：
// - 4 个生命周期槽位：before_node（节点前）、before_turn（轮前 tactic）、during_turn（轮中提醒）、after_turn（轮后）
// - 5 层级联解析（远 -> 近同名覆盖；disabled: true 等价于抑制继承）：
//   builtin -> user -> work -> master -> node
// - 纯内存解析，供 promptInjector 热路径与 tacticSelector 复用

const fs = require('fs-extra');
const os = require('os');
const path = require('path');

const FRAMEWORK_SLOTS = Object.freeze(['before_node', 'before_turn', 'during_turn', 'after_turn']);
const SLOT_SET = new Set(FRAMEWORK_SLOTS);

function normalizeBlock(raw, sourceLayer = 'builtin') {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
    const slot = SLOT_SET.has(raw.slot) ? raw.slot : 'before_node';
    if (!id) return null;
    return {
        id,
        slot,
        title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : id,
        cue: typeof raw.cue === 'string' ? raw.cue.trim() : '',
        handback: typeof raw.handback === 'string' ? raw.handback.trim() : '',
        text: typeof raw.text === 'string' ? raw.text.trim() : '',
        order: Number.isFinite(raw.order) ? Number(raw.order) : 50,
        disabled: Boolean(raw.disabled),
        masterId: typeof raw.masterId === 'string' ? raw.masterId.trim() : '',
        nodeKind: typeof raw.nodeKind === 'string' ? raw.nodeKind.trim() : '',
        sourceLayer,
    };
}

/** 内置默认框架块与多阶段大师私有 tactic（原创中文提示，不拷贝外部 AGPL 正文）。 */
const BUILTIN_FRAMEWORK_BLOCKS = Object.freeze([
    {
        id: 'talk_reminder',
        slot: 'during_turn',
        title: '长程进度汇报提醒',
        order: 10,
        text: '你已连续执行多步工具调用但尚未向用户同步阶段进展；请先用 1~2 句简明说明当前已完成项、阻塞点与下一步动作，再继续推进。',
    },
    // master_plan_architect 私有轮前阶段：vision <-> divide
    {
        id: 'plan_vision',
        slot: 'before_turn',
        masterId: 'master_plan_architect',
        title: '目标澄清（Vision）',
        order: 10,
        cue: '当用户需求仍模糊、交付物边界或技术约束未拍板、或刚收到新的高层方向调整时进入本阶段。',
        handback: '当核心目标、验收标准与约束已经明确，可以拆解具体子节点与契约分工时，切回分工阶段。',
        text: [
            '【当前阶段：目标澄清（Vision）】',
            '- 聚焦于厘清最终交付物、关键约束与不可妥协的验收标准，最多提 2~3 个最关键的拍板问题。',
            '- 尚不急于把工作拆散成大量子节点；若用户已经给出足够明确的边界，可直接总结共识并准备进入分工阶段。',
        ].join('\n'),
    },
    {
        id: 'plan_divide',
        slot: 'before_turn',
        masterId: 'master_plan_architect',
        title: '拆解分工（Divide）',
        order: 30,
        cue: '当目标与验收边界已经清晰，需要拆解并行子节点、定义上下游制品契约或根据回执调整分工时进入本阶段。',
        handback: '当需求本身发生重大方向变动需要重新对齐目标时，切回目标澄清阶段。',
        text: [
            '【当前阶段：拆解分工（Divide）】',
            '- 将目标拆解为职责单一、写入路径互不冲突的子节点，并通过 ProposeNodes 提交分工提案由用户确认。',
            '- 为每个子节点写明清晰的输入/输出制品路径与验收标准，避免总控越位包办细节实现。',
        ].join('\n'),
    },
    // master_spark_explorer 私有轮前阶段：spark <-> run
    {
        id: 'spark_explore',
        slot: 'before_turn',
        masterId: 'master_spark_explorer',
        title: '发散探索（Spark）',
        order: 10,
        cue: '当处在方案构思、多思路对比、原型验证或需要打破思维定势寻找突破口时进入本阶段。',
        handback: '当选定了一条清晰可落地的方案、需要立刻集中精力完成实现与验证时，切换到执行阶段。',
        text: [
            '【当前阶段：发散探索（Spark）】',
            '- 给出 2~3 条差异明显的备选路径，点出各自核心取舍与最小验证成本，不要过早锁死单一实现。',
        ].join('\n'),
    },
    {
        id: 'spark_run',
        slot: 'before_turn',
        masterId: 'master_spark_explorer',
        title: '收敛执行（Run）',
        order: 20,
        cue: '当方向已定、需要动手产出具体文件/代码/制品并完成自检交付时进入本阶段。',
        handback: '当执行中发现根本性死胡同需要重新寻找替代思路时，切回发散探索阶段。',
        text: [
            '【当前阶段：收敛执行（Run）】',
            '- 停止发散，直接按既定方案产出可验收的真实文件与制品，并在完成后登记制品或提交验收。',
        ].join('\n'),
    },
]);

function resolveUserFrameworksDir(appDataRoot = null) {
    const base = typeof appDataRoot === 'string' && appDataRoot.trim()
        ? appDataRoot.trim()
        : path.join(os.homedir(), '.vcpchat-blueprint');
    return path.join(base, 'Blueprint', 'frameworks');
}

function resolveWorkFrameworksDir(workspacePath, workId) {
    if (!workspacePath || !workId) return '';
    return path.join(path.resolve(workspacePath), '.blueprint', 'works', workId, 'frameworks');
}

async function loadFrameworkBlocksFromDir(dirPath, sourceLayer) {
    if (!dirPath) return [];
    if (!await fs.pathExists(dirPath)) return [];
    const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
    const out = [];
    for (const ent of entries) {
        if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
        try {
            const raw = await fs.readJson(path.join(dirPath, ent.name));
            const list = Array.isArray(raw) ? raw : [raw];
            for (const item of list) {
                const norm = normalizeBlock(item, sourceLayer);
                if (norm) out.push(norm);
            }
        } catch {}
    }
    return out;
}

function matchesScope(block, node) {
    if (block.masterId && block.masterId !== (node?.masterId || '')) return false;
    if (block.nodeKind && block.nodeKind !== (node?.kind || '')) return false;
    return true;
}

/**
 * 5 层级联解析（远 -> 近覆盖；disabled: true 屏蔽继承）。
 */
function resolveNodeFramework({
    node,
    masterPack = null,
    userBlocks = [],
    workBlocks = [],
} = {}) {
    const mergedBySlotAndId = new Map();

    const applyLayer = (rawList, layerName) => {
        if (!Array.isArray(rawList)) return;
        for (const raw of rawList) {
            const block = normalizeBlock(raw, layerName);
            if (!block) continue;
            if (!matchesScope(block, node)) continue;
            const key = `${block.slot}::${block.id}`;
            if (block.disabled) {
                mergedBySlotAndId.delete(key);
            } else {
                mergedBySlotAndId.set(key, block);
            }
        }
    };

    applyLayer(BUILTIN_FRAMEWORK_BLOCKS, 'builtin');
    applyLayer(userBlocks, 'user');
    applyLayer(workBlocks, 'work');
    if (masterPack) {
        const masterTactics = Array.isArray(masterPack.tactics)
            ? masterPack.tactics.map((t) => ({ ...t, slot: 'before_turn', masterId: masterPack.id }))
            : [];
        const masterBlocks = Array.isArray(masterPack.frameworkBlocks)
            ? masterPack.frameworkBlocks.map((b) => ({ ...b, masterId: masterPack.id }))
            : [];
        applyLayer([...masterBlocks, ...masterTactics], 'master');
    }
    applyLayer(node?.frameworkOverrides || [], 'node');

    const grouped = {
        before_node: [],
        before_turn: [],
        during_turn: [],
        after_turn: [],
    };
    for (const block of mergedBySlotAndId.values()) {
        if (grouped[block.slot]) {
            grouped[block.slot].push(block);
        }
    }
    for (const slot of FRAMEWORK_SLOTS) {
        grouped[slot].sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id));
    }
    return grouped;
}

function formatFrameworkPromptLines(resolved, { activeTacticId = '', includeTalkReminder = false } = {}) {
    if (!resolved || typeof resolved !== 'object') return [];
    const lines = [];

    if (Array.isArray(resolved.before_node) && resolved.before_node.length > 0) {
        for (const blk of resolved.before_node) {
            if (!blk.text) continue;
            lines.push(`- [框架·节点前：${blk.title}]`, `  ${blk.text.replace(/\r?\n/g, '\n  ')}`);
        }
    }

    const tactics = Array.isArray(resolved.before_turn) ? resolved.before_turn : [];
    if (tactics.length >= 2) {
        lines.push('- [可用阶段页（轮前 Selector 路由）]：');
        for (const tac of tactics) {
            const activeMark = tac.id === activeTacticId ? '（当前激活）' : '';
            lines.push(`  - ${tac.title}${activeMark}：${tac.cue || '按当前任务需要切换'}`);
        }
    }
    if (tactics.length > 0) {
        const chosen = tactics.find((t) => t.id === activeTacticId) || tactics[0];
        if (chosen?.text) {
            lines.push(`- [当前轮前阶段：${chosen.title}]`, `  ${chosen.text.replace(/\r?\n/g, '\n  ')}`);
            if (chosen.handback) {
                lines.push(`  切换回退条件：${chosen.handback}`);
            }
        }
    }

    if (includeTalkReminder && Array.isArray(resolved.during_turn) && resolved.during_turn.length > 0) {
        for (const blk of resolved.during_turn) {
            if (!blk.text) continue;
            lines.push(`- [轮中提醒·${blk.title}] ${blk.text}`);
        }
    }
    return lines;
}

module.exports = {
    FRAMEWORK_SLOTS,
    BUILTIN_FRAMEWORK_BLOCKS,
    normalizeBlock,
    resolveUserFrameworksDir,
    resolveWorkFrameworksDir,
    loadFrameworkBlocksFromDir,
    resolveNodeFramework,
    formatFrameworkPromptLines,
};
