const assert = require('node:assert/strict');
const {test} = require('node:test');
const {createHarness, createDocument, createEditor} = require('./helpers/extension.cjs');

const tsx = (name = 'one') => `import styles from './Button.module.css';\nconst View = () => <div className={styles.${name}}>content</div>;`;
const css = '.one { color: red; }\n.two { color: blue; }';
const classes = (h, doc) => h.lib.getCurrentClassNames(doc, doc.positionAt(doc.text.indexOf('styles.') + 8), 'styles');
function pair() {
    return [createEditor(createDocument(tsx())), createEditor(createDocument(css, 'Button.module.css', 'css'), '.one')];
}
function harness(t) {
    const h = createHarness();
    t.after(() => h.dispose());
    return h;
}

test('index cache reuses unchanged documents and reparses changed content', t => {
    const h = harness(t), doc = createDocument(tsx());
    assert.deepEqual(classes(h, doc), ['one']);
    classes(h, doc);
    assert.equal(h.counters.parses, 1);
    doc.setText(tsx('two'));
    assert.deepEqual(classes(h, doc), ['two']);
    assert.equal(h.counters.parses, 2);
});

test('reopening a URI at the same version cannot reuse an old index', t => {
    const h = harness(t);
    assert.deepEqual(classes(h, createDocument(tsx('one'))), ['one']);
    assert.deepEqual(classes(h, createDocument(tsx('two'))), ['two']);
});

test('index cache evicts least recently used documents at its entry limit', t => {
    const h = harness(t);
    const docs = Array.from({length: h.defs.INDEX_CACHE_MAX_ENTRIES + 1}, (_, i) => createDocument(tsx(), `File${i}.tsx`));
    for (const doc of docs.slice(0, -1)) classes(h, doc);
    classes(h, docs[0]);
    classes(h, docs.at(-1));
    classes(h, docs[0]);
    assert.equal(h.counters.parses, docs.length);
    classes(h, docs[1]);
    assert.equal(h.counters.parses, docs.length + 1);
});

test('large unchanged sources reuse their derived index without a source-length cutoff', t => {
    const h = harness(t);
    const huge = createDocument(tsx() + ' '.repeat(1024 * 1024), 'Huge.tsx');
    classes(h, huge); classes(h, huge);
    assert.equal(h.counters.parses, 1);
    assert.equal(huge.reads, 1);
});

test('index cache uses a record budget and retains one oversized index alone', t => {
    const h = harness(t);
    const {DocumentIndexCache} = h.load('src/_libs/document-cache.ts');
    const cache = new DocumentIndexCache(4, 10);
    const a = createDocument('a'), b = createDocument('b'), huge = createDocument('huge');
    let builds = 0;
    const read = (doc, records) => cache.get(doc, () => ({value: ++builds, records}));
    assert.equal(read(a, 6), 1);
    assert.equal(read(b, 6), 2);
    assert.equal(read(b, 6), 2);
    assert.equal(read(a, 6), 3);
    assert.equal(read(huge, 100), 4);
    assert.equal(read(huge, 100), 4);
    assert.equal(read(a, 6), 5);
});

test('cache cleanup releases hidden, invalidated, and all cached documents', t => {
    const h = harness(t), a = createDocument(tsx(), 'A.tsx'), b = createDocument(tsx(), 'B.tsx');
    classes(h, a); classes(h, b);
    h.lib.retainDocumentIndexes([b]);
    classes(h, b);
    assert.equal(h.counters.parses, 2);
    classes(h, a);
    h.lib.invalidateDocumentIndexes(a);
    classes(h, a);
    assert.equal(h.counters.parses, 4);
    h.lib.clearDocumentIndexes();
    classes(h, b);
    assert.equal(h.counters.parses, 5);
});

test('no visible counterpart means no parsing, text reads, filesystem calls, or decorations', t => {
    const h = harness(t), [editor] = pair();
    h.activate([editor]);
    for (let i = 0; i < 20; i++) { h.select(editor); h.flush(); }
    assert.deepEqual(h.counters, {parses: 0, stats: 0, opens: 0});
    assert.equal(editor.document.reads, 0);
    assert.equal(editor.calls.length, 0);
});

test('CSS without a visible counterpart also avoids reading document text', t => {
    const h = harness(t), [, editor] = pair();
    h.activate([editor]);
    assert.equal(editor.document.reads, 0);
    assert.deepEqual(h.counters, {parses: 0, stats: 0, opens: 0});
});

test('moving inside one JSX element only applies decorations once per editor', t => {
    const h = harness(t), [source, style] = pair();
    h.activate([source, style]);
    for (let i = 0; i < 20; i++) {
        source.moveTo('content', i % 4);
        h.select(source); h.flush();
    }
    assert.equal(source.calls.length, 1);
    assert.equal(style.calls.length, 1);
    assert.equal(style.document.reads, 1);
    assert.equal(h.counters.parses, 1);
    assert.equal(h.counters.stats, 0);
});

test('changing classes updates both sides without clearing them first', t => {
    const h = harness(t), [source, style] = pair();
    source.document.setText("import styles from './Button.module.css';\nconst View = () => <><div className={styles.one}/><div className={styles.two}/></>;");
    source.moveTo('styles.one');
    h.activate([source, style]);
    source.moveTo('styles.two'); h.select(source); h.flush();
    assert.equal(source.calls.length, 2);
    assert.equal(style.calls.length, 2);
    assert.equal(style.calls.at(-1).ranges[0].start.line, 1);
    assert.ok([...source.calls, ...style.calls].every(call => call.ranges.length > 0));
});

test('switching direction with the same class reuses the applied result', t => {
    const h = harness(t), [source, style] = pair();
    h.activate([source, style]);
    h.vscode.window.activeTextEditor = style;
    h.events.active.fire(style);
    assert.equal(source.calls.length, 1);
    assert.equal(style.calls.length, 1);
});

test('clearing touches only previously decorated editors and happens once', t => {
    const h = harness(t), [source, style] = pair();
    const unrelated = createEditor(createDocument('hello', 'notes.txt', 'plaintext'), null);
    h.activate([source, style, unrelated]);
    h.vscode.window.activeTextEditor = unrelated;
    h.events.active.fire(unrelated);
    h.select(unrelated); h.flush();
    assert.equal(unrelated.calls.length, 0);
    assert.equal(source.calls.length, 2);
    assert.equal(style.calls.length, 2);
    assert.deepEqual(style.calls.at(-1).ranges, []);
});

test('editing either document refreshes ranges even without a cursor move', t => {
    const h = harness(t), [source, style] = pair();
    h.activate([source, style]);
    style.document.setText('\n' + css);
    h.events.change.fire({document: style.document, contentChanges: [{}]}); h.flush();
    assert.equal(style.calls.at(-1).ranges[0].start.line, 1);
    assert.equal(source.calls.length, 1);
    assert.equal(h.counters.parses, 1);
    source.document.setText(tsx('two'));
    h.events.change.fire({document: source.document, contentChanges: [{}]}); h.flush();
    assert.equal(style.calls.at(-1).ranges[0].start.line, 2);
    assert.equal(h.counters.parses, 2);
});

test('hiding and closing documents evicts their indexes and reopening refreshes highlights', t => {
    const h = harness(t), [source, style] = pair();
    h.activate([source, style]);
    h.vscode.window.visibleTextEditors = [style];
    h.events.visible.fire([style]);
    h.vscode.window.visibleTextEditors = [source, style];
    h.events.visible.fire([source, style]);
    assert.equal(h.counters.parses, 2);
    source.document.isClosed = true;
    h.events.close.fire(source.document);
    source.document.isClosed = false;
    classes(h, source.document);
    assert.equal(h.counters.parses, 3);
    const reopened = createEditor(createDocument(tsx('two')), 'styles.two');
    h.vscode.window.visibleTextEditors = [reopened, style];
    h.vscode.window.activeTextEditor = reopened;
    h.events.visible.fire([reopened, style]);
    assert.equal(style.calls.at(-1).ranges[0].start.line, 1);
});

test('editor switches cancel pending selections and ignore background selections', t => {
    const h = harness(t), [source, style] = pair();
    const other = createEditor(createDocument('text', 'other.txt', 'plaintext'), null);
    h.activate([source, style, other]);
    h.select(source);
    assert.equal(h.pendingTimers, 1);
    h.vscode.window.activeTextEditor = other;
    h.events.active.fire(other);
    h.select(source);
    assert.equal(h.pendingTimers, 0);
    h.flush();
    assert.deepEqual(style.calls.at(-1).ranges, []);
});

test('changing highlight color recreates the decoration and reapplies current ranges', t => {
    const h = harness(t), [source, style] = pair();
    h.activate([source, style]);
    const old = style.calls[0].decoration;
    h.events.config.fire({affectsConfiguration: () => true});
    assert.equal(old.disposed, true);
    assert.notEqual(style.calls.at(-1).decoration, old);
    assert.equal(style.calls.length, 2);
});

test('deactivation cancels timers and clears the index cache', t => {
    const h = harness(t), [source, style] = pair();
    h.activate([source, style]); h.select(source);
    h.extension.deactivate(); h.flush();
    assert.equal(h.pendingTimers, 0);
    assert.equal(source.calls.length, 1);
    classes(h, source.document);
    assert.equal(h.counters.parses, 2);
});

test('visible counterparts prefer TSX over JSX regardless of editor order', t => {
    const h = harness(t), [source, style] = pair();
    const jsx = createEditor(createDocument(tsx(), 'Button.jsx', 'javascriptreact'));
    h.activate([jsx, source, style], style);
    assert.equal(jsx.calls.length, 0);
    assert.equal(source.calls.length, 1);
});

test('JSX with an SCSS counterpart is highlighted without filesystem access', t => {
    const h = harness(t);
    const source = createEditor(createDocument(tsx().replace('.css', '.scss'), 'Button.jsx', 'javascriptreact'));
    const style = createEditor(createDocument(css, 'Button.module.scss', 'scss'), '.one');
    h.activate([source, style]);
    assert.equal(source.calls.length, 1);
    assert.equal(style.calls.length, 1);
    assert.equal(h.counters.stats, 0);
});

test('Hover and Go to Definition still resolve CSS files that are not visible', async t => {
    const h = harness(t), [source, style] = pair();
    h.disk.set(style.document.uri.toString(), style.document);
    h.activate([source]);
    const position = source.document.positionAt(source.document.text.indexOf('styles.one') + 8);
    const hover = await h.providers.hover.provideHover(source.document, position);
    const definitions = await h.providers.definition.provideDefinition(source.document, position);
    assert.match(hover.contents.value, /\.one \{ color: red; \}/);
    assert.equal(definitions.length, 1);
    assert.equal(definitions[0].uri.toString(), style.document.uri.toString());
    assert.equal(h.counters.opens, 1);
    assert.equal(h.counters.parses, 1);
});
