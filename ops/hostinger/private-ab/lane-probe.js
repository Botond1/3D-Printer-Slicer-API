'use strict';
// Fast-lane probe for the private A/B (MAX_CONCURRENT_SLICES=1 there): one large
// asynchronous job, then a small cube five seconds later. Records when each
// started to run and completed. The key is read from the environment and never printed.
// 3.11.0 (S2): /ready is polled every 500 ms while the jobs are in flight; a poll
// taken while BOTH jobs were last seen `running` (the normal slot and the lane
// busy) must answer 200 on B and C (readiness counts the lane job) and shows at
// least one 503 on A (3.10.0 counts the lane job against the normal slots).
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
    const small = await submit('cube-40.stl', 'cube.stl');
    const capabilities = await fetch(`${base}/capabilities`, { headers: { 'x-slicer-api-key': key } }).then((r) => r.json()).catch(() => ({}));
    const [bigDone, smallDone] = await Promise.all([watch(big, 'big'), watch(small, 'small')]);
    watching = false;
    await poller;
    // a poll counts only when both jobs were seen running before AND after it was sent
    const during = polls.filter((p) => p.both_running);
    const notReady = during.filter((p) => p.status !== 200).length;
    const wantAll200 = side !== 'A';
    const ready = { polls: polls.length, both_running_polls: during.length, both_running_not_200: notReady,
        expectation: wantAll200 ? 'every both-running poll 200' : 'at least one both-running poll 503' };
    ready.met = during.length >= 3 && (wantAll200 ? notReady === 0 : during.some((p) => p.status === 503));
    const report = { side, fast_lane: capabilities.fast_lane || null, big: { ...bigDone, job: undefined }, small: { ...smallDone, job: undefined },
        small_finished_before_big: smallDone.completed_s < bigDone.completed_s, ready };
    report.expectation_met = ready.met && report.small_finished_before_big
        && bigDone.final === 'completed' && smallDone.final === 'completed';
    fs.writeFileSync(`/out/lane-${side}.json`, `${JSON.stringify({ ...report, ready_polls: polls }, null, 2)}\n`);
    console.log(JSON.stringify(report));
    process.exit(report.expectation_met ? 0 : 4);
})().catch((error) => { console.error(`FATAL ${error && error.message}`); process.exit(2); });
