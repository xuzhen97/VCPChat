import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const frameworkStore = require('../modules/blueprint/frameworkStore.js');
const tacticSelector = require('../modules/blueprint/tacticSelector.js');
const { createPromptInjector } = require('../modules/blueprint/promptInjector.js');
const packStore = require('../modules/blueprint/packStore.js');

test('M2 frameworkStore：5 层级联覆盖与 disabled 抑制继承（不要）', () => {
    const node = {
        id: 'n1',
        kind: 'plan',
        masterId: 'master_plan_architect',
        frameworkOverrides: [
            { id: 'plan_vision', slot: 'before_turn', disabled: true },
            { id: 'custom_guard', slot: 'before_node', title: '节点自检', text: '交付前先跑单测', order: 5 },
        ],
    };
    const resolved = frameworkStore.resolveNodeFramework({
        node,
        userBlocks: [
            { id: 'plan_divide', slot: 'before_turn', masterId: 'master_plan_architect', title: '自定义分工', cue: '用户覆盖', text: '自定义分工正文', order: 25 },
        ],
    });
    assert.equal(resolved.before_turn.length, 1, 'plan_vision 应被 node 层 disabled 屏蔽');
    assert.equal(resolved.before_turn[0].id, 'plan_divide');
    assert.equal(resolved.before_turn[0].title, '自定义分工', 'user 层同名 block 应覆盖 builtin');
    assert.equal(resolved.before_node.length, 1);
    assert.equal(resolved.before_node[0].id, 'custom_guard');
    assert.ok(resolved.during_turn.some((b) => b.id === 'talk_reminder'), '应保留内置轮中提醒');
});

test('M2 tacticSelector：单阶段直通、多阶段路由选择、超时/无通道优雅降级', async () => {
    const tactics = [
        { id: 'plan_vision', title: '目标澄清', cue: '需求模糊时' },
        { id: 'plan_divide', title: '拆解分工', cue: '边界明确准备分工时' },
    ];

    const emptyRes = await tacticSelector.selectTacticForTurn({ tactics: [] });
    assert.equal(emptyRes.tacticId, '');

    const singleRes = await tacticSelector.selectTacticForTurn({ tactics: [tactics[0]], currentTacticId: '' });
    assert.equal(singleRes.tacticId, 'plan_vision');
    assert.equal(singleRes.changed, true);

    const selectedRes = await tacticSelector.selectTacticForTurn({
        tactics,
        currentTacticId: 'plan_vision',
        incomingMessage: '需求已经全部确认，现在请帮我拆分并行子节点',
        transport: { send: async () => ({ content: '2' }) },
    });
    assert.equal(selectedRes.tacticId, 'plan_divide');
    assert.equal(selectedRes.changed, true);
    assert.equal(selectedRes.reason, 'selected');

    const fallbackRes = await tacticSelector.selectTacticForTurn({
        tactics,
        currentTacticId: 'plan_divide',
        transport: { send: async () => { throw new Error('network down'); } },
    });
    assert.equal(fallbackRes.tacticId, 'plan_divide');
    assert.equal(fallbackRes.changed, false);
    assert.equal(fallbackRes.reason, 'error-fallback');
});

test('M2 promptInjector：按 activeTacticId 注入对应轮前阶段与可用阶段列表，并支持 master_spark_explorer', () => {
    const injector = createPromptInjector();
    injector.setPacks(packStore.BUILTIN_PACKS);
    const work = {
        id: 'work_m2',
        name: 'M2框架测试',
        workspace: { alias: 'ws', path: 'D:/tmp' },
        nodes: [
            {
                id: 'n_spark',
                code: 'N1',
                name: '探索节点',
                nodeType: 'internal',
                agentId: 'agent_1',
                topicId: 'topic_1',
                masterId: 'master_spark_explorer',
                activeTacticId: 'spark_run',
            },
        ],
    };
    injector.indexWork(work);
    const msgs = injector.handleRequestMessages(
        [{ role: 'user', content: '开始执行' }],
        { agentId: 'agent_1', topicId: 'topic_1', includeTalkReminder: true },
    );
    const sys = msgs.find((m) => m.role === 'system')?.content || '';
    assert.match(sys, /可用阶段页（轮前 Selector 路由）/);
    assert.match(sys, /当前轮前阶段：收敛执行（Run）/);
    assert.match(sys, /轮中提醒·长程进度汇报提醒/);
});
