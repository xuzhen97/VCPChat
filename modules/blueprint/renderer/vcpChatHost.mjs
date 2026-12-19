// 蓝图对话栏 VCPChat 原生宿主适配器（S1.2c）：
// 直接挂载 VCPChat 原生 createMessageRenderer + StreamProjection + 附件预览/粘贴/拖拽/选图闭环，不自造消息解析与附件逻辑。

const DEFAULT_AVATAR_AGENT = '../../../assets/default_avatar.png';
const DEFAULT_AVATAR_USER = '../../../assets/default_user_avatar.png';

function createRef(initialValue) {
    let value = initialValue;
    return {
        get: () => value,
        set: (next) => { value = next; },
    };
}

function buildCompatibilityElectronApi(rawApi) {
    const base = rawApi || {};
    return {
        ...base,
        async getEmoticonLibrary() {
            return typeof base.getEmoticonLibrary === 'function' ? base.getEmoticonLibrary() : [];
        },
        onEmoticonLibraryUpdated(cb) {
            return typeof base.onEmoticonLibraryUpdated === 'function' ? base.onEmoticonLibraryUpdated(cb) : () => {};
        },
        onDesktopStatus(cb) {
            return typeof base.onDesktopStatus === 'function' ? base.onDesktopStatus(cb) : () => {};
        },
        sovitsStop() {
            base.sovitsStop?.();
        },
        async saveAvatarColor() {
            return { success: true };
        },
        async getFileAsBase64(filePath) {
            if (typeof base.blueprintGetFileAsBase64 === 'function') {
                return base.blueprintGetFileAsBase64(filePath);
            }
            return { success: false, error: '不可用', base64Frames: [] };
        },
        async getOriginalMessageContent(itemId, itemType, topicId, messageId) {
            if (typeof base.blueprintGetOriginalMessageContent === 'function') {
                return base.blueprintGetOriginalMessageContent({ itemId, itemType, topicId, messageId });
            }
            return { success: false, error: '不可用' };
        },
        async selectFilesToSend(agentId, topicId, options = {}) {
            if (typeof base.blueprintSelectAttachments === 'function') {
                return base.blueprintSelectAttachments({ agentId, topicId, ...(options || {}) });
            }
            return { success: false, attachments: [] };
        },
        openImageViewer(payload) {
            base.openImageViewer?.(payload);
        },
        showImageContextMenu(src) {
            base.showImageContextMenu?.(src);
        },
        sendOpenExternalLink(url) {
            base.sendOpenExternalLink?.(url);
        },
    };
}

function buildUiHelper({ container, scrollHost = null, onToast = null }) {
    const native = globalThis.uiHelperFunctions || {};
    const targetScroll = scrollHost || container;
    return {
        ...native,
        scrollToBottom() {
            if (!targetScroll) return;
            targetScroll.scrollTop = targetScroll.scrollHeight;
        },
        showToastNotification(message, type = 'info') {
            if (typeof onToast === 'function') {
                onToast(message, type);
                return;
            }
            native.showToastNotification?.(message, type);
        },
    };
}

/** 将待发送附件对象列表转换为 VCPChat 历史与入场契约认可的标准 attachments 结构。 */
export function toMessageAttachments(pendingFiles = []) {
    if (!Array.isArray(pendingFiles)) return [];
    return pendingFiles.map((af) => {
        const fm = af?._fileManagerData && typeof af._fileManagerData === 'object' ? af._fileManagerData : {};
        const uid = af?._clientEditUid || fm._clientEditUid;
        return {
            type: fm.type || af?.file?.type || 'application/octet-stream',
            src: af?.localPath || fm.internalPath || '',
            name: af?.originalName || af?.file?.name || fm.name || '未命名文件',
            size: Number.isFinite(af?.file?.size) ? af.file.size : (Number(fm.size) || 0),
            ...(af?.isLiveReference || fm.isLiveReference ? { isLiveReference: true } : {}),
            ...(uid ? { _clientEditUid: uid } : {}),
            _fileManagerData: fm,
        };
    }).filter((item) => item.src || item.name);
}

const CHAT_STYLESHEETS = [
    '../../../vendor/fontawesome-v6/fontawesome-v6.css',
    '../../../vendor/katex.min.css',
    '../../../vendor/atom-one-dark.min.css',
    '../../../vendor/atom-one-light.min.css',
    '../../../styles/chat.css',
    '../../../styles/messageRenderer.css',
    '../../../styles/ui-system/tool-presentation.css',
    '../../../styles/components/text-zoom-modal.css',
];

const CHAT_INDEPENDENT_SCRIPTS = [
    '../../../vendor/marked.min.js',
    '../../../vendor/purify.min.js',
    '../../../vendor/highlight.min.js',
    '../../../vendor/morphdom.min.js',
    '../../../modules/ui-helpers.js',
    '../../../modules/shared/source-link-helper.js',
];

// Composer 状态机图标：语义对齐主程序 mainChatSendOwner 的 INTERRUPT_BUTTON_HTML / 排队发送图标。
const BLUEPRINT_INTERRUPT_ICON_HTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor" stroke="none"/></svg>';
const BLUEPRINT_QUEUE_SEND_ICON_HTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 12.5V3m0 0-3.5 3.5M8 3l3.5 3.5"/><path d="M3 13.5h10" stroke-dasharray="1.6 1.6"/></svg>';

const chatAssetsCache = new WeakMap();

function resolveAssetHref(relPath) {
    try {
        return new URL(relPath, import.meta.url).href;
    } catch {
        return relPath;
    }
}

function loadStylesheetOnce(doc, relPath) {
    const href = resolveAssetHref(relPath);
    const existing = [...(doc.head?.querySelectorAll?.('link[rel="stylesheet"]') || [])]
        .find((el) => el.href === href || el.getAttribute('href') === relPath);
    if (existing) return Promise.resolve();
    return new Promise((resolve) => {
        const link = doc.createElement('link');
        link.rel = 'stylesheet';
        link.href = href;
        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(done, 5000);
        link.addEventListener('load', done, { once: true });
        link.addEventListener('error', done, { once: true });
        doc.head?.appendChild(link);
    });
}

function loadScriptOnce(doc, relPath) {
    const src = resolveAssetHref(relPath);
    const existing = [...(doc.head?.querySelectorAll?.('script') || [])]
        .find((el) => el.src === src || el.getAttribute('src') === relPath);
    if (existing) return Promise.resolve();
    return new Promise((resolve) => {
        const script = doc.createElement('script');
        script.src = src;
        script.async = false;
        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(done, 5000);
        script.addEventListener('load', done, { once: true });
        script.addEventListener('error', done, { once: true });
        doc.head?.appendChild(script);
    });
}

/** 按需/后台加载 VCPChat 原生聊天样式与富文本依赖脚本（首屏打开不阻塞窗口显示）。 */
export function ensureBlueprintChatAssets({ doc = globalThis.document } = {}) {
    const ua = doc?.defaultView?.navigator?.userAgent || globalThis.navigator?.userAgent || '';
    if (!doc?.head || /jsdom/i.test(ua)) {
        return Promise.resolve();
    }
    const cached = chatAssetsCache.get(doc);
    if (cached) return cached;

    const task = Promise.all([
        ...CHAT_STYLESHEETS.map((href) => loadStylesheetOnce(doc, href)),
        ...CHAT_INDEPENDENT_SCRIPTS.map((src) => loadScriptOnce(doc, src)),
        loadScriptOnce(doc, '../../../vendor/katex.min.js')
            .then(() => loadScriptOnce(doc, '../../../vendor/auto-render.min.js')),
        loadScriptOnce(doc, '../../../modules/shared/modal-shell.js')
            .then(() => Promise.all([
                loadScriptOnce(doc, '../../../modules/shared/oversize-file-modal.js'),
                loadScriptOnce(doc, '../../../modules/shared/attachment-edit-modal.js'),
            ])),
    ]);
    chatAssetsCache.set(doc, task);
    return task;
}

/**
 * 为蓝图对话抽屉创建 VCPChat 原生消息渲染宿主：
 * - 复用 modules/messageRenderer.js 渲染富文本、图片附件、工具摘要卡、函数调用、Thinking、Mermaid、KaTeX、音频/视频
 * - 复用 StreamProjection 接收主进程转发的实时流式块
 */
export const BLUEPRINT_AGY_AVATAR_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
    + '<rect width="64" height="64" rx="14" fill="#1d72b8"/>'
    + '<rect x="3" y="3" width="58" height="58" rx="12" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="2"/>'
    + '<text x="32" y="39" text-anchor="middle" font-family="Segoe UI,Arial,sans-serif" font-size="20" font-weight="700" fill="#ffffff" letter-spacing="1">AGY</text>'
    + '</svg>'
)}`;

export const BLUEPRINT_SYS_AVATAR_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
    + '<rect width="64" height="64" rx="14" fill="#4e5d78"/>'
    + '<rect x="3" y="3" width="58" height="58" rx="12" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="2"/>'
    + '<text x="32" y="39" text-anchor="middle" font-family="Segoe UI,Arial,sans-serif" font-size="22" font-weight="700" fill="#ffffff" letter-spacing="1">BP</text>'
    + '</svg>'
)}`;

function safeDecodeUriComponent(text) {
    try {
        return decodeURIComponent(text);
    } catch {
        return text;
    }
}

/** 将聊天气泡里点击的 Markdown 链接安全解析为工作区相对路径，绝不触发窗口整页跳转。 */
export function resolveWorkspaceRelPathFromLink({ href = '', rawHref = '', workspacePath = '' } = {}) {
    const raw = String(rawHref || '').trim();
    const resolved = String(href || raw).trim();
    const cleanWs = String(workspacePath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    const stripQueryHash = (value) => value.split('#')[0].split('?')[0];

    if (!raw && !resolved) return { matched: false, filePath: '' };
    if (raw && !/^[a-z][a-z0-9+.-]*:/i.test(raw) && !raw.startsWith('#') && !raw.startsWith('/') && !raw.startsWith('\\')) {
        const candidateRel = safeDecodeUriComponent(stripQueryHash(raw))
            .replace(/\\/g, '/')
            .replace(/^(?:\.\/)+/, '')
            .replace(/^\/+/, '');
        if (!candidateRel || candidateRel.split('/').includes('..')) {
            return { matched: false, filePath: candidateRel || raw };
        }
        if (!cleanWs) {
            return { matched: false, filePath: candidateRel };
        }
        return { matched: true, relPath: candidateRel };
    }

    const candidateSource = (/^file:\/\//i.test(raw) || /^[a-z]:[\\/]/i.test(raw)) ? raw : resolved;
    const stripped = stripQueryHash(candidateSource);
    let filePath = '';
    if (/^file:\/\//i.test(stripped)) {
        let rest = stripped.slice('file://'.length);
        if (/^localhost\//i.test(rest)) {
            rest = rest.slice('localhost'.length);
        }
        rest = safeDecodeUriComponent(rest);
        if (/^\/[a-z]:/i.test(rest)) {
            rest = rest.slice(1);
        }
        filePath = rest.replace(/\\/g, '/');
    } else if (/^[a-z]:[\\/]/i.test(stripped)) {
        filePath = safeDecodeUriComponent(stripped).replace(/\\/g, '/');
    } else {
        return { matched: false, filePath: stripped };
    }

    if (!cleanWs) {
        return { matched: false, filePath };
    }
    const isWinPath = /^[a-z]:/i.test(cleanWs) || /^[a-z]:/i.test(filePath);
    const wsCmp = isWinPath ? cleanWs.toLowerCase() : cleanWs;
    const fileCmp = isWinPath ? filePath.toLowerCase() : filePath;
    if (fileCmp.startsWith(`${wsCmp}/`)) {
        const relPath = filePath.slice(cleanWs.length + 1).replace(/^\/+/, '');
        if (relPath && !relPath.split('/').includes('..')) {
            return { matched: true, relPath };
        }
    }
    return { matched: false, filePath };
}

function extractMessagePlainText(message) {
    if (!message) return '';
    if (typeof message.content === 'string') return message.content;
    if (message.content && typeof message.content.text === 'string') return message.content.text;
    return '';
}

/** 识别单聊总控话题内的子节点回执、外部 AGY 回执与版本传播消息。 */
export function classifyBlueprintMessage(message) {
    if (!message || typeof message !== 'object') {
        return { kind: '', sourceNodeId: '', speakerKey: 'controller', speakerLabel: '总控 / 用户' };
    }
    if (message.role === 'user') {
        return { kind: '', sourceNodeId: '', speakerKey: 'user', speakerLabel: '用户' };
    }
    const text = extractMessagePlainText(message);
    const meta = message._metadata && typeof message._metadata === 'object' ? message._metadata : {};
    const sourceNodeId = String(meta.sourceNodeId || (text.match(/[(（](node_[a-z0-9_]+)[，,）)]/i)?.[1] || '')).trim();
    const isStale = meta.sourceKind === 'stale-propagation'
        || /^\[蓝图版本传播\]/.test(text)
        || message.name === 'Blueprint'
        || message.name === '蓝图协同 · Blueprint';
    if (isStale) {
        return { kind: 'stale-propagation', sourceNodeId: '', speakerKey: 'system:stale', speakerLabel: '版本传播' };
    }
    const isExternal = meta.sourceNodeType === 'external'
        || message.agentId === '_blueprint_agy'
        || message.name === 'AGY'
        || / · AGY$/.test(String(message.name || ''));
    if (isExternal && (meta.sourceKind === 'node-receipt' || Boolean(sourceNodeId) || /^\[蓝图(?:节点|纸条)回执/.test(text))) {
        return {
            kind: 'external-receipt',
            sourceNodeId,
            speakerKey: sourceNodeId ? `node:${sourceNodeId}` : 'external:agy',
            speakerLabel: message.name || 'AGY',
        };
    }
    if (isExternal) {
        return {
            kind: 'external-turn',
            sourceNodeId: '',
            speakerKey: 'controller',
            speakerLabel: message.name || 'AGY',
        };
    }
    if (meta.sourceKind === 'node-receipt' || meta.sourceKind === 'note-reply' || Boolean(sourceNodeId)
        || /^\[蓝图(?:节点|纸条)回执/.test(text)) {
        return {
            kind: 'node-receipt',
            sourceNodeId,
            speakerKey: sourceNodeId ? `node:${sourceNodeId}` : 'receipt:other',
            speakerLabel: message.name || '子节点回执',
        };
    }
    return {
        kind: '',
        sourceNodeId: '',
        speakerKey: 'controller',
        speakerLabel: message.name || '总控',
    };
}

function normalizeHostMessage(message, { agentMap = null } = {}) {
    if (!message || typeof message !== 'object') return message;
    if (message.role !== 'assistant') return message;
    const info = classifyBlueprintMessage(message);
    if (info.kind === 'stale-propagation') {
        return {
            ...message,
            name: message.name === 'Blueprint' ? '蓝图协同 · Blueprint' : (message.name || '蓝图协同 · Blueprint'),
            avatarUrl: message.avatarUrl || BLUEPRINT_SYS_AVATAR_URL,
            avatarColor: message.avatarColor || 'rgb(78, 93, 120)',
        };
    }
    if (message.agentId === '_blueprint_agy' || message.name === 'AGY' || info.kind === 'external-receipt' || info.kind === 'external-turn') {
        return {
            ...message,
            avatarUrl: message.avatarUrl || BLUEPRINT_AGY_AVATAR_URL,
            avatarColor: message.avatarColor || 'rgb(29, 114, 184)',
        };
    }
    if (!message.avatarUrl && message.agentId && agentMap?.has?.(message.agentId)) {
        const matched = agentMap.get(message.agentId);
        if (matched?.avatarUrl || matched?.avatarColor) {
            return {
                ...message,
                ...(matched.avatarUrl ? { avatarUrl: matched.avatarUrl } : {}),
                ...(matched.avatarColor ? { avatarColor: matched.avatarColor } : {}),
            };
        }
    }
    return message;
}

export async function createBlueprintChatHost({
    container,
    scrollHost = null,
    rawApi = null,
    onToast = null,
    onStartSend = null,
    onLinkClick = null,
    onSelectNode = null,
    composer = null,
} = {}) {
    if (!container) throw new TypeError('createBlueprintChatHost requires container');

    const [, { createMessageRenderer }, { createStreamProjection }, { createStreamTransientHistory }] = await Promise.all([
        ensureBlueprintChatAssets({ doc: container.ownerDocument || globalThis.document }),
        import('../../../modules/messageRenderer.js'),
        import('../../../modules/renderer/streamManager.js'),
        import('../../../modules/chat/streamTransientHistory.js'),
    ]);

    const electronAPI = buildCompatibilityElectronApi(rawApi || globalThis.utilityAPI || globalThis.electronAPI);
    const uiHelper = buildUiHelper({ container, scrollHost, onToast });

    const historyRef = createRef([]);
    const selectedItemRef = createRef({
        id: '',
        type: 'agent',
        name: 'Agent',
        avatarUrl: DEFAULT_AVATAR_AGENT,
        config: { streamOutput: true },
    });
    const topicIdRef = createRef('');
    const settingsRef = createRef({
        userName: '用户',
        userAvatarUrl: DEFAULT_AVATAR_USER,
        enableUserChatBubbleUi: true,
        showUserMetaInChatBubbleUi: true,
        enableSmoothStreaming: true,
        enableAiMessageButtons: false,
        enableThoughtChainInjection: false,
        enableToolExecutionSummary: true,
        toolPresentationMode: 'compact',
    });

    const repository = {
        async getHistory() { return historyRef.get(); },
        async saveHistory() { return { success: true }; },
    };

    const historyMutationAuthority = {
        async mutate(_ctx, mutator) {
            const next = mutator([...historyRef.get()]);
            historyRef.set(next);
            return next;
        },
        async replace(_ctx, nextHistory) {
            historyRef.set([...(Array.isArray(nextHistory) ? nextHistory : [])]);
            return historyRef.get();
        },
    };

    const streamProjection = createStreamProjection();
    const transientStreamHistory = createStreamTransientHistory({
        repository,
        currentHistory: {
            get: historyRef.get,
            replace: historyRef.set,
        },
    });

    const renderer = createMessageRenderer({
        streamManager: streamProjection,
        // 必须让 renderer 自行 attachStreamProjection：composer 状态机与流式渲染都依赖
        // streamProjection 的 refs（viewAuthority / currentSelectedItemRef 等）。
        // 传 false 会让活跃流查询永远为空——状态源与主程序脱钩的存量根因。
        initializeStreamProjection: true,
        enableContextMenu: false,
        enableMiddleClick: false,
        exposeGlobalCommands: false,
        enableOffscreenEviction: false,
    });

    renderer.initializeMessageRenderer({
        chatMessagesDiv: container,
        electronAPI,
        chatRepository: repository,
        historyMutationAuthority,
        transientStreamHistory,
        viewAuthority: {
            isCurrent(context) {
                const selected = selectedItemRef.get();
                const topicId = topicIdRef.get();
                const itemId = context?.groupId || context?.agentId;
                return Boolean(selected?.id && topicId && itemId === selected.id && context?.topicId === topicId);
            },
        },
        currentChatHistoryRef: historyRef,
        currentSelectedItemRef: selectedItemRef,
        currentTopicIdRef: topicIdRef,
        globalSettingsRef: settingsRef,
        markedInstance: globalThis.marked,
        morphdom: globalThis.morphdom,
        uiHelper,
        summarizeTopicFromMessages: async () => null,
        handleCreateBranch: async () => null,
        messageCommands: {
            handleSendMessage: (text) => onStartSend?.(text),
            updateSendButtonState: () => updateSendButtonState(),
            syncNextUiEmptyStateWithMessages() {},
        },
    });

    // —— Composer 状态机：与 VCPChat 主程序 mainChatSendOwner 状态模型对齐 ——
    // 状态源是 streamProjection 的活跃流式投影（当前话题流），而非节点任务状态。
    // 模式：send（空闲）| interrupt（有活跃流，点击中止）| queue-send（活跃流+草稿+聚焦，点击排队发送）；
    // stopping 为 interrupt 的过渡子态（已发中断请求、等待流收尾确认）。
    const composerButton = composer?.button || null;
    const composerCard = composer?.card || null;
    const composerInput = composer?.input || null;
    const defaultComposerButtonHtml = composerButton?.innerHTML || '';
    const PARKED_LIGHT_DELAY_MS = 1500;
    const stoppingComposerIds = new Set();
    let composerDisposed = false;
    let parkedLightTimer = null;
    let parkedLightKey = '';

    function isComposerContextCurrent(context) {
        const selected = selectedItemRef.get();
        const topicId = topicIdRef.get();
        if (!context || !selected?.id || !topicId) return false;
        return (context.groupId || context.agentId) === selected.id && context.topicId === topicId;
    }

    function getComposerProjection() {
        const messageId = streamProjection?.getActiveStreamingMessageId?.() || null;
        const context = messageId ? (streamProjection?.getActiveStreamingContext?.() || null) : null;
        return { messageId, context };
    }

    function hasComposerDraft() {
        if (typeof composer?.hasDraft === 'function') return Boolean(composer.hasDraft());
        return Boolean(composerInput?.value?.trim());
    }

    function isComposerInputFocused() {
        if (typeof composer?.isInputFocused === 'function') return Boolean(composer.isInputFocused());
        if (!composerInput?.ownerDocument) return false;
        return composerInput.ownerDocument.activeElement === composerInput;
    }

    function clearParkedLight() {
        if (parkedLightTimer) {
            clearTimeout(parkedLightTimer);
            parkedLightTimer = null;
        }
        if (parkedLightKey) {
            parkedLightKey = '';
            composerCard?.classList?.remove('has-parked-stream');
        }
    }

    function updateComposerFrameActivity(projection = getComposerProjection()) {
        if (composerDisposed || !composerCard) return;
        const { messageId, context } = projection;
        const parked = Boolean(messageId)
            && isComposerContextCurrent(context)
            && streamProjection?.isStreamFrameParked?.(messageId) === true;
        const key = parked ? `${context?.streamOperationId || ''}:${messageId}` : '';
        if (key === parkedLightKey) return;
        clearParkedLight();
        if (!key) return;
        parkedLightKey = key;
        parkedLightTimer = setTimeout(() => {
            parkedLightTimer = null;
            if (composerDisposed) return;
            const current = getComposerProjection();
            if (current.messageId !== messageId || streamProjection?.isStreamFrameParked?.(messageId) !== true) {
                clearParkedLight();
                return;
            }
            composerCard.classList.add('has-parked-stream');
        }, PARKED_LIGHT_DELAY_MS);
    }

    function updateSendButtonState() {
        if (composerDisposed || !composerButton) return false;
        const projection = getComposerProjection();
        updateComposerFrameActivity(projection);
        const active = projection.messageId && isComposerContextCurrent(projection.context)
            ? projection
            : null;
        if (stoppingComposerIds.size > 0) {
            for (const id of [...stoppingComposerIds]) {
                const stillActive = active?.messageId === id
                    || streamProjection?.isMessageActive?.(id) === true;
                if (!stillActive) stoppingComposerIds.delete(id);
            }
        }
        composerCard?.classList?.toggle('has-streaming-reply', Boolean(active));
        const queueSend = Boolean(active && hasComposerDraft() && isComposerInputFocused());
        const mode = active && !queueSend ? 'interrupt' : 'send';
        const isStopping = Boolean(mode === 'interrupt' && active && stoppingComposerIds.has(active.messageId));
        composerButton.dataset.mode = mode;
        composerButton.dataset.queueSend = String(queueSend);
        composerButton.dataset.stopping = String(isStopping);
        composerButton.classList.toggle('interrupt-mode', mode === 'interrupt');
        composerButton.classList.toggle('stopping-mode', isStopping);
        composerButton.classList.toggle('queue-send-mode', queueSend);
        composerButton.setAttribute('aria-busy', String(mode === 'interrupt'));
        composerButton.innerHTML = mode === 'interrupt'
            ? BLUEPRINT_INTERRUPT_ICON_HTML
            : (queueSend ? BLUEPRINT_QUEUE_SEND_ICON_HTML : defaultComposerButtonHtml);
        composerButton.title = mode === 'interrupt'
            ? (isStopping ? '正在中止回复…' : '中止回复')
            : (queueSend ? '回复进行中，点击加入发送队列（点击框外可切回停止）' : '发送 / 启动（Enter）');
        composerButton.setAttribute('aria-label', mode === 'interrupt'
            ? (isStopping ? '正在中止回复' : '中止回复')
            : (queueSend ? '回复进行中，加入发送队列' : '发送消息'));
        return true;
    }

    function getComposerMode() {
        return composerButton?.dataset?.mode || null;
    }

    async function interruptComposer() {
        if (composerDisposed) return false;
        const projection = getComposerProjection();
        if (!projection.messageId || !isComposerContextCurrent(projection.context)) return false;
        if (stoppingComposerIds.has(projection.messageId)) return true;
        stoppingComposerIds.add(projection.messageId);
        updateSendButtonState();
        let result = { success: false };
        try {
            result = (await composer.onInterrupt?.({ messageId: projection.messageId })) || { success: false };
        } catch (error) {
            result = { success: false, error: error?.message || String(error) };
        }
        if (composerDisposed) {
            stoppingComposerIds.delete(projection.messageId);
            return false;
        }
        const stillActive = getComposerProjection().messageId === projection.messageId
            || streamProjection?.isMessageActive?.(projection.messageId) === true;
        if (!stillActive || result?.success === false) stoppingComposerIds.delete(projection.messageId);
        updateSendButtonState();
        return true;
    }

    async function handleComposerAction({ onSend = null } = {}) {
        if (composerDisposed) return false;
        const projection = getComposerProjection();
        const hasActive = Boolean(projection.messageId && isComposerContextCurrent(projection.context));
        const editingDraft = hasComposerDraft() && isComposerInputFocused();
        if (hasActive && !editingDraft) return interruptComposer();
        if (typeof onSend === 'function') {
            await onSend();
            return true;
        }
        onStartSend?.(composerInput?.value?.trim() || '');
        return true;
    }

    if (composerInput && typeof composerInput.addEventListener === 'function') {
        composerInput.addEventListener('focusin', () => {
            if (!composerDisposed) updateSendButtonState();
        });
        composerInput.addEventListener('focusout', () => {
            if (!composerDisposed) updateSendButtonState();
        });
    }

    const startedStreamIds = new Set();
    const agentMap = new Map();
    let activeSpeakerFilter = 'all';

    function decorateContainerMessages(messages = []) {
        const msgById = new Map();
        for (const m of messages) {
            if (m?.id) msgById.set(m.id, m);
        }
        const items = container.querySelectorAll('.message-item[data-message-id]');
        for (const el of items) {
            const msgId = el.dataset.messageId || '';
            const msg = msgById.get(msgId) || el._vcpMessageModel || null;
            if (!msg) continue;
            const info = classifyBlueprintMessage(msg);
            el.dataset.bpSpeakerKey = info.speakerKey;
            el.classList.remove('bp-msg-receipt', 'bp-msg-receipt-ext', 'bp-msg-receipt-alert');
            if (info.kind === 'stale-propagation') {
                el.classList.add('bp-msg-receipt', 'bp-msg-receipt-alert');
            } else if (info.kind === 'external-receipt') {
                el.classList.add('bp-msg-receipt', 'bp-msg-receipt-ext');
            } else if (info.kind === 'node-receipt') {
                el.classList.add('bp-msg-receipt');
            }
            if (info.sourceNodeId) {
                el.dataset.bpSourceNodeId = info.sourceNodeId;
                const nameTimeBlock = el.querySelector('.name-time-block');
                if (nameTimeBlock && typeof onSelectNode === 'function' && !nameTimeBlock.querySelector('.bp-msg-jump-btn')) {
                    const jumpBtn = el.ownerDocument.createElement('button');
                    jumpBtn.type = 'button';
                    jumpBtn.className = 'bp-msg-jump-btn';
                    jumpBtn.textContent = '定位节点 ↗';
                    jumpBtn.title = '切换到该来源节点';
                    jumpBtn.dataset.bpJumpNodeId = info.sourceNodeId;
                    nameTimeBlock.appendChild(jumpBtn);
                }
            }
        }
        applySpeakerFilter(activeSpeakerFilter);
    }

    function applySpeakerFilter(filterKey = 'all') {
        activeSpeakerFilter = filterKey || 'all';
        const items = container.querySelectorAll('.message-item');
        for (const el of items) {
            if (activeSpeakerFilter === 'all') {
                el.hidden = false;
                continue;
            }
            const key = el.dataset.bpSpeakerKey || 'controller';
            if (activeSpeakerFilter === 'controller') {
                el.hidden = key !== 'controller' && key !== 'user';
            } else {
                el.hidden = key !== activeSpeakerFilter;
            }
        }
    }

    const onContainerLinkClick = (event) => {
        const jumpBtn = event.target?.closest?.('.bp-msg-jump-btn');
        if (jumpBtn && typeof onSelectNode === 'function') {
            event.preventDefault();
            event.stopPropagation();
            const targetNodeId = String(jumpBtn.dataset.bpJumpNodeId || '').trim();
            if (targetNodeId) void onSelectNode(targetNodeId);
            return;
        }
        const anchor = event.target?.closest?.('a[href]');
        if (!anchor) return;
        const rawHref = String(anchor.getAttribute('href') || '').trim();
        const href = String(anchor.href || rawHref).trim();
        if (!rawHref && !href) return;
        if (rawHref.startsWith('#')) {
            event.preventDefault();
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (/^https?:\/\//i.test(rawHref) || /^https?:\/\//i.test(href)) {
            const externalUrl = /^https?:\/\//i.test(rawHref) ? rawHref : href;
            rawApi?.blueprintOpenExternalUrl?.({ url: externalUrl }) || rawApi?.sendOpenExternalLink?.(externalUrl);
            return;
        }
        if (typeof onLinkClick === 'function') {
            void onLinkClick({ href, rawHref, text: anchor.textContent || '' });
        }
    };
    container.addEventListener('click', onContainerLinkClick, true);

    function setScope({ agent = null, topicId = '', renderSettings = null, agentDirectory = null } = {}) {
        if (Array.isArray(agentDirectory)) {
            agentMap.clear();
            for (const item of agentDirectory) {
                if (item?.id) agentMap.set(item.id, item);
            }
        }
        if (renderSettings && typeof renderSettings === 'object') {
            settingsRef.set({
                ...settingsRef.get(),
                ...renderSettings,
                userAvatarUrl: renderSettings.userAvatarUrl || DEFAULT_AVATAR_USER,
            });
        }
        if (agent) {
            selectedItemRef.set({
                id: agent.id || '',
                type: 'agent',
                name: agent.name || agent.id || 'Agent',
                avatarUrl: agent.avatarUrl || DEFAULT_AVATAR_AGENT,
                avatarColor: agent.avatarColor || null,
                config: { streamOutput: agent.streamOutput !== false, avatarColor: agent.avatarColor || null },
            });
        }
        if (typeof topicId === 'string') {
            topicIdRef.set(topicId);
        }
    }

    async function renderMessages(messages = []) {
        startedStreamIds.clear();
        const normalized = Array.isArray(messages)
            ? messages.map((msg) => normalizeHostMessage(msg, { agentMap }))
            : [];
        historyRef.set(normalized);
        await renderer.renderHistory(normalized, { scrollToBottom: true });
        sweepOrphanBubbles(normalized);
        decorateContainerMessages(normalized);
    }

    /**
     * 全量重渲染后移除不属于本次历史的气泡。renderHistory 只按 id 复用已有节点、从不清除多余节点，
     * 被中断流遗留的“思考中…”占位或 id 已更换的旧回复会一直挂在容器里，看起来就像一条回复了两条。
     * 活跃流式投影的节点除外——它们尚未落入历史，仍由流式管线持有。
     */
    function sweepOrphanBubbles(messages = []) {
        const ids = new Set(messages.map((msg) => msg?.id).filter(Boolean));
        for (const el of [...container.querySelectorAll('.message-item[data-message-id]')]) {
            const id = el.dataset.messageId || '';
            if (ids.has(id) || streamProjection?.isMessageActive?.(id)) continue;
            el.remove();
        }
    }

    async function appendMessage(message) {
        const normalizedMsg = normalizeHostMessage(message, { agentMap });
        if (!normalizedMsg) return null;
        const current = historyRef.get();
        if (!current.some((item) => item?.id === normalizedMsg.id)) {
            historyRef.set([...current, normalizedMsg]);
        }
        const el = await renderer.renderMessage(normalizedMsg, false, true);
        decorateContainerMessages([normalizedMsg]);
        uiHelper.scrollToBottom();
        return el;
    }

    async function handleStreamEvent(payload) {
        if (!payload?.messageId) return;
        const messageId = payload.messageId;
        const selected = selectedItemRef.get();
        const context = {
            agentId: payload.context?.agentId || payload.agentId || selected.id,
            agentName: payload.context?.agentName || payload.agentName || selected.name,
            topicId: payload.context?.topicId || payload.topicId || topicIdRef.get(),
            itemType: 'agent',
            avatarUrl: payload.context?.avatarUrl !== undefined ? payload.context.avatarUrl : selected.avatarUrl,
            avatarColor: payload.context?.avatarColor !== undefined ? payload.context.avatarColor : selected.avatarColor,
        };

        if (payload.type === 'start') {
            if (startedStreamIds.has(messageId)) return;
            startedStreamIds.add(messageId);
            const placeholder = {
                id: messageId,
                role: 'assistant',
                name: context.agentName,
                agentId: context.agentId,
                avatarUrl: context.avatarUrl,
                avatarColor: context.avatarColor,
                content: '',
                timestamp: Date.now(),
                isThinking: true,
                context,
            };
            try {
                const el = await appendMessage(placeholder);
                await renderer.startStreamingMessage(placeholder, el);
            } finally {
                // 初始化未真正挂上投影（渲染会话失效 / 抛错）时回滚标记，让后续 chunk 走“补 start”重试；
                // 否则流被记为已启动却从未接管 DOM，chunk 全部静默丢弃，占位永远停在“思考中…”。
                if (!streamProjection?.isMessageActive?.(messageId)) startedStreamIds.delete(messageId);
            }
            updateSendButtonState();
            return;
        }

        if (payload.type === 'data' && payload.chunk) {
            if (!startedStreamIds.has(messageId)) {
                await handleStreamEvent({ type: 'start', messageId, context });
            }
            renderer.appendStreamChunk(messageId, payload.chunk, context);
            uiHelper.scrollToBottom();
            return;
        }

        if (payload.type === 'end' || payload.type === 'error') {
            const finishReason = payload.type === 'error' ? 'error' : (payload.aborted ? 'aborted' : (payload.finishReason || 'completed'));
            try {
                await renderer.projectStreamTerminal(messageId, finishReason, context);
            } catch (error) {
                console.warn('[BlueprintChatHost] projectStreamTerminal failed:', error?.message || error);
            }
            startedStreamIds.delete(messageId);
            updateSendButtonState();
            sweepZombieStreamBubble(messageId);
        }
    }

    /** terminal 未能收尾时（初始化状态被清 / 运行代竞态失效），活跃流状态会残留在投影里，
     * sweepOrphanBubbles 的 isMessageActive 保护反而把僵尸气泡永久锁在流式态。
     * 延迟验证气泡仍处流式/思考态则主动 discard；终稿落盘后的刷新会恢复完整消息。 */
    function sweepZombieStreamBubble(messageId) {
        if (!messageId) return;
        const doc = container.ownerDocument || globalThis.document;
        setTimeout(() => {
            const bubble = doc?.querySelector?.(`.message-item[data-message-id="${messageId}"]`);
            if (!bubble) return;
            if (!bubble.classList.contains('streaming') && !bubble.classList.contains('thinking')) return;
            if (streamProjection?.isMessageActive?.(messageId) !== true) return;
            try { streamProjection.discardStreamingMessage?.(messageId); } catch { /* ignore */ }
            // discard 只清运行态不移除 DOM：主动摘除僵尸气泡，终稿落盘刷新会恢复完整消息
            try { bubble.remove(); } catch { /* ignore */ }
        }, 1500);
    }

    function clear() {
        startedStreamIds.clear();
        stoppingComposerIds.clear();
        clearParkedLight();
        historyRef.set([]);
        renderer.clearChat();
        updateSendButtonState();
    }

    return {
        renderer,
        electronAPI,
        uiHelper,
        setScope,
        setSpeakerFilter: applySpeakerFilter,
        renderMessages,
        appendMessage,
        handleStreamEvent,
        clear,
        updateSendButtonState,
        hasActiveStream: () => Boolean(streamProjection?.getActiveStreamingMessageId?.()),
        getComposerMode,
        interruptComposer,
        handleComposerAction,
        getHistory: () => [...historyRef.get()],
    };
}

/**
 * 为蓝图底部输入区挂载 VCPChat 原生多模态附件管理（选择文件/+按钮、右键源文件引用、粘贴图片/截图、拖拽文件、原生缩略图预览与查看/删除）。
 */
export function createBlueprintAttachmentController({
    rawApi = null,
    attachBtn = null,
    previewArea = null,
    textarea = null,
    dropTarget = null,
    getScope = () => null,
    onToast = null,
    onChange = null,
} = {}) {
    const api = rawApi || globalThis.utilityAPI || globalThis.electronAPI || {};
    const uiHelper = buildUiHelper({ container: previewArea, onToast });
    let uidSeq = 0;
    let files = [];
    let busy = false;

    function openPendingAttachment(af, index) {
        if (!af) return;
        const scope = getScope?.() || {};
        const doc = previewArea?.ownerDocument || document;
        const theme = doc.body?.classList?.contains('light-theme') ? 'light' : 'dark';
        const fileType = af.file?.type || af._fileManagerData?.type || '';
        const editHelper = globalThis.VCPAttachmentEditHelper;
        if (fileType.startsWith('image/')) {
            if (editHelper?.openImageAttachment) {
                editHelper.openImageAttachment({
                    attachment: af,
                    targetKind: 'side-composer',
                    attachmentIndex: index,
                    scope: { itemType: 'agent', itemId: scope.agentId || null, topicId: scope.topicId || null },
                    theme,
                    electronAPI: api,
                    uiHelper,
                });
            } else if (typeof api.openImageViewer === 'function') {
                api.openImageViewer({
                    src: af.localPath,
                    title: af.originalName || af.file?.name || '图片预览',
                    theme,
                });
            }
            return;
        }
        if (editHelper?.openFileAttachment) {
            editHelper.openFileAttachment({
                attachment: af,
                targetKind: 'side-composer',
                attachmentIndex: index,
                scope: { itemType: 'agent', itemId: scope.agentId || null, topicId: scope.topicId || null },
                electronAPI: api,
                uiHelper,
                doc,
            });
        } else if (af.localPath && typeof api.sendOpenExternalLink === 'function') {
            api.sendOpenExternalLink(af.localPath);
        }
    }

    function render() {
        if (!previewArea) return;
        if (typeof globalThis.uiHelperFunctions?.updateAttachmentPreview === 'function') {
            globalThis.uiHelperFunctions.updateAttachmentPreview(files, previewArea, removeAt, {
                onOpenAttachment: openPendingAttachment,
            });
        } else {
            previewArea.innerHTML = '';
            files.forEach((af, index) => {
                const chip = document.createElement('div');
                chip.className = 'attachment-preview-item';
                if ((af.file?.type || '').startsWith('image/') && af.localPath) {
                    const img = document.createElement('img');
                    img.className = 'attachment-thumbnail-image';
                    img.src = af.localPath;
                    img.alt = af.originalName || '图片';
                    chip.appendChild(img);
                }
                const label = document.createElement('span');
                label.className = 'file-preview-name';
                label.textContent = af.originalName || af.file?.name || '文件';
                const rm = document.createElement('button');
                rm.type = 'button';
                rm.className = 'file-preview-remove-btn';
                rm.textContent = '×';
                rm.addEventListener('click', (e) => {
                    e.stopPropagation();
                    removeAt(index);
                });
                chip.addEventListener('click', () => openPendingAttachment(af, index));
                chip.append(label, rm);
                previewArea.appendChild(chip);
            });
        }
        previewArea.hidden = files.length === 0;
        previewArea.style.display = files.length === 0 ? 'none' : 'flex';
        onChange?.(files);
    }

    function removeAt(index) {
        if (index < 0 || index >= files.length) return false;
        files = files.filter((_, i) => i !== index);
        render();
        return true;
    }

    function accept(stored = []) {
        const added = [];
        for (const att of stored) {
            if (!att || att.error) {
                uiHelper.showToastNotification(`处理附件 ${att?.name || ''} 失败: ${att?.error || '未知错误'}`, 'error');
                continue;
            }
            const uid = att._clientEditUid || `bp_att_${Date.now().toString(36)}_${++uidSeq}`;
            added.push({
                file: { name: att.name, type: att.type, size: att.size },
                localPath: att.internalPath,
                originalName: att.name,
                isLiveReference: att.isLiveReference === true,
                _clientEditUid: uid,
                _fileManagerData: { ...att, _clientEditUid: uid },
            });
        }
        if (added.length > 0) {
            files = [...files, ...added];
            render();
        }
        return added.length;
    }

    function requireActiveScope() {
        const scope = getScope?.();
        if (!scope?.agentId || !scope?.topicId) {
            uiHelper.showToastNotification('请先选中一个绑定了 VCPChat 话题的节点', 'warning');
            return null;
        }
        return scope;
    }

    async function pick(linkMode = 'default') {
        if (busy) return;
        const scope = requireActiveScope();
        if (!scope) return;
        if (typeof api.blueprintSelectAttachments !== 'function') {
            uiHelper.showToastNotification('当前窗口不支持选择附件（如刚更新模块，请重启 VCPChat）', 'warning');
            return;
        }
        busy = true;
        try {
            const res = await api.blueprintSelectAttachments({
                agentId: scope.agentId,
                topicId: scope.topicId,
                linkMode,
            });
            if (res && Array.isArray(res.attachments) && res.attachments.length > 0) {
                accept(res.attachments);
            } else if (res?.message && !res.success) {
                uiHelper.showToastNotification(`选择附件出错: ${res.message}`, 'error');
            }
        } catch (error) {
            uiHelper.showToastNotification(`选择附件出错: ${error?.message || error}`, 'error');
        } finally {
            busy = false;
        }
    }

    async function addFiles(fileList = []) {
        const scope = requireActiveScope();
        if (!scope || !fileList.length) return;
        if (typeof api.blueprintDropAttachments !== 'function') {
            uiHelper.showToastNotification('当前窗口不支持拖拽或粘贴文件（如刚更新模块，请重启 VCPChat）', 'warning');
            return;
        }
        try {
            const payload = await Promise.all(fileList.map(async (file) => {
                const filePath = typeof api.getPathForFile === 'function' ? api.getPathForFile(file) : '';
                if (filePath) {
                    return {
                        name: file.name || 'file',
                        type: file.type || 'application/octet-stream',
                        path: filePath,
                        size: file.size || 0,
                    };
                }
                return {
                    name: file.name || 'pasted.png',
                    type: file.type || 'application/octet-stream',
                    data: new Uint8Array(await file.arrayBuffer()),
                    size: file.size || 0,
                };
            }));
            const res = await api.blueprintDropAttachments({
                agentId: scope.agentId,
                topicId: scope.topicId,
                files: payload,
            });
            const results = Array.isArray(res?.results) ? res.results : [];
            const normalized = results.map((item, idx) => (
                item?.success && item.attachment
                    ? item.attachment
                    : { name: payload[idx]?.name, error: item?.error || res?.message || '处理文件失败' }
            ));
            accept(normalized);
        } catch (error) {
            uiHelper.showToastNotification(`添加附件出错: ${error?.message || error}`, 'error');
        }
    }

    async function addClipboardImage() {
        const scope = requireActiveScope();
        if (!scope) return;
        if (typeof api.readImageFromClipboard !== 'function' || typeof api.blueprintPasteAttachment !== 'function') return;
        try {
            const image = await api.readImageFromClipboard();
            if (!image?.data) return;
            const res = await api.blueprintPasteAttachment({
                agentId: scope.agentId,
                topicId: scope.topicId,
                fileData: {
                    type: 'base64',
                    data: image.data,
                    extension: image.extension || 'png',
                },
            });
            accept([res?.success && res.attachment ? res.attachment : { name: '剪贴板图片', error: res?.message || '粘贴失败' }]);
        } catch (error) {
            uiHelper.showToastNotification(`粘贴图片失败: ${error?.message || error}`, 'error');
        }
    }

    const onAttachClick = () => void pick('default');
    const onAttachContextMenu = (event) => {
        event.preventDefault();
        void pick('source');
    };
    const onPaste = (event) => {
        const items = [...(event.clipboardData?.items || [])].filter((item) => item.kind === 'file');
        if (items.length > 0) {
            event.preventDefault();
            const fileList = items.map((item) => item.getAsFile()).filter(Boolean);
            if (fileList.length > 0) void addFiles(fileList);
            else void addClipboardImage();
            return;
        }
        const hasText = Boolean(event.clipboardData?.getData?.('text/plain'));
        if (!hasText) {
            void addClipboardImage();
        }
    };
    const carriesFiles = (event) => [...(event.dataTransfer?.types || [])].includes('Files');
    const onDragOver = (event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    };
    const onDrop = (event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        const dropped = [...(event.dataTransfer?.files || [])];
        if (dropped.length > 0) void addFiles(dropped);
    };

    attachBtn?.addEventListener('click', onAttachClick);
    attachBtn?.addEventListener('contextmenu', onAttachContextMenu);
    textarea?.addEventListener('paste', onPaste);
    dropTarget?.addEventListener('dragover', onDragOver);
    dropTarget?.addEventListener('drop', onDrop);

    return {
        get count() { return files.length; },
        getFiles() { return [...files]; },
        toMessageAttachments() { return toMessageAttachments(files); },
        take() {
            const taken = [...files];
            files = [];
            render();
            return taken;
        },
        restore(taken = []) {
            if (!Array.isArray(taken) || !taken.length) return;
            files = [...files, ...taken];
            render();
        },
        clear() {
            files = [];
            render();
        },
        dispose() {
            attachBtn?.removeEventListener('click', onAttachClick);
            attachBtn?.removeEventListener('contextmenu', onAttachContextMenu);
            textarea?.removeEventListener('paste', onPaste);
            dropTarget?.removeEventListener('dragover', onDragOver);
            dropTarget?.removeEventListener('drop', onDrop);
        },
    };
}
