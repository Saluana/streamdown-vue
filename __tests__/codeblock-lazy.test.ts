import { afterEach, expect, it, mock, spyOn } from 'bun:test';
import { createRenderer, h, nextTick, ref, type VNode } from 'vue';
import CodeBlock from '../src/components/CodeBlock';
import * as patch from '../src/components/patch-code-html';
import {
    registerShikiLanguage,
    unregisterShikiLanguage,
} from '../src/shiki/registry';
import {
    __resetHighlighterForTests,
    useShikiHighlighter,
} from '../src/use-shiki-highlighter';

// Only the body ref and mount/unmount hooks are needed to observe Vue's writes.
function mount(render: () => VNode) {
    const node = () => ({});
    const noop = () => {};
    const renderer = createRenderer({
        createElement: node,
        createText: node,
        createComment: node,
        insert: noop,
        remove: noop,
        patchProp: noop,
        setText: noop,
        setElementText: noop,
        parentNode: () => null,
        nextSibling: () => null,
    });
    const app = renderer.createApp({ render });
    app.mount(node());
    return app;
}

const props = { language: 'zzslow', hideCopy: true, hideDownload: true };
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(() => {
    mock.restore();
    unregisterShikiLanguage(props.language);
    __resetHighlighterForTests();
});

it('shares a stalled grammar and only tokenizes the latest live block', async () => {
    const gate = Promise.withResolvers<void>();
    const loader = mock(async () => {
        await gate.promise;
        return [
            {
                name: props.language,
                scopeName: 'source.zzslow',
                patterns: [],
                repository: {},
            },
        ];
    });
    registerShikiLanguage({ id: props.language, lazy: true, loader });
    const highlighter = await useShikiHighlighter();
    const tokenize = spyOn(highlighter, 'codeToHast');
    const writes = spyOn(patch, 'patchCodeHtml').mockImplementation(() => {});
    const code = ref('old');
    const theme = ref('github-light');
    const first = mount(() => h(CodeBlock, { ...props, code: 'abandoned' }));
    const second = mount(() =>
        h(CodeBlock, { ...props, code: code.value, theme: theme.value })
    );
    await settle();
    first.unmount();
    code.value = '<img>';
    theme.value = 'github-dark';
    await nextTick();
    code.value += '&';
    await nextTick();
    await settle();
    expect(writes.mock.calls.at(-1)?.[1]).toContain('&lt;img&gt;&amp;');
    expect(loader).toHaveBeenCalledTimes(1);
    gate.resolve();
    await settle();
    expect(tokenize).toHaveBeenCalledTimes(1);
    expect(tokenize.mock.calls[0]?.[0]).toBe('<img>&');
    expect(writes.mock.calls.at(-1)?.[1]).toContain('github-dark');
    second.unmount();
});

it('still accepts a slow custom prefix without overwriting a newer result', async () => {
    const writes = spyOn(patch, 'patchCodeHtml').mockImplementation(() => {});
    const jobs = Array.from({ length: 3 }, () =>
        Promise.withResolvers<string>()
    );
    let index = 0;
    const highlight = () => jobs[index++]!.promise;
    const code = ref('a\n');
    const app = mount(() =>
        h(CodeBlock, { ...props, code: code.value, highlight })
    );
    code.value += '<';
    await nextTick();
    code.value += '&';
    await nextTick();
    jobs[0]!.resolve('<pre><code><b>a</b>\n</code></pre>');
    await settle();
    expect(writes.mock.calls.at(-1)?.[1]).toContain(
        '<b>a</b>\n<span class="line">&lt;&amp;'
    );
    jobs[2]!.resolve('<pre><code>latest</code></pre>');
    await settle();
    jobs[1]!.resolve('<pre><code>stale</code></pre>');
    await settle();
    expect(writes.mock.calls.at(-1)?.[1]).toContain('latest');
    app.unmount();
});

it('keeps escaped text on failure and highlights the next update after retry', async () => {
    let fail = true;
    const loader = mock(async () => {
        if (fail) throw Error('offline');
        return [
            {
                name: props.language,
                scopeName: 'source.zzslow',
                patterns: [],
                repository: {},
            },
        ];
    });
    registerShikiLanguage({ id: props.language, lazy: true, loader });
    const writes = spyOn(patch, 'patchCodeHtml').mockImplementation(() => {});
    const code = ref('old');
    const app = mount(() => h(CodeBlock, { ...props, code: code.value }));
    code.value = '<script>';
    await settle();
    expect(writes.mock.calls.at(-1)?.[1]).toContain('&lt;script&gt;');
    fail = false;
    code.value += 'new';
    await settle();
    expect(loader).toHaveBeenCalledTimes(2);
    const latest = writes.mock.calls.at(-1)?.[1];
    expect(latest).toContain('shiki');
    expect(latest).toContain('new');
    expect(latest).not.toContain('<script>');
    app.unmount();
});
