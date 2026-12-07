'use strict';

/**
 * Benchmark of the Python helper fork server (Linux): N runs of
 * `inspect_mesh.py` on one model, spawned directly and through the zygote,
 * alternating, printing min / median / max wall time of each.
 *
 *     node scripts/bench-helper-zygote.js [--runs 20] [--model /path/model.stl]
 *
 * Without --model a 20 x 12 x 8 mm box and a 40 960-triangle sphere are
 * generated with trimesh into a private temporary directory.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function option(name, fallback) {
    const index = process.argv.indexOf(name);
    return index === -1 ? fallback : process.argv[index + 1];
}

function stats(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
    return { min: sorted[0], median, max: sorted.at(-1) };
}

async function main() {
    if (process.platform !== 'linux') {
        console.log(`helper zygote benchmark skipped: Linux only (this is ${process.platform})`);
        return;
    }
    const runs = Number(option('--runs', '20'));
    const { createCommandRunner, createOomWrapper, wrapCommand, resolvePythonHelper } = {
        ...require('../app/services/slice/command'),
        ...require('../app/services/slice/helper-paths')
    };
    const { createHelperZygote } = require('../app/services/slice/helper-zygote');
    const { PYTHON_EXECUTABLE } = require('../app/config/python');
    let work = null;
    const models = [];
    if (option('--model', null)) {
        models.push(path.resolve(option('--model', null)));
    } else {
        work = fs.mkdtempSync(path.join(os.tmpdir(), 'r3d-zygote-bench-'));
        const generated = spawnSync(PYTHON_EXECUTABLE, ['-c', [
            'import sys, trimesh',
            "trimesh.creation.box(extents=(20, 12, 8)).export(sys.argv[1] + '/box.stl')",
            "trimesh.creation.icosphere(subdivisions=6, radius=20).export(sys.argv[1] + '/sphere.stl')"
        ].join('\n'), work], { encoding: 'utf8' });
        if (generated.status !== 0) throw new Error(generated.stderr);
        models.push(path.join(work, 'box.stl'), path.join(work, 'sphere.stl'));
    }
    const oomWrapper = createOomWrapper();
    const zygote = createHelperZygote({ mode: 'on', oomWrapper, wrapCommand });
    const bootStarted = process.hrtime.bigint();
    await zygote.start();
    const bootMs = Number(process.hrtime.bigint() - bootStarted) / 1e6;
    const status = zygote.status();
    if (status.state !== 'ready') throw new Error(`zygote not ready: ${JSON.stringify(status)}`);
    console.log(`zygote ready in ${bootMs.toFixed(0)} ms, pid ${status.pid}, RSS ${(status.rss_bytes / 1048576).toFixed(1)} MiB`);
    const base = { telemetry: 'none', platform: 'linux', oomWrapper, timeoutMs: 120_000 };
    const direct = createCommandRunner({ ...base, helperZygote: null });
    const forked = createCommandRunner({ ...base, helperZygote: zygote });
    const helper = resolvePythonHelper('inspect_mesh.py');
    try {
        for (const model of models) {
            const times = { direct: [], zygote: [] };
            let reference = null;
            for (let run = 0; run < runs; run += 1) {
                for (const [label, runner] of [['direct', direct], ['zygote', forked]]) {
                    const started = process.hrtime.bigint();
                    const result = await runner(PYTHON_EXECUTABLE, [helper, model]);
                    times[label].push(Number(process.hrtime.bigint() - started) / 1e6);
                    if (reference === null) reference = result.stdout;
                    else if (result.stdout !== reference) throw new Error(`${label} stdout differs on run ${run}`);
                }
            }
            console.log(`${path.basename(model)} (${fs.statSync(model).size} B), ${runs} runs each, ms:`);
            for (const label of ['direct', 'zygote']) {
                const { min, median, max } = stats(times[label]);
                console.log(`  ${label.padEnd(6)} min ${min.toFixed(1).padStart(8)}  median ${median.toFixed(1).padStart(8)}  max ${max.toFixed(1).padStart(8)}`);
            }
            console.log('  stdout identical across all runs: yes');
        }
    } finally {
        zygote.stop();
        if (work) fs.rmSync(work, { recursive: true, force: true });
    }
}

// The zygote's handles are unref'd: hold the event loop open until the run is over.
const keepAlive = setInterval(() => {}, 1000);
main().finally(() => clearInterval(keepAlive)).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
