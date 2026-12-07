'use strict';
// Fast-lane probe for the private A/B (MAX_CONCURRENT_SLICES=1 there): one large
// asynchronous job, then, five seconds later, SMALL_RUNS small cubes one after
// another (each submitted when the one before it completed). Records when each
// started to run and completed. The key is read from the environment and never printed.
// 3.11.0 (S2): /ready is polled every 500 ms while the jobs are in flight. The
// service answers /ready from a 5 s cache, and one cube is in the lane for about
// 4 s: a single cube can fall between two refreshes (the first version of this
// probe saw no 503 on 3.10.0 that way), so the lane is kept busy for several
// refresh periods. B and C (readiness counts the lane job): EVERY poll of the run
// answers 200. A (3.10.0 counts the lane job against the normal slots): at least
// one poll answers 503; because of the cache it may arrive up to 5 s after the
// two jobs last ran together, so the whole run is searched.
// Exit 0 = expectation met, 4 = not met, 2 = probe error.
const fs = require('node:fs');
const side = process.argv[2] || 'X';
const base = `http://${process.env.AB_HOST || 'r3d-s390-private'}:3000`;
const key = process.env.SLICE_SERVICE_WOOCOMMERCE_API_KEY || '';
const fields = { material: 'PLA', layerHeight: '0.2', infill: '20', printerProfile: 'P1S', orientationMode: 'preserve' };
const started = Date.now();
const at = () => Math.round((Date.now() - started) / 100) / 10;
const seen = {};
const polls = [];
const SMALL_RUNS = 6;
let watching = true;

async function submit(file, name) {
    const form = new FormData();
    form.append('choosenFile', new Blob([fs.readFileSync(`/corpus/${file}`)]), name);
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    const response = await fetch(`${base}/bambu/slice`, { method: 'POST', headers: { 'x-slicer-api-key': key, Prefer: 'respond-async' }, body: form });
    const body = await response.json();
    return { status: response.status, job: body.job_id, submitted_s: at() };
}

async function pollReady() {
    while (watching) {
        const both = seen.big === 'running' && seen.small === 'running';
        const status = await fetch(`${base}/ready`).then((r) => r.status, () => 'error');
        polls.push({ at_s: at(), status, both_running: both && seen.big === 'running' && seen.small === 'running' });
        await new Promise((ok) => setTimeout(ok, 500));
    }
}

async function watch(record, name) {
    for (;;) {
        await new Promise((ok) => setTimeout(ok, 500));
        const response = await fetch(`${base}/bambu/slice/jobs/${record.job}`, { headers: { 'x-slicer-api-key': key } });
        const body = await response.json();
        seen[name] = body.status;
        if (body.status === 'running' && record.running_s === undefined) record.running_s = at();
        if (['completed', 'failed', 'expired', 'cancelled'].includes(body.status)) {
            record.final = body.status;
            record.result_status = body.result_status;
            record.completed_s = at();
            record.print_time_seconds = body.result?.stats?.print_time_seconds;
            return record;
        }
        if (at() > 900) { record.final = 'probe_timeout'; return record; }
    }
}

(async () => {
    const poller = pollReady();
    const big = await submit('pillars-900-open.stl', 'pillars.stl');
    await new Promise((ok) => setTimeout(ok, 5000));
    const capabilities = await fetch(`${base}/capabilities`, { headers: { 'x-slicer-api-key': key } }).then((r) => r.json()).catch(() => ({}));
    const bigWatch = watch(big, 'big');
    const smalls = [];
    for (let n = 0; n < SMALL_RUNS; n += 1) {
        const small = await submit('cube-40.stl', 'cube.stl');
        smalls.push(await watch(small, 'small'));
        seen.small = undefined;
    }
    const bigDone = await bigWatch;
    watching = false;
    await poller;
    // `both_running`: both jobs were last seen running when the poll was sent
    const during = polls.filter((p) => p.both_running);
    const notReady = polls.filter((p) => p.status !== 200);
    const wantAll200 = side !== 'A';
    const ready = { polls: polls.length, both_running_polls: during.length, not_200: notReady.length,
        not_200_statuses: [...new Set(notReady.map((p) => p.status))],
        both_running_not_200: during.filter((p) => p.status !== 200).length,
        expectation: wantAll200 ? 'every poll of the run 200' : 'at least one poll 503' };
    ready.met = during.length >= 10 && (wantAll200 ? notReady.length === 0 : notReady.some((p) => p.status === 503));
    const smallsDone = smalls.every((s) => s.final === 'completed' && s.result_status === 200);
    const smallsBeforeBig = smalls.filter((s) => s.completed_s < bigDone.completed_s).length;
    const report = { side, fast_lane: capabilities.fast_lane || null, big: { ...bigDone, job: undefined },
        smalls: smalls.map((s) => ({ ...s, job: undefined })),
        smalls_finished_before_big: smallsBeforeBig, ready };
    report.expectation_met = ready.met && smallsBeforeBig >= 1 && bigDone.final === 'completed' && smallsDone;
    fs.writeFileSync(`/out/lane-${side}.json`, `${JSON.stringify({ ...report, ready_polls: polls }, null, 2)}\n`);
    console.log(JSON.stringify(report));
    process.exit(report.expectation_met ? 0 : 4);
})().catch((error) => { console.error(`FATAL ${error && error.message}`); process.exit(2); });
