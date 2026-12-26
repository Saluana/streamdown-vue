import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Element } from 'hast';
import { createHighlighterCore, hastToHtml, type HighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import javascript from '@shikijs/langs/javascript';
import githubLight from '@shikijs/themes/github-light';
import githubDark from '@shikijs/themes/github-dark';
import { createStreamingHighlighter } from '../src/shiki/streaming';
import type { ShikiThemeConfig } from '../src/types';

const light = 'github-light';
const dark = 'github-dark';
let highlighter: HighlighterCore;

beforeAll(async () => {
    highlighter = await createHighlighterCore({
        engine: createJavaScriptRegexEngine(),
        langs: [javascript],
        themes: [githubLight, githubDark],
    });
});
afterAll(() => highlighter.dispose());

function comparison(instance = highlighter) {
    const render = createStreamingHighlighter(instance);
    return (code: string, language = 'javascript', theme: ShikiThemeConfig = light) => {
        const input = { code, language, theme };
        const options = typeof theme === 'string' ? { theme } : { themes: theme };
        const expected = highlighter.codeToHtml(code, { lang: language, ...options });
        expect(render(input)).toBe(expected);
        expect(render(input)).toBe(expected);
    };
}

describe('streaming Shiki HTML', () => {
    it('matches every character through blank lines, split CRLF and grammar changes', () => {
        const check = comparison();
        const source = '\n\n/* a\r\nb\n\n*/ const x = `a\n${1 + 2}`;\n\n';
        for (let end = 0; end <= source.length; end++)
            check(source.slice(0, end), 'js', { light, dark });
    });

    it('matches bursts, interruptions, replacements, truncations and resets', () => {
        const check = comparison();
        const first = '// </code> $& $$ $\' <script>&\n/* open\n';
        check(first);
        check(first + 'still open\n\n*/\nconst x = 1');
        check(first);
        check(first + 'other */\n');
        check('let x = 2\n');
        check('');
        check(first);
        check(first, 'js', dark);
        check(first, 'js', { light, dark });
        check(first, 'js', { dark: light, light: dark });
        check(first, 'text');
        check('literal\r\r\nnext\n', 'text');
        check(first + '<img onerror="alert(1)">\n', 'plaintext');
        check('\x1b[31mred\n', 'ansi');
        check('\x1b[31mred\nmore\x1b[0m', 'ansi');
        check(first);
        comparison()(first);
    });

    it('keeps marker-like source, tags and replacement sequences escaped', () => {
        const check = comparison({
            ...highlighter,
            codeToHtml() { throw new Error('unexpected fallback'); },
        });
        const prefix = '<!--streamdown-prefix--> $& $$ </code><img src=x>\n';
        check(prefix, 'text');
        check(prefix + '<!--streamdown-prefix--><script>', 'text');
    });

    it('uses full original input for nonstandard wrappers, lines and slot collisions', () => {
        for (const shape of ['root', 'pre', 'code', 'line', 'separator', 'collision']) {
            const calls: string[] = [];
            const custom: HighlighterCore = {
                ...highlighter,
                codeToHast(code, options) {
                    const tree = highlighter.codeToHast(code, options);
                    const pre = tree.children[0] as Element;
                    const block = pre.children[0] as Element;
                    if (shape === 'root') tree.children.unshift({ type: 'text', value: 'intro' });
                    if (shape === 'pre') pre.tagName = 'section';
                    if (shape === 'code') block.tagName = 'samp';
                    if (shape === 'line' && code.endsWith('tail'))
                        block.children = [{ type: 'text', value: code }];
                    if (shape === 'separator')
                        block.children = block.children.filter(node => node.type !== 'text');
                    if (shape === 'collision')
                        pre.properties.title = '</code><!--streamdown-prefix-->';
                    return tree;
                },
                codeToHtml(code, options) {
                    calls.push(code);
                    return hastToHtml(custom.codeToHast(code, options));
                },
            };
            const render = createStreamingHighlighter(custom);
            const code = '<img src=x>\r\nsecond\ntail';
            const expected = hastToHtml(custom.codeToHast(code, { lang: 'text', theme: light }));
            const html = render({ code, language: 'text', theme: light });
            expect(html).toBe(expected);
            expect(html).not.toContain('<img');
            expect(calls).toEqual([code]);
        }
    });

    it('falls back if a copied tree lost its grammar state, then resumes safely', () => {
        let copy = false;
        const calls: string[] = [];
        const check = comparison({
            ...highlighter,
            codeToHast(code, options) {
                const tree = highlighter.codeToHast(code, options);
                return copy ? { ...tree } : tree;
            },
            codeToHtml(code, options) {
                calls.push(code);
                return highlighter.codeToHtml(code, options);
            },
        });
        check('a\n');
        copy = true;
        const code = 'a\n/*\ncomment';
        check(code);
        expect(calls).toEqual([code, code]);
        copy = false;
        check(code + '\n*/');
        expect(calls).toHaveLength(2);
    });

    it('distinguishes names even when a theme resolver shares objects', () => {
        const check = comparison({
            ...highlighter,
            getTheme: () => highlighter.getTheme(light),
        });
        check('const x = 1;\n', 'js', light);
        check('const x = 1;\n', 'js', dark);
    });

    it('never revisits completed HAST nodes on later appends', () => {
        const inputs: string[] = [];
        let completed!: Element;
        const check = comparison({
            ...highlighter,
            codeToHast(code, options) {
                inputs.push(code);
                const tree = highlighter.codeToHast(code, options);
                if (code === 'done') {
                    const pre = tree.children[0] as Element;
                    const block = pre.children[0] as Element;
                    completed = block.children[0] as Element;
                }
                return tree;
            },
        });
        check('done\na');
        // A later serialization of this node would corrupt the output.
        completed.children = [];
        check('done\nab');
        check('done\nab\nc');
        expect(inputs).toEqual(['done', 'a', 'ab', 'ab', 'c']);
    });

    it('discards uncommitted lines on a failed tail and allows retry', () => {
        let fail = true;
        const check = comparison({
            ...highlighter,
            codeToHast(code, options) {
                if (fail && code === 'bad') throw new Error('tail');
                return highlighter.codeToHast(code, options);
            },
        });
        check('a\n');
        expect(() => check('a\n/*\nbad')).toThrow('tail');
        check('a\nnext');
        expect(() => check('a\nnext\n/*\nbad')).toThrow('tail');
        fail = false;
        check('a\nnext\n/*\nbad');
        check('a\nnext\n/*\nbad\n*/');
    });
});
