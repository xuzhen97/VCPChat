'use strict';

// M2 轮前 Selector 动态阶段路由器（CC BY-NC-SA 4.0 原创实现）：
// - 0 个 tactic：不激活
// - 1 个 tactic：直接激活唯一阶段
// - >=2 个 tactic：发起一次轻量、无工具、短超时的影子分类请求，选择最契合当前轮次的阶段
// - 任意异常/超时均优雅降级保持原阶段（或默认第一个阶段），绝不阻塞主对话

function buildSelectorPrompt({ tactics, recentMessages = [], incomingMessage = '', currentTacticId = '' }) {
    const optionLines = tactics.map((t, idx) => {
        const curMark = t.id === currentTacticId ? '（上一轮阶段）' : '';
        const handback = t.handback ? `；回退条件：${t.handback}` : '';
        return `${idx + 1}. [${t.id}] ${t.title}${curMark}：${t.cue || t.title}${handback}`;
    });
    const recentLines = recentMessages
        .slice(-4)
        .map((m) => {
            const role = m.role === 'assistant' ? '助手' : '用户';
            const text = String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 220);
            return text ? `- ${role}：${text}` : '';
        })
        .filter(Boolean);

    return [
        '你是阶段路由器。请根据近期对话与本轮新指令，从下列候选阶段中选出**最适合当前这一轮**的 1 个阶段。',
        '只输出对应的数字编号（例如 `1`）或方括号里的阶段 ID，不要输出任何多余解释。',
        '',
        '候选阶段：',
        ...optionLines,
        ...(recentLines.length > 0 ? ['', '近期对话摘录：', ...recentLines] : []),
        ...(incomingMessage ? ['', `本轮新指令：${String(incomingMessage).replace(/\s+/g, ' ').trim().slice(0, 400)}`] : []),
    ].join('\n');
}

function parseSelectorChoice(rawOutput, tactics) {
    const text = String(rawOutput || '').trim();
    if (!text || !Array.isArray(tactics) || tactics.length === 0) return null;
    for (const t of tactics) {
        if (text.includes(t.id)) return t.id;
    }
    const numMatch = text.match(/\b(\d+)\b/);
    if (numMatch) {
        const idx = Number.parseInt(numMatch[1], 10) - 1;
        if (idx >= 0 && idx < tactics.length) return tactics[idx].id;
    }
    return null;
}

async function selectTacticForTurn({
    tactics = [],
    currentTacticId = '',
    recentMessages = [],
    incomingMessage = '',
    model = '',
    transport = null,
    timeoutMs = 12000,
} = {}) {
    if (!Array.isArray(tactics) || tactics.length === 0) {
        return { tacticId: '', changed: false, reason: 'none' };
    }
    if (tactics.length === 1) {
        const onlyId = tactics[0].id;
        return { tacticId: onlyId, changed: onlyId !== currentTacticId, reason: 'single' };
    }

    const fallbackId = tactics.some((t) => t.id === currentTacticId) ? currentTacticId : tactics[0].id;
    if (!transport || typeof transport.send !== 'function') {
        return { tacticId: fallbackId, changed: fallbackId !== currentTacticId, reason: 'no-transport' };
    }

    const prompt = buildSelectorPrompt({ tactics, recentMessages, incomingMessage, currentTacticId });
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    try {
        const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => {
                try { controller?.abort(); } catch {}
                reject(new Error(`selector timeout (${timeoutMs}ms)`));
            }, Math.max(500, Number(timeoutMs) || 12000));
            if (typeof timer?.unref === 'function') timer.unref();
        });
        const sendPromise = Promise.resolve(transport.send({
            messages: [{ role: 'user', content: prompt }],
            model: model || undefined,
            stream: false,
            tools: [],
            signal: controller?.signal,
        }));
        const res = await Promise.race([sendPromise, timeoutPromise]);
        const rawText = typeof res === 'string'
            ? res
            : (res?.content || res?.text || res?.choices?.[0]?.message?.content || '');
        const chosen = parseSelectorChoice(rawText, tactics);
        if (chosen) {
            return { tacticId: chosen, changed: chosen !== currentTacticId, reason: 'selected' };
        }
        return { tacticId: fallbackId, changed: fallbackId !== currentTacticId, reason: 'unparsed-fallback' };
    } catch {
        return { tacticId: fallbackId, changed: fallbackId !== currentTacticId, reason: 'error-fallback' };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

module.exports = {
    buildSelectorPrompt,
    parseSelectorChoice,
    selectTacticForTurn,
};
