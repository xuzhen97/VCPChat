// 蓝图工作台在主窗口这一侧的入口（feature.json 的 renderer，由 modules/renderer/appFeatures.js 载入）。
// 通过 window.nextUiApps 登记到 VCPContributions.apps，供右栏“应用”显示。
// 点开时只打开蓝图工作台的独立窗口，不在主窗口内挂载界面。

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square">'
    + '<rect x="3" y="4" width="6" height="6"/><rect x="15" y="4" width="6" height="6"/><rect x="9" y="14" width="6" height="6"/>'
    + '<path d="M9 7h6M6 10v7h3M18 10v7h-3"/></svg>';

export function install(context = {}) {
    const chatAPI = context.chatAPI || window.chatAPI || null;
    const { refs, itemListManager, chatManager, messageRenderer } = context;
    const isEmbed = typeof window !== 'undefined'
        && new URLSearchParams(window.location?.search || '').get('embed') === 'blueprint';
    if (isEmbed) {
        if (typeof document !== 'undefined' && document.body) {
            document.body.dataset.embedMode = 'blueprint';
        }
        if (!window.__blueprintEmbedListenerInstalled && typeof chatAPI?.onBlueprintEmbedSwitchTopic === 'function') {
            window.__blueprintEmbedListenerInstalled = true;
            chatAPI.onBlueprintEmbedSwitchTopic(async ({ agentId, topicId, refresh = false } = {}) => {
                if (!agentId || !topicId) return;
                try {
                    if (refs?.currentSelectedItem?.get?.()?.id !== agentId) {
                        const item = itemListManager?.findItemById?.(agentId, 'agent');
                        if (!item) return;
                        await chatManager?.selectItem?.(item.id, 'agent', item.name, item.avatarUrl, item.config || item);
                    }
                    if (refs?.currentTopicId?.get?.() !== topicId) {
                        await chatManager?.selectTopic?.(topicId);
                    } else if (refresh) {
                        await chatManager?.syncHistoryFromFile?.(agentId, 'agent', topicId);
                    }
                } catch (error) {
                    console.warn('[BlueprintEmbed] switch topic failed:', error?.message || error);
                }
            });
            if (typeof chatAPI?.onBlueprintEmbedStreamEvent === 'function' && messageRenderer) {
                const mirroredIds = new Set();
                /** terminal 未能收尾时（流中刷新竞态 / 初始化状态丢失），活跃流状态残留会把气泡
                 * 永久锁在流式态（syncHistoryFromFile 的活跃流保护反而固化它）。
                 * 延迟验证仍处流式/思考态则主动 discard；终稿落盘的刷新会恢复完整消息。 */
                const sweepZombieStreamBubble = (messageId) => {
                    if (!messageId || typeof document === 'undefined') return;
                    setTimeout(() => {
                        const bubble = document.querySelector(`.message-item[data-message-id="${messageId}"]`);
                        if (!bubble) return;
                        if (!bubble.classList.contains('streaming') && !bubble.classList.contains('thinking')) return;
                        try { messageRenderer.discardStreamingMessage?.(messageId); } catch { /* ignore */ }
                        // discard 只清运行态不移除 DOM：主动摘除僵尸气泡，终稿落盘刷新会恢复完整消息
                        try { bubble.remove(); } catch { /* ignore */ }
                    }, 1500);
                };
                const handleMirroredStream = async (payload = {}) => {
                    const messageId = String(payload?.messageId || '').trim();
                    if (!messageId) return;
                    const ctx = payload?.context || {};
                    const selected = refs?.currentSelectedItem?.get?.();
                    const curTopic = refs?.currentTopicId?.get?.();
                    if (!selected?.id || !curTopic || ctx.agentId !== selected.id || ctx.topicId !== curTopic) return;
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
                        await messageRenderer.startStreamingMessage?.(placeholder, el);
                        window.updateSendButtonState?.();
                        return;
                    }
                    if (payload.type === 'data' && payload.chunk) {
                        if (!mirroredIds.has(messageId)) {
                            await handleMirroredStream({ type: 'start', messageId, context: contextObj });
                        }
                        messageRenderer.appendStreamChunk?.(messageId, payload.chunk, contextObj);
                        return;
                    }
                    if (payload.type === 'end' || payload.type === 'error') {
                        const finishReason = payload.type === 'error' ? 'error' : (payload.aborted ? 'aborted' : (payload.finishReason || 'completed'));
                        try {
                            await messageRenderer.projectStreamTerminal?.(messageId, finishReason, contextObj);
                        } catch (error) {
                            console.warn('[BlueprintEmbed] projectStreamTerminal failed:', error?.message || error);
                        }
                        mirroredIds.delete(messageId);
                        window.updateSendButtonState?.();
                        sweepZombieStreamBubble(messageId);
                    }
                };
                chatAPI.onBlueprintEmbedStreamEvent((payload) => { void handleMirroredStream(payload); });
            }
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
