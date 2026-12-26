import {
    defineComponent,
    h,
    onMounted,
    onBeforeUnmount,
    ref,
    watch,
} from 'vue';
import type { HighlighterCore } from 'shiki/core';
import type { PropType } from 'vue';
import CopyButton from './CopyButton';
import DownloadButton from './DownloadButton';
import {
    useShikiHighlighter,
    loadRegisteredShikiLanguage,
} from '../use-shiki-highlighter';
import type { ShikiThemeConfig, CodeHighlightInput } from '../types';
import { createStreamingHighlighter } from '../shiki/streaming';
import { patchCodeHtml } from './patch-code-html';
import {
    CODE_BLOCK_META_KEY,
    GLOBAL_CODE_BLOCK_ACTIONS,
    type CodeBlockAction,
} from './codeblock-context';
import { provide, inject } from 'vue';

const escapeHtml = (value: string): string =>
    value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

const renderPlainCode = (
    code: string,
    language: string,
    showLineNumbers: boolean,
    selectable: boolean,
): string => {
    const escapedLanguage = escapeHtml(language);
    const langClass = escapedLanguage ? `language-${escapedLanguage}` : '';
    const preClasses = [langClass];
    if (!selectable) preClasses.push('select-none');

    const codeInner = showLineNumbers
        ? code
              .split(/\r?\n/)
              .map(
                  (line, index) =>
                      `<span class="line"><span class="code-line-number select-none opacity-60 pr-4 text-xs" data-line-number data-streamdown="code-line-number">${
                          index + 1
                      }</span>${escapeHtml(line)}</span>`,
              )
              .join('\n')
        : escapeHtml(code);

    const preClassAttr = preClasses.filter(Boolean).length
        ? ` class="${preClasses.join(' ')}"`
        : '';
    const codeClassAttr = langClass ? ` class="${langClass}"` : '';

    return `<pre data-streamdown="pre"${preClassAttr}><code data-streamdown="code"${codeClassAttr}>${codeInner}</code></pre>`;
};

export default defineComponent({
    name: 'CodeBlock',
    props: {
        code: { type: String, required: true },
        highlight: {
            type: Function as PropType<
                (input: CodeHighlightInput) => Promise<string>
            >,
            default: undefined,
        },
        language: { type: String, default: '' },
        theme: {
            type: [String, Object] as PropType<ShikiThemeConfig>,
            default: undefined,
        },
        showLineNumbers: { type: Boolean, default: false },
        selectable: { type: Boolean, default: true },
        // Array of extra action components (or render functions) appended to header right side.
        actions: { type: Array as () => CodeBlockAction[], default: () => [] },
        // Hide built-in copy or download buttons if user wants total control.
        hideCopy: { type: Boolean, default: false },
        hideDownload: { type: Boolean, default: false },
    },
    setup(props, { attrs, slots }) {
        // Keep code visible immediately on both SSR and client-only mounts. Lazy
        // grammars can then replace this escaped plaintext once their chunk loads.
        const initialHtml = renderPlainCode(
            props.code,
            props.language,
            props.showLineNumbers,
            props.selectable,
        );
        const html = ref(initialHtml);
        const body = ref<HTMLElement | null>(null);
        watch(
            html,
            (value) => {
                if (body.value) patchCodeHtml(body.value, value);
            },
            { flush: 'post' },
        );
        // Provide code & language for nested buttons
        provide(CODE_BLOCK_META_KEY, {
            get code() {
                return props.code;
            },
            get language() {
                return props.language;
            },
        } as any);
        const globalActions = inject(GLOBAL_CODE_BLOCK_ACTIONS, [] as any[]);
        let media: MediaQueryList | null = null;
        let render: () => Promise<void> = async () => {};
        // token to avoid race condition when rapid streaming updates trigger overlapping async renders
        let renderToken = 0;
        let committedToken = 0;
        let disposed = false;
        let contextRevision = 0;
        let highlighted: {
            input: CodeHighlightInput;
            raw: string;
            highlighter?: HighlighterCore;
        } | null = null;
        let incremental:
            ReturnType<typeof createStreamingHighlighter> | undefined;
        const currentTheme = (): ShikiThemeConfig => {
            const theme =
                props.theme ||
                (media?.matches ? 'github-dark' : 'github-light');
            return typeof theme === 'string'
                ? theme
                : { light: theme.light, dark: theme.dark };
        };
        const sameContext = (input: CodeHighlightInput) =>
            input.language === (props.language || 'txt') &&
            JSON.stringify(input.theme) === JSON.stringify(currentTheme());

        const stripPreBackground = (s: string): string => {
            // remove inline background declarations from <pre style="..."> attributes
            return s.replace(
                /(<pre[^>]*style=")([^"]*)("[^>]*>)/g,
                (m, p1, style, p3) => {
                    const cleaned = style
                        .split(/;\s*/)
                        .filter(
                            (decl: string) =>
                                decl &&
                                !/background(-color)?\s*:/.test(
                                    decl.toLowerCase(),
                                ),
                        )
                        .join('; ');
                    return `${p1}${cleaned}${p3}`.replace(/style=""/, '');
                },
            );
        };

        const addLineNumbers = (s: string): string => {
            if (!props.showLineNumbers) return s;
            // naive approach: find each <span class="line"> occurrence
            let lineNo = 0;
            return s.replace(/<span class="line(.*?)">/g, (match, rest) => {
                lineNo += 1;
                return `<span class="line${rest}"><span class="code-line-number select-none opacity-60 pr-4 text-xs" data-line-number data-streamdown="code-line-number">${lineNo}</span>`;
            });
        };

        const ensureSelectable = (s: string): string => {
            if (props.selectable) return s;
            return s.replace(/<pre\b([^>]*)>/, (_match, attrs: string) => {
                const withClass = /\bclass="/.test(attrs)
                    ? attrs.replace(/\bclass="/, 'class="select-none ')
                    : `${attrs} class="select-none"`;
                return `<pre${withClass}>`;
            });
        };

        const processOutput = (raw: string): string => {
            const base = ensureSelectable(
                addLineNumbers(stripPreBackground(raw)),
            );
            return addDataStreamdown(base);
        };

        const addDataStreamdown = (s: string): string => {
            // Add data-streamdown to <pre> and <code> inside block output if missing
            const withPre = s.replace(
                /<pre(?![^>]*data-streamdown=)/g,
                '<pre data-streamdown="pre"',
            );
            const withCode = withPre.replace(
                /<code(?![^>]*data-streamdown=)/g,
                '<code data-streamdown="code"',
            );
            return withCode;
        };

        const injectDualThemeStyles = () => {
            if (typeof document !== 'undefined') {
                const styleId = 'streamdown-dual-theme-styles';
                if (!document.getElementById(styleId)) {
                    const style = document.createElement('style');
                    style.id = styleId;
                    style.textContent = `
                        html.dark .shiki-themes, html.dark .shiki-themes span {
                            color: var(--shiki-dark) !important;
                            font-style: var(--shiki-dark-font-style) !important;
                            font-weight: var(--shiki-dark-font-weight) !important;
                            text-decoration: var(--shiki-dark-text-decoration) !important;
                        }
                        @media (prefers-color-scheme: dark) {
                            html:not(.light) .shiki-themes,
                            html:not(.light) .shiki-themes span {
                                color: var(--shiki-dark) !important;
                                font-style: var(--shiki-dark-font-style) !important;
                                font-weight: var(--shiki-dark-font-weight) !important;
                                text-decoration: var(--shiki-dark-text-decoration) !important;
                            }
                        }
                    `;
                    document.head.appendChild(style);
                }
            }
        };

        const refreshHtml = () => {
            const snapshot = highlighted;
            if (
                snapshot &&
                sameContext(snapshot.input) &&
                props.code.startsWith(snapshot.input.code)
            ) {
                if (snapshot.input.code === props.code) {
                    html.value = processOutput(snapshot.raw);
                    return;
                }
                // Keep completed highlighted lines and render the mutable suffix
                // as escaped text. A slow job must never hide the newest tokens.
                const parts = snapshot.raw.match(
                    /^(<pre\b[^>]*><code\b[^>]*>)([\s\S]*)(<\/code><\/pre>)$/,
                );
                if (parts) {
                    const count = (snapshot.input.code.match(/\n/g) || [])
                        .length;
                    const boundary = snapshot.input.code.lastIndexOf('\n') + 1;
                    const prefix = parts[2]!.split('\n').slice(0, count);
                    const tail = props.code
                        .slice(boundary)
                        .split(/\r?\n/)
                        .map(
                            (line) =>
                                `<span class="line">${escapeHtml(line)}</span>`,
                        );
                    html.value = processOutput(
                        parts[1] + [...prefix, ...tail].join('\n') + parts[3],
                    );
                    return;
                }
            }
            html.value = renderPlainCode(
                props.code,
                props.language,
                props.showLineNumbers,
                props.selectable,
            );
        };

        const doHighlight = async () => {
            const token = ++renderToken;
            const revision = contextRevision;
            const input: CodeHighlightInput = {
                code: props.code,
                language: props.language || 'txt',
                theme: currentTheme(),
            };
            try {
                let raw: string;
                let builtIn: HighlighterCore | undefined;
                if (props.highlight) {
                    raw = await props.highlight(input);
                } else if (
                    highlighted &&
                    sameContext(highlighted.input) &&
                    incremental &&
                    highlighted.highlighter
                        ?.getLoadedLanguages()
                        .includes(input.language)
                ) {
                    // A warm append can commit before Vue patches the body.
                    // Skip building and parsing a temporary plaintext tail.
                    builtIn = highlighted.highlighter;
                    raw = incremental(input);
                } else {
                    const highlighter = await useShikiHighlighter();
                    if (disposed || token !== renderToken) return;
                    if (
                        !highlighter
                            .getLoadedLanguages()
                            .includes(input.language)
                    ) {
                        await loadRegisteredShikiLanguage(input.language);
                        // Only the latest built-in job needs to tokenize the full input.
                        if (disposed || token !== renderToken) return;
                    }
                    incremental ??= createStreamingHighlighter(highlighter);
                    raw = incremental(input);
                    builtIn = highlighter;
                }
                // Appends may overtake this job; a completed prefix is still useful.
                // Replacements, context changes and teardown must invalidate it.
                if (
                    !disposed &&
                    revision === contextRevision &&
                    token > committedToken &&
                    sameContext(input) &&
                    props.code.startsWith(input.code)
                ) {
                    committedToken = token;
                    highlighted = { input, raw, highlighter: builtIn };
                    refreshHtml();
                }
            } catch {
                if (
                    !disposed &&
                    revision === contextRevision &&
                    token === renderToken
                )
                    refreshHtml();
            }
        };

        onMounted(() => {
            injectDualThemeStyles();
            if (
                typeof window !== 'undefined' &&
                typeof window.matchMedia === 'function'
            ) {
                media = window.matchMedia('(prefers-color-scheme: dark)');
                media.addEventListener('change', doHighlight);
            }
            render = doHighlight;
            render();
        });

        // Re-highlight when code / language / theme changes (progressive streaming updates)
        watch(
            () =>
                [
                    props.code,
                    props.language,
                    JSON.stringify(props.theme),
                    props.highlight,
                ] as const,
            (next, previous) => {
                if (
                    !next[0].startsWith(previous[0]) ||
                    next
                        .slice(1)
                        .some((value, index) => value !== previous[index + 1])
                ) {
                    contextRevision++;
                    highlighted = null;
                }
                render();
                // Pending jobs still need an immediate escaped preview.
                if (committedToken !== renderToken) refreshHtml();
            },
            { flush: 'post' },
        );

        watch(() => [props.showLineNumbers, props.selectable], refreshHtml, {
            flush: 'post',
        });
        onBeforeUnmount(() => {
            disposed = true;
            contextRevision++;
            highlighted = null;
            incremental = undefined;
            if (media) media.removeEventListener('change', render);
        });
        return () => {
            // Outer container ensures padding does not cause absolute buttons to clip
            return h(
                'div',
                {
                    class: 'group rounded-md border bg-gray-50 dark:bg-gray-800 overflow-hidden',
                    'data-streamdown': 'code-block',
                    ...attrs,
                },
                [
                    // Header bar (language + copy) always visible; stable height avoids layout shift
                    h(
                        'div',
                        {
                            class: 'flex items-center justify-between text-xs px-2 py-1 border-b border-gray-200 dark:border-gray-700 bg-gray-100 dark:bg-gray-900 gap-2',
                            'data-streamdown': 'code-block-header',
                        },
                        [
                            props.language
                                ? h(
                                      'span',
                                      {
                                          class: 'px-1 py-0.5 rounded bg-gray-200 dark:bg-gray-700 font-mono text-[10px] leading-none tracking-wide',
                                          'data-streamdown': 'code-lang',
                                      },
                                      props.language,
                                  )
                                : h('span', {
                                      class: 'h-4',
                                      'data-streamdown': 'code-lang-empty',
                                  }),
                            h(
                                'div',
                                {
                                    class: 'flex items-center gap-1',
                                    'data-streamdown': 'code-actions',
                                },
                                [
                                    // user supplied actions (prop)
                                    ...props.actions.map((A: any, idx) =>
                                        h(A, {
                                            key: idx,
                                            code: props.code,
                                            language: props.language,
                                        }),
                                    ),
                                    // global injected actions
                                    ...globalActions.map((A: any, idx) =>
                                        h(A, {
                                            key: `g-${idx}`,
                                            code: props.code,
                                            language: props.language,
                                        }),
                                    ),
                                    // slot based actions (<template #actions>)
                                    ...(slots.actions ? slots.actions() : []),
                                    !props.hideDownload
                                        ? h(DownloadButton, {
                                              floating: false,
                                              'data-streamdown':
                                                  'download-button',
                                          })
                                        : null,
                                    !props.hideCopy
                                        ? h(CopyButton, {
                                              floating: false,
                                              'data-streamdown': 'copy-button',
                                          })
                                        : null,
                                ].filter(Boolean),
                            ),
                        ],
                    ),
                    // Code body
                    h('div', {
                        ref: body,
                        // Vue owns the initial/SSR content; subsequent code updates
                        // patch this private subtree without replacing stable lines.
                        innerHTML: initialHtml,
                        class: 'px-4 py-3 overflow-x-auto',
                        'data-streamdown': 'code-body',
                    }),
                ],
            );
        };
    },
});
