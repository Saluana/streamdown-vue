import { describe, expect, it } from 'bun:test';
import { parseIncompleteMarkdown } from '../lib/parse-incomplete-markdown';

describe('incomplete links and images', () => {
    it('uses the first opener type and trims at its last occurrence', () => {
        const prefix = '[done](url) ';
        expect(parseIncompleteMarkdown(prefix + '![a ![b [c')).toBe(
            prefix + '![a '
        );
        expect(parseIncompleteMarkdown(prefix + '[a ![b')).toBe(prefix + '[a !');
    });

    it('ignores closing brackets inside code after an opener', () => {
        const prefix = '🙂 [done](url)\r\n';
        expect(parseIncompleteMarkdown(prefix + '![a `]`')).toBe(prefix);
        expect(parseIncompleteMarkdown(prefix + '[a\n```\n]\n```')).toBe(prefix);
    });

    it('resumes repair after a long run of brackets closes', () => {
        const prefix = '['.repeat(4096) + '] ';
        expect(parseIncompleteMarkdown(prefix)).toBe(prefix);
        expect(parseIncompleteMarkdown(prefix + '[frag')).toBe(prefix);
        const complete = prefix + '[fragment](url)';
        expect(parseIncompleteMarkdown(complete)).toBe(complete);
    });
});
