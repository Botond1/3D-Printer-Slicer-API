'use strict';

/**
 * 3.11.0: readiness while the 3.10.0 fast lane runs. The lane's one job runs
 * beyond the normal slots and `getQueueStatus().activeJobs` counts it, so the
 * queue probe admits `maxConcurrent + 1` active jobs exactly while the
 * (non-enumerable) `fastLaneActive` is true, and `maxConcurrent` otherwise.
 * 3.10.0 answered 503 on `/ready` and `/health` whenever the lane ran beside
 * full normal slots.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
// Loading the queue resolves the Python helper executable once (see queue-fast-lane.test.js).
process.env.PYTHON_EXECUTABLE = process.env.PYTHON_EXECUTABLE || process.execPath;
const { createReadinessService } = require('../../../app/services/readiness.service');
const { createSliceQueue } = require('../../../app/services/slice/queue');

function queueStatus({ activeJobs, maxConcurrent = 2, fastLaneActive }) {
    const status = { queueLength: 0, activeJobs, maxConcurrent, maxQueueLength: 24, maxQueuePerClient: 20 };
    Object.defineProperty(status, 'acceptingJobs', { value: true, enumerable: false });
    if (fastLaneActive !== undefined) {
        Object.defineProperty(status, 'fastLaneActive', { value: fastLaneActive, enumerable: false });
    }
    return status;
}

function readiness(getQueueStatus) {
    return createReadinessService({
        clock: () => 0,
        cacheMs: 0,
        getQueueStatus,
        getNativeRuntimeStatus: () => ({ available: true, quarantined: false }),
        getPricing: () => ({ FDM: { PLA: 800 }, SLA: { Standard: 1800 } }),
        probes: { storage: () => true, config: () => true }
    });
}

test('one job beyond the normal slots is ready only while the lane runs', () => {
    const cases = [
        { activeJobs: 3, fastLaneActive: true, ready: true },
        { activeJobs: 3, fastLaneActive: false, ready: false },
        { activeJobs: 3, fastLaneActive: undefined, ready: false },
        { activeJobs: 3, fastLaneActive: 'true', ready: false },
        { activeJobs: 3, fastLaneActive: 1, ready: false },
        { activeJobs: 4, fastLaneActive: true, ready: false },
        { activeJobs: 2, fastLaneActive: false, ready: true },
        { activeJobs: 2, fastLaneActive: true, ready: true },
        { activeJobs: 0, fastLaneActive: undefined, ready: true }
    ];
    for (const entry of cases) {
        const status = readiness(() => queueStatus(entry)).getFreshStatus();
        const label = JSON.stringify(entry);
        assert.equal(status.ready, entry.ready, label);
        assert.equal(status.probes.queue, entry.ready, label);
        assert.deepEqual(status.reasonCodes, entry.ready ? [] : ['QUEUE_UNAVAILABLE'], label);
    }
});

test('the payload is unchanged: fastLaneActive stays out of the serialized queue', () => {
    const status = readiness(() => queueStatus({ activeJobs: 3, fastLaneActive: true })).getFreshStatus();
    assert.equal(status.ready, true);
    assert.deepEqual(Object.keys(status.queue).sort(),
        ['acceptingJobs', 'activeJobs', 'maxConcurrent', 'maxQueueLength', 'maxQueuePerClient', 'queueLength']);
    assert.equal(JSON.stringify(status).includes('fastLane'), false);
});

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function createQueue(fastLane) {
    return createSliceQueue({
        maxConcurrent: 2,
        maxQueueLength: 64,
        maxQueuePerClient: 64,
        maxWaitMs: 600_000,
        fastLane,
        isRuntimeAvailable: () => true,
        emitEvent: () => {},
        recordQueueRejection: () => {},
        captureContext: () => ({}),
        runWithContext: (context, callback) => callback()
    });
}

function enqueue(queue, running, options = {}) {
    const job = { gate: deferred(), controller: new AbortController() };
    job.settled = queue.enqueueSliceJob((signal) => {
        running.add(job);
        signal.addEventListener('abort', () => job.gate.reject(signal.reason), { once: true });
        return job.gate.promise;
    }, { queueKey: 'shop', signal: job.controller.signal, ...options });
    job.settled.catch(() => {}).finally(() => running.delete(job));
    return job;
}

test('a real queue with the lane busy beside full normal slots is ready', async () => {
    const queue = createQueue({ enabled: true });
    const running = new Set();
    const jobs = [enqueue(queue, running), enqueue(queue, running), enqueue(queue, running, { fastLane: true })];
    await flush();
    const status = queue.getQueueStatus();
    assert.equal(status.activeJobs, 3);
    assert.equal(status.fastLaneActive, true);
    // The 3.10.0 rule refused exactly this state.
    assert.equal(status.activeJobs <= status.maxConcurrent, false);
    assert.equal(readiness(queue.getQueueStatus).getFreshStatus().ready, true);
    for (const job of jobs) job.gate.resolve();
    await Promise.all(jobs.map((job) => job.settled));
    assert.equal(queue.getQueueStatus().activeJobs, 0);
});

/** Deterministic pseudo-random sequence (mulberry32). */
function random(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

for (const [label, fastLane, limit] of [['on', { enabled: true }, 3], ['off', { enabled: false }, 2]]) {
    test(`with the lane ${label}, activeJobs never exceeds ${limit} (maxConcurrent 2) and readiness never drops`, async () => {
        const next = random(label === 'on' ? 20261207 : 7);
        const queue = createQueue(fastLane);
        const running = new Set();
        const all = [];
        let peak = 0;
        let laneSeen = false;
        for (let step = 0; step < 400; step += 1) {
            const roll = next();
            if (roll < 0.5 && all.length < 300) {
                all.push(enqueue(queue, running, next() < 0.6 ? { fastLane: true } : {}));
            } else if (running.size > 0) {
                const job = [...running][Math.floor(next() * running.size)];
                if (roll < 0.92) job.gate.resolve(step);
                else job.controller.abort(new Error('client left'));
            }
            await flush();
            const status = queue.getQueueStatus();
            peak = Math.max(peak, status.activeJobs);
            laneSeen ||= status.fastLaneActive === true;
            assert.ok(status.activeJobs <= limit, `step ${step}: ${status.activeJobs} active`);
            if (status.fastLaneActive !== true) assert.ok(status.activeJobs <= 2, `step ${step}: no lane, ${status.activeJobs} active`);
            assert.equal(readiness(queue.getQueueStatus).getFreshStatus().probes.queue, true, `step ${step}`);
        }
        assert.equal(peak, limit, 'the sequence reaches the limit');
        assert.equal(laneSeen, label === 'on');
        for (const job of all) job.gate.resolve();
        await Promise.allSettled(all.map((job) => job.settled));
        assert.equal(queue.getQueueStatus().activeJobs, 0);
    });
}
