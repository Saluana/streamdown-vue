import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Element } from 'hast';
import { createHighlighterCore, type HighlighterCore } from 'shiki/core';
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
        check(first + '<img onerror="alert(1)">\n', 'plaintext');
        check('\x1b[31mred\n', 'ansi');
        check('\x1b[31mred\nmore\x1b[0m', 'ansi');
        check(first);
        comparison()(first);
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
