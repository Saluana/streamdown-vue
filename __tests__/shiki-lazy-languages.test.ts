import { afterEach, describe, expect, it, mock } from 'bun:test';
import type { LanguageRegistration } from 'shiki/core';
import {
    clearRegisteredShikiLanguages,
    isLazyShikiLanguage,
    registerShikiLanguages,
    unregisterShikiLanguage,
} from '../src/shiki/registry';
import {
    __resetHighlighterForTests,
    loadRegisteredShikiLanguage,
    useShikiHighlighter,
} from '../src/use-shiki-highlighter';

const grammar = (name: string): LanguageRegistration[] => [
    { name, scopeName: `source.${name}`, patterns: [], repository: {} },
];

describe('lazy Shiki languages', () => {
    afterEach(() => {
        clearRegisteredShikiLanguages();
        __resetHighlighterForTests();
    });

    it('eager loaders run at highlighter creation, lazy ones only on first use', async () => {
        const eager = mock(async () => grammar('zzeager'));
        const lazy = mock(async () => grammar('zzlazy'));
        registerShikiLanguages([
            { id: 'zzeager', loader: eager },
            { id: 'zzlazy', loader: lazy, lazy: true, aliases: ['zzl'] },
        ]);

        const highlighter = await useShikiHighlighter();
        expect(eager).toHaveBeenCalledTimes(1);
        expect(lazy).toHaveBeenCalledTimes(0);
        expect(highlighter.getLoadedLanguages()).toContain('zzeager');
        expect(highlighter.getLoadedLanguages()).not.toContain('zzlazy');

        // The same path CodeBlock takes for a fence whose language is not loaded yet.
        expect(await loadRegisteredShikiLanguage('zzl')).toBe(true);
        expect(lazy).toHaveBeenCalledTimes(1);
        expect(highlighter.getLoadedLanguages()).toContain('zzlazy');
    });

    it('shares aliases only while pending and retries failures', async () => {
        let fail = true;
        const loader = mock(async () => {
            if (fail) throw Error('offline');
            return grammar('slow');
        });
        registerShikiLanguages([
            { id: 'slow', aliases: ['short'], loader, lazy: true },
        ]);
        expect(await loadRegisteredShikiLanguage('slow')).toBe(false);
        await useShikiHighlighter();
        expect(await loadRegisteredShikiLanguage('missing')).toBe(false);
        const pair = () =>
            ['slow', 'language-SHORT'].map(loadRegisteredShikiLanguage);
        const results = await Promise.allSettled(pair());
        expect(results.map((result) => result.status)).toEqual([
            'rejected',
            'rejected',
        ]);
        expect(loader).toHaveBeenCalledTimes(1);
        fail = false;
        expect(await Promise.all(pair())).toEqual([true, true]);
        expect(loader).toHaveBeenCalledTimes(2);
        expect(await loadRegisteredShikiLanguage('slow')).toBe(true);
        expect(loader).toHaveBeenCalledTimes(3);
    });

    it('keeps the replacement pending when an older loader settles', async () => {
        const old = Promise.withResolvers<LanguageRegistration[]>();
        const current = Promise.withResolvers<LanguageRegistration[]>();
        const loader = mock(() => current.promise);
        registerShikiLanguages([
            { id: 'slow', loader: () => old.promise, lazy: true },
        ]);
        await useShikiHighlighter();
        const first = loadRegisteredShikiLanguage('slow');
        unregisterShikiLanguage('slow');
        expect(await loadRegisteredShikiLanguage('slow')).toBe(false);
        registerShikiLanguages([{ id: 'slow', loader, lazy: true }]);
        const second = loadRegisteredShikiLanguage('slow');
        old.resolve(grammar('slow'));
        await first;
        expect(loader).toHaveBeenCalledTimes(1);
        const third = loadRegisteredShikiLanguage('slow');
        current.resolve(grammar('slow'));
        expect(await Promise.all([second, third])).toEqual([true, true]);
        expect(loader).toHaveBeenCalledTimes(1);
    });

    it('isolates canonical ids and highlighter instances with the same loader', async () => {
        const gate = Promise.withResolvers<void>();
        const loader = mock(async () => {
            await gate.promise;
            return grammar('shared');
        });
        registerShikiLanguages(
            ['one', 'two'].map((id) => ({ id, loader, lazy: true }))
        );
        const old = await useShikiHighlighter();
        const jobs = ['one', 'two'].map(loadRegisteredShikiLanguage);
        __resetHighlighterForTests();
        const current = await useShikiHighlighter();
        jobs.push(loadRegisteredShikiLanguage('one'));
        gate.resolve();
        await Promise.all(jobs);
        expect(loader).toHaveBeenCalledTimes(3);
        for (const instance of [old, current]) {
            expect(instance.getLoadedLanguages()).toContain('shared');
        }
    });

    it('ignores highlighter creation that finishes after reset', async () => {
        const gate = Promise.withResolvers<LanguageRegistration[]>();
        registerShikiLanguages([{ id: 'old', loader: () => gate.promise }]);
        const abandoned = useShikiHighlighter();
        __resetHighlighterForTests();
        unregisterShikiLanguage('old');
        registerShikiLanguages([
            { id: 'new', lazy: true, loader: async () => grammar('new') },
        ]);
        const current = await useShikiHighlighter();
        gate.resolve(grammar('old'));
        await abandoned;
        await loadRegisteredShikiLanguage('new');
        expect(current.getLoadedLanguages()).toContain('new');
    });

    it('isLazyShikiLanguage follows aliases and registration changes', () => {
        registerShikiLanguages([
            { id: 'zzeager', loader: async () => grammar('zzeager') },
            { id: 'zzlazy', loader: async () => grammar('zzlazy'), lazy: true, aliases: ['zzl'] },
        ]);
        expect(isLazyShikiLanguage('zzlazy')).toBe(true);
        expect(isLazyShikiLanguage('zzl')).toBe(true);
        expect(isLazyShikiLanguage('zzeager')).toBe(false);
        expect(isLazyShikiLanguage('unknown')).toBe(false);

        // Re-registering without the flag makes the language eager again.
        registerShikiLanguages([{ id: 'zzlazy', loader: async () => grammar('zzlazy') }]);
        expect(isLazyShikiLanguage('zzlazy')).toBe(false);

        registerShikiLanguages([{ id: 'zzlazy', loader: async () => grammar('zzlazy'), lazy: true }]);
        unregisterShikiLanguage('zzlazy');
        expect(isLazyShikiLanguage('zzlazy')).toBe(false);

        registerShikiLanguages([{ id: 'zzlazy', loader: async () => grammar('zzlazy'), lazy: true }]);
        clearRegisteredShikiLanguages();
        expect(isLazyShikiLanguage('zzlazy')).toBe(false);
    });
});
