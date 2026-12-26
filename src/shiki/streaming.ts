import {
    hastToHtml,
    isSpecialLang,
    type GrammarState,
    type HighlighterCore,
} from 'shiki/core';
import type { Comment, Root } from 'hast';
import type { CodeHighlightInput } from '../types';

// Only classic Shiki line trees can be joined across tokenization calls.
function classicBlock(tree: Root, source: string) {
    const pre = tree.children[0];
    if (
        tree.children.length !== 1 ||
        pre?.type !== 'element' ||
        pre.tagName !== 'pre' ||
        pre.children.length !== 1
    ) return;
    const block = pre.children[0];
    if (block?.type !== 'element' || block.tagName !== 'code') return;

    // Match one span per source line, separated by literal newlines.
    let index = 0;
    let offset = 0;
    while (true) {
        const line = block.children[index++];
        if (
            line?.type !== 'element' ||
            line.tagName !== 'span' ||
            line.properties?.class !== 'line'
        ) return;
        const newline = source.indexOf('\n', offset);
        if (newline < 0) break;
        const separator = block.children[index++];
        if (separator?.type !== 'text' || separator.value !== '\n') return;
        offset = newline + 1;
    }
    if (index !== block.children.length) return;
    return { pre, block };
}

const slot: Comment = { type: 'comment', value: 'streamdown-prefix' };
const marker = hastToHtml(slot);

/** A single code block's tokenizer. Release the function when its block unmounts. */
export function createStreamingHighlighter(highlighter: HighlighterCore) {
    let cache: {
        source: string;
        context: unknown[];
        boundary: number;
        prefix: string;
        grammarState: GrammarState | undefined;
        html: string;
    } | undefined;

    return ({ code, language, theme }: CodeHighlightInput): string => {
        // ANSI has its own escape-state machine rather than TextMate grammar state.
        const options =
            typeof theme === 'string' ? { theme } : { themes: theme };
        const fullRender = () => {
            const html = highlighter.codeToHtml(code, { lang: language, ...options });
            cache = undefined;
            return html;
        };
        if (language === 'ansi') return fullRender();
        const grammar = isSpecialLang(language) ? null : highlighter.getLanguage(language);
        const context = [
            language,
            grammar,
            ...Object.entries(options.themes ?? { single: options.theme }).flatMap(
                ([key, name]) => [key, name, highlighter.getTheme(name!)],
            ),
        ];
        const next = code.replace(/\r\n/g, '\n');
        // A second normalization by Shiki would swallow a literal CR in CR CR LF.
        if (next.includes('\r\n')) return fullRender();
        const previous = cache;
        const reuse =
            previous &&
            next.startsWith(previous.source) &&
            context.length === previous.context.length &&
            context.every((value, index) => value === previous.context[index])
                ? previous
                : undefined;
        if (reuse && next === reuse.source) return reuse.html;

        // Keep the previous snapshot intact if either tokenization fails.
        const start = reuse?.boundary ?? 0;
        let prefix = reuse?.prefix ?? '';
        let grammarState = reuse?.grammarState;
        const boundary = next.lastIndexOf('\n') + 1;
        if (boundary > start) {
            // Exclude the final newline: its empty line belongs to the mutable tail.
            const lines = next.slice(start, boundary - 1);
            const tree = highlighter.codeToHast(lines, {
                lang: language,
                ...options,
                grammarState,
            });
            const completed = classicBlock(tree, lines);
            if (!completed) return fullRender();
            prefix += hastToHtml(completed.block.children) + '\n';
            grammarState = highlighter.getLastGrammarState(tree);
            if (grammar && !grammarState) return fullRender();
        }
        const last = next.slice(boundary);
        const tree = highlighter.codeToHast(last, {
            lang: language,
            ...options,
            grammarState,
        });
        const tail = classicBlock(tree, last);
        if (!tail) return fullRender();
        let html: string;
        if (prefix) {
            // Put the slot inside code without mutating Shiki's tree. The only
            // inserted HTML is already serialized by Shiki. Reject collisions
            // (e.g. in a theme attribute) and never expand $ replacement syntax.
            const { pre, block } = tail;
            const marked = { ...block, children: [slot, ...block.children] };
            const wrapper = hastToHtml({ ...pre, children: [marked] });
            const offset = wrapper.indexOf(marker);
            if (offset < 0 || offset !== wrapper.lastIndexOf(marker))
                return fullRender();
            html =
                wrapper.slice(0, offset) +
                prefix +
                wrapper.slice(offset + marker.length);
        } else {
            html = hastToHtml(tree);
        }
        cache = { source: next, context, boundary, prefix, grammarState, html };
        return html;
    };
}
