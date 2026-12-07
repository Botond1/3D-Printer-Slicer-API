#!/usr/bin/env python3
"""Compare the 3MF build walk of two converters over a directory of 3MF files.

Release 3.11.0 changed only how `app/mesh2stl.py` frees parsed XML nodes; this
script shows on real files that the answers did not move. Every `*.3mf` under
DIRECTORY (at most --max-depth levels below it) is flattened by the oracle
(default: the 3.10.0 converter kept under tests/unit/python/reference/) and by
the candidate (default: app/mesh2stl.py), with and without geometry, each in its
own isolated Python process (`-I`), so a hostile file runs in a child that a
timeout can end. Compared: the scope dict, the sha256 of the vertex and face
bytes, or the exception class and message. The oracle has a per-file timeout
(it is the slow side); a file it does not finish is reported as such together
with the candidate's time. --stl-sample N also runs both converters' command
line on N evenly chosen files the oracle finished and compares the exported
STL bytes, the exit status and the output.

The files are read as data only; nothing from them is written anywhere except
temporary STL outputs, which are deleted. Results are JSON lines in --out and a
summary on stdout.

Usage:
  python -I scripts/compare-3mf-parse-corpus.py DIRECTORY --out results.jsonl
      [--oracle PATH] [--candidate PATH] [--timeout 120] [--candidate-timeout 900]
      [--max-depth 4] [--stl-sample 40]
"""
import argparse
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]


def worker(module_path, model_path):
    """Child process: one JSON line per mode, flushed as soon as it is known."""
    import importlib.util
    import zipfile

    import numpy as np

    spec = importlib.util.spec_from_file_location('r3d_mesh2stl_under_test', module_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    for with_geometry in (False, True):
        started = time.perf_counter()
        try:
            with zipfile.ZipFile(model_path) as archive:
                mesh, scope = module.flatten_three_mf(archive, with_geometry=with_geometry)
            if mesh is None:
                answer = ['ok', scope, None]
            else:
                vertices = np.asarray(mesh.vertices)
                faces = np.asarray(mesh.faces)
                answer = ['ok', scope, [hashlib.sha256(vertices.tobytes()).hexdigest(), hashlib.sha256(faces.tobytes()).hexdigest(),
                                        str(vertices.dtype), str(faces.dtype), list(vertices.shape), list(faces.shape)]]
        except Exception as error:  # noqa: BLE001 - the class and message are the compared answer
            answer = ['error', type(error).__name__, str(error)]
        elapsed = time.perf_counter() - started
        sys.stdout.write(json.dumps({'with_geometry': with_geometry, 'answer': answer, 'seconds': elapsed}) + '\n')
        sys.stdout.flush()


def run_side(module_path, model_path, timeout):
    command = [sys.executable, '-I', str(pathlib.Path(__file__).resolve()), '--worker', str(module_path), str(model_path)]
    started = time.perf_counter()
    try:
        completed = subprocess.run(command, capture_output=True, timeout=timeout, text=True, encoding='utf-8', errors='replace')
        stdout, status, timed_out = completed.stdout, completed.returncode, False
    except subprocess.TimeoutExpired as expired:
        stdout = expired.stdout.decode('utf-8', 'replace') if isinstance(expired.stdout, bytes) else (expired.stdout or '')
        status, timed_out = None, True
    wall = time.perf_counter() - started
    modes = {}
    for line in stdout.splitlines():
        try:
            record = json.loads(line)
        except ValueError:
            continue
        modes[str(record['with_geometry'])] = record
    return {'timed_out': timed_out, 'status': status, 'wall_seconds': wall, 'modes': modes}


def run_cli(module_path, model_path, output_path, timeout):
    try:
        completed = subprocess.run([sys.executable, '-I', str(module_path), str(model_path), str(output_path)],
                                   capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return {'timed_out': True}
    digest = None
    if output_path.exists():
        digest = hashlib.sha256(output_path.read_bytes()).hexdigest()
        output_path.unlink()
    return {'timed_out': False, 'status': completed.returncode, 'stdout': completed.stdout.decode('utf-8', 'replace'),
            'stderr_tail': completed.stderr.decode('utf-8', 'replace')[-300:], 'stl_sha256': digest}


def find_models(directory, max_depth):
    base = pathlib.Path(directory).resolve()
    found = []
    for current, folders, files in os.walk(base):
        depth = len(pathlib.Path(current).relative_to(base).parts)
        if depth >= max_depth:
            folders[:] = []
        for name in files:
            if name.lower().endswith('.3mf') and depth < max_depth:
                path = pathlib.Path(current) / name
                if path.is_file():
                    found.append(path)
    return sorted(found, key=lambda item: str(item).lower())


def main():
    if len(sys.argv) == 4 and sys.argv[1] == '--worker':
        worker(sys.argv[2], sys.argv[3])
        return 0
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('directory')
    parser.add_argument('--out', required=True)
    parser.add_argument('--oracle', default=str(ROOT / 'tests/unit/python/reference/mesh2stl_3_10_0.py'))
    parser.add_argument('--candidate', default=str(ROOT / 'app/mesh2stl.py'))
    parser.add_argument('--timeout', type=float, default=120.0, help='per-file limit of the oracle (both modes together)')
    parser.add_argument('--candidate-timeout', type=float, default=900.0)
    parser.add_argument('--max-depth', type=int, default=4, help='a file may sit at most this many levels below DIRECTORY')
    parser.add_argument('--stl-sample', type=int, default=0)
    arguments = parser.parse_args()

    models = find_models(arguments.directory, arguments.max_depth)
    print(f'{len(models)} 3MF file(s)', flush=True)
    totals = {'files': len(models), 'identical': 0, 'mismatch': [], 'oracle_timeout': [], 'candidate_timeout': [],
              'oracle_seconds': 0.0, 'candidate_seconds': 0.0, 'candidate_seconds_on_oracle_timeouts': 0.0,
              'identical_errors': 0}
    finished = []
    with open(arguments.out, 'w', encoding='utf-8') as out:
        for index, model in enumerate(models, 1):
            size = model.stat().st_size
            old = run_side(arguments.oracle, model, arguments.timeout)
            new = run_side(arguments.candidate, model, arguments.candidate_timeout)
            record = {'file': str(model), 'bytes': size, 'oracle': old, 'candidate': new}
            if new['timed_out'] or len(new['modes']) != 2:
                verdict = 'candidate_timeout' if new['timed_out'] else 'candidate_incomplete'
                totals['candidate_timeout'].append(str(model))
            elif old['timed_out'] or len(old['modes']) != 2:
                verdict = 'oracle_timeout' if old['timed_out'] else 'oracle_incomplete'
                # Whatever mode the oracle did finish is still compared.
                partial = all(old['modes'][key]['answer'] == new['modes'][key]['answer'] for key in old['modes'])
                record['partial_modes_identical'] = partial
                if not partial:
                    verdict = 'mismatch'
                    totals['mismatch'].append(str(model))
                else:
                    totals['oracle_timeout'].append(str(model))
                    totals['candidate_seconds_on_oracle_timeouts'] += new['wall_seconds']
            else:
                same = all(old['modes'][key]['answer'] == new['modes'][key]['answer'] for key in ('False', 'True'))
                verdict = 'identical' if same else 'mismatch'
                if same:
                    totals['identical'] += 1
                    totals['oracle_seconds'] += sum(mode['seconds'] for mode in old['modes'].values())
                    totals['candidate_seconds'] += sum(mode['seconds'] for mode in new['modes'].values())
                    if old['modes']['True']['answer'][0] == 'error':
                        totals['identical_errors'] += 1
                    finished.append(model)
                else:
                    totals['mismatch'].append(str(model))
            record['verdict'] = verdict
            out.write(json.dumps(record) + '\n')
            out.flush()
            print(f'[{index}/{len(models)}] {verdict} {size} B oracle {old["wall_seconds"]:.1f} s candidate {new["wall_seconds"]:.1f} s',
                  flush=True)

        stl = {'sampled': 0, 'identical': 0, 'mismatch': [], 'timeout': []}
        if arguments.stl_sample > 0 and finished:
            step = max(1, len(finished) // arguments.stl_sample)
            sample = finished[::step][:arguments.stl_sample]
            scratch = pathlib.Path(tempfile.mkdtemp(prefix='r3d-3mf-stl-'))
            try:
                # The same output name on both sides: the converter prints it.
                (scratch / 'oracle').mkdir()
                (scratch / 'candidate').mkdir()
                for model in sample:
                    old = run_cli(arguments.oracle, model, scratch / 'oracle' / 'out.stl', arguments.timeout * 2)
                    new = run_cli(arguments.candidate, model, scratch / 'candidate' / 'out.stl', arguments.candidate_timeout)
                    stl['sampled'] += 1
                    if old.get('timed_out') or new.get('timed_out'):
                        stl['timeout'].append(str(model))
                        verdict = 'timeout'
                    else:
                        same = (old['status'], old['stdout'], old['stl_sha256']) == (new['status'], new['stdout'], new['stl_sha256'])
                        verdict = 'identical' if same else 'mismatch'
                        if same:
                            stl['identical'] += 1
                        else:
                            stl['mismatch'].append(str(model))
                    out.write(json.dumps({'stl_cli': str(model), 'verdict': verdict, 'oracle': old, 'candidate': new}) + '\n')
                    out.flush()
                    print(f'[stl] {verdict} {model.name[:40]!r} sha {str(new.get("stl_sha256"))[:12]}', flush=True)
            finally:
                shutil.rmtree(scratch, ignore_errors=True)
        totals['stl_cli'] = stl
        out.write(json.dumps({'summary': totals}) + '\n')
    print(json.dumps({key: (len(value) if isinstance(value, list) else value) for key, value in totals.items() if key != 'stl_cli'}))
    print('stl_cli', json.dumps({key: (len(value) if isinstance(value, list) else value) for key, value in stl.items()}))
    for key in ('mismatch', 'candidate_timeout'):
        for path in totals[key]:
            print(f'{key}: {path}')
    for path in stl['mismatch']:
        print(f'stl mismatch: {path}')
    return 1 if totals['mismatch'] or stl['mismatch'] else 0


if __name__ == '__main__':
    sys.exit(main())
