import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
    decorateBlueprintMessageElement,
    transformBlueprintTagHtml,
} from '../modules/blueprint/renderer/blueprintTagRenderer.js';

test('transformBlueprintTagHtml renders collapsed cards for escaped BLUEPRINT_* blocks', () => {
    const html = '<p>已完成核对。</p>'
        + '<p>&lt;&lt;&lt;[BLUEPRINT_REPLY_NOTE]&gt;&gt;&gt;<br>'
        + '{&quot;noteId&quot;:&quot;note_1797919695149_5ec595&quot;,&quot;reply&quot;:&quot;优先按 manifest 锚点契约对齐&quot;}<br>'
        + '&lt;&lt;&lt;[END_BLUEPRINT_REPLY_NOTE]&gt;&gt;&gt;</p>';

    const res = transformBlueprintTagHtml(html);
    assert.equal(res.changed, true);
    assert.match(res.html, /class="bp-tag-card"/);
    assert.match(res.html, /data-bp-tag="REPLY_NOTE"/);
    assert.match(res.html, /纸条回执/);
    assert.match(res.html, /note_1797919695149_5ec595/);
    assert.match(res.html, /优先按 manifest 锚点契约对齐/);
    assert.equal(res.html.includes('&lt;&lt;&lt;[BLUEPRINT_REPLY_NOTE]'), false);
});

test('transformBlueprintTagHtml preserves code/pre examples untouched', () => {
    const html = '<pre><code>&lt;&lt;&lt;[BLUEPRINT_SEND_NOTE]&gt;&gt;&gt;{"toNodeId":"N1","content":"hi"}&lt;&lt;&lt;[END_BLUEPRINT_SEND_NOTE]&gt;&gt;&gt;</code></pre>';
    const res = transformBlueprintTagHtml(html);
    assert.equal(res.changed, false);
    assert.equal(res.html, html);
});

test('decorateBlueprintMessageElement skips streaming messages until finalized', () => {
    const dom = new JSDOM(`
        <div id="chatMessages">
            <div class="message-item assistant streaming">
                <div class="md-content"><p>&lt;&lt;&lt;[BLUEPRINT_SUBMIT_COMPLETION]&gt;&gt;&gt;{"title":"验收","summary":"全部完成"}&lt;&lt;&lt;[END_BLUEPRINT_SUBMIT_COMPLETION]&gt;&gt;&gt;</p></div>
            </div>
        </div>
    `);
    const msg = dom.window.document.querySelector('.message-item');
    assert.equal(decorateBlueprintMessageElement(msg), false);

    msg.classList.remove('streaming');
    assert.equal(decorateBlueprintMessageElement(msg), true);
    assert.ok(msg.querySelector('.bp-tag-card[data-bp-tag="SUBMIT_COMPLETION"]'));
    dom.window.close();
});
