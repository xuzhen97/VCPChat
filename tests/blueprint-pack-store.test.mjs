// 蓝图工作台 S2.4 单测：系统与用户大师卡、技能包、工作模板（同名用户覆写、Markdown/JSON 导入、模板展开与导出）。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const packStore = require('../modules/blueprint/packStore.js');
const projectStore = require('../modules/blueprint/projectStore.js');

test('listPacks 返回系统内置大师卡/技能包/模板，同名同 ID 用户包自动覆写并在删除后恢复默认', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-packs-'));
    try {
        const defaults = await packStore.listPacks({ appDataRoot: tmpDir });
        assert.ok(defaults.some((p) => p.kind === 'master' && p.id === 'master_plan_architect' && p.source === 'builtin'));
        assert.ok(defaults.some((p) => p.kind === 'skill' && p.id === 'skill_contract_handoff' && p.source === 'builtin'));
        assert.ok(defaults.some((p) => p.kind === 'template' && p.id === 'tpl_game_art_pipeline' && p.nodes.length >= 4));

        // 覆写系统大师卡
        const savedOverride = await packStore.saveUserPack({
            appDataRoot: tmpDir,
            pack: {
                kind: 'master',
                id: 'master_game_art_director',
                name: '自定义主美规范（用户版）',
                summary: '强制 960x540 像素格斗规格',
                content: '所有角色切图必须对齐 64x64 网格。',
            },
        });
        assert.equal(savedOverride.source, 'user');
        assert.equal(savedOverride.overridesBuiltin, true);

        const afterOverride = await packStore.listPacks({ appDataRoot: tmpDir, kind: 'master' });
        const matched = afterOverride.filter((p) => p.id === 'master_game_art_director');
        assert.equal(matched.length, 1);
        assert.equal(matched[0].source, 'user');
        assert.equal(matched[0].overridesBuiltin, true);
        assert.match(matched[0].content, /64x64 网格/);

        // 删除用户覆写后自动恢复系统默认
        const delRes = await packStore.deleteUserPack({
            appDataRoot: tmpDir,
            kind: 'master',
            id: 'master_game_art_director',
        });
        assert.equal(delRes.deleted, true);
        assert.equal(delRes.restoredBuiltin, true);

        const afterRestore = await packStore.listPacks({ appDataRoot: tmpDir, kind: 'master' });
        const restored = afterRestore.find((p) => p.id === 'master_game_art_director');
        assert.equal(restored.source, 'builtin');
        assert.equal(restored.overridesBuiltin, false);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('importPackFromFile 支持 Markdown frontmatter 技能卡与 JSON 模板导入，并能解析和截断超长正文', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-import-'));
    try {
        const mdPath = path.join(tmpDir, 'SKILL.md');
        await fs.writeFile(mdPath, [
            '---',
            'name: 战斗手感校对规范',
            'description: 检查受击硬直与输入缓冲帧数',
            'tags: 战斗, 手感',
            '---',
            '',
            '# 战斗手感校对规范',
            '1. 确认 hitstop 帧数在 3~6 帧之间。',
            '2. 所有招式前摇后摇写入表配置。',
        ].join('\n'), 'utf8');

        const importedSkill = await packStore.importPackFromFile({
            appDataRoot: tmpDir,
            filePath: mdPath,
            kind: 'skill',
        });
        assert.equal(importedSkill.kind, 'skill');
        assert.equal(importedSkill.name, '战斗手感校对规范');
        assert.equal(importedSkill.summary, '检查受击硬直与输入缓冲帧数');
        assert.deepEqual(importedSkill.tags, ['战斗', '手感']);
        assert.equal(importedSkill.sourcePath, mdPath);

        const longResolved = packStore.resolveNodePacks(
            [{ ...importedSkill, content: 'A'.repeat(200) }],
            { skillIds: [importedSkill.id] }
        );
        const lines = packStore.formatResolvedPacksLines(longResolved, { maxSkillChars: 40 });
        assert.match(lines.join('\n'), /提示过长已截断/);
        assert.match(lines.join('\n'), /SKILL\.md/);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('applyTemplateNodes 按模板创建待命节点树（不开工），createTemplateFromWork 可回导为可复用模板', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-bp-tpl-'));
    try {
        const wsPath = path.join(tmpDir, 'ws-game');
        await fs.mkdir(wsPath, { recursive: true });
        let seq = 0;
        const createTopic = async (opts) => ({
            success: true,
            scope: { itemType: 'agent', itemId: opts.agentId, topicId: `topic_tpl_${++seq}` },
            topic: { id: `topic_tpl_${seq}`, name: opts.topicName },
        });
        const packs = await packStore.listPacks({ appDataRoot: tmpDir });
        const gameTpl = packs.find((p) => p.id === 'tpl_game_art_pipeline');
        assert.ok(gameTpl);

        const work = await projectStore.createWork({
            workspace: { id: 'ws_1', alias: '新手村', path: wsPath },
            name: '美术管线实例',
            goal: gameTpl.goal,
            controllerAgentId: 'agent_ctrl',
            controllerAgentName: '总控',
            rootMasterId: gameTpl.rootMasterId,
            rootSkillIds: gameTpl.rootSkillIds,
            createTopic,
            appDataRoot: tmpDir,
        });
        const applied = await projectStore.applyTemplateNodes({
            workspacePath: wsPath,
            workId: work.id,
            template: gameTpl,
            defaultAgentId: 'agent_ctrl',
            defaultAgentName: '总控',
            createTopic,
            appDataRoot: tmpDir,
        });

        assert.equal(applied.createdNodes.length, 4);
        assert.equal(applied.state.nodes.length, 5); // N0 + 4 个模板节点
        assert.ok(applied.createdNodes.every((n) => n.status === 'idle'));
        const story = applied.createdNodes[0];
        const style = applied.createdNodes[1];
        const scene = applied.createdNodes[3];
        assert.equal(style.parentId, story.id);
        assert.equal(style.masterId, 'master_game_art_director');
        assert.deepEqual(style.skillIds, ['skill_contract_handoff', 'skill_peer_qa_notes']);
        assert.equal(scene.isolation.mode, 'isolated');

        // 将当前工作保存为用户模板
        const savedTpl = await packStore.createTemplateFromWork(applied.state, {
            appDataRoot: tmpDir,
            name: '新手村自定义模板',
        });
        assert.equal(savedTpl.kind, 'template');
        assert.equal(savedTpl.nodes.length, 4);
        assert.equal(savedTpl.nodes[1].parentKey, savedTpl.nodes[0].key);
        assert.equal(savedTpl.rootMasterId, 'master_plan_architect');
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});
