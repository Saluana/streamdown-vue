import { afterAll, expect, spyOn, test } from 'bun:test';
import { renderToString } from '@vue/server-renderer';
import mermaid from 'mermaid';
import { createRenderer, h, nextTick, ref } from 'vue';
import MermaidBlock from '../src/components/MermaidBlock';

interface Host {
    tag: string;
    children: Host[];
    parent: Host | null;
    text?: string;
    html?: string;
}
const node = (tag: string): Host => ({ tag, children: [], parent: null });
const renderer = createRenderer<Host, Host>({
    createElement: node, createComment: node, createText: node,
    insert(child, parent, anchor) {
        child.parent = parent;
        const i = anchor ? parent.children.indexOf(anchor) : -1;
        if (i < 0) parent.children.push(child);
        else parent.children.splice(i, 0, child);
    },
    remove(child) {
        const siblings = child.parent!.children;
        siblings.splice(siblings.indexOf(child), 1);
        child.parent = null;
    },
    patchProp(el, key, _, value) {
        if (key === 'innerHTML') el.html = value;
    },
    setText(el, text) { el.text = text; },
    setElementText(el, text) { el.text = text; },
    parentNode: el => el.parent,
    nextSibling(el) {
        const siblings = el.parent?.children ?? [];
        return siblings[siblings.indexOf(el) + 1] ?? null;
    },
});

// Model only the root id. The browser journey checks real SVG references.
const { DOMParser, XMLSerializer } = globalThis;
let scoped = 0;
Object.assign(globalThis, {
    DOMParser: class {
        parseFromString(source: string) {
            scoped++;
            const root = { id: 'root', source };
            return {
                documentElement: root,
                querySelectorAll: (selector: string) => selector === '[id]' ? [root] : [],
            };
        }
    },
    XMLSerializer: class {
        serializeToString(root: { id: string; source: string }) {
            return root.id + ':' + root.source;
        }
    },
});
type Result = Awaited<ReturnType<typeof mermaid.render>>;
const jobs: Array<{
    code: string;
    id: string;
    finish(): void;
    fail(): void;
}> = [];
const render = spyOn(mermaid, 'render').mockImplementation((id, code) => {
    const gate = Promise.withResolvers<Result>();
    jobs.push({
        id, code,
        finish: () => gate.resolve({ svg: code, diagramType: 'flowchart' }),
        fail: () => gate.reject(new Error('invalid diagram')),
    });
    return gate.promise;
});
afterAll(() => {
    render.mockRestore();
    Object.assign(globalThis, { DOMParser, XMLSerializer });
});
const settle = async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    await nextTick();
};
type Draw = InstanceType<typeof MermaidBlock>['$props']['renderDiagram'];
function mount(initial: string, open = false, draw?: Draw) {
    const code = ref(initial);
    const streaming = ref(open);
    const renderDiagram = ref<Draw>(draw);
    const host = node('host');
    const app = renderer.createApp({
        render: () => h(MermaidBlock, {
            code: code.value, streaming: streaming.value, renderDiagram: renderDiagram.value,
        }),
    });
    app.mount(host);
    return {
        code, streaming, renderDiagram,
        html: () => host.children[0]?.children[0]?.html,
        source: () => host.children[0]?.children[0]?.children[0]?.text,
        status: () => host.children[0]?.children[1]?.text,
        unmount: () => app.unmount(),
    };
}

test('custom draws bypass pending and cached defaults without replacing them', async () => {
    const code = 'same source, different policies';
    const start = jobs.length;
    const standard = mount(code);
    await settle();
    const calls: string[] = [];
    const draw = async (id: string, source: string) => {
        calls.push(id);
        return { svg: 'private:' + source };
    };
    const local = mount(code, false, draw);
    await settle();
    expect(local.html()).toEndWith(':private:' + code);
    jobs[start]!.finish();
    await settle();
    const cached = mount(code);
    const secondLocal = mount(code, false, draw);
    await settle();
    expect(new Set([...calls, jobs[start]!.id]).size).toBe(3);
    expect(calls.length).toBe(2);
    expect(jobs.length - start).toBe(1);
    for (const view of [standard, cached]) {
        expect(view.html()).toEndWith(':' + code);
        expect(view.html()).not.toContain('private:');
    }
    for (const view of [local, secondLocal]) expect(view.html()).toEndWith(':private:' + code);
    expect(local.html()).not.toBe(secondLocal.html());
    const blocked = Promise.withResolvers<{ svg: string }>();
    standard.renderDiagram.value = () => blocked.promise;
    await nextTick();
    expect(standard.source()).toBe(code);
    blocked.reject(new Error('blocked'));
    await settle();
    expect(standard.source()).toBe(code);
    expect(standard.status()).toBe('blocked');
    expect(jobs.length - start).toBe(1);
    for (const view of [standard, cached, local, secondLocal]) view.unmount();
});

test('renderer changes retire old SVG and pending work, and failure never dispatches a default', async () => {
    const start = jobs.length;
    const code = 'policy switch';
    let calls = 0;
    const draw = async () => { calls++; return { svg: 'first' }; };
    await renderToString(h(MermaidBlock, { code, renderDiagram: draw }));
    const view = mount(code, true, draw);
    await settle();
    expect(calls).toBe(0);
    view.streaming.value = false;
    await settle();
    expect(view.html()).toEndWith(':first');

    const pending = Promise.withResolvers<{ svg: string }>();
    view.renderDiagram.value = () => pending.promise;
    await nextTick();
    expect(view.source()).toBe(code);
    expect(view.html()).toBeUndefined();
    view.renderDiagram.value = async () => { throw Error('denied'); };
    await settle();
    pending.resolve({ svg: 'stale' });
    await settle();
    expect(view.status()).toBe('denied');
    expect(view.source()).toBe(code);
    expect(jobs.length).toBe(start);

    view.renderDiagram.value = undefined;
    await settle();
    expect(view.status()).toBeUndefined();
    expect(jobs[start]?.code).toBe(code);
    view.renderDiagram.value = draw;
    await settle();
    jobs[start]!.finish();
    await settle();
    expect(view.html()).toEndWith(':first');
    view.unmount();
});

test('SSR, streaming and disposal before import dispatch no work', async () => {
    const start = jobs.length;
    const html = await renderToString(h(MermaidBlock, { code: '<script>bad</script>' }));
    expect(html).toContain('&lt;script&gt;bad&lt;/script&gt;');
    mount('abandoned').unmount();
    const view = mount('graph TD', true);
    for (const delta of ['\n', 'A', ' --> B', '\nB --> C'.repeat(8192)]) {
        view.code.value += delta;
        await nextTick();
        expect(view.source()).toBe(view.code.value);
    }
    await settle();
    expect(jobs.length).toBe(start);
    view.streaming.value = false;
    await settle();
    expect(jobs[start]?.code).toBe(view.code.value);
    const before = scoped;
    view.unmount();
    jobs[start]!.finish();
    await settle();
    expect(scoped).toBe(before);
    const copy = mount(view.code.value);
    await nextTick();
    expect(copy.html()).toContain(view.code.value);
    copy.unmount();
});

test('overlapping copies share one dispatch while edits and disposal stay local', async () => {
    const start = jobs.length;
    const views = Array.from({ length: 16 }, () => mount('same'));
    await settle();
    expect(jobs.length - start).toBe(1);
    views[0]!.unmount();
    views[1]!.code.value = 'same ';
    views[2]!.streaming.value = true;
    await settle();
    expect(jobs[start + 1]?.code).toBe('same ');
    expect(jobs[start + 1]?.id).not.toBe(jobs[start]?.id);
    jobs[start + 1]!.finish();
    await settle();
    const before = scoped;
    jobs[start]!.finish();
    await settle();
    expect(scoped - before).toBe(13);
    expect(views[1]!.html()).toEndWith(':same ');
    expect(views[2]!.source()).toBe('same');
    const copies = views.slice(3).map(view => view.html());
    expect(new Set(copies).size).toBe(13);
    expect(copies.every(html => html?.endsWith(':same'))).toBe(true);
    views.slice(1).forEach(view => view.unmount());
});

test('a shared failure keeps source or the last good diagram and allows retry', async () => {
    const first = mount('previous');
    await settle();
    jobs.at(-1)!.finish();
    await settle();
    expect(first.html()).toEndWith(':previous');
    const start = jobs.length;
    first.code.value = 'broken';
    const second = mount('broken');
    await settle();
    expect(jobs.length - start).toBe(1);
    jobs[start]!.fail();
    await settle();
    expect(first.html()).toEndWith(':previous');
    expect(second.source()).toBe('broken');
    for (const view of [first, second]) {
        expect(view.status()).toBe('invalid diagram');
        view.streaming.value = true;
    }
    await nextTick();
    first.streaming.value = second.streaming.value = false;
    await settle();
    expect(jobs.length - start).toBe(2);
    jobs[start + 1]!.finish();
    await settle();
    for (const view of [first, second]) {
        expect(view.html()).toEndWith(':broken');
        expect(view.status()).toBeUndefined();
        view.unmount();
    }
});

test('a rejected job with no remaining views does not block a later retry', async () => {
    const start = jobs.length;
    const abandoned = mount('orphan');
    const edited = mount('orphan');
    await settle();
    abandoned.unmount();
    edited.code.value = 'replacement';
    await settle();
    jobs[start + 1]!.finish();
    await settle();
    jobs[start]!.fail();
    await settle();
    expect(edited.html()).toEndWith(':replacement');
    expect(edited.status()).toBeUndefined();
    edited.unmount();

    const retry = mount('orphan');
    await settle();
    expect(jobs.slice(start).map(job => job.code)).toEqual([
        'orphan', 'replacement', 'orphan',
    ]);
    jobs[start + 2]!.finish();
    await settle();
    expect(retry.html()).toEndWith(':orphan');
    retry.unmount();
});

test('finished cache keeps 32 entries and reads do not refresh insertion order', async () => {
    for (let i = 0; i < 33; i++) {
        const view = mount('cache-' + i);
        await settle();
        jobs.at(-1)!.finish();
        await settle();
        view.unmount();
        if (i === 31) {
            const hit = mount('cache-0');
            await nextTick();
            expect(hit.html()).toEndWith(':cache-0');
            hit.unmount();
        }
    }
    const start = jobs.length;
    const retained = mount('cache-1');
    const evicted = mount('cache-0');
    await settle();
    expect(retained.html()).toEndWith(':cache-1');
    expect(jobs.slice(start).map(job => job.code)).toEqual(['cache-0']);
    jobs[start]!.finish();
    await settle();
    retained.unmount();
    evicted.unmount();
});
