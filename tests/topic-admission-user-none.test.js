// 回归：topicMessageAdmission.drain 必须尊重 user 消息的 triggerPolicy。
// 修复前：role === 'user' 无条件成为 requested，triggerPolicy:'none' 形同虚设，
// 蓝图模型覆盖路径（admission 落盘 + runModelOverrideTurn 自行调度）因此双回复、节点抽屉双气泡。
const test = require('node:test');
const assert = require('node:assert/strict');
const { TopicMessageAdmission } = require('../modules/services/topicMessageAdmission');

function createAdmission() {
    let disk = [];
    const committed = [];
    const advances = [];
    const admission = new TopicMessageAdmission({
        store: {
            load: async () => disk,
            save: async entries => { disk = structuredClone(entries); },
        },
        validate: async () => {},
        commit: async (_scope, message) => { committed.push(message); },
    });
    admission.advance = async (payload) => { advances.push(payload); };
    return { admission, committed, advances };
}

async function flush() {
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
}

for (const [role, policy, shouldAdvance] of [
    ['user', 'none', false],
    ['user', 'reply', true],
    ['assistant', 'none', false],
    ['assistant', 'reply', true],
]) {
    test(`admission drain: role=${role} triggerPolicy=${policy} → advance=${shouldAdvance}`, async t => {
        const { admission, committed, advances } = createAdmission();
        await admission.initialize();
        t.after(() => admission.dispose());
        const scope = { itemType: 'agent', itemId: 'agent_1', topicId: 'topic_1' };
        const messageId = `msg_${role}_${policy}`;
        await admission.submit({
            scope,
            message: { id: messageId, role, content: 'X' },
            triggerPolicy: policy,
        });
        await flush();
        assert.equal(committed.length, 1, '消息必须写盘（与是否推进无关）');
        assert.equal(committed[0].id, messageId);
        assert.equal(advances.length, shouldAdvance ? 1 : 0,
            `role=${role} policy=${policy} 的推进次数不符`);
        if (shouldAdvance) {
            assert.equal(advances[0].messageId, messageId);
            assert.equal(advances[0].automatic, role !== 'user');
        }
    });
}

test('admission drain: user+none 写盘后队列清空且不残留租约', async t => {
    const { admission, advances } = createAdmission();
    await admission.initialize();
    t.after(() => admission.dispose());
    const scope = { itemType: 'agent', itemId: 'agent_1', topicId: 'topic_2' };
    await admission.submit({
        scope,
        message: { id: 'msg_silent', role: 'user', content: '只写盘' },
        triggerPolicy: 'none',
    });
    await flush();
    assert.equal(advances.length, 0);
    assert.equal(admission.entries.length, 0, '已写盘的 none 条目应从队列移除');
    assert.equal(admission.leases.size, 0, '未推进不得持有租约');
});
