import type * as vscode from 'vscode';
import { INDEX_CACHE_MAX_ENTRIES, INDEX_CACHE_MAX_RECORDS } from '../_defs';

interface Entry<T> {
    version: number;
    languageId: string;
    value: T;
    records: number;
}

// Record counts bound ordinary caches without tying reuse to source-file length.
// One oversized index is retained alone, so an unchanged large file is not reparsed on every move.
export class DocumentIndexCache<T> {
    private readonly entries = new Map<vscode.TextDocument, Entry<T>>();
    private records = 0;

    constructor(
        private readonly maxEntries = INDEX_CACHE_MAX_ENTRIES,
        private readonly maxRecords = INDEX_CACHE_MAX_RECORDS
    ) {}

    get(document: vscode.TextDocument, build: () => { value: T; records: number }): T {
        const cached = this.entries.get(document);
        if (cached?.version === document.version && cached.languageId === document.languageId) {
            this.entries.delete(document);
            this.entries.set(document, cached);
            return cached.value;
        }
        this.delete(document);
        const result = build();
        if (!document.isClosed) {
            while (this.entries.size > 0 &&
                (this.entries.size >= this.maxEntries || this.records + result.records > this.maxRecords)) {
                this.delete(this.entries.keys().next().value!);
            }
            this.entries.set(document, { ...result, version: document.version, languageId: document.languageId });
            this.records += result.records;
        }
        return result.value;
    }

    delete(document: vscode.TextDocument): void {
        const entry = this.entries.get(document);
        if (entry != null) this.records -= entry.records;
        this.entries.delete(document);
    }

    retain(documents: readonly vscode.TextDocument[]): void {
        const visible = new Set(documents);
        for (const document of this.entries.keys()) {
            if (document.isClosed || !visible.has(document)) this.delete(document);
        }
    }

    clear(): void {
        this.entries.clear();
        this.records = 0;
    }
}
