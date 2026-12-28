'use strict';

// 蓝图节点提示词精准注入（S0.5）：
// - 通过 hostHooks.pipe('chat:request-messages', messages, context) 同步执行（热路径零磁盘 I/O）
// - 仅当 context.topicId 与 context.agentId 同时命中已登记的蓝图节点时才注入，普通聊天零污染
// - 只注入工作区、当前蓝图工作、节点契约与分工表条目，不注入其他节点的对话历史

const { resolveNodePacks, formatResolvedPacksLines } = require('./packStore');
const { resolveNodeFramework, formatFrameworkPromptLines } = require('./frameworkStore');

const ARTIFACT_STATUS_LABELS = {
    draft: '草案',
    approved: '已批',
    stale: '过期',
};

function formatArtifactMeta(artifact, nodeNameById, consumedVersion = null) {
    const statusLabel = ARTIFACT_STATUS_LABELS[artifact.status] || artifact.status || '草案';
    const digestText = artifact.fileExists && artifact.hash ? artifact.hash.slice(0, 12) : '尚未落盘';
    const ownerName = nodeNameById.get(artifact.ownerNodeId) || artifact.ownerNodeId || '未知节点';
    const ver = artifact.version || 1;
    const versionAlert = consumedVersion != null && consumedVersion < ver
        ? `（⚠️ 上游已从 v${consumedVersion} 升至 v${ver}）`
        : '';
    const header = `- [${statusLabel}] ${artifact.name}（ID：${artifact.id}，类型：${artifact.kind || 'spec'}，版本：v${ver}${versionAlert}，SHA-256：${digestText}，产出：${ownerName}）`;
    const details = [`  工作区相对路径：\`${artifact.path}\``];
    if (artifact.summary) details.push(`  摘要：${artifact.summary}`);
    return [header, ...details].join('\n');
}

function buildNodeSystemPrompt({ work, node, resolvedPacks = null, resolvedFramework = null, includeTalkReminder = false }) {
    const marker = `<!-- blueprint-node-context:${node.id} -->`;
    const lines = [
        marker,
        '[蓝图工作上下文]',
        `- 所属工作区：${work.workspace?.alias || ''}（路径：${work.workspace?.path || ''}）`,
        `- 蓝图工作：${work.name}（ID：${work.id}）`,
    ];
    if (work.goal) {
        lines.push(`- 工作目标：${work.goal}`);
    }
    lines.push(`- 当前节点：${node.name}（ID：${node.id}，类型：${node.kind || 'internal'}）`);
    if (node.description) {
        lines.push(`- 节点职责与契约：${node.description}`);
    }
    if (Array.isArray(node.descriptionAttachments) && node.descriptionAttachments.length > 0) {
        lines.push(`- 节点契约附件：${node.descriptionAttachments.map((a) => a.src ? `${a.name || '附件'}（${a.src}）` : (a.name || '附件')).join('；')}`);
    }
    const packLines = formatResolvedPacksLines(resolvedPacks);
    if (packLines.length > 0) {
        lines.push(...packLines);
    }
    const fwLines = formatFrameworkPromptLines(resolvedFramework, {
        activeTacticId: node.activeTacticId || '',
        includeTalkReminder: Boolean(includeTalkReminder),
    });
    if (fwLines.length > 0) {
        lines.push(...fwLines);
    }
    if (node.worktreePath) {
        lines.push(`- 独立工作树路径（git worktree）：${node.worktreePath}${node.isolation?.branch ? `（分支：${node.isolation.branch}）` : ''} — 请优先在此隔离工作树目录内修改代码，避免直接修改主工作区同名文件引发并行冲突。`);
    }
    if (node.forgeProjectId) {
        lines.push(`- 关联 V 工程 projectId：${node.forgeProjectId}（使用 pf_* 工具读写代码与提交工程验收请直接绑定该 projectId）`);
    }
    if (node.nodeType !== 'external' && node.flowlock?.enabled) {
        lines.push(`- [可选单路 Flowlock 已挂载]：本节点已开启单路 Flowlock 心流（间隔 ${node.flowlock.heartbeatSeconds || 10}s），可跨轮次连续自主推进；当任务完成或进入人工审批等待时，请在最终答复末尾输出 [[Flowlock::Complete]]（或 [[Flowlock::Stop]]）以自动结束心流，禁止无意义空转。`);
    }
    if (work.controlTopic?.topicId) {
        lines.push(`- 控制话题：${work.controlTopic.topicId}（总控：${work.controlTopic.agentName || work.controlTopic.agentId}）`);
    }

    const nodes = Array.isArray(work.nodes) ? work.nodes : [];
    const nodeNameById = new Map(nodes.map((item) => [item.id, `${item.code ? `${item.code} ` : ''}${item.name}`.trim()]));
    if (nodes.length > 0) {
        lines.push('- 当前分工表（仅条目，不共享其他节点对话历史）：');
        for (const item of nodes) {
            const selfTag = item.id === node.id ? ' ← 当前节点' : '';
            const desc = item.description ? ` — ${item.description}` : '';
            lines.push(`  - [${item.status || 'idle'}] ${item.name}（${item.id}，负责：${item.agentName || item.agentId}）${desc}${selfTag}`);
        }
    }

    const artifacts = Array.isArray(work.artifacts) ? work.artifacts : [];
    const artifactMap = new Map(artifacts.map((art) => [art.id, art]));
    const inputIds = Array.isArray(node.inputArtifactIds) ? node.inputArtifactIds : [];
    const inputVersions = node.inputArtifactVersions && typeof node.inputArtifactVersions === 'object'
        ? node.inputArtifactVersions
        : {};
    const inputArtifacts = inputIds.map((id) => artifactMap.get(id)).filter(Boolean);
    if (inputArtifacts.length > 0) {
        lines.push('- 输入依赖制品（请按工作区相对路径按需读取，不复制上游节点对话历史）：');
        for (const art of inputArtifacts) {
            lines.push(formatArtifactMeta(art, nodeNameById, inputVersions[art.id] ?? null));
        }
    }

    const staleReasons = Array.isArray(node.staleReasons) ? node.staleReasons : [];
    if (staleReasons.length > 0) {
        lines.push('- ⚠️ 上游制品版本过期警示（以下依赖已发生版本更新，请重新读取工作区最新文件并核对影响后再产出）：');
        for (const reason of staleReasons) {
            const scopeTag = reason.direct === false ? '上游链传递' : '直接依赖';
            lines.push(`  - [${scopeTag}] ${reason.artifactName}（${reason.path}）：v${reason.fromVersion} → v${reason.toVersion}`);
        }
    }

    const ownedArtifacts = artifacts.filter((art) => art && art.ownerNodeId === node.id);
    if (ownedArtifacts.length > 0) {
        lines.push('- 本节点已登记输出制品：');
        for (const art of ownedArtifacts) {
            lines.push(formatArtifactMeta(art, nodeNameById));
        }
    }

    const notes = Array.isArray(work.notes) ? work.notes : [];
    const relatedNotes = notes.filter((n) => n && (n.fromNodeId === node.id || n.toNodeId === node.id)).slice(-8);
    if (relatedNotes.length > 0) {
        lines.push('- 与本节点相关的纸条往来（点对点摘要，仅近期条目）：');
        for (const n of relatedNotes) {
            const fromLabel = nodeNameById.get(n.fromNodeId) || n.fromNodeId;
            const toLabel = nodeNameById.get(n.toNodeId) || n.toNodeId;
            const dirLabel = n.toNodeId === node.id ? `收到来自 ${fromLabel}` : `寄给 ${toLabel}`;
            const statusText = n.status === 'replied' ? '已回复' : (n.status === 'awaiting_reply' ? '待回复' : '已送达');
            lines.push(`  - [${statusText}] (${n.id}) ${dirLabel}：${n.content}`);
            if (n.replyContent) {
                lines.push(`    回执：${n.replyContent}`);
            }
        }
    }

    const completedWorkers = nodes.filter((n) => n && n.id !== node.id && n.status === 'done' && (n.completionSummary || (Array.isArray(artifacts) && artifacts.some((a) => a && a.ownerNodeId === n.id))));
    if (completedWorkers.length > 0) {
        lines.push('- 已完成节点结项摘要（下游可参考其定稿制品与结论）：');
        for (const cw of completedWorkers) {
            const sum = cw.completionSummary ? `：${cw.completionSummary}` : '';
            lines.push(`  - [done] ${cw.code ? `${cw.code} ` : ''}${cw.name}${sum}`);
        }
    }

    const inbox = Array.isArray(work.inbox) ? work.inbox : [];
    const pendingInbox = inbox.filter((item) => item && item.nodeId === node.id && item.status === 'pending');
    if (pendingInbox.length > 0) {
        lines.push('- 本节点待用户审批/答复事项（等待收件箱处理）：');
        for (const item of pendingInbox) {
            const kindText = item.kind === 'completion_review'
                ? '结项验收'
                : (item.kind === 'artifact_approval' ? '关键制品审批' : '待答复提问');
            lines.push(`  - [${kindText}] (${item.id}) ${item.title}${item.prompt ? ` — ${item.prompt}` : ''}`);
        }
    }

    const isControlNode = Boolean(work.controlTopic?.topicId && work.controlTopic.topicId === node.topicId)
        || node.id === 'node_root';
    if (isControlNode) {
        const allPendingInbox = inbox.filter((item) => item && item.status === 'pending');
        const allPendingProposals = (Array.isArray(work.proposals) ? work.proposals : []).filter((p) => p && p.status === 'pending');
        const activeWorkers = nodes.filter((n) => n && n.id !== node.id && n.status === 'running');
        const staleOrErrorWorkers = nodes.filter((n) => n && n.id !== node.id && (n.status === 'error' || (Array.isArray(n.staleReasons) && n.staleReasons.length > 0)));
        const awaitingNotes = notes.filter((n) => n && n.status === 'awaiting_reply');

        lines.push('- [总控全局视图与回执识别准则]：');
        lines.push('  - 身份消歧：本控制话题历史中出现的「[蓝图节点回执]」（仅关键事件摘要，不含节点正文）「[蓝图版本传播]」「✅ 节点已完成」类消息来自各子节点或外部执行器（如 AGY）自动投递，并非你本人亲笔回复；请据实区分总控决策与子节点交付，不要冒认子节点产出。');
        lines.push('  - 信息获取：普通回合不会回执控制话题；节点详细输出在其独立话题内，可随时用 BlueprintController 的 GetWorkStatus / ListNodes / GetArtifact 拉取，不必等回执。');
        lines.push(`  - 全局态势速览：待审批/待答复收件箱 ${allPendingInbox.length} 项、待确认分工方案 ${allPendingProposals.length} 份、运行/排队中节点 ${activeWorkers.length} 个、待回复纸条 ${awaitingNotes.length} 条、异常或版本过期节点 ${staleOrErrorWorkers.length} 个。`);
        if (allPendingInbox.length > 0) {
            lines.push(`  - 待人工拍板事项：${allPendingInbox.slice(0, 5).map((item) => `${item.title}（${item.id}）`).join('；')}`);
        }
        if (staleOrErrorWorkers.length > 0) {
            lines.push(`  - 需关注异常/过期节点：${staleOrErrorWorkers.map((n) => `${n.code || ''} ${n.name}(${n.status})`.trim()).join('、')}`);
        }
    }

    lines.push('- 协作规则：以工作区内的共享文件与制品为事实源；仅在当前工作区范围内施工，涉及代码改动时结合 V 工程（ProjectForge）执行。');
    lines.push(
        `- 正式协作工具（BlueprintController，优先使用）：当前若可用工具 \`BlueprintController\`，请优先直接调用其命令与蓝图联动（传 \`work_id: "${work.id}"\`, \`node_id: "${node.code || node.id}"\`），可直接获得实时返回与路径校验，无需在回复正文堆砌大段协议块：\n`
        + '  - 只读查询：`GetWorkStatus`（全局态势）、`ListNodes`（节点目录）、`GetArtifact`（制品详情及 `read_content=true` 读正文）\n'
        + '  - 协作写回：`PublishArtifact`、`SendNote`、`ReplyNote`、`AskUser`、`ProposeNodes`、`SubmitCompletion`'
    );
    lines.push('- 回执与信息获取：你的普通回复只留在本节点话题，不会逐回合回执到控制话题；只有关键事件（登记制品/收件箱待办/分工方案）与结项确认才会向总控回执结构化摘要。要让总控或下游获知关键结论，请用 PublishArtifact 登记制品、SubmitCompletion 提交结项、SendNote 递纸条或 AskUser 提问。');
    lines.push(
        '- 无工具回退·制品登记协议：若未挂载 BlueprintController 工具，可在回复末尾附带结构化块登记到蓝图制品台账（每项一块）：\n'
        + '<<<[BLUEPRINT_PUBLISH_ARTIFACT]>>>\n'
        + '{"id":"可选唯一ID","kind":"style-contract|model-manifest|scene-manifest|spec|code|asset","name":"制品名称","path":"相对工作区路径","summary":"核心内容摘要"}\n'
        + '<<<[END_BLUEPRINT_PUBLISH_ARTIFACT]>>>'
    );
    lines.push(
        '- 节点纸条协议（点对点问答，禁止复制完整历史，最多 2000 字）：\n'
        + '  1) 向其他节点提问或索要制品确认：\n'
        + '<<<[BLUEPRINT_SEND_NOTE]>>>\n'
        + '{"toNodeId":"目标节点编号(如N1)或ID","content":"具体问题或需要对齐的边界","wantReply":true}\n'
        + '<<<[END_BLUEPRINT_SEND_NOTE]>>>\n'
        + '  2) 若在回应待回复的纸条，可附带定向回执块（否则本轮结束自动将回复摘要寄回，一张只回一次）：\n'
        + '<<<[BLUEPRINT_REPLY_NOTE]>>>\n'
        + '{"noteId":"纸条ID","reply":"针对该纸条的明确结论"}\n'
        + '<<<[END_BLUEPRINT_REPLY_NOTE]>>>'
    );
    lines.push(
        '- 收件箱提问协议（仅当确实需要用户拍板选型、补充缺失需求或审批关键产出时附带）：\n'
        + '<<<[BLUEPRINT_ASK_USER]>>>\n'
        + '{"title":"简短标题","question":"需要用户回答或确认的具体问题","options":["可选方案A","可选方案B"]}\n'
        + '<<<[END_BLUEPRINT_ASK_USER]>>>'
    );
    lines.push(
        '- 分工方案协议（当你作为总控或规划节点需要拆解建议下游节点时，附带此块供用户确认后建节点，不会自动开工）：\n'
        + '<<<[BLUEPRINT_PROPOSE_NODES]>>>\n'
        + '{"title":"分工方案标题","summary":"整体分工思路","nodes":[{"name":"节点名称","description":"岗位职责与交付契约","agentName":"可选执行Agent名称","model":"可选覆盖模型","parentRef":"可选父节点编号(如N0)"}]}\n'
        + '<<<[END_BLUEPRINT_PROPOSE_NODES]>>>'
    );
    lines.push(
        '- 交卷验收协议（当你认为已完成节点全部契约与产出、准备交由用户验收结项时附带，节点将进入待确认状态）：\n'
        + '<<<[BLUEPRINT_SUBMIT_COMPLETION]>>>\n'
        + '{"title":"可选验收标题","summary":"最终结项结论与核心产物说明"}\n'
        + '<<<[END_BLUEPRINT_SUBMIT_COMPLETION]>>>'
    );
    return { marker, text: lines.join('\n') };
}

function injectIntoMessages(messages, promptText, marker) {
    if (!Array.isArray(messages) || !promptText) return messages;
    const alreadyInjected = messages.some((msg) => {
        if (!msg || msg.role !== 'system') return false;
        if (typeof msg.content === 'string') return msg.content.includes(marker);
        if (Array.isArray(msg.content)) {
            return msg.content.some((part) => part && typeof part.text === 'string' && part.text.includes(marker));
        }
        return false;
    });
    if (alreadyInjected) return messages;

    const cloned = messages.map((msg) => (msg && typeof msg === 'object' ? { ...msg } : msg));
    const sysIndex = cloned.findIndex((msg) => msg && msg.role === 'system');
    if (sysIndex === -1) {
        cloned.unshift({ role: 'system', content: promptText });
        return cloned;
    }

    const sysMsg = cloned[sysIndex];
    if (typeof sysMsg.content === 'string') {
        sysMsg.content = sysMsg.content.trim()
            ? `${sysMsg.content}\n\n${promptText}`
            : promptText;
    } else if (Array.isArray(sysMsg.content)) {
        sysMsg.content = [...sysMsg.content, { type: 'text', text: `\n\n${promptText}` }];
    } else {
        sysMsg.content = promptText;
    }
    return cloned;
}

function createPromptInjector() {
    // topicId -> { work, node }
    const byTopicId = new Map();
    // `${kind}:${id}` -> pack
    const packMap = new Map();
    let userFrameworkBlocks = [];
    const workFrameworkBlocks = new Map();

    function setPacks(packs = []) {
        packMap.clear();
        if (!Array.isArray(packs)) return;
        for (const pack of packs) {
            if (pack && pack.kind && pack.id) {
                packMap.set(`${pack.kind}:${pack.id}`, pack);
            }
        }
    }

    function setFrameworkBlocks({ userBlocks, workId, workBlocks } = {}) {
        if (Array.isArray(userBlocks)) userFrameworkBlocks = userBlocks;
        if (workId && Array.isArray(workBlocks)) workFrameworkBlocks.set(workId, workBlocks);
    }

    function indexWork(workState) {
        if (!workState || typeof workState !== 'object' || !workState.id) return;
        // 先清理该 workId 的旧映射，避免删除或改名后残留
        for (const [topicId, entry] of byTopicId.entries()) {
            if (entry.work.id === workState.id) {
                byTopicId.delete(topicId);
            }
        }
        const nodes = Array.isArray(workState.nodes) ? workState.nodes : [];
        for (const node of nodes) {
            if (node?.topicId && node?.agentId) {
                byTopicId.set(node.topicId, { work: workState, node });
            }
        }
    }

    function handleRequestMessages(messages, context) {
        if (!context?.topicId || !context?.agentId) return messages;
        const entry = byTopicId.get(context.topicId);
        if (!entry) return messages;
        if (entry.node.agentId !== context.agentId) return messages;
        if (entry.node.nodeType === 'external') return messages;
        const resolvedPacks = resolveNodePacks(packMap, entry.node);
        const resolvedFramework = resolveNodeFramework({
            node: entry.node,
            masterPack: resolvedPacks?.master || null,
            userBlocks: userFrameworkBlocks,
            workBlocks: workFrameworkBlocks.get(entry.work?.id) || [],
        });
        const { marker, text } = buildNodeSystemPrompt({
            ...entry,
            resolvedPacks,
            resolvedFramework,
            includeTalkReminder: Boolean(context?.includeTalkReminder),
        });
        return injectIntoMessages(messages, text, marker);
    }

    function handleRequestModelConfig(modelConfig, context) {
        if (!context?.topicId || !context?.agentId || !modelConfig || typeof modelConfig !== 'object') {
            return modelConfig;
        }
        const entry = byTopicId.get(context.topicId);
        if (!entry || entry.node.agentId !== context.agentId) return modelConfig;
        if (entry.node.nodeType === 'external') return modelConfig;
        const overrideModel = typeof entry.node.model === 'string' ? entry.node.model.trim() : '';
        if (!overrideModel) return modelConfig;
        return { ...modelConfig, model: overrideModel };
    }

    /**
     * 聊天核心自己组装请求：把节点提示词与模型覆盖作为 submit 的 options 交给核心。
     * 与旧 chat:request-messages / chat:request-model-config 钩子保持同一份判定。
     */
    function buildRequestOptions(context) {
        if (!context?.topicId || !context?.agentId) return null;
        const entry = byTopicId.get(context.topicId);
        if (!entry || entry.node.agentId !== context.agentId) return null;
        if (entry.node.nodeType === 'external') return null;
        const resolvedPacks = resolveNodePacks(packMap, entry.node);
        const resolvedFramework = resolveNodeFramework({
            node: entry.node,
            masterPack: resolvedPacks?.master || null,
            userBlocks: userFrameworkBlocks,
            workBlocks: workFrameworkBlocks.get(entry.work?.id) || [],
        });
        const { text } = buildNodeSystemPrompt({
            ...entry,
            resolvedPacks,
            resolvedFramework,
            includeTalkReminder: Boolean(context?.includeTalkReminder),
        });
        const options = {};
        if (text) options.systemPromptAppend = text;
        const overrideModel = typeof entry.node.model === 'string' ? entry.node.model.trim() : '';
        if (overrideModel) options.model = overrideModel;
        return Object.keys(options).length ? options : null;
    }

    function clear() {
        byTopicId.clear();
        packMap.clear();
    }

    return {
        setPacks,
        setFrameworkBlocks,
        indexWork,
        handleRequestMessages,
        handleRequestModelConfig,
        buildRequestOptions,
        clear,
        size: () => byTopicId.size,
    };
}

module.exports = {
    buildNodeSystemPrompt,
    injectIntoMessages,
    createPromptInjector,
};
