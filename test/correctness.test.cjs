const assert = require('node:assert/strict');
const {test} = require('node:test');
const {createHarness, createDocument, createEditor} = require('./helpers/extension.cjs');

function harness(t) {
    const h = createHarness();
    t.after(() => h.dispose());
    return h;
}
function source(expression = 'styles.one', imports = "import styles from './Button.module.css';") {
    return createDocument(imports + '\nconst View = () => <div className={' + expression + '}>content</div>;');
}
function selected(h, document, needle = 'content') {
    return h.lib.getCurrentClassNames(document, document.positionAt(document.text.indexOf(needle)), 'styles');
}
function cssDocument(text, filename = 'Button.module.css') {
    return createDocument(text, filename, filename.endsWith('.scss') ? 'scss' : 'css');
}

test('compiler is loaded only when JSX analysis is needed', t => {
    const h = harness(t), doc = source(), editor = createEditor(doc);
    assert.equal(h.compilerLoads, 0);
    h.activate([editor]);
    h.select(editor); h.flush();
    assert.equal(h.compilerLoads, 0);
    assert.deepEqual(selected(h, doc), ['one']);
    assert.equal(h.compilerLoads, 1);
    selected(h, doc);
    assert.equal(h.compilerLoads, 1);
});

test('reference indexing excludes identifier suffixes, strings, comments and nested object properties', t => {
    const h = harness(t);
    for (const expression of ['mystyles.one', '"styles.one"', 'obj.styles.one', 'null /* styles.one */']) {
        const doc = source(expression);
        assert.deepEqual(selected(h, doc), [], expression);
        assert.deepEqual(h.lib.findStyleRefsInTsx(doc, ['one'], 'styles'), [], expression);
    }
    assert.deepEqual(selected(h, source('styles.one')), ['one']);
});

test('commented imports do not hide the real CSS Module import', t => {
    const h = harness(t);
    const doc = source('styles.one', "// import fake from './Fake.module.css';\nimport styles from './Button.module.css';");
    assert.equal(h.lib.getCssModuleImportIdentifier(doc), 'styles');
    assert.deepEqual(selected(h, doc), ['one']);
});

test('lexically shadowed imports are excluded, including declarations later in the scope', t => {
    const h = harness(t);
    const prefix = "import styles from './Button.module.css';\n";
    const cases = [
        'function View(styles) { return <div className={styles.one}>content</div>; }',
        'function View() { const result = <div className={styles.one}>content</div>; const styles = {}; return result; }',
        'function View() { const result = <div className={styles.one}>content</div>; if (true) { var styles = {}; } return result; }',
        'try {} catch (styles) { const result = <div className={styles.one}>content</div>; }',
        'for (const styles of values) { const result = <div className={styles.one}>content</div>; }',
        'const View = ({styles}) => <div className={styles.one}>content</div>;',
    ];
    for (const text of cases) {
        const doc = createDocument(prefix + text);
        assert.deepEqual(selected(h, doc), [], text);
    }
    const doc = createDocument(prefix + 'function View() { { const styles = {}; } return <div className={styles.one}>content</div>; }');
    assert.deepEqual(selected(h, doc), ['one']);
});

test('the innermost JSX element uses only its own className attribute', t => {
    const h = harness(t);
    const doc = createDocument("import styles from './Button.module.css';\n" +
        'const View = () => <div className={styles.one} render={<span className={styles.two}/>}>parent <i>child</i> tail</div>;');
    assert.deepEqual(selected(h, doc, 'parent'), ['one']);
    assert.deepEqual(selected(h, doc, 'styles.two'), ['two']);
    assert.deepEqual(selected(h, doc, 'child'), []);
    assert.deepEqual(selected(h, doc, 'tail'), ['one']);
});

test('static bracket access, templates and conditional expressions index real references', t => {
    const h = harness(t);
    const doc = source("condition ? styles['with-dash'] : styles.two");
    assert.deepEqual(selected(h, doc), ['with-dash', 'two']);
    const refs = h.lib.findStyleRefsInTsx(doc, ['with-dash', 'two'], 'styles');
    assert.deepEqual(refs.map(range => doc.getText(range)), ["styles['with-dash']", 'styles.two']);
    const template = source('\x60plain ' + '$' + '{styles.one} ' + '$' + '{styles.two}\x60');
    assert.deepEqual(selected(h, template), ['one', 'two']);
});

test('large JSX sources keep their index for repeated cursor moves', t => {
    const h = harness(t);
    const text = "import styles from './Button.module.css';\nconst View = () => <>\n" +
        '<div className={styles.one}>content</div>\n'.repeat(14000) + '</>;';
    const doc = createDocument(text), style = cssDocument('.one { color: red; }');
    const editor = createEditor(doc);
    editor.selection.active = doc.positionAt(text.lastIndexOf('content'));
    const cssEditor = createEditor(style, '.one');
    h.activate([editor, cssEditor]);
    for (let i = 0; i < 15; i++) {
        editor.selection.active = doc.positionAt(text.lastIndexOf('content') + i % 4);
        h.select(editor); h.flush();
    }
    assert.equal(h.counters.parses, 1);
    assert.equal(doc.reads, 1);
    assert.equal(style.reads, 1);
    assert.equal(cssEditor.calls.length, 1);
});

test('CSS definitions ignore comments, attribute values and declaration strings', t => {
    const h = harness(t);
    const text = '/* .one { fake: yes; } */\n.one[data-label=".fake"] { content: ".fake { }"; }\n.other { content: ".one {"; }';
    const doc = cssDocument(text);
    assert.deepEqual(h.lib.findClassRanges(doc, 'one').map(range => range.start.line), [1]);
    assert.deepEqual(h.lib.findClassRanges(doc, 'fake'), []);
    assert.equal(h.lib.getClassNameAtPosition(doc, doc.positionAt(text.indexOf('.one'))), undefined);
    assert.equal(doc.reads, 1);
});

test('CSS rule extraction respects quoted and escaped braces and deduplicates selector matches', t => {
    const h = harness(t);
    for (const body of ['content: "}"; color: blue;', 'content: "{"; color: blue;', 'content: "\\\"}"; color: blue;', '/* } { */ color: blue;']) {
        const rule = '.one, .one:hover { ' + body + ' }';
        const doc = cssDocument(rule);
        assert.deepEqual(h.lib.extractRuleBlocks(doc, 'one'), [rule]);
        assert.equal(h.lib.findClassRanges(doc, 'one').length, 2);
        assert.equal(doc.reads, 1);
    }
});

test('nested SCSS, pseudo-class arguments and CSS escapes preserve exact rule ranges', t => {
    const h = harness(t);
    const text = '// .fake { }\n.parent { @media (min-width: 1px) { &:is(.one, .two) { color: red; } } }\n' +
        '.with\\-dash, .\\31 item { color: blue; }';
    for (const newline of ['\n', '\r\n', '\r']) {
        const doc = cssDocument(text.replaceAll('\n', newline), 'Button.module.scss');
        assert.deepEqual(h.lib.findClassRanges(doc, 'fake'), []);
        assert.deepEqual(h.lib.extractRuleBlocks(doc, 'one'), ['&:is(.one, .two) { color: red; }']);
        assert.equal(h.lib.findClassRanges(doc, 'with-dash').length, 1);
        assert.equal(h.lib.findClassRanges(doc, '1item').length, 1);
    }
});

test('data URLs, custom-property blocks and interpolation do not fabricate definitions', t => {
    const h = harness(t);
    const doc = cssDocument('.one { background: url(data:image/svg+xml;{.fake{}}); --value: { .fake { x: y } }; }\n' +
        '.dynamic-#{$name} { color: red; }\n.real { color: blue; }', 'Button.module.scss');
    assert.deepEqual(h.lib.findClassRanges(doc, 'fake'), []);
    assert.deepEqual(h.lib.findClassRanges(doc, 'dynamic-'), []);
    assert.equal(h.lib.findClassRanges(doc, 'real').length, 1);
    assert.match(h.lib.extractRuleBlocks(doc, 'one')[0], /--value/);
});

test('incomplete CSS still offers selector definitions without inventing complete hover blocks', t => {
    const h = harness(t), doc = cssDocument('.one { content: "unterminated');
    assert.equal(h.lib.findClassRanges(doc, 'one').length, 1);
    assert.deepEqual(h.lib.extractRuleBlocks(doc, 'one'), []);
});

test('CSS indexes are shared by class searches and refresh after a document edit', t => {
    const h = harness(t), doc = cssDocument('.one {} .two {}');
    h.lib.findClassRanges(doc, 'one'); h.lib.findClassRanges(doc, 'two'); h.lib.extractRuleBlocks(doc, 'one');
    assert.equal(doc.reads, 1);
    doc.setText('\n.one {} .two {}');
    assert.equal(h.lib.findClassRanges(doc, 'one')[0].start.line, 1);
    assert.equal(doc.reads, 2);
});

test('actual SCSS imports win over same-basename CSS files', t => {
    const h = harness(t), doc = source('styles.one', "import styles from './Button.module.scss';");
    const editor = createEditor(doc), css = createEditor(cssDocument('.one {}'), '.one');
    const scss = createEditor(cssDocument('.one {}', 'Button.module.scss'), '.one');
    h.activate([editor, css, scss]);
    assert.equal(css.calls.length, 0);
    assert.equal(scss.calls.length, 1);
});

test('relative imports in other directories and multiple CSS Module imports are resolved independently', t => {
    const h = harness(t);
    const doc = source('styles.one + other.two', "import styles from './shared/Theme.module.css';\nimport other from './Extra.module.scss';");
    const editor = createEditor(doc);
    const theme = createEditor(cssDocument('.one {}', 'shared/Theme.module.css'), '.one');
    const extra = createEditor(cssDocument('.two {}', 'Extra.module.scss'), '.two');
    h.activate([editor, theme, extra]);
    assert.equal(theme.calls.length, 1);
    assert.equal(extra.calls.length, 1);
    assert.equal(editor.calls[0].ranges.length, 2);
    h.vscode.window.activeTextEditor = theme;
    h.events.active.fire(theme);
    assert.equal(editor.calls.at(-1).ranges.length, 1);
    assert.equal(extra.calls.at(-1).ranges.length, 0);
});

test('all split views of each matching document receive updates', t => {
    const h = harness(t), doc = source(), css = cssDocument('.one {}');
    const sourceA = createEditor(doc), sourceB = createEditor(doc);
    const styleA = createEditor(css, '.one'), styleB = createEditor(css, '.one');
    h.activate([sourceA, sourceB, styleA, styleB]);
    assert.deepEqual([sourceA, sourceB, styleA, styleB].map(editor => editor.calls.length), [1, 1, 1, 1]);
    css.setText('\n.one {}');
    h.events.change.fire({document: css, contentChanges: [{}]}); h.flush();
    assert.equal(styleA.calls.at(-1).ranges[0].start.line, 1);
    assert.equal(styleB.calls.at(-1).ranges[0].start.line, 1);
});

test('adding a split view or unrelated editor does not repaint existing highlights', t => {
    const h = harness(t), doc = source(), css = cssDocument('.one {}');
    const sourceA = createEditor(doc), styleA = createEditor(css, '.one');
    h.activate([sourceA, styleA]);
    const styleB = createEditor(css, '.one');
    h.vscode.window.visibleTextEditors.push(styleB);
    h.events.visible.fire(h.vscode.window.visibleTextEditors);
    assert.equal(styleA.calls.length, 1);
    assert.equal(styleB.calls.length, 1);
    assert.equal(doc.reads, 1);
    assert.equal(css.reads, 1);
});

test('a language close/open cycle refreshes highlights without a visible-editor event', t => {
    const h = harness(t), doc = source(), css = cssDocument('.one {}');
    const sourceEditor = createEditor(doc), styleEditor = createEditor(css, '.one');
    h.activate([sourceEditor, styleEditor]);
    css.isClosed = true;
    h.events.close.fire(css);
    assert.equal(sourceEditor.calls.at(-1).ranges.length, 0);
    const reopened = cssDocument('\n.one {}');
    styleEditor.document = reopened;
    h.events.open.fire(reopened);
    assert.equal(sourceEditor.calls.at(-1).ranges.length, 1);
    assert.equal(styleEditor.calls.at(-1).ranges[0].start.line, 1);
    assert.equal(reopened.reads, 1);
});

test('module resolution preserves URI scheme and authority', t => {
    const h = harness(t), doc = source(), css = cssDocument('.one {}');
    for (const document of [doc, css]) {
        document.uri.scheme = 'memfs';
        document.uri.authority = 'workspace';
    }
    h.activate([createEditor(doc), createEditor(css, '.one')]);
    assert.equal(h.vscode.window.visibleTextEditors[1].calls.length, 1);
    const resolved = h.lib.moduleUri(doc, h.lib.getJsxIndex(doc).imports[0]);
    assert.equal(resolved.scheme, 'memfs');
    assert.equal(resolved.authority, 'workspace');
});

test('unresolved path aliases do not fall back to unrelated sibling stylesheets', t => {
    const h = harness(t), doc = source('styles.one', "import styles from '@/Button.module.css';");
    const css = createEditor(cssDocument('.one {}'), '.one');
    h.activate([createEditor(doc), css]);
    assert.equal(css.calls.length, 0);
});

test('hover and definitions reject false references and comments', async t => {
    const h = harness(t), doc = source('mystyles.one');
    h.activate([createEditor(doc, 'mystyles.one')]);
    const position = doc.positionAt(doc.text.indexOf('mystyles.one') + 10);
    assert.equal(await h.providers.hover.provideHover(doc, position), undefined);
    assert.equal(await h.providers.definition.provideDefinition(doc, position), undefined);
    assert.equal(h.counters.opens, 0);
});

test('hover and definition share a pending document open and one CSS scan', async t => {
    const h = harness(t), doc = source(), css = cssDocument('.one { content: "}"; color: red; }');
    h.activate([createEditor(doc)]);
    let release, opens = 0;
    h.vscode.workspace.openTextDocument = () => { opens++; return new Promise(resolve => { release = resolve; }); };
    const position = doc.positionAt(doc.text.indexOf('styles.one') + 8);
    const hover = h.providers.hover.provideHover(doc, position);
    const definition = h.providers.definition.provideDefinition(doc, position);
    assert.equal(opens, 1);
    release(css);
    const [preview, locations] = await Promise.all([hover, definition]);
    assert.match(preview.contents.value, /color: red;/);
    assert.equal(locations.length, 1);
    assert.equal(css.reads, 1);
});

test('cancelled and stale hover requests do no further work after an asynchronous open', async t => {
    const h = harness(t), doc = source(), css = cssDocument('.one {}');
    h.activate([createEditor(doc)]);
    const position = doc.positionAt(doc.text.indexOf('styles.one') + 8);
    assert.equal(await h.providers.hover.provideHover(doc, position, {isCancellationRequested: true}), undefined);
    assert.equal(h.counters.parses, 0);
    let release;
    h.vscode.workspace.openTextDocument = () => new Promise(resolve => { release = resolve; });
    const cancellation = {isCancellationRequested: false};
    const cancelled = h.providers.hover.provideHover(doc, position, cancellation);
    cancellation.isCancellationRequested = true; release(css);
    assert.equal(await cancelled, undefined);
    assert.equal(css.reads, 0);
    const stale = h.providers.hover.provideHover(doc, position);
    doc.setText(doc.text + '\n'); release(css);
    assert.equal(await stale, undefined);
    assert.equal(css.reads, 0);
});

test('missing imported CSS files return no hover or definition instead of rejecting', async t => {
    const h = harness(t), doc = source();
    h.activate([createEditor(doc)]);
    const position = doc.positionAt(doc.text.indexOf('styles.one') + 8);
    assert.equal(await h.providers.hover.provideHover(doc, position), undefined);
    assert.equal(await h.providers.definition.provideDefinition(doc, position), undefined);
});
