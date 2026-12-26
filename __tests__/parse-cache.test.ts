import { afterAll, describe, expect, it, mock } from 'bun:test';
import {
    createRenderer,
    createTextVNode,
    defineComponent,
    h,
    nextTick,
    ref,
} from 'vue';
import type { Plugin } from 'unified';
import { preloadMath, resetMathForTests } from '../src/math';
import * as realUnifiedNs from 'unified';

// Wrap `unified` before StreamMarkdown is imported so we can count real
// parse/runSync calls and selectively deep-freeze returned HAST roots. Freezing
// makes accidental cached-tree mutation throw (ES modules are strict mode).
const realUnified = realUnifiedNs.unified;

let parseCalls = 0;
let runCalls = 0;
let freezeParsedTrees = false;
let frozenTreeCount = 0;

const deepFreeze = (value: any): void => {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
};

mock.module('unified', () => ({
    unified: (...args: any[]) => {
        const processor: any = (realUnified as any)(...args);
        const originalParse = processor.parse.bind(processor);
        const originalRunSync = processor.runSync.bind(processor);
        processor.parse = (...callArgs: any[]) => {
            parseCalls += 1;
            return originalParse(...callArgs);
        };
        processor.runSync = (...callArgs: any[]) => {
            runCalls += 1;
            const tree = originalRunSync(...callArgs);
            if (freezeParsedTrees) {
                deepFreeze(tree);
                frozenTreeCount += 1;
            }
            return tree;
        };
        return processor;
    },
}));

const { StreamMarkdown } = await import('../src/StreamMarkdown');

afterAll(() => {
    freezeParsedTrees = false;
    mock.module('unified', () => ({
        ...realUnifiedNs,
        unified: realUnified,
    }));
});

// The bypass instance uses a no-op plugin: identical parse semantics, but any
// presence of a custom plugin disables reuse, giving us the production
// full-parse pipeline as the differential oracle.
const noopPlugin: Plugin = () => {};

const PlainCode = defineComponent({
    name: 'PlainCode',
    props: {
        code: { type: String, default: '' },
        language: { type: String, default: '' },
    },
    setup(props) {
        return () =>
            h('pre', { class: 'plain-code', 'data-language': props.language }, [
                h('code', props.code),
            ]);
    },
});

// --- Minimal host renderer (no DOM dependency) ---

interface HostNode {
    tag: string;
    props: Record<string, unknown>;
    children: HostNode[];
    text?: string;
    parent: HostNode | null;
}

const createHostNode = (tag: string, text?: string): HostNode => ({
    tag,
    props: {},
    children: [],
    text,
    parent: null,
});

const nodeOps: any = {
    insert(child: HostNode, parent: HostNode, anchor?: HostNode | null) {
        child.parent = parent;
        if (!anchor) {
            parent.children.push(child);
            return;
        }
        const index = parent.children.indexOf(anchor);
        if (index === -1) parent.children.push(child);
        else parent.children.splice(index, 0, child);
    },
    remove(child: HostNode) {
        const parent = child.parent;
        if (!parent) return;
        const index = parent.children.indexOf(child);
        if (index !== -1) parent.children.splice(index, 1);
        child.parent = null;
    },
    patchProp(el: HostNode, key: string, _prev: unknown, next: unknown) {
        el.props[key] = next;
    },
    createElement(tag: string) {
        return createHostNode(tag);
    },
    createText(text: string) {
        return createHostNode('#text', text);
    },
    createComment(text: string) {
        return createHostNode('#comment', text);
    },
    setText(node: HostNode, text: string) {
        node.text = text;
    },
    setElementText(node: HostNode, text: string) {
        node.children = [createHostNode('#text', text)];
    },
    parentNode(node: HostNode) {
        return node.parent;
    },
    nextSibling(node: HostNode) {
        const parent = node.parent;
        if (!parent) return null;
        const index = parent.children.indexOf(node);
        return parent.children[index + 1] ?? null;
    },
    querySelector() {
        return null;
    },
    setScopeId(el: HostNode, id: string) {
        el.props[id] = '';
    },
    cloneNode(node: HostNode) {
        return createHostNode(node.tag, node.text);
    },
    insertStaticContent(
        content: string,
        parent: HostNode,
        anchor: HostNode | null
    ) {
        const node = createHostNode('#static', content);
        nodeOps.insert(node, parent, anchor);
        return [node, node];
    },
};

const renderer = (createRenderer as any)(nodeOps);

const serializeValue = (value: unknown): string => {
    if (value == null || value === false || typeof value === 'function') {
        return '';
    }
    if (Array.isArray(value)) return value.map(serializeValue).join(' ');
    if (typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, entry]) => `${key}:${serializeValue(entry)}`);
        return `{${entries.join(',')}}`;
    }
    return String(value);
};

const serialize = (node: HostNode): string => {
    if (node.tag === '#text') return node.text ?? '';
    if (node.tag === '#comment') return `<!--${node.text ?? ''}-->`;
    if (node.tag === '#static') return node.text ?? '';
    const attrs = Object.entries(node.props)
        .filter(
            ([key, value]) =>
                !key.startsWith('on') && typeof value !== 'function'
        )
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, value]) => ` ${key}="${serializeValue(value)}"`)
        .join('');
    return `<${node.tag}${attrs}>${node.children
        .map(serialize)
        .join('')}</${node.tag}>`;
};

interface InstanceSpec {
    initialContent?: string;
    props?: () => Record<string, unknown>;
    slot?: () => string;
}

const mountInstances = (specs: InstanceSpec[]) => {
    const contents = specs.map((spec) => ref(spec.initialContent ?? ''));
    const slotTexts = specs.map(() => ref(''));
    const Root = defineComponent({
        setup() {
            return () =>
                h(
                    'div',
                    { class: 'root' },
                    specs.map((spec, index) =>
                        h(
                            StreamMarkdown,
                            {
                                content: contents[index]!.value,
                                ...(spec.props ? spec.props() : {}),
                            },
                            spec.slot
                                ? {
                                      default: () => [
                                          createTextVNode(
                                              slotTexts[index]!.value
                                          ),
                                      ],
                                  }
                                : undefined
                        )
                    )
                );
        },
    });
    const container = createHostNode('container');
    const app = renderer.createApp(Root);
    app.mount(container);
    return {
        container,
        app,
        async setContents(next: string[]) {
            next.forEach((text, index) => {
                contents[index]!.value = text;
            });
            await nextTick();
        },
        async setSlotText(index: number, text: string) {
            slotTexts[index]!.value = text;
            await nextTick();
        },
        instances(): HostNode[] {
            return container.children[0]!.children;
        },
    };
};

const cachedSpec = (extra: () => Record<string, unknown> = () => ({})): InstanceSpec => ({
    props: () => ({
        components: { codeblock: PlainCode },
        ...extra(),
    }),
});

const bypassSpec = (extra: () => Record<string, unknown> = () => ({})): InstanceSpec => ({
    props: () => ({
        components: { codeblock: PlainCode },
        remarkPlugins: [noopPlugin],
        ...extra(),
    }),
});

const assertMatchesBypass = async (
    chunks: string[],
    options: {
        cached?: InstanceSpec;
        bypass?: InstanceSpec;
        afterChunk?: (cachedNode: HostNode, bypassNode: HostNode, accumulated: string) => void;
    } = {}
) => {
    const cached = mountInstances([options.cached ?? cachedSpec()]);
    const bypass = mountInstances([options.bypass ?? bypassSpec()]);
    let accumulated = '';
    try {
        for (const chunk of chunks) {
            accumulated += chunk;
            await cached.setContents([accumulated]);
            await bypass.setContents([accumulated]);
            const [cachedNode] = cached.instances();
            const [bypassNode] = bypass.instances();
            expect(serialize(cachedNode!)).toBe(serialize(bypassNode!));
            options.afterChunk?.(cachedNode!, bypassNode!, accumulated);
        }
    } finally {
        cached.app.unmount();
        bypass.app.unmount();
    }
};

const progressiveFixtures: Record<string, string[]> = {
    separators: [
        '\n\nFirst\r\n\r\n\r\nSecond',
        '\n\n\u00a0\n\nThird\n\n',
        '$$\na\n\nb',
        '\n$$\n\n```text\na\n\nb\n```\n\nEnd',
    ],
    paragraphs: [
        'First paragraph with **bold** and `code`.',
        '\n\nSecond paragraph starts here',
        ' and continues with a [link](https://example.com) and more words.',
        '\n\nThird paragraph with *italic* text.',
    ],
    math: [
        'Intro text.\n\n$$',
        '\nx^2 + y^2 = z^2',
        '\n$$\n\n',
        '$$\n\\begin{matrix} 1 & 2',
        ' \\\\ 3 & 4 \\end{matrix}\n$$',
        '\n\nFinal paragraph.',
    ],
    lists: [
        'Items follow:\n\n- first item',
        '\n- second item',
        '\n  - nested item\n  - nested two',
        '\n- third item\n\n',
        'Paragraph after list.',
    ],
    table: [
        '| Column A | Column B |\n',
        '| --- | --- |\n',
        '| one | two |\n',
        '| three | four |\n\n',
        'After the table.',
    ],
    headings: [
        'Setext heading incoming\n',
        '=',
        '=\n\nNormal paragraph',
        ' continues.',
        '\n\n# ATX heading\n\nDone.',
    ],
    inline: [
        'Partial link [example](https://ex',
        'ample.com) and partial **bo',
        'ld** then `co',
        'de` and ~~str',
        'ike~~ done.',
    ],
    fence: [
        'Before fence.\n\n```ts\n',
        'const a = 1;\n',
        'const b = 2;\n',
        '```\n\n',
        'After fence.',
    ],
    interruptedFence: [
        '**unfinished',
        '\r\n```ts const a = ',
        '1;\r',
        '\n```\r\n\r\n> - nested **item**\r\n>   - child',
        '\r\n\r\n```js\r\n',
        'x',
        '\n```\n\nMore **text',
    ],
    mixed: [
        '# Mixed document\n\n',
        'Paragraph with a [partial link](https://exa',
        'mple.com) and **bold start',
        '** close.\n\n- list item one',
        '\n- list item two\n  - nested\n\n',
        '> quote line one\n> quote line two\n\n',
        '$$\n\\begin{pmatrix} a & b',
        ' \\\\ c & d \\end{pmatrix}\n$$\n\n',
        '| h1 | h2 |\n| --- | --- |\n| a | b |\n\n',
        '```js\nconst partial = 1;\n```\n\n',
        'Final paragraph.',
    ],
    mathBesideCode: [
        'Literal `\\[inl',
        'ine\\]` and `` \\[double`tick\\] ``.\n\n    \\[indented\\]\n\n~~~text\n\\[fen',
        'ced\\]\n~~~\n\nNeighbor `\\[n\\]` then \\[x + ',
        '1\\].\n\n```latex\n\\begin{matrix}1 & 2\n3 & 4\\end{matrix}',
        '\n```\n\n\\[ a^2 + b^2 = c^2 \\]',
    ],
};

describe('parse cache differential output', () => {
    for (const [name, chunks] of Object.entries(progressiveFixtures)) {
        it(`matches the bypassed production pipeline at every chunk: ${name}`, async () => {
            await assertMatchesBypass(chunks);
        });
    }

    it('matches bypassed output for edits, truncation, and resets', async () => {
        const steps = [
            'Alpha paragraph.\n\nBeta paragraph.\n\nGamma paragraph.',
            'Beta paragraph.\n\nGamma paragraph.',
            'Beta paragraph.\n\nGamma paragraph.\n\nDelta paragraph.',
            'Delta paragraph.',
            '',
            'Fresh content after reset.',
        ];
        const cached = mountInstances([cachedSpec()]);
        const bypass = mountInstances([bypassSpec()]);
        try {
            for (const step of steps) {
                await cached.setContents([step]);
                await bypass.setContents([step]);
                expect(serialize(cached.instances()[0]!)).toBe(
                    serialize(bypass.instances()[0]!)
                );
            }
        } finally {
            cached.app.unmount();
            bypass.app.unmount();
        }
    });

    it('matches bypassed output when parse mode changes mid-stream', async () => {
        const mode = ref(true);
        const cached = mountInstances([
            cachedSpec(() => ({ parseIncompleteMarkdown: mode.value })),
        ]);
        const bypass = mountInstances([
            bypassSpec(() => ({ parseIncompleteMarkdown: mode.value })),
        ]);
        try {
            await cached.setContents(['Start **bold']);
            await bypass.setContents(['Start **bold']);
            expect(serialize(cached.instances()[0]!)).toBe(
                serialize(bypass.instances()[0]!)
            );
            mode.value = false;
            await nextTick();
            expect(serialize(cached.instances()[0]!)).toBe(
                serialize(bypass.instances()[0]!)
            );
            await cached.setContents(['Start **bold and more']);
            await bypass.setContents(['Start **bold and more']);
            expect(serialize(cached.instances()[0]!)).toBe(
                serialize(bypass.instances()[0]!)
            );
            mode.value = true;
            await nextTick();
            expect(serialize(cached.instances()[0]!)).toBe(
                serialize(bypass.instances()[0]!)
            );
        } finally {
            cached.app.unmount();
            bypass.app.unmount();
        }
    });

    it('matches bypassed output for slot-driven content', async () => {
        const cached = mountInstances([{ ...cachedSpec(), slot: () => '' }]);
        const bypass = mountInstances([{ ...bypassSpec(), slot: () => '' }]);
        try {
            await cached.setSlotText(0, 'Slot **content** one');
            await bypass.setSlotText(0, 'Slot **content** one');
            expect(serialize(cached.instances()[0]!)).toBe(
                serialize(bypass.instances()[0]!)
            );
            await cached.setSlotText(0, 'Slot **content** one extended');
            await bypass.setSlotText(0, 'Slot **content** one extended');
            expect(serialize(cached.instances()[0]!)).toBe(
                serialize(bypass.instances()[0]!)
            );
        } finally {
            cached.app.unmount();
            bypass.app.unmount();
        }
    });

    it('bypasses reuse for late reference definitions without changing parser semantics', async () => {
        const step1 = 'See [the doc][doc] for details.';
        const step2 = step1 + '\n\n[doc]: https://example.com/doc';
        const step3 = step2 + '\n\nAfter.';
        const cached = mountInstances([cachedSpec()]);
        runCalls = 0;
        try {
            await cached.setContents([step1]);
            expect(runCalls).toBe(1);
            await cached.setContents([step2]);
            // Per-block parsing means the definition does not resolve the earlier
            // reference (current semantics are preserved); the document simply
            // bypasses the cache and every block parses again.
            expect(runCalls - 1).toBe(2);
            await cached.setContents([step3]);
            expect(runCalls).toBe(1 + 2 + 3);
            const html = serialize(cached.instances()[0]!);
            expect(html).toContain('[the doc][doc]');
        } finally {
            cached.app.unmount();
        }
    });

    it('reparses after footnote definitions arrive', async () => {
        const step1 = 'Text with a footnote reference[^1].';
        const step2 = step1 + '\n\n[^1]: Footnote body.';
        await assertMatchesBypass([step1, step2]);
    });

    it('keeps repeated identical blocks as separate positions', async () => {
        const chunks = ['same block\n\n', 'same block\n\n', 'same block'];
        const cached = mountInstances([cachedSpec()]);
        try {
            let accumulated = '';
            for (const chunk of chunks) {
                accumulated += chunk;
                await cached.setContents([accumulated]);
            }
            const html = serialize(cached.instances()[0]!);
            const occurrences = html.split('>same block<').length - 1;
            expect(occurrences).toBe(3);
        } finally {
            cached.app.unmount();
        }
    });

    it('does not share cached state between instances with different security settings', async () => {
        const content = '![blocked](http://cdn.example.com/a.png)\n\nParagraph one.\n\nParagraph two.';
        const first = mountInstances([
            cachedSpec(() => ({ allowedImagePrefixes: ['https://'] })),
        ]);
        const second = mountInstances([
            cachedSpec(() => ({
                allowedImagePrefixes: ['https://', 'http://'],
            })),
        ]);
        try {
            await first.setContents([content]);
            await second.setContents([content]);
            const firstHtml = serialize(first.instances()[0]!);
            const secondHtml = serialize(second.instances()[0]!);
            expect(firstHtml).not.toContain('<img');
            expect(secondHtml).toContain('<img');
            await first.setContents([content + ' extended']);
            await second.setContents([content + ' extended']);
            expect(serialize(first.instances()[0]!)).not.toContain('<img');
            expect(serialize(second.instances()[0]!)).toContain('<img');
        } finally {
            first.app.unmount();
            second.app.unmount();
        }
    });

    it('renders every parsed tree from a frozen cache without mutation', async () => {
        freezeParsedTrees = true;
        frozenTreeCount = 0;
        try {
            await assertMatchesBypass(progressiveFixtures.mixed!);
            expect(frozenTreeCount).toBeGreaterThan(0);
        } finally {
            freezeParsedTrees = false;
        }
    });

    it('does not expose cached property arrays to custom components', async () => {
        const receivedClasses: string[][] = [];
        const origin = ref('https://first.example');
        const MutatingListItem = (props: any, { slots }: any) => {
            const classes = props.className as string[];
            receivedClasses.push([...classes]);
            classes.push('mutated-by-consumer');
            return h('li', {}, slots.default?.());
        };
        const harness = mountInstances([
            cachedSpec(() => ({
                components: { li: MutatingListItem },
                defaultOrigin: origin.value,
            })),
        ]);
        try {
            await harness.setContents(['- [ ] task\n\nActive paragraph']);
            // Invalidate rendering and recreate props from the immutable HAST.
            origin.value = 'https://second.example';
            await harness.setContents([
                '- [ ] task\n\nActive paragraph extended',
            ]);
            expect(receivedClasses.length).toBeGreaterThan(1);
            for (const classes of receivedClasses) {
                expect(classes).toContain('task-list-item');
                expect(classes).not.toContain('mutated-by-consumer');
            }
        } finally {
            harness.app.unmount();
        }
    });
});

describe('unchanged effective documents', () => {
    it('forwards the current image policy to open, closed and cached Mermaid overrides', async () => {
        const prefixes = ref(['blob:', 'data:image/']);
        const Diagram = defineComponent({
            props: { code: String, streaming: Boolean, allowedImagePrefixes: Array },
            setup: (props) => () => h('figure', {
                'data-policy': props.allowedImagePrefixes?.join(','),
                'data-state': props.streaming ? 'open' : 'closed',
            }, props.code),
        });
        const harness = mountInstances([cachedSpec(() => ({
            components: { mermaid: Diagram },
            allowedImagePrefixes: prefixes.value,
        }))]);
        try {
            const open = '```mermaid\ngraph TD; A-->B';
            await harness.setContents([open]);
            expect(serialize(harness.container)).toContain(
                '<figure data-policy="blob:,data:image/" data-state="open">graph TD; A-->B</figure>'
            );
            await harness.setContents([open + '\n```\n\nTail']);
            expect(serialize(harness.container)).toContain(
                '<figure data-policy="blob:,data:image/" data-state="closed">graph TD; A-->B\n</figure>'
            );
            prefixes.value.splice(0);
            await nextTick();
            expect(serialize(harness.container)).toContain(
                '<figure data-policy="" data-state="closed">graph TD; A-->B\n</figure>'
            );
        } finally {
            harness.app.unmount();
        }
    });

    it('skips parsing for equivalent props while patching the wrapper and reactive children', async () => {
        const tick = ref(0);
        const label = ref('first');
        const Strong = defineComponent({
            setup: () => () => h('b', label.value),
        });
        const harness = mountInstances([{
            initialContent: 'Intro\n\n**tail**',
            props: () => ({
                components: { strong: Strong },
                allowedLinkPrefixes: ['https://'],
                className: 'message-' + tick.value,
                'data-tick': tick.value,
            }),
        }]);
        try {
            parseCalls = runCalls = 0;
            for (const value of [1, 2]) {
                tick.value = value;
                await nextTick();
                const root = harness.instances()[0]!;
                expect(root.props.class).toContain('message-' + value);
                expect(root.props['data-tick']).toBe(value);
            }
            label.value = 'second';
            await nextTick();
            expect(serialize(harness.container)).toContain('second');
            expect([parseCalls, runCalls]).toEqual([0, 0]);
            await harness.setContents(['Intro\n\n**tail**!']);
            expect(runCalls).toBe(1);
            expect(serialize(harness.container)).toContain('!');
        } finally {
            harness.app.unmount();
        }
    });

    it('keys reuse on effective slot text and repair mode', async () => {
        const repair = ref(true);
        const harness = mountInstances([{
            initialContent: 'fallback',
            slot: () => '',
            props: () => ({ parseIncompleteMarkdown: repair.value }),
        }]);
        try {
            await harness.setSlotText(0, 'Title\n-');
            parseCalls = 0;
            await harness.setContents(['replacement']);
            expect(parseCalls).toBe(0);
            expect(serialize(harness.container)).not.toContain('<h2');
            repair.value = false;
            await nextTick();
            expect(serialize(harness.container)).toContain('<h2');
            await harness.setSlotText(0, ' ');
            expect(serialize(harness.container)).toContain('replacement');
        } finally {
            harness.app.unmount();
        }
    });

    it('reapplies changing origins and link and image policies to identical text', async () => {
        const origin = ref('https://one.test');
        const links = ref(['https://']);
        const images = ref(['https://']);
        const extra = () => ({
            defaultOrigin: origin.value,
            allowedLinkPrefixes: links.value,
            allowedImagePrefixes: images.value,
        });
        const harness = mountInstances([cachedSpec(extra), bypassSpec(extra)]);
        const source = '[doc](/page) ![pic](/photo) [bad](javascript:alert)';
        try {
            await harness.setContents([source, source]);
            for (const change of [
                () => { origin.value = 'https://two.test'; },
                () => { links.value.length = 0; },
                () => { images.value = []; },
            ]) {
                change();
                await nextTick();
                const [cached, bypass] = harness.instances();
                const html = serialize(cached!);
                expect(html).toBe(serialize(bypass!));
                expect(html).not.toContain('javascript:');
                expect(html.includes('href="https://two.test/page"')).toBe(Boolean(links.value.length));
                expect(html.includes('src="https://two.test/photo"')).toBe(Boolean(images.value.length));
            }
        } finally {
            harness.app.unmount();
        }
    });

    it('distinguishes in-place component edits from removed image prefixes', async () => {
        const components = ref<Record<string, string>>({});
        const prefixes = ref(['p', 'aside']);
        const harness = mountInstances([{
            initialContent: '![pic](photo) text\n\ntail',
            props: () => ({
                components: components.value,
                allowedImagePrefixes: prefixes.value,
            }),
        }]);
        try {
            expect(serialize(harness.container)).toContain('src="photo"');
            components.value.p = 'aside';
            prefixes.value.splice(0);
            await nextTick();
            const html = serialize(harness.container);
            expect(html).not.toContain('<img');
            expect(html).toContain('<aside> text</aside>');
        } finally {
            harness.app.unmount();
        }
    });

    it('keeps plugin and definition bypasses on identical source', async () => {
        const tick = ref(0);
        for (const spec of [
            { ...bypassSpec(() => ({ class: String(tick.value) })), initialContent: 'plain' },
            { ...cachedSpec(() => ({ class: String(tick.value) })), initialContent: '[id]: /url' },
        ]) {
            const harness = mountInstances([spec]);
            try {
                runCalls = 0;
                tick.value++;
                await nextTick();
                expect(runCalls).toBeGreaterThan(0);
            } finally {
                harness.app.unmount();
            }
        }
    });
});

describe('parse cache reuse accounting', () => {
    it('skips Unified only for unambiguous long plain paragraphs', async () => {
        const harness = mountInstances([cachedSpec()]);
        const plain = 'A'.repeat(256);
        try {
            for (const input of [plain, plain + '  "Yes," it\'s 42-year-old prose!?']) {
                parseCalls = runCalls = 0;
                await harness.setContents([input]);
                expect([parseCalls, runCalls]).toEqual([0, 0]);
                expect(serialize(harness.instances()[0]!)).toContain(input);
            }
            for (const input of [
                plain.slice(1), ' ' + plain, '1. ' + plain, plain + ' ',
                plain + '\n', plain + '\r', plain + '\tB', plain + ' Www.example.org',
                plain + ' a@b.com', plain + ' &amp;', plain + ' \\*', plain + ' **bold**',
                plain + '\n\n[id]: https://example.org',
            ]) {
                runCalls = 0;
                await harness.setContents([input]);
                expect(runCalls).toBeGreaterThan(0);
            }
        } finally {
            harness.app.unmount();
        }
    });

    it('matches full parsing across plain paragraph boundaries and edits', async () => {
        const plain = 'Ordinary sentence. '.repeat(16) + 'End';
        await assertMatchesBypass([plain, ' w', 'W', 'w.', 'example.org', ' **bold**']);
        await assertMatchesBypass([plain, '\n\nNext', ' paragraph']);
        const extra = () => ({ components: { p: 'section' } });
        const harness = mountInstances([cachedSpec(extra), bypassSpec(extra)]);
        try {
            for (const input of [
                plain,
                plain + ' [link',
                plain + ' [link](https://example.org)',
                plain,
                '',
                plain,
            ]) {
                await harness.setContents([input, input]);
                const [cached, bypass] = harness.instances();
                expect(serialize(cached!)).toBe(serialize(bypass!));
            }
        } finally {
            harness.app.unmount();
        }
    });

    it('honors plugins installed during a KaTeX rebuild even after props change', async () => {
        resetMathForTests();
        const plugins = ref<Plugin[]>([]);
        const harness = mountInstances([
            cachedSpec(() => ({ rehypePlugins: plugins.value })),
        ]);
        let runs = 0;
        try {
            const plain = 'A'.repeat(256);
            await harness.setContents([plain]);
            await preloadMath();
            plugins.value = [() => () => { runs++; }];
            await harness.setContents([plain + 'B']);
            expect(runs).toBe(1);
            plugins.value = [];
            await harness.setContents([plain + 'C']);
            expect(runs).toBe(2);
        } finally {
            harness.app.unmount();
            resetMathForTests();
        }
    });

    const stableParagraphs = (count: number) =>
        Array.from(
            { length: count },
            (_, index) =>
                `Stable paragraph ${index} with enough text to be a real block.`
        ).join('\n\n');

    it('skips the completed table on each open-fence append only', async () => {
        const cached = mountInstances([cachedSpec()]);
        const bypass = mountInstances([bypassSpec()]);
        const check = async (source: string, parses: number) => {
            parseCalls = runCalls = 0;
            await cached.setContents([source]);
            expect(parseCalls).toBe(parses);
            expect(runCalls).toBe(parses);
            parseCalls = 0;
            await bypass.setContents([source]);
            expect(parseCalls).toBeGreaterThan(0);
            expect(serialize(cached.instances()[0]!)).toBe(
                serialize(bypass.instances()[0]!)
            );
        };
        try {
            // Even an exact match needs a first completed parse at the fence.
            await check('plain', 1);
            await check('plain\n```ts\nx', 1);
            await check('plain\n```ts\nxy', 0);
            for (const rows of [1, 160]) {
                const table =
                    '| A | B |\n| --- | --- |\n' + '| x | y |\n'.repeat(rows);
                let source = table + '\n```ts\n';
                await check(source, 1);
                for (const chunk of ['x', 'y'.repeat(24), '\n', '<script>']) {
                    source += chunk;
                    await check(source, 0);
                }
                const reference = source + '\n[doc]: https://example.org';
                await check(reference, 1);
                await check(reference + 'x', 1);
                await check(table, 1);
                await check(table + '| growing', 1);
            }
        } finally {
            cached.app.unmount();
            bypass.app.unmount();
        }
    });

    it('refreshes the prefix and open code props when context changes', async () => {
        const changed = ref(false);
        const extra = () =>
            changed.value
                ? {
                      components: { codeblock: PlainCode, p: 'aside' },
                      allowedLinkPrefixes: ['http://'],
                      shikiTheme: 'github-light',
                      codeBlockActions: [{ id: 'custom', label: 'Custom' }],
                  }
                : {};
        const cached = mountInstances([cachedSpec(extra)]);
        const bypass = mountInstances([bypassSpec(extra)]);
        try {
            const source = '[link](https://example.org)\n\n```ts\nx';
            await cached.setContents([source]);
            await bypass.setContents([source]);
            expect(serialize(cached.instances()[0]!)).toContain('href=');
            changed.value = true;
            await nextTick();
            const html = serialize(cached.instances()[0]!);
            expect(html).toBe(serialize(bypass.instances()[0]!));
            expect(html).not.toContain('href=');
            expect(html).toContain('<aside');
            expect(html).toContain('github-light');
            expect(html).toContain('Custom');
        } finally {
            cached.app.unmount();
            bypass.app.unmount();
        }
    });

    it('does not reparse the completed prefix when only the tail changes', async () => {
        const results: Array<{
            blocks: number;
            afterSetup: number;
            tail: number;
        }> = [];
        for (const blocks of [10, 1000]) {
            const prefix = stableParagraphs(blocks);
            const harness = mountInstances([cachedSpec()]);
            parseCalls = 0;
            runCalls = 0;
            await harness.setContents([`${prefix}\n\nactive paragraph`]);
            const afterSetup = runCalls;
            for (let step = 0; step < 20; step++) {
                await harness.setContents([
                    `${prefix}\n\nactive paragraph ${'x'.repeat(step + 1)}`,
                ]);
            }
            results.push({ blocks, afterSetup, tail: runCalls - afterSetup });
            harness.app.unmount();
        }
        expect(results[0]!.tail).toBe(results[1]!.tail);
        expect(results[1]!.tail).toBeLessThanOrEqual(21);
        expect(results[0]!.afterSetup).toBe(11);
        expect(results[1]!.afterSetup).toBe(1001);
    }, 60000);

    it('reuses a paragraph once a following real boundary exists', async () => {
        const harness = mountInstances([cachedSpec()]);
        parseCalls = 0;
        runCalls = 0;
        try {
            await harness.setContents(['First paragraph']);
            expect(runCalls).toBe(1);
            await harness.setContents(['First paragraph\n\nSecond paragraph']);
            expect(runCalls).toBe(2);
            await harness.setContents([
                'First paragraph\n\nSecond paragraph\n\nThird paragraph',
            ]);
            expect(runCalls).toBe(3);
            await harness.setContents([
                'First paragraph\n\nSecond paragraph\n\nThird paragraph extended',
            ]);
            expect(runCalls).toBe(4);
        } finally {
            harness.app.unmount();
        }
    });

    it('parses for code ranges only when LaTeX preprocessing can apply', async () => {
        const harness = mountInstances([cachedSpec()]);
        try {
            parseCalls = 0;
            runCalls = 0;
            await harness.setContents([
                'Plain `code` paragraph.\n\n```ts\nconst a = 1;',
            ]);
            expect(parseCalls).toBe(runCalls);
            parseCalls = 0;
            runCalls = 0;
            // A new mixed prefix still needs one range parse.
            await harness.setContents([
                'Math \\[ x \\] beside `\\[code\\]`.\n\n```ts\nconst a = 1;',
            ]);
            expect(parseCalls).toBe(runCalls + 1);
        } finally {
            harness.app.unmount();
        }
    });

    it('reuses range preprocessing only for an unchanged eligible open fence', async () => {
        const progressive = ref(true);
        const options = () => ({ parseIncompleteMarkdown: progressive.value });
        const view = mountInstances([cachedSpec(options), bypassSpec(options)]);
        const check = async (source: string, hit: boolean) => {
            parseCalls = runCalls = 0;
            await view.setContents([source, source]);
            // Only block parses have a matching runSync. The plugin instance
            // always needs one range parse, the other needs one on a miss.
            expect(parseCalls - runCalls).toBe(hit ? 1 : 2);
            const [cached, bypass] = view.instances();
            expect(serialize(cached!)).toBe(serialize(bypass!));
        };
        const open = 'Literal `\\[keep\\]`.\r\n\r\n```ts\r\nx';
        const edited = open.replace('keep', 'edit');
        try {
            await check(open, false);
            await check(open + 'y', true);
            await check(edited, false);
            const burst = edited + 'z'.repeat(64);
            await check(burst, true);
            const closed = burst + '\r\n```';
            await check(closed, false);
            await check(closed + '\n\n```js\na', false);
            await check(closed + '\n\n```js\nab', true);
            await check(open, false);
            await check(open + '\n[id]: /target', false);
            await check(open + '\n[id]: /target2', false);
            progressive.value = false;
            await check(open + 'a', false);
            progressive.value = true;
            await check(open + 'ab', false);
            await check(open + 'abc', true);
        } finally {
            view.app.unmount();
        }
    });

    it('fully bypasses reuse when a custom plugin is present', async () => {
        const harness = mountInstances([bypassSpec()]);
        runCalls = 0;
        try {
            const prefix = stableParagraphs(5);
            await harness.setContents([`${prefix}\n\nactive paragraph`]);
            const afterSetup = runCalls;
            await harness.setContents([
                `${prefix}\n\nactive paragraph extended`,
            ]);
            expect(runCalls - afterSetup).toBe(11);
        } finally {
            harness.app.unmount();
        }
    });

    it('skips standalone line feeds only for the built-in pipeline', async () => {
        const harness = mountInstances([cachedSpec()]);
        try {
            parseCalls = runCalls = 0;
            await harness.setContents(['\n\nFirst\n\n\nSecond\n\n']);
            expect(parseCalls).toBe(2);
            expect(runCalls).toBe(2);
        } finally {
            harness.app.unmount();
        }
    });

    it('keeps bypassing after installed plugin props are replaced', async () => {
        let pluginRuns = 0;
        const countingPlugin: Plugin = () => () => {
            pluginRuns += 1;
        };
        const plugins = ref<any[]>([countingPlugin]);
        const harness = mountInstances([
            cachedSpec(() => ({ remarkPlugins: plugins.value })),
        ]);
        try {
            const content = stableParagraphs(3) + '\n\nActive paragraph';
            await harness.setContents([content]);
            plugins.value = [];
            await nextTick();
            const beforeAppend = pluginRuns;
            await harness.setContents([content + ' extended']);
            expect(pluginRuns - beforeAppend).toBe(7);
        } finally {
            harness.app.unmount();
        }
    });

    it('stores eligible records parsed during a nonempty initial mount', async () => {
        const content = stableParagraphs(5) + '\n\nActive paragraph';
        runCalls = 0;
        const harness = mountInstances([
            { ...cachedSpec(), initialContent: content },
        ]);
        try {
            const afterMount = runCalls;
            await harness.setContents([content + ' extended']);
            expect(runCalls - afterMount).toBe(1);
        } finally {
            harness.app.unmount();
        }
    });

    it('stores eligible records after an edit invalidates reuse', async () => {
        const initial = stableParagraphs(5) + '\n\nActive paragraph';
        const edited = initial.replace(
            'Stable paragraph 0',
            'Edited paragraph 0'
        );
        const harness = mountInstances([cachedSpec()]);
        try {
            await harness.setContents([initial]);
            await harness.setContents([edited]);
            const afterEdit = runCalls;
            await harness.setContents([edited + ' extended']);
            expect(runCalls - afterEdit).toBe(1);
        } finally {
            harness.app.unmount();
        }
    });

    it('clears cached state on truncation so removed content does not survive', async () => {
        const harness = mountInstances([cachedSpec()]);
        try {
            await harness.setContents([
                'Kept paragraph.\n\nRemoved paragraph.\n\nTail paragraph.',
            ]);
            expect(serialize(harness.instances()[0]!)).toContain(
                'Removed paragraph.'
            );
            await harness.setContents([
                'Kept paragraph.\n\nTail paragraph.',
            ]);
            expect(serialize(harness.instances()[0]!)).not.toContain(
                'Removed paragraph.'
            );
        } finally {
            harness.app.unmount();
        }
    });
});
