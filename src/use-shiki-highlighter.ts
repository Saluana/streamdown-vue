import {
    createHighlighterCore,
    type HighlighterCore,
    type LanguageInput,
    type ThemeInput,
} from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import githubLight from '@shikijs/themes/github-light';
import githubDark from '@shikijs/themes/github-dark';
import {
    getRegisteredLanguageIds,
    hasRegisteredLanguages,
    isLazyShikiLanguage,
    resolveLanguageInputs,
} from './shiki/registry';
import { isRemoteLanguageLoader } from './shiki/cdn';

let highlighter: HighlighterCore | null = null;
let highlighterPromise: Promise<HighlighterCore> | null = null;

const pendingLanguages = new Map<
    string,
    { loader: LanguageInput; promise: Promise<boolean> }
>();

const themes: ThemeInput[] = [githubLight, githubDark];

let regexEngine: ReturnType<typeof createJavaScriptRegexEngine> | null = null;
const ensureEngine = () => {
    if (!regexEngine) {
        regexEngine = createJavaScriptRegexEngine();
    }
    return regexEngine;
};

const prepareLanguageInputs = (): LanguageInput[] => {
    if (!hasRegisteredLanguages()) {
        console.warn(
            '[streamdown-vue] No Shiki languages are registered. Code blocks will render without syntax highlighting.'
        );
        return [];
    }

    const ids = getRegisteredLanguageIds();
    const { inputs, missing, resolved } = resolveLanguageInputs(ids);

    if (missing.length) {
        console.warn(
            `[streamdown-vue] Some requested Shiki languages are not registered: ${missing.join(
                ', '
            )}`
        );
    }

    // Remote (CDN) and `lazy: true` grammars are loaded on first use by CodeBlock
    // through loadRegisteredShikiLanguage instead of at highlighter creation.
    return inputs.filter(
        (input, index) =>
            !isRemoteLanguageLoader(input) &&
            !isLazyShikiLanguage(resolved[index]!)
    );
};

export function __resetHighlighterForTests(): void {
    highlighter = null;
    highlighterPromise = null;
    pendingLanguages.clear();
}

export async function loadRegisteredShikiLanguage(
    lang: string
): Promise<boolean> {
    const instance = highlighter;
    if (!instance) return false;
    const { inputs, resolved } = resolveLanguageInputs([lang]);
    const id = resolved[0];
    const loader = inputs[0];
    if (!id || !loader) return false;

    const pending = pendingLanguages.get(id);
    if (pending?.loader === loader) return pending.promise;

    // Publish before invoking user loaders, which may themselves request a grammar.
    const promise = Promise.resolve()
        .then(() => instance.loadLanguage(loader))
        .then(() => true)
        .finally(() => {
            // A replacement registration or reset may have started a newer load.
            if (pendingLanguages.get(id)?.promise === promise) {
                pendingLanguages.delete(id);
            }
        });
    pendingLanguages.set(id, { loader, promise });
    return promise;
}

export async function useShikiHighlighter(): Promise<HighlighterCore> {
    if (!highlighterPromise) {
        const langs = prepareLanguageInputs();
        const creation = createHighlighterCore({
            themes,
            langs,
            engine: ensureEngine(),
        }).then((instance) => {
            if (highlighterPromise === creation) highlighter = instance;
            return instance;
        });
        highlighterPromise = creation;
    }
    return await highlighterPromise;
}
