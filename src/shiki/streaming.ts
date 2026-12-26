import {
    hastToHtml,
    isSpecialLang,
    type GrammarState,
    type HighlighterCore,
} from 'shiki/core';
import type { Element, Root } from 'hast';
import type { CodeHighlightInput } from '../types';

const codeNode = (tree: Root) =>
    (tree.children[0] as Element).children[0] as Element;

/** A single code block's tokenizer. Release the function when its block unmounts. */
export function createStreamingHighlighter(highlighter: HighlighterCore) {
    let source = '';
    let completeLength = 0;
    let completeHtml = '';
    let state: GrammarState | undefined;
    let context: unknown[] = [];
    let previousHtml = '';

    return ({ code, language, theme }: CodeHighlightInput): string => {
        // ANSI has its own escape-state machine rather than TextMate grammar state.
        const options =
            typeof theme === 'string' ? { theme } : { themes: theme };
        if (language === 'ansi')
            return highlighter.codeToHtml(code, { lang: language, ...options });
        const nextContext = [
            language,
            isSpecialLang(language) ? null : highlighter.getLanguage(language),
            ...Object.entries(options.themes ?? { single: options.theme }).flatMap(
                ([key, name]) => [key, highlighter.getTheme(name!)],
            ),
        ];
        const next = code.replace(/\r\n/g, '\n');
        const reuse =
            next.startsWith(source) &&
            nextContext.length === context.length &&
            nextContext.every((value, index) => value === context[index]);
        if (reuse && next === source) return previousHtml;

        // Keep the previous snapshot intact if either tokenization fails.
        const start = reuse ? completeLength : 0;
        let prefix = reuse ? completeHtml : '';
        let grammarState = reuse ? state : undefined;
        const boundary = next.lastIndexOf('\n') + 1;
        if (boundary > start) {
            // Exclude the final newline: its empty line belongs to the mutable tail.
            const tree = highlighter.codeToHast(next.slice(start, boundary - 1), {
                lang: language,
                ...options,
                grammarState,
            });
            prefix += hastToHtml(codeNode(tree).children) + '\n';
            grammarState = highlighter.getLastGrammarState(tree);
        }
        const tree = highlighter.codeToHast(next.slice(boundary), {
            lang: language,
            ...options,
            grammarState,
        });
        if (prefix) {
            // Serialize the empty wrapper so even a theme attribute containing
            // </code> cannot be confused with the actual closing tag.
            const tail = codeNode(tree);
            const children = tail.children;
            tail.children = [];
            const wrapper = hastToHtml(tree);
            const end = wrapper.lastIndexOf('</code>');
            previousHtml =
                wrapper.slice(0, end) +
                prefix +
                hastToHtml(children) +
                wrapper.slice(end);
        } else {
            previousHtml = hastToHtml(tree);
        }
        context = nextContext;
        source = next;
        completeLength = boundary;
        completeHtml = prefix;
        state = grammarState;
        return previousHtml;
    };
}
