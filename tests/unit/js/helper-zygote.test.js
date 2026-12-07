'use strict';

/**
 * Python helper fork server (PYTHON_HELPER_ZYGOTE, 3.11.x): everything that
 * does not need a real fork. A fake zygote process and in-memory connection
 * pairs drive the full launch protocol on every platform; the real fork is
 * exercised by tests/zygote/*.test.js on Linux.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough, duplexPair } = require('node:stream');
const {
    FALLBACK_REASONS,
    HELLO_LENGTH,
    MAX_REQUEST_LINE_BYTES,
    ZYGOTE_HELPER_NAMES,
    createHelperZygote,
    createStatusParser,
    decodeControlLine,
    encodeLaunchRequest,
    environmentDigest,
    factsDifference,
    parseHello,
    resolveHelperZygoteMode,
    signalName
} = require('../../../app/services/slice/helper-zygote');
const { createCommandRunner } = require('../../../app/services/slice/command');
const { APPLICATION_ROOT, HELPER_NAMES } = require('../../../app/services/slice/helper-paths');
const { isNativeKilledBySystem } = require('../../../app/services/slice/errors');

// The zygote's timers and handles are unref'd (the service must never wait for it): keep one
// referenced timer while this file runs, or a test that only awaits them lets the loop run dry.
const KEEP_ALIVE = setInterval(() => {}, 1000);
test.after(() => clearInterval(KEEP_ALIVE));

const PYTHON = '/usr/bin/python3';
const INSPECT = path.join(APPLICATION_ROOT, 'inspect_mesh.py');
const CHILD_ENV = Object.freeze({ PATH: '/bin', PYTHONUNBUFFERED: '1' });
const LAUNCH_TAG = 'a'.repeat(32);
/** What `helper_zygote.py --facts` prints for a fresh interpreter (no numpy loaded). */
const FRESH_FACTS = Object.freeze({
    py_subnormal_operand: true,
    py_subnormal_result: true,
    locale: 'C.UTF-8',
    signals: { SIGINT: 'default_int_handler', SIGPIPE: 'SIG_IGN', SIGTERM: 'SIG_DFL', SIGXFSZ: 'SIG_IGN', SIGCHLD: 'SIG_DFL' },
    flags: 'sys.flags(debug=0)',
    recursion_limit: 1000,
    switch_interval: 0.005,
    int_max_str_digits: 4300
});
/** The zygote's facts: the same, plus numpy's view of the FPU. */
const ZYGOTE_FACTS = Object.freeze({ ...FRESH_FACTS, numpy_subnormal_operand: true, numpy_subnormal_result: true });

test('the switch is on only for exactly "on"; off, unset and empty are quiet', () => {
    assert.deepEqual(resolveHelperZygoteMode({}), { mode: 'off', valid: true });
    assert.deepEqual(resolveHelperZygoteMode({ PYTHON_HELPER_ZYGOTE: '' }), { mode: 'off', valid: true });
    assert.deepEqual(resolveHelperZygoteMode({ PYTHON_HELPER_ZYGOTE: 'off' }), { mode: 'off', valid: true });
    assert.deepEqual(resolveHelperZygoteMode({ PYTHON_HELPER_ZYGOTE: 'on' }), { mode: 'on', valid: true });
    assert.deepEqual(resolveHelperZygoteMode({ PYTHON_HELPER_ZYGOTE: ' ON ' }), { mode: 'on', valid: true });
    for (const garbage of ['1', 'true', 'yes', 'enabled', 'onn']) {
        assert.deepEqual(resolveHelperZygoteMode({ PYTHON_HELPER_ZYGOTE: garbage }), { mode: 'off', valid: false }, garbage);
    }
});

test('the default is off in the shipped example configuration', () => {
    const example = fs.readFileSync(path.join(APPLICATION_ROOT, '..', '.env.example'), 'utf8');
    assert.match(example, /^PYTHON_HELPER_ZYGOTE=off$/m);
});

test('a launch request encodes to one JSON line and refuses malformed fields', () => {
    const line = encodeLaunchRequest({ id: 7, token: LAUNCH_TAG, script: INSPECT, argv: ['/w/a.stl'], cwd: '/app', env: { A: 1 } });
    assert.ok(line.endsWith('\n'));
    assert.equal(line.indexOf('\n'), line.length - 1);
    assert.deepEqual(JSON.parse(line), { id: 7, token: LAUNCH_TAG, script: INSPECT, argv: ['/w/a.stl'], cwd: '/app', env: { A: '1' } });
    const base = { id: 1, token: LAUNCH_TAG, script: INSPECT, argv: [], cwd: '/app', env: {} };
    for (const broken of [
        { id: -1 }, { id: 1.5 }, { token: 'A'.repeat(32) }, { token: 'a'.repeat(31) }, { script: 'inspect_mesh.py' },
        { argv: [1] }, { argv: 'x' }, { cwd: '' }, { env: null }, { argv: ['a\0b'] }, { env: { A: 'x\0' } }
    ]) {
        assert.throws(() => encodeLaunchRequest({ ...base, ...broken }), TypeError, JSON.stringify(broken));
    }
    assert.deepEqual(decodeControlLine('{"id":3,"ok":true}'), { id: 3, ok: true });
    for (const garbage of ['', 'x', '[1]', 'null', '7']) assert.equal(decodeControlLine(garbage), null, garbage);
});

test('a hello is 32 hex characters and one kind letter', () => {
    assert.equal(HELLO_LENGTH, 33);
    assert.deepEqual(parseHello(Buffer.from(`${LAUNCH_TAG}o`)), { token: LAUNCH_TAG, kind: 'stdout' });
    assert.deepEqual(parseHello(Buffer.from(`${LAUNCH_TAG}e`)), { token: LAUNCH_TAG, kind: 'stderr' });
    assert.deepEqual(parseHello(Buffer.from(`${LAUNCH_TAG}s`)), { token: LAUNCH_TAG, kind: 'status' });
    for (const bad of [`${LAUNCH_TAG}x`, `${'A'.repeat(32)}o`, `${LAUNCH_TAG}`, `${LAUNCH_TAG}oo`, `${'g'.repeat(32)}o`]) {
        assert.equal(parseHello(Buffer.from(bad)), null, bad);
    }
});

test('the status stream parses a PID, an exit code or a signal, and nothing else', () => {
    const parser = createStatusParser();
    assert.deepEqual(parser.push('P 42'), []);
    assert.deepEqual(parser.push('31\nX 3\n'), [{ type: 'pid', pid: 4231 }, { type: 'exit', code: 3 }]);
    assert.deepEqual(createStatusParser().push('S 9\n'), [{ type: 'signal', signal: 'SIGKILL' }]);
    assert.deepEqual(createStatusParser().push('S 15\n'), [{ type: 'signal', signal: 'SIGTERM' }]);
    for (const bad of ['Q 1\n', 'P x\n', 'P 1\n', 'S 999\n', 'X\n', `${'1'.repeat(80)}`]) {
        const events = createStatusParser().push(bad);
        assert.equal(events.at(-1)?.type, 'invalid', JSON.stringify(bad));
    }
    assert.equal(signalName(9), 'SIGKILL');
    assert.equal(signalName(1.5), null);
});

test('the environment digest ignores key order only and matches the zygote\'s algorithm', () => {
    assert.equal(environmentDigest({ A: '1', B: '2' }), environmentDigest({ B: '2', A: '1' }));
    assert.notEqual(environmentDigest({ A: '1' }), environmentDigest({ A: '2' }));
    assert.notEqual(environmentDigest({ A: '1' }), environmentDigest({ A: '1', B: '' }));
    assert.notEqual(environmentDigest({ AB: '' }), environmentDigest({ A: 'B' }));
    // sha256 of "A\0" "1\0" "B\0" "2\0" (keys sorted by UTF-8 bytes; "_" 0x5F sorts after "B").
    const expected = require('node:crypto').createHash('sha256').update(Buffer.from('A\x001\x00B\x002\x00_\x00x\x00')).digest('hex');
    assert.equal(environmentDigest({ _: 'x', B: '2', A: '1' }), expected);
    // Non-ASCII keys sort by bytes, not by UTF-16 code units.
    const bytes = require('node:crypto').createHash('sha256')
        .update(Buffer.concat([Buffer.from('Ａ\x00a\x00', 'utf8'), Buffer.from('\u{1F600}\x00b\x00', 'utf8')])).digest('hex');
    assert.equal(environmentDigest({ '\u{1F600}': 'b', 'Ａ': 'a' }), bytes);
});

test('interpreter facts: equal facts pass, numpy is held against plain floats, any difference is named', () => {
    assert.equal(factsDifference(FRESH_FACTS, ZYGOTE_FACTS), null);
    assert.equal(factsDifference(FRESH_FACTS, { ...ZYGOTE_FACTS, numpy_subnormal_result: false }), 'numpy_subnormal_result');
    assert.equal(factsDifference(FRESH_FACTS, { ...ZYGOTE_FACTS, py_subnormal_operand: false }), 'py_subnormal_operand');
    assert.equal(factsDifference(FRESH_FACTS, { ...ZYGOTE_FACTS, locale: 'en_US.UTF-8' }), 'locale');
    assert.equal(factsDifference(FRESH_FACTS, {
        ...ZYGOTE_FACTS, signals: { ...FRESH_FACTS.signals, SIGINT: 'SIG_IGN' }
    }), 'signals.SIGINT');
    assert.equal(factsDifference(FRESH_FACTS, { ...ZYGOTE_FACTS, recursion_limit: 3000 }), 'recursion_limit');
    assert.equal(factsDifference(FRESH_FACTS, { ...ZYGOTE_FACTS, unknown_fact: 1 }), 'unknown_fact');
    const { locale, ...withoutLocale } = ZYGOTE_FACTS;
    assert.ok(locale);
    assert.equal(factsDifference(FRESH_FACTS, withoutLocale), 'locale');
    assert.equal(factsDifference(null, ZYGOTE_FACTS), 'facts');
    assert.equal(factsDifference(FRESH_FACTS, undefined), 'facts');
});

test('every fallback reason is a bounded label', () => {
    for (const reason of FALLBACK_REASONS) assert.match(reason, /^[a-z_]{1,32}$/);
});

test('the zygote serves four helpers, the same on both sides; cad2stl and render_preview are not among them', () => {
    const source = fs.readFileSync(path.join(APPLICATION_ROOT, 'helper_zygote.py'), 'utf8');
    const block = /\nHELPER_NAMES = \(([\s\S]*?)\)/.exec(source)[1];
    const names = [...block.matchAll(/'([a-z0-9_]+\.py)'/g)].map((match) => match[1]).sort();
    assert.deepEqual(names, [...ZYGOTE_HELPER_NAMES].sort());
    assert.deepEqual([...ZYGOTE_HELPER_NAMES].sort(), ['inspect_mesh.py', 'mesh2stl.py', 'orient.py', 'scale_model.py']);
    for (const name of ZYGOTE_HELPER_NAMES) assert.ok(HELPER_NAMES.has(name), name);
    // Modules only the two direct helpers import are not preloaded.
    const preload = /\nPRELOAD_MODULES = \(([\s\S]*?)\)/.exec(source)[1];
    for (const name of ['gmsh', 'PIL', 'argparse', 'struct']) assert.doesNotMatch(preload, new RegExp(`'${name}[.']`), name);
});

test('eligibility: only the zygote interpreter running a fixed helper by its absolute path', () => {
    const zygote = createHelperZygote({ mode: 'on', platform: 'linux', pythonExecutable: PYTHON });
    for (const name of HELPER_NAMES) {
        assert.equal(zygote.eligible(PYTHON, [path.join(APPLICATION_ROOT, name)]), ZYGOTE_HELPER_NAMES.includes(name), name);
    }
    assert.equal(zygote.eligible(PYTHON, [INSPECT, '--3mf-scope', '/w/a.3mf']), true);
    for (const [executable, args] of [
        ['/usr/local/bin/python3', [INSPECT]],
        [PYTHON, ['inspect_mesh.py']],
        [PYTHON, [path.join(APPLICATION_ROOT, 'export_3mf.py')]],
        [PYTHON, [path.join(APPLICATION_ROOT, 'helper_zygote.py')]],
        [PYTHON, [path.join(APPLICATION_ROOT, '..', 'app', 'inspect_mesh.py').replace('app', 'app/../app')]],
        [PYTHON, ['/tmp/inspect_mesh.py']],
        [PYTHON, [INSPECT, 3]],
        [PYTHON, []],
        ['/opt/bambu/bambu-studio', ['--export-stl']]
    ]) {
        assert.equal(zygote.eligible(executable, args), false, `${executable} ${JSON.stringify(args)}`);
    }
    const off = createHelperZygote({ mode: 'off', platform: 'linux', pythonExecutable: PYTHON });
    assert.equal(off.eligible(PYTHON, [INSPECT]), false);
    const windows = createHelperZygote({ mode: 'on', platform: 'win32', pythonExecutable: PYTHON });
    assert.equal(windows.eligible(PYTHON, [INSPECT]), false);
});

test('switch off or win32: start spawns nothing and says so only for a misconfiguration', async () => {
    for (const [options, expected] of [
        [{ env: {} }, []],
        [{ env: { PYTHON_HELPER_ZYGOTE: 'off' } }, []],
        [{ env: { PYTHON_HELPER_ZYGOTE: 'yes' } }, ['invalid_setting']],
        [{ env: { PYTHON_HELPER_ZYGOTE: 'on' }, platform: 'win32' }, ['unsupported_platform']]
    ]) {
        const events = [];
        let spawned = 0;
        const zygote = createHelperZygote({
            platform: 'linux', pythonExecutable: PYTHON, ...options,
            spawn: () => { spawned += 1; throw new Error('must not spawn'); },
            emitEvent: (name, data) => events.push({ name, ...data })
        });
        await zygote.start();
        await zygote.start();
        assert.equal(spawned, 0);
        assert.equal(await zygote.launch({ executable: PYTHON, args: [INSPECT], env: CHILD_ENV }), null);
        assert.deepEqual(events.map((event) => event.extra.reason), expected, JSON.stringify(options));
        assert.equal(zygote.status().state, 'disabled');
    }
});

/** A spawn seam whose children behave like the Python zygote, scripted by the test. */
function fakeZygoteWorld(behaviour = {}) {
    const world = {
        processes: [], connections: [], requests: [], kills: [], events: [], timers: [],
        onConnection: null
    };
    world.spawn = (file, args, options) => {
        const proc = new EventEmitter();
        proc.pid = 7000 + world.processes.length;
        proc.stdin = new PassThrough();
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.spawnArgs = { file, args, options };
        world.processes.push(proc);
        let buffered = '';
        proc.stdin.setEncoding('utf8');
        proc.stdin.on('data', (chunk) => {
            buffered += chunk;
            let newline;
            while ((newline = buffered.indexOf('\n')) !== -1) {
                const request = JSON.parse(buffered.slice(0, newline));
                buffered = buffered.slice(newline + 1);
                world.requests.push(request);
                (behaviour.onRequest || world.serve)(proc, request);
            }
        });
        setImmediate(() => {
            if (behaviour.beforeReady) behaviour.beforeReady(proc);
            if (behaviour.ready !== false) proc.stdout.write(`${JSON.stringify(Object.assign({
                event: 'ready', pid: proc.pid, rss_bytes: 150_000_000, threads: 1, extra_fds: [], preloaded: ['numpy'], failed: [],
                import_output_bytes: 0, import_output_head: '', facts: ZYGOTE_FACTS
            }, behaviour.readyFields))}\n`);
        });
        return proc;
    };
    world.listen = async (socketPath, onConnection) => {
        world.socketPath = socketPath;
        world.onConnection = onConnection;
        return { close() {} };
    };
    /** Open one connection to the service's socket and say hello. */
    world.connect = (token, kind, trailing = '') => {
        const [service, peer] = duplexPair({ allowHalfOpen: false });
        world.lastService = service;
        world.onConnection(service);
        peer.resume(); // a peer that reads, as the kernel does, so ends close
        peer.write(`${token}${kind}${trailing}`);
        world.connections.push({ token, kind, peer });
        return peer;
    };
    /** The default fake: acknowledge, then waiter + helper connect; the helper waits for `g`. */
    world.serve = (proc, request) => {
        proc.stdout.write(`${JSON.stringify({ id: request.id, ok: true })}\n`);
        const status = world.connect(request.token, 's');
        status.write(`P ${9000 + request.id}\n`);
        const stdout = world.connect(request.token, 'o');
        const stderr = world.connect(request.token, 'e');
        const helper = { request, status, stdout, stderr, released: false };
        stdout.on('data', (chunk) => {
            if (!helper.released && String(chunk) === 'g') {
                helper.released = true;
                (behaviour.onRelease || (() => {}))(helper);
            }
        });
        world.helpers = world.helpers || [];
        world.helpers.push(helper);
    };
    /** Process groups `kill(-pid, 0)` still finds (a lost helper's group that has not settled). */
    world.liveGroups = new Set();
    world.kill = (target, signal) => {
        if (signal === 0) {
            if (world.liveGroups.has(target)) return;
            throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        }
        world.kills.push([target, signal]);
    };
    world.emitEvent = (name, data) => world.events.push({ name, ...data });
    world.probes = [];
    world.probeFacts = async (command) => {
        world.probes.push(command);
        return behaviour.freshFacts === undefined ? FRESH_FACTS : behaviour.freshFacts;
    };
    return world;
}

function fallbackEvents(world) {
    return world.events.filter((event) => event.outcome === 'fallback');
}

function zygoteFor(world, overrides = {}) {
    return createHelperZygote({
        mode: 'on',
        platform: 'linux',
        pythonExecutable: PYTHON,
        createChildEnvironment: () => ({ ...CHILD_ENV }),
        spawn: world.spawn,
        listen: world.listen,
        kill: (target, signal) => world.kill(target, signal),
        emitEvent: world.emitEvent,
        probeFacts: (command) => world.probeFacts(command),
        cwd: '/srv/app',
        tmpRoot: require('node:os').tmpdir(),
        ...overrides
    });
}

function runnerFor(zygote, extra = {}) {
    const direct = [];
    const terminations = [];
    const runner = createCommandRunner({
        telemetry: 'none',
        platform: 'linux',
        timeoutMs: 60_000,
        createChildEnvironment: () => ({ ...CHILD_ENV }),
        helperZygote: zygote,
        oomWrapper: null,
        execFile: (file, args, options, callback) => {
            direct.push({ file, args, options });
            setImmediate(() => callback(null, 'direct-out', ''));
            return { pid: 4321 };
        },
        createProcessTreeTerminator: (child) => ({
            terminate: async () => { terminations.push(child.pid); }
        }),
        ...extra
    });
    return { runner, direct, terminations };
}

test('the zygote is spawned once, detached, under the wrapper, with the helpers\' environment', async () => {
    const world = fakeZygoteWorld();
    const zygote = zygoteFor(world, {
        oomWrapper: { resolve: () => ({ active: true, choomPath: '/usr/bin/choom', scoreAdj: 500 }) },
        wrapCommand: (state, file, args) => ({ file: state.choomPath, args: ['-n', String(state.scoreAdj), '--', file, ...args] })
    });
    await zygote.start();
    await zygote.start();
    assert.equal(world.processes.length, 1);
    const { file, args, options } = world.processes[0].spawnArgs;
    assert.equal(file, '/usr/bin/choom');
    assert.deepEqual(args, [
        '-n', '500', '--', PYTHON, path.join(APPLICATION_ROOT, 'helper_zygote.py'),
        '--socket', world.socketPath, '--env-sha256', environmentDigest(CHILD_ENV)
    ]);
    assert.equal(options.detached, true);
    assert.equal(options.shell, false);
    assert.equal(options.cwd, '/srv/app');
    assert.deepEqual(options.env, CHILD_ENV);
    // One fresh interpreter, started as a helper is, read the facts first.
    assert.deepEqual(world.probes, [{
        file: '/usr/bin/choom',
        args: ['-n', '500', '--', PYTHON, path.join(APPLICATION_ROOT, 'helper_zygote.py'), '--facts'],
        env: CHILD_ENV, cwd: '/srv/app', timeoutMs: 60_000
    }]);
    assert.equal(zygote.status().state, 'ready');
    assert.deepEqual(world.events, [{ name: 'runtime.helper_zygote', outcome: 'started', extra: { bytes: 150_000_000, threads: 1 } }]);
    const mode = fs.statSync(path.dirname(world.socketPath)).mode & 0o777;
    if (process.platform !== 'win32') assert.equal(mode, 0o700);
    zygote.stop();
    assert.equal(fs.existsSync(path.dirname(world.socketPath)), false);
});

test('a helper through the zygote resolves exactly what a direct spawn would, with the same request', async () => {
    const world = fakeZygoteWorld({
        onRelease(helper) {
            helper.stdout.write('{"valid": true}\n');
            helper.stderr.write('warn\n');
            helper.stdout.end();
            helper.stderr.end();
            helper.status.end('X 0\n');
        }
    });
    const zygote = zygoteFor(world);
    await zygote.start();
    const { runner, direct } = runnerFor(zygote);
    const result = await runner(PYTHON, [INSPECT, '/w/model.stl']);
    assert.deepEqual(result, { stdout: '{"valid": true}\n', stderr: 'warn\n' });
    assert.equal(direct.length, 0);
    assert.equal(world.requests.length, 1);
    const [request] = world.requests;
    assert.equal(request.script, INSPECT);
    assert.deepEqual(request.argv, ['/w/model.stl']);
    assert.equal(request.cwd, '/srv/app');
    assert.deepEqual(request.env, CHILD_ENV);
    assert.match(request.token, /^[0-9a-f]{32}$/);
    zygote.stop();
});

test('a non-zero exit carries the direct spawn\'s Command failed error, code and streams', async () => {
    const world = fakeZygoteWorld({
        onRelease(helper) {
            helper.stdout.end('partial');
            helper.stderr.end('INVALID_SOURCE_GEOMETRY|ambiguous_scope\n');
            helper.status.end('X 3\n');
        }
    });
    const zygote = zygoteFor(world);
    await zygote.start();
    const { runner } = runnerFor(zygote);
    await assert.rejects(runner(PYTHON, [INSPECT, '--3mf-scope', '/w/a.3mf']), (error) => {
        assert.equal(error.code, 3);
        assert.equal(error.signal, null);
        assert.equal(error.killed, false);
        assert.equal(error.stdout, 'partial');
        assert.equal(error.stderr, 'INVALID_SOURCE_GEOMETRY|ambiguous_scope\n');
        assert.equal(error.cmd, `${PYTHON} ${INSPECT} --3mf-scope /w/a.3mf`);
        assert.equal(error.message, `Command failed: ${PYTHON} ${INSPECT} --3mf-scope /w/a.3mf\nINVALID_SOURCE_GEOMETRY|ambiguous_scope\n`);
        return true;
    });
    zygote.stop();
});

test('a kernel SIGKILL stays recognisable as killed by the system (retry alone)', async () => {
    const world = fakeZygoteWorld({
        onRelease(helper) {
            helper.stdout.end();
            helper.stderr.end();
            helper.status.end('S 9\n');
        }
    });
    const zygote = zygoteFor(world);
    await zygote.start();
    const { runner } = runnerFor(zygote);
    await assert.rejects(runner(PYTHON, [INSPECT, '/w/a.stl']), (error) => {
        assert.equal(error.code, null);
        assert.equal(error.signal, 'SIGKILL');
        assert.equal(error.killed, false);
        assert.equal(isNativeKilledBySystem(error), true);
        return true;
    });
    zygote.stop();
});

test('a waiter that vanishes without a status: the helper group is killed and it reads as a system SIGKILL', async () => {
    const world = fakeZygoteWorld({
        onRelease(helper) {
            helper.status.end();
            helper.stdout.end();
            helper.stderr.end();
        }
    });
    const zygote = zygoteFor(world);
    await zygote.start();
    const { runner } = runnerFor(zygote);
    await assert.rejects(runner(PYTHON, [INSPECT, '/w/a.stl']), (error) => error.signal === 'SIGKILL');
    assert.deepEqual(world.kills, [[-9000, 'SIGKILL'], [9000, 'SIGKILL']]);
    zygote.stop();
});

test('a lost helper is reported only once its group is gone; a group that never settles is quarantined, not reported (Z7)', async () => {
    let helperRef;
    const world = fakeZygoteWorld({ onRelease(helper) { helperRef = helper; } });
    world.liveGroups.add(-9000);
    const unsettled = [];
    const zygote = zygoteFor(world, { lostSettleMs: 40, onUnsettledGroup: (pid) => unsettled.push(pid) });
    await zygote.start();
    const { runner } = runnerFor(zygote);
    let settled = false;
    const pending = runner(PYTHON, [INSPECT, '/w/a.stl']).then(() => { settled = true; }, (error) => { settled = error; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    helperRef.status.end();
    helperRef.stdout.end();
    helperRef.stderr.end();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(settled, false, 'not reported while the group is alive');
    world.liveGroups.delete(-9000);
    await pending;
    assert.equal(settled.signal, 'SIGKILL');
    assert.deepEqual(unsettled, []);

    // The same, but the group outlives both settle windows.
    const stuckWorld = fakeZygoteWorld({ onRelease(helper) { helperRef = helper; } });
    stuckWorld.liveGroups.add(-9000);
    const stuck = zygoteFor(stuckWorld, { lostSettleMs: 20, onUnsettledGroup: (pid) => unsettled.push(pid) });
    await stuck.start();
    let outcome = 'pending';
    runnerFor(stuck).runner(PYTHON, [INSPECT, '/w/a.stl']).then(() => { outcome = 'resolved'; }, () => { outcome = 'rejected'; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    helperRef.status.end();
    helperRef.stdout.end();
    helperRef.stderr.end();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(unsettled, [9000]);
    assert.equal(outcome, 'pending', 'an unverified end is never reported');
    assert.equal(stuckWorld.kills.filter(([target, signal]) => target === -9000 && signal === 'SIGKILL').length, 2, 'one retry');
    zygote.stop();
    stuck.stop();
});

test('output over maxBuffer: same overflow code and SIGTERM to the helper itself', async () => {
    let helperRef;
    const world = fakeZygoteWorld({
        onRelease(helper) {
            helperRef = helper;
            helper.stdout.write('x'.repeat(64));
        }
    });
    world.kill = (target, signal) => {
        world.kills.push([target, signal]);
        if (target === 9000 && signal === 'SIGTERM') {
            helperRef.stderr.end();
            helperRef.status.end('S 15\n');
        }
    };
    const zygote = zygoteFor(world);
    await zygote.start();
    const { runner } = runnerFor(zygote, { maxBuffer: 16 });
    await assert.rejects(runner(PYTHON, [INSPECT, '/w/a.stl']), (error) => {
        assert.equal(error.code, 'NATIVE_OUTPUT_OVERFLOW');
        assert.equal(error.stdout, 'x'.repeat(16));
        return true;
    });
    assert.deepEqual(world.kills, [[9000, 'SIGTERM']]);
    zygote.stop();
});

test('a helper past its timeout is terminated by its process group, exactly as a direct spawn', async () => {
    let helperRef;
    const world = fakeZygoteWorld({ onRelease(helper) { helperRef = helper; } });
    const zygote = zygoteFor(world);
    await zygote.start();
    const timers = [];
    const terminations = [];
    const runner = createCommandRunner({
        telemetry: 'none', platform: 'linux', timeoutMs: 5_000, oomWrapper: null,
        createChildEnvironment: () => ({ ...CHILD_ENV }),
        helperZygote: zygote,
        execFile: () => { throw new Error('no direct spawn'); },
        setTimeout: (callback, delay) => { const handle = { callback, delay, unref() {} }; timers.push(handle); return handle; },
        clearTimeout: () => {},
        createProcessTreeTerminator: (child) => ({
            terminate: async () => {
                terminations.push({ pid: child.pid, exited: child.exitCode !== null || child.signalCode !== null });
                helperRef.stdout.end();
                helperRef.stderr.end();
                helperRef.status.end('S 15\n');
            }
        })
    });
    const pending = runner(PYTHON, [INSPECT, '/w/a.stl']);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(timers.length, 1);
    assert.equal(timers[0].delay, 5_000);
    timers[0].callback();
    await assert.rejects(pending, (error) => error.code === 'ETIMEDOUT' && error.killed === true);
    assert.deepEqual(terminations, [{ pid: 9000, exited: false }]);
    zygote.stop();
});

test('an abort before the helper is released kills it and runs nothing', async () => {
    const controller = new AbortController();
    const world = fakeZygoteWorld({
        onRequest(proc, request) {
            world.serve(proc, request);
            controller.abort();
        }
    });
    const zygote = zygoteFor(world);
    await zygote.start();
    const { runner, direct } = runnerFor(zygote);
    await assert.rejects(runner(PYTHON, [INSPECT, '/w/a.stl'], { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(direct.length, 0);
    assert.equal(world.helpers[0].released, false);
    zygote.stop();
});

test('a launch that does not complete in its budget takes the direct spawn and kills the held helper', async () => {
    const world = fakeZygoteWorld({
        onRequest(proc, request) {
            proc.stdout.write(`${JSON.stringify({ id: request.id, ok: true })}\n`);
            world.connect(request.token, 's').write('P 9100\n');
            // The helper never connects its streams.
        }
    });
    const zygote = zygoteFor(world, { launchTimeoutMs: 30 });
    await zygote.start();
    const { runner, direct } = runnerFor(zygote);
    const result = await runner(PYTHON, [INSPECT, '/w/a.stl']);
    assert.deepEqual(result, { stdout: 'direct-out', stderr: '' });
    assert.equal(direct.length, 1);
    assert.equal(direct[0].file, PYTHON);
    assert.deepEqual(direct[0].args, [INSPECT, '/w/a.stl']);
    assert.deepEqual(world.kills, [[-9100, 'SIGKILL'], [9100, 'SIGKILL']]);
    // The zygote answered both times (ack + PID): it is not stuck, so it stays.
    await runner(PYTHON, [INSPECT, '/w/b.stl']);
    assert.ok(!world.kills.some(([target]) => target === world.processes[0].pid), 'an answering zygote is never killed as stuck');
    assert.equal(zygote.status().state, 'ready');
    const timeouts = fallbackEvents(world).filter((event) => event.extra.reason === 'launch_timeout');
    assert.equal(timeouts.length, 1, 'one event per cause per window, not per call');
    assert.equal(timeouts[0].extra.count, 1);
    assert.equal(zygote.status().fallbacks.launch_timeout, 2);
    zygote.stop();
});

test('a silent zygote: two launch timeouts in a row replace it as stuck', async () => {
    const world = fakeZygoteWorld({ onRequest() { /* never answers */ } });
    const zygote = zygoteFor(world, { launchTimeoutMs: 30 });
    await zygote.start();
    const { runner, direct } = runnerFor(zygote);
    await runner(PYTHON, [INSPECT, '/w/a.stl']);
    assert.ok(!world.kills.some(([target]) => target === world.processes[0].pid));
    await runner(PYTHON, [INSPECT, '/w/b.stl']);
    assert.equal(direct.length, 2);
    assert.deepEqual(world.kills.at(-1), [world.processes[0].pid, 'SIGKILL']);
    zygote.stop();
});

/** Timers the test fires by hand; `setImmediate` runs queued callbacks on `flushSoon()`. */
function manualClock() {
    const clock = { timers: [], soon: [], now: 0 };
    clock.setTimeout = (callback, delay) => {
        const handle = { callback, delay, cleared: false, unref() {} };
        clock.timers.push(handle);
        return handle;
    };
    clock.clearTimeout = (handle) => { if (handle) handle.cleared = true; };
    clock.setImmediate = (callback) => { clock.soon.push(callback); };
    clock.fire = (delay) => {
        const due = clock.timers.filter((handle) => handle.delay === delay && !handle.cleared && !handle.fired);
        for (const handle of due) {
            handle.fired = true;
            handle.callback();
        }
        return due.length;
    };
    clock.flushSoon = () => {
        const queued = clock.soon.splice(0);
        for (const callback of queued) callback();
    };
    return clock;
}

test('a launch timer that fires behind unread I/O never takes a launch the zygote answered (Z2a)', async () => {
    // A 4 s event-loop stall: the timer is due before the zygote's answer is read.
    let answer = null;
    const world = fakeZygoteWorld({
        onRequest(proc, request) {
            answer = () => world.serve(proc, request);
        },
        onRelease(helper) {
            helper.stdout.end('forked');
            helper.stderr.end();
            helper.status.end('X 0\n');
        }
    });
    const clock = manualClock();
    const zygote = zygoteFor(world, {
        setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setImmediate: clock.setImmediate
    });
    await zygote.start();
    const { runner, direct } = runnerFor(zygote);
    const pending = runner(PYTHON, [INSPECT, '/w/a.stl']);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(clock.fire(3_000), 1, 'the launch timer fires first');
    // The poll phase that follows reads the answer, before the check phase.
    answer();
    await new Promise((resolve) => setImmediate(resolve));
    clock.flushSoon();
    assert.deepEqual(await pending, { stdout: 'forked', stderr: '' });
    assert.equal(direct.length, 0);
    assert.deepEqual(fallbackEvents(world), []);
    assert.equal(zygote.status().launches_served, 1);
    zygote.stop();
});

test('an answered launch that still does not complete is graced once and never counts toward stuck (Z2a)', async () => {
    const world = fakeZygoteWorld({
        onRequest(proc, request) {
            proc.stdout.write(`${JSON.stringify({ id: request.id, ok: true })}\n`);
        }
    });
    const clock = manualClock();
    const zygote = zygoteFor(world, {
        setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setImmediate: clock.setImmediate
    });
    await zygote.start();
    const { runner, direct } = runnerFor(zygote);
    for (const file of ['/w/a.stl', '/w/b.stl', '/w/c.stl']) {
        const pending = runner(PYTHON, [INSPECT, file]);
        await new Promise((resolve) => setImmediate(resolve));
        clock.fire(3_000);
        clock.flushSoon();
        assert.equal(direct.length, ['/w/a.stl', '/w/b.stl', '/w/c.stl'].indexOf(file), 'graced, not yet abandoned');
        clock.fire(3_000);
        clock.flushSoon();
        await pending;
    }
    assert.equal(direct.length, 3);
    assert.ok(!world.kills.some(([target]) => target === world.processes[0].pid), 'never replaced as stuck');
    assert.equal(zygote.status().state, 'ready');
    zygote.stop();
});

test('a zygote ready for ten minutes starts its restart count again (Z2b)', async () => {
    const world = fakeZygoteWorld();
    const clock = manualClock();
    const zygote = zygoteFor(world, {
        setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setImmediate: clock.setImmediate,
        restartDelaysMs: [1_000, 5_000, 30_000]
    });
    await zygote.start();
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    // Three deaths, each restarted; each new zygote ready for ten minutes first.
    for (let round = 0; round < 6; round += 1) {
        clock.fire(600_000);
        world.processes.at(-1).emit('exit', null, 'SIGKILL');
        assert.equal(zygote.status().restarts, 1, `round ${round}`);
        clock.fire(1_000);
        await settle();
        assert.equal(zygote.status().state, 'ready', `round ${round}`);
    }
    assert.equal(world.processes.length, 7);
    assert.ok(!world.events.some((event) => event.extra?.reason === 'restart_limit'));
    // Without the ten minutes the limit still holds: the count is 1 now.
    world.processes.at(-1).emit('exit', null, 'SIGKILL');
    assert.equal(zygote.status().restarts, 2);
    clock.fire(5_000);
    await settle();
    world.processes.at(-1).emit('exit', null, 'SIGKILL');
    assert.equal(zygote.status().restarts, 3);
    clock.fire(30_000);
    await settle();
    world.processes.at(-1).emit('exit', null, 'SIGKILL');
    assert.equal(zygote.status().state, 'disabled');
    assert.ok(world.events.some((event) => event.extra?.reason === 'restart_limit'));
    zygote.stop();
});

test('fallback events: at most one per reason per ten minutes, with the count since the last (Z9)', async () => {
    let time = 0;
    const world = fakeZygoteWorld();
    const zygote = zygoteFor(world, { now: () => time });
    await zygote.start();
    const { runner } = runnerFor(zygote);
    const other = runnerFor(zygote, { createChildEnvironment: () => ({ PATH: '/other' }) });
    for (let call = 0; call < 5; call += 1) await other.runner(PYTHON, [INSPECT, '/w/a.stl']);
    time += 599_999;
    await other.runner(PYTHON, [INSPECT, '/w/a.stl']);
    time += 1;
    await other.runner(PYTHON, [INSPECT, '/w/a.stl']);
    const lines = fallbackEvents(world).filter((event) => event.extra.reason === 'env_mismatch');
    assert.deepEqual(lines.map((event) => event.extra.count), [1, 6]);
    assert.equal(zygote.status().fallbacks.env_mismatch, 7);
    assert.ok(runner);
    zygote.stop();
});

test('a refused request and a different environment take the direct spawn', async () => {
    const world = fakeZygoteWorld({
        onRequest(proc, request) {
            proc.stdout.write(`${JSON.stringify({ id: request.id, ok: false, error: 'not_allowed' })}\n`);
        }
    });
    const zygote = zygoteFor(world);
    await zygote.start();
    const { runner, direct } = runnerFor(zygote);
    await runner(PYTHON, [INSPECT, '/w/a.stl']);
    assert.equal(direct.length, 1);
    const other = runnerFor(zygote, { createChildEnvironment: () => ({ PATH: '/other' }) });
    await other.runner(PYTHON, [INSPECT, '/w/a.stl']);
    assert.equal(other.direct.length, 1);
    assert.equal(world.requests.length, 1, 'a different environment is never sent');
    const reasons = world.events.filter((event) => event.outcome === 'fallback').map((event) => event.extra.reason);
    assert.deepEqual(reasons, ['refused', 'env_mismatch']);
    zygote.stop();
});

test('non-helper commands never reach the zygote', async () => {
    const world = fakeZygoteWorld();
    const zygote = zygoteFor(world);
    await zygote.start();
    const { runner, direct } = runnerFor(zygote);
    await runner('/opt/bambu/bambu-studio', ['--export-stl', '/w/a.stl']);
    await runner(PYTHON, [path.join(APPLICATION_ROOT, 'export_3mf.py'), '/w/a.stl']);
    assert.equal(direct.length, 2);
    assert.equal(world.requests.length, 0);
    zygote.stop();
});

test('switch off: the runner spawns exactly as it does without any zygote', async () => {
    const off = createHelperZygote({ mode: 'off', platform: 'linux', pythonExecutable: PYTHON });
    const withZygote = runnerFor(off);
    const without = runnerFor(null);
    assert.deepEqual(await withZygote.runner(PYTHON, [INSPECT, '/w/a.stl']), await without.runner(PYTHON, [INSPECT, '/w/a.stl']));
    assert.deepEqual(withZygote.direct, without.direct);
});

test('while starting, calls spawn directly; a zygote that prints while importing is never used', async () => {
    const world = fakeZygoteWorld({ ready: false });
    world.kill = (target, signal) => world.processes[0].emit('exit', null, signal);
    const zygote = zygoteFor(world);
    const starting = zygote.start();
    await new Promise((resolve) => setImmediate(resolve));
    const { runner, direct } = runnerFor(zygote);
    await runner(PYTHON, [INSPECT, '/w/a.stl']);
    assert.equal(direct.length, 1);
    zygote.stop();
    await starting;

    const noisy = fakeZygoteWorld({ beforeReady: (proc) => proc.stderr.write('DeprecationWarning: x\n') });
    noisy.kill = (target, signal) => {
        noisy.kills.push([target, signal]);
        noisy.processes[0].emit('exit', null, signal);
    };
    const noisyZygote = zygoteFor(noisy);
    await noisyZygote.start();
    assert.equal(noisyZygote.status().state, 'disabled');
    assert.ok(noisy.events.some((event) => event.extra?.reason === 'import_output'));

    for (const [fields, reason, detail] of [
        [{ threads: 3 }, 'threads', { threads: 3, count: 1 }],
        [{ extra_fds: [5] }, 'open_fds', {}],
        // C-level output during the imports, captured by the zygote (Z5).
        [{ import_output_bytes: 42, import_output_head: 'OpenBLAS Warning\n' }, 'import_output', { bytes: 42, stderr_tail: 'OpenBLAS Warning' }],
        [{ import_output_bytes: undefined }, 'import_output', {}],
        // A preload that turned on flush-to-zero, or changed the locale or a signal (Z3).
        [{ facts: { ...ZYGOTE_FACTS, numpy_subnormal_result: false } }, 'state_mismatch', { rule: 'numpy_subnormal_result' }],
        [{ facts: { ...ZYGOTE_FACTS, locale: 'de_DE.UTF-8' } }, 'state_mismatch', { rule: 'locale' }],
        [{ facts: { ...ZYGOTE_FACTS, signals: { ...FRESH_FACTS.signals, SIGPIPE: 'SIG_DFL' } } }, 'state_mismatch', { rule: 'signals.SIGPIPE' }],
        [{ facts: undefined }, 'state_mismatch', { rule: 'facts' }]
    ]) {
        const odd = fakeZygoteWorld({ readyFields: fields });
        odd.kill = (target, signal) => odd.processes[0].emit('exit', null, signal);
        const oddZygote = zygoteFor(odd);
        assert.ok(oddZygote);
        await oddZygote.start();
        assert.equal(oddZygote.status().state, 'disabled', reason);
        const event = odd.events.find((item) => item.extra?.reason === reason);
        assert.ok(event, reason);
        for (const [key, value] of Object.entries(detail)) assert.deepEqual(event.extra[key], value, `${reason} ${key}`);
        assert.equal(oddZygote.status().fallbacks[reason], 1);
    }

    // The fresh probe itself failed: never trust the zygote.
    const blind = fakeZygoteWorld();
    blind.probeFacts = async () => { throw new Error('python missing'); };
    const blindZygote = zygoteFor(blind);
    await blindZygote.start();
    assert.equal(blindZygote.status().state, 'disabled');
    assert.equal(blind.processes.length, 0, 'no zygote without the fresh facts');
    assert.ok(blind.events.some((event) => event.extra?.reason === 'state_probe_failed'));
});

test('a dying zygote is restarted with back-off, at most three times, then stays off', async () => {
    const world = fakeZygoteWorld();
    const delays = [];
    const zygote = zygoteFor(world, {
        setTimeout: (callback, delay) => {
            if (delay === 1_000 || delay === 5_000 || delay === 30_000) {
                delays.push(delay);
                setImmediate(callback);
                return { unref() {} };
            }
            return setTimeout(callback, delay);
        },
        clearTimeout: (handle) => { if (handle && typeof handle.hasRef === 'function') clearTimeout(handle); }
    });
    await zygote.start();
    for (let round = 0; round < 4; round += 1) {
        const proc = world.processes.at(-1);
        proc.emit('exit', null, 'SIGKILL');
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(delays, [1_000, 5_000, 30_000]);
    assert.equal(world.processes.length, 4);
    assert.equal(zygote.status().state, 'disabled');
    const restarting = world.events.filter((event) => event.outcome === 'restarting');
    assert.deepEqual(restarting.map((event) => event.extra.count), [1, 2, 3]);
    assert.equal(restarting[0].extra.signal, 'SIGKILL');
    assert.ok(world.events.some((event) => event.extra?.reason === 'restart_limit'));
    const { runner, direct } = runnerFor(zygote);
    await runner(PYTHON, [INSPECT, '/w/a.stl']);
    assert.equal(direct.length, 1);
    zygote.stop();
});

test('a helper already running survives the zygote\'s death: its waiter still reports', async () => {
    let helperRef;
    const world = fakeZygoteWorld({ onRelease(helper) { helperRef = helper; } });
    const zygote = zygoteFor(world, { restartDelaysMs: [60_000] });
    await zygote.start();
    const { runner } = runnerFor(zygote);
    const pending = runner(PYTHON, [INSPECT, '/w/a.stl']);
    await new Promise((resolve) => setTimeout(resolve, 20));
    world.processes[0].emit('exit', null, 'SIGKILL');
    helperRef.stdout.end('ok');
    helperRef.stderr.end();
    helperRef.status.end('X 0\n');
    assert.deepEqual(await pending, { stdout: 'ok', stderr: '' });
    zygote.stop();
});

test('eight concurrent helpers are served without waiting for one another', async () => {
    const world = fakeZygoteWorld();
    const zygote = zygoteFor(world);
    await zygote.start();
    const { runner } = runnerFor(zygote);
    const calls = Array.from({ length: 8 }, (_, index) => runner(PYTHON, [INSPECT, `/w/${index}.stl`]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(world.helpers.length, 8);
    assert.ok(world.helpers.every((helper) => helper.released), 'all eight run at once');
    for (const helper of [...world.helpers].reverse()) {
        helper.stdout.end(helper.request.argv[0]);
        helper.stderr.end();
        helper.status.end('X 0\n');
    }
    const results = await Promise.all(calls);
    assert.deepEqual(results.map((result) => result.stdout), Array.from({ length: 8 }, (_, index) => `/w/${index}.stl`));
    zygote.stop();
});

test('connections with an unknown token, a duplicate stream or early output are refused', async () => {
    const world = fakeZygoteWorld({
        onRequest(proc, request) {
            proc.stdout.write(`${JSON.stringify({ id: request.id, ok: true })}\n`);
            world.connect(request.token, 's').write('P 9200\n');
            world.connect(request.token, 'o', 'early output');
        }
    });
    const zygote = zygoteFor(world, { launchTimeoutMs: 200 });
    await zygote.start();
    world.connect('b'.repeat(32), 'o');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(world.lastService.destroyed, true, 'an unknown token is dropped');
    const { runner, direct } = runnerFor(zygote);
    await runner(PYTHON, [INSPECT, '/w/a.stl']);
    assert.equal(direct.length, 1);
    assert.ok(world.events.some((event) => event.extra?.reason === 'protocol'));
    zygote.stop();
});

test('native.completed names the zygote; the event vocabulary carries the zygote event and key', async () => {
    const { EVENT_NAMES, createEventEmitter } = require('../../../app/services/observability/events');
    assert.ok(EVENT_NAMES.includes('runtime.helper_zygote'));
    const entries = [];
    const emit = createEventEmitter({ writer: (entry) => entries.push(entry), readContext: () => ({}) });
    emit('native.completed', { outcome: 'success', extra: { native_kind: 'inspect_mesh', via: 'zygote' } });
    emit('runtime.helper_zygote', { outcome: 'fallback', extra: { reason: 'launch_timeout', action: 'direct_spawn' } });
    assert.deepEqual(entries[0].extra, { native_kind: 'inspect_mesh', via: 'zygote' });
    assert.deepEqual(entries[1].extra, { reason: 'launch_timeout', action: 'direct_spawn' });

    const world = fakeZygoteWorld({
        onRelease(helper) {
            helper.stdout.end('{}');
            helper.stderr.end();
            helper.status.end('X 0\n');
        }
    });
    const zygote = zygoteFor(world);
    await zygote.start();
    const lines = [];
    const original = console.info;
    console.info = (line) => lines.push(JSON.parse(line));
    try {
        const runner = createCommandRunner({
            platform: 'linux', oomWrapper: null, helperZygote: zygote,
            createChildEnvironment: () => ({ ...CHILD_ENV }),
            execFile: () => { throw new Error('no direct spawn'); }
        });
        await runner(PYTHON, [INSPECT, '/w/a.stl']);
    } finally {
        console.info = original;
    }
    const completed = lines.find((line) => line.event === 'native.completed');
    assert.deepEqual(completed.extra, { native_kind: 'inspect_mesh', via: 'zygote' });
    assert.equal(zygote.status().launches_served, 1);
    zygote.stop();
});

test('native.failure_detail names the zygote for a helper it served (Z9c)', async () => {
    const { reportNativeFailure } = require('../../../app/services/slice/errors');
    const world = fakeZygoteWorld({
        onRelease(helper) {
            helper.stdout.end();
            helper.stderr.end('Traceback: boom\n');
            helper.status.end('X 1\n');
        }
    });
    const zygote = zygoteFor(world);
    await zygote.start();
    const lines = [];
    const original = console.info;
    console.info = (line) => lines.push(JSON.parse(line));
    let failure;
    try {
        const runner = createCommandRunner({
            platform: 'linux', oomWrapper: null, helperZygote: zygote,
            createChildEnvironment: () => ({ ...CHILD_ENV }),
            execFile: () => { throw new Error('no direct spawn'); }
        });
        await runner(PYTHON, [INSPECT, '/w/a.stl']).catch((error) => { failure = error; });
        reportNativeFailure(failure);
        const direct = new Error('Command failed');
        Object.assign(direct, { code: 1, stderr: 'x', cmd: 'python' });
        reportNativeFailure(direct);
    } finally {
        console.info = original;
    }
    assert.equal(failure.via, 'zygote');
    const details = lines.filter((line) => line.event === 'native.failure_detail');
    assert.equal(details.length, 2);
    assert.equal(details[0].extra.via, 'zygote');
    assert.equal(details[0].extra.exit_code, 1);
    assert.equal('via' in details[1].extra, false, 'a direct spawn carries no via');
    zygote.stop();
});

test('cad2stl.py and render_preview.py always go direct, with no fallback event (S1)', async () => {
    const world = fakeZygoteWorld();
    const zygote = zygoteFor(world);
    await zygote.start();
    const { runner, direct } = runnerFor(zygote);
    await runner(PYTHON, [path.join(APPLICATION_ROOT, 'cad2stl.py'), '/w/a.step', '/w/a.stl']);
    await runner(PYTHON, [path.join(APPLICATION_ROOT, 'render_preview.py'), '/w/a.stl', '/w/a.png']);
    assert.equal(direct.length, 2);
    assert.equal(world.requests.length, 0);
    assert.deepEqual(fallbackEvents(world), []);
    assert.deepEqual(zygote.status().fallbacks, {});
    zygote.stop();
});

test('a request over the zygote line limit is never sent: direct, reason request_too_large (N3)', async () => {
    const world = fakeZygoteWorld();
    const zygote = zygoteFor(world);
    await zygote.start();
    const { runner, direct } = runnerFor(zygote);
    await runner(PYTHON, [INSPECT, 'x'.repeat(MAX_REQUEST_LINE_BYTES)]);
    assert.equal(direct.length, 1);
    assert.equal(world.requests.length, 0);
    assert.deepEqual(fallbackEvents(world).map((event) => event.extra.reason), ['request_too_large']);
    assert.equal(zygote.status().state, 'ready', 'the zygote stays');
    zygote.stop();
});

test('once switched off, later fallbacks are unavailable and carry the first reason (S2)', async () => {
    let time = Date.parse('2026-12-07T10:00:00Z');
    const world = fakeZygoteWorld({ readyFields: { threads: 2 } });
    world.kill = (target, signal) => world.processes[0].emit('exit', null, signal);
    const zygote = zygoteFor(world, { now: () => time });
    await zygote.start();
    time += 1_000;
    const { runner } = runnerFor(zygote);
    await runner(PYTHON, [INSPECT, '/w/a.stl']);
    const lines = fallbackEvents(world);
    assert.deepEqual(lines.map((event) => event.extra.reason), ['threads', 'unavailable']);
    assert.equal('disabled_reason' in lines[0].extra, false);
    assert.equal(lines[1].extra.disabled_reason, 'threads');
    const status = zygote.status();
    assert.equal(status.state, 'disabled');
    assert.equal(status.disabled_reason, 'threads');
    assert.equal(status.disabled_at, '2026-12-07T10:00:00.000Z');
    assert.deepEqual(status.fallbacks, { threads: 1, unavailable: 1 });
    zygote.stop();
});

test('the operations readiness view carries the zygote status; /ready and /health do not (S2)', async () => {
    const { createReadinessService } = require('../../../app/services/readiness.service');
    const world = fakeZygoteWorld();
    const zygote = zygoteFor(world);
    await zygote.start();
    const base = {
        getNativeRuntimeStatus: () => ({ available: true, quarantined: false }),
        probes: { queue: () => true, storage: () => true, retention: () => true, pricing: () => true, config: () => true },
        cacheMs: 0
    };
    try {
        const operations = createReadinessService({ ...base, getHelperZygoteStatus: () => zygote.status() }).getStatus();
        assert.equal(operations.helperZygote.state, 'ready');
        for (const key of ['pid', 'restarts', 'launches_served', 'fallbacks', 'disabled_reason', 'disabled_at']) {
            assert.ok(key in operations.helperZygote, key);
        }
        assert.equal(operations.ready, true, 'advisory only: never changes readiness');
        const failing = createReadinessService({ ...base, getHelperZygoteStatus: () => { throw new Error('x'); } }).getStatus();
        assert.equal('helperZygote' in failing, false);
        assert.equal(failing.ready, true);
        // The public bodies are fixed shapes that never spread the status.
        const routes = fs.readFileSync(path.join(APPLICATION_ROOT, 'routes', 'system.routes.js'), 'utf8');
        assert.match(routes, /status: status\.ready \? 'READY' : 'NOT_READY'\s*\}\);/);
        assert.match(routes, /res\.status\(200\)\.json\(\{ status: 'OK', uptime: process\.uptime\(\) \}\)/);
        const server = fs.readFileSync(path.join(APPLICATION_ROOT, 'server.js'), 'utf8');
        assert.match(server, /getChildOomWrapperStatus,\s*getHelperZygoteStatus\s*\}\);/);
    } finally {
        zygote.stop();
    }
});

test('a lost group that never settles quarantines and counts it as a direct run does (S3)', async () => {
    const { renderMetrics } = require('../../../app/services/observability/metrics');
    const runtime = require('../../../app/services/slice/native-runtime-status');
    const counter = () => {
        const line = renderMetrics().split('\n').find((item) => item.startsWith('slicer_native_outcomes_total{outcome="quarantined"}'));
        return line ? Number(line.split(' ').pop()) : 0;
    };
    let helperRef;
    const world = fakeZygoteWorld({ onRelease(helper) { helperRef = helper; } });
    world.liveGroups.add(-9000);
    const zygote = zygoteFor(world, { lostSettleMs: 20 });
    await zygote.start();
    const before = counter();
    try {
        runnerFor(zygote).runner(PYTHON, [INSPECT, '/w/a.stl']).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 20));
        helperRef.status.end();
        helperRef.stdout.end();
        helperRef.stderr.end();
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(counter(), before + 1, 'recordNativeQuarantine');
        assert.equal(runtime.getNativeRuntimeStatus().quarantined, true);
        assert.ok(world.events.some((event) => event.name === 'native.quarantined'));
    } finally {
        runtime.resetNativeRuntimeStatusForTests();
        zygote.stop();
    }
});

test('the exit is acknowledged on the status connection; a held acknowledgement holds it (N1)', async () => {
    const world = fakeZygoteWorld({
        onRelease(helper) {
            helper.received = '';
            helper.status.on('data', (chunk) => { helper.received += chunk; });
            helper.stdout.end('done');
            helper.stderr.end();
            helper.status.write('X 0\n');
        }
    });
    const held = [];
    const zygote = zygoteFor(world, { acknowledgeExit: (child, acknowledge) => held.push(acknowledge) });
    await zygote.start();
    const { runner } = runnerFor(zygote);
    assert.deepEqual(await runner(PYTHON, [INSPECT, '/w/a.stl']), { stdout: 'done', stderr: '' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(world.helpers[0].received, '', 'nothing sent while the acknowledgement is held');
    held[0]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(world.helpers[0].received, 'a');
    zygote.stop();

    const plain = fakeZygoteWorld({
        onRelease(helper) {
            helper.received = '';
            helper.status.on('data', (chunk) => { helper.received += chunk; });
            helper.stdout.end();
            helper.stderr.end();
            helper.status.write('X 0\n');
        }
    });
    const plainZygote = zygoteFor(plain);
    await plainZygote.start();
    await runnerFor(plainZygote).runner(PYTHON, [INSPECT, '/w/a.stl']);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(plain.helpers[0].received, 'a');
    plainZygote.stop();
});

test('an attach that throws discards the held helper at once (N8)', async () => {
    const world = fakeZygoteWorld();
    const zygote = zygoteFor(world);
    await zygote.start();
    const child = await zygote.launch({ executable: PYTHON, args: [INSPECT, '/w/a.stl'], env: { ...CHILD_ENV } });
    assert.ok(child);
    child.stdout.on = () => { throw new Error('attach failed'); };
    assert.throws(() => child.attach(PYTHON, [INSPECT], { maxBuffer: 16 }, () => {}), /attach failed/);
    assert.deepEqual(world.kills, [[-9000, 'SIGKILL'], [9000, 'SIGKILL']]);
    assert.equal(world.helpers[0].released, false);
    assert.equal(child.stdout.destroyed, true);
    zygote.stop();
});

test('a shared abort reason is never marked via the zygote (N5)', async () => {
    const world = fakeZygoteWorld({ onRelease() { /* runs until aborted */ } });
    world.kill = (target, signal) => {
        world.kills.push([target, signal]);
    };
    const zygote = zygoteFor(world);
    await zygote.start();
    const controller = new AbortController();
    const reason = Object.assign(new Error('stop'), { name: 'AbortError', code: 'ABORT_ERR' });
    const runner = createCommandRunner({
        platform: 'linux', oomWrapper: null, helperZygote: zygote,
        createChildEnvironment: () => ({ ...CHILD_ENV }),
        execFile: () => { throw new Error('no direct spawn'); },
        createProcessTreeTerminator: (child) => ({
            terminate: async () => {
                const helper = world.helpers.find((item) => 9000 + item.request.id === child.pid);
                helper.stdout.end();
                helper.stderr.end();
                helper.status.end('S 15\n');
            }
        })
    });
    const original = console.info;
    console.info = () => {};
    try {
        const pending = runner(PYTHON, [INSPECT, '/w/a.stl'], { signal: controller.signal });
        await new Promise((resolve) => setTimeout(resolve, 20));
        controller.abort(reason);
        const caught = await pending.catch((error) => error);
        assert.equal(caught, reason);
        assert.equal('via' in caught, false, 'the shared reason is not mutated');
        // A later direct command rejected with the same reason carries no via.
        const direct = createCommandRunner({ platform: 'linux', oomWrapper: null, helperZygote: null, execFile: () => { throw new Error('x'); } });
        const later = await direct(PYTHON, [INSPECT], { signal: controller.signal }).catch((error) => error);
        assert.equal(later, reason);
        assert.equal('via' in later, false);
    } finally {
        console.info = original;
        zygote.stop();
    }
});

test('with the switch off the operator status is null, so the readiness body keeps its 3.10.0 keys', () => {
    assert.equal(process.env.PYTHON_HELPER_ZYGOTE === undefined || process.env.PYTHON_HELPER_ZYGOTE === 'off', true,
        'this suite runs with the switch unset');
    const command = require(path.join(APPLICATION_ROOT, 'services', 'slice', 'command.js'));
    const { createReadinessService } = require(path.join(APPLICATION_ROOT, 'services', 'readiness.service.js'));
    assert.equal(command.getHelperZygoteStatus(), null);
    const body = createReadinessService({
        getNativeRuntimeStatus: () => ({ available: true, quarantined: false }),
        probes: { queue: () => true, storage: () => true, retention: () => true, pricing: () => true, config: () => true },
        cacheMs: 0,
        getHelperZygoteStatus: command.getHelperZygoteStatus
    }).getStatus();
    assert.equal('helperZygote' in body, false);
    const source = fs.readFileSync(path.join(APPLICATION_ROOT, 'services', 'slice', 'command.js'), 'utf8');
    assert.match(source, /status\.mode === 'on' \? status : null/);
});
