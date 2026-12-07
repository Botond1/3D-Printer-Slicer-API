'use strict';

/**
 * Fork server ("zygote") for the Python processing helpers (3.11.x).
 *
 * `PYTHON_HELPER_ZYGOTE=on` starts `app/helper_zygote.py` once; it imports the
 * helpers' third-party modules (numpy, trimesh, scipy, ...) and forks a ready
 * interpreter per helper call instead of paying ~0.6 s of imports each time.
 * Default `off`: every helper is spawned directly, byte for byte as before.
 *
 * Only the launch differs. Output, exit status, signal, timeout and abort
 * behave exactly as a direct spawn: the forked helper leads its own process
 * group (the terminator's `kill(-pid)` reaches it), its stdout/stderr arrive
 * on stream sockets read through the same `attachExecFileSemantics` as a
 * spawned child's pipes, and its waiter reports the exit code or terminating
 * signal (a kernel SIGKILL stays recognisable as `killed_by_system`).
 *
 * Any doubt falls back to the direct spawn with one `runtime.helper_zygote`
 * event per cause: switch off, win32, zygote starting/restarting/dead, a
 * launch not complete within its budget, a refused request, a different child
 * environment. A zygote that dies is restarted after 1 s, 5 s, 30 s; after the
 * third restart the service stays on the direct spawn until it restarts.
 *
 * Wire format: see `app/helper_zygote.py`.
 */

const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { APPLICATION_ROOT } = require('./helper-paths');
const { createChildEnvironment } = require('./child-environment');
const { attachExecFileSemantics } = require('./spawn-file');
const { emitEvent } = require('../observability/events');
const { recordNativeQuarantine } = require('../observability/metrics');

const ZYGOTE_SCRIPT_NAME = 'helper_zygote.py';
/**
 * The helpers the zygote serves (must equal HELPER_NAMES in helper_zygote.py).
 * cad2stl.py (gmsh's native library) and render_preview.py are not among
 * them: they were never compared byte for byte through the zygote with real
 * inputs, and gmsh would load into a process that already holds numpy,
 * OpenBLAS, scipy and lxml. Not eligible is not a fallback: they always take
 * the direct spawn, silently.
 */
const ZYGOTE_HELPER_NAMES = Object.freeze(['inspect_mesh.py', 'mesh2stl.py', 'orient.py', 'scale_model.py']);
/** The zygote's limit for one request line (MAX_REQUEST_LINE_BYTES in helper_zygote.py). */
const MAX_REQUEST_LINE_BYTES = 1024 * 1024;
/** Byte the service sends on a helper's status connection once it has read the exit. */
const EXIT_ACK_BYTE = 'a';
const TOKEN_HEX_LENGTH = 32;
const HELLO_LENGTH = TOKEN_HEX_LENGTH + 1;
const HELLO_KINDS = Object.freeze({ s: 'status', o: 'stdout', e: 'stderr' });
const GO_BYTE = 'g';
/** Budget from the request to the helper's PID and both streams (fork + three connects). */
const DEFAULT_LAUNCH_TIMEOUT_MS = 3_000;
/** Budget for the zygote's imports at start (cold page cache included). */
const DEFAULT_READY_TIMEOUT_MS = 60_000;
/** Budget for a connection's 33-byte hello. */
const HELLO_TIMEOUT_MS = 5_000;
/** Back-off before each restart of a dead zygote; its length is the restart limit. */
const DEFAULT_RESTART_DELAYS_MS = Object.freeze([1_000, 5_000, 30_000]);
/** Consecutive launch timeouts after which the zygote is treated as stuck and replaced. */
const STUCK_AFTER_LAUNCH_TIMEOUTS = 2;
const STATUS_LINE_LIMIT = 64;
const STDERR_TAIL_CHARS = 400;
/** A zygote ready this long has proven itself: its restart count starts again. */
const DEFAULT_STABLE_RESET_MS = 10 * 60_000;
/** One `fallback` event per reason per this window, carrying the count since the last. */
const DEFAULT_FALLBACK_REPORT_INTERVAL_MS = 10 * 60_000;
/** Settle budget of a lost helper's group after SIGKILL (as the process-tree terminator's). */
const DEFAULT_LOST_SETTLE_MS = 10_000;
const LOST_POLL_MS = 20;
const FACTS_OUTPUT_LIMIT = 64 * 1024;

/** Closed reasons a helper call takes the direct spawn (`runtime.helper_zygote` `fallback`). */
const FALLBACK_REASONS = Object.freeze([
    'invalid_setting', 'unsupported_platform', 'starting', 'unavailable', 'start_failed',
    'ready_timeout', 'import_output', 'threads', 'open_fds', 'restart_limit', 'stopped',
    'env_mismatch', 'launch_timeout', 'refused', 'protocol', 'write_failed',
    'state_mismatch', 'state_probe_failed', 'request_too_large'
]);

/**
 * The switch: exactly `on` enables the zygote; unset, empty or `off` leave it
 * off quietly; anything else leaves it off and says so once.
 * @param {NodeJS.ProcessEnv | Record<string, unknown>} [env=process.env] Environment source.
 * @returns {{mode: 'on'|'off', valid: boolean}} Resolved switch.
 */
function resolveHelperZygoteMode(env = process.env) {
    const raw = env?.PYTHON_HELPER_ZYGOTE;
    const value = raw === undefined || raw === null ? '' : String(raw).trim().toLowerCase();
    if (value === 'on') return { mode: 'on', valid: true };
    return { mode: 'off', valid: value === '' || value === 'off' };
}

/**
 * sha256 of a child environment, computed exactly as the zygote's
 * `environment_digest`: keys sorted by their UTF-8 bytes, each entry
 * `key NUL value NUL` in UTF-8, lowercase hex.
 * @param {Record<string, unknown>} environment Child environment.
 * @returns {string} 64 hex characters.
 */
function environmentDigest(environment) {
    const entries = Object.entries(environment || {})
        .map(([key, value]) => [Buffer.from(String(key), 'utf8'), Buffer.from(String(value), 'utf8')])
        .sort(([left], [right]) => Buffer.compare(left, right));
    const hash = crypto.createHash('sha256');
    const nul = Buffer.from([0]);
    for (const [key, value] of entries) hash.update(Buffer.concat([key, nul, value, nul]));
    return hash.digest('hex');
}

const NUMPY_FACT_PAIRS = Object.freeze({
    numpy_subnormal_operand: 'py_subnormal_operand',
    numpy_subnormal_result: 'py_subnormal_result'
});

/**
 * The first interpreter fact on which the zygote differs from a fresh
 * interpreter, or null when none does. A numpy fact (only the zygote has
 * numpy loaded) is held against the fresh interpreter's plain-float fact.
 * @param {object} fresh Facts printed by `helper_zygote.py --facts`.
 * @param {object} zygoteFacts Facts in the zygote's `ready`.
 * @returns {string|null} Name of the differing fact (`signals.SIGINT` for a signal).
 */
function factsDifference(fresh, zygoteFacts) {
    if (!fresh || typeof fresh !== 'object' || !zygoteFacts || typeof zygoteFacts !== 'object') return 'facts';
    const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
    for (const key of Object.keys(fresh).sort()) {
        if (key === 'signals') continue;
        if (!(key in zygoteFacts) || !same(fresh[key], zygoteFacts[key])) return key;
    }
    const freshSignals = fresh.signals || {};
    const zygoteSignals = zygoteFacts.signals || {};
    for (const name of [...new Set([...Object.keys(freshSignals), ...Object.keys(zygoteSignals)])].sort()) {
        if (!same(freshSignals[name], zygoteSignals[name])) return `signals.${name}`;
    }
    for (const key of Object.keys(zygoteFacts).sort()) {
        if (key in fresh || key === 'signals') continue;
        const counterpart = NUMPY_FACT_PAIRS[key];
        if (!counterpart || !same(zygoteFacts[key], fresh[counterpart])) return key;
    }
    return null;
}

/** Printable single line of untrusted bytes (log text). */
function printable(text) {
    return String(text || '').replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * One launch request line for the zygote's stdin.
 * @param {{id: number, token: string, script: string, argv: string[], cwd: string, env: Record<string, string>}} request Launch request.
 * @returns {string} JSON line terminated by `\n`.
 */
function encodeLaunchRequest(request) {
    const { id, token, script, argv, cwd, env } = request || {};
    if (!Number.isSafeInteger(id) || id < 0) throw new TypeError('Launch request id must be a non-negative integer.');
    if (typeof token !== 'string' || !/^[0-9a-f]{32}$/.test(token)) throw new TypeError('Launch token must be 32 lowercase hex characters.');
    if (typeof script !== 'string' || !path.isAbsolute(script)) throw new TypeError('Launch script must be an absolute path.');
    if (!Array.isArray(argv) || !argv.every((item) => typeof item === 'string')) throw new TypeError('Launch argv must be strings.');
    if (typeof cwd !== 'string' || !cwd) throw new TypeError('Launch cwd must be a path.');
    if (!env || typeof env !== 'object') throw new TypeError('Launch env must be an object.');
    const plainEnv = {};
    for (const [key, value] of Object.entries(env)) plainEnv[key] = String(value);
    for (const text of [script, cwd, ...argv, ...Object.keys(plainEnv), ...Object.values(plainEnv)]) {
        if (text.includes('\0')) throw new TypeError('Launch request strings must not contain NUL.');
    }
    return `${JSON.stringify({ id, token, script, argv: [...argv], cwd, env: plainEnv })}\n`;
}

/**
 * Decode one reply line of the zygote.
 * @param {string} line Line without its newline.
 * @returns {object|null} Reply object, or null when it is not one.
 */
function decodeControlLine(line) {
    try {
        const value = JSON.parse(line);
        return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
        return null;
    }
}

/**
 * Parse a connection's 33-byte hello.
 * @param {Buffer} buffer Exactly `HELLO_LENGTH` bytes.
 * @returns {{token: string, kind: 'status'|'stdout'|'stderr'}|null} Hello, or null when malformed.
 */
function parseHello(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length !== HELLO_LENGTH) return null;
    const launchTag = buffer.subarray(0, TOKEN_HEX_LENGTH).toString('latin1');
    const kind = HELLO_KINDS[buffer.subarray(TOKEN_HEX_LENGTH).toString('latin1')];
    if (!/^[0-9a-f]{32}$/.test(launchTag) || !kind) return null;
    return { token: launchTag, kind };
}

const SIGNAL_NAMES = Object.freeze(Object.fromEntries(
    Object.entries(os.constants.signals).map(([name, number]) => [number, name])
));

/**
 * Node's name of a POSIX signal number (`9` → `SIGKILL`).
 * @param {number} number Signal number.
 * @returns {string|null} Name, or null when unknown.
 */
function signalName(number) {
    return Number.isSafeInteger(number) ? (SIGNAL_NAMES[number] || null) : null;
}

/**
 * Incremental parser of a waiter's status stream: `P <pid>`, then one of
 * `X <exit code>` / `S <signal number>`. Anything else is `invalid`.
 * @returns {{push: (chunk: Buffer|string) => Array<{type: string, pid?: number, code?: number, signal?: string}>}} Parser.
 */
function createStatusParser() {
    let pending = '';
    let failed = false;
    return {
        push(chunk) {
            if (failed) return [];
            pending += Buffer.isBuffer(chunk) ? chunk.toString('latin1') : String(chunk);
            const events = [];
            let newline;
            while ((newline = pending.indexOf('\n')) !== -1) {
                const line = pending.slice(0, newline);
                pending = pending.slice(newline + 1);
                const match = /^([PXS]) (-?\d{1,10})$/.exec(line);
                const number = match ? Number(match[2]) : NaN;
                if (!match || !Number.isSafeInteger(number)) {
                    failed = true;
                    events.push({ type: 'invalid' });
                    return events;
                }
                if (match[1] === 'P') {
                    events.push(number > 1 ? { type: 'pid', pid: number } : { type: 'invalid' });
                } else if (match[1] === 'X') {
                    events.push({ type: 'exit', code: number });
                } else {
                    const name = signalName(number);
                    events.push(name ? { type: 'signal', signal: name } : { type: 'invalid' });
                }
            }
            if (pending.length > STATUS_LINE_LIMIT) {
                failed = true;
                events.push({ type: 'invalid' });
            }
            return events;
        }
    };
}

function killQuietly(kill, target, signal) {
    try {
        kill(target, signal);
        return true;
    } catch {
        return false;
    }
}

/**
 * A helper forked by the zygote, shaped like the `ChildProcess` the command
 * runner and the process-tree terminator use: `pid`, `exitCode`,
 * `signalCode`, `killed`, `kill()`, `stdout`, `stderr`, and the `exit` /
 * `close` events (`close` after the exit status and both streams' end).
 */
class ZygoteChild extends EventEmitter {
    constructor({ pid, stdout, stderr, status, statusParser, kill, settleLostGroup = null, acknowledgeExit = null }) {
        super();
        this.settleLostGroup = settleLostGroup;
        this.acknowledgeExit = acknowledgeExit;
        this.pid = pid;
        this.stdout = stdout;
        this.stderr = stderr;
        this.exitCode = null;
        this.signalCode = null;
        this.killed = false;
        this.lost = false;
        this.released = false;
        this.status = status;
        this.statusParser = statusParser;
        this.killProcess = kill;
        this.openStreams = 2;
        this.exited = false;
        this.closed = false;
        for (const stream of [stdout, stderr]) {
            // The helper closed its end: close ours too (a half-open stream
            // would never emit `close`, as a pipe's end always does).
            stream.once('end', () => {
                try { stream.end(); } catch { /* closed */ }
            });
            stream.once('close', () => {
                this.openStreams -= 1;
                this.maybeClose();
            });
            stream.on('error', () => {});
        }
        status.on('data', (chunk) => this.onStatus(statusParser.push(chunk)));
        status.on('error', () => {});
        status.once('close', () => {
            if (!this.exited) this.onLost();
        });
    }

    onStatus(events) {
        for (const event of events) {
            if (event.type === 'exit') this.onExit(event.code, null);
            else if (event.type === 'signal') this.onExit(null, event.signal);
            else if (event.type === 'invalid') this.onLost();
        }
    }

    /**
     * The waiter vanished without a status (killed itself, e.g. by the OOM
     * killer). The helper's group is killed and the end is reported as a
     * system SIGKILL, which is what happened to the pair, but only once the
     * group is gone (`kill(-pid, 0)` → ESRCH), as a direct child's exit is
     * reported only after it was reaped. A group that does not settle within
     * the terminator's bound is never reported: the command stays pending and
     * the runtime is quarantined, as for an unverified termination.
     */
    onLost() {
        if (this.exited || this.lost || this.discarded) return;
        this.lost = true;
        killQuietly(this.killProcess, -this.pid, 'SIGKILL');
        killQuietly(this.killProcess, this.pid, 'SIGKILL');
        if (!this.settleLostGroup) {
            this.onExit(null, 'SIGKILL');
            return;
        }
        Promise.resolve()
            .then(() => this.settleLostGroup(this.pid))
            .then((settled) => {
                if (settled) this.onExit(null, 'SIGKILL');
            }, () => {});
    }

    onExit(code, signal) {
        if (this.exited) return;
        this.exited = true;
        this.exitCode = code;
        this.signalCode = signal;
        // The waiter holds the helper unreaped (a zombie keeps its PID) until
        // this acknowledgement or the connection's end, so the PID is never
        // free for reuse before the service has read how it ended.
        const acknowledge = () => {
            try {
                this.status.end(EXIT_ACK_BYTE);
            } catch {
                this.status.destroy();
            }
        };
        if (this.lost) this.status.destroy();
        else if (this.acknowledgeExit) this.acknowledgeExit(this, acknowledge);
        else acknowledge();
        this.emit('exit', code, signal);
        this.maybeClose();
    }

    maybeClose() {
        if (this.closed || !this.exited || this.openStreams > 0) return;
        this.closed = true;
        this.emit('close', this.exitCode, this.signalCode);
    }

    /** Like `ChildProcess.kill`: signals the helper itself, never its group. */
    kill(signal = 'SIGTERM') {
        if (this.exited) return false;
        if (!killQuietly(this.killProcess, this.pid, signal)) return false;
        this.killed = true;
        return true;
    }

    /**
     * Wire the execFile contract onto the streams and let the helper run.
     * @param {string} file Executable named in a failure.
     * @param {string[]} args Arguments named in a failure.
     * @param {object} options `maxBuffer` and friends, as for `spawnFile`.
     * @param {Function} callback Completion callback.
     * @returns {ZygoteChild} This child.
     */
    attach(file, args, options, callback) {
        try {
            attachExecFileSemantics(this, file, args, options, callback);
        } catch (error) {
            // Never leave a held helper waiting for its go byte.
            this.discard();
            throw error;
        }
        this.release();
        return this;
    }

    release() {
        if (this.released) return;
        this.released = true;
        this.stdout.resume();
        this.stderr.resume();
        try {
            this.stdout.write(GO_BYTE);
        } catch {
            // The helper is gone already; its status reports how.
        }
    }

    /** The helper never ran: kill it and drop its streams. */
    discard() {
        if (this.released) return;
        this.released = true;
        this.discarded = true;
        killQuietly(this.killProcess, -this.pid, 'SIGKILL');
        killQuietly(this.killProcess, this.pid, 'SIGKILL');
        this.stdout.destroy();
        this.stderr.destroy();
        this.status.destroy();
    }
}

/**
 * Listen on a private Unix socket (0600 inside the caller's 0700 directory).
 * @param {string} socketPath Absolute socket path.
 * @param {(socket: import('node:net').Socket) => void} onConnection Connection handler.
 * @returns {Promise<{close: () => void}>} Listening server (unreferenced).
 */
function listenOnUnixSocket(socketPath, onConnection) {
    const created = net.createServer({ allowHalfOpen: false }, onConnection);
    return new Promise((resolve, reject) => {
        created.once('error', reject);
        created.listen(socketPath, () => {
            created.removeListener('error', reject);
            created.on('error', () => {});
            try {
                fs.chmodSync(socketPath, 0o600);
            } catch (error) {
                created.close();
                reject(error);
                return;
            }
            created.unref();
            resolve(created);
        });
    });
}

/**
 * Build a helper fork server. Nothing starts until `start()` (server boot) or
 * the first eligible `launch()`.
 * @param {object} [options] Seams; every default is the production value.
 * @returns {{start: () => Promise<void>, stop: () => void, eligible: (executable: string, args: string[]) => boolean, launch: (request: {executable: string, args: string[], env: object, signal?: AbortSignal}) => Promise<ZygoteChild|null>, status: () => object}}
 */
function createHelperZygote(options = {}) {
    const sourceEnv = options.env || process.env;
    const setting = options.mode ? { mode: options.mode, valid: true } : resolveHelperZygoteMode(sourceEnv);
    const platform = options.platform || process.platform;
    const appDir = options.appDir || APPLICATION_ROOT;
    const helperNames = options.helperNames || ZYGOTE_HELPER_NAMES;
    const zygoteScript = options.zygoteScript || path.join(appDir, ZYGOTE_SCRIPT_NAME);
    const allowed = new Set([...helperNames].map((name) => path.join(appDir, name)));
    const resolvePython = options.pythonExecutable
        ? () => options.pythonExecutable
        : () => require('../../config/python').PYTHON_EXECUTABLE;
    const environmentFactory = options.createChildEnvironment || createChildEnvironment;
    const spawn = options.spawn || childProcess.spawn;
    const emit = options.emitEvent || emitEvent;
    const kill = options.kill || process.kill.bind(process);
    const setTimer = options.setTimeout || setTimeout;
    const clearTimer = options.clearTimeout || clearTimeout;
    const launchTimeoutMs = options.launchTimeoutMs || DEFAULT_LAUNCH_TIMEOUT_MS;
    const readyTimeoutMs = options.readyTimeoutMs || DEFAULT_READY_TIMEOUT_MS;
    const restartDelaysMs = options.restartDelaysMs || DEFAULT_RESTART_DELAYS_MS;
    const tmpRoot = options.tmpRoot || os.tmpdir();
    const cwd = options.cwd || process.cwd();
    const oomWrapper = options.oomWrapper || null;
    const wrapCommand = options.wrapCommand || ((state, file, args) => ({ file, args, wrapped: null }));
    const listen = options.listen || listenOnUnixSocket;
    const runSoon = options.setImmediate || setImmediate;
    const now = options.now || Date.now;
    const stableResetMs = options.stableResetMs || DEFAULT_STABLE_RESET_MS;
    const reportIntervalMs = options.fallbackReportIntervalMs || DEFAULT_FALLBACK_REPORT_INTERVAL_MS;
    const lostSettleMs = options.lostSettleMs || DEFAULT_LOST_SETTLE_MS;
    const probeFacts = options.probeFacts || defaultProbeFacts;
    const onUnsettledGroup = options.onUnsettledGroup || defaultUnsettledGroup;
    const acknowledgeExit = options.acknowledgeExit || null;

    let state = 'idle';
    let pythonExecutable = null;
    let bootEnvironment = null;
    let bootEnvironmentDigest = null;
    let freshFacts = null;
    let launchesServed = 0;
    let disabledReason = null;
    let disabledAt = null;
    const fallbackCounts = Object.create(null);
    const fallbackReports = new Map();
    let socketDirectory = null;
    let socketPath = null;
    let server = null;
    let zygote = null;
    let startPromise = null;
    let restarts = 0;
    let launchTimeoutsInRow = 0;
    let nextId = 0;
    let lastReady = null;
    const pendingByToken = new Map();
    const pendingById = new Map();

    function note(outcome, extra) {
        try {
            emit('runtime.helper_zygote', { outcome, extra });
        } catch {
            // Logging never changes the outcome.
        }
    }

    /**
     * Count one fallback; log it at most once per reason per report window,
     * with the number of fallbacks of that reason since the last line.
     * @param {string} reason Closed fallback reason.
     * @param {object} [detail] Extra event keys (`rule`, `bytes`, `stderr_tail`).
     * @returns {null} Always null (the caller's launch result).
     */
    function fallback(reason, detail = null) {
        fallbackCounts[reason] = (fallbackCounts[reason] || 0) + 1;
        const report = fallbackReports.get(reason) || { at: null, unreported: 0 };
        report.unreported += 1;
        const at = now();
        if (report.at === null || at - report.at >= reportIntervalMs) {
            note('fallback', {
                reason, action: 'direct_spawn', count: report.unreported,
                ...(disabledReason && disabledReason !== reason ? { disabled_reason: disabledReason } : {}),
                ...(detail || {})
            });
            report.at = at;
            report.unreported = 0;
        }
        fallbackReports.set(reason, report);
        return null;
    }

    function disable(reason, detail = null) {
        state = 'disabled';
        // The first reason stands: later calls fall back as `unavailable`
        // and carry it as `disabled_reason`.
        if (disabledReason === null) {
            disabledReason = reason;
            disabledAt = new Date(now()).toISOString();
        }
        fallback(reason, detail);
        stopProcess();
        failAllPending();
    }

    /** Poll until the lost helper's group is gone, within the terminator's bound (+ one retry). */
    async function settleLostGroup(pid) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            if (attempt > 0) {
                killQuietly(kill, -pid, 'SIGKILL');
                killQuietly(kill, pid, 'SIGKILL');
            }
            const deadline = now() + lostSettleMs;
            for (;;) {
                let alive;
                try {
                    kill(-pid, 0);
                    alive = true;
                } catch (error) {
                    alive = error?.code !== 'ESRCH';
                }
                if (!alive) return true;
                if (now() >= deadline) break;
                await new Promise((resolve) => setTimer(resolve, LOST_POLL_MS));
            }
        }
        onUnsettledGroup(pid);
        return false;
    }

    function defaultProbeFacts({ file, args, env, cwd: probeCwd, timeoutMs }) {
        return new Promise((resolve, reject) => {
            let child;
            try {
                child = spawn(file, args, {
                    cwd: probeCwd, env, detached: true, shell: false,
                    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
                });
            } catch (error) {
                reject(error);
                return;
            }
            let output = '';
            let finished = false;
            const finish = (error, value) => {
                if (finished) return;
                finished = true;
                clearTimer(timer);
                if (error) reject(error); else resolve(value);
            };
            const timer = setTimer(() => {
                killQuietly(kill, child.pid, 'SIGKILL');
                finish(new Error('facts probe timed out'));
            }, timeoutMs);
            child.stdout?.setEncoding('utf8');
            child.stdout?.on('data', (chunk) => {
                output += chunk;
                if (output.length > FACTS_OUTPUT_LIMIT) {
                    killQuietly(kill, child.pid, 'SIGKILL');
                    finish(new Error('facts probe output too large'));
                }
            });
            child.stderr?.resume();
            child.on('error', (error) => finish(error));
            child.on('close', (code) => {
                if (code !== 0) return finish(new Error(`facts probe exited ${code}`));
                try {
                    finish(null, JSON.parse(output));
                } catch (error) {
                    finish(error);
                }
            });
        });
    }

    function defaultUnsettledGroup() {
        // As an unverified termination: no further native work beside a
        // possible orphan; the lost helper's command is never reported.
        try {
            require('./native-runtime-status').quarantineNativeRuntime();
        } catch { /* best effort */ }
        try {
            recordNativeQuarantine();
        } catch { /* best effort */ }
        try {
            emit('native.quarantined', {
                audience: 'slice', outcome: 'quarantined', error_code: 'NATIVE_TERMINATION_UNVERIFIED'
            });
        } catch { /* logging never changes the outcome */ }
    }

    function failAllPending() {
        for (const pending of [...pendingByToken.values()]) abandon(pending, null);
    }

    function stopProcess() {
        const current = zygote;
        zygote = null;
        if (!current) return;
        current.expectedExit = true;
        try { current.process.stdin?.end(); } catch { /* gone */ }
        if (Number.isSafeInteger(current.process.pid)) killQuietly(kill, current.process.pid, 'SIGKILL');
    }

    function ensureServer() {
        if (server) return Promise.resolve();
        socketDirectory = fs.mkdtempSync(path.join(tmpRoot, 'r3d-helper-zygote-'));
        fs.chmodSync(socketDirectory, 0o700);
        socketPath = path.join(socketDirectory, 'launch.sock');
        return listen(socketPath, onConnection).then((created) => {
            server = created;
        });
    }

    function onConnection(socket) {
        socket.on('error', () => {});
        let buffered = Buffer.alloc(0);
        const timer = setTimer(() => socket.destroy(), HELLO_TIMEOUT_MS);
        timer?.unref?.();
        const onData = (chunk) => {
            buffered = Buffer.concat([buffered, chunk]);
            if (buffered.length < HELLO_LENGTH) return;
            socket.removeListener('data', onData);
            clearTimer(timer);
            socket.pause();
            const hello = parseHello(buffered.subarray(0, HELLO_LENGTH));
            const rest = buffered.subarray(HELLO_LENGTH);
            const pending = hello ? pendingByToken.get(hello.token) : undefined;
            if (!pending || pending.streams[hello.kind]) {
                socket.destroy();
                return;
            }
            attachStream(pending, hello.kind, socket, rest);
        };
        socket.on('data', onData);
    }

    function attachStream(pending, kind, socket, rest) {
        pending.streams[kind] = socket;
        const onEarlyClose = () => abandon(pending, 'protocol');
        pending.closeListeners.push([socket, onEarlyClose]);
        socket.once('close', onEarlyClose);
        if (kind === 'status') {
            const onData = (chunk) => {
                for (const event of pending.statusParser.push(chunk)) {
                    // Only the PID may come before the helper is released: a
                    // second PID, an exit or a signal here is a broken launch.
                    if (event.type !== 'pid' || pending.pid !== null) return abandon(pending, 'protocol');
                    pending.pid = event.pid;
                }
                complete(pending);
            };
            pending.statusListener = onData;
            socket.on('data', onData);
            socket.resume();
            if (rest.length) onData(rest);
            return;
        }
        // Nothing may precede the go byte on a helper's stream.
        if (rest.length) return abandon(pending, 'protocol');
        complete(pending);
    }

    function complete(pending) {
        const { status, stdout, stderr } = pending.streams;
        if (pending.done || pending.pid === null || !status || !stdout || !stderr || !pending.acknowledged) return;
        finishPending(pending);
        status.removeListener('data', pending.statusListener);
        for (const [stream, listener] of pending.closeListeners) stream.removeListener('close', listener);
        launchTimeoutsInRow = 0;
        launchesServed += 1;
        const child = new ZygoteChild({
            pid: pending.pid, stdout, stderr, status, statusParser: pending.statusParser, kill, settleLostGroup, acknowledgeExit
        });
        pending.resolve(child);
    }

    function finishPending(pending) {
        pending.done = true;
        clearTimer(pending.timer);
        pending.signal?.removeEventListener('abort', pending.onAbort);
        for (const [stream, listener] of pending.closeListeners) stream.removeListener('close', listener);
        pendingByToken.delete(pending.token);
        pendingById.delete(pending.id);
    }

    /**
     * The launch budget ran out. Node runs due timers before it polls I/O, so
     * after a stall of the event loop the zygote's answer may be waiting
     * unread: give I/O one turn first. A launch the zygote did answer (its
     * acknowledgement or the helper's PID arrived) is given one more budget
     * and, should it still not complete, never counts toward a stuck zygote.
     */
    function onLaunchTimer(pending) {
        if (pending.done) return;
        runSoon(() => {
            if (pending.done) return;
            const answered = pending.acknowledged || pending.pid !== null;
            if (answered && !pending.graced) {
                pending.graced = true;
                pending.timer = setTimer(() => onLaunchTimer(pending), launchTimeoutMs);
                pending.timer?.unref?.();
                return;
            }
            abandon(pending, 'launch_timeout', { countsAsStuck: !answered });
        });
    }

    function abandon(pending, reason, { countsAsStuck = true } = {}) {
        if (pending.done) return;
        finishPending(pending);
        if (pending.pid !== null) {
            killQuietly(kill, -pending.pid, 'SIGKILL');
            killQuietly(kill, pending.pid, 'SIGKILL');
        }
        for (const stream of Object.values(pending.streams)) stream?.destroy();
        if (reason === 'launch_timeout' && countsAsStuck) {
            launchTimeoutsInRow += 1;
            if (launchTimeoutsInRow >= STUCK_AFTER_LAUNCH_TIMEOUTS && zygote) {
                launchTimeoutsInRow = 0;
                const stuck = zygote;
                killQuietly(kill, stuck.process.pid, 'SIGKILL');
            }
        }
        pending.resolve(reason ? fallback(reason) : null);
    }

    function onControlLine(current, line) {
        const message = decodeControlLine(line);
        if (!message) return;
        if (message.event === 'ready') return onReady(current, message);
        const pending = pendingById.get(message.id);
        if (!pending) return;
        if (message.ok === true) {
            pending.acknowledged = true;
            complete(pending);
        } else {
            abandon(pending, 'refused');
        }
    }

    function onReady(current, message) {
        if (current !== zygote || current.ready) return;
        current.ready = true;
        clearTimer(current.readyTimer);
        lastReady = {
            pid: current.process.pid,
            rss_bytes: Number(message.rss_bytes) || 0,
            threads: Number(message.threads) || 0,
            preloaded: Array.isArray(message.preloaded) ? message.preloaded.length : 0,
            failed: Array.isArray(message.failed) ? message.failed.length : 0
        };
        // A fresh helper would print what the imports printed; a forked one
        // would not. Such a zygote cannot give identical output bytes. The
        // zygote captures fds 1 and 2 during its imports (C-level writes
        // included) and reports them; its own stderr must also be silent.
        const importBytes = Number(message.import_output_bytes);
        if (!Number.isSafeInteger(importBytes) || importBytes > 0 || current.stderrBytes > 0) {
            return disable('import_output', {
                bytes: Number.isSafeInteger(importBytes) && importBytes > 0 ? importBytes : current.stderrBytes,
                stderr_tail: printable(message.import_output_head || current.stderrTail)
            });
        }
        if (lastReady.threads !== 1) return disable('threads', { threads: lastReady.threads });
        if (!Array.isArray(message.extra_fds) || message.extra_fds.length > 0) return disable('open_fds');
        // Process-wide state a preloaded library could have changed (FPU
        // flush-to-zero, locale, signal dispositions, interpreter flags) must
        // equal a fresh interpreter's, or a forked helper is not the same process.
        const differing = factsDifference(freshFacts, message.facts);
        if (differing) return disable('state_mismatch', { rule: differing });
        state = 'ready';
        note('started', { bytes: lastReady.rss_bytes, threads: lastReady.threads });
        current.stableTimer = setTimer(() => {
            if (zygote === current && current.ready && !current.exited) restarts = 0;
        }, stableResetMs);
        current.stableTimer?.unref?.();
        current.resolveStart();
    }

    function onZygoteExit(current, code, signal) {
        if (current.exited) return;
        current.exited = true;
        clearTimer(current.readyTimer);
        if (current.stableTimer) clearTimer(current.stableTimer);
        current.resolveStart();
        if (zygote === current) zygote = null;
        // Launches still waiting for this zygote's acknowledgement take the
        // direct spawn; helpers already running are watched by their waiters.
        for (const pending of [...pendingByToken.values()]) {
            if (!pending.acknowledged) abandon(pending, 'unavailable');
        }
        if (current.expectedExit || state === 'disabled' || state === 'stopped') return;
        if (restarts >= restartDelaysMs.length) {
            disable('restart_limit');
            return;
        }
        const delay = restartDelaysMs[restarts];
        restarts += 1;
        state = 'restarting';
        note('restarting', {
            reason: current.ready ? 'zygote_exited' : 'start_failed',
            count: restarts,
            exit_code: Number.isSafeInteger(code) ? code : null,
            signal: typeof signal === 'string' ? signal : null,
            stderr_tail: printable(current.stderrTail)
        });
        const timer = setTimer(() => {
            if (state === 'restarting') spawnZygote();
        }, delay);
        timer?.unref?.();
    }

    function spawnZygote() {
        state = 'starting';
        let resolveStart;
        const started = new Promise((resolve) => { resolveStart = resolve; });
        const verdict = oomWrapper ? oomWrapper.resolve() : null;
        Promise.resolve(verdict).then((wrapperState) => {
            if (state !== 'starting' || freshFacts) return wrapperState;
            // One fresh interpreter, started exactly as a helper is (same
            // wrapper, environment and cwd), tells what the zygote's
            // process-wide state must be. Read once; it does not change.
            const probe = wrapCommand(wrapperState, pythonExecutable, [zygoteScript, '--facts']);
            return Promise.resolve(probeFacts({
                file: probe.file, args: probe.args, env: bootEnvironment, cwd, timeoutMs: readyTimeoutMs
            })).then((facts) => {
                if (!facts || typeof facts !== 'object' || Array.isArray(facts)) throw new Error('facts');
                freshFacts = facts;
                return wrapperState;
            }, () => {
                resolveStart();
                disable('state_probe_failed');
                return null;
            });
        }).then((wrapperState) => {
            if (state !== 'starting') return resolveStart();
            const command = wrapCommand(wrapperState, pythonExecutable, [
                zygoteScript, '--socket', socketPath, '--env-sha256', bootEnvironmentDigest
            ]);
            let spawned;
            try {
                spawned = spawn(command.file, command.args, {
                    cwd,
                    env: bootEnvironment,
                    detached: true,
                    shell: false,
                    stdio: ['pipe', 'pipe', 'pipe'],
                    windowsHide: true
                });
            } catch {
                resolveStart();
                return disable('start_failed');
            }
            const current = {
                process: spawned, ready: false, expectedExit: false,
                stderrBytes: 0, stderrTail: '', resolveStart: () => resolveStart()
            };
            zygote = current;
            spawned.unref?.();
            spawned.stdin?.on('error', () => {});
            spawned.stdout?.on('error', () => {});
            spawned.stderr?.on('error', () => {});
            let pendingText = '';
            spawned.stdout?.setEncoding('utf8');
            spawned.stdout?.on('data', (chunk) => {
                pendingText += chunk;
                let newline;
                while ((newline = pendingText.indexOf('\n')) !== -1) {
                    const line = pendingText.slice(0, newline);
                    pendingText = pendingText.slice(newline + 1);
                    onControlLine(current, line);
                }
            });
            spawned.stderr?.setEncoding('utf8');
            spawned.stderr?.on('data', (chunk) => {
                if (!current.ready) current.stderrBytes += Buffer.byteLength(chunk, 'utf8');
                current.stderrTail = (current.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
            });
            // A failed spawn (no PID) reports `error` and never `exit`.
            spawned.on('error', () => {
                if (!Number.isSafeInteger(spawned.pid)) onZygoteExit(current, null, null);
            });
            spawned.once('exit', (code, signal) => onZygoteExit(current, code, signal));
            for (const stream of [spawned.stdin, spawned.stdout, spawned.stderr]) stream?.unref?.();
            current.readyTimer = setTimer(() => {
                if (current.ready) return;
                fallback('ready_timeout');
                killQuietly(kill, spawned.pid, 'SIGKILL');
            }, readyTimeoutMs);
            current.readyTimer?.unref?.();
        }).catch(() => {
            resolveStart();
            disable('start_failed');
        });
        return started;
    }

    /**
     * Start the zygote (idempotent). Resolves when it is ready or has been
     * given up on; never rejects.
     * @returns {Promise<void>}
     */
    function start() {
        if (startPromise) return startPromise;
        if (setting.mode !== 'on') {
            state = 'disabled';
            if (!setting.valid) fallback('invalid_setting');
            startPromise = Promise.resolve();
            return startPromise;
        }
        if (platform === 'win32') {
            state = 'disabled';
            fallback('unsupported_platform');
            startPromise = Promise.resolve();
            return startPromise;
        }
        state = 'starting';
        startPromise = Promise.resolve().then(() => {
            pythonExecutable = resolvePython();
            bootEnvironment = environmentFactory(sourceEnv, platform);
            bootEnvironmentDigest = environmentDigest(bootEnvironment);
            return ensureServer();
        }).then(() => spawnZygote()).catch(() => {
            disable('start_failed');
        });
        return startPromise;
    }

    /**
     * Stop the zygote (service shutdown): new helper calls take the direct
     * spawn; helpers already running finish under their own command runner.
     */
    function stop() {
        if (state === 'stopped') return;
        state = 'stopped';
        stopProcess();
        failAllPending();
        if (server) {
            try { server.close(); } catch { /* closed */ }
            server = null;
        }
        if (socketDirectory) {
            try { fs.rmSync(socketDirectory, { recursive: true, force: true }); } catch { /* tmpfs goes with the container */ }
            socketDirectory = null;
        }
    }

    /**
     * Whether a command is a helper call the zygote may serve: the zygote's
     * own interpreter running one of the fixed helpers by its absolute path.
     */
    function eligible(executable, args) {
        if (setting.mode !== 'on' || platform === 'win32') return false;
        if (!Array.isArray(args) || typeof args[0] !== 'string' || !allowed.has(args[0])) return false;
        if (!args.every((item) => typeof item === 'string')) return false;
        const python = pythonExecutable || safeResolvePython();
        return typeof executable === 'string' && executable === python;
    }

    function safeResolvePython() {
        try {
            return resolvePython();
        } catch {
            return null;
        }
    }

    /**
     * Fork one helper. Resolves the child (PID known, both streams held, not
     * yet running: `attach()` releases it, `discard()` kills it), or null when
     * the call must take the direct spawn. Never rejects.
     * @param {{executable: string, args: string[], env: object, signal?: AbortSignal}} request Helper call.
     * @returns {Promise<ZygoteChild|null>}
     */
    function launch(request) {
        if (!eligible(request?.executable, request?.args)) return Promise.resolve(null);
        if (state === 'idle') start();
        if (state !== 'ready') return Promise.resolve(fallback(stateReason()));
        if (environmentDigest(request.env) !== bootEnvironmentDigest) return Promise.resolve(fallback('env_mismatch'));
        if (request.signal?.aborted) return Promise.resolve(null);
        let line;
        const id = nextId++;
        const launchTag = crypto.randomBytes(16).toString('hex');
        try {
            line = encodeLaunchRequest({
                id, token: launchTag, script: request.args[0], argv: request.args.slice(1), cwd, env: request.env
            });
        } catch {
            return Promise.resolve(fallback('protocol'));
        }
        // The zygote refuses a longer line; it is never sent.
        if (Buffer.byteLength(line, 'utf8') > MAX_REQUEST_LINE_BYTES) return Promise.resolve(fallback('request_too_large'));
        return new Promise((resolve) => {
            const pending = {
                id,
                token: launchTag,
                pid: null,
                acknowledged: false,
                done: false,
                streams: {},
                closeListeners: [],
                statusParser: createStatusParser(),
                signal: request.signal,
                resolve
            };
            pending.onAbort = () => abandon(pending, null);
            pendingByToken.set(pending.token, pending);
            pendingById.set(pending.id, pending);
            pending.timer = setTimer(() => onLaunchTimer(pending), launchTimeoutMs);
            pending.timer?.unref?.();
            request.signal?.addEventListener('abort', pending.onAbort, { once: true });
            try {
                zygote.process.stdin.write(line);
            } catch {
                abandon(pending, 'write_failed');
            }
        });
    }

    function stateReason() {
        if (state === 'starting') return 'starting';
        if (state === 'stopped') return 'stopped';
        return 'unavailable';
    }

    function status() {
        return {
            mode: setting.mode,
            state,
            restarts,
            pid: zygote?.process?.pid ?? null,
            rss_bytes: lastReady?.rss_bytes ?? null,
            in_flight_launches: pendingByToken.size,
            launches_served: launchesServed,
            fallbacks: { ...fallbackCounts },
            disabled_reason: disabledReason,
            disabled_at: disabledAt
        };
    }

    return Object.freeze({ start, stop, eligible, launch, status });
}

module.exports = {
    DEFAULT_LAUNCH_TIMEOUT_MS,
    DEFAULT_READY_TIMEOUT_MS,
    DEFAULT_RESTART_DELAYS_MS,
    FALLBACK_REASONS,
    HELLO_LENGTH,
    MAX_REQUEST_LINE_BYTES,
    ZYGOTE_HELPER_NAMES,
    ZYGOTE_SCRIPT_NAME,
    ZygoteChild,
    createHelperZygote,
    createStatusParser,
    decodeControlLine,
    encodeLaunchRequest,
    environmentDigest,
    factsDifference,
    parseHello,
    resolveHelperZygoteMode,
    signalName
};
