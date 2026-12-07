'use strict';

/**
 * Bambu FDM automatic orientation follows the engine's own pose: the CLI
 * exports the pose it would print, and `orient.py` applies that rotation to
 * the submitted geometry. Every degradation from that path is honest and
 * observable, and every other engine, mode, and technology is untouched.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const COMMAND_PATH = path.join(ROOT, 'app/services/slice/command.js');
const PYTHON_PATH = path.join(ROOT, 'app/config/python.js');
const INPUT_PATH = path.join(ROOT, 'app/services/slice/input-processing.js');

const originalPythonExecutable = process.env.PYTHON_EXECUTABLE;
process.env.PYTHON_EXECUTABLE = process.execPath;
test.after(() => {
    if (originalPythonExecutable === undefined) delete process.env.PYTHON_EXECUTABLE;
    else process.env.PYTHON_EXECUTABLE = originalPythonExecutable;
});

const { resolvePythonHelper } = require('../../../app/services/slice/helper-paths');
const { EVENT_NAMES, createEventEmitter } = require('../../../app/services/observability/events');

const IDENTITY = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const RX_90 = [[1, 0, 0], [0, 0, -1], [0, 1, 0]];
const HELPER_BUDGET_MS = 120000;

function installCommandMock(runCommand) {
    const paths = [COMMAND_PATH, PYTHON_PATH, INPUT_PATH];
    const originalModules = new Map(paths.map((modulePath) => [modulePath, require.cache[modulePath]]));
    require.cache[COMMAND_PATH] = {
        id: COMMAND_PATH,
        filename: COMMAND_PATH,
        loaded: true,
        exports: {
            runCommand,
            PYTHON_HELPER_TIMEOUT_MS: HELPER_BUDGET_MS,
            throwIfAborted(signal) { if (signal?.aborted) throw signal.reason; },
            isAbortError(error, signal) { return Boolean(signal?.aborted || error?.name === 'AbortError'); }
        }
    };
    delete require.cache[PYTHON_PATH];
    delete require.cache[INPUT_PATH];
    return () => {
        for (const [modulePath, original] of originalModules) {
            if (original) require.cache[modulePath] = original;
            else delete require.cache[modulePath];
        }
    };
}

/**
 * Drive `tryOptimizeOrientation` against a scripted command runner.
 * `bambu`: 'ok' | 'throw' | 'empty' | 'two'; `helper`: 'ok' | 'mismatch'.
 */
async function scenario(t, { engine, technology = 'FDM', mode = 'auto', bambu = 'ok', helper = 'ok', abortDuring = null,
    modelContent = 'solid model', referenceContent = 'solid reference' } = {}) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'bambu-reference-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const controller = new AbortController();
    const calls = [];
    const events = [];
    const restoreModules = installCommandMock(async (executable, args, options) => {
        calls.push({ executable, args: [...args], timeoutMs: options?.timeoutMs, signal: options?.signal });
        if (executable === 'bambu-studio') {
            if (abortDuring === 'reference') {
                controller.abort(new Error('client gone'));
                throw controller.signal.reason;
            }
            if (bambu === 'throw') {
                throw Object.assign(new Error('spawn bambu-studio ENOENT'), { code: 'ENOENT' });
            }
            const stlDirectory = path.join(args[args.indexOf('--outputdir') + 1], 'stl');
            await fsp.mkdir(stlDirectory, { recursive: true });
            if (bambu !== 'empty') await fsp.writeFile(path.join(stlDirectory, 'obj_1_model.stl'), referenceContent);
            if (bambu === 'two') await fsp.writeFile(path.join(stlDirectory, 'obj_2_model.stl'), 'solid reference');
            return { stdout: 'best:0 0 1\n', stderr: '' };
        }
        const withReference = args.length === 7;
        if (withReference && helper === 'mismatch') {
            const marker = 'ORIENTATION_REFERENCE_MISMATCH|reference triangle count differs from the submitted mesh\n';
            throw Object.assign(new Error('Command failed: exit 3'), { code: 3, stdout: marker, stderr: marker });
        }
        const outcome = mode === 'preserve' ? 'preserved' : (withReference ? 'applied' : 'unchanged');
        await fsp.writeFile(args[2], 'solid oriented');
        await fsp.writeFile(args[5], JSON.stringify({
            orientation_metadata_schema: 1,
            orientation_mode: mode,
            orientation_outcome: outcome,
            rotation_matrix: withReference ? RX_90 : IDENTITY
        }));
        return { stdout: '', stderr: '' };
    });
    t.after(restoreModules);
    const { tryOptimizeOrientation } = require(INPUT_PATH);
    const workspace = { assertContainedPath(candidate) {
        // 'header' (3.11.0): abort once the exported reference is accepted, after
        // produceReferencePose's own last abort check, before the two headers are compared.
        if (abortDuring === 'header' && /obj_1_model\.stl$/.test(candidate)) controller.abort(new Error('client gone'));
        return candidate;
    } };
    const model = path.join(root, 'model.stl');
    await fsp.writeFile(model, modelContent);
    const emitEvent = (name, data) => { events.push([name, data]); return true; };
    const run = tryOptimizeOrientation(model, technology, mode, workspace, controller.signal, { engine, emitEvent });
    return { root, model, calls, events, controller, run };
}

function orientedOf(model) {
    return model.replace(/\.stl$/i, '_oriented.stl');
}

function referenceDirectoryOf(model) {
    return model.replace(/\.stl$/i, '_bambu-orient');
}

test('the reference fallback is part of the fixed, bounded event vocabulary', () => {
    assert.ok(EVENT_NAMES.includes('orientation.reference_fallback'));
    // 3.8.2 added async.retry_alone and native.failure_detail; 3.9.0 added the
    // eleven identity/auth/runtime/export names of §4.9, 3.11.x
    // runtime.helper_zygote. Still fixed and bounded.
    assert.ok(EVENT_NAMES.length <= 48);
    const emitted = [];
    const emit = createEventEmitter({ writer: (entry) => emitted.push(entry) });
    assert.equal(emit('orientation.reference_fallback', {
        audience: 'slice', outcome: 'heuristic', error_code: 'ORIENTATION_REFERENCE_UNAVAILABLE',
        extra: { reason: 'auto', technology: 'FDM', native_kind: 'bambu', path: '/tmp/secret.stl' }
    }), true);
    assert.equal(emitted[0].event, 'orientation.reference_fallback');
    assert.equal(emitted[0].outcome, 'heuristic');
    assert.equal(emitted[0].error_code, 'ORIENTATION_REFERENCE_UNAVAILABLE');
    assert.deepEqual(emitted[0].extra, { reason: 'auto', technology: 'FDM', native_kind: 'bambu' });
});

test('Bambu FDM auto exports the engine pose first and hands it to the helper as the reference', async (t) => {
    const { model, calls, events, controller, run } = await scenario(t, { engine: 'bambu' });
    const result = await run;

    const referenceDirectory = referenceDirectoryOf(model);
    assert.deepEqual(calls.map(({ executable, args }) => [executable, args]), [
        ['bambu-studio', ['--orient', '1', '--arrange', '0', '--export-stl', '--outputdir', referenceDirectory, model]],
        [process.execPath, [resolvePythonHelper('orient.py'), model, orientedOf(model), 'FDM', 'auto',
            `${orientedOf(model)}.orientation.json`, path.join(referenceDirectory, 'stl', 'obj_1_model.stl')]]
    ]);
    assert.ok(calls.every((call) => call.signal === controller.signal && call.timeoutMs === HELPER_BUDGET_MS));
    assert.equal(result.processableFile, orientedOf(model));
    assert.equal(result.orientation.mode, 'auto');
    assert.equal(result.orientation.outcome, 'applied');
    assert.equal(result.orientation.automaticOrientationApplied, true);
    assert.deepEqual(result.orientation.automaticRotationMatrix, RX_90);
    assert.deepEqual(events, []);
});

for (const [label, bambu, errorCode] of [
    ['an unavailable Bambu executable', 'throw', 'ORIENTATION_REFERENCE_UNAVAILABLE'],
    ['an export without any STL', 'empty', 'ORIENTATION_REFERENCE_UNAVAILABLE'],
    ['an export with more than one STL', 'two', 'ORIENTATION_REFERENCE_UNAVAILABLE']
]) {
    test(`${label} degrades to the heuristic once and says so`, async (t) => {
        const { model, calls, events, run } = await scenario(t, { engine: 'bambu', bambu });
        const result = await run;

        assert.equal(calls.length, 2);
        assert.equal(calls[0].executable, 'bambu-studio');
        assert.deepEqual(calls[1].args, [resolvePythonHelper('orient.py'), model, orientedOf(model), 'FDM', 'auto',
            `${orientedOf(model)}.orientation.json`]);
        assert.equal(result.orientation.outcome, 'unchanged');
        assert.deepEqual(events, [['orientation.reference_fallback', {
            audience: 'slice',
            outcome: 'heuristic',
            error_code: errorCode,
            extra: { reason: 'auto', technology: 'FDM', native_kind: 'bambu' }
        }]]);
        assert.doesNotMatch(JSON.stringify(events), /bambu-reference-|model\.stl/);
    });
}

test('a reference the helper refuses as another mesh is discarded and the heuristic runs', async (t) => {
    const { model, calls, events, run } = await scenario(t, { engine: 'bambu', helper: 'mismatch' });
    const result = await run;

    assert.equal(calls.length, 3);
    assert.equal(calls[1].args.length, 7);
    assert.equal(calls[2].args.length, 6);
    assert.equal(result.processableFile, orientedOf(model));
    assert.equal(result.orientation.outcome, 'unchanged');
    assert.deepEqual(result.orientation.automaticRotationMatrix, IDENTITY);
    assert.equal(events.length, 1);
    assert.equal(events[0][0], 'orientation.reference_fallback');
    assert.equal(events[0][1].error_code, 'ORIENTATION_REFERENCE_MISMATCH');
});

for (const [label, options] of [
    ['the Prusa engine', { engine: 'prusa' }],
    ['the Orca engine', { engine: 'orca' }],
    ['an unspecified engine', {}],
    ['preserve mode on Bambu', { engine: 'bambu', mode: 'preserve' }],
    ['SLA on Bambu', { engine: 'bambu', technology: 'SLA' }]
]) {
    test(`${label} never asks Bambu for a reference pose`, async (t) => {
        const { calls, events, run } = await scenario(t, options);
        await run;

        assert.equal(calls.length, 1);
        assert.equal(calls[0].executable, process.execPath);
        assert.equal(calls[0].args.length, 6);
        assert.deepEqual(events, []);
    });
}

test('an abort while the reference is being exported propagates without any helper run', async (t) => {
    const { calls, events, controller, run } = await scenario(t, { engine: 'bambu', abortDuring: 'reference' });

    await assert.rejects(run, controller.signal.reason);
    assert.equal(calls.length, 1);
    assert.deepEqual(events, []);
});

test('the exported reference lives beside the submitted STL inside the workspace', () => {
    const { resolveReferencePoseDirectory, usesReferencePose, REFERENCE_POSE_ARGS } = require(INPUT_PATH);
    const contained = [];
    const workspace = { assertContainedPath(candidate) { contained.push(candidate); return candidate; } };
    assert.equal(resolveReferencePoseDirectory('/job/model.STL', workspace), '/job/model_bambu-orient');
    assert.deepEqual(contained, ['/job/model_bambu-orient']);
    assert.deepEqual([...REFERENCE_POSE_ARGS], ['--orient', '1', '--arrange', '0', '--export-stl']);
    assert.equal(usesReferencePose('FDM', 'auto', 'bambu'), true);
    assert.equal(usesReferencePose('FDM', 'preserve', 'bambu'), false);
    assert.equal(usesReferencePose('SLA', 'auto', 'bambu'), false);
    assert.equal(usesReferencePose('FDM', 'auto', 'orca'), false);
    assert.equal(usesReferencePose('FDM', 'auto', undefined), false);
});

/**
 * A binary STL declaring `count` triangles; `extraBytes` makes the length
 * disagree with the declaration (then it is not read as binary).
 */
function binaryStl(count, { extraBytes = 0, header = 'binary' } = {}) {
    const buffer = Buffer.alloc(84 + (count * 50) + extraBytes);
    buffer.write(header, 0, 'latin1');
    buffer.writeUInt32LE(count, 80);
    return buffer;
}

test('3.11.0: a reference whose binary header declares another count skips the refused helper run', async (t) => {
    // Today's path (3.10.0): the helper runs with the reference, refuses it, the heuristic runs.
    const twoRuns = await scenario(t, { engine: 'bambu', helper: 'mismatch' });
    const twoRunsResult = await twoRuns.run;
    // The same refusal decided from the two headers: one helper run.
    const oneRun = await scenario(t, { engine: 'bambu', helper: 'mismatch',
        modelContent: binaryStl(12), referenceContent: binaryStl(10) });
    const oneRunResult = await oneRun.run;

    assert.equal(twoRuns.calls.length, 3);
    assert.equal(oneRun.calls.length, 2);
    assert.equal(oneRun.calls[0].executable, 'bambu-studio');
    assert.deepEqual(oneRun.calls[1].args, [resolvePythonHelper('orient.py'), oneRun.model, orientedOf(oneRun.model), 'FDM', 'auto',
        `${orientedOf(oneRun.model)}.orientation.json`]);
    assert.equal(oneRun.calls[1].signal, oneRun.controller.signal);
    assert.equal(oneRun.calls[1].timeoutMs, HELPER_BUDGET_MS);
    assert.deepEqual(twoRuns.calls[2].args.slice(3, 5), oneRun.calls[1].args.slice(3, 5));
    // The same event, the same fields, the same error code; the same pose and outcome.
    assert.deepEqual(oneRun.events, twoRuns.events);
    assert.deepEqual(oneRun.events, [['orientation.reference_fallback', {
        audience: 'slice',
        outcome: 'heuristic',
        error_code: 'ORIENTATION_REFERENCE_MISMATCH',
        extra: { reason: 'auto', technology: 'FDM', native_kind: 'bambu' }
    }]]);
    assert.equal(oneRunResult.processableFile, orientedOf(oneRun.model));
    assert.deepEqual(oneRunResult.orientation, twoRunsResult.orientation);
});

for (const [label, modelContent, referenceContent] of [
    ['an ASCII submitted STL', 'solid model', binaryStl(10)],
    ['an ASCII reference', binaryStl(12), 'solid reference'],
    ['a submitted STL whose length disagrees with its header', binaryStl(12, { extraBytes: 1 }), binaryStl(10)],
    ['a reference whose length disagrees with its header', binaryStl(12), binaryStl(10, { extraBytes: 50 })],
    ['a reference shorter than a binary header', binaryStl(12), Buffer.alloc(83)]
]) {
    test(`3.11.0: ${label} keeps the helper's own check (two runs on a refusal)`, async (t) => {
        const { calls, events, run } = await scenario(t, { engine: 'bambu', helper: 'mismatch', modelContent, referenceContent });
        const result = await run;

        assert.equal(calls.length, 3);
        assert.equal(calls[1].args.length, 7);
        assert.equal(calls[2].args.length, 6);
        assert.equal(result.orientation.outcome, 'unchanged');
        assert.equal(events.length, 1);
        assert.equal(events[0][1].error_code, 'ORIENTATION_REFERENCE_MISMATCH');
    });
}

test('3.11.0: equal binary counts hand the reference to the helper unchanged', async (t) => {
    const { model, calls, events, run } = await scenario(t, { engine: 'bambu',
        modelContent: binaryStl(12, { header: 'solid looks ascii' }), referenceContent: binaryStl(12) });
    const result = await run;

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].args, [resolvePythonHelper('orient.py'), model, orientedOf(model), 'FDM', 'auto',
        `${orientedOf(model)}.orientation.json`, path.join(referenceDirectoryOf(model), 'stl', 'obj_1_model.stl')]);
    assert.equal(result.orientation.outcome, 'applied');
    assert.deepEqual(result.orientation.automaticRotationMatrix, RX_90);
    assert.deepEqual(events, []);
});

test('3.11.0: an abort while the headers are read starts no helper and emits nothing', async (t) => {
    const { calls, events, controller, run } = await scenario(t, { engine: 'bambu', helper: 'mismatch', abortDuring: 'header',
        modelContent: binaryStl(12), referenceContent: binaryStl(10) });
    await assert.rejects(run, controller.signal.reason);
    assert.equal(controller.signal.aborted, true);
    assert.equal(calls.length, 1, 'only the reference export ran, no helper');
    assert.equal(calls[0].executable, 'bambu-studio');
    assert.deepEqual(events, []);
});

test('3.11.0: the header rule is orient.py\'s _binary_stl_triangle_count', async (t) => {
    const { binaryStlTriangleCount } = require(INPUT_PATH);
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'binary-stl-count-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const cases = [
        ['twelve', binaryStl(12), 12],
        ['zero triangles, header only', binaryStl(0), 0],
        ['solid header but binary length', binaryStl(3, { header: 'solid name' }), 3],
        ['one byte long', binaryStl(12, { extraBytes: 1 }), null],
        ['one triangle short', binaryStl(12).subarray(0, 84 + (11 * 50)), null],
        ['83 bytes', Buffer.alloc(83), null],
        ['empty', Buffer.alloc(0), null],
        ['ascii', Buffer.from('solid x\nendsolid x\n'), null],
        ['largest count in a short file', (() => { const buffer = Buffer.alloc(84); buffer.writeUInt32LE(0xFFFFFFFF, 80); return buffer; })(), null]
    ];
    for (const [label, content, expected] of cases) {
        const file = path.join(root, `${label.replace(/\W+/g, '_')}.stl`);
        await fsp.writeFile(file, content);
        assert.equal(await binaryStlTriangleCount(file), expected, label);
    }
    assert.equal(await binaryStlTriangleCount(path.join(root, 'missing.stl')), null);
    assert.equal(await binaryStlTriangleCount(root), null, 'a directory');
});

test('3.11.0: binaryStlTriangleCount agrees with orient.py on the shared fixture', async (t) => {
    // tests/unit/python/test_binary_stl_count_fixture.py asserts the same expected values
    // against orient.py's _binary_stl_triangle_count, so the two rules cannot drift apart.
    const { binaryStlTriangleCount } = require(INPUT_PATH);
    const fixture = JSON.parse(await fsp.readFile(path.join(__dirname, '..', '..', 'fixtures', 'orientation', 'binary-stl-count.json'), 'utf8'));
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'binary-stl-fixture-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    assert.ok(fixture.cases.length >= 9);
    for (const [index, entry] of fixture.cases.entries()) {
        let content;
        if (typeof entry.text === 'string') {
            content = Buffer.from(entry.text, 'latin1');
        } else {
            content = Buffer.alloc(entry.length);
            content.write(entry.header.slice(0, entry.length), 0, 'latin1');
            if (entry.count !== undefined) content.writeUInt32LE(entry.count, 80);
        }
        const file = path.join(root, `case-${index}.stl`);
        await fsp.writeFile(file, content);
        assert.equal(await binaryStlTriangleCount(file), entry.expected, entry.name);
    }
});
