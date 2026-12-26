import { describe, expect, it } from 'bun:test';
import { normalizeBracketDisplayMath as normalize } from '../lib/latex-utils';

describe('mid-line bracket math', () => {
    it('keeps an unfinished tail literal, including after a complete pair', () => {
        const tail = 'repeat \\[x+y ... '.repeat(4096);
        expect(normalize(tail)).toBe(tail);
        expect(normalize('x \\[a\\]' + tail)).toBe('x \n$$\na\n$$\n' + tail);
    });

    it('resumes after a split closer and an intervening replacement', () => {
        const prefix = 'x \\[a\\] \\[b';
        expect(normalize(prefix)).toBe('x \n$$\na\n$$\n \\[b');
        expect(normalize(prefix + '\\')).toBe('x \n$$\na\n$$\n \\[b\\');
        expect(normalize('ordinary prose')).toBe('ordinary prose');
        expect(normalize(prefix + '\\]')).toBe('x \n$$\na\n$$\n$$\nb\n$$');
    });

    it('pairs the earliest opener with the first closer and keeps adjacent pairs', () => {
        expect(normalize('🙂 \\[a\\[b\\]\\[\\]tail')).toBe(
            '🙂 \n$$\na\\[b\n$$\n$$\n$$\ntail'
        );
    });

    it('keeps quoted multiline math distinct from inline math and fences', () => {
        expect(normalize('> \\[ a\r\n> b\\]')).toBe('> $$\n> a\n> b\n> $$');
        expect(normalize('x \\[a\rb\\]')).toBe('x \\[a\nb\\]');
        const code = '~~~\nx \\[a\\] \\[b\n~~~';
        expect(normalize(code)).toBe(code);
    });

    for (const separator of ['\u2028', '\u2029']) {
        const code = separator.charCodeAt(0).toString(16);
        it(`requires a pair on one side of U+${code} before upgrading`, () => {
            const text = 'x \\[a' + separator + 'b\\]';
            expect(normalize(text)).toBe(text);
            expect(normalize(text + '\\[c\\]')).toBe(
                'x \n$$\na' + separator + 'b\n$$\n$$\nc\n$$'
            );
        });
    }
});
