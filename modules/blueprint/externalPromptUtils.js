'use strict';

/**
 * 蓝图外部执行器共用提示词与流解析基础工具（S3.1 抽取共用，避免适配器间重复）
 */

const { formatResolvedPacksLines } = require('./packStore');

const COLLAB_BLOCK_LINES = Object.freeze([
    '[可选协作回传块（如需登记交付文件、给其他节点递纸条或向用户提问，可在回复末尾附带）]',
    '- 登记交付文件：',
    '<<<[BLUEPRINT_PUBLISH_ARTIFACT]>>>',
    '{"kind":"spec|code|asset|style-contract|model-manifest|scene-manifest","name":"交付物名称","path":"相对工作区路径","summary":"内容摘要"}',
    '<<<[END_BLUEPRINT_PUBLISH_ARTIFACT]>>>',
    '- 递纸条给其他节点：',
    '<<<[BLUEPRINT_SEND_NOTE]>>>',
    '{"toNodeId":"目标节点编号(如N1)或ID","content":"问题或对齐请求","wantReply":true}',
    '<<<[END_BLUEPRINT_SEND_NOTE]>>>',
    '- 向用户提问：',
    '<<<[BLUEPRINT_ASK_USER]>>>',
    '{"title":"简短标题","question":"需要确认的具体问题","options":["方案A","方案B"]}',
    '<<<[END_BLUEPRINT_ASK_USER]>>>',
]);

function describeExternalModePolicy(mode = 'analyze') {
    if (mode === 'write') {
        return '当前为【改写写入模式 (write)】：允许直接创建/修改当前工作区内的目标文件；严禁修改工作区外文件。';
    }
    if (mode === 'patch') {
        return '当前为【补丁建议模式 (patch)】：仅分析并输出清晰的代码修改方案或 unified diff，不要直接修改磁盘源码。';
    }
    return '当前为【只读分析模式 (analyze)】：严禁修改、创建或删除任何磁盘文件，仅做读取、排查与输出结论。';
}

function buildExternalTaskSections({
    adapterLabel = 'external',
    work = {},
    node = {},
    userPrompt = '',
    inputArtifacts = [],
    mode = 'analyze',
    resolvedPacks = null,
} = {}) {
    const wsPath = work?.workspace?.path || '';
    const wsAlias = work?.workspace?.alias || '';
    const modePolicy = describeExternalModePolicy(mode);

    const contextLines = [
        `[蓝图外部节点任务单 (${adapterLabel})]`,
        `- 工作区：${wsAlias}（路径：${wsPath}）`,
        `- 蓝图工作：${work?.name || ''}（ID：${work?.id || ''}）`,
    ];
    if (work?.goal) {
        contextLines.push(`- 总体目标：${work.goal}`);
    }
    contextLines.push(`- 节点：${node?.code ? `${node.code} ` : ''}${node?.name || ''}（ID：${node?.id || ''}）`);
    if (node?.description) {
        contextLines.push(`- 岗位职责与契约：${node.description}`);
    }
    const packLines = formatResolvedPacksLines(resolvedPacks);
    if (packLines.length > 0) {
        contextLines.push(...packLines);
    }
    if (node?.worktreePath) {
        contextLines.push(`- 独立工作树路径（git worktree）：${node.worktreePath}${node.isolation?.branch ? `（分支：${node.isolation.branch}）` : ''} — 请优先在该工作树目录内读写和修改代码，不要直接改动主工作区同名文件。`);
    }
    if (node?.forgeProjectId) {
        contextLines.push(`- 关联 V 工程 projectId：${node.forgeProjectId}`);
    }
    contextLines.push(`- 执行约束：${modePolicy}`);

    const userLines = [];
    const staleReasons = Array.isArray(node?.staleReasons) ? node.staleReasons : [];
    if (staleReasons.length > 0) {
        userLines.push('⚠️ 上游依赖已发生版本更新，请先核对工作区最新文件：');
        for (const r of staleReasons) {
            userLines.push(`- ${r.artifactName}（${r.path}）：v${r.fromVersion} → v${r.toVersion}`);
        }
    }

    if (Array.isArray(inputArtifacts) && inputArtifacts.length > 0) {
        if (userLines.length > 0) userLines.push('');
        userLines.push('上游参考交付物（请按工作区相对路径直接读取）：');
        for (const art of inputArtifacts) {
            userLines.push(`- ${art.name}（v${art.version || 1}）：${art.path}${art.summary ? ` — ${art.summary}` : ''}`);
        }
    }

    const cleanUserPrompt = typeof userPrompt === 'string' ? userPrompt.trim() : '';
    const directive = cleanUserPrompt || '请根据节点岗位职责与上游参考材料完成本轮工作。';
    if (userLines.length > 0) userLines.push('');
    userLines.push('[本轮具体指令]', directive);

    const systemText = [
        ...contextLines,
        '',
        ...COLLAB_BLOCK_LINES,
    ].join('\n');

    const userText = userLines.join('\n');

    const legacyLines = [
        ...contextLines,
    ];
    if (staleReasons.length > 0) {
        legacyLines.push('- ⚠️ 上游依赖已发生版本更新，请先核对工作区最新文件：');
        for (const r of staleReasons) {
            legacyLines.push(`  - ${r.artifactName}（${r.path}）：v${r.fromVersion} → v${r.toVersion}`);
        }
    }
    if (Array.isArray(inputArtifacts) && inputArtifacts.length > 0) {
        legacyLines.push('- 上游参考交付物（请按工作区相对路径直接读取）：');
        for (const art of inputArtifacts) {
            legacyLines.push(`  - ${art.name}（v${art.version || 1}）：${art.path}${art.summary ? ` — ${art.summary}` : ''}`);
        }
    }
    legacyLines.push('', '[本轮具体指令]', directive, '', ...COLLAB_BLOCK_LINES);

    return {
        systemText,
        userText,
        combinedText: legacyLines.join('\n'),
    };
}

function extractTextFromContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => {
                if (typeof part === 'string') return part;
                if (part && typeof part === 'object') {
                    if (typeof part.text === 'string') return part.text;
                    if (typeof part.content === 'string') return part.content;
                }
                return '';
            })
            .filter(Boolean)
            .join('');
    }
    if (content && typeof content === 'object' && typeof content.text === 'string') {
        return content.text;
    }
    return '';
}

function stripRunnerBoundaryFooter(rawText = '') {
    return String(rawText || '')
        .replace(/\r\n/g, '\n')
        .replace(/\n=== (?:完成|任务超时|任务已取消)[^\n]*===\s*$/m, '')
        .trim();
}

module.exports = {
    COLLAB_BLOCK_LINES,
    describeExternalModePolicy,
    buildExternalTaskSections,
    extractTextFromContent,
    stripRunnerBoundaryFooter,
};
