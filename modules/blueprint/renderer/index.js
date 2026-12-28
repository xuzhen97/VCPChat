// 蓝图工作台在主窗口这一侧的入口（feature.json 的 renderer，由 modules/renderer/appFeatures.js 载入）。
// 通过 window.nextUiApps 登记到 VCPContributions.apps，供右栏“应用”显示。
// 点开时只打开蓝图工作台的独立窗口，不在主窗口内挂载界面。

import { installBlueprintTagRenderer } from './blueprintTagRenderer.js';

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square">'
    + '<rect x="3" y="4" width="6" height="6"/><rect x="15" y="4" width="6" height="6"/><rect x="9" y="14" width="6" height="6"/>'
    + '<path d="M9 7h6M6 10v7h3M18 10v7h-3"/></svg>';

export function install(context = {}) {
    installBlueprintTagRenderer();
    const chatAPI = context.chatAPI || window.chatAPI || null;
    const { refs, itemListManager, chatManager, messageRenderer } = context;
    // 节点话题的消息发送（主窗口或蓝图嵌入视图）统一从主进程取节点提示词与模型覆盖，
    // 由 chatManager 并入聊天核心的 submit options。
    if (typeof window !== 'undefined' && typeof chatAPI?.blueprintNodeRequestOptions === 'function') {
        window.vcpCoreSubmitOptions = async ({ agentId, topicId } = {}) => {
            if (!agentId || !topicId) return null;
            try {
                const result = await chatAPI.blueprintNodeRequestOptions({ agentId, topicId });
                return result?.success ? (result.options || null) : null;
            } catch (error) {
                console.warn('[Blueprint] node request options failed:', error?.message || error);
                return null;
            }
        };
    }
    const isEmbed = typeof window !== 'undefined'
        && new URLSearchParams(window.location?.search || '').get('embed') === 'blueprint';
    if (isEmbed) {
        if (typeof document !== 'undefined' && document.body) {
            document.body.dataset.embedMode = 'blueprint';
            if (document.head && !document.getElementById('blueprint-embed-css')) {
                const link = document.createElement('link');
                link.id = 'blueprint-embed-css';
                link.rel = 'stylesheet';
                link.href = 'modules/blueprint/renderer/blueprint-embed.css';
                document.head.appendChild(link);
            }
        }
        if (!window.__blueprintEmbedListenerInstalled && typeof chatAPI?.onBlueprintEmbedSwitchTopic === 'function') {
            window.__blueprintEmbedListenerInstalled = true;
            const syncEmbedTheme = (theme) => {
                if (theme !== 'light' && theme !== 'dark') return;
                if (typeof document === 'undefined' || !document.body) return;
                document.body.dataset.bpEmbedTheme = theme;
                document.body.dataset.vcpTheme = theme;
                document.body.classList.toggle('light-theme', theme === 'light');
            };
            const syncEmbedNodeModel = (nodeModel) => {
                if (typeof document === 'undefined' || !document.body) return;
                const clean = typeof nodeModel === 'string' ? nodeModel.trim() : '';
                if (clean) document.body.dataset.bpModelOverride = '1';
                else delete document.body.dataset.bpModelOverride;
                const actions = document.querySelector('.chat-input-actions');
                let badge = document.getElementById('bp-embed-model-badge');
                if (!clean) {
                    badge?.remove?.();
                    return;
                }
                if (!actions) return;
                if (!badge) {
                    badge = document.createElement('span');
                    badge.id = 'bp-embed-model-badge';
                    badge.className = 'bp-embed-model-badge';
                    const anchor = document.getElementById('mainVoiceInputBtn')
                        || actions.querySelector(':scope > #optimizeInputBtn')
                        || document.getElementById('sendMessageBtn');
                    if (anchor && anchor.parentNode === actions) actions.insertBefore(badge, anchor);
                    else actions.appendChild(badge);
                }
                badge.textContent = `节点模型: ${clean}`;
                badge.title = `当前节点已覆写模型为 ${clean}（在蓝图左侧「节点信息」中可修改或恢复跟随默认）`;
            };
            let activeTopicEpoch = 0;
            let switchQueue = Promise.resolve();
            let desiredScopeKey = '';
            let isSwitchingTopic = false;
            const useCoreNativeStream = typeof chatAPI?.chatCoreCommand === 'function';
            const mirroredIds = new Set();
            const nativeOwnedIds = new Set();
            const streamQueues = new Map();
            const sweepTimers = new Map();
            const clearSweepTimer = (messageId) => {
                const timer = sweepTimers.get(messageId);
                if (timer) {
                    clearTimeout(timer);
                    sweepTimers.delete(messageId);
                }
            };
            // 嵌入视图只负责展示用户当前选中的蓝图节点话题，不能被主窗口/同 Agent 其他话题的 Flowlock 锁定拦截
            const disableEmbedFlowlockTopicGuard = () => {
                const fm = typeof window !== 'undefined' ? window.flowlockManager : null;
                if (fm && typeof fm.getLockedTopicId === 'function' && !fm.__bpEmbedUnlocked) {
                    fm.getLockedTopicId = () => null;
                    fm.__bpEmbedUnlocked = true;
                }
            };
            disableEmbedFlowlockTopicGuard();
            const withPreservedLastActiveTopic = async (agentId, fn) => {
                const storageKey = agentId ? `lastActiveTopic_${agentId}_agent` : '';
                let prevVal = null;
                let hasPrev = false;
                try {
                    if (storageKey && typeof localStorage !== 'undefined') {
                        prevVal = localStorage.getItem(storageKey);
                        hasPrev = prevVal !== null;
                    }
                } catch { /* ignore */ }
                try {
                    return await fn();
                } finally {
                    try {
                        if (storageKey && typeof localStorage !== 'undefined') {
                            if (hasPrev) localStorage.setItem(storageKey, prevVal);
                            else localStorage.removeItem(storageKey);
                        }
                    } catch { /* ignore */ }
                }
            };
            const resetEmbedStreamState = () => {
                activeTopicEpoch += 1;
                for (const id of mirroredIds) {
                    try { messageRenderer?.discardStreamingMessage?.(id); } catch { /* ignore */ }
                }
                mirroredIds.clear();
                nativeOwnedIds.clear();
                streamQueues.clear();
                for (const timer of sweepTimers.values()) {
                    clearTimeout(timer);
                }
                sweepTimers.clear();
            };

            let enqueueMirroredStreamRef = null;
            chatAPI.onBlueprintEmbedSwitchTopic((payload = {}) => {
                const { agentId, topicId, refresh = false, nodeModel, theme, activeStream = null } = payload || {};
                if (theme) syncEmbedTheme(theme);
                if (nodeModel !== undefined) syncEmbedNodeModel(nodeModel);
                if (!agentId || !topicId) return Promise.resolve();

                const targetKey = `${agentId}::${topicId}`;
                const scopeChanged = desiredScopeKey !== targetKey;
                desiredScopeKey = targetKey;
                if (scopeChanged) {
                    resetEmbedStreamState();
                }

                switchQueue = switchQueue.then(async () => {
                    if (desiredScopeKey !== targetKey) return;
                    disableEmbedFlowlockTopicGuard();
                    isSwitchingTopic = true;
                    try {
                        await withPreservedLastActiveTopic(agentId, async () => {
                            const agentSwitched = refs?.currentSelectedItem?.get?.()?.id !== agentId;
                            if (agentSwitched) {
                                const item = itemListManager?.findItemById?.(agentId, 'agent');
                                if (!item) return;
                                await chatManager?.selectItem?.(
                                    item.id,
                                    'agent',
                                    item.name,
                                    item.avatarUrl,
                                    item.config || item,
                                    { preferredTopicId: topicId }
                                );
                                if (desiredScopeKey !== targetKey) return;
                            }
                            if (refs?.currentTopicId?.get?.() !== topicId) {
                                await chatManager?.selectTopic?.(topicId);
                            } else if (refresh || agentSwitched || scopeChanged) {
                                await chatManager?.syncHistoryFromFile?.(agentId, 'agent', topicId);
                            }
                        });
                        if (nodeModel !== undefined) syncEmbedNodeModel(nodeModel);
                    } catch (error) {
                        console.warn('[BlueprintEmbed] switch topic failed:', error?.message || error);
                    } finally {
                        if (desiredScopeKey === targetKey) {
                            isSwitchingTopic = false;
                            if (!useCoreNativeStream && activeStream?.messageId && typeof enqueueMirroredStreamRef === 'function') {
                                const ctx = {
                                    agentId,
                                    agentName: activeStream.agentName || undefined,
                                    topicId,
                                    itemType: 'agent',
                                };
                                enqueueMirroredStreamRef({
                                    type: 'start',
                                    messageId: activeStream.messageId,
                                    context: ctx,
                                });
                                if (activeStream.text) {
                                    enqueueMirroredStreamRef({
                                        type: 'data',
                                        messageId: activeStream.messageId,
                                        chunk: { choices: [{ delta: { content: activeStream.text } }] },
                                        context: ctx,
                                    });
                                }
                            }
                        }
                    }
                });
                return switchQueue;
            });
            if (!useCoreNativeStream && typeof chatAPI?.onBlueprintEmbedStreamEvent === 'function' && messageRenderer) {
                /** terminal 未能收尾时（流中刷新竞态 / 初始化状态丢失），活跃流状态残留会把气泡
                 * 永久锁在流式态（syncHistoryFromFile 的活跃流保护反而固化它）。
                 * 延迟验证仍处流式/思考态则主动 discard；终稿落盘的刷新会恢复完整消息。 */
                const sweepZombieStreamBubble = (messageId, epoch) => {
                    if (!messageId || typeof document === 'undefined') return;
                    clearSweepTimer(messageId);
                    const timer = setTimeout(() => {
                        sweepTimers.delete(messageId);
                        if (epoch !== activeTopicEpoch) return;
                        if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
                        const bubble = document.querySelector(`.message-item[data-message-id="${messageId}"]`);
                        if (!bubble) return;
                        if (!bubble.classList.contains('streaming') && !bubble.classList.contains('thinking')) return;
                        try { messageRenderer.discardStreamingMessage?.(messageId); } catch { /* ignore */ }
                        // discard 只清运行态不移除 DOM：主动摘除僵尸气泡，并兜底同步一次历史确保终稿呈现
                        try { bubble.remove(); } catch { /* ignore */ }
                        const selected = refs?.currentSelectedItem?.get?.();
                        const curTopic = refs?.currentTopicId?.get?.();
                        if (selected?.id && curTopic) {
                            void chatManager?.syncHistoryFromFile?.(selected.id, 'agent', curTopic);
                        }
                    }, 1500);
                    timer?.unref?.();
                    sweepTimers.set(messageId, timer);
                };
                const handleMirroredStream = async (payload = {}, epoch = activeTopicEpoch) => {
                    if (epoch !== activeTopicEpoch || isSwitchingTopic) return;
                    const messageId = String(payload?.messageId || '').trim();
                    if (!messageId) return;
                    if (nativeOwnedIds.has(messageId)) return;
                    const ctx = payload?.context || {};
                    const selected = refs?.currentSelectedItem?.get?.();
                    const curTopic = refs?.currentTopicId?.get?.();
                    if (!selected?.id || !curTopic || ctx.agentId !== selected.id || ctx.topicId !== curTopic) return;
                    if (desiredScopeKey && desiredScopeKey !== `${selected.id}::${curTopic}`) return;
                    const contextObj = {
                        agentId: ctx.agentId || selected.id,
                        agentName: ctx.agentName || selected.name || selected.id,
                        topicId: ctx.topicId || curTopic,
                        itemType: 'agent',
                        avatarUrl: ctx.avatarUrl !== undefined ? ctx.avatarUrl : selected.avatarUrl,
                        avatarColor: ctx.avatarColor !== undefined ? ctx.avatarColor : selected.config?.avatarCalculatedColor,
                    };
                    if (payload.type === 'start') {
                        if (mirroredIds.has(messageId)) return;
                        // 若当前嵌入视图自己已通过原生 vcp-stream-event 渲染该 messageId，跳过镜像避免双流打架
                        const existingBubble = typeof document !== 'undefined' && typeof document.querySelector === 'function'
                            ? document.querySelector(`.message-item[data-message-id="${messageId}"]`)
                            : null;
                        if (existingBubble && (existingBubble.classList.contains('streaming') || existingBubble.classList.contains('thinking'))) {
                            nativeOwnedIds.add(messageId);
                            return;
                        }
                        clearSweepTimer(messageId);
                        mirroredIds.add(messageId);
                        const placeholder = {
                            id: messageId,
                            role: 'assistant',
                            name: contextObj.agentName,
                            agentId: contextObj.agentId,
                            avatarUrl: contextObj.avatarUrl,
                            avatarColor: contextObj.avatarColor,
                            content: '',
                            timestamp: Date.now(),
                            isThinking: true,
                            context: contextObj,
                        };
                        const el = await messageRenderer.renderMessage?.(placeholder, false, true);
                        if (epoch !== activeTopicEpoch) return;
                        await messageRenderer.startStreamingMessage?.(placeholder, el);
                        window.updateSendButtonState?.();
                        return;
                    }
                    if (payload.type === 'data' && payload.chunk) {
                        if (!mirroredIds.has(messageId)) {
                            await handleMirroredStream({ type: 'start', messageId, context: contextObj }, epoch);
                            if (epoch !== activeTopicEpoch || nativeOwnedIds.has(messageId)) return;
                        }
                        messageRenderer.appendStreamChunk?.(messageId, payload.chunk, contextObj);
                        return;
                    }
                    if (payload.type === 'end' || payload.type === 'error') {
                        if (!mirroredIds.has(messageId)) return;
                        const finishReason = payload.type === 'error' ? 'error' : (payload.aborted ? 'aborted' : (payload.finishReason || 'completed'));
                        try {
                            await messageRenderer.projectStreamTerminal?.(messageId, finishReason, contextObj);
                        } catch (error) {
                            console.warn('[BlueprintEmbed] projectStreamTerminal failed:', error?.message || error);
                        }
                        try {
                            if (typeof messageRenderer.finalizeStreamingMessage === 'function') {
                                await messageRenderer.finalizeStreamingMessage(messageId, finishReason);
                            } else {
                                messageRenderer.discardStreamingMessage?.(messageId);
                            }
                        } catch { /* ignore */ }
                        if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
                            const bubble = document.querySelector(`.message-item[data-message-id="${messageId}"]`);
                            if (bubble) {
                                bubble.classList.remove('streaming', 'thinking', 'is-streaming', 'is-thinking');
                            }
                        }
                        mirroredIds.delete(messageId);
                        window.updateSendButtonState?.();
                        sweepZombieStreamBubble(messageId, epoch);
                    }
                };
                // 按 messageId 串行化处理，避免 start 的异步渲染未完成时 data/end 抢跑造成竞态
                const enqueueMirroredStream = (payload = {}) => {
                    const messageId = String(payload?.messageId || '').trim();
                    if (!messageId) return;
                    const epoch = activeTopicEpoch;
                    const prev = streamQueues.get(messageId) || Promise.resolve();
                    const next = prev
                        .then(() => handleMirroredStream(payload, epoch))
                        .catch((error) => {
                            console.warn('[BlueprintEmbed] mirrored stream failed:', error?.message || error);
                        });
                    const settled = next.finally(() => {
                        if (streamQueues.get(messageId) === settled) {
                            streamQueues.delete(messageId);
                        }
                    });
                    streamQueues.set(messageId, settled);
                };
                enqueueMirroredStreamRef = enqueueMirroredStream;
                chatAPI.onBlueprintEmbedStreamEvent((payload) => { enqueueMirroredStream(payload); });
            }
            chatAPI.onBlueprintEmbedInsertText?.(({ text } = {}) => {
                if (typeof text !== 'string' || !text) return;
                const input = document.getElementById('messageInput');
                if (!input) return;
                const cur = input.value || '';
                const needsSpace = cur.length > 0 && !/\s$/.test(cur) && !/^\s/.test(text);
                input.value = `${cur}${needsSpace ? ' ' : ''}${text}`;
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.focus();
            });
            chatAPI.blueprintEmbedReady?.().catch?.(() => {});
        }
        return;
    }
    if (!chatAPI?.blueprintOpen) return;
    const openWindow = () => chatAPI.blueprintOpen();
    const register = () => window.nextUiApps.register({
        id: 'blueprint',
        title: '蓝图工作台',
        kind: 'internal',
        launchpadIcon: 'blueprint',
        iconSvg: ICON,
        openWindow,
        mount(container, app) {
            openWindow();
            // 等登记表记录后再关闭标签页，避免留在主窗口标签栏里。
            setTimeout(() => app?.close?.(), 0);
            return () => {};
        },
    });
    if (window.nextUiApps?.register) register();
    else window.addEventListener('next-ui-apps-ready', register, { once: true });

    const markBlueprintTopicRead = async ({ agentId, topicId, topicEl = null } = {}) => {
        if (!agentId || !topicId || typeof chatAPI.blueprintMarkTopicRead !== 'function') return null;
        try {
            const res = await chatAPI.blueprintMarkTopicRead({ agentId, topicId });
            if (res?.success && (res.clearedUnread || res.seeded || topicEl?.__topicData?.unread)) {
                if (topicEl?.__topicData) {
                    topicEl.__topicData.unread = false;
                    delete topicEl.__topicData.unreadSource;
                }
                topicEl?.classList?.remove('has-unread-topic');
                topicEl?.querySelector?.('.topic-unread-indicator')?.remove?.();
                await itemListManager?.refreshUnreadCounts?.();
            }
            return res;
        } catch {
            return null;
        }
    };

    if (typeof document !== 'undefined' && !window.__blueprintTopicClickHookInstalled) {
        window.__blueprintTopicClickHookInstalled = true;
        document.addEventListener('click', (event) => {
            const topicEl = event.target?.closest?.('#topicList .topic-item[data-topic-id]');
            if (!topicEl) return;
            if (topicEl.dataset.itemType && topicEl.dataset.itemType !== 'agent') return;
            const topicId = topicEl.dataset.topicId;
            const agentId = topicEl.dataset.itemId || refs?.currentSelectedItem?.get?.()?.id;
            const title = topicEl.__topicData?.name || topicEl.querySelector('.topic-title-display')?.textContent || '';
            const isBlueprint = topicEl.__topicData?.creatorSource === 'feature:Blueprint'
                || /^\[蓝图[:：]/.test(String(title).trim());
            const looksUnread = topicEl.__topicData?.unread === true
                || topicEl.classList.contains('has-unread-topic')
                || Boolean(topicEl.querySelector('.topic-unread-indicator, .unread-badge'));
            if (isBlueprint && looksUnread && agentId && topicId) {
                void markBlueprintTopicRead({ agentId, topicId, topicEl });
            }
        });
    }

    // 主窗口桥接（S1.2e）：代主进程蓝图模块调用既有 chatAPI.topicAdmission* / interruptVcpRequest，无需修改 main.js。
    if (!window.__blueprintMainBridgeInstalled
        && typeof chatAPI.onBlueprintMainBridgeCommand === 'function'
        && typeof chatAPI.blueprintMainBridgeReply === 'function') {
        window.__blueprintMainBridgeInstalled = true;
        chatAPI.onBlueprintMainBridgeCommand(async ({ requestId, action, payload } = {}) => {
            if (!requestId) return;
            try {
                let data;
                if (action === 'admission-submit') {
                    if (typeof chatAPI.topicAdmissionSubmit !== 'function') throw new Error('topicAdmissionSubmit 不可用');
                    data = await chatAPI.topicAdmissionSubmit(payload);
                } else if (action === 'admission-resume') {
                    if (typeof chatAPI.topicAdmissionResume !== 'function') throw new Error('topicAdmissionResume 不可用');
                    data = await chatAPI.topicAdmissionResume(payload);
                } else if (action === 'admission-cancel-pending') {
                    if (typeof chatAPI.topicAdmissionCancelPending !== 'function') throw new Error('topicAdmissionCancelPending 不可用');
                    data = await chatAPI.topicAdmissionCancelPending(payload);
                } else if (action === 'interrupt-vcp-request') {
                    if (typeof chatAPI.interruptVcpRequest !== 'function') throw new Error('interruptVcpRequest 不可用');
                    data = await chatAPI.interruptVcpRequest(payload);
                } else if (action === 'open-topic') {
                    const { agentId, topicId } = payload || {};
                    if (!agentId || !topicId) throw new Error('缺少 agentId 或 topicId');
                    await markBlueprintTopicRead({ agentId, topicId });
                    if (refs?.currentSelectedItem?.get?.()?.id !== agentId) {
                        const item = itemListManager?.findItemById?.(agentId, 'agent');
                        if (!item) throw new Error(`主窗口未找到 Agent: ${agentId}`);
                        await chatManager?.selectItem?.(item.id, 'agent', item.name, item.avatarUrl, item.config || item);
                    }
                    if (refs?.currentTopicId?.get?.() !== topicId) {
                        await chatManager?.selectTopic?.(topicId);
                    }
                    await itemListManager?.refreshUnreadCounts?.();
                    data = { opened: true, agentId, topicId };
                } else if (action === 'flowlock-status') {
                    const agentId = payload?.agentId;
                    const mgr = window.flowlockManager;
                    data = {
                        agentId: agentId || '',
                        locked: Boolean(agentId && mgr?.isAgentLocked?.(agentId)),
                        topicId: (agentId && mgr?.getLockedTopicId?.(agentId)) || null,
                    };
                } else if (action === 'flowlock-start') {
                    const mgr = window.flowlockManager;
                    const agentId = payload?.agentId;
                    const topicId = payload?.topicId;
                    if (!mgr?.start || !agentId || !topicId) {
                        data = { started: false, message: '主窗口 flowlockManager 未就绪', locked: false, topicId: null };
                    } else {
                        const alreadySame = mgr.isAgentLocked?.(agentId) && mgr.getLockedTopicId?.(agentId) === topicId;
                        if (alreadySame) {
                            data = { started: true, alreadyActive: true, locked: true, topicId };
                        } else {
                            const res = await mgr.start(agentId, topicId, {
                                startImmediately: Boolean(payload?.startImmediately),
                                delaySeconds: Number(payload?.heartbeatSeconds) || 10,
                                prompt: typeof payload?.prompt === 'string' && payload.prompt.trim() ? payload.prompt.trim() : null,
                                idleOnly: Boolean(payload?.idleOnly),
                            });
                            data = {
                                started: Boolean(res?.success),
                                message: res?.message || '',
                                locked: Boolean(mgr.isAgentLocked?.(agentId)),
                                topicId: mgr.getLockedTopicId?.(agentId) || null,
                            };
                        }
                    }
                } else if (action === 'flowlock-recover') {
                    await window.flowlockManager?.recoverPendingRequests?.();
                    data = { recovered: true };
                } else if (action === 'flowlock-stop') {
                    const agentId = payload?.agentId;
                    const topicId = payload?.topicId || '';
                    const lockedTopicId = agentId
                        ? (window.flowlockManager?.getLockedTopicId?.(agentId) || null)
                        : null;
                    // N13：仅当该 Agent 的心流锁确实锁在目标话题上时才停止，避免误停其他话题的心流会话。
                    if (agentId && lockedTopicId && (!topicId || lockedTopicId === topicId)) {
                        await window.flowlockManager.stop(agentId);
                        data = { stopped: true, agentId };
                    } else {
                        data = { stopped: false, agentId: agentId || '', lockedTopicId };
                    }
                } else {
                    throw new Error(`未知蓝图主窗口桥接动作: ${action}`);
                }
                await chatAPI.blueprintMainBridgeReply(requestId, { ok: true, data });
            } catch (error) {
                await chatAPI.blueprintMainBridgeReply(requestId, {
                    ok: false,
                    error: error?.message || String(error),
                });
            }
        });
        chatAPI.blueprintMainBridgeReady?.().catch?.(() => {});
    }
}
