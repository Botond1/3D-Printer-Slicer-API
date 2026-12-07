"""3.11.x: the helper fork server's pure parts, on every platform.

The fork itself is Linux-only (tests/zygote/*.test.js). What runs here is the
request validation and the "behave like a fresh interpreter" part: a probe
script run through ``run_as_main`` + ``finalize_and_exit`` in a subprocess must
give the same stdout bytes, stderr bytes and exit status as ``python probe.py``.
"""
import importlib.util
import os
import pathlib
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = pathlib.Path(os.path.realpath(pathlib.Path(__file__).resolve().parents[3]))
APP = ROOT / "app"
ZYGOTE = APP / "helper_zygote.py"


def _load():
    spec = importlib.util.spec_from_file_location("r3d_helper_zygote", ZYGOTE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


zygote = _load()
LAUNCH_TAG = "0123456789abcdef" * 2

# Run the probe the way the forked helper does, minus the fork: the harness
# lives in the probe's directory so sys.path[0] matches a direct run.
HARNESS = textwrap.dedent(
    """
    import importlib.util, sys
    _spec = importlib.util.spec_from_file_location('r3d_helper_zygote', {zygote!r})
    _module = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_module)
    _code, _interrupted, _holder = _module.run_as_main(sys.argv[1], sys.argv[2:])
    _module.finalize_and_exit(_code, _interrupted, _holder)
    """
)

PROBES = {
    "ok": "import sys\nprint('out', sys.argv[1:])\nsys.stderr.write('err\\n')\n",
    "exit3": "import sys\nprint('before')\nsys.exit(3)\n",
    "exit_message": "import sys\nsys.exit('refused: bad mesh')\n",
    "exit_none": "raise SystemExit\n",
    "raises": textwrap.dedent(
        """
        def inner():
            raise ValueError('boom')

        def outer():
            try:
                inner()
            except ValueError as error:
                raise RuntimeError('wrapped') from error

        print('partial', flush=False)
        outer()
        """
    ),
    "main_guard": textwrap.dedent(
        """
        import sys
        def main():
            print(__name__, __file__.endswith('main_guard.py'), sys.argv[0].endswith('main_guard.py'))
            return 7
        if __name__ == '__main__':
            sys.exit(main())
        """
    ),
    "atexit": "import atexit, sys\natexit.register(lambda: sys.stdout.write('bye\\n'))\nprint('hi')\n",
    "syntax": "def broken(:\n    pass\n",
}


class RequestValidationTest(unittest.TestCase):
    def setUp(self):
        self.allowed = zygote.allowed_helpers(str(APP))
        self.env = {"PATH": "/bin", "PYTHONUNBUFFERED": "1"}
        self.digest = zygote.environment_digest(self.env)
        self.request = {
            "id": 4, "token": LAUNCH_TAG, "script": str(APP / "inspect_mesh.py"),
            "argv": ["/w/a.stl"], "cwd": str(ROOT), "env": dict(self.env),
        }

    def refused(self, **changes):
        request = dict(self.request, **changes)
        with self.assertRaises(zygote.RequestRefused) as caught:
            zygote.validate_request(request, self.allowed, self.digest)
        return caught.exception.reason

    def test_a_helper_request_is_accepted(self):
        accepted = zygote.validate_request(self.request, self.allowed, self.digest)
        self.assertEqual(accepted["script"], str(APP / "inspect_mesh.py"))
        self.assertEqual(accepted["argv"], ["/w/a.stl"])

    def test_every_listed_helper_and_nothing_else_is_allowed(self):
        self.assertEqual(sorted(zygote.HELPER_NAMES), ["inspect_mesh.py", "mesh2stl.py", "orient.py", "scale_model.py"])
        self.assertEqual(len(self.allowed), 4)
        for name in zygote.HELPER_NAMES:
            zygote.validate_request(dict(self.request, script=str(APP / name)), self.allowed, self.digest)
        for script in (str(APP / "export_3mf.py"), str(APP / "helper_zygote.py"), str(ROOT / "inspect_mesh.py"),
                       str(APP / "cad2stl.py"), str(APP / "render_preview.py")):
            self.assertEqual(self.refused(script=script), "not_allowed", script)

    def test_modules_only_the_direct_helpers_need_are_not_preloaded(self):
        for name in zygote.PRELOAD_MODULES:
            self.assertFalse(name.split(".")[0] in ("gmsh", "PIL", "argparse", "struct"), name)


    def test_malformed_requests_are_refused(self):
        for changes in (
            {"id": -1}, {"id": True}, {"id": "4"}, {"token": "X" * 32}, {"token": "a" * 31},
            {"script": "inspect_mesh.py"}, {"argv": "x"}, {"argv": [1]}, {"argv": ["a\0b"]},
            {"cwd": "relative"}, {"env": None}, {"env": {"A": 1}},
        ):
            self.assertEqual(self.refused(**changes), "malformed", changes)
        with self.assertRaises(zygote.RequestRefused):
            zygote.validate_request([], self.allowed, self.digest)

    def test_another_environment_is_refused(self):
        self.assertEqual(self.refused(env={"PATH": "/other", "PYTHONUNBUFFERED": "1"}), "env_mismatch")
        self.assertEqual(self.refused(env=dict(self.env, EXTRA="1")), "env_mismatch")

    def test_a_path_that_only_resolves_to_a_helper_is_refused(self):
        # The path run must be the path checked (and __file__/argv[0] as a direct run's).
        detour = os.path.join(str(APP), "..", "app", "inspect_mesh.py")
        self.assertEqual(self.refused(script=detour), "not_canonical")


class RequestLinesTest(unittest.TestCase):
    def lines(self, chunks, limit=16):
        feed = iter(list(chunks) + [b""])
        refused = []
        got = list(zygote.request_lines(lambda: next(feed), lambda: refused.append(1), limit=limit))
        return got, len(refused)

    def test_lines_are_split_across_reads(self):
        self.assertEqual(self.lines([b'{"a"', b':1}\n{"b":2}\n']), ([b'{"a":1}', b'{"b":2}'], 0))

    def test_an_oversized_line_is_dropped_and_serving_goes_on(self):
        # Over the limit in one read with its newline, and spread over reads.
        self.assertEqual(self.lines([b"x" * 40 + b"\n" + b"ok\n"]), ([b"ok"], 1))
        self.assertEqual(self.lines([b"x" * 10, b"x" * 10, b"x" * 10, b"xx\nafter\n"]), ([b"after"], 1))
        self.assertEqual(self.lines([b"y" * 17, b"\n", b"z" * 17, b"zz\n", b"fine\n"]), ([b"fine"], 2))

    def test_the_default_limit_is_one_mebibyte(self):
        self.assertEqual(zygote.MAX_REQUEST_LINE_BYTES, 1024 * 1024)


class CaptureDescriptorTest(unittest.TestCase):
    def test_a_refused_memfd_falls_back_to_an_unlinked_temporary_file(self):
        original = getattr(os, "memfd_create", None)

        def refuse(*args, **kwargs):
            raise PermissionError(1, "Operation not permitted")

        os.memfd_create = refuse
        try:
            with tempfile.TemporaryDirectory() as directory:
                previous = tempfile.tempdir
                tempfile.tempdir = directory
                try:
                    handle = zygote._capture_descriptor()
                    try:
                        self.assertEqual(os.listdir(directory), [], "unlinked at once")
                        os.write(handle, b"captured")
                        os.lseek(handle, 0, os.SEEK_SET)
                        self.assertEqual(os.read(handle, 64), b"captured")
                    finally:
                        os.close(handle)
                finally:
                    tempfile.tempdir = previous
        except PermissionError:
            if os.name != "nt":
                raise
            self.skipTest("Windows cannot unlink an open file")
        finally:
            if original is None:
                del os.memfd_create
            else:
                os.memfd_create = original


@unittest.skipUnless(hasattr(os, "CLD_KILLED"), "waitid codes are POSIX")
class StatusLineTest(unittest.TestCase):
    def test_status_lines(self):
        self.assertEqual(zygote.status_line(os.CLD_EXITED, 3), b"X 3\n")
        self.assertEqual(zygote.status_line(os.CLD_KILLED, 9), b"S 9\n")
        self.assertEqual(zygote.status_line(os.CLD_DUMPED, 11), b"S 11\n")


class EnvironmentDigestTest(unittest.TestCase):
    def test_the_digest_is_nodes(self):
        import hashlib
        # Same vectors as tests/unit/js/helper-zygote.test.js.
        self.assertEqual(
            zygote.environment_digest({"_": "x", "B": "2", "A": "1"}),
            hashlib.sha256(b"A\x001\x00B\x002\x00_\x00x\x00").hexdigest(),
        )
        self.assertEqual(
            zygote.environment_digest({"\U0001F600": "b", "Ａ": "a"}),
            hashlib.sha256("Ａ\x00a\x00\U0001F600\x00b\x00".encode("utf-8")).hexdigest(),
        )
        self.assertNotEqual(zygote.environment_digest({"AB": ""}), zygote.environment_digest({"A": "B"}))


class InterpreterFactsTest(unittest.TestCase):
    EXPECTED = {
        "py_subnormal_operand", "py_subnormal_result", "locale", "signals", "flags",
        "recursion_limit", "switch_interval", "int_max_str_digits",
    }

    def test_facts_name_the_state_a_preload_could_change(self):
        facts = zygote.interpreter_facts()
        self.assertTrue(self.EXPECTED <= set(facts))
        self.assertTrue(facts["py_subnormal_operand"])
        self.assertTrue(facts["py_subnormal_result"])
        self.assertIn("SIGINT", facts["signals"])

    def test_the_facts_mode_prints_a_fresh_interpreters_facts(self):
        import json
        run = subprocess.run([sys.executable, str(ZYGOTE), "--facts"], capture_output=True, timeout=60)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(run.stderr, b"")
        facts = json.loads(run.stdout)
        self.assertEqual(set(facts), self.EXPECTED, "a fresh interpreter has no numpy loaded")
        self.assertEqual(facts["signals"]["SIGINT"], "default_int_handler")

    def test_bad_arguments_are_refused(self):
        for args in ([], ["--socket", "/tmp/x"], ["--socket", "relative", "--env-sha256", "0" * 64],
                     ["--socket", "/tmp/x", "--env-sha256", "nothex"]):
            run = subprocess.run([sys.executable, str(ZYGOTE), *args], capture_output=True, timeout=60)
            self.assertNotEqual(run.returncode, 0, args)


class SystemExitTest(unittest.TestCase):
    def test_statuses_follow_cpython(self):
        class Sink:
            def __init__(self):
                self.text = ""

            def write(self, value):
                self.text += value

        sink = Sink()
        self.assertEqual(zygote.system_exit_status(SystemExit(), sink), 0)
        self.assertEqual(zygote.system_exit_status(SystemExit(None), sink), 0)
        self.assertEqual(zygote.system_exit_status(SystemExit(3), sink), 3)
        self.assertEqual(zygote.system_exit_status(SystemExit(True), sink), 1)
        self.assertEqual(zygote.system_exit_status(SystemExit(256), sink), 0)
        self.assertEqual(zygote.system_exit_status(SystemExit(-1), sink), 255)
        self.assertEqual(sink.text, "")
        self.assertEqual(zygote.system_exit_status(SystemExit("no"), sink), 1)
        self.assertEqual(sink.text, "no\n")


class FreshInterpreterEquivalenceTest(unittest.TestCase):
    """stdout, stderr and exit status of the in-process run equal a direct run."""

    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.TemporaryDirectory()
        base = pathlib.Path(cls.directory.name)
        (base / "harness.py").write_text(HARNESS.format(zygote=str(ZYGOTE)), encoding="utf-8")
        for name, source in PROBES.items():
            (base / f"{name}.py").write_text(source, encoding="utf-8")
        cls.base = base

    @classmethod
    def tearDownClass(cls):
        cls.directory.cleanup()

    def run_python(self, args):
        env = dict(os.environ, PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1")
        env.pop("PYTHONUNBUFFERED", None)
        return subprocess.run([sys.executable, *args], cwd=self.base, env=env, capture_output=True, timeout=60)

    def test_each_probe_matches_a_direct_run(self):
        for name in PROBES:
            script = str(self.base / f"{name}.py")
            with self.subTest(probe=name):
                direct = self.run_python([script, "a", "b c"])
                through = self.run_python([str(self.base / "harness.py"), script, "a", "b c"])
                self.assertEqual(through.returncode, direct.returncode)
                self.assertEqual(through.stdout, direct.stdout)
                self.assertEqual(through.stderr, direct.stderr)

    def test_the_probes_cover_each_ending(self):
        codes = {name: self.run_python([str(self.base / f"{name}.py")]).returncode for name in PROBES}
        self.assertEqual(codes["ok"], 0)
        self.assertEqual(codes["exit3"], 3)
        self.assertEqual(codes["exit_message"], 1)
        self.assertEqual(codes["raises"], 1)
        self.assertEqual(codes["main_guard"], 7)
        self.assertEqual(codes["syntax"], 1)


# Z8: what a normal interpreter exit does to module globals.
#
# GLOBALS_PROBE is the review's probe: a module-level write through an
# unclosed file, a global NamedTemporaryFile, and a finaliser that reads a
# global (the __main__ dict is in a reference cycle through the class, so it
# is collected; every finaliser must still see intact globals).
#
# PLAIN_GLOBALS_PROBE binds the unclosed file to a global and leaves 100
# bytes in its buffer; without a class or function the __main__ dict is in no
# cycle and is released by reference count when the module goes, in insertion
# order, so the file is flushed deterministically. Under a bare os._exit the
# buffered bytes would be lost and the temporary file left behind.
#
# Not asserted: a buffered global file whose module dict IS in a cycle. Then
# the collector finalises the file's three io objects in the order of its
# lists, which depends on the allocation history; CPython itself does not
# promise that such a file is flushed, and a direct run and a forked one can
# differ there.
GLOBALS_PROBE = textwrap.dedent(
    """
    import sys, tempfile
    open(sys.argv[1], 'w').write('x' * 10000)
    holder = tempfile.NamedTemporaryFile(dir=sys.argv[2])
    holder.write(b'y' * 100)
    class Noisy:
        def __del__(self):
            sys.stdout.write('finalised\\n')
    noisy = Noisy()
    print('done')
    """
)
PLAIN_GLOBALS_PROBE = textwrap.dedent(
    """
    import sys, tempfile
    out = open(sys.argv[1], 'w')
    out.write('x' * 10000)
    out.write('z' * 100)  # stays in the buffer: lost unless the file is finalised
    holder = tempfile.NamedTemporaryFile(dir=sys.argv[2])
    holder.write(b'y' * 100)
    print('done')
    """
)


class ModuleGlobalsAtExitTest(unittest.TestCase):
    def test_unclosed_files_and_temporary_files_end_as_in_a_direct_run(self):
        with tempfile.TemporaryDirectory() as raw:
            base = pathlib.Path(raw)
            (base / "harness.py").write_text(HARNESS.format(zygote=str(ZYGOTE)), encoding="utf-8")
            for probe_name, probe_source, content in (
                ("globals_probe", GLOBALS_PROBE, b"x" * 10000),
                ("plain_probe", PLAIN_GLOBALS_PROBE, b"x" * 10000 + b"z" * 100),
            ):
                with self.subTest(probe=probe_name):
                    results = self.compare(base, probe_name, probe_source)
                    self.assertEqual(results["through"], results["direct"])
                    self.assertEqual(results["direct"][3], content)
                    self.assertEqual(results["direct"][4], [])

    def compare(self, base, probe_name, probe_source):
        (base / f"{probe_name}.py").write_text(probe_source, encoding="utf-8")
        results = {}
        for mode in ("direct", "through"):
            scratch = base / f"tmp-{probe_name}-{mode}"
            scratch.mkdir()
            target = base / f"out-{probe_name}-{mode}.txt"
            args = [str(base / f"{probe_name}.py"), str(target), str(scratch)]
            if mode == "through":
                args = [str(base / "harness.py"), *args]
            env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
            run = subprocess.run([sys.executable, *args], cwd=base, env=env, capture_output=True, timeout=60)
            results[mode] = (
                run.returncode, run.stdout, run.stderr,
                target.read_bytes() if target.exists() else None,
                sorted(path.name for path in scratch.iterdir()),
            )
        return results


if __name__ == "__main__":
    unittest.main()
