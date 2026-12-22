const TAG_META = Object.freeze({
    PUBLISH_ARTIFACT: { label: '登记制品', tone: 'artifact' },
    SEND_NOTE: { label: '发送纸条', tone: 'note' },
    REPLY_NOTE: { label: '纸条回执', tone: 'reply' },
    ASK_USER: { label: '发起提问', tone: 'ask' },
    PROPOSE_NODES: { label: '分工方案', tone: 'plan' },
    SUBMIT_COMPLETION: { label: '提交验收', tone: 'done' },
});

const TAG_BLOCK_RE = /(?:<p>\s*)?(?:<<<|&lt;&lt;&lt;)\[BLUEPRINT_(PUBLISH_ARTIFACT|SEND_NOTE|REPLY_NOTE|ASK_USER|PROPOSE_NODES|SUBMIT_COMPLETION)(?::[^\]]*)?\](?:>>>|&gt;&gt;&gt;)([\s\S]*?)(?:<<<|&lt;&lt;&lt;)\[END_BLUEPRINT_\1\](?:>>>|&gt;&gt;&gt;)(?:\s*<\/p>)?/g;
const PROTECTED_HTML_RE = /(<pre\b[\s\S]*?<\/pre>|<code\b[\s\S]*?<\/code>|<details\b[^>]*class="[^"]*\bbp-tag-card\b[\s\S]*?<\/details>)/gi;

function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function decodeBasicEntities(text) {
    return String(text ?? '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/?p[^>]*>/gi, '\n')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .trim();
}

function parseTagPayload(rawInner) {
    const cleaned = decodeBasicEntities(rawInner);
    if (!cleaned) return { parsed: null, raw: '' };
    try {
        const parsed = JSON.parse(cleaned);
        return { parsed: parsed && typeof parsed === 'object' ? parsed : null, raw: cleaned };
    } catch {
        return { parsed: null, raw: cleaned };
    }
}

export function formatBlueprintTagSummary(tagType, parsed, raw) {
    if (!parsed) {
        const snippet = String(raw || '').replace(/\s+/g, ' ').trim();
        return snippet.length > 90 ? `${snippet.slice(0, 90)}…` : (snippet || '结构化指令');
    }
    switch (tagType) {
        case 'REPLY_NOTE': {
            const id = parsed.noteId ? `[${parsed.noteId}] ` : '';
            const reply = String(parsed.reply || '').replace(/\s+/g, ' ').trim();
            const text = `${id}${reply}`;
            return text.length > 100 ? `${text.slice(0, 100)}…` : (text || '已附带回执');
        }
        case 'SEND_NOTE': {
            const to = parsed.toNodeId ? `→ ${parsed.toNodeId}：` : '';
            const content = String(parsed.content || '').replace(/\s+/g, ' ').trim();
            const text = `${to}${content}`;
            return text.length > 100 ? `${text.slice(0, 100)}…` : (text || '节点纸条');
        }
        case 'PUBLISH_ARTIFACT': {
            const parts = [parsed.name || parsed.id, parsed.kind ? `(${parsed.kind})` : '', parsed.path || '']
                .filter(Boolean);
            return parts.join(' ') || '制品登记';
        }
        case 'ASK_USER': {
            const text = [parsed.title, parsed.question].filter(Boolean).join('：').replace(/\s+/g, ' ').trim();
            return text.length > 100 ? `${text.slice(0, 100)}…` : (text || '待确认事项');
        }
        case 'PROPOSE_NODES': {
            const count = Array.isArray(parsed.nodes) ? parsed.nodes.length : 0;
            const title = parsed.title || '节点拆分建议';
            return count > 0 ? `${title}（${count} 个节点）` : title;
        }
        case 'SUBMIT_COMPLETION': {
            const text = [parsed.title, parsed.summary].filter(Boolean).join('：').replace(/\s+/g, ' ').trim();
            return text.length > 100 ? `${text.slice(0, 100)}…` : (text || '准备结项验收');
        }
        default:
            return '蓝图指令';
    }
}

function buildTagCardHtml(tagType, rawInner) {
    const meta = TAG_META[tagType] || { label: tagType, tone: 'default' };
    const { parsed, raw } = parseTagPayload(rawInner);
    const summary = formatBlueprintTagSummary(tagType, parsed, raw);
    const pretty = parsed ? JSON.stringify(parsed, null, 2) : raw;
    return `<details class="bp-tag-card" data-bp-tag="${escapeHtml(tagType)}" data-bp-tone="${escapeHtml(meta.tone)}">`
        + `<summary class="bp-tag-card-summary">`
        + `<span class="bp-tag-badge">${escapeHtml(meta.label)}</span>`
        + `<span class="bp-tag-preview">${escapeHtml(summary)}</span>`
        + `</summary>`
        + `<pre class="bp-tag-card-json"><code>${escapeHtml(pretty)}</code></pre>`
        + `</details>`;
}

export function transformBlueprintTagHtml(html) {
    if (typeof html !== 'string' || !html.includes('BLUEPRINT_')) return { changed: false, html };
    const segments = html.split(PROTECTED_HTML_RE);
    let changed = false;
    const out = segments.map((segment, index) => {
        if (index % 2 === 1) return segment;
        if (!segment.includes('BLUEPRINT_')) return segment;
        const replaced = segment.replace(TAG_BLOCK_RE, (_full, tagType, inner) => {
            changed = true;
            return buildTagCardHtml(tagType, inner);
        });
        return replaced;
    });
    return changed ? { changed: true, html: out.join('') } : { changed: false, html };
}

export function decorateBlueprintMessageElement(messageEl) {
    if (!messageEl || messageEl.classList?.contains('streaming') || messageEl.classList?.contains('thinking')) {
        return false;
    }
    const mdContent = messageEl.querySelector?.('.md-content');
    if (!mdContent) return false;
    const text = mdContent.textContent || '';
    if (!text.includes('BLUEPRINT_')) return false;
    const { changed, html } = transformBlueprintTagHtml(mdContent.innerHTML);
    if (!changed) return false;
    mdContent.innerHTML = html;
    return true;
}

const STYLE_TEXT = `
.bp-tag-card {
    margin: 8px 0;
    border: 1px solid rgba(148, 163, 184, 0.28);
    border-radius: 10px;
    background: rgba(15, 23, 42, 0.28);
    overflow: hidden;
    font-size: 13px;
}
body.light-theme .bp-tag-card,
body[data-vcp-theme="light"] .bp-tag-card {
    background: rgba(241, 245, 249, 0.85);
    border-color: rgba(100, 116, 139, 0.24);
}
.bp-tag-card-summary {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 11px;
    cursor: pointer;
    user-select: none;
    list-style: none;
}
.bp-tag-card-summary::-webkit-details-marker {
    display: none;
}
.bp-tag-badge {
    flex: 0 0 auto;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.02em;
    background: rgba(56, 189, 248, 0.16);
    color: #7dd3fc;
    border: 1px solid rgba(56, 189, 248, 0.32);
}
body.light-theme .bp-tag-badge,
body[data-vcp-theme="light"] .bp-tag-badge {
    background: rgba(2, 132, 199, 0.1);
    color: #0369a1;
    border-color: rgba(2, 132, 199, 0.26);
}
.bp-tag-card[data-bp-tone="done"] .bp-tag-badge {
    background: rgba(34, 197, 94, 0.16);
    color: #86efac;
    border-color: rgba(34, 197, 94, 0.32);
}
.bp-tag-card[data-bp-tone="ask"] .bp-tag-badge {
    background: rgba(245, 158, 11, 0.16);
    color: #fcd34d;
    border-color: rgba(245, 158, 11, 0.32);
}
.bp-tag-preview {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    opacity: 0.88;
}
.bp-tag-card-json {
    margin: 0;
    padding: 8px 12px 10px;
    border-top: 1px solid rgba(148, 163, 184, 0.18);
    font-size: 12px;
    line-height: 1.45;
    overflow-x: auto;
    background: rgba(0, 0, 0, 0.16);
}
body.light-theme .bp-tag-card-json,
body[data-vcp-theme="light"] .bp-tag-card-json {
    background: rgba(255, 255, 255, 0.65);
}
`;

function ensureStyles(documentRef) {
    if (!documentRef?.head || documentRef.getElementById?.('bp-tag-card-css')) return;
    if (typeof documentRef.createElement !== 'function') return;
    const style = documentRef.createElement('style');
    style.id = 'bp-tag-card-css';
    style.textContent = STYLE_TEXT;
    documentRef.head.appendChild(style);
}

export function installBlueprintTagRenderer({ documentRef = typeof document !== 'undefined' ? document : null } = {}) {
    if (!documentRef || documentRef.__bpTagRendererInstalled) return () => {};
    documentRef.__bpTagRendererInstalled = true;
    ensureStyles(documentRef);

    const pendingMessages = new Set();
    let scheduled = false;

    const flush = () => {
        scheduled = false;
        const batch = [...pendingMessages];
        pendingMessages.clear();
        for (const el of batch) {
            if (el?.isConnected) decorateBlueprintMessageElement(el);
        }
    };

    const scheduleMessage = (el) => {
        if (!el) return;
        pendingMessages.add(el);
        if (scheduled) return;
        scheduled = true;
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flush);
        else setTimeout(flush, 0);
    };

    const scanContainer = (root) => {
        if (!root?.querySelectorAll) return;
        for (const msg of root.querySelectorAll('.message-item')) {
            scheduleMessage(msg);
        }
    };

    const ObserverCtor = documentRef.defaultView?.MutationObserver || globalThis.MutationObserver;
    if (typeof ObserverCtor !== 'function') {
        scanContainer(documentRef.getElementById?.('chatMessages') || documentRef.body);
        return () => {};
    }

    const observer = new ObserverCtor((mutations) => {
        for (const mutation of mutations) {
            if (mutation.type === 'attributes') {
                const msg = mutation.target?.closest?.('.message-item');
                if (msg) scheduleMessage(msg);
                continue;
            }
            const ownerMsg = mutation.target?.closest?.('.message-item');
            if (ownerMsg) {
                scheduleMessage(ownerMsg);
                continue;
            }
            for (const node of mutation.addedNodes || []) {
                if (node?.nodeType !== 1) continue;
                if (node.classList?.contains('message-item')) {
                    scheduleMessage(node);
                } else {
                    const nestedMsg = node.closest?.('.message-item');
                    if (nestedMsg) scheduleMessage(nestedMsg);
                    else scanContainer(node);
                }
            }
        }
    });

    const target = documentRef.getElementById?.('chatMessages') || documentRef.body;
    if (target) {
        observer.observe(target, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class'],
        });
        scanContainer(target);
    }

    return () => {
        observer.disconnect();
        pendingMessages.clear();
        delete documentRef.__bpTagRendererInstalled;
    };
}
