// 蓝图工作台 S0.5 单测：节点提示词按 topicId + agentId 精准注入，普通聊天零污染，防重复注入。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { createPromptInjector } = require('../modules/blueprint/promptInjector.js');

const sampleWork = {
    id: 'work_1',
    name: '新手村美术管线',
    goal: '完成风格契约、模型与场景整合',
    workspace: { id: 'ws_1', alias: '游戏仓库', path: 'D:/GameRepo' },
    controlTopic: { agentId: 'agent_ctrl', agentName: '总控', topicId: 'topic_ctrl' },
    nodes: [
        {
            id: 'node_style',
            name: '美术风格契约',
            description: '产出 style-contract.json',
            kind: 'internal',
            agentId: 'agent_art',
            agentName: '主美',
            topicId: 'topic_node_style',
            status: 'idle',
            forgeProjectId: 'pf_101',
        },
        {
            id: 'node_model',
            name: '模型制作',
            description: '产出 model-manifest.json',
            kind: 'internal',
            agentId: 'agent_model',
            agentName: '建模师',
            topicId: 'topic_node_model',
            status: 'idle',
            forgeProjectId: null,
        },
    ],
};

test('普通聊天或不匹配的 agentId 零污染，原样返回 messages', () => {
    const injector = createPromptInjector();
    injector.indexWork(sampleWork);

    const original = [
        { role: 'system', content: '普通人设' },
        { role: 'user', content: '你好' },
    ];
    assert.strictEqual(injector.handleRequestMessages(original, { agentId: 'agent_art', topicId: 'topic_ordinary' }), original);
    assert.strictEqual(injector.handleRequestMessages(original, { agentId: 'agent_wrong', topicId: 'topic_node_style' }), original);
    assert.strictEqual(injector.handleRequestMessages(original, {}), original);
});

test('命中蓝图节点 topicId 时精准注入工作区、契约、V工程与分工表，且不修改原数组', () => {
    const injector = createPromptInjector();
    injector.indexWork(sampleWork);

    const original = [
        { role: 'system', content: '你是专业主美。' },
        { role: 'user', content: '开始制作风格规范' },
    ];
    const next = injector.handleRequestMessages(original, {
        agentId: 'agent_art',
        topicId: 'topic_node_style',
    });

    assert.notStrictEqual(next, original);
    assert.equal(original[0].content, '你是专业主美。');
    assert.match(next[0].content, /\[蓝图工作上下文\]/);
    assert.match(next[0].content, /游戏仓库/);
    assert.match(next[0].content, /D:\/GameRepo/);
    assert.match(next[0].content, /美术风格契约/);
    assert.match(next[0].content, /pf_101/);
    assert.match(next[0].content, /模型制作/);
    assert.match(next[0].content, /← 当前节点/);

    // 节点带契约附件时注入契约附件清单
    const workWithContractAtt = {
        ...sampleWork,
        nodes: sampleWork.nodes.map((n) => (
            n.id === 'node_style'
                ? { ...n, descriptionAttachments: [{ name: 'moodboard.png', src: 'file:///C:/moodboard.png', type: 'image/png' }] }
                : n
        )),
    };
    injector.indexWork(workWithContractAtt);
    const withContractNext = injector.handleRequestMessages(original, {
        agentId: 'agent_art',
        topicId: 'topic_node_style',
    });
    assert.match(withContractNext[0].content, /节点契约附件：moodboard\.png（file:\/\/\/C:\/moodboard\.png）/);

    // 幂等：重复调用不二次注入
    const twice = injector.handleRequestMessages(next, {
        agentId: 'agent_art',
        topicId: 'topic_node_style',
    });
    assert.strictEqual(twice, next);
});

test('无 system 消息时自动前置 system 消息，clear 后停止注入', () => {
    const injector = createPromptInjector();
    injector.indexWork(sampleWork);

    const noSys = [{ role: 'user', content: '开始' }];
    const next = injector.handleRequestMessages(noSys, {
        agentId: 'agent_model',
        topicId: 'topic_node_model',
    });
    assert.equal(next.length, 2);
    assert.equal(next[0].role, 'system');
    assert.match(next[0].content, /模型制作/);

    injector.clear();
    assert.equal(injector.size(), 0);
    assert.strictEqual(
        injector.handleRequestMessages(noSys, { agentId: 'agent_model', topicId: 'topic_node_model' }),
        noSys
    );
});

test('handleRequestModelConfig 仅对配置了 model 覆写的蓝图节点生效，普通聊天零污染', () => {
    const injector = createPromptInjector();
    injector.indexWork({
        ...sampleWork,
        nodes: [
            { ...sampleWork.nodes[0], model: 'claude-sonnet-4-5' },
            { ...sampleWork.nodes[1], model: '' },
        ],
    });

    const baseCfg = { model: 'default-model', temperature: 0.7 };
    // 命中带 model 覆写的节点：覆写 model，不改原对象
    const overridden = injector.handleRequestModelConfig(baseCfg, {
        agentId: 'agent_art',
        topicId: 'topic_node_style',
    });
    assert.deepEqual(overridden, { model: 'claude-sonnet-4-5', temperature: 0.7 });
    assert.equal(baseCfg.model, 'default-model');

    // 未设置覆写（跟随 Agent 默认模型）：原样返回
    assert.strictEqual(
        injector.handleRequestModelConfig(baseCfg, { agentId: 'agent_model', topicId: 'topic_node_model' }),
        baseCfg
    );
    // 普通聊天：原样返回
    assert.strictEqual(
        injector.handleRequestModelConfig(baseCfg, { agentId: 'agent_art', topicId: 'topic_ordinary' }),
        baseCfg
    );
});

test('S1.3 为下游节点精准注入输入依赖制品路径/版本/哈希与本节点产出制品及 PublishArtifact 协议', () => {
    const injector = createPromptInjector();
    injector.indexWork({
        ...sampleWork,
        artifacts: [
            {
                id: 'style_contract',
                kind: 'style-contract',
                name: '美术风格契约',
                path: 'art/style-contract.json',
                summary: '主色调与比例尺度定义',
                version: 2,
                hash: 'abcdef1234567890abcdef1234567890',
                fileExists: true,
                ownerNodeId: 'node_style',
                status: 'approved',
            },
            {
                id: 'model_manifest',
                kind: 'model-manifest',
                name: '角色资产清单',
                path: 'art/model-manifest.json',
                summary: '主角与 NPC 网格索引',
                version: 1,
                hash: '',
                fileExists: false,
                ownerNodeId: 'node_model',
                status: 'draft',
            },
        ],
        nodes: [
            sampleWork.nodes[0],
            { ...sampleWork.nodes[1], inputArtifactIds: ['style_contract'] },
        ],
    });

    const next = injector.handleRequestMessages([{ role: 'user', content: '按契约建模' }], {
        agentId: 'agent_model',
        topicId: 'topic_node_model',
    });
    const sys = next[0].content;
    assert.match(sys, /输入依赖制品/);
    assert.match(sys, /art\/style-contract\.json/);
    assert.match(sys, /v2/);
    assert.match(sys, /abcdef123456/);
    assert.match(sys, /已批/);
    assert.match(sys, /本节点已登记输出制品/);
    assert.match(sys, /art\/model-manifest\.json/);
    assert.match(sys, /尚未落盘/);
    assert.match(sys, /BLUEPRINT_PUBLISH_ARTIFACT/);
});

test('S1.4 为命中节点注入纸条往来摘要与 SendNote/ReplyNote 协议（不跨节点泄密）', () => {
    const injector = createPromptInjector();
    injector.indexWork({
        ...sampleWork,
        notes: [
            {
                id: 'note_q1',
                fromNodeId: 'node_model',
                toNodeId: 'node_style',
                content: '风格光影偏赛璐璐还是写实？',
                status: 'awaiting_reply',
                replyContent: '',
            },
            {
                id: 'note_unrelated',
                fromNodeId: 'node_style',
                toNodeId: 'node_other',
                content: '这条与模型节点无关的私密纸条',
                status: 'sent',
                replyContent: '',
            },
        ],
    });
    const next = injector.handleRequestMessages([{ role: 'user', content: '确认规范' }], {
        agentId: 'agent_art',
        topicId: 'topic_node_style',
    });
    const sys = next[0].content;
    assert.match(sys, /与本节点相关的纸条往来/);
    assert.match(sys, /note_q1/);
    assert.match(sys, /风格光影偏赛璐璐还是写实/);
    assert.match(sys, /BLUEPRINT_SEND_NOTE/);
    assert.match(sys, /BLUEPRINT_REPLY_NOTE/);

    const modelNext = injector.handleRequestMessages([{ role: 'user', content: '建模' }], {
        agentId: 'agent_model',
        topicId: 'topic_node_model',
    });
    assert.doesNotMatch(modelNext[0].content, /与模型节点无关的私密纸条/);
});

test('S1.5 为节点注入待处理收件箱事项与 BLUEPRINT_ASK_USER 协议', () => {
    const injector = createPromptInjector();
    injector.indexWork({
        ...sampleWork,
        inbox: [
            {
                id: 'inbox_q1',
                kind: 'question',
                nodeId: 'node_style',
                title: '确认描边粗细',
                prompt: '请选择 1px 或 2px 卡通描边',
                status: 'pending',
            },
        ],
    });
    const next = injector.handleRequestMessages([{ role: 'user', content: '继续' }], {
        agentId: 'agent_art',
        topicId: 'topic_node_style',
    });
    const sys = next[0].content;
    assert.match(sys, /本节点待用户审批\/答复事项/);
    assert.match(sys, /确认描边粗细/);
    assert.match(sys, /BLUEPRINT_ASK_USER/);
});

test('S1.6 为命中节点注入上游依赖版本过期警示与消费版本差异', () => {
    const injector = createPromptInjector();
    injector.indexWork({
        ...sampleWork,
        nodes: [
            sampleWork.nodes[0],
            {
                ...sampleWork.nodes[1],
                inputArtifactIds: ['art_style'],
                inputArtifactVersions: { art_style: 1 },
                staleReasons: [
                    {
                        artifactId: 'art_style',
                        artifactName: '美术风格契约',
                        path: 'art/style-contract.json',
                        fromVersion: 1,
                        toVersion: 2,
                        direct: true,
                    },
                ],
            },
        ],
        artifacts: [
            {
                id: 'art_style',
                kind: 'style-contract',
                name: '美术风格契约',
                path: 'art/style-contract.json',
                version: 2,
                hash: 'ffeedd1122334455',
                fileExists: true,
                ownerNodeId: 'node_style',
                status: 'draft',
            },
        ],
    });

    const next = injector.handleRequestMessages([{ role: 'user', content: '继续建模' }], {
        agentId: 'agent_model',
        topicId: 'topic_node_model',
    });
    const sys = next[0].content;
    assert.match(sys, /上游已从 v1 升至 v2/);
    assert.match(sys, /上游制品版本过期警示/);
    assert.match(sys, /\[直接依赖\] 美术风格契约/);
    assert.match(sys, /v1 → v2/);
    assert.match(sys, /BLUEPRINT_PROPOSE_NODES/);
});

test('S2.2 外部执行节点跳过 VCP 系统提示词与模型配置注入', () => {
    const injector = createPromptInjector();
    injector.indexWork({
        ...sampleWork,
        nodes: [
            {
                ...sampleWork.nodes[0],
                nodeType: 'external',
                kind: 'external',
                executor: 'agy',
                model: 'gemini-3-pro',
            },
        ],
    });
    const rawMsgs = [{ role: 'user', content: '执行脚本梳理' }];
    assert.strictEqual(
        injector.handleRequestMessages(rawMsgs, { agentId: 'agent_art', topicId: 'topic_node_style' }),
        rawMsgs
    );
    const rawCfg = { model: 'default-model' };
    assert.strictEqual(
        injector.handleRequestModelConfig(rawCfg, { agentId: 'agent_art', topicId: 'topic_node_style' }),
        rawCfg
    );
});

test('N0 控制话题注入总控全局态势与回执身份消歧准则（普通子节点不注入）', () => {
    const injector = createPromptInjector();
    injector.indexWork({
        ...sampleWork,
        controlTopic: { agentId: 'agent_ctrl', topicId: 'topic_ctrl', autoWake: false },
        nodes: [
            {
                id: 'node_root',
                code: 'N0',
                name: '做个小游戏',
                description: '总控统筹',
                agentId: 'agent_ctrl',
                agentName: 'Nova',
                topicId: 'topic_ctrl',
                status: 'waiting_reply',
            },
            {
                ...sampleWork.nodes[0],
                code: 'N1',
                status: 'running',
            },
            {
                ...sampleWork.nodes[1],
                code: 'N2',
                status: 'error',
                staleReasons: [{ artifactId: 'a1', artifactName: '契约', path: 'a.md', fromVersion: 1, toVersion: 2, direct: true }],
            },
        ],
        inbox: [
            { id: 'inb_1', nodeId: 'node_style', title: '审批美术规范', status: 'pending' },
        ],
        proposals: [
            { id: 'prop_1', title: '后续分工', status: 'pending', items: [] },
        ],
    });

    const ctrlNext = injector.handleRequestMessages([{ role: 'user', content: '当前进度如何？' }], {
        agentId: 'agent_ctrl',
        topicId: 'topic_ctrl',
    });
    const ctrlSys = ctrlNext[0].content;
    assert.match(ctrlSys, /总控全局视图与回执识别准则/);
    assert.match(ctrlSys, /并非你本人亲笔回复/);
    assert.match(ctrlSys, /待审批\/待答复收件箱 1 项/);
    assert.match(ctrlSys, /待确认分工方案 1 份/);
    assert.match(ctrlSys, /运行\/排队中节点 1 个/);
    assert.match(ctrlSys, /审批美术规范/);

    const workerNext = injector.handleRequestMessages([{ role: 'user', content: '执行' }], {
        agentId: 'agent_art',
        topicId: 'topic_node_style',
    });
    assert.doesNotMatch(workerNext[0].content, /总控全局视图与回执识别准则/);
});

test('S2.3 编码节点携带独立 worktreePath 与分支时注入隔离路径提示', () => {
    const injector = createPromptInjector();
    injector.indexWork({
        ...sampleWork,
        nodes: [
            {
                ...sampleWork.nodes[0],
                worktreePath: 'D:/GameRepo/.blueprint/worktrees/node_style',
                isolation: {
                    mode: 'auto',
                    status: 'ready',
                    branch: 'bp/1/n1',
                },
            },
        ],
    });

    const next = injector.handleRequestMessages([{ role: 'user', content: '开始编码' }], {
        agentId: 'agent_art',
        topicId: 'topic_node_style',
    });
    assert.match(next[0].content, /独立工作树路径（git worktree）：D:\/GameRepo\/\.blueprint\/worktrees\/node_style/);
    assert.match(next[0].content, /分支：bp\/1\/n1/);
});

test('S2.4 setPacks 按节点挂载的 masterId 与 skillIds 同步注入提示词，未挂载节点不注入', () => {
    const injector = createPromptInjector();
    injector.setPacks([
        {
            kind: 'master',
            id: 'master_game_art_director',
            name: '游戏主美',
            content: '严格锁定 64x64 像素格斗基准。',
        },
        {
            kind: 'skill',
            id: 'skill_palette',
            name: '色板校对',
            summary: '检查对比度',
            content: '背景明度低于 20%。',
        },
    ]);
    injector.indexWork({
        ...sampleWork,
        nodes: [
            {
                ...sampleWork.nodes[0],
                masterId: 'master_game_art_director',
                skillIds: ['skill_palette'],
            },
            sampleWork.nodes[1],
        ],
    });

    const artNext = injector.handleRequestMessages([{ role: 'user', content: '定稿' }], {
        agentId: 'agent_art',
        topicId: 'topic_node_style',
    });
    assert.match(artNext[0].content, /\[专家大师卡：游戏主美 \(master_game_art_director\)\]/);
    assert.match(artNext[0].content, /严格锁定 64x64 像素格斗基准/);
    assert.match(artNext[0].content, /技能「色板校对」\(skill_palette\)/);
    assert.match(artNext[0].content, /背景明度低于 20%/);

    const modelNext = injector.handleRequestMessages([{ role: 'user', content: '建模' }], {
        agentId: 'agent_model',
        topicId: 'topic_node_model',
    });
    assert.doesNotMatch(modelNext[0].content, /专家大师卡/);
    assert.doesNotMatch(modelNext[0].content, /色板校对/);
});

test('N5 promptInjector 注入已完成节点结项摘要与交卷验收协议', () => {
    const injector = createPromptInjector();
    injector.indexWork({
        ...sampleWork,
        nodes: [
            {
                ...sampleWork.nodes[0],
                status: 'done',
                completionSummary: '已锁定 64x64 暗黑赛博像素基调',
            },
            sampleWork.nodes[1],
        ],
    });
    const next = injector.handleRequestMessages([{ role: 'user', content: '继续' }], {
        agentId: 'agent_model',
        topicId: 'topic_node_model',
    });
    assert.match(next[0].content, /已完成节点结项摘要/);
    assert.match(next[0].content, /已锁定 64x64 暗黑赛博像素基调/);
    assert.match(next[0].content, /SubmitCompletion/);
    assert.match(next[0].content, /BLUEPRINT_SUBMIT_COMPLETION/);
});
