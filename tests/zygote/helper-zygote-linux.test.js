'use strict';

/**
 * Python helper fork server (PYTHON_HELPER_ZYGOTE), Linux only: the real fork.
 *
 * Run inside the production image as its non-root user:
 *     node --test tests/zygote/helper-zygote-linux.test.js
 * Elsewhere every test is skipped with the reason printed.
 *
 * 1. Every real helper, direct vs. through the zygote, on models generated
 *    here with trimesh: identical stdout bytes, stderr bytes, exit status and
 *    output file bytes.
 * 2. Probe scripts (written under the helpers' own names into a private
 *    directory, served by a second zygote whose allowlist is that directory):
 *    process identity, exits, exceptions, timeout kill of the whole group,
 *    a self-inflicted SIGKILL, eight at once, the zygote's single thread, and
 *    a killed zygote that falls back and restarts.
 * 3. One dispatcher script under all six names (review Z3, Z4, Z6, Z8, Z11):
 *    interpreter facts, a BLAS product eight at once, a zygote started
 *    without LANG/LC_*, module globals at exit, big output, a SIGSTOPped
 *    zygote and event-loop stalls.
 *
 * Every forked call is checked to have gone through the zygote (its
 * `launches_served` counter) and no `fallback` event may appear unless the
 * test provokes exactly one (review Z1): a silent fallback is a failure.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LINUX = process.platform === 'linux';
const SKIP = LINUX ? false : `Linux only (os.fork); this is ${process.platform}`;
if (SKIP) console.log(`# helper zygote Linux tests skipped: ${SKIP}`);

// The zygote and its pipes are unref'd (the service must not wait for it), so a test that only
// awaits it would let the event loop run dry: keep one referenced timer while the file runs.
const KEEP_ALIVE = LINUX ? setInterval(() => {}, 1000) : null;
test.after(() => { if (KEEP_ALIVE) clearInterval(KEEP_ALIVE); });

const ROOT = path.resolve(__dirname, '..', '..');
const APP = path.join(ROOT, 'app');

function load() {
    const { createCommandRunner, createOomWrapper, wrapCommand } = require('../../app/services/slice/command');
    const { createHelperZygote } = require('../../app/services/slice/helper-zygote');
    const { PYTHON_EXECUTABLE } = require('../../app/config/python');
    const { isNativeKilledBySystem } = require('../../app/services/slice/errors');
    return { createCommandRunner, createOomWrapper, wrapCommand, createHelperZygote, PYTHON_EXECUTABLE, isNativeKilledBySystem };
}

function runners(zygote, extra = {}) {
    const { createCommandRunner } = load();
    const base = { telemetry: 'none', platform: 'linux', timeoutMs: 120_000, ...extra };
    return {
        direct: createCommandRunner({ ...base, helperZygote: null }),
        forked: createCommandRunner({ ...base, helperZygote: zygote })
    };
}

async function settle(promise) {
    try {
        return { ok: true, ...(await promise) };
    } catch (error) {
        return {
            ok: false, code: error.code ?? null, signal: error.signal ?? null, killed: error.killed ?? null,
            stdout: error.stdout ?? null, stderr: error.stderr ?? null, message: error.message
        };
    }
}

function processesWithMarker(marker) {
    const found = [];
    for (const entry of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
            const cmdline = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8');
            if (cmdline.includes(marker)) found.push({ pid: Number(entry), cmdline: cmdline.replace(/\0/g, ' ') });
        } catch {
            // Gone while scanning.
        }
    }
    return found;
}

function threadCount(pid) {
    return fs.readdirSync(`/proc/${pid}/task`).length;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startedZygote(options) {
    const { createHelperZygote } = load();
    const events = [];
    const zygote = createHelperZygote({ mode: 'on', emitEvent: (name, data) => events.push({ name, ...data }), ...options });
    await zygote.start();
    assert.equal(zygote.status().state, 'ready', JSON.stringify(events));
    return { zygote, events };
}

function fallbacks(events) {
    return events.filter((event) => event.outcome === 'fallback');
}

/** Run `call` and assert it was served by the zygote (one more launch served, no fallback). */
async function throughZygote(zygote, events, call, label = '') {
    const servedBefore = zygote.status().launches_served;
    const fallbacksBefore = fallbacks(events).length;
    const outcome = await settle(call());
    assert.equal(zygote.status().launches_served, servedBefore + 1, `${label}: not served by the zygote`);
    assert.equal(fallbacks(events).length, fallbacksBefore, `${label}: ${JSON.stringify(fallbacks(events))}`);
    return outcome;
}

/** Run `call` and assert the zygote was not asked at all: no launch, no fallback. */
async function notEligible(zygote, events, call, label = '') {
    const servedBefore = zygote.status().launches_served;
    const fallbacksBefore = fallbacks(events).length;
    const outcome = await settle(call());
    assert.equal(zygote.status().launches_served, servedBefore, `${label}: served by the zygote`);
    assert.equal(fallbacks(events).length, fallbacksBefore, `${label}: not eligible must not be a fallback`);
    return outcome;
}

function busyWait(ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* stall the event loop */ }
}

const GENERATE_FIXTURES = `
import sys, trimesh
out = sys.argv[1]
box = trimesh.creation.box(extents=(20.0, 12.0, 8.0))
box.export(out + '/box.stl')
sphere = trimesh.creation.icosphere(subdivisions=3, radius=9.0)
sphere.apply_translation((0.0, 0.0, 9.0))
sphere.export(out + '/sphere.stl')
box.export(out + '/box.obj')
scene = trimesh.Scene()
scene.add_geometry(box, node_name='a')
scene.add_geometry(sphere.copy(), node_name='b', transform=trimesh.transformations.translation_matrix((40, 0, 0)))
scene.export(out + '/two.3mf')
`;

test('every real helper gives identical bytes direct and through the zygote', { skip: SKIP, timeout: 600_000 }, async () => {
    const { PYTHON_EXECUTABLE } = load();
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'r3d-zygote-helpers-'));
    const generated = spawnSync(PYTHON_EXECUTABLE, ['-c', GENERATE_FIXTURES, work], { encoding: 'utf8' });
    assert.equal(generated.status, 0, generated.stderr);
    const { zygote, events } = await startedZygote({});
    const { direct, forked } = runners(zygote);
    const f = (name) => path.join(work, name);
    const cases = [
        { args: ['inspect_mesh.py', f('box.stl')], outputs: [] },
        { args: ['inspect_mesh.py', f('sphere.stl')], outputs: [] },
        { args: ['inspect_mesh.py', '--3mf-scope', f('two.3mf')], outputs: [] },
        { args: ['mesh2stl.py', f('box.obj'), f('out-obj.stl')], outputs: ['out-obj.stl'] },
        { args: ['mesh2stl.py', f('two.3mf'), f('out-3mf.stl')], outputs: ['out-3mf.stl'] },
        { args: ['orient.py', f('sphere.stl'), f('oriented.stl'), 'FDM', 'auto', f('orient.json')], outputs: ['oriented.stl', 'orient.json'] },
        { args: ['orient.py', f('box.stl'), f('kept.stl'), 'FDM', 'preserve', f('kept.json')], outputs: ['kept.stl', 'kept.json'] },
        { args: ['scale_model.py', f('box.stl'), f('scaled.stl'), '1.5', '1', '0.5', '0', '30', '45'], outputs: ['scaled.stl'] },
        {
            args: ['scale_model.py', f('sphere.stl'), f('placed.stl'), '1', '1', '1', '0', '0', '0', '--place-min-x', '18', '--place-min-y', '0'],
            outputs: ['placed.stl']
        },
        // Not served by the zygote (S1): a direct spawn on both paths, and no fallback event.
        { args: ['render_preview.py', f('box.stl'), f('preview.png'), '--width', '320', '--height', '240', '--caption', '20 x 12 x 8 mm'], outputs: ['preview.png'], direct: true },
        { args: ['inspect_mesh.py', f('missing.stl')], outputs: [] }
    ];
    try {
        for (const entry of cases) {
            const args = [path.join(APP, entry.args[0]), ...entry.args.slice(1)];
            const label = entry.args.join(' ');
            const one = await settle(direct(PYTHON_EXECUTABLE, args));
            const firstFiles = entry.outputs.map((name) => fs.readFileSync(f(name)));
            for (const name of entry.outputs) fs.rmSync(f(name));
            const two = entry.direct
                ? await notEligible(zygote, events, () => forked(PYTHON_EXECUTABLE, args), label)
                : await throughZygote(zygote, events, () => forked(PYTHON_EXECUTABLE, args), label);
            assert.deepEqual(two, one, label);
            entry.outputs.forEach((name, index) => {
                assert.ok(fs.readFileSync(f(name)).equals(firstFiles[index]), `${label}: ${name} bytes differ`);
            });
        }
        assert.deepEqual(fallbacks(events), []);
        assert.equal(zygote.status().launches_served, cases.filter((entry) => !entry.direct).length);
    } finally {
        zygote.stop();
        fs.rmSync(work, { recursive: true, force: true });
    }
});

/** Probe scripts under the helpers' names: the zygote serves only those names. */
const PROBES = {
    'inspect_mesh.py': `
import json, os, resource, signal, sys, threading
def handler(number):
    value = signal.getsignal(number)
    return getattr(value, '__name__', str(value))
fds = sorted(int(fd) for fd in os.listdir('/proc/self/fd'))
print(json.dumps({
    'argv': sys.argv, 'file': __file__, 'name': __name__, 'spec': repr(__spec__),
    'path0': sys.path[0], 'cwd': os.getcwd(), 'env': dict(sorted(os.environ.items())),
    'group_leader': os.getpgrp() == os.getpid(), 'session_leader': os.getsid(0) == os.getpid(),
    'handlers': {name: handler(getattr(signal, name)) for name in ('SIGINT', 'SIGTERM', 'SIGCHLD', 'SIGPIPE', 'SIGHUP', 'SIGXFSZ')},
    'mask': sorted(int(s) for s in signal.pthread_sigmask(signal.SIG_BLOCK, [])),
    'threads': threading.active_count(), 'tasks': len(os.listdir('/proc/self/task')),
    'fd_count': len(fds) - 1,
    'limits': {name: resource.getrlimit(getattr(resource, name)) for name in ('RLIMIT_NOFILE', 'RLIMIT_AS', 'RLIMIT_NPROC', 'RLIMIT_CORE', 'RLIMIT_STACK')},
    'umask': os.umask(0o022), 'nice': os.nice(0), 'flags': repr(sys.flags),
    'stdout': [sys.stdout.encoding, sys.stdout.errors, sys.stdout.line_buffering, sys.stdout.write_through],
    'stderr': [sys.stderr.encoding, sys.stderr.errors, sys.stderr.line_buffering, sys.stderr.write_through],
    'oom': open('/proc/self/oom_score_adj').read().strip(),
    'ppid': os.getppid(),
}, sort_keys=True))
sys.stderr.write('probe stderr\\n')
`,
    // orient.py: exit 3 by default, an uncaught exception with `raise`, a
    // self-inflicted SIGKILL with `sigkill`.
    'orient.py': `
import os, signal, sys
def fail():
    raise ValueError('uncaught in probe')
mode = sys.argv[1] if len(sys.argv) > 1 else 'exit'
if mode == 'raise':
    print('partial')
    fail()
if mode == 'sigkill':
    print('about to die', flush=True)
    os.kill(os.getpid(), signal.SIGKILL)
print('to stdout')
sys.stderr.write('to stderr\\n')
sys.exit(3)
`,
    'scale_model.py': `
import numpy, random, sys
print(numpy.random.random(), random.random(), sys.argv[1])
`,
    'mesh2stl.py': `
import subprocess, sys, time
subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)', sys.argv[1]])
print('started', flush=True)
time.sleep(120)
`,
};
/** The two helpers the zygote never serves (S1). */
const DIRECT_ONLY = ['cad2stl.py', 'render_preview.py'];

function probeDirectory() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r3d-zygote-probes-'));
    for (const [name, source] of Object.entries(PROBES)) fs.writeFileSync(path.join(directory, name), source.trimStart());
    // The zygote sits beside its helpers: same sys.path[0], allowlist = this directory.
    fs.copyFileSync(path.join(APP, 'helper_zygote.py'), path.join(directory, 'helper_zygote.py'));
    return directory;
}

test('probes: identity, exits, exceptions, timeouts, signals, concurrency, threads, restart', { skip: SKIP, timeout: 600_000 }, async (t) => {
    const { PYTHON_EXECUTABLE, isNativeKilledBySystem, createOomWrapper, wrapCommand } = load();
    const directory = probeDirectory();
    const oomWrapper = createOomWrapper();
    const { zygote, events } = await startedZygote({ appDir: directory, oomWrapper, wrapCommand, restartDelaysMs: [300, 300, 300] });
    const { direct, forked } = runners(zygote, { oomWrapper });
    const probe = (name) => path.join(directory, name);
    try {
        await t.test('the zygote has exactly one thread while serving', () => {
            assert.equal(threadCount(zygote.status().pid), 1);
        });

        await t.test('a forked helper is the process a direct spawn is (stdin aside)', async () => {
            const one = await direct(PYTHON_EXECUTABLE, [probe('inspect_mesh.py'), 'x', 'y z']);
            const two = await throughZygote(zygote, events, () => forked(PYTHON_EXECUTABLE, [probe('inspect_mesh.py'), 'x', 'y z']), 'identity');
            assert.equal(two.ok, true);
            assert.equal(two.stderr, one.stderr);
            const a = JSON.parse(one.stdout);
            const b = JSON.parse(two.stdout);
            // The parent is the one fact that must differ: Node for a direct
            // spawn (choom execs), the zygote's waiter for a forked helper.
            assert.equal(a.ppid, process.pid);
            assert.notEqual(b.ppid, process.pid, 'a forked helper was spawned by Node: the zygote did not serve it');
            assert.notEqual(b.ppid, zygote.status().pid, 'the helper is the waiter\'s child, not the zygote\'s');
            delete a.ppid;
            delete b.ppid;
            // stdin: a pipe Node never writes for a direct spawn, /dev/null for a forked helper.
            assert.deepEqual(b, a);
            assert.equal(b.group_leader, true);
            assert.equal(b.tasks, 1);
        });

        await t.test('sys.exit(3) and an uncaught exception end identically', async () => {
            for (const mode of ['exit', 'raise']) {
                const one = await settle(direct(PYTHON_EXECUTABLE, [probe('orient.py'), mode]));
                const two = await throughZygote(zygote, events, () => forked(PYTHON_EXECUTABLE, [probe('orient.py'), mode]), mode);
                assert.deepEqual(two, one, mode);
                assert.equal(one.ok, false);
            }
        });

        await t.test('a self-inflicted SIGKILL reads as killed by the system, as directly', async () => {
            const one = await settle(direct(PYTHON_EXECUTABLE, [probe('orient.py'), 'sigkill']));
            const two = await throughZygote(zygote, events, () => forked(PYTHON_EXECUTABLE, [probe('orient.py'), 'sigkill']), 'sigkill');
            assert.deepEqual(two, one);
            assert.equal(two.signal, 'SIGKILL');
            assert.equal(isNativeKilledBySystem({ signal: two.signal, code: two.code, killed: two.killed }), true);
        });

        await t.test('past its timeout the helper and its whole group are killed; nothing is left', async () => {
            const marker = `r3d-zygote-timeout-${process.pid}`;
            const timed = runners(zygote, { oomWrapper, timeoutMs: 3_000 });
            for (const [label, run] of [['direct', timed.direct], ['zygote', timed.forked]]) {
                const outcome = await settle(run(PYTHON_EXECUTABLE, [probe('mesh2stl.py'), `${marker}-${label}`]));
                assert.equal(outcome.code, 'ETIMEDOUT', label);
                await wait(200);
                assert.deepEqual(processesWithMarker(`${marker}-${label}`), [], `${label} left processes behind`);
            }
        });

        await t.test('an abort mid-run kills the group as directly', async () => {
            const marker = `r3d-zygote-abort-${process.pid}`;
            const controller = new AbortController();
            const running = settle(forked(PYTHON_EXECUTABLE, [probe('mesh2stl.py'), marker], { signal: controller.signal }));
            await wait(1_000);
            controller.abort();
            const outcome = await running;
            assert.equal(outcome.ok, false);
            await wait(200);
            assert.deepEqual(processesWithMarker(marker), []);
        });

        await t.test('eight at once all succeed, and each child reseeds its generators', async () => {
            const servedBefore = zygote.status().launches_served;
            const results = await Promise.all(Array.from({ length: 8 }, (_, index) => forked(PYTHON_EXECUTABLE, [probe('scale_model.py'), String(index)])));
            assert.equal(zygote.status().launches_served, servedBefore + 8);
            const lines = results.map((result) => result.stdout.trim().split(' '));
            assert.deepEqual(lines.map((parts) => parts[2]), ['0', '1', '2', '3', '4', '5', '6', '7']);
            assert.equal(new Set(lines.map((parts) => parts[0])).size, 8, 'numpy global RNG reseeded per child');
            assert.equal(new Set(lines.map((parts) => parts[1])).size, 8, 'random reseeded per child');
        });

        await t.test('no silent fallback so far', () => {
            assert.deepEqual(fallbacks(events), []);
        });

        await t.test('a killed zygote: the next call spawns directly, then the zygote is back', async () => {
            const before = zygote.status().pid;
            process.kill(before, 'SIGKILL');
            await wait(50);
            const result = await forked(PYTHON_EXECUTABLE, [probe('orient.py')]).catch((error) => error);
            assert.equal(result.code, 3);
            assert.ok(events.some((event) => event.outcome === 'restarting'));
            for (let i = 0; i < 100 && zygote.status().state !== 'ready'; i += 1) await wait(100);
            assert.equal(zygote.status().state, 'ready');
            assert.notEqual(zygote.status().pid, before);
            const again = await throughZygote(zygote, events, () => forked(PYTHON_EXECUTABLE, [probe('scale_model.py'), 'after']), 'after restart');
            assert.match(again.stdout, /after/);
            // Exactly the one fallback this test provoked: the call made while the zygote was gone.
            const provoked = fallbacks(events);
            assert.equal(provoked.length, 1, JSON.stringify(provoked));
            assert.ok(['unavailable', 'write_failed', 'starting'].includes(provoked[0].extra.reason), JSON.stringify(provoked));
        });
    } finally {
        zygote.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

/**
 * One dispatcher written under all six helper names (review Z3, Z4, Z6, Z8,
 * Z11): argv[1] picks what it does, so every name can run every check.
 */
const DISPATCH = String.raw`
import os, sys
start_modules = sorted(sys.modules)  # before this script imports anything
mode = sys.argv[1]
if mode == 'modules':
    import json
    print(json.dumps(start_modules))
elif mode == 'modules-expected':
    # What a fresh interpreter holds once it has done what the zygote does
    # before it forks: load helper_zygote.py's own imports, import the preload
    # list, read the interpreter facts, and what run_as_main imports.
    import importlib, importlib.util, json
    spec = importlib.util.spec_from_file_location('r3d_zygote_probe', sys.argv[2])
    zygote = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(zygote)
    for name in zygote.PRELOAD_MODULES:
        try:
            importlib.import_module(name)
        except Exception:
            pass
    zygote.interpreter_facts()
    # The ready message reads VmRSS through open('/proc/self/status', encoding='ascii'):
    # that codec lookup loads encodings.ascii in the zygote. It is a stdlib codec that
    # any first use of the ascii codec loads, and no helper can tell (same codec, same
    # results); it is only a sys.modules entry a fresh interpreter adds later.
    zygote.resident_bytes()
    import builtins, importlib.machinery, types, warnings
    print(json.dumps({'preload': list(zygote.PRELOAD_MODULES), 'modules': sorted(sys.modules)}))
elif mode == 'facts':
    import json, locale, signal
    if sys.argv[2:] == ['imports']:
        import numpy, trimesh, scipy.sparse, networkx, lxml.etree, PIL.Image
    def disposition(number):
        value = signal.getsignal(number)
        if value is signal.SIG_DFL:
            return 'SIG_DFL'
        if value is signal.SIG_IGN:
            return 'SIG_IGN'
        return getattr(value, '__qualname__', repr(value))
    facts = {
        'py_subnormal_operand': (5e-324 * 1.0) != 0.0,
        'py_subnormal_result': (2.2250738585072014e-308 / 2.0) != 0.0,
        'locale': locale.setlocale(locale.LC_ALL, None),
        'signals': {name: disposition(getattr(signal, name)) for name in ('SIGINT', 'SIGPIPE', 'SIGTERM', 'SIGXFSZ', 'SIGCHLD', 'SIGHUP')},
        'flags': repr(sys.flags),
        'recursion_limit': sys.getrecursionlimit(),
        'switch_interval': sys.getswitchinterval(),
        'env_lang': {key: value for key, value in sorted(os.environ.items()) if key == 'LANG' or key.startswith('LC_')},
        'fs_encoding': [sys.getfilesystemencoding(), sys.stdout.encoding, sys.flags.utf8_mode],
    }
    # Every fact above is read before this script imports numpy: in a forked
    # helper numpy is already loaded (preloaded), in a fresh one it is not, so
    # a library that switched the FPU to flush-to-zero at import shows here.
    # numpy's own view is read after importing it, in both runs alike.
    import numpy
    facts['numpy'] = [
        bool(numpy.float64(5e-324) * numpy.float64(1.0) != 0.0),
        bool(numpy.float64(2.2250738585072014e-308) / numpy.float64(2.0) != 0.0),
    ]
    facts['py_subnormal_after_numpy'] = [(5e-324 * 1.0) != 0.0, (2.2250738585072014e-308 / 2.0) != 0.0]
    print(json.dumps(facts, sort_keys=True))
elif mode == 'blas':
    import hashlib
    import numpy as np
    a = np.random.default_rng(1).random((2500, 2500))
    b = a @ a
    print(hashlib.sha256(b.tobytes()).hexdigest(), len(os.listdir('/proc/self/task')))
elif mode == 'big':
    size = int(sys.argv[2])
    stream = sys.stdout if sys.argv[3] == 'out' else sys.stderr
    line = 'r3d zygote output 0123456789abcdef\n'
    stream.write((line * (size // len(line) + 1))[:size])
    stream.flush()
elif mode == 'once':
    with open(sys.argv[2], 'a') as ledger:
        ledger.write('ran\n')
    print('once')
elif mode == 'globals':
    import tempfile
    open(sys.argv[2], 'w').write('x' * 10000)
    holder = tempfile.NamedTemporaryFile(prefix=sys.argv[3])
    holder.write(b'y' * 100)
    plain = open(sys.argv[2] + '.plain', 'w')
    plain.write('x' * 10000)
    plain.write('z' * 100)
    print('done')
else:
    sys.exit('unknown mode ' + mode)
`;

function dispatchDirectory() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r3d-zygote-dispatch-'));
    for (const name of [...Object.keys(PROBES), ...DIRECT_ONLY]) fs.writeFileSync(path.join(directory, name), DISPATCH.trimStart());
    fs.copyFileSync(path.join(APP, 'helper_zygote.py'), path.join(directory, 'helper_zygote.py'));
    return directory;
}

test('dispatcher: facts, BLAS, environment, globals, output, stops and stalls', { skip: SKIP, timeout: 900_000 }, async (t) => {
    const { PYTHON_EXECUTABLE, createOomWrapper, wrapCommand } = load();
    const directory = dispatchDirectory();
    const oomWrapper = createOomWrapper();
    const { zygote, events } = await startedZygote({ appDir: directory, oomWrapper, wrapCommand });
    const { direct, forked } = runners(zygote, { oomWrapper });
    const name = (helper) => path.join(directory, helper);
    const names = Object.keys(PROBES);
    try {
        await t.test('S1: cad2stl.py and render_preview.py always go direct, with no fallback event', async () => {
            for (const helper of DIRECT_ONLY) {
                const one = await settle(direct(PYTHON_EXECUTABLE, [name(helper), 'facts']));
                const two = await notEligible(zygote, events, () => forked(PYTHON_EXECUTABLE, [name(helper), 'facts']), helper);
                assert.equal(one.ok, true, one.stderr);
                assert.deepEqual(two, one, helper);
            }
        });

        await t.test('N1: the helper stays a zombie, holding its PID, until the service acknowledges its end', async () => {
            const held = [];
            const { zygote: holding, events: holdingEvents } = await startedZygote({
                appDir: directory, oomWrapper, wrapCommand,
                acknowledgeExit: (child, acknowledge) => held.push({ pid: child.pid, acknowledge })
            });
            try {
                const run = runners(holding, { oomWrapper });
                const outcome = await throughZygote(holding, holdingEvents, () => run.forked(PYTHON_EXECUTABLE, [name('orient.py'), 'once', path.join(directory, 'zombie-ledger.txt')]), 'held');
                assert.equal(outcome.ok, true, outcome.message);
                assert.equal(held.length, 1);
                const { pid, acknowledge } = held[0];
                const state = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '')[0];
                assert.equal(state, 'Z', 'the status was sent, the acknowledgement not yet: still a zombie');
                acknowledge();
                for (let i = 0; i < 100 && fs.existsSync(`/proc/${pid}`); i += 1) await wait(20);
                assert.equal(fs.existsSync(`/proc/${pid}`), false, 'reaped once acknowledged');
            } finally {
                holding.stop();
            }
        });

        await t.test('Z3: interpreter facts equal a fresh interpreter under each helper name', async () => {
            for (const helper of names) {
                for (const variant of [[], ['imports']]) {
                    const label = `${helper} ${variant.join(' ')}`;
                    const one = await settle(direct(PYTHON_EXECUTABLE, [name(helper), 'facts', ...variant]));
                    const two = await throughZygote(zygote, events, () => forked(PYTHON_EXECUTABLE, [name(helper), 'facts', ...variant]), label);
                    assert.equal(one.ok, true, `${label}: ${one.stderr}`);
                    assert.deepEqual(two, one, label);
                }
            }
        });

        await t.test('the one intended difference: exactly the zygote modules are already loaded', async () => {
            const helper = name('inspect_mesh.py');
            const fresh = await settle(direct(PYTHON_EXECUTABLE, [helper, 'modules']));
            const forkedRun = await throughZygote(zygote, events, () => forked(PYTHON_EXECUTABLE, [helper, 'modules']), 'modules');
            const emulated = await settle(direct(PYTHON_EXECUTABLE, [helper, 'modules-expected', path.join(directory, 'helper_zygote.py')]));
            for (const run of [fresh, forkedRun, emulated]) assert.equal(run.ok, true, run.stderr);
            const freshSet = new Set(JSON.parse(fresh.stdout));
            const forkedSet = new Set(JSON.parse(forkedRun.stdout));
            const { preload, modules } = JSON.parse(emulated.stdout);
            const expected = new Set(modules);
            assert.deepEqual([...freshSet].filter((module) => !forkedSet.has(module)), [], 'a forked helper lacks a module a fresh one has');
            const extra = [...forkedSet].filter((module) => !expected.has(module)).sort();
            const missing = [...expected].filter((module) => !forkedSet.has(module)).sort();
            assert.deepEqual({ extra, missing }, { extra: [], missing: [] },
                'modules loaded in a forked helper must be exactly: fresh start + the imports of helper_zygote.py + PRELOAD_MODULES + their dependencies');
            const preloaded = [...forkedSet].filter((module) => !freshSet.has(module));
            for (const module of preload) {
                if (!freshSet.has(module)) assert.ok(forkedSet.has(module), `${module} of the preload list is not loaded`);
            }
            t.diagnostic(`modules already loaded in a forked helper: ${preloaded.length} (preload list: ${preload.join(', ')})`);
        });

        await t.test('Z4: a 2500 x 2500 BLAS product, eight at once: no hang, same hash and threads as directly', async () => {
            const reference = await settle(direct(PYTHON_EXECUTABLE, [name('inspect_mesh.py'), 'blas']));
            assert.equal(reference.ok, true, reference.stderr);
            const [hash, threads] = reference.stdout.trim().split(' ');
            const timed = runners(zygote, { oomWrapper, timeoutMs: 60_000 });
            const servedBefore = zygote.status().launches_served;
            const directRuns = await Promise.all(Array.from({ length: 8 }, () => settle(timed.direct(PYTHON_EXECUTABLE, [name('inspect_mesh.py'), 'blas']))));
            const forkedRuns = await Promise.all(Array.from({ length: 8 }, () => settle(timed.forked(PYTHON_EXECUTABLE, [name('inspect_mesh.py'), 'blas']))));
            assert.equal(zygote.status().launches_served, servedBefore + 8);
            for (const [label, runs] of [['direct', directRuns], ['zygote', forkedRuns]]) {
                runs.forEach((run, index) => {
                    assert.equal(run.ok, true, `${label} #${index}: ${run.code} ${run.message} ${run.stderr}`);
                    const [runHash, runThreads] = run.stdout.trim().split(' ');
                    assert.equal(runHash, hash, `${label} #${index}: product differs`);
                    assert.equal(runThreads, threads, `${label} #${index}: thread count differs from a direct run`);
                });
            }
            t.diagnostic(`BLAS threads per process: ${threads}`);
        });

        await t.test('Z8: module globals end as at a normal interpreter exit', async () => {
            const work = fs.mkdtempSync(path.join(os.tmpdir(), 'r3d-zygote-globals-'));
            try {
                const outcome = {};
                for (const label of ['direct', 'zygote']) {
                    const target = path.join(work, `${label}.txt`);
                    const prefix = `r3d-z8-${process.pid}-${label}-`;
                    const call = () => (label === 'direct' ? direct : forked)(PYTHON_EXECUTABLE, [name('mesh2stl.py'), 'globals', target, prefix]);
                    const run = label === 'zygote' ? await throughZygote(zygote, events, call, 'globals') : await settle(call());
                    outcome[label] = {
                        run,
                        file: fs.readFileSync(target, 'utf8'),
                        plain: fs.readFileSync(`${target}.plain`, 'utf8'),
                        leftovers: fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith(prefix))
                    };
                }
                assert.deepEqual(outcome.zygote, outcome.direct);
                assert.equal(outcome.direct.file, 'x'.repeat(10000));
                assert.equal(outcome.direct.plain, 'x'.repeat(10000) + 'z'.repeat(100));
                assert.deepEqual(outcome.direct.leftovers, []);
            } finally {
                fs.rmSync(work, { recursive: true, force: true });
            }
        });

        await t.test('Z11: 900 KB and 50 MB on stdout and stderr under the default maxBuffer', async () => {
            const defaults = runners(zygote, { oomWrapper });
            for (const size of [900 * 1024, 50 * 1024 * 1024]) {
                for (const stream of ['out', 'err']) {
                    const label = `${size} B on std${stream}`;
                    const one = await settle(defaults.direct(PYTHON_EXECUTABLE, [name('scale_model.py'), 'big', String(size), stream]));
                    const two = await throughZygote(zygote, events, () => defaults.forked(PYTHON_EXECUTABLE, [name('scale_model.py'), 'big', String(size), stream]), label);
                    assert.equal(two.ok, one.ok, label);
                    assert.equal(two.code, one.code, label);
                    assert.equal(two.signal, one.signal, label);
                    assert.equal(two.killed, one.killed, label);
                    assert.equal(two.message, one.message, label);
                    assert.ok(two.stdout === one.stdout, `${label}: stdout bytes differ (${two.stdout?.length} vs ${one.stdout?.length})`);
                    assert.ok(two.stderr === one.stderr, `${label}: stderr bytes differ (${two.stderr?.length} vs ${one.stderr?.length})`);
                    t.diagnostic(`${label}: ok=${one.ok} code=${one.code} signal=${one.signal}`);
                }
            }
        });

        await t.test('Z11: a zygote SIGSTOPped for 4 s with a launch in flight never runs the script twice', async () => {
            const work = fs.mkdtempSync(path.join(os.tmpdir(), 'r3d-zygote-once-'));
            const ledger = path.join(work, 'ledger.txt');
            const pid = zygote.status().pid;
            const fallbacksBefore = fallbacks(events).length;
            try {
                process.kill(pid, 'SIGSTOP');
                const resume = wait(4_000).then(() => process.kill(pid, 'SIGCONT'));
                const outcome = await settle(forked(PYTHON_EXECUTABLE, [name('orient.py'), 'once', ledger]));
                await resume;
                await wait(2_000);
                assert.equal(outcome.ok, true, outcome.message);
                assert.equal(fs.readFileSync(ledger, 'utf8'), 'ran\n', 'the script ran exactly once');
                const provoked = fallbacks(events).slice(fallbacksBefore);
                assert.deepEqual(provoked.map((event) => event.extra.reason), ['launch_timeout']);
                assert.equal(zygote.status().state, 'ready');
                assert.equal(zygote.status().pid, pid);
                // And it serves again afterwards.
                await throughZygote(zygote, events, () => forked(PYTHON_EXECUTABLE, [name('orient.py'), 'once', ledger]), 'after SIGCONT');
                await wait(500);
                assert.equal(fs.readFileSync(ledger, 'utf8'), 'ran\nran\n');
            } finally {
                try { process.kill(pid, 'SIGCONT'); } catch { /* gone */ }
                fs.rmSync(work, { recursive: true, force: true });
            }
        });

        await t.test('Z11: six 4 s event-loop stalls during launches do not end in restart_limit', async () => {
            const fallbacksBefore = fallbacks(events).length;
            const servedBefore = zygote.status().launches_served;
            const pid = zygote.status().pid;
            for (let round = 0; round < 6; round += 1) {
                const running = settle(forked(PYTHON_EXECUTABLE, [name('scale_model.py'), 'facts']));
                for (let hop = 0; hop < 1000 && zygote.status().in_flight_launches === 0; hop += 1) await null;
                assert.equal(zygote.status().in_flight_launches, 1, `round ${round}: the launch is in flight during the stall`);
                busyWait(4_000);
                const outcome = await running;
                assert.equal(outcome.ok, true, `round ${round}: ${outcome.message}`);
            }
            const provoked = fallbacks(events).slice(fallbacksBefore);
            assert.deepEqual(provoked, [], 'a stall of our own loop is never the zygote\'s fault');
            assert.equal(zygote.status().launches_served, servedBefore + 6);
            assert.equal(zygote.status().state, 'ready');
            assert.equal(zygote.status().pid, pid, 'never replaced as stuck');
            assert.ok(!events.some((event) => event.extra?.reason === 'restart_limit'));
        });
    } finally {
        zygote.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('Z6: a zygote started without LANG and LC_* still serves, identically', { skip: SKIP, timeout: 300_000 }, async () => {
    const { PYTHON_EXECUTABLE, createOomWrapper, wrapCommand } = load();
    const { createChildEnvironment } = require('../../app/services/slice/child-environment');
    const withoutLocale = (env, platform) => {
        const child = createChildEnvironment(env, platform);
        for (const key of Object.keys(child)) if (key === 'LANG' || key.startsWith('LC_')) delete child[key];
        return child;
    };
    const directory = dispatchDirectory();
    const oomWrapper = createOomWrapper();
    const { zygote, events } = await startedZygote({ appDir: directory, oomWrapper, wrapCommand, createChildEnvironment: withoutLocale });
    const { direct, forked } = runners(zygote, { oomWrapper, createChildEnvironment: withoutLocale });
    try {
        const helper = path.join(directory, 'inspect_mesh.py');
        for (const variant of [[], ['imports']]) {
            const one = await settle(direct(PYTHON_EXECUTABLE, [helper, 'facts', ...variant]));
            const two = await throughZygote(zygote, events, () => forked(PYTHON_EXECUTABLE, [helper, 'facts', ...variant]), `no locale ${variant}`);
            assert.equal(one.ok, true, one.stderr);
            assert.deepEqual(two, one);
        }
        assert.deepEqual(fallbacks(events), []);
    } finally {
        zygote.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('the helper paths command.js passes are canonical (no not_canonical refusal in this tree)', { skip: SKIP }, () => {
    const { APPLICATION_ROOT, HELPER_NAMES, resolvePythonHelper } = require('../../app/services/slice/helper-paths');
    // The tree as this test found it, wherever it is mounted (/app, /work, ...).
    assert.equal(APPLICATION_ROOT, fs.realpathSync(APP), 'command.js and this test see different app directories');
    assert.equal(fs.realpathSync(APPLICATION_ROOT), APPLICATION_ROOT,
        `the app directory ${APPLICATION_ROOT} is reached through a symlink (real path ${fs.realpathSync(APPLICATION_ROOT)}): the zygote would refuse every helper as not_canonical`);
    for (const helper of HELPER_NAMES) {
        const passed = resolvePythonHelper(helper);
        assert.equal(fs.realpathSync(passed), passed, `${helper}: ${passed} is not its real path`);
    }
    const zygoteScript = path.join(APPLICATION_ROOT, 'helper_zygote.py');
    assert.equal(fs.realpathSync(zygoteScript), zygoteScript);
});
