import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

// The tracked browser entry is the source of truth. Exercise isolated UI logic,
// without loading Harness, mounting React or contacting any account service.
const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
function helper(name) {
    const start = bundle.indexOf(`function ${name}(`);
    assert.notEqual(start, -1);
    const source = bundle.slice(start, bundle.indexOf('\n}', start) + 2);
    return runInNewContext(`(${source})`, {}, { timeout: 1000 });
}

test('settings help prefers below and stays in bounds on narrow screens', () => {
    const place = helper('badgePosition');
    const viewport = { width: 375, height: 667 };
    const panel = { width: 280, height: 96 };
    const anchor = { left: 160, top: 300, bottom: 324, width: 24 };
    const help = place(anchor, panel, viewport, 6, 12, true);
    assert.equal(help.top, 330);
    assert.equal(help.left, 32);
    const edge = place({ ...anchor, left: 345, top: 610, bottom: 634 }, panel, viewport, 6, 12, true);
    assert.equal(edge.left + panel.width, 363);
    assert.equal(edge.top, 508);
    const composer = place({ ...anchor, left: 0 }, panel, viewport, 8, 12);
    assert.equal(composer.top, 196);
    assert.equal(composer.left, 12);
});

test('heatmap moves a week horizontally and a day vertically without leaving the data', () => {
    const next = helper('nextHeatmapDay');
    assert.equal(next(5, 'ArrowRight', 20), 12);
    assert.equal(next(5, 'ArrowLeft', 20), 0);
    assert.equal(next(5, 'ArrowDown', 20), 6);
    assert.equal(next(5, 'ArrowUp', 20), 4);
    assert.equal(next(15, 'ArrowRight', 20), 19);
    assert.equal(next(5, 'Home', 20), 0);
    assert.equal(next(5, 'End', 20), 19);
    assert.equal(next(5, 'Tab', 20), undefined);
    assert.equal(next(0, 'End', 0), undefined);
});

test('subscription UI avoids private host DOM, package imports and fixed colors', () => {
    assert.doesNotMatch(bundle, /data-composer-stats|document\.head\.appendChild|require\(["']@deepseek-ai\/dsh-client-/);
    assert.doesNotMatch(bundle, /(?:[:,"']\s*#[a-f\d]{3,8}\b|\brgba?\(|--dsw-alias-fill-tertiary)/i);
});

function keyEvent(key, target, flags = {}) {
    return {
        key, target, ...flags,
        stopPropagation() { this.stopped = true; },
        preventDefault() { this.defaultPrevented = true; },
    };
}

test('only open dialogs own Tab and Escape, preserving native traversal and cancel', () => {
    const keys = helper('subscriptionKeyScope')();
    assert.equal(Object.keys(keys(false)).length, 0);
    const dialog = keys(true);
    assert.equal(dialog.role, 'dialog');
    assert.equal(dialog['aria-modal'], true);
    for (const key of ['Tab', 'Escape']) {
        const event = keyEvent(key, {});
        dialog.onKeyDown(event);
        assert.equal(event.stopped, true);
        assert.ok(!event.defaultPrevented);
    }
    assert.equal([...bundle.matchAll(/\("dialog", \{\s*\.\.\.subscriptionKeys\(/g)].length, 6);
});

test('a search consumes Escape before its editor, without discarding a draft on repeat or IME', () => {
    const keys = helper('subscriptionKeyScope')();
    let filter = 'example', cancelled = false;
    const target = {};
    const editor = keys(true, () => { cancelled = true; });
    assert.equal(editor.role, undefined);
    function press(flags) {
        const event = keyEvent('Escape', target, flags);
        if (filter) keys(true, () => { filter = ''; }).onKeyDown(event);
        if (!event.stopped) editor.onKeyDown(event);
        assert.equal(event.defaultPrevented, true);
    }
    editor.onCompositionStart({ target });
    press();
    editor.onCompositionEnd({ target });
    press(); // late closing keydown
    press({ nativeEvent: { isComposing: true } });
    press({ nativeEvent: { keyCode: 229 } });
    assert.equal(filter, 'example');
    press();
    assert.equal(filter, '');
    press({ repeat: true });
    assert.equal(cancelled, false);
    press();
    assert.equal(cancelled, true);
    assert.match(bundle, /subscriptionKeys\(!!search, \(\) => changeSearch\(''\)\)/);
    assert.match(bundle, /function changeSearch\(value\)\s*\{\s*setSearch\(value\);\s*setPage\(0\);/);
});

test('proxy checks are draft-scoped, and saving blocks repeated submissions and tests', () => {
    const guard = helper('proxyRequestGuard')();
    const previous = guard.beginTest();
    assert.equal(previous(), true);
    guard.invalidate();
    assert.equal(previous(), false);
    const current = guard.beginTest();
    assert.equal(guard.beginSave(), true);
    assert.equal(guard.saving, true);
    assert.equal(current(), false);
    assert.equal(guard.beginSave(), false);
    assert.equal(guard.beginTest(), undefined);
    guard.endSave();
    assert.equal(guard.saving, false);
    assert.equal(guard.beginTest()(), true);
    assert.equal(current(), false);
    assert.match(bundle, /\("fieldset", \{\s*disabled: proxySaving,/);
    assert.match(bundle, /!proxyOpen && proxyMessage\?\.tone === "success"/);
    assert.match(bundle, /value: proxyPassword,\s*disabled: proxyClearPassword,/);
    assert.match(bundle, /checked: proxyClearPassword,\s*disabled: proxyPassword !== "",/);
});
