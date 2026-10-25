// Repeatable CPU/retained-heap checks using a mock VS Code API and the real TypeScript parser.
// Debounce wait, IPC, UI rendering and cold TypeScript loading are not timed.
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {parseArgs} = require('node:util');
const {performance} = require('node:perf_hooks');
const {Session} = require('node:inspector');
const {createHarness, createDocument, createEditor} = require('./helpers/extension.cjs');

const {values} = parseArgs({options: {
    baseline: {type: 'string'},
    worker: {type: 'boolean'},
    rows: {type: 'string'},
    'source-root': {type: 'string'},
}});
const root = path.resolve(__dirname, '..');
const median = values => +values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(3);

async function runCase() {
    const h = createHarness({sourceRoot: values['source-root'] || root});
    const rows = Number(values.rows);
    const text = "import styles from './Button.module.css';\nconst View = () => <>\n" +
        '<div className={styles.one}>content</div>\n'.repeat(rows) + '</>;';
    const doc = createDocument(text);
    const position = doc.positionAt(text.lastIndexOf('content'));
    const compilerLoadsBeforeAnalysis = h.compilerLoads;
    const session = new Session();
    session.connect();
    // Inspector collection finishes weak/ephemeron cleanup as well as collecting temporary parser objects.
    const collect = () => new Promise((resolve, reject) =>
        session.post('HeapProfiler.collectGarbage', {}, error => error ? reject(error) : resolve()));
    await collect();
    const before = process.memoryUsage().heapUsed;
    const started = performance.now();
    h.lib.getCurrentClassNames(doc, position, 'styles');
    const initialAnalysisMs = +(performance.now() - started).toFixed(3);
    await new Promise(setImmediate);
    await collect();
    const retainedIndexMiB = +((process.memoryUsage().heapUsed - before) / 1048576).toFixed(2);
    session.disconnect();

    const source = createEditor(doc);
    source.selection.active = position;
    const style = createEditor(createDocument('.one { color: red; }', 'Button.module.css', 'css'), '.one');
    h.activate([source, style]);
    const reads = doc.reads, parses = h.counters.parses;
    const timings = [];
    for (let i = 0; i < 15; i++) {
        source.selection.active = doc.positionAt(text.lastIndexOf('content') + i % 4);
        const start = performance.now();
        h.select(source); h.flush();
        timings.push(performance.now() - start);
    }
    console.log(JSON.stringify({
        rows, characters: text.length, compilerLoadsBeforeAnalysis, initialAnalysisMs, retainedIndexMiB,
        cursorMedianMs: median(timings.slice(3)),
        parsesFor15Moves: h.counters.parses - parses, fullTextReadsFor15Moves: doc.reads - reads,
        highlightCalls: source.calls.length + style.calls.length,
    }));
    h.dispose();
}

if (values.worker) {
    runCase().catch(error => { console.error(error); process.exitCode = 1; });
} else {
    console.log('Node ' + process.version + '; real parser / mock VS Code API; separate processes per case.');
    const versions = values.baseline ? [['baseline', path.resolve(values.baseline)], ['current', root]] : [['current', root]];
    for (const [label, sourceRoot] of versions) {
        for (const rows of [12000, 14000]) {
            const output = execFileSync(process.execPath, [
                __filename, '--worker', '--source-root', sourceRoot, '--rows', String(rows),
            ], {cwd: root, encoding: 'utf8'});
            console.log(JSON.stringify({label, ...JSON.parse(output)}, null, 2));
        }
    }
}
