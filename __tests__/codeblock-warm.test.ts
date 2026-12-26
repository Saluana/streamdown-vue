import { afterEach, expect, it } from 'bun:test';
import { createRenderer, h, nextTick, ref, type VNode } from 'vue';
import CodeBlock from '../src/components/CodeBlock';
import { clearRegisteredShikiLanguages, registerShikiLanguage } from '../src/shiki/registry';
import { __resetHighlighterForTests, useShikiHighlighter } from '../src/use-shiki-highlighter';

afterEach(() => {
    clearRegisteredShikiLanguages();
    __resetHighlighterForTests();
});

// Count real patchCodeHtml template writes without parsing markup in the host.
function mount(render: () => VNode) {
    const writes: string[] = [];
    const ownerDocument = {
        getSelection: () => null,
        createElement: () => ({
            content: { childNodes: [] },
            set innerHTML(value: string) { writes.push(value); },
        }),
    };
    const node = () => ({ ownerDocument, childNodes: [] });
    const renderer = createRenderer<ReturnType<typeof node>, ReturnType<typeof node>>({
        createElement: node, createText: node, createComment: node,
        insert() {}, remove() {}, patchProp() {}, setText() {}, setElementText() {},
        parentNode: () => null, nextSibling: () => null,
    });
    const app = renderer.createApp({ render });
    app.mount(node());
    return { writes, unmount: () => app.unmount() };
}

const grammar = (name: string) => [
    { name, scopeName: 'source.' + name, patterns: [], repository: {} },
];
const controls = { hideCopy: true, hideDownload: true };
const settle = async () => { await Bun.sleep(0); await nextTick(); };

it('patches warm appends once and preserves escaped previews on failure', async () => {
    registerShikiLanguage({ id: 'warm', loader: grammar('warm') });
    const highlighter = await useShikiHighlighter();
    const code = ref('first\nsecond');
    const numbers = ref(false);
    const theme = { light: 'github-light', dark: 'github-dark' };
    const view = mount(() => h(CodeBlock, {
        ...controls, code: code.value, language: 'warm', theme,
        showLineNumbers: numbers.value, selectable: !numbers.value,
    }));
    const original = highlighter.codeToHast;
    try {
        await settle();
        for (const append of ['1', '\nthird\nfourth']) {
            view.writes.length = 0;
            code.value += append;
            numbers.value = true;
            await settle();
            expect(view.writes).toHaveLength(1);
            expect(view.writes[0]).toContain('shiki-themes');
            expect(view.writes[0]).toContain('data-line-number');
            expect(view.writes[0]).toContain('select-none shiki');
        }
        highlighter.codeToHast = () => { throw Error('tokenization failed'); };
        code.value += '<img>';
        await nextTick();
        expect(view.writes.at(-1)).toContain('&lt;img&gt;');
        highlighter.codeToHast = original;
        code.value += 'retry';
        await settle();
        expect(view.writes.at(-1)).toContain('retry');
        expect(view.writes.at(-1)).not.toContain('<img>');
    } finally {
        highlighter.codeToHast = original;
        view.unmount();
    }
});

it('keeps slow loads and custom highlights from overwriting newer code', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let attempts = 0;
    registerShikiLanguage({ id: 'slow', lazy: true, loader: async () => {
        if (++attempts === 1) throw Error('offline');
        await gate;
        return grammar('slow');
    } });
    await useShikiHighlighter();
    const code = ref('start');
    const custom = ref(false);
    let finish!: (html: string) => void;
    const pending = new Promise<string>(resolve => { finish = resolve; });
    const highlight = () => pending;
    const view = mount(() => h(CodeBlock, {
        ...controls, code: code.value, language: 'slow',
        highlight: custom.value ? highlight : undefined,
    }));
    await settle();
    code.value += '<tag>';
    await settle();
    expect(attempts).toBe(2);
    expect(view.writes.at(-1)).toContain('&lt;tag&gt;');
    custom.value = true;
    code.value = 'replacement<&';
    await nextTick();
    code.value += 'new';
    await nextTick();
    expect(view.writes.at(-1)).toContain('replacement&lt;&amp;new');
    const count = view.writes.length;
    release();
    await settle();
    expect(view.writes).toHaveLength(count);
    view.unmount();
    finish('<pre><code>obsolete</code></pre>');
    await settle();
    expect(view.writes).toHaveLength(count);
});

it('invalidates the warm snapshot across replacements, themes, grammars and remounts', async () => {
    registerShikiLanguage({ id: 'warm', loader: grammar('warm') });
    await useShikiHighlighter();
    const code = ref('before');
    const language = ref('warm');
    const theme = ref('github-light');
    const render = () => h(CodeBlock, {
        ...controls, code: code.value, language: language.value, theme: theme.value,
    });
    const view = mount(render);
    await settle();
    code.value = '<after>';
    theme.value = 'github-dark';
    await nextTick();
    expect(view.writes.at(-1)).toContain('&lt;after&gt;');
    await settle();
    expect(view.writes.at(-1)).toContain('github-dark');
    language.value = 'missing-grammar';
    code.value += '<unsafe>';
    await settle();
    expect(view.writes.at(-1)).toContain('&lt;after&gt;&lt;unsafe&gt;');
    expect(view.writes.at(-1)).not.toContain('shiki');
    view.unmount();
    language.value = 'warm';
    const fresh = mount(render);
    await settle();
    expect(fresh.writes.at(-1)).toContain('github-dark');
    expect(fresh.writes.at(-1)).not.toContain('<unsafe>');
    fresh.unmount();
});
