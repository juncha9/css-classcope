import type * as vscode from 'vscode';
import { DocumentIndexCache } from './document-cache';

export interface OffsetRange { start: number; end: number; }
export interface CssOccurrence extends OffsetRange { name: string; }
export interface CssClass {
    occurrences: CssOccurrence[];
    rules: OffsetRange[];
}
export interface CssIndex {
    occurrences: CssOccurrence[];
    classes: Map<string, CssClass>;
}

export const cssIndexCache = new DocumentIndexCache<CssIndex>();

export function getCssIndex(document: vscode.TextDocument): CssIndex {
    return cssIndexCache.get(document, () => scanCss(document.getText(), document.languageId === 'scss'));
}

function skipString(text: string, start: number): number {
    const quote = text[start];
    let cursor = start + 1;
    while (cursor < text.length) {
        if (text[cursor] === '\\') cursor += 2;
        else if (text[cursor++] === quote) break;
    }
    return cursor;
}

function skipInterpolation(text: string, start: number): number {
    let cursor = start + 2;
    let depth = 1;
    while (cursor < text.length && depth > 0) {
        const ch = text[cursor];
        if (ch === '"' || ch === "'") cursor = skipString(text, cursor);
        else if (text.startsWith('/*', cursor)) {
            const end = text.indexOf('*/', cursor + 2);
            cursor = end < 0 ? text.length : end + 2;
        } else {
            if (ch === '{') depth++;
            if (ch === '}') depth--;
            cursor++;
        }
    }
    return cursor;
}

function readIdentifier(text: string, start: number): { name: string; end: number } | undefined {
    if (!/[A-Za-z_\\\-\u0080-\uFFFF]/.test(text[start] ?? '')) return undefined;
    let cursor = start;
    let name = '';
    while (cursor < text.length) {
        const ch = text[cursor];
        if (/[A-Za-z0-9_\-\u0080-\uFFFF]/.test(ch)) {
            name += ch;
            cursor++;
        } else if (ch === '\\') {
            cursor++;
            if (cursor >= text.length || /[\r\n\f]/.test(text[cursor])) break;
            let hex = '';
            while (hex.length < 6 && /[0-9a-fA-F]/.test(text[cursor] ?? '')) hex += text[cursor++];
            if (hex.length > 0) {
                const code = parseInt(hex, 16);
                name += String.fromCodePoint(code === 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF) ? 0xFFFD : code);
                if (/\s/.test(text[cursor] ?? '')) {
                    if (text[cursor] === '\r' && text[cursor + 1] === '\n') cursor++;
                    cursor++;
                }
            } else name += text[cursor++];
        } else break;
    }
    return name.length > 0 ? { name, end: cursor } : undefined;
}

// Scan selectors and block boundaries together. Strings, comments, attribute values and
// declaration parentheses cannot create class definitions or terminate rule bodies.
export function scanCss(text: string, scss: boolean): { value: CssIndex; records: number } {
    const classes = new Map<string, CssClass>();
    const occurrences: CssOccurrence[] = [];
    const names = new Map<string, string>();
    const stack: Array<{ rule?: OffsetRange; value: boolean }> = [];
    let segmentStart = -1;
    let candidates: CssOccurrence[] = [];
    let parentheses = 0;
    let brackets = 0;
    let ruleCount = 0;
    let memberships = 0;

    function reset(): void {
        segmentStart = -1;
        candidates = [];
    }
    function intern(name: string): string {
        let copy = names.get(name);
        if (copy == null) {
            copy = Buffer.from(name, 'utf16le').toString('utf16le');
            names.set(copy, copy);
        }
        return copy;
    }

    for (let cursor = 0; cursor < text.length;) {
        const ch = text[cursor];
        if (text.startsWith('/*', cursor)) {
            const end = text.indexOf('*/', cursor + 2);
            cursor = end < 0 ? text.length : end + 2;
            continue;
        }
        if (scss && parentheses === 0 && text.startsWith('//', cursor)) {
            cursor += 2;
            while (cursor < text.length && text[cursor] !== '\n' && text[cursor] !== '\r') cursor++;
            continue;
        }
        if (/\s/.test(ch)) { cursor++; continue; }
        if (segmentStart < 0 && ch !== '}' && ch !== ';') segmentStart = cursor;
        if (ch === '"' || ch === "'") {
            cursor = skipString(text, cursor);
            continue;
        }
        if (scss && text.startsWith('#{', cursor)) {
            cursor = skipInterpolation(text, cursor);
            continue;
        }
        if (ch === '\\') { cursor += 2; continue; }
        if (ch === '(') parentheses++;
        else if (ch === ')') parentheses = Math.max(0, parentheses - 1);
        else if (ch === '[') brackets++;
        else if (ch === ']') brackets = Math.max(0, brackets - 1);
        else if (ch === '.' && brackets === 0 && !stack[stack.length - 1]?.value) {
            const identifier = readIdentifier(text, cursor + 1);
            if (identifier) {
                if (!text.startsWith('#{', identifier.end)) {
                    candidates.push({ start: cursor, end: identifier.end, name: intern(identifier.name) });
                }
                cursor = identifier.end;
                continue;
            }
        } else if (parentheses === 0 && brackets === 0) {
            if (ch === '{') {
                const start = segmentStart < 0 ? cursor : segmentStart;
                const head = text.slice(start, cursor);
                const value = !!stack[stack.length - 1]?.value || /^(?:--[\w-]+|\$[\w-]+)\s*:/.test(head);
                const isRule = !value && head.trimStart()[0] !== '@';
                let rule: OffsetRange | undefined;
                if (isRule && candidates.length > 0) {
                    rule = { start, end: -1 };
                    ruleCount++;
                    const seen = new Set<string>();
                    for (const occurrence of candidates) {
                        occurrences.push(occurrence);
                        let entry = classes.get(occurrence.name);
                        if (entry == null) {
                            entry = { occurrences: [], rules: [] };
                            classes.set(occurrence.name, entry);
                        }
                        entry.occurrences.push(occurrence);
                        if (!seen.has(occurrence.name)) {
                            entry.rules.push(rule);
                            memberships++;
                            seen.add(occurrence.name);
                        }
                    }
                }
                stack.push({ rule, value });
                reset();
            } else if (ch === '}') {
                const block = stack.pop();
                if (block?.rule) block.rule.end = cursor + 1;
                reset();
            } else if (ch === ';') reset();
        }
        cursor++;
    }
    return { value: { occurrences, classes }, records: occurrences.length * 2 + ruleCount + memberships };
}

export function cssClassAt(index: CssIndex, offset: number): string | undefined {
    let lo = 0;
    let hi = index.occurrences.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (index.occurrences[mid].start <= offset) lo = mid + 1;
        else hi = mid;
    }
    const occurrence = index.occurrences[lo - 1];
    return occurrence && offset <= occurrence.end ? occurrence.name : undefined;
}
