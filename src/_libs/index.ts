import * as vscode from 'vscode';
import { currentClasses, getJsxIndex, jsxIndexCache } from './jsx-index';
import { cssClassAt, cssIndexCache, getCssIndex } from './css-index';
import type { ModuleImport } from './jsx-index';

export { currentClasses, getJsxIndex, referenceAt } from './jsx-index';
export type { ModuleImport, JsxIndex, StyleReference } from './jsx-index';

export function withAlpha(color: string, alpha: number): string {
    const match = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*[\d.]+)?\s*\)$/.exec(color);
    return match ? 'rgba(' + match[1] + ', ' + match[2] + ', ' + match[3] + ', ' + alpha + ')' : color;
}

export function moduleUri(document: vscode.TextDocument, module: ModuleImport): vscode.Uri | undefined {
    if (!module.specifier.startsWith('./') && !module.specifier.startsWith('../')) return undefined;
    return vscode.Uri.joinPath(document.uri, '..', module.specifier);
}

export function visibleDocuments(): vscode.TextDocument[] {
    return [...new Set(vscode.window.visibleTextEditors.map(editor => editor.document))]
        .filter(document => !document.isClosed);
}

export function isCssModule(document: vscode.TextDocument): boolean {
    return (document.languageId === 'css' || document.languageId === 'scss')
        && /\.module\.(css|scss)$/.test(document.uri.path);
}

export function getCssModuleImportIdentifier(document: vscode.TextDocument): string | undefined {
    return getJsxIndex(document).imports[0]?.identifier;
}

export function getCurrentClassNames(
    document: vscode.TextDocument, position: vscode.Position, identifier: string
): string[] {
    const index = getJsxIndex(document);
    const module = index.imports.findIndex(entry => entry.identifier === identifier);
    return currentClasses(index, document.offsetAt(position)).get(module) ?? [];
}

export function getClassNameAtPosition(document: vscode.TextDocument, position: vscode.Position): string | undefined {
    return cssClassAt(getCssIndex(document), document.offsetAt(position));
}

function range(document: vscode.TextDocument, start: number, end: number): vscode.Range {
    return new vscode.Range(document.positionAt(start), document.positionAt(end));
}

export function findClassRanges(document: vscode.TextDocument, name: string): vscode.Range[] {
    return (getCssIndex(document).classes.get(name)?.occurrences ?? []).map(hit => range(document, hit.start, hit.end));
}

export function extractRuleBlocks(document: vscode.TextDocument, name: string): string[] {
    const rules = getCssIndex(document).classes.get(name)?.rules ?? [];
    return rules.filter(rule => rule.end >= 0).map(rule => document.getText(range(document, rule.start, rule.end)));
}

export function findStyleRefsInTsx(
    document: vscode.TextDocument, names: readonly string[], identifier: string
): vscode.Range[] {
    const index = getJsxIndex(document);
    const module = index.imports.findIndex(entry => entry.identifier === identifier);
    const references = index.byModule[module];
    if (!references) return [];
    return [...new Set(names)].flatMap(name => references.get(name) ?? [])
        .sort((a, b) => a.start - b.start).map(hit => range(document, hit.start, hit.end));
}

export function invalidateDocumentIndexes(document: vscode.TextDocument): void {
    jsxIndexCache.delete(document);
    cssIndexCache.delete(document);
}

export function retainDocumentIndexes(documents: readonly vscode.TextDocument[]): void {
    jsxIndexCache.retain(documents);
    cssIndexCache.retain(documents);
}

export function clearDocumentIndexes(): void {
    jsxIndexCache.clear();
    cssIndexCache.clear();
}
