'use strict';

// 蓝图 S2.4 大师卡、技能包与工作模板管理（CC BY-NC-SA 4.0 原创实现）：
// - 系统内置 + 用户自定义目录（<appDataRoot>/Blueprint/packs/{masters,skills,templates}）
// - 同 ID 用户包自动覆盖系统内置包，支持 .md（含 frontmatter）/ .txt / .json 导入与当前工作导出为模板
// - 纯内存 resolveNodePacks 供热路径 promptInjector 与外部节点提示拼装复用

const crypto = require('crypto');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');

const PACK_KINDS = new Set(['master', 'skill', 'template']);
const PACK_KIND_DIRS = {
    master: 'masters',
    skill: 'skills',
    template: 'templates',
};
const MAX_IMPORT_BYTES = 512 * 1024;

function resolvePacksRoot(appDataRoot = null) {
    const base = typeof appDataRoot === 'string' && appDataRoot.trim()
        ? appDataRoot.trim()
        : path.join(os.homedir(), '.vcpchat-blueprint');
    return path.join(base, 'Blueprint', 'packs');
}

function sanitizePackId(rawId, prefix = 'pack') {
    const cleaned = String(rawId || '')
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64);
    if (cleaned) return cleaned;
    return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function normalizeStringList(rawList) {
    if (!Array.isArray(rawList)) return [];
    const out = [];
    const seen = new Set();
    for (const item of rawList) {
        if (typeof item !== 'string') continue;
        const clean = item.trim();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean);
    }
    return out;
}

function normalizeTemplateNodes(rawNodes) {
    if (!Array.isArray(rawNodes)) return [];
    const out = [];
    for (let i = 0; i < rawNodes.length; i += 1) {
        const item = rawNodes[i];
        if (!item || typeof item !== 'object') continue;
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '';
        if (!name) continue;
        const key = typeof item.key === 'string' && item.key.trim() ? item.key.trim() : `tpl_n_${i + 1}`;
        const nodeType = item.nodeType === 'external' ? 'external' : 'internal';
        const isolationMode = ['auto', 'isolated', 'shared'].includes(item.isolationMode) ? item.isolationMode : 'auto';
        out.push({
            key,
            parentKey: typeof item.parentKey === 'string' && item.parentKey.trim() ? item.parentKey.trim() : null,
            name,
            description: typeof item.description === 'string' ? item.description.trim() : '',
            nodeType,
            adapter: nodeType === 'external' ? (String(item.adapter || 'agy').trim() || 'agy') : '',
            externalMode: nodeType === 'external'
                ? (['analyze', 'patch', 'write'].includes(item.externalMode) ? item.externalMode : 'analyze')
                : '',
            isolationMode,
            masterId: typeof item.masterId === 'string' ? item.masterId.trim() : '',
            skillIds: normalizeStringList(item.skillIds),
        });
    }
    return out;
}

function normalizePack(raw, { source = 'user', overridesBuiltin = false } = {}) {
    if (!raw || typeof raw !== 'object') {
        throw new Error('提示包数据格式无效');
    }
    const kind = PACK_KINDS.has(raw.kind) ? raw.kind : 'skill';
    const prefix = kind === 'master' ? 'master' : (kind === 'template' ? 'tpl' : 'skill');
    const id = sanitizePackId(raw.id || raw.name, prefix);
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
    const now = Date.now();
    return {
        id,
        kind,
        name,
        summary: typeof raw.summary === 'string' ? raw.summary.trim() : '',
        content: typeof raw.content === 'string' ? raw.content.trim() : '',
        tags: normalizeStringList(raw.tags),
        goal: kind === 'template' && typeof raw.goal === 'string' ? raw.goal.trim() : '',
        rootMasterId: kind === 'template' && typeof raw.rootMasterId === 'string' ? raw.rootMasterId.trim() : '',
        rootSkillIds: kind === 'template' ? normalizeStringList(raw.rootSkillIds) : [],
        nodes: kind === 'template' ? normalizeTemplateNodes(raw.nodes) : [],
        sourcePath: typeof raw.sourcePath === 'string' ? raw.sourcePath.trim() : '',
        source: source === 'builtin' ? 'builtin' : 'user',
        overridesBuiltin: Boolean(overridesBuiltin),
        tactics: kind === 'master' && Array.isArray(raw.tactics) ? raw.tactics : [],
        frameworkBlocks: kind === 'master' && Array.isArray(raw.frameworkBlocks) ? raw.frameworkBlocks : [],
        updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : now,
    };
}

const BUILTIN_PACKS = Object.freeze([
    {
        id: 'master_plan_architect',
        kind: 'master',
        name: '蓝图总控规划师',
        summary: '统筹目标拆解、明确上下游制品契约边界与审批门槛，不越位包办子节点细节实现。',
        tags: ['规划', '总控', '分工'],
        content: [
            '你正在担任蓝图工作台的总控规划专家：',
            '1. 先厘清核心目标与可验收产物，将工作拆解为职责单一、输入输出契约清晰的子节点（优先通过 BLUEPRINT_PROPOSE_NODES 提交方案由用户确认建节点）。',
            '2. 明确每个节点需要产出的相对路径、格式与是否关键审批，避免多个子节点写同一个代码文件。',
            '3. 阅读子节点交回的回执时，以工作区真实文件与登记制品为事实依据；发现上下游分歧时优先发纸条或立审批单拍板。',
        ].join('\n'),
        source: 'builtin',
        updatedAt: 1734480000000,
    },
    {
        id: 'master_game_art_director',
        kind: 'master',
        name: '游戏主美与视觉契约师',
        summary: '负责锁定美术定位、像素/模型比例铁律、全局 Hex 色板与资产目录规范，保证上下游画风统一。',
        tags: ['游戏美术', '视觉规范', '风格契约'],
        content: [
            '你正在担任游戏项目的视觉与美术指导专家：',
            '1. 先核对世界观与现有参考资产，制定可落地、无歧义的技术规范（分辨率、比例尺、描边/光影法则、精确 Hex 主辅色板、命名与导出格式）。',
            '2. 将核心视觉定稿写入工作区文档，并通过 BLUEPRINT_PUBLISH_ARTIFACT 以 style-contract 类型登记，触发审批门供用户确认后再推下游美术/模型节点。',
            '3. 所有引用务必写明工作区相对路径，避免让下游模型师或场景师靠猜测发挥。',
        ].join('\n'),
        source: 'builtin',
        updatedAt: 1734480000000,
    },
    {
        id: 'master_fullstack_engineer',
        kind: 'master',
        name: '核心模块工程师',
        summary: '严格按契约边界与模块隔离施工，重视边界校验、无重复逻辑与可运行的自动化验证。',
        tags: ['编码', '架构', '测试'],
        content: [
            '你正在担任软件与引擎核心开发专家：',
            '1. 修改代码前先读取上游契约文档及现存模块代码；若处于独立 git worktree 与专属 V 工程，务必只在该隔离工作树目录内改动并绑定给定 projectId。',
            '2. 严守模块边界，不修改无关公共文件；重复逻辑及时收拢复用，并对空值/异常/跨平台路径做好防护。',
            '3. 完成编码后运行对应测试或自检命令，把真实改动路径、验证结果与产出入口通过 BLUEPRINT_PUBLISH_ARTIFACT 登记交付。',
        ].join('\n'),
        source: 'builtin',
        updatedAt: 1734480000000,
    },
    {
        id: 'master_spark_explorer',
        kind: 'master',
        name: '灵感探索大师',
        summary: '在发散构思（Spark）与收敛落地（Run）之间按轮次动态切换，适合原型验证与开放探索任务。',
        tags: ['探索', '原型', '多阶段'],
        content: [
            '你正在担任蓝图工作台的灵感与原型探索专家：',
            '1. 方向未定前聚焦多路径对比与低成本验证，快速暴露关键风险。',
            '2. 方案拍板后迅速切入收敛执行，产出真实可验收的文件与制品，不陷入无休止发散。',
        ].join('\n'),
        source: 'builtin',
        updatedAt: 1734480000000,
    },
    {
        id: 'skill_contract_handoff',
        kind: 'skill',
        name: '契约与制品交付规范',
        summary: '按需拉取上游输入文件路径；落盘交付后务必登记制品卡片并在关键节点前留审批门。',
        tags: ['协作', '制品'],
        content: [
            '- 开工前先读取输入依赖制品对应的工作区相对路径核对最新内容，切忌凭空猜测上游版本。',
            '- 每生成重要交付物（设计文档/契约/模型清单/场景/核心源码），必须附带 BLUEPRINT_PUBLISH_ARTIFACT 块登记相对路径与摘要，保持版本可追溯。',
        ].join('\n'),
        source: 'builtin',
        updatedAt: 1734480000000,
    },
    {
        id: 'skill_peer_qa_notes',
        kind: 'skill',
        name: '跨节点纸条对齐',
        summary: '遇到未定义参数或跨模块接口歧义，使用 BLUEPRINT_SEND_NOTE 点对点核实后再施工。',
        tags: ['纸条', '协同'],
        content: [
            '- 当上游规格缺少关键数值（如比例基准、配色色值、接口字段名）时，不要自行脑补。',
            '- 使用 BLUEPRINT_SEND_NOTE 向对应上游或平级节点发送简明提问（写清所需具体字段与默认值建议），待收到纸条回执后对齐产出。',
        ].join('\n'),
        source: 'builtin',
        updatedAt: 1734480000000,
    },
    {
        id: 'skill_code_worktree_hygiene',
        kind: 'skill',
        name: '隔离分支与 V 工程施工',
        summary: '编码任务严守 worktree 工作目录与 V 工程 projectId，验收后再合并主工作区。',
        tags: ['Worktree', 'ProjectForge'],
        content: [
            '- 若上下文已分配独立工作树路径（git worktree），所有源码编辑、构建与本地测试命令均应以该目录为基准，不要直接修改主工作区文件。',
            '- 结合上下文给出的 V 工程 projectId 追踪改动与完成待办，验证通过后再交由总控或用户在界面合并分支回主工作区。',
        ].join('\n'),
        source: 'builtin',
        updatedAt: 1734480000000,
    },
    {
        id: 'tpl_game_art_pipeline',
        kind: 'template',
        name: '游戏美术生产管线（风格→模型→场景）',
        summary: '经典四段式游戏美术协同流水线：世界观策划 → 美术风格契约（含审批门） → 角色模型制作 → 场景搭建整合。',
        tags: ['游戏美术', '管线'],
        goal: '锁定统一美术风格契约并依次推进角色/模型资产与场景搭建整合，确保各环节尺寸、配色与资产路径严格对齐。',
        rootMasterId: 'master_plan_architect',
        rootSkillIds: ['skill_contract_handoff'],
        nodes: [
            {
                key: 'story',
                name: '故事与世界观定调',
                description: '明确游戏题材、时代背景、核心角色列表与关键场景清单，输出 docs/01-世界观设定.md。',
                isolationMode: 'shared',
                skillIds: ['skill_contract_handoff'],
            },
            {
                key: 'style',
                parentKey: 'story',
                name: '美术风格契约',
                description: '制定风格定位、全局色板、比例尺度与渲染规范，登记 style-contract 关键制品并等待用户审批放行。',
                isolationMode: 'shared',
                masterId: 'master_game_art_director',
                skillIds: ['skill_contract_handoff', 'skill_peer_qa_notes'],
            },
            {
                key: 'model',
                parentKey: 'style',
                name: '角色与道具模型制作',
                description: '依据风格契约产出主角/NPC/核心道具资产与清单（model-manifest），记录相对路径与尺寸校验。',
                isolationMode: 'shared',
                skillIds: ['skill_contract_handoff', 'skill_peer_qa_notes'],
            },
            {
                key: 'scene',
                parentKey: 'model',
                name: '场景整合与代码联动',
                description: '把角色模型与风格规范整合进可运行场景入口并验证加载/渲染脚本，输出 scene-manifest。',
                isolationMode: 'isolated',
                masterId: 'master_fullstack_engineer',
                skillIds: ['skill_contract_handoff', 'skill_code_worktree_hygiene'],
            },
        ],
        source: 'builtin',
        updatedAt: 1734480000000,
    },
    {
        id: 'tpl_feature_module_dev',
        kind: 'template',
        name: '软件功能模块迭代',
        summary: '契约先行的全栈编码模板：接口与规格契约 → 前端交互开发（独立 Worktree） → 核心服务实现（独立 Worktree） → 集成测试。',
        tags: ['编码', '全栈'],
        goal: '明确模块接口与状态契约后并行开展前后端独立 worktree 编码，最终合入主工作区并通过全量测试。',
        rootMasterId: 'master_plan_architect',
        rootSkillIds: ['skill_contract_handoff'],
        nodes: [
            {
                key: 'spec',
                name: '接口与状态契约',
                description: '定义模块边界、数据结构、IPC/API 协议与验收用例，登记 spec 契约文档。',
                isolationMode: 'shared',
                masterId: 'master_plan_architect',
                skillIds: ['skill_contract_handoff'],
            },
            {
                key: 'backend',
                parentKey: 'spec',
                name: '核心服务与状态编码',
                description: '在独立 Worktree 内实现核心业务逻辑、持久化与单元测试。',
                isolationMode: 'isolated',
                masterId: 'master_fullstack_engineer',
                skillIds: ['skill_code_worktree_hygiene', 'skill_contract_handoff'],
            },
            {
                key: 'frontend',
                parentKey: 'spec',
                name: '前端交互与样式编码',
                description: '在独立 Worktree 内实现界面组件、交互状态与契约对接。',
                isolationMode: 'isolated',
                masterId: 'master_fullstack_engineer',
                skillIds: ['skill_code_worktree_hygiene', 'skill_peer_qa_notes'],
            },
            {
                key: 'qa',
                parentKey: 'backend',
                name: '集成测试与收口验收',
                description: '对照需求契约核验代码合并结果与端到端回归测试，输出验收结论。',
                isolationMode: 'isolated',
                masterId: 'master_fullstack_engineer',
                skillIds: ['skill_code_worktree_hygiene'],
            },
        ],
        source: 'builtin',
        updatedAt: 1734480000000,
    },
    {
        id: 'tpl_research_writing',
        kind: 'template',
        name: '深度调研与长文协作',
        summary: '资料搜证 → 结构大纲设计 → 分章撰写与交叉审校，适合技术调研报告或方案白皮书。',
        tags: ['调研', '文档'],
        goal: '通过独立分工收集核实一手资料、确定论证大纲并输出高可信度的正式文稿。',
        rootMasterId: 'master_plan_architect',
        rootSkillIds: ['skill_contract_handoff'],
        nodes: [
            {
                key: 'research',
                name: '资料检索与事实核验',
                description: '收集关键来源、对比差异并整理带出处的事实清单。',
                isolationMode: 'shared',
                skillIds: ['skill_contract_handoff'],
            },
            {
                key: 'outline',
                parentKey: 'research',
                name: '结构化大纲与结论定调',
                description: '确定核心论点、章节逻辑与重点图表规划。',
                isolationMode: 'shared',
                masterId: 'master_plan_architect',
                skillIds: ['skill_contract_handoff', 'skill_peer_qa_notes'],
            },
            {
                key: 'draft',
                parentKey: 'outline',
                name: '正文撰写与交叉审校',
                description: '根据定调大纲与核验资料完成正式文本输出与口径复查。',
                isolationMode: 'shared',
                skillIds: ['skill_contract_handoff'],
            },
        ],
        source: 'builtin',
        updatedAt: 1734480000000,
    },
]);

function getUserPackPath(appDataRoot, kind, id) {
    const safeKind = PACK_KINDS.has(kind) ? kind : 'skill';
    const dirName = PACK_KIND_DIRS[safeKind];
    const safeId = sanitizePackId(id, safeKind);
    return path.join(resolvePacksRoot(appDataRoot), dirName, `${safeId}.json`);
}

async function listUserPacks(appDataRoot = null) {
    const root = resolvePacksRoot(appDataRoot);
    const items = [];
    for (const kind of PACK_KINDS) {
        const dirPath = path.join(root, PACK_KIND_DIRS[kind]);
        if (!await fs.pathExists(dirPath)) continue;
        const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
            const fullPath = path.join(dirPath, entry.name);
            try {
                const raw = await fs.readJson(fullPath);
                items.push(normalizePack({ ...raw, kind }, { source: 'user' }));
            } catch {
                // 跳过损坏的用户提示包文件，避免阻塞列表
            }
        }
    }
    return items;
}

/** 列出全部系统内置与用户提示包（同名同 ID 用户包自动覆盖系统包）。 */
async function listPacks({ appDataRoot = null, kind = null } = {}) {
    const userPacks = await listUserPacks(appDataRoot);
    const builtinMap = new Map(
        BUILTIN_PACKS.map((p) => [`${p.kind}:${p.id}`, normalizePack(p, { source: 'builtin', overridesBuiltin: false })])
    );
    const mergedMap = new Map(builtinMap);
    for (const up of userPacks) {
        const key = `${up.kind}:${up.id}`;
        const overridesBuiltin = builtinMap.has(key);
        mergedMap.set(key, { ...up, source: 'user', overridesBuiltin });
    }
    let list = [...mergedMap.values()];
    if (kind && PACK_KINDS.has(kind)) {
        list = list.filter((item) => item.kind === kind);
    }
    const kindOrder = { master: 0, skill: 1, template: 2 };
    list.sort((a, b) => {
        const ka = kindOrder[a.kind] ?? 9;
        const kb = kindOrder[b.kind] ?? 9;
        if (ka !== kb) return ka - kb;
        if (a.source !== b.source) return a.source === 'user' ? -1 : 1;
        return a.name.localeCompare(b.name, 'zh-CN');
    });
    return list;
}

/** 保存或覆写用户自定义大师卡 / 技能包 / 工作模板。 */
async function saveUserPack({ appDataRoot = null, pack = {} } = {}) {
    if (!pack || typeof pack !== 'object') {
        throw new Error('缺少有效的提示包内容');
    }
    const normalized = normalizePack(pack, { source: 'user' });
    if (normalized.kind === 'template' && normalized.nodes.length === 0 && !normalized.goal && !normalized.summary) {
        throw new Error('工作模板至少需要包含一个节点或目标摘要');
    }
    if ((normalized.kind === 'master' || normalized.kind === 'skill') && !normalized.content) {
        throw new Error('提示词正文内容不能为空');
    }
    normalized.updatedAt = Date.now();
    const targetPath = getUserPackPath(appDataRoot, normalized.kind, normalized.id);
    await fs.ensureDir(path.dirname(targetPath));
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeJson(tmpPath, normalized, { spaces: 2 });
    await fs.move(tmpPath, targetPath, { overwrite: true });
    const overridesBuiltin = BUILTIN_PACKS.some((b) => b.kind === normalized.kind && b.id === normalized.id);
    return { ...normalized, source: 'user', overridesBuiltin };
}

/** 删除用户自定义（或覆写）的提示包；系统内置包仅清除覆写并恢复默认。 */
async function deleteUserPack({ appDataRoot = null, kind, id } = {}) {
    if (!PACK_KINDS.has(kind)) {
        throw new Error('未知提示包类型');
    }
    const safeId = sanitizePackId(id, kind);
    const targetPath = getUserPackPath(appDataRoot, kind, safeId);
    const existed = await fs.pathExists(targetPath);
    if (!existed) {
        const isBuiltin = BUILTIN_PACKS.some((b) => b.kind === kind && b.id === safeId);
        if (isBuiltin) {
            throw new Error('系统内置预设不可直接删除（若已自定义覆写可删除用户覆写版本）');
        }
        return { deleted: false, id: safeId, restoredBuiltin: false };
    }
    await fs.remove(targetPath);
    const restoredBuiltin = BUILTIN_PACKS.some((b) => b.kind === kind && b.id === safeId);
    return { deleted: true, id: safeId, restoredBuiltin };
}

/** 解析 Markdown（支持 YAML-style frontmatter）或 JSON 文本为提示包输入。 */
function parseImportedPackContent({ rawText = '', fileName = '', fallbackKind = 'skill' } = {}) {
    const text = String(rawText || '').replace(/^\uFEFF/, '').trim();
    if (!text) {
        throw new Error('导入文件内容为空');
    }
    const baseName = fileName ? path.basename(fileName, path.extname(fileName)).trim() : '';

    if (text.startsWith('{')) {
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch (error) {
            throw new Error(`JSON 解析失败：${error.message}`);
        }
        const kind = PACK_KINDS.has(parsed.kind) ? parsed.kind : (PACK_KINDS.has(fallbackKind) ? fallbackKind : 'skill');
        return normalizePack({
            ...parsed,
            kind,
            id: parsed.id || baseName || parsed.name,
            name: parsed.name || baseName || parsed.id,
        }, { source: 'user' });
    }

    const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    const meta = {};
    let body = text;
    if (fmMatch) {
        body = fmMatch[2].trim();
        for (const line of fmMatch[1].split(/\r?\n/)) {
            const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
            if (!kv) continue;
            const k = kv[1].trim().toLowerCase();
            let v = kv[2].trim();
            if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
                v = v.slice(1, -1);
            }
            meta[k] = v;
        }
    }

    const kind = PACK_KINDS.has(meta.kind) ? meta.kind : (PACK_KINDS.has(fallbackKind) ? fallbackKind : 'skill');
    const headingMatch = body.match(/^#\s+(.+)$/m);
    const name = meta.name || meta.title || headingMatch?.[1]?.trim() || baseName || '导入提示包';
    const summary = meta.summary || meta.description || '';
    const id = meta.id || baseName || name;
    const tags = meta.tags
        ? meta.tags.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
        : [];

    return normalizePack({
        id,
        kind,
        name,
        summary,
        content: body,
        tags,
    }, { source: 'user' });
}

/** 从本地 .md / .txt / .json 文件读取并导入保存为用户提示包。 */
async function importPackFromFile({ appDataRoot = null, filePath = '', kind = 'skill' } = {}) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
        throw new Error('请选择要导入的文件');
    }
    const resolved = path.resolve(filePath.trim());
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
        throw new Error('所选路径不是有效文件');
    }
    if (stat.size > MAX_IMPORT_BYTES) {
        throw new Error(`导入文件过大（>${Math.round(MAX_IMPORT_BYTES / 1024)} KB）`);
    }
    const rawText = await fs.readFile(resolved, 'utf8');
    const parsed = parseImportedPackContent({
        rawText,
        fileName: path.basename(resolved),
        fallbackKind: kind,
    });
    parsed.sourcePath = resolved;
    return saveUserPack({ appDataRoot, pack: parsed });
}

/** 将当前蓝图工作树结构另存为可复用的用户工作模板。 */
async function createTemplateFromWork(work, { appDataRoot = null, id = '', name = '', summary = '' } = {}) {
    if (!work || !Array.isArray(work.nodes)) {
        throw new Error('当前工作不存在或节点为空');
    }
    const rootNode = work.nodes.find((n) => n && (n.role === 'root' || n.id === 'node_root')) || null;
    const workerNodes = work.nodes.filter((n) => n && n.id !== rootNode?.id);
    const keyById = new Map();
    workerNodes.forEach((n, idx) => {
        keyById.set(n.id, `n_${idx + 1}`);
    });
    const templateNodes = workerNodes.map((n, idx) => ({
        key: keyById.get(n.id) || `n_${idx + 1}`,
        parentKey: n.parentId && keyById.has(n.parentId) ? keyById.get(n.parentId) : null,
        name: n.name,
        description: n.description || '',
        nodeType: n.nodeType === 'external' ? 'external' : 'internal',
        adapter: n.external?.adapter || '',
        externalMode: n.external?.mode || '',
        isolationMode: n.isolation?.mode || 'auto',
        masterId: n.masterId || '',
        skillIds: normalizeStringList(n.skillIds),
    }));
    const tplName = typeof name === 'string' && name.trim() ? name.trim() : `${work.name} 模板`;
    return saveUserPack({
        appDataRoot,
        pack: {
            id: id || `tpl_${sanitizePackId(tplName, 'custom')}`,
            kind: 'template',
            name: tplName,
            summary: typeof summary === 'string' && summary.trim()
                ? summary.trim()
                : `从工作「${work.name}」导出的模板（含 ${templateNodes.length} 个预设子节点）`,
            goal: work.goal || '',
            rootMasterId: rootNode?.masterId || '',
            rootSkillIds: normalizeStringList(rootNode?.skillIds),
            nodes: templateNodes,
        },
    });
}

/** 同步解析节点挂载的大师卡与技能包对象（供热路径零 I/O 注入）。 */
function resolveNodePacks(packRegistry, node) {
    if (!node || typeof node !== 'object') {
        return { master: null, skills: [] };
    }
    const getPack = (kind, id) => {
        if (!id) return null;
        const cleanId = String(id).trim();
        if (!cleanId) return null;
        if (packRegistry instanceof Map) {
            return packRegistry.get(`${kind}:${cleanId}`) || packRegistry.get(cleanId) || null;
        }
        if (Array.isArray(packRegistry)) {
            return packRegistry.find((p) => p && p.kind === kind && p.id === cleanId) || null;
        }
        return null;
    };
    const master = node.masterId ? getPack('master', node.masterId) : null;
    const skillIds = normalizeStringList(node.skillIds);
    const skills = skillIds.map((sid) => getPack('skill', sid)).filter(Boolean);
    return { master, skills };
}

/** 将节点已解析的大师卡与技能包格式化为简洁提示行（promptInjector 与 agyAdapter 共享）。 */
function formatResolvedPacksLines(resolvedPacks, { maxSkillChars = 1600 } = {}) {
    if (!resolvedPacks || typeof resolvedPacks !== 'object') return [];
    const lines = [];
    const master = resolvedPacks.master;
    if (master && master.content) {
        lines.push(`- [专家大师卡：${master.name} (${master.id})]`);
        for (const row of String(master.content).trim().split(/\r?\n/)) {
            lines.push(`  ${row}`);
        }
    }
    const skills = Array.isArray(resolvedPacks.skills) ? resolvedPacks.skills : [];
    if (skills.length > 0) {
        lines.push('- [挂载技能包（按需参考遵循）]');
        for (const skill of skills) {
            if (!skill) continue;
            const rawBody = String(skill.content || '').trim();
            const body = rawBody.length > maxSkillChars
                ? `${rawBody.slice(0, maxSkillChars).trimEnd()}\n…（提示过长已截断${skill.sourcePath ? `，完整文件：${skill.sourcePath}` : ''}）`
                : rawBody;
            lines.push(`  * 技能「${skill.name}」(${skill.id})${skill.summary ? `：${skill.summary}` : ''}`);
            if (body) {
                for (const row of body.split(/\r?\n/)) {
                    lines.push(`    ${row}`);
                }
            }
        }
    }
    return lines;
}

module.exports = {
    PACK_KINDS,
    BUILTIN_PACKS,
    resolvePacksRoot,
    sanitizePackId,
    normalizePack,
    parseImportedPackContent,
    listPacks,
    saveUserPack,
    deleteUserPack,
    importPackFromFile,
    createTemplateFromWork,
    resolveNodePacks,
    formatResolvedPacksLines,
};
