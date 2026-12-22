// 蓝图工作台（modules/blueprint）S0.1 最小骨架测试：清单、preload 声明、窗口来源校验、状态握手、主窗口入口注册。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const projectRoot = path.resolve(import.meta.dirname, '..');
const {
    createStatusHandler,
    isMainFrameOf,
    isBlueprintSender,
    WINDOW_FILE,
    WINDOW_URL,
} = require('../modules/blueprint/index.js');
const preloadApi = require('../modules/blueprint/preloadApi.js');
const { install } = await import('../modules/blueprint/renderer/index.js');
const { createBlueprintChatHost, toMessageAttachments, ensureBlueprintChatAssets } = await import('../modules/blueprint/renderer/vcpChatHost.mjs');
const { describeApis } = require('../preloads/core/registry.js');
const { JSDOM } = require('jsdom');
const { marked } = require('marked');
const morphdom = require('morphdom');

test('feature.json 清单有效且入口文件存在', () => {
    const manifestPath = path.join(projectRoot, 'modules', 'blueprint', 'feature.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.name, 'Blueprint');
    assert.equal(manifest.pluginType, 'feature');
    assert.equal(manifest.main, 'index.js');
    assert.equal(manifest.renderer, 'modules/blueprint/renderer/index.js');
    assert.ok(fs.existsSync(path.join(projectRoot, 'modules', 'blueprint', manifest.main)));
    assert.ok(fs.existsSync(path.join(projectRoot, manifest.renderer)));
    assert.ok(fs.existsSync(WINDOW_FILE));
});

test('preloadApi 声明正确的 handler 与角色', () => {
    assert.deepEqual(preloadApi.handlers, ['modules/blueprint/index.js']);
    assert.deepEqual(preloadApi.roles, ['chat']);
    assert.ok(preloadApi.api.blueprintOpen);
    assert.ok(preloadApi.api.blueprintGetStatus);
    assert.ok(preloadApi.api.blueprintListWorkspaces);
    assert.ok(preloadApi.api.blueprintListAgents);
    assert.ok(preloadApi.api.blueprintListModels);
    assert.ok(preloadApi.api.blueprintListWorks);
    assert.ok(preloadApi.api.blueprintCreateWork);
    assert.ok(preloadApi.api.blueprintOpenWork);
    assert.ok(preloadApi.api.blueprintUpdateControlTopic);
    assert.ok(preloadApi.api.blueprintCreateNode);
    assert.ok(preloadApi.api.blueprintGetNodeHistory);
    assert.ok(preloadApi.api.blueprintStartNode);
    assert.ok(preloadApi.api.blueprintPauseNode);
    assert.ok(preloadApi.api.blueprintResumeNode);
    assert.ok(preloadApi.api.blueprintDeleteNode);
    assert.ok(preloadApi.api.blueprintMoveNode);
    assert.ok(preloadApi.api.blueprintUpdateNodeModel);
    assert.ok(preloadApi.api.blueprintUpdateSettings);
    assert.ok(preloadApi.api.blueprintArtifactPublish);
    assert.ok(preloadApi.api.blueprintArtifactBindInputs);
    assert.ok(preloadApi.api.blueprintArtifactStatus);
    assert.ok(preloadApi.api.blueprintArtifactRemove);
    assert.ok(preloadApi.api.blueprintArtifactPickFile);
    assert.ok(preloadApi.api.blueprintNoteSend);
    assert.ok(preloadApi.api.blueprintInboxResolve);
    assert.ok(preloadApi.api.blueprintNodeAckStale);
    assert.ok(preloadApi.api.blueprintNodeOpenInChat);
    assert.ok(preloadApi.api.blueprintProposalApply);
    assert.ok(preloadApi.api.blueprintProposalDismiss);
    assert.ok(preloadApi.api.blueprintSelectAttachments);
    assert.ok(preloadApi.api.blueprintDropAttachments);
    assert.ok(preloadApi.api.blueprintPasteAttachment);
    assert.ok(preloadApi.api.blueprintGetFileAsBase64);
    assert.ok(preloadApi.api.blueprintGetOriginalMessageContent);
    assert.ok(preloadApi.api.onBlueprintEvent);
    assert.ok(preloadApi.api.blueprintMainBridgeReady);
    assert.ok(preloadApi.api.blueprintMainBridgeReply);
    assert.ok(preloadApi.api.onBlueprintMainBridgeCommand);
});

test('只放行允许的主框架与蓝图窗口页面', async () => {
    const frame = { url: WINDOW_URL };
    const win = { isDestroyed: () => false, webContents: { mainFrame: frame } };
    const validEvent = { sender: win.webContents, senderFrame: frame };

    assert.equal(isMainFrameOf(win, validEvent), true);
    assert.equal(isBlueprintSender(win, validEvent), true);
    assert.equal(isBlueprintSender(win, { sender: win.webContents, senderFrame: { url: 'file:///other.html' } }), false);
    assert.equal(isMainFrameOf(null, validEvent), false);
    assert.equal(isMainFrameOf({ ...win, isDestroyed: () => true }, validEvent), false);

    const status = createStatusHandler({
        allowed: (event) => isBlueprintSender(win, event),
        featureName: 'Blueprint',
        stage: 'S0.1',
    });
    assert.deepEqual(await status(validEvent), {
        success: true,
        data: { feature: 'Blueprint', stage: 'S0.1', ready: true },
    });
    assert.equal((await status({ sender: {}, senderFrame: frame })).success, false);
});

test('主窗口 renderer install 正确向 nextUiApps 注册蓝图入口', () => {
    const registered = [];
    let opened = 0;
    const prevWindow = globalThis.window;
    globalThis.window = {
        nextUiApps: {
            register(app) {
                registered.push(app);
            },
        },
        addEventListener() {},
    };
    try {
        install({ chatAPI: { blueprintOpen: () => { opened += 1; } } });
        assert.equal(registered.length, 1);
        assert.equal(registered[0].id, 'blueprint');
        assert.equal(registered[0].kind, 'internal');
        registered[0].openWindow();
        assert.equal(opened, 1);
    } finally {
        if (prevWindow === undefined) delete globalThis.window;
        else globalThis.window = prevWindow;
    }
});

test('vcpChatHost 转换图片附件结构、window.html CSP 放行媒体且 utility preload 暴露附件与图片预览能力', () => {
    const html = fs.readFileSync(WINDOW_FILE, 'utf8');
    assert.match(html, /img-src[^;]*file:/);
    assert.match(html, /img-src[^;]*blob:/);
    assert.match(html, /media-src[^;]*file:/);

    const utilityApis = new Set(
        describeApis()
            .filter((entry) => entry.roles.includes('utility'))
            .map((entry) => entry.name)
    );
    for (const requiredApi of [
        'blueprintSelectAttachments',
        'blueprintDropAttachments',
        'blueprintPasteAttachment',
        'blueprintGetFileAsBase64',
        'blueprintGetOriginalMessageContent',
        'readImageFromClipboard',
        'getPathForFile',
        'openImageViewer',
        'getEmoticonLibrary',
    ]) {
        assert.ok(utilityApis.has(requiredApi), `utility 角色缺少蓝图/原生能力 ${requiredApi}`);
    }

    const mapped = toMessageAttachments([
        {
            file: { name: 'concept.png', type: 'image/png', size: 2048 },
            localPath: 'file:///C:/attachments/concept.png',
            originalName: 'concept.png',
            _clientEditUid: 'uid_1',
            _fileManagerData: {
                internalPath: 'file:///C:/attachments/concept.png',
                type: 'image/png',
                name: 'concept.png',
                size: 2048,
            },
        },
    ]);
    assert.equal(mapped.length, 1);
    assert.equal(mapped[0].type, 'image/png');
    assert.equal(mapped[0].src, 'file:///C:/attachments/concept.png');
    assert.equal(mapped[0].name, 'concept.png');
    assert.equal(mapped[0]._clientEditUid, 'uid_1');
});

test('createBlueprintChatHost 原生复用 VCPChat createMessageRenderer 渲染图片附件与工具调用卡片', async () => {
    const dom = new JSDOM(
        '<!doctype html><html><body><div class="chat-messages-container" id="chat"></div></body></html>',
        { url: 'file:///D:/VCPHub/VCPChat/modules/blueprint/renderer/window.html', pretendToBeVisual: true }
    );
    const saved = {
        window: globalThis.window,
        document: globalThis.document,
        Node: globalThis.Node,
        NodeFilter: globalThis.NodeFilter,
        HTMLElement: globalThis.HTMLElement,
        MutationObserver: globalThis.MutationObserver,
        marked: globalThis.marked,
        morphdom: globalThis.morphdom,
        IntersectionObserver: globalThis.IntersectionObserver,
    };
    class DummyIntersectionObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
    }
    dom.window.IntersectionObserver = DummyIntersectionObserver;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.MutationObserver = dom.window.MutationObserver;
    globalThis.IntersectionObserver = DummyIntersectionObserver;
    globalThis.marked = marked;
    globalThis.morphdom = morphdom;

    const viewerCalls = [];
    try {
        const container = dom.window.document.getElementById('chat');
        const host = await createBlueprintChatHost({
            container,
            rawApi: {
                async getEmoticonLibrary() { return []; },
                openImageViewer(payload) { viewerCalls.push(payload); },
            },
        });
        host.setScope({
            agent: { id: 'agent_1', name: '主美' },
            topicId: 'topic_1',
        });
        await host.renderMessages([
            {
                id: 'u1',
                role: 'user',
                name: '主人',
                content: '参考这张设定图 ![立绘](file:///C:/ref/inline.png)',
                timestamp: 1000,
                attachments: [
                    { type: 'image/png', src: 'file:///C:/ref/hero.png', name: 'hero.png', size: 1024 },
                ],
            },
            {
                id: 'a1',
                role: 'assistant',
                name: '主美',
                content: [
                    '收到设定图。',
                    '<<<[TOOL_REQUEST]>>>\ntool_name:「始」FileOperator「末」,\ncommand:「始」Read「末」\n<<<[END_TOOL_REQUEST]>>>',
                    '<<<[ROLE_DIVIDE_USER]>>>\n\n[[VCP调用结果信息汇总:\n- 工具名称: FileOperator\n- 执行状态: ✅ SUCCESS\n- 返回内容: ok\nVCP调用结果结束]]\n\n<<<[END_ROLE_DIVIDE_USER]>>>',
                ].join('\n\n'),
                timestamp: 2000,
            },
        ]);

        const thumb = container.querySelector('img.message-attachment-image-thumbnail');
        assert.ok(thumb, '应渲染原生附件图片缩略图');
        assert.equal(thumb.src, 'file:///C:/ref/hero.png');
        thumb.click();
        assert.equal(viewerCalls.length, 1);
        assert.equal(viewerCalls[0].src, 'file:///C:/ref/hero.png');

        assert.ok(container.querySelector('.md-content img[src="file:///C:/ref/inline.png"]'), '应渲染正文 Markdown 图片');
        assert.ok(container.querySelector('[data-vcp-block-type="tool-use"]'), '应渲染原生 VCP 工具调用卡片');
        assert.ok(container.querySelector('[data-vcp-block-type="tool-result"]'), '应渲染原生 VCP 工具结果卡片');
        assert.doesNotMatch(container.textContent, /ROLE_DIVIDE_USER/);
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete globalThis[k];
            else globalThis[k] = v;
        }
        dom.window.close();
    }
});

test('window.html 具备左侧纵向扩展 Tab 导航轨 (.bp-rail) 与「节点信息」面板', () => {
    const html = fs.readFileSync(WINDOW_FILE, 'utf8');
    const dom = new JSDOM(html);
    const { document } = dom.window;
    try {
        const rail = document.querySelector('#bp-studio-view > nav.bp-rail#bp-rail');
        assert.ok(rail, '工作室左侧应存在纵向导航轨 .bp-rail');
        assert.equal(document.querySelector('.bp-drawer-tabs'), null, '应移除旧的顶部横向挤压 tab 条');

        const tabs = [...rail.querySelectorAll('[data-drawer-tab]')].map((el) => el.dataset.drawerTab);
        assert.deepEqual(tabs, ['chat', 'info', 'artifacts', 'notes', 'inbox', 'deps', 'packs']);

        for (const id of ['chat', 'info', 'artifacts', 'notes', 'inbox', 'deps', 'packs']) {
            assert.ok(document.getElementById(`bp-pane-${id}`), `应存在抽屉面板 #bp-pane-${id}`);
        }
        assert.ok(document.getElementById('bp-rail-toggle'));
        assert.ok(document.getElementById('bp-rail-collapse-btn'));
        assert.ok(document.getElementById('bp-rail-add-node'));
        assert.ok(document.getElementById('bp-info-children'));
        assert.ok(document.getElementById('bp-deps-ack-btn'));
        assert.ok(document.getElementById('bp-deps-edges-list'));
        assert.ok(document.getElementById('bp-node-open-vcp'));
        assert.ok(document.getElementById('bp-info-open-vcp'));
        assert.ok(document.getElementById('bp-proposals-list'));
    } finally {
        dom.window.close();
    }
});

test('主窗口 renderer/index.js 桥接支持 open-topic 切换 Agent 并打开对应独立话题', async () => {
    let commandHandler = null;
    const replies = [];
    const selected = [];
    const prevWindow = globalThis.window;
    globalThis.window = {
        nextUiApps: { register() {} },
        addEventListener() {},
    };
    try {
        install({
            chatAPI: {
                blueprintOpen() {},
                onBlueprintMainBridgeCommand(fn) { commandHandler = fn; },
                async blueprintMainBridgeReply(requestId, result) { replies.push({ requestId, result }); },
                async blueprintMainBridgeReady() { return { success: true }; },
            },
            refs: {
                currentSelectedItem: { get: () => ({ id: 'agent_other' }) },
                currentTopicId: { get: () => 'topic_old' },
            },
            itemListManager: {
                findItemById(id) {
                    return id === 'agent_art' ? { id: 'agent_art', name: '主美', avatarUrl: 'a.png' } : null;
                },
            },
            chatManager: {
                async selectItem(id, type, name) { selected.push(['item', id, type, name]); },
                async selectTopic(topicId) { selected.push(['topic', topicId]); },
            },
        });
        assert.equal(typeof commandHandler, 'function');
        await commandHandler({
            requestId: 'req_open_1',
            action: 'open-topic',
            payload: { agentId: 'agent_art', topicId: 'topic_art_1' },
        });
        assert.deepEqual(selected, [
            ['item', 'agent_art', 'agent', '主美'],
            ['topic', 'topic_art_1'],
        ]);
        assert.equal(replies.length, 1);
        assert.equal(replies[0].result.ok, true);
        assert.equal(replies[0].result.data.topicId, 'topic_art_1');
    } finally {
        if (prevWindow === undefined) delete globalThis.window;
        else globalThis.window = prevWindow;
    }
});

test('启动性能优化：window.html 去除阻塞聊天依赖、bootstrap 非阻塞且 ensureBlueprintChatAssets 幂等按需加载', async () => {
    const html = fs.readFileSync(WINDOW_FILE, 'utf8');
    assert.doesNotMatch(html, /vendor\/marked\.min\.js/);
    assert.doesNotMatch(html, /vendor\/highlight\.min\.js/);
    assert.doesNotMatch(html, /vendor\/katex\.min\.js/);
    assert.doesNotMatch(html, /styles\/messageRenderer\.css/);
    assert.doesNotMatch(html, /fontawesome-v6\.css/);
    assert.match(html, /styles\/themes\.css/);
    assert.match(html, /\.\/blueprint\.css/);

    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.doesNotMatch(windowJs, /chatHost\s*=\s*await\s+createBlueprintChatHost/);
    assert.match(windowJs, /function ensureChatHost\(\)/);
    assert.match(windowJs, /async function loadAgents\(\)/);
    assert.match(windowJs, /async function loadModels\(/);
    const forwarded = preloadApi.api.blueprintListModels.build({
        ipcRenderer: { invoke: (ch, ...args) => [ch, ...args] },
    })({ forceRefresh: true });
    assert.deepEqual(forwarded, ['blueprint:models-list', { forceRefresh: true }]);

    const prevNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { userAgent: 'Mozilla/5.0 Electron/35.0.0' },
    });
    const appended = [];
    const fakeDoc = {
        head: {
            querySelectorAll() { return []; },
            appendChild(el) {
                appended.push(el);
                queueMicrotask(() => el._listeners.load?.());
            },
        },
        createElement(tag) {
            return {
                tagName: tag.toUpperCase(),
                _listeners: {},
                addEventListener(type, fn) { this._listeners[type] = fn; },
                getAttribute() { return ''; },
            };
        },
    };
    try {
        await ensureBlueprintChatAssets({ doc: fakeDoc });
        await ensureBlueprintChatAssets({ doc: fakeDoc });
        assert.equal(appended.filter((el) => el.tagName === 'LINK').length, 8);
        assert.equal(appended.filter((el) => el.tagName === 'SCRIPT').length, 11);
    } finally {
        if (prevNav === undefined) delete globalThis.navigator;
        else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
    }
});

test('制品与文件可视化重构：双列卡片网格、目录树、右侧预览窗、通俗中文类型名与工作区文件 IPC', () => {
    assert.ok(preloadApi.api.blueprintListWorkspaceFiles);
    assert.ok(preloadApi.api.blueprintReadWorkspaceFile);
    assert.ok(preloadApi.api.blueprintRevealWorkspaceFile);

    const html = fs.readFileSync(WINDOW_FILE, 'utf8');
    const dom = new JSDOM(html);
    const { document } = dom.window;
    try {
        assert.ok(document.getElementById('bp-art-grid'));
        assert.ok(document.getElementById('bp-art-tree'));
        assert.ok(document.getElementById('bp-file-preview-pane'));
        assert.ok(document.getElementById('bp-art-view-scope'));
        assert.ok(document.getElementById('bp-art-type-filter'));
        assert.ok(document.getElementById('bp-art-search'));
        const kindLabels = [...document.querySelectorAll('#bp-art-kind option')].map((o) => o.textContent);
        assert.deepEqual(kindLabels, [
            '美术规范与风格',
            '角色与模型清单',
            '场景与布局清单',
            '设计文档 / 方案',
            '程序代码 / 脚本',
            '图片与素材文件',
        ]);
    } finally {
        dom.window.close();
    }

    const css = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint.css'), 'utf8');
    assert.match(css, /\.bp-art-form input:not\(\[type="checkbox"\]\)/);
    assert.match(css, /\.bp-check input\[type="checkbox"\]/);
});

test('S2.2 外部 agy 节点 UI 切换控件、queued 样式与 probe/models/job-query preload API', () => {
    assert.ok(preloadApi.api.blueprintProbeExternalCli);
    assert.ok(preloadApi.api.blueprintListExternalModels);
    assert.ok(preloadApi.api.blueprintQueryExternalJob);

    const html = fs.readFileSync(WINDOW_FILE, 'utf8');
    const dom = new JSDOM(html);
    const { document } = dom.window;
    try {
        assert.ok(document.getElementById('bp-node-type-toggle'));
        assert.ok(document.getElementById('bp-external-agy-fields'));
        assert.ok(document.getElementById('bp-ext-mode'));
        assert.ok(document.getElementById('bp-ext-effort'));
        assert.equal(document.getElementById('bp-ext-model')?.tagName, 'SELECT');
        assert.equal(document.getElementById('bp-ext-effort')?.value, '');
        assert.ok(document.querySelector('.bp-ext-advanced #bp-ext-effort'));
        assert.ok(document.getElementById('bp-ext-models-refresh'));
        assert.ok(document.getElementById('bp-ext-probe-btn'));
        assert.ok(document.getElementById('bp-info-ext-wrap'));
        assert.equal(document.getElementById('bp-node-agent')?.hasAttribute('required'), false);
    } finally {
        dom.window.close();
    }

    const css = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint.css'), 'utf8');
    assert.match(css, /\.bp-node-card\[data-status="queued"\] \.bp-node-spine/);
    assert.match(css, /\.bp-chip-ext/);
});

test('S2.2 外部节点使用独立 _blueprint_agy 记录载体，不借用总控 Agent', async () => {
    const os = await import('node:os');
    const fsPromises = await import('node:fs/promises');
    const {
        ensureExternalCarrierAgent,
        EXTERNAL_CARRIER_AGENT_ID,
        EXTERNAL_CARRIER_AGENT_NAME,
    } = require('../modules/blueprint/index.js');

    const tmpDir = await fsPromises.mkdtemp(path.join(os.default.tmpdir(), 'bp-carrier-'));
    try {
        const fakeMgr = {
            getAgentPaths(id) {
                const agentPath = path.join(tmpDir, id);
                return { agentPath, configPath: path.join(agentPath, 'config.json') };
            },
        };
        const id1 = await ensureExternalCarrierAgent(fakeMgr);
        const id2 = await ensureExternalCarrierAgent(fakeMgr);
        assert.equal(id1, EXTERNAL_CARRIER_AGENT_ID);
        assert.equal(id2, EXTERNAL_CARRIER_AGENT_ID);
        const cfg = JSON.parse(await fsPromises.readFile(path.join(tmpDir, EXTERNAL_CARRIER_AGENT_ID, 'config.json'), 'utf8'));
        assert.equal(cfg.name, EXTERNAL_CARRIER_AGENT_NAME);
        assert.equal(cfg.isExternalCarrier, true);
        assert.equal(cfg.streamOutput, false);
    } finally {
        await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
});

test('蓝图窗口阻断 file:// 整页跳转并将聊天区工作区链接导向预览窗', async () => {
    const bpIndex = require('../modules/blueprint/index.js');
    const preloadDef = require('../modules/blueprint/preloadApi.js');
    const {
        resolveBlueprintNavigationAction,
        WINDOW_URL: BP_WINDOW_URL,
        OPEN_EXTERNAL_URL,
    } = bpIndex;
    assert.equal(typeof resolveBlueprintNavigationAction, 'function');
    assert.equal(resolveBlueprintNavigationAction(BP_WINDOW_URL), 'allow');
    assert.equal(resolveBlueprintNavigationAction(`${BP_WINDOW_URL}#top`), 'allow');
    assert.equal(resolveBlueprintNavigationAction('https://example.com/docs'), 'open-external');
    assert.equal(resolveBlueprintNavigationAction('file:///D:/%E6%A0%BC%E6%96%97%E5%B0%8F%E6%B8%B8%E6%88%8F/index.html'), 'block');
    assert.equal(resolveBlueprintNavigationAction('javascript:alert(1)'), 'block');

    const indexSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'index.js'), 'utf8');
    assert.match(indexSrc, /setWindowOpenHandler/);
    assert.match(indexSrc, /will-navigate/);
    assert.match(indexSrc, /resolveBlueprintNavigationAction/);
    assert.equal(OPEN_EXTERNAL_URL, 'blueprint:open-external-url');
    assert.ok(preloadDef.api.blueprintOpenExternalUrl);

    const { resolveWorkspaceRelPathFromLink, BLUEPRINT_AGY_AVATAR_URL } = await import('../modules/blueprint/renderer/vcpChatHost.mjs');
    assert.match(BLUEPRINT_AGY_AVATAR_URL, /^data:image\/svg\+xml/);
    assert.deepEqual(
        resolveWorkspaceRelPathFromLink({
            href: 'file:///D:/%E6%A0%BC%E6%96%97%E5%B0%8F%E6%B8%B8%E6%88%8F/docs/01-%E6%95%85%E4%BA%8B%E4%B8%8E%E4%B8%96%E7%95%8C%E8%A7%82.md',
            workspacePath: 'D:\\格斗小游戏',
        }),
        { matched: true, relPath: 'docs/01-故事与世界观.md' }
    );
    assert.deepEqual(
        resolveWorkspaceRelPathFromLink({
            rawHref: './index.html#play',
            href: `${BP_WINDOW_URL}docs/ignored`,
            workspacePath: 'D:/格斗小游戏',
        }),
        { matched: true, relPath: 'index.html' }
    );
    assert.equal(
        resolveWorkspaceRelPathFromLink({
            href: 'file:///C:/Windows/win.ini',
            workspacePath: 'D:\\格斗小游戏',
        }).matched,
        false
    );
    assert.equal(
        resolveWorkspaceRelPathFromLink({
            rawHref: '../secret.txt',
            workspacePath: 'D:\\格斗小游戏',
        }).matched,
        false
    );
});

test('抽屉收件箱、纸条与交付物管理互斥分组且自动折叠空区块，避免同条目重复展示', () => {
    const html = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.html'), 'utf8');
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    for (const id of [
        'bp-proposals-section',
        'bp-inbox-node-section',
        'bp-inbox-all-section',
        'bp-note-node-section',
        'bp-note-all-section',
        'bp-art-all-section',
    ]) {
        assert.ok(doc.getElementById(id), `缺少去重区块节点 #${id}`);
    }

    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.match(windowJs, /otherItems\s*=\s*inbox\.filter\(\(i\)\s*=>\s*i\s*&&\s*i\.nodeId\s*!==\s*node\.id\)/);
    assert.match(windowJs, /otherNotes\s*=\s*notes\.filter\(\(n\)\s*=>\s*n\s*&&\s*n\.fromNodeId\s*!==\s*node\.id\s*&&\s*n\.toNodeId\s*!==\s*node\.id\)/);
    assert.match(windowJs, /otherArts\s*=\s*allArts\.filter\(\(a\)\s*=>\s*a\s*&&\s*a\.ownerNodeId\s*!==\s*node\.id\)/);
    assert.match(windowJs, /propSectionEl\.hidden\s*=\s*proposals\.length\s*===\s*0/);
    assert.match(windowJs, /viewport\.addEventListener\('wheel'[\s\S]*?event\.target\.closest\('\.bp-preview-pane/);
    assert.match(windowJs, /viewport\.addEventListener\('pointerdown'[\s\S]*?event\.target\.closest\('\.bp-preview-pane/);
});

test('N0 单聊总控群组级协作优化：发言分类、BP 系统头像、来源筛选条与子回执自动刷新', async () => {
    const html = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.html'), 'utf8');
    const dom = new JSDOM(html);
    assert.ok(dom.window.document.getElementById('bp-chat-speaker-filter'));

    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.match(windowJs, /renderControlSpeakerFilter/);
    assert.match(windowJs, /agentDirectory:\s*cachedAgents/);
    assert.match(windowJs, /isViewingControl/);

    const { classifyBlueprintMessage, BLUEPRINT_SYS_AVATAR_URL } = await import('../modules/blueprint/renderer/vcpChatHost.mjs');
    assert.match(BLUEPRINT_SYS_AVATAR_URL, /^data:image\/svg\+xml/);
    assert.deepEqual(
        classifyBlueprintMessage({
            role: 'assistant',
            name: 'N2 美术设计 · AGY',
            agentId: '_blueprint_agy',
            content: '[蓝图节点回执] 节点「美术设计」（node_123，话题 topic_1）已完成本轮回复',
            _metadata: { sourceKind: 'node-receipt', sourceNodeId: 'node_123', sourceNodeType: 'external' },
        }),
        { kind: 'external-receipt', sourceNodeId: 'node_123', speakerKey: 'node:node_123', speakerLabel: 'N2 美术设计 · AGY' }
    );
    assert.equal(
        classifyBlueprintMessage({
            role: 'assistant',
            name: 'Blueprint',
            content: '[蓝图版本传播] 制品「美学契约」升至 v2',
        }).kind,
        'stale-propagation'
    );
    assert.equal(
        classifyBlueprintMessage({
            role: 'assistant',
            name: 'Nova',
            content: '我已整理完任务拆解。',
        }).speakerKey,
        'controller'
    );

    const preloadDef = require('../modules/blueprint/preloadApi.js');
    assert.ok(preloadDef.api.blueprintMarkTopicRead);
    const bpIndex = require('../modules/blueprint/index.js');
    assert.equal(bpIndex.MARK_TOPIC_READ, 'blueprint:mark-topic-read');
    const mainRendererSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'index.js'), 'utf8');
    assert.match(mainRendererSrc, /blueprintMarkTopicRead/);
    assert.match(mainRendererSrc, /__blueprintTopicClickHookInstalled/);
});

test('S2.3 编码节点三层隔离：preload/index 通道注册与工作台隔离控件完整', () => {
    assert.ok(preloadApi.api.blueprintPrepareNodeIsolation);
    assert.ok(preloadApi.api.blueprintGetNodeIsolationStatus);
    assert.ok(preloadApi.api.blueprintMergeNodeIsolation);
    assert.ok(preloadApi.api.blueprintCleanupNodeIsolation);

    const bpIndex = require('../modules/blueprint/index.js');
    assert.equal(bpIndex.NODE_ISOLATION_PREPARE, 'blueprint:node-isolation-prepare');
    assert.equal(bpIndex.NODE_ISOLATION_STATUS, 'blueprint:node-isolation-status');
    assert.equal(bpIndex.NODE_ISOLATION_MERGE, 'blueprint:node-isolation-merge');
    assert.equal(bpIndex.NODE_ISOLATION_CLEANUP, 'blueprint:node-isolation-cleanup');

    const indexSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'index.js'), 'utf8');
    assert.match(indexSrc, /stage:\s*'S\d+\.\d+'/);

    const html = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.html'), 'utf8');
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    for (const id of [
        'bp-info-isolation-mode',
        'bp-info-worktree',
        'bp-info-iso-note',
        'bp-iso-prepare',
        'bp-iso-status',
        'bp-iso-merge',
        'bp-iso-cleanup',
        'bp-node-isolation-mode',
    ]) {
        assert.ok(doc.getElementById(id), `缺少 S2.3 隔离控件 #${id}`);
    }
});

test('S2.4 大师卡、技能包与工作模板：preload/index 通道注册与工作台控件完整', () => {
    for (const key of [
        'blueprintListPacks',
        'blueprintSavePack',
        'blueprintImportPack',
        'blueprintDeletePack',
        'blueprintSaveWorkTemplate',
        'blueprintUpdateNodePacks',
        'blueprintApplyTemplate',
    ]) {
        assert.ok(preloadApi.api[key], `缺少 preload API: ${key}`);
    }

    const bpIndex = require('../modules/blueprint/index.js');
    assert.equal(bpIndex.PACKS_LIST, 'blueprint:packs-list');
    assert.equal(bpIndex.PACK_SAVE, 'blueprint:pack-save');
    assert.equal(bpIndex.PACK_IMPORT, 'blueprint:pack-import');
    assert.equal(bpIndex.PACK_DELETE, 'blueprint:pack-delete');
    assert.equal(bpIndex.PACK_SAVE_WORK_TEMPLATE, 'blueprint:pack-save-work-template');
    assert.equal(bpIndex.NODE_PACKS_UPDATE, 'blueprint:node-packs-update');
    assert.equal(bpIndex.TEMPLATE_APPLY, 'blueprint:template-apply');

    const html = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.html'), 'utf8');
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    for (const id of [
        'bp-work-template',
        'bp-home-templates-section',
        'bp-home-templates-list',
        'bp-home-new-tpl',
        'bp-home-import-tpl',
        'bp-home-tpl-preview',
        'bp-home-tpl-preview-tree',
        'bp-template-dialog',
        'bp-tpl-nodes-list',
        'bp-save-as-template',
        'bp-drawer-packs-count',
        'bp-pane-packs',
        'bp-packs-search',
        'bp-packs-scope-summary',
        'bp-node-master',
        'bp-node-skills',
        'bp-pack-import-file',
        'bp-pack-editor',
        'bp-packs-list',
    ]) {
        assert.ok(doc.getElementById(id), `缺少 S2.4 提示包控件 #${id}`);
    }
    assert.ok(doc.querySelector('[data-drawer-tab="packs"]'), '缺少左侧导航轨大师与技能分类页签');
    const packsPane = doc.getElementById('bp-pane-packs');
    assert.equal(packsPane.querySelector('[data-pack-tab="template"]'), null, '工作模板应在首页管理，不应放在节点侧栏中');
    const infoPane = doc.getElementById('bp-pane-info');
    assert.equal(infoPane.querySelector('#bp-info-master'), null, '大师卡选择不应混放在节点信息页签内');
    assert.equal(infoPane.querySelector('#bp-info-skills'), null, '技能包勾选不应混放在节点信息页签内');
    assert.equal(doc.getElementById('bp-packs-dialog'), null, '已收口为侧栏分类，不应再留冗余弹窗');
});

test('S3.1/S3.2 扩展与集成：mcode 适配器控件就绪，阶段已推进至 S3.3 且 BlueprintController 桥接完整', () => {
    const indexSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'index.js'), 'utf8');
    assert.match(indexSrc, /stage:\s*'S3\.3'/);
    assert.match(indexSrc, /BLUEPRINT_CONTROLLER_BRIDGE_SYMBOL/);

    const html = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.html'), 'utf8');
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    const adapterSelect = doc.getElementById('bp-ext-adapter');
    assert.ok(adapterSelect, '缺少 #bp-ext-adapter 外部适配器下拉');
    const optionValues = [...adapterSelect.querySelectorAll('option')].map((o) => o.value);
    assert.deepEqual(optionValues, ['agy', 'minimax-code']);
    assert.ok(doc.getElementById('bp-ext-model-custom'), '缺少 #bp-ext-model-custom 自定义模型输入');
});

test('S3.3 重启恢复与单路 Flowlock：preload/index 通道注册、工作台控件与恢复接线完整', () => {
    assert.ok(preloadApi.api.blueprintSetNodeFlowlock, '缺少 preload API: blueprintSetNodeFlowlock');
    const bpIndex = require('../modules/blueprint/index.js');
    assert.equal(bpIndex.NODE_FLOWLOCK, 'blueprint:node-flowlock');

    const indexSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'index.js'), 'utf8');
    assert.match(indexSrc, /handleChannel\(WORK_OPEN,[\s\S]*?recoverAfterOpen\(state\)/, 'WORK_OPEN 后应执行重启恢复');
    assert.match(indexSrc, /handleChannel\(WORK_GET_ACTIVE,[\s\S]*?recoverAfterOpen\(state\)/, 'WORK_GET_ACTIVE 后应执行一次性重启恢复');
    assert.match(indexSrc, /keepExternalAliveOnExit: payload\.keepExternalAliveOnExit/, 'WORK_SETTINGS 应透传 keepExternalAliveOnExit');
    assert.match(indexSrc, /clear\(\{ keepDetachedJobs: Boolean\(latestWorkSettings\?\.keepExternalAliveOnExit\) \}\)/, 'dispose 应按设置决定是否保留 detached 任务');
    assert.match(indexSrc, /onTriggerFlowlock: \(agentId, topicId, opts = \{\}\) => triggerMainFlowlock\('flowlock-start'/);
    assert.match(indexSrc, /onStopFlowlock: \(agentId, topicId\) => triggerMainFlowlock\('flowlock-stop', \{ agentId, topicId \}\)/);

    const mainRendererSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'index.js'), 'utf8');
    assert.match(mainRendererSrc, /action === 'flowlock-recover'/);
    assert.match(mainRendererSrc, /action === 'flowlock-stop'/);

    const html = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.html'), 'utf8');
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    for (const id of [
        'bp-keep-alive-wrap',
        'bp-keep-external-alive',
        'bp-info-flowlock-wrap',
        'bp-info-flowlock-enabled',
        'bp-info-flowlock-label',
        'bp-flowlock-fields',
        'bp-info-flowlock-heartbeat',
        'bp-info-flowlock-prompt',
        'bp-info-flowlock-note',
    ]) {
        assert.ok(doc.getElementById(id), `缺少 S3.3 控件 #${id}`);
    }
    assert.ok(doc.getElementById('bp-pane-info').contains(doc.getElementById('bp-info-flowlock-enabled')), 'Flowlock 开关应位于节点信息面板');
    assert.ok(doc.querySelector('.bp-topbar-right')?.contains(doc.getElementById('bp-keep-external-alive')), '外部任务续跑开关应位于顶栏');

    const windowSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.match(windowSrc, /blueprintSetNodeFlowlock/);
    assert.match(windowSrc, /keepExternalAliveOnExit: checked/);
    assert.match(windowSrc, /res\.recovery/, '打开工作时应回显重启恢复摘要');

    const css = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint.css'), 'utf8');
    assert.match(css, /\.bp-flowlock-fields/);
    assert.match(css, /\.bp-topbar-check/);

    const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'feature.json'), 'utf8'));
    assert.ok(manifest.tests.includes('tests/blueprint-recovery.test.mjs'), 'feature.json 应注册 S3.3 恢复单测');
});

test('N13 节点心流锁按钮与冲突治理：锁按钮五态、flowlock-status 回显、takeover 接管接线完整', () => {
    const bpIndex = require('../modules/blueprint/index.js');
    assert.equal(bpIndex.FLOWLOCK_STATUS, 'blueprint:flowlock-status');
    assert.ok(preloadApi.api.blueprintFlowlockStatus, '缺少 preload API: blueprintFlowlockStatus');

    const indexSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'index.js'), 'utf8');
    assert.match(indexSrc, /handleChannel\(FLOWLOCK_STATUS,/);
    assert.match(indexSrc, /takeover: Boolean\(payload\.takeover\)/);
    assert.match(indexSrc, /res\.takeoverFrom/);
    assert.match(indexSrc, /armNodeFlowlockRequest\(res\.node, initialMessageId\)/, '运行中节点开启 Flowlock 应立即挂接请求');

    const mainRendererSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'index.js'), 'utf8');
    assert.match(mainRendererSrc, /action === 'flowlock-status'/);
    assert.match(mainRendererSrc, /isAgentLocked\?\.\(agentId\)/);
    assert.match(mainRendererSrc, /lockedTopicId === topicId/, 'flowlock-stop 应校验锁在目标话题上，防误停');

    const windowSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.match(windowSrc, /bp-card-lock/);
    assert.match(windowSrc, /class="bp-node-head-tools"/, '节点卡片头部应提供右侧工具区');
    assert.match(windowSrc, /bp-node-head-tools'\)\?\.appendChild\(lockBtn\)/, '锁按钮应挂在卡片头部工具区');
    assert.doesNotMatch(windowSrc, /bp-node-spine'\)\?\.appendChild\(lockBtn\)/, '锁按钮不应再挂进状态脊');
    assert.match(windowSrc, /function flowlockLockState\(node\)/);
    assert.match(windowSrc, /async function toggleNodeFlowlock\(node/);
    assert.match(windowSrc, /takeover = true/);
    assert.match(windowSrc, /blueprintFlowlockStatus/);

    const css = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint.css'), 'utf8');
    assert.match(css, /\.bp-card-lock\s*\{/);
    assert.match(css, /\.bp-card-lock\[data-lock="active"\]/);
    assert.match(css, /\.bp-card-lock\[data-lock="busy"\]/);
    assert.match(css, /\.bp-card-lock\[data-lock="blocked"\]/);
});

test('vcpChatHost composer 状态机与 VCPChat 主程序对话框状态模型一致', async () => {
    const dom = new JSDOM(
        '<!doctype html><html><body>'
        + '<div class="chat-messages-container" id="chat"></div>'
        + '<div class="bp-vcp-composer-box" id="box">'
        + '<textarea id="prompt"></textarea>'
        + '<button type="button" id="send"><svg viewBox="0 0 16 16"></svg></button>'
        + '</div></body></html>',
        { url: 'file:///D:/VCPHub/VCPChat/modules/blueprint/renderer/window.html', pretendToBeVisual: true }
    );
    const saved = {
        window: globalThis.window,
        document: globalThis.document,
        Node: globalThis.Node,
        NodeFilter: globalThis.NodeFilter,
        HTMLElement: globalThis.HTMLElement,
        MutationObserver: globalThis.MutationObserver,
        marked: globalThis.marked,
        morphdom: globalThis.morphdom,
        IntersectionObserver: globalThis.IntersectionObserver,
    };
    class DummyIntersectionObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
    }
    dom.window.IntersectionObserver = DummyIntersectionObserver;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.MutationObserver = dom.window.MutationObserver;
    globalThis.IntersectionObserver = DummyIntersectionObserver;
    globalThis.marked = marked;
    globalThis.morphdom = morphdom;

    try {
        const container = dom.window.document.getElementById('chat');
        const button = dom.window.document.getElementById('send');
        const box = dom.window.document.getElementById('box');
        const input = dom.window.document.getElementById('prompt');
        const interrupts = [];
        const sends = [];
        const host = await createBlueprintChatHost({
            container,
            rawApi: {
                async getEmoticonLibrary() { return []; },
            },
            onStartSend: (text) => sends.push(text),
            composer: {
                button,
                card: box,
                input,
                onInterrupt: async (payload) => {
                    interrupts.push(payload);
                    return { success: true };
                },
            },
        });
        host.setScope({ agent: { id: 'agent_1', name: '主美' }, topicId: 'topic_1' });
        host.updateSendButtonState();

        // 1) 空闲 → send 态
        assert.equal(button.dataset.mode, 'send');
        assert.equal(button.getAttribute('aria-busy'), 'false');
        assert.equal(button.dataset.queueSend, 'false');

        // 2) 流开始 → interrupt 态（aria-busy + title 同步）
        const streamContext = { agentId: 'agent_1', agentName: '主美', topicId: 'topic_1', itemType: 'agent' };
        await host.handleStreamEvent({ type: 'start', messageId: 'msg_1', context: streamContext });
        assert.equal(button.dataset.mode, 'interrupt');
        assert.equal(button.getAttribute('aria-busy'), 'true');
        assert.equal(button.dataset.stopping, 'false');
        assert.match(button.title, /中止/);
        assert.ok(box.classList.contains('has-streaming-reply'));

        // 3) interrupt() → stopping 过渡态 + onInterrupt 回调
        await host.interruptComposer();
        assert.equal(interrupts.length, 1);
        assert.equal(interrupts[0].messageId, 'msg_1');
        assert.equal(button.dataset.stopping, 'true');
        assert.match(button.title, /正在中止/);

        // 4) 流 aborted 收尾 → 解除 stopping，回到 send
        await host.handleStreamEvent({ type: 'end', messageId: 'msg_1', aborted: true, context: streamContext });
        assert.equal(button.dataset.mode, 'send');
        assert.equal(button.dataset.stopping, 'false');
        assert.equal(button.getAttribute('aria-busy'), 'false');
        assert.ok(!box.classList.contains('has-streaming-reply'));

        // 5) queue-send：活跃流 + 草稿 + 输入框聚焦 → 点击走发送（后端 admission 排队）
        await host.handleStreamEvent({ type: 'start', messageId: 'msg_2', context: streamContext });
        input.value = '继续推进制品 B';
        input.focus();
        host.updateSendButtonState();
        assert.equal(button.dataset.mode, 'send');
        assert.equal(button.dataset.queueSend, 'true');
        assert.ok(button.classList.contains('queue-send-mode'));
        await host.handleComposerAction();
        assert.deepEqual(sends, ['继续推进制品 B']);
        assert.equal(interrupts.length, 1); // 未误触发中断

        // 6) 流收尾后回到 send 态
        await host.handleStreamEvent({ type: 'end', messageId: 'msg_2', context: streamContext });
        assert.equal(button.dataset.mode, 'send');
        assert.equal(button.dataset.queueSend, 'false');
    } finally {
        globalThis.window = saved.window;
        globalThis.document = saved.document;
        globalThis.Node = saved.Node;
        globalThis.NodeFilter = saved.NodeFilter;
        globalThis.HTMLElement = saved.HTMLElement;
        globalThis.MutationObserver = saved.MutationObserver;
        globalThis.IntersectionObserver = saved.IntersectionObserver;
        globalThis.marked = saved.marked;
        globalThis.morphdom = saved.morphdom;
    }
});
test('vcpChatHost 流式 chunk 逐帧上屏：data 事件即时增长 DOM 文本，end 后定稿', async () => {
    const dom = new JSDOM(
        '<!doctype html><html><body><div class="chat-messages-container" id="chat"></div></body></html>',
        { url: 'file:///D:/VCPHub/VCPChat/modules/blueprint/renderer/window.html', pretendToBeVisual: true }
    );
    const saved = {
        window: globalThis.window,
        document: globalThis.document,
        Node: globalThis.Node,
        NodeFilter: globalThis.NodeFilter,
        HTMLElement: globalThis.HTMLElement,
        MutationObserver: globalThis.MutationObserver,
        marked: globalThis.marked,
        morphdom: globalThis.morphdom,
        IntersectionObserver: globalThis.IntersectionObserver,
    };
    class DummyIntersectionObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
    }
    dom.window.IntersectionObserver = DummyIntersectionObserver;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.MutationObserver = dom.window.MutationObserver;
    globalThis.IntersectionObserver = DummyIntersectionObserver;
    globalThis.marked = marked;
    globalThis.morphdom = morphdom;

    const flushFrames = async (rounds = 6) => {
        for (let i = 0; i < rounds; i += 1) {
            await new Promise((resolve) => dom.window.requestAnimationFrame(() => resolve()));
        }
    };
    const readStreamText = () => {
        const el = dom.window.document.querySelector('.message-item[data-message-id="msg_stream_1"] .md-content');
        return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
    };

    try {
        const container = dom.window.document.getElementById('chat');
        const host = await createBlueprintChatHost({
            container,
            rawApi: { async getEmoticonLibrary() { return []; } },
        });
        host.setScope({ agent: { id: 'agent_1', name: '主美' }, topicId: 'topic_1' });
        const streamContext = { agentId: 'agent_1', agentName: '主美', topicId: 'topic_1', itemType: 'agent' };

        await host.handleStreamEvent({ type: 'start', messageId: 'msg_stream_1', context: streamContext });
        await host.handleStreamEvent({
            type: 'data',
            messageId: 'msg_stream_1',
            chunk: { choices: [{ delta: { content: '第一段' } }] },
            context: streamContext,
        });
        await flushFrames();
        const afterFirst = readStreamText();
        assert.match(afterFirst, /第一段/, '首个 chunk 后 DOM 应已渲染部分文本（真流式）');
        assert.ok(!afterFirst.includes('第二段'), '第二个 chunk 未发送前不应泄露后续内容');

        await host.handleStreamEvent({
            type: 'data',
            messageId: 'msg_stream_1',
            chunk: { choices: [{ delta: { content: '第二段' } }] },
            context: streamContext,
        });
        await flushFrames();
        const afterSecond = readStreamText();
        assert.match(afterSecond, /第一段.*第二段/, '第二个 chunk 后 DOM 文本应连续增长');

        await host.handleStreamEvent({ type: 'end', messageId: 'msg_stream_1', context: streamContext });
        await flushFrames();
        const finalized = readStreamText();
        assert.match(finalized, /第一段.*第二段/, 'end 后终态文本定稿');
        const history = host.getHistory();
        const stored = Array.isArray(history) ? history.find((m) => m?.id === 'msg_stream_1') : null;
        assert.ok(stored && String(stored.content || '').includes('第一段'), 'end 后完整内容应写回 history');
    } finally {
        globalThis.window = saved.window;
        globalThis.document = saved.document;
        globalThis.Node = saved.Node;
        globalThis.NodeFilter = saved.NodeFilter;
        globalThis.HTMLElement = saved.HTMLElement;
        globalThis.MutationObserver = saved.MutationObserver;
        globalThis.IntersectionObserver = saved.IntersectionObserver;
        globalThis.marked = saved.marked;
        globalThis.morphdom = saved.morphdom;
    }
});


test('createBlueprintChatHost.renderMessages 清理不属于历史的孤儿气泡，且不误删活跃流式节点', async () => {
    const dom = new JSDOM(
        '<!doctype html><html><body><div class="chat-messages-container" id="chat"></div></body></html>',
        { url: 'file:///D:/VCPHub/VCPChat/modules/blueprint/renderer/window.html', pretendToBeVisual: true }
    );
    const saved = {
        window: globalThis.window, document: globalThis.document, Node: globalThis.Node,
        NodeFilter: globalThis.NodeFilter, HTMLElement: globalThis.HTMLElement,
        MutationObserver: globalThis.MutationObserver, marked: globalThis.marked, morphdom: globalThis.morphdom,
    };
    class DummyIntersectionObserver { observe() {} unobserve() {} disconnect() {} }
    dom.window.IntersectionObserver = DummyIntersectionObserver;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.MutationObserver = dom.window.MutationObserver;
    globalThis.IntersectionObserver = DummyIntersectionObserver;
    globalThis.marked = marked;
    globalThis.morphdom = morphdom;

    const flushFrames = async (rounds = 6) => {
        for (let i = 0; i < rounds; i += 1) {
            await new Promise((resolve) => dom.window.requestAnimationFrame(() => resolve()));
        }
    };
    const bubbleIds = () => [...dom.window.document.querySelectorAll('#chat .message-item[data-message-id]')]
        .map((el) => el.dataset.messageId);

    try {
        const container = dom.window.document.getElementById('chat');
        const host = await createBlueprintChatHost({
            container,
            rawApi: { async getEmoticonLibrary() { return []; } },
        });
        host.setScope({ agent: { id: 'agent_1', name: '主美' }, topicId: 'topic_1' });
        const streamContext = { agentId: 'agent_1', agentName: '主美', topicId: 'topic_1', itemType: 'agent' };
        const userMsg = { id: 'u1', role: 'user', name: '主人', content: 'hi', timestamp: 1000 };
        const finalMsg = { id: 'm1', role: 'assistant', name: '主美', content: '正式回复', timestamp: 2000, isThinking: false };

        // 第一轮正常流式收尾
        await host.handleStreamEvent({ type: 'start', messageId: 'm1', context: streamContext });
        await host.handleStreamEvent({
            type: 'data', messageId: 'm1', chunk: { choices: [{ delta: { content: '正式回复' } }] }, context: streamContext,
        });
        await host.handleStreamEvent({ type: 'end', messageId: 'm1', context: streamContext });
        await flushFrames();

        // 模拟被中断流遗留的“思考中…”占位（id 不在落盘历史里）
        await host.appendMessage({
            id: 'orphan_stale', role: 'assistant', name: '主美', content: '', timestamp: 1500, isThinking: true,
        });
        assert.deepEqual(bubbleIds(), ['m1', 'orphan_stale'], '前置：容器里应同时存在正式回复与孤儿占位');

        // turn-persisted 触发全量重渲染：孤儿必须被清掉，正式回复保留且唯一
        await host.renderMessages([userMsg, finalMsg]);
        await flushFrames();
        assert.deepEqual(bubbleIds(), ['u1', 'm1'], '全量重渲染后不应残留不属于历史的气泡');

        // 活跃流式节点尚未落入历史，重渲染不得误删
        await host.handleStreamEvent({ type: 'start', messageId: 'm2', context: streamContext });
        await flushFrames();
        assert.ok(bubbleIds().includes('m2'), '前置：第二轮流式占位应已挂载');
        await host.renderMessages([userMsg, finalMsg]);
        await flushFrames();
        assert.ok(bubbleIds().includes('m2'), '活跃流式节点不应被孤儿清扫误删');
        await host.handleStreamEvent({ type: 'end', messageId: 'm2', context: streamContext });
        await flushFrames();
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete globalThis[k];
            else globalThis[k] = v;
        }
        dom.window.close();
    }
});

test('createBlueprintChatHost N10：hasActiveStream 生命周期 + 流中重载竞态后 end 收尾自洽', async () => {
    const dom = new JSDOM(
        '<!doctype html><html><body><div class="chat-messages-container" id="chat"></div></body></html>',
        { url: 'file:///D:/VCPHub/VCPChat/modules/blueprint/renderer/window.html', pretendToBeVisual: true }
    );
    const saved = {
        window: globalThis.window, document: globalThis.document, Node: globalThis.Node,
        NodeFilter: globalThis.NodeFilter, HTMLElement: globalThis.HTMLElement,
        MutationObserver: globalThis.MutationObserver, marked: globalThis.marked, morphdom: globalThis.morphdom,
    };
    class DummyIntersectionObserver { observe() {} unobserve() {} disconnect() {} }
    dom.window.IntersectionObserver = DummyIntersectionObserver;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.MutationObserver = dom.window.MutationObserver;
    globalThis.IntersectionObserver = DummyIntersectionObserver;
    globalThis.marked = marked;
    globalThis.morphdom = morphdom;

    const flushFrames = async (rounds = 6) => {
        for (let i = 0; i < rounds; i += 1) {
            await new Promise((resolve) => dom.window.requestAnimationFrame(() => resolve()));
        }
    };

    try {
        const container = dom.window.document.getElementById('chat');
        const host = await createBlueprintChatHost({
            container,
            rawApi: { async getEmoticonLibrary() { return []; } },
        });
        host.setScope({ agent: { id: 'agent_1', name: '主美' }, topicId: 'topic_1' });
        const streamContext = { agentId: 'agent_1', agentName: '主美', topicId: 'topic_1', itemType: 'agent' };

        // 1) hasActiveStream 生命周期：空闲 false → start true → end false
        assert.equal(host.hasActiveStream(), false, '空闲时不应有活跃流');
        await host.handleStreamEvent({ type: 'start', messageId: 'm10a', context: streamContext });
        assert.equal(host.hasActiveStream(), true, 'start 后应有活跃流');
        await host.handleStreamEvent({ type: 'end', messageId: 'm10a', context: streamContext });
        await flushFrames();
        assert.equal(host.hasActiveStream(), false, 'end 收尾后活跃流应清空');
        const doneBubble = dom.window.document.querySelector('.message-item[data-message-id="m10a"]');
        assert.ok(doneBubble, '正常收尾后终态气泡保留');
        assert.ok(!doneBubble.classList.contains('streaming') && !doneBubble.classList.contains('thinking'),
            '正常收尾后不应残留流式/思考态 class');

        // 2) end 事件在消息从未 start 时到达（start 被抽屉收起丢弃的场景）：
        //    terminal 走初始化缺失路径，不得冒泡异常
        await host.handleStreamEvent({ type: 'end', messageId: 'm10_missing', context: streamContext });
        assert.equal(host.hasActiveStream(), false, '幽灵 end 处理后不应残留活跃流状态');

        // 3) 真实竞态模拟：流进行中全量重渲染（流中刷新打断），end 到达后必须正常收尾：
        //    气泡脱离流式态、活跃流状态清空——修复前此处 terminal 会因竞态失效卡死
        await host.handleStreamEvent({ type: 'start', messageId: 'm10c', context: streamContext });
        await host.handleStreamEvent({
            type: 'data', messageId: 'm10c',
            chunk: { choices: [{ delta: { content: '竞态中的回复' } }] }, context: streamContext,
        });
        await flushFrames();
        await host.renderMessages([]);
        await flushFrames();
        await host.handleStreamEvent({ type: 'end', messageId: 'm10c', context: streamContext });
        await new Promise((resolve) => setTimeout(resolve, 1800));
        const afterC = dom.window.document.querySelector('.message-item[data-message-id="m10c"]');
        if (afterC) {
            assert.ok(!afterC.classList.contains('streaming') && !afterC.classList.contains('thinking'),
                '竞态收尾后气泡必须脱离流式态（正常收尾或被兑底清扫）');
        }
        assert.equal(host.hasActiveStream(), false, '竞态收尾后活跃流状态必须清空');
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete globalThis[k];
            else globalThis[k] = v;
        }
        dom.window.close();
    }
});

test('chat:history-written 钩子：nodeRunner.onHistoryWritten 仅对已登记蓝图话题派发 history-updated，非蓝图话题零广播', async () => {
    const { createHostHooks } = require('../modules/hostHooks.js');
    const { createNodeRunner } = require('../modules/blueprint/nodeRunner.js');
    const hooks = createHostHooks();
    const emitted = [];
    const runner = createNodeRunner({
        projectStore: {},
        emitEvent: (ev) => emitted.push(ev),
    });
    runner.syncWork({
        id: 'work_sync_1',
        workspace: { id: 'ws1', path: '/tmp/ws1' },
        nodes: [{ id: 'node_a', code: 'N1', name: 'A', nodeType: 'internal', agentId: 'agent_1', agentName: 'A', topicId: 'topic_bp_1' }],
    });
    const off = hooks.on('chat:history-written', (written) => runner.onHistoryWritten(written));
    try {
        // 非蓝图话题：零广播
        hooks.emit('chat:history-written', { itemId: 'agent_1', itemType: 'agent', topicId: 'topic_other' });
        assert.equal(emitted.length, 0);
        // Agent 不匹配：零广播
        hooks.emit('chat:history-written', { itemId: 'agent_other', itemType: 'agent', topicId: 'topic_bp_1' });
        assert.equal(emitted.length, 0);
        // 命中蓝图话题：精准派发 history-updated
        hooks.emit('chat:history-written', { itemId: 'agent_1', itemType: 'agent', topicId: 'topic_bp_1' });
        assert.equal(emitted.length, 1);
        assert.deepEqual(emitted[0], {
            type: 'history-updated',
            workId: 'work_sync_1',
            nodeId: 'node_a',
            topicId: 'topic_bp_1',
        });
    } finally {
        off();
    }
});

test('蓝图抽屉消息容器对齐主窗口短会话贴底弹簧：双类选择器恢复 flex 列布局并带 ::before 弹簧', () => {
    const css = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint.css'), 'utf8');
    // 运行时后加载的 chat.css 里 .chat-messages-container{display:block} 会覆盖单类 flex，必须用双类选择器恢复
    assert.match(css, /\.bp-drawer-history\.chat-messages-container\s*\{[^}]*display:\s*flex/, '抽屉容器需以双类选择器恢复 display:flex');
    assert.match(css, /\.bp-drawer-history\.chat-messages-container\s*\{[^}]*flex-direction:\s*column/, '抽屉容器需为列向 flex');
    assert.match(css, /\.bp-drawer-history\.chat-messages-container::before\s*\{[^}]*flex:\s*1 0 0/, '缺少短会话贴底弹簧 ::before');
    // 与主窗口 .chat-messages::before 贴底弹簧同构
    const chatCss = fs.readFileSync(path.join(projectRoot, 'styles', 'chat.css'), 'utf8');
    assert.match(chatCss, /\.chat-messages::before\s*\{[^}]*flex:\s*1 0 0/, '主窗口贴底弹簧基准规则应存在');
});

test('路线 A 嵌入真身：blueprint-embed.css / preloadApi / 嵌入模式 install 跳过主窗口注册并响应切话题', async () => {
    const embedCssPath = path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint-embed.css');
    assert.ok(fs.existsSync(embedCssPath), '缺少 blueprint-embed.css');
    const embedCss = fs.readFileSync(embedCssPath, 'utf8');
    assert.match(embedCss, /body\[data-embed-mode="blueprint"\]/);
    assert.ok(preloadApi.api.blueprintEmbedSync, '缺少 blueprintEmbedSync');
    assert.ok(preloadApi.api.blueprintEmbedReady, '缺少 blueprintEmbedReady');
    assert.ok(preloadApi.api.onBlueprintEmbedSwitchTopic, '缺少 onBlueprintEmbedSwitchTopic');

    const switched = [];
    let readyCalled = 0;
    let switchHandler = null;
    const prevWindow = globalThis.window;
    const prevDoc = globalThis.document;
    globalThis.window = {
        location: { search: '?embed=blueprint' },
        nextUiApps: { register() { throw new Error('嵌入模式不应注册 nextUiApps'); } },
        addEventListener() {},
    };
    globalThis.document = { body: { dataset: {} } };
    try {
        install({
            chatAPI: {
                blueprintOpen() { throw new Error('嵌入模式不应打开蓝图窗口'); },
                onBlueprintEmbedSwitchTopic(fn) { switchHandler = fn; },
                async blueprintEmbedReady() { readyCalled += 1; },
            },
            refs: {
                currentSelectedItem: { get: () => ({ id: '' }) },
                currentTopicId: { get: () => '' },
            },
            itemListManager: {
                findItemById: (id) => ({ id, name: 'Kerr', avatarUrl: '', config: {} }),
            },
            chatManager: {
                async selectItem(id) { switched.push(['item', id]); },
                async selectTopic(tid) { switched.push(['topic', tid]); },
            },
        });
        assert.equal(globalThis.document.body.dataset.embedMode, 'blueprint');
        assert.equal(readyCalled, 1);
        assert.equal(typeof switchHandler, 'function');
        await switchHandler({ agentId: 'agent_kerr', topicId: 'topic_123' });
        assert.deepEqual(switched, [['item', 'agent_kerr'], ['topic', 'topic_123']]);
    } finally {
        if (prevWindow === undefined) delete globalThis.window;
        else globalThis.window = prevWindow;
        if (prevDoc === undefined) delete globalThis.document;
        else globalThis.document = prevDoc;
    }
});

test('N6 节点模型可编辑更换：信息面板 input+datalist 与保存/跟随默认接线 blueprintUpdateNodeModel', () => {
    const html = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.html'), 'utf8');
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    const input = doc.getElementById('bp-info-model-input');
    assert.ok(input, '缺少信息面板模型输入框 #bp-info-model-input');
    assert.equal(input.tagName, 'INPUT');
    assert.equal(input.getAttribute('list'), 'bp-info-model-options');
    assert.equal(doc.getElementById('bp-info-model-options')?.tagName, 'DATALIST');
    assert.ok(doc.getElementById('bp-info-model-apply'), '缺少保存按钮 #bp-info-model-apply');
    assert.ok(doc.getElementById('bp-info-model-reset'), '缺少跟随默认按钮 #bp-info-model-reset');
    assert.equal(doc.getElementById('bp-info-model'), null, '旧只读文本 #bp-info-model 应已替换为可编辑控件');

    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.match(windowJs, /function getNodeModelValue\(node\)/);
    assert.match(windowJs, /function populateInfoModelEditor\(node\)/);
    assert.match(windowJs, /async function applyNodeModelEdit\(/);
    assert.match(windowJs, /\$\('bp-info-model-apply'\)\?\.addEventListener\('click'[\s\S]*?applyNodeModelEdit/);
    assert.match(windowJs, /\$\('bp-info-model-reset'\)\?\.addEventListener\('click'[\s\S]*?applyNodeModelEdit\(''\)/);
    assert.match(windowJs, /blueprintUpdateNodeModel\?\.\(\{[\s\S]*?nodeId: selectedNodeId,[\s\S]*?\bmodel,/);
    assert.match(windowJs, /populateInfoModelEditor\(current\)/);

    const css = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint.css'), 'utf8');
    assert.match(css, /\.bp-info-model-edit\s*\{/);
    assert.match(css, /\.bp-info-model-edit input\s*\{/);
    assert.match(css, /\.bp-info-model-actions\s*\{/);

    const indexSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'index.js'), 'utf8');
    assert.match(indexSrc, /handleChannel\(NODE_MODEL,[\s\S]*?targetNode\?\.nodeType === 'external'[\s\S]*?\{ model, external: \{ model \} \}/);
});

test('N5 节点 5 态展示与结项控制：preload/index 通道与抽屉完成/重开按钮接线完整', () => {
    assert.ok(preloadApi.api.blueprintCompleteNode);
    assert.ok(preloadApi.api.blueprintReopenNode);

    const html = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.html'), 'utf8');
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    assert.ok(doc.getElementById('bp-node-toggle-done'), '缺少抽屉标记完成/重开按钮 #bp-node-toggle-done');
    const waitPill = doc.querySelector('.bp-health-strip .bp-pill[data-state="waiting"]');
    assert.ok(waitPill, '顶栏健康条应使用 data-state="waiting"');

    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.match(windowJs, /waiting:\s*'待确认'/);
    assert.match(windowJs, /done:\s*'已完成'/);
    assert.match(windowJs, /blueprintCompleteNode/);
    assert.match(windowJs, /blueprintReopenNode/);

    const css = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint.css'), 'utf8');
    assert.match(css, /\.bp-node-card\[data-status="waiting"\] \.bp-node-spine/);
    assert.match(css, /\.bp-node-card\[data-status="done"\] \.bp-node-spine/);
    assert.match(css, /\.bp-status-chip\[data-status="done"\]/);
});


test('N7 收件箱状态编辑：preload/index 通道与卡片状态选择器接线完整', () => {
    assert.ok(preloadApi.api.blueprintInboxStatus, 'preloadApi 应暴露 blueprintInboxStatus');

    const indexSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'index.js'), 'utf8');
    assert.match(indexSrc, /const INBOX_STATUS = 'blueprint:inbox-status'/);
    assert.match(indexSrc, /handleChannel\(INBOX_STATUS,[\s\S]*?nodeRunner\.updateInboxItemStatus/);

    const runnerSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'nodeRunner.js'), 'utf8');
    assert.match(runnerSrc, /async function updateInboxItemStatus\(/);

    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.match(windowJs, /function getInboxStatusChoices\(item\)/);
    assert.match(windowJs, /bp-inbox-status-select/);
    assert.match(windowJs, /bp-inbox-status-save/);
    assert.match(windowJs, /blueprintInboxStatus\?\.\(/);

    const css = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint.css'), 'utf8');
    assert.match(css, /\.bp-inbox-status-bar\s*\{/);
    assert.match(css, /\.bp-inbox-status-select\s*\{/);
});

test('N9 节点优化：隐藏冗长 topic_id、统一节点尺寸、新建/编辑契约支持图片与附件', () => {
    assert.ok(preloadApi.api.blueprintUpdateNodeDescription, 'preloadApi 应暴露 blueprintUpdateNodeDescription');

    const html = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.html'), 'utf8');
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    assert.equal(doc.getElementById('bp-info-topic'), null, '信息面板不应再展示冗长的 #bp-info-topic');
    assert.ok(doc.getElementById('bp-node-desc-attach-btn'), '新建节点弹窗应提供契约附件按钮');
    assert.ok(doc.getElementById('bp-node-desc-attach-preview'), '新建节点弹窗应提供契约附件预览区');
    assert.ok(doc.getElementById('bp-info-desc-edit-btn'), '信息面板应提供编辑契约按钮');
    assert.ok(doc.getElementById('bp-info-desc-editor'), '信息面板应提供契约编辑器');
    assert.ok(doc.getElementById('bp-info-desc-attach-btn'), '信息面板契约编辑器应提供附件按钮');
    assert.ok(doc.getElementById('bp-info-desc-save'), '信息面板契约编辑器应提供保存按钮');

    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.doesNotMatch(windowJs, /bp-node-topic/, '节点卡片不应再渲染 .bp-node-topic');
    assert.doesNotMatch(windowJs, /\$\('bp-drawer-meta'\)\.textContent = `[^`]*\$\{node\.topicId\}/, '抽屉副标题不应再拼接 node.topicId');
    assert.match(windowJs, /createDescAttachmentCtrl = createBlueprintAttachmentController\(/);
    assert.match(windowJs, /editDescAttachmentCtrl = createBlueprintAttachmentController\(/);
    assert.match(windowJs, /blueprintUpdateNodeDescription\?\.\(/);

    const css = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint.css'), 'utf8');
    assert.match(css, /\.bp-node-card\s*\{[\s\S]*?width:\s*268px;[\s\S]*?height:\s*196px;/, '所有类型节点卡片应保持统一宽高 268x196');
    assert.match(css, /\.bp-add-slot\s*\{[\s\S]*?width:\s*268px;[\s\S]*?height:\s*196px;/, '虚线添加槽位应与节点卡片保持一致尺寸');

    const indexSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'index.js'), 'utf8');
    assert.match(indexSrc, /const NODE_DESCRIPTION = 'blueprint:node-description'/);
    assert.match(indexSrc, /handleChannel\(NODE_DESCRIPTION,/);
});

test('N11 节点左侧状态脊：每种状态渲染独立图标', () => {
    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.match(windowJs, /const STATUS_ICON = \{/);
    for (const st of ['idle', 'running', 'queued', 'waiting', 'waiting_reply', 'done', 'stopped', 'error']) {
        assert.match(windowJs, new RegExp(`\\b${st}:\\s*'<`), `STATUS_ICON 应包含 ${st} 图标`);
    }
    const iconBlock = windowJs.match(/const STATUS_ICON = \{([\s\S]*?)\n\};/)?.[1] || '';
    const bodies = [...iconBlock.matchAll(/:\s*'([^']+)'/g)].map((m) => m[1]);
    assert.equal(bodies.length, 8, 'STATUS_ICON 应覆盖 8 种状态');
    assert.equal(new Set(bodies).size, bodies.length, '各状态图标 path 应互不相同');
    assert.match(windowJs, /function statusIconSvg\(status\)/);
    assert.match(windowJs, /STATUS_ICON\[status\] \|\| STATUS_ICON\.idle/, '未知状态应回退 idle 图标');
    assert.match(windowJs, /class="bp-node-spine"[^>]*>\$\{statusIconSvg\(node\.status\)\}/, '卡片状态脊应注入图标');
    assert.match(windowJs, /queued:\s*'排队中'/);
    assert.match(windowJs, /stopped:\s*'已停止'/);
    assert.match(windowJs, /waiting_reply:\s*'待回复'/);

    const css = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint.css'), 'utf8');
    assert.match(css, /\.bp-node-spine\s*\{[\s\S]*?flex:\s*0 0 20px;/, '状态脊应加宽以承载图标');
    assert.match(css, /\.bp-node-spine-icon\s*\{[\s\S]*?width:\s*12px;/);
    assert.match(css, /\.bp-node-card\[data-status="running"\] \.bp-node-spine-icon\s*\{[\s\S]*?animation:\s*bp-spine-spin/);
    assert.match(css, /@keyframes bp-spine-spin/);
});

test('蓝图嵌入视图：样式由模块自注入且流式镜像按 messageId 严格串行防竞态', async () => {
    const mainHtml = fs.readFileSync(path.join(projectRoot, 'main.html'), 'utf8');
    assert.doesNotMatch(mainHtml, /blueprint-embed\.css/, 'main.html 不应硬编码引用蓝图嵌入样式');

    const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
        url: 'https://vcpchat.local/main.html?embed=blueprint',
    });
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;

    try {
        const mod = await import(`../modules/blueprint/renderer/index.js?embed_serial=${Date.now()}`);
        let streamListener = null;
        let resolveRender = null;
        const callOrder = [];

        mod.install({
            chatAPI: {
                onBlueprintEmbedSwitchTopic: () => {},
                onBlueprintEmbedStreamEvent: (fn) => { streamListener = fn; },
                blueprintEmbedReady: async () => ({ success: true }),
            },
            refs: {
                currentSelectedItem: { get: () => ({ id: 'agent_1', name: 'Nova' }) },
                currentTopicId: { get: () => 'topic_1' },
            },
            messageRenderer: {
                renderMessage: async () => {
                    callOrder.push('renderMessage:begin');
                    await new Promise((r) => { resolveRender = r; });
                    callOrder.push('renderMessage:end');
                    return dom.window.document.createElement('div');
                },
                startStreamingMessage: async () => { callOrder.push('startStreamingMessage'); },
                appendStreamChunk: (_id, chunk) => { callOrder.push(`append:${chunk}`); },
                projectStreamTerminal: async (_id, reason) => { callOrder.push(`terminal:${reason}`); },
            },
        });

        assert.equal(dom.window.document.body.dataset.embedMode, 'blueprint');
        const injectedLink = dom.window.document.getElementById('blueprint-embed-css');
        assert.ok(injectedLink, '嵌入模式应由蓝图模块动态注入 #blueprint-embed-css');
        assert.match(injectedLink.getAttribute('href') || '', /blueprint-embed\.css$/);
        assert.equal(typeof streamListener, 'function');

        const ctx = { agentId: 'agent_1', topicId: 'topic_1' };
        streamListener({ type: 'start', messageId: 'msg_race_1', context: ctx });
        streamListener({ type: 'data', messageId: 'msg_race_1', chunk: 'hello ', context: ctx });
        streamListener({ type: 'data', messageId: 'msg_race_1', chunk: 'world', context: ctx });
        streamListener({ type: 'end', messageId: 'msg_race_1', finishReason: 'completed', context: ctx });

        await new Promise((r) => setImmediate(r));
        assert.deepEqual(callOrder, ['renderMessage:begin'], 'start 未完成前 data/end 必须排队等待');

        resolveRender();
        for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));

        assert.deepEqual(callOrder, [
            'renderMessage:begin',
            'renderMessage:end',
            'startStreamingMessage',
            'append:hello ',
            'append:world',
            'terminal:completed',
        ]);
    } finally {
        globalThis.window = prevWindow;
        globalThis.document = prevDocument;
        dom.window.close();
    }
});

test('蓝图嵌入视图体验一致性：深浅主题联动、节点覆盖模型徽章对齐、消除底层双渲染与外部 CLI 标识', async () => {
    const dom = new JSDOM(
        '<!doctype html><html><head></head><body><div class="chat-input-actions"><div class="vcp-model-select"></div><button id="sendMessageBtn"></button></div></body></html>',
        { url: 'https://vcpchat.local/main.html?embed=blueprint' }
    );
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;

    try {
        const mod = await import(`../modules/blueprint/renderer/index.js?embed_parity=${Date.now()}`);
        let switchListener = null;
        mod.install({
            chatAPI: {
                onBlueprintEmbedSwitchTopic: (fn) => { switchListener = fn; },
                blueprintEmbedReady: async () => ({ success: true }),
            },
            refs: {
                currentSelectedItem: { get: () => ({ id: 'agent_1', name: 'Nova' }) },
                currentTopicId: { get: () => 'topic_1' },
            },
            chatManager: {
                selectItem: async () => {},
                selectTopic: async () => {},
                syncHistoryFromFile: async () => {},
            },
        });

        assert.equal(typeof switchListener, 'function');
        await switchListener({ agentId: 'agent_1', topicId: 'topic_1', theme: 'light', nodeModel: 'gemini-4-pro' });
        assert.equal(dom.window.document.body.dataset.bpEmbedTheme, 'light');
        assert.equal(dom.window.document.body.dataset.vcpTheme, 'light');
        assert.equal(dom.window.document.body.classList.contains('light-theme'), true);
        assert.equal(dom.window.document.body.dataset.bpModelOverride, '1');
        const badge = dom.window.document.getElementById('bp-embed-model-badge');
        assert.ok(badge, '节点覆盖模型时应渲染 #bp-embed-model-badge');
        assert.match(badge.textContent || '', /gemini-4-pro/);

        await switchListener({ agentId: 'agent_1', topicId: 'topic_1', theme: 'dark', nodeModel: '' });
        assert.equal(dom.window.document.body.dataset.bpEmbedTheme, 'dark');
        assert.equal(dom.window.document.body.classList.contains('light-theme'), false);
        assert.equal(dom.window.document.body.dataset.bpModelOverride, undefined);
        assert.equal(dom.window.document.getElementById('bp-embed-model-badge'), null, '恢复跟随默认后应移除覆盖徽章');
    } finally {
        globalThis.window = prevWindow;
        globalThis.document = prevDocument;
        dom.window.close();
    }

    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.match(windowJs, /function isUsingEmbeddedChatView\(node\)/);
    assert.match(windowJs, /function getEffectiveBlueprintTheme\(\)/);
    assert.match(windowJs, /if \(isUsingEmbeddedChatView\(node\)\) \{/);
    assert.match(windowJs, /if \(isUsingEmbeddedChatView\(curNode\)\) return;/);
    assert.match(windowJs, /runForm\.dataset\.nodeKind = isExternal \? 'external' : 'internal'/);

    const embedCss = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint-embed.css'), 'utf8');
    assert.match(embedCss, /data-bp-model-override="1"\] \.vcp-model-select/);
    assert.match(embedCss, /data-bp-embed-theme="dark"/);
    assert.match(embedCss, /data-bp-embed-theme="light"/);
});

test('M0 回归：NODE_DELETE / NODE_MOVE / NODE_DESCRIPTION 不引用未定义 targetNode/model 且删节点时安全清理内嵌视图', () => {
    const indexSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'index.js'), 'utf8');
    const delBlock = indexSrc.slice(indexSrc.indexOf('handleChannel(NODE_DELETE,'), indexSrc.indexOf('handleChannel(NODE_MOVE,'));
    const moveBlock = indexSrc.slice(indexSrc.indexOf('handleChannel(NODE_MOVE,'), indexSrc.indexOf('handleChannel(NODE_MODEL,'));
    const descBlock = indexSrc.slice(indexSrc.indexOf('handleChannel(NODE_DESCRIPTION,'), indexSrc.indexOf('handleChannel(WORK_SETTINGS,'));

    assert.doesNotMatch(delBlock, /\btargetNode\b/, 'NODE_DELETE 不应引用未定义 targetNode');
    assert.doesNotMatch(delBlock, /\bnodeModel:\s*model\b/, 'NODE_DELETE 不应引用未定义 model');
    assert.match(delBlock, /deletedEmbedActive/, 'NODE_DELETE 应安全清理已删除节点对应的内嵌视图');

    assert.doesNotMatch(moveBlock, /\btargetNode\b/, 'NODE_MOVE 不应引用未定义 targetNode');
    assert.doesNotMatch(moveBlock, /\bnodeModel:\s*model\b/, 'NODE_MOVE 不应引用未定义 model');

    assert.doesNotMatch(descBlock, /\bnodeModel:\s*model\b/, 'NODE_DESCRIPTION 不应引用未定义 model');
    assert.doesNotMatch(indexSrc, /\bcreateTopicFn\b/, 'PROPOSAL_APPLY 不应引用未定义 createTopicFn');
    assert.doesNotMatch(indexSrc, /\bcreateBlueprintTopic\b/, 'NODE_VERSION_CREATE 不应引用未定义 createBlueprintTopic');
});

test('M1 画布对齐：预览分工节点、拖拽挪节点、横纵布局切换、卡片标记色与自动收件接线完整', () => {
    assert.ok(preloadApi.api.blueprintNodePin, 'preloadApi 应暴露 blueprintNodePin');
    assert.ok(preloadApi.api.blueprintProposalUpdate, 'preloadApi 应暴露 blueprintProposalUpdate');
    const html = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.html'), 'utf8');
    assert.match(html, /id="bp-toggle-direction"/);
    assert.match(html, /id="bp-auto-inbox"/);
    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.match(windowJs, /function buildProposalPreviewCard\(/);
    assert.match(windowJs, /text\/x-blueprint-node-id/);
    assert.match(windowJs, /canvasDirection === 'horizontal'/);
    assert.match(windowJs, /blueprintNodePin/);
});

test('嵌入聊天同步回归：forwardEmbedStream 兼容 itemId、deferredEmbedRefreshTopics 补刷终稿且僵尸清理兜底同步', () => {
    const indexSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'index.js'), 'utf8');
    assert.match(indexSrc, /ctx\.agentId \|\| ctx\.itemId \|\| payload\?\.agentId/);
    assert.match(indexSrc, /deferredEmbedRefreshTopics/);
    assert.match(indexSrc, /flushDeferredEmbedRefresh/);

    const rendererIdx = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'index.js'), 'utf8');
    const sweepBlock = rendererIdx.slice(rendererIdx.indexOf('const sweepZombieStreamBubble'), rendererIdx.indexOf('const handleMirroredStream'));
    assert.match(sweepBlock, /syncHistoryFromFile/, '清理僵尸流气泡后应兜底同步历史确保终稿呈现');
    assert.match(rendererIdx, /activeTopicEpoch/, '切话题时应递增 activeTopicEpoch 清理旧话题流式状态防串台');
    assert.match(rendererIdx, /nativeOwnedIds/, '原生流已接管的消息应跳过镜像渲染防双流打架');
    assert.match(rendererIdx, /switchQueue/, 'onBlueprintEmbedSwitchTopic 应串行排队防止 selectItem 默认话题竞态');
});

test('审批审计增强：收件箱审批/验收卡片支持预览完整文件、定位文件、查看节点对话与展开全文', () => {
    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.match(windowJs, /bp-inbox-audit-bar/);
    assert.match(windowJs, /预览完整文件/);
    assert.match(windowJs, /查看节点对话/);
    assert.match(windowJs, /data-proposal-id/);
});

test('节点与 V 工程生命周期联动：删节点清理独占 V 工程、节点完成自动验收 V 工程', () => {
    const indexSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'index.js'), 'utf8');
    const delBlock = indexSrc.slice(indexSrc.indexOf('handleChannel(NODE_DELETE,'), indexSrc.indexOf('handleChannel(NODE_MOVE,'));
    assert.match(delBlock, /deleteNodeForgeProject/, 'NODE_DELETE 应清理被删节点独占的 V 工程');

    const runnerSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'nodeRunner.js'), 'utf8');
    const completeBlock = runnerSrc.slice(runnerSrc.indexOf('async function completeNode('), runnerSrc.indexOf('async function reopenNode('));
    assert.match(completeBlock, /acceptNodeForgeProject/, 'completeNode 应自动验收关联 V 工程');
});

test('Markdown 预览窗按需加载 marked/DOMPurify/hljs 并渲染 GFM 富文本排版', () => {
    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    const previewBlock = windowJs.slice(windowJs.indexOf('async function openWorkspaceFilePreview('), windowJs.indexOf('async function quickRegisterWorkspaceFileAsArtifact('));
    assert.match(previewBlock, /ensureBlueprintChatAssets/, '预览 Markdown/代码前应按需加载 marked/DOMPurify/hljs');
    assert.match(previewBlock, /gfm:\s*true/, 'Markdown 渲染应开启 GFM 表格与扩展语法');

    const css = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint.css'), 'utf8');
    assert.match(css, /\.bp-preview-markdown table/);
    assert.match(css, /\.bp-preview-markdown blockquote/);
});

test('图片预览交互增强：支持放大看图灯箱、右键菜单、复制图片与系统打开', () => {
    assert.ok(preloadApi.api.blueprintCopyWorkspaceImage, 'preloadApi 应暴露 blueprintCopyWorkspaceImage');
    assert.ok(preloadApi.api.blueprintOpenWorkspaceFile, 'preloadApi 应暴露 blueprintOpenWorkspaceFile');
    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.match(windowJs, /function openImageLightbox\(/);
    assert.match(windowJs, /function showImageContextMenu\(/);
    assert.match(windowJs, /blueprintCopyWorkspaceImage/);
});

test('引用文件到嵌入聊天输入框：quotePathToChat 转发 blueprintEmbedInsertText 到嵌入视图 #messageInput', () => {
    assert.ok(preloadApi.api.blueprintEmbedInsertText, 'preloadApi 应暴露 blueprintEmbedInsertText');
    assert.ok(preloadApi.api.onBlueprintEmbedInsertText, 'preloadApi 应暴露 onBlueprintEmbedInsertText');
    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    assert.match(windowJs, /blueprintEmbedInsertText/);
    const rendererIdx = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'index.js'), 'utf8');
    assert.match(rendererIdx, /onBlueprintEmbedInsertText/);
    assert.match(rendererIdx, /messageInput/);
});

test('抽屉顶栏防挤压与 Flowlock 全链路挂接：onRequestStart 与 NODE_FLOWLOCK 均触发挂接与恢复', () => {
    const css = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'blueprint.css'), 'utf8');
    const headBlock = css.slice(css.indexOf('.bp-drawer-head {'), css.indexOf('.bp-drawer-kicker {'));
    assert.match(headBlock, /flex-wrap:\s*wrap/);
    assert.match(headBlock, /flex:\s*1 1 200px/);

    const runnerSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'nodeRunner.js'), 'utf8');
    const startBlock = runnerSrc.slice(runnerSrc.indexOf('function onRequestStart('), runnerSrc.indexOf('function onStreamPayload('));
    assert.match(startBlock, /armNodeFlowlockRequest/, '嵌入聊天框直发消息触发 onRequestStart 时也应自动挂接 Flowlock');

    const indexSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'index.js'), 'utf8');
    const flBlock = indexSrc.slice(indexSrc.indexOf('handleChannel(NODE_FLOWLOCK,'), indexSrc.indexOf('handleChannel(FLOWLOCK_STATUS,'));
    assert.match(flBlock, /flowlock-start/, '开启节点蓝锁时应直接通过 flowlock-start 在主窗口启动原生心流会话');
    assert.match(flBlock, /startImmediately:\s*false/, '点亮蓝锁时不应在用户未输入时擅自开跑');

    const rendererIdx = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'index.js'), 'utf8');
    assert.match(rendererIdx, /action === 'flowlock-start'/, '主窗口桥接应实现 flowlock-start 直接调用 flowlockManager.start');
    assert.match(runnerSrc, /心流锁互斥/, '同 Agent 已被其他话题心流锁占用时应拦截其他节点抢占运行');

    const html = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.html'), 'utf8');
    assert.match(html, /id="bp-drawer-flowlock-pill"/, '抽屉顶栏应展示心流锁状态说明徽章');
});

test('收件箱排序与时间展示：待处理优先且同组按最新时间倒序，卡片显示可读时间戳', () => {
    const windowJs = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'window.js'), 'utf8');
    const inboxBlock = windowJs.slice(windowJs.indexOf('function renderDrawerInbox('), windowJs.indexOf('function renderDrawerInbox(') + 1600);
    assert.match(inboxBlock, /itemTimeMs\(b\) - itemTimeMs\(a\)/, '同状态收件与提案应按最新时间倒序排列');
    const cardBlock = windowJs.slice(windowJs.indexOf('function buildInboxCardEl('), windowJs.indexOf('function buildInboxCardEl(') + 2200);
    assert.match(cardBlock, /formatShortTime\(/, '收件箱卡片元信息应显示时间');

    const noteCardBlock = windowJs.slice(windowJs.indexOf('function buildNoteCardEl('), windowJs.indexOf('function renderDrawerNotes('));
    assert.match(noteCardBlock, /formatShortTime\(/, '纸条卡片应显示寄出与回执时间');
    const notesBlock = windowJs.slice(windowJs.indexOf('function renderDrawerNotes('), windowJs.indexOf('function formatInboxStatusLabel('));
    assert.match(notesBlock, /noteTimeMs\(b\) - noteTimeMs\(a\)/, '纸条应按待回执优先且最新时间倒序排列');
});

test('Flowlock 防死循环重燃：模型输出 Complete/Stop/Fail、进入 waiting/done 或上游报错时自动关锁不再重触发', () => {
    const runnerSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'nodeRunner.js'), 'utf8');
    const startIdx = runnerSrc.indexOf('async function onTurnPersisted(');
    const endIdx = runnerSrc.indexOf('async function answerInboxItem(', startIdx);
    const persistedBlock = runnerSrc.slice(startIdx, endIdx > startIdx ? endIdx : startIdx + 24000);
    assert.match(persistedBlock, /hasTerminalFlowlockCmd/, '应检测模型输出的 Flowlock 退出指令');
    assert.match(persistedBlock, /setNodeFlowlock\([\s\S]*enabled:\s*false/, '命中退出/等待/报错条件时应自动关闭节点 Flowlock');
    assert.match(persistedBlock, /clearNodeFlowlockRequest\(persistedNode\)/, '命中退出条件时应清理 pending flowlockRequest');
});

test('嵌入聊天视图防串台与跨窗同步：屏蔽 Flowlock 切话题拦截、传 preferredTopicId、清理残留流与可见性补刷', () => {
    const rendererIdx = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'renderer', 'index.js'), 'utf8');
    assert.match(rendererIdx, /disableEmbedFlowlockTopicGuard/, '嵌入模式应屏蔽 Flowlock 单话题锁对节点切换的拦截');
    assert.match(rendererIdx, /preferredTopicId:\s*topicId/, '跨 Agent 切换时应向 selectItem 传入 preferredTopicId 防止先加载错误话题');
    assert.match(rendererIdx, /withPreservedLastActiveTopic/, '嵌入切换不应覆盖主窗口的 lastActiveTopic 记忆');
    assert.match(rendererIdx, /discardStreamingMessage\?\.\(id\)/, '切换节点重置时应清理底层残留流式状态');
    assert.match(rendererIdx, /epoch !== activeTopicEpoch \|\| isSwitchingTopic/, '异步切话题期间应门控镜像流避免插队');

    const indexSrc = fs.readFileSync(path.join(projectRoot, 'modules', 'blueprint', 'index.js'), 'utf8');
    assert.match(indexSrc, /embedChatVisible/, '主进程应追踪嵌入视图可见状态');
    assert.match(indexSrc, /embedStreamBusy \|\| !embedChatVisible/, '嵌入视图隐藏期间的历史写入应登记待刷新并在重显时补刷');
    assert.match(indexSrc, /getActiveStreamSnapshot/, '切换回节点时应附带后台活跃流快照以恢复正在工作状态');
    assert.match(rendererIdx, /activeStream\?\.messageId/, '切回活跃节点后应重放活跃流气泡与已有文本进度');
});
