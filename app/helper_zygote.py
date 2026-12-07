#!/usr/bin/env python3
"""Fork server ("zygote") for the Python processing helpers (PYTHON_HELPER_ZYGOTE=on).

Started once by the Node service under the same OOM-score wrapper, environment
and working directory a direct helper spawn gets. It imports the third-party
modules the helpers import (never a helper itself), then serves launch
requests: for each one it forks a *waiter*, the waiter forks the *helper*, and
the helper runs the requested script as ``__main__`` exactly as a fresh
``python3 <script> <args...>`` would. The zygote keeps no state between
requests, never reads a model file and never calls into numpy itself.

Channels (nothing is reachable from the network):

* requests: one JSON object per line on the zygote's fd 0 (a pipe from Node);
* replies: one JSON object per line on a private duplicate of the original
  fd 1 (a pipe to Node); fd 1 itself is pointed at fd 2 before any import so a
  stray print can never corrupt a reply;
* per launch, three connections to Node's Unix socket (``--socket``, a 0600
  socket inside a 0700 directory): ``status`` from the waiter (``P <pid>``,
  then ``X <code>`` or ``S <signum>``), ``stdout`` and ``stderr`` from the
  helper. Each connection opens with a 33-byte hello: the launch's 32-hex
  token and one kind letter (``s``, ``o``, ``e``). The helper runs nothing
  until Node answers ``g`` on its stdout connection, i.e. until Node holds its
  PID and both streams.

The helper calls ``setsid()``, so it leads its own process group as the direct
spawn does, and Node's existing timeout/abort kill reaches it and everything it
started. The waiter is outside that group and reports how the helper
ended, so a dead zygote never loses an exit status. It reads the end with
``waitid(WNOWAIT)``, leaving the helper a zombie that still holds its PID,
and reaps it only once Node acknowledged the status (one ``a`` byte) or the
status connection closed: the PID is never free for reuse before Node knows.

``helper_zygote.py --facts`` prints the interpreter facts (subnormals, locale,
signal dispositions, flags) of a fresh interpreter with nothing preloaded;
Node compares them with the facts the zygote reports after its preload and
refuses a zygote whose process state differs.
"""

import hashlib
import json
import os
import signal
import socket
import sys

# The helpers served (ZYGOTE_HELPER_NAMES in helper-zygote.js). cad2stl.py
# (gmsh's native library) and render_preview.py always run as a direct spawn.
HELPER_NAMES = (
    'inspect_mesh.py', 'mesh2stl.py', 'orient.py', 'scale_model.py',
)

# The modules those helpers import (module level and inside functions),
# derived from their own import statements.
PRELOAD_MODULES = (
    'hashlib', 'importlib.util', 'io', 'json', 'math', 'shutil',
    'xml.etree.ElementTree', 'zipfile',
    'numpy', 'trimesh', 'scipy.sparse', 'scipy.sparse.csgraph', 'networkx', 'lxml.etree',
)

TOKEN_LENGTH = 32
HELLO_KIND_STATUS = b's'
HELLO_KIND_STDOUT = b'o'
HELLO_KIND_STDERR = b'e'
GO_BYTE = b'g'
GO_TIMEOUT_SECONDS = 30.0
# Exit status of a waiter/helper that gave up before the script ran.
NOT_STARTED_STATUS = 125
MAX_REQUEST_LINE_BYTES = 1024 * 1024
IMPORT_OUTPUT_HEAD_BYTES = 200
FACT_SIGNALS = ('SIGINT', 'SIGPIPE', 'SIGTERM', 'SIGXFSZ', 'SIGCHLD')
_HEX = frozenset('0123456789abcdef')


class RequestRefused(Exception):
    """A launch request the zygote will not serve; ``reason`` is a bounded label."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def environment_digest(environment):
    """sha256 of an environment, the way Node computes it.

    Keys sorted by their UTF-8 bytes; each entry is ``key NUL value NUL`` in
    UTF-8. Node passes this digest of the child environment it started the
    zygote with; a request's environment must hash to the same value.
    """
    digest = hashlib.sha256()
    for key in sorted(environment, key=lambda item: item.encode('utf-8', 'surrogateescape')):
        digest.update(key.encode('utf-8', 'surrogateescape') + b'\0')
        digest.update(str(environment[key]).encode('utf-8', 'surrogateescape') + b'\0')
    return digest.hexdigest()


def allowed_helpers(app_dir, names=HELPER_NAMES):
    """Resolved absolute paths of the helpers this zygote may run."""
    return frozenset(os.path.realpath(os.path.join(app_dir, name)) for name in names)


def validate_request(request, allowed, boot_env_digest):
    """Check one decoded launch request; return it normalised or raise RequestRefused."""
    if not isinstance(request, dict):
        raise RequestRefused('malformed')
    request_id = request.get('id')
    if not isinstance(request_id, int) or isinstance(request_id, bool) or request_id < 0:
        raise RequestRefused('malformed')
    launch_tag = request.get('token')
    if not isinstance(launch_tag, str) or len(launch_tag) != TOKEN_LENGTH or not set(launch_tag) <= _HEX:
        raise RequestRefused('malformed')
    script = request.get('script')
    if not isinstance(script, str) or not os.path.isabs(script) or '\0' in script:
        raise RequestRefused('malformed')
    resolved = os.path.realpath(script)
    if resolved not in allowed:
        raise RequestRefused('not_allowed')
    # The path run is the path checked; a path that only resolves to a helper
    # would also change __file__/argv[0] against a direct run, so it is refused.
    if resolved != script:
        raise RequestRefused('not_canonical')
    argv = request.get('argv')
    if not isinstance(argv, list) or not all(isinstance(item, str) and '\0' not in item for item in argv):
        raise RequestRefused('malformed')
    cwd = request.get('cwd')
    if not isinstance(cwd, str) or not os.path.isabs(cwd) or '\0' in cwd:
        raise RequestRefused('malformed')
    env = request.get('env')
    if not isinstance(env, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in env.items()):
        raise RequestRefused('malformed')
    # A forked child keeps the zygote's interpreter, which read PYTHON*/LC_*
    # at its own start; only the environment it was started with gives the
    # same process. Compared with what Node started it with, not with
    # os.environ (CPython's startup may add LC_CTYPE, PEP 538).
    if environment_digest(env) != boot_env_digest:
        raise RequestRefused('env_mismatch')
    return {'id': request_id, 'token': launch_tag, 'script': resolved, 'argv': list(argv), 'cwd': cwd}


def interpreter_facts():
    """Process-wide state a preloaded library could change; equal in a fresh interpreter."""
    import locale
    facts = {
        # DAZ: a subnormal operand read as zero; FTZ: a subnormal result flushed.
        'py_subnormal_operand': (5e-324 * 1.0) != 0.0,
        'py_subnormal_result': (2.2250738585072014e-308 / 2.0) != 0.0,
        'locale': locale.setlocale(locale.LC_ALL, None),
        'signals': {name: _disposition(getattr(signal, name)) for name in FACT_SIGNALS if hasattr(signal, name)},
        'flags': repr(sys.flags),
        'recursion_limit': sys.getrecursionlimit(),
        'switch_interval': sys.getswitchinterval(),
        'int_max_str_digits': sys.get_int_max_str_digits() if hasattr(sys, 'get_int_max_str_digits') else None,
    }
    numpy = sys.modules.get('numpy')
    if numpy is not None:
        facts['numpy_subnormal_operand'] = bool(numpy.float64(5e-324) * numpy.float64(1.0) != 0.0)
        facts['numpy_subnormal_result'] = bool(numpy.float64(2.2250738585072014e-308) / numpy.float64(2.0) != 0.0)
    return facts


def _disposition(number):
    value = signal.getsignal(number)
    if value is signal.SIG_DFL:
        return 'SIG_DFL'
    if value is signal.SIG_IGN:
        return 'SIG_IGN'
    if value is None:
        return 'native'
    return getattr(value, '__qualname__', type(value).__name__)


def system_exit_status(exc, stderr=None):
    """Exit status of an uncaught SystemExit, as CPython's _Py_HandleSystemExit computes it."""
    code = exc.code
    if code is None:
        return 0
    if isinstance(code, int):
        return code & 0xFF
    stream = stderr if stderr is not None else sys.stderr
    try:
        stream.write(str(code))
        stream.write('\n')
    except Exception:
        pass
    return 1


def trim_traceback(tb, script):
    """Drop the zygote's own frames: the first kept frame is the script's own."""
    while tb is not None and tb.tb_frame.f_code.co_filename != script:
        tb = tb.tb_next
    return tb


def report_uncaught(exc, script):
    """Print an uncaught exception as a fresh interpreter would (sys.excepthook, script frames only)."""
    tb = trim_traceback(exc.__traceback__, script)
    try:
        sys.excepthook(type(exc), exc.with_traceback(tb), tb)
    except Exception:
        pass


def native_thread_count():
    """Kernel threads of this process (Linux), else Python's own count."""
    try:
        return len(os.listdir('/proc/self/task'))
    except OSError:
        import threading
        return threading.active_count()


def open_descriptors(known):
    """Open file descriptors other than ``known`` (Linux; empty elsewhere)."""
    try:
        listed = [int(name) for name in os.listdir('/proc/self/fd')]
    except OSError:
        return []
    extra = []
    for fd in listed:
        if fd in known:
            continue
        try:
            os.fstat(fd)
        except OSError:
            continue  # the directory handle listdir itself used
        extra.append(fd)
    return sorted(extra)


def resident_bytes():
    """VmRSS of this process in bytes (0 when unknown)."""
    try:
        with open('/proc/self/status', encoding='ascii', errors='replace') as status:
            for line in status:
                if line.startswith('VmRSS:'):
                    return int(line.split()[1]) * 1024
    except (OSError, ValueError, IndexError):
        pass
    return 0


def _write_all(fd, data):
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        view = view[written:]


def _connect(socket_path, token, kind):
    connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    connection.connect(socket_path)
    connection.sendall(token.encode('ascii') + kind)
    return connection


def clear_module_dict(namespace):
    """CPython's _PyModule_ClearDict: single-underscore names first, then all but __builtins__."""
    for key in list(namespace):
        if isinstance(key, str) and len(key) > 1 and key[0] == '_' and key[1] != '_':
            namespace[key] = None
    for key in list(namespace):
        if isinstance(key, str) and key != '__builtins__':
            namespace[key] = None


def finalize_and_exit(code, interrupted, main_holder=None):
    """What Py_FinalizeEx does for the script before the process ends, then end it.

    Threads are joined, atexit runs and the standard streams are flushed. Then
    the script's ``__main__`` is torn down in CPython's order
    (``finalize_modules``): it leaves ``sys.modules``, the last reference to
    it is dropped (a module object never clears its dict when it is freed;
    the dict's values are released, or, when the dict sits in a reference
    cycle with the script's functions and classes, the cyclic collector
    finalises them with the globals still intact), and only a module still
    alive after that collection has its dict cleared as ``_PyModule_ClearDict``
    clears it. So a global file object is flushed and closed and a global
    NamedTemporaryFile is removed exactly as at a normal interpreter exit.

    ``main_holder`` is the one-element list ``run_as_main`` returns; it is
    emptied here so that no caller's frame keeps the module alive.
    """
    threading_module = sys.modules.get('threading')
    if threading_module is not None:
        try:
            threading_module._shutdown()
        except Exception:
            pass
    import atexit
    atexit._run_exitfuncs()
    for stream in (sys.stdout, sys.stderr):
        try:
            if stream is not None:
                stream.flush()
        except Exception:
            if stream is sys.stdout:
                code = 120
    if main_holder:
        import gc
        import weakref
        try:
            module = main_holder.pop()
            survivor = weakref.ref(module)
            if sys.modules.get('__main__') is module:
                del sys.modules['__main__']
            for name in ('last_exc', 'last_type', 'last_value', 'last_traceback'):
                if hasattr(sys, name):
                    setattr(sys, name, None)
            del module
            gc.collect()
            remaining = survivor()
            if remaining is not None:
                clear_module_dict(remaining.__dict__)
                del remaining
                gc.collect()
        except Exception:
            pass
        for stream in (sys.stdout, sys.stderr):
            try:
                if stream is not None:
                    stream.flush()
            except Exception:
                pass
    if interrupted:
        # CPython ends an uncaught KeyboardInterrupt by dying of SIGINT.
        signal.signal(signal.SIGINT, signal.SIG_DFL)
        os.kill(os.getpid(), signal.SIGINT)
    os._exit(code & 0xFF)


def run_as_main(script, argv):
    """Run ``script`` as ``__main__`` with ``sys.argv = [script, *argv]``.

    Returns ``(exit status, interrupted, [module])`` exactly as a fresh
    interpreter would end: 0 on return, the SystemExit status (its message
    printed when it is not an integer), or 1 after printing an uncaught
    exception's traceback without this module's frames. ``[module]`` holds
    the script's real ``__main__`` module for the teardown in
    ``finalize_and_exit``, which empties it.

    The module is built as CPython's ``_PyRun_SimpleFileObject`` builds it:
    ``__file__``, ``__cached__ = None``, ``__loader__`` a SourceFileLoader,
    ``__spec__``/``__package__`` None, and installed as ``sys.modules['__main__']``.
    """
    import builtins
    import importlib.machinery
    import types
    sys.argv = [script] + list(argv)
    module = types.ModuleType('__main__')
    namespace = module.__dict__
    namespace['__builtins__'] = builtins
    namespace['__file__'] = script
    namespace['__cached__'] = None
    namespace['__loader__'] = importlib.machinery.SourceFileLoader('__main__', script)
    namespace['__spec__'] = None
    namespace['__package__'] = None
    sys.modules['__main__'] = module
    try:
        with open(script, 'rb') as source_file:
            source = source_file.read()
        code = compile(source, script, 'exec', dont_inherit=True)
        del source
        exec(code, namespace)
    except SystemExit as exc:
        return system_exit_status(exc), False, [module]
    except BaseException as exc:  # noqa: BLE001 - reported like the interpreter does
        report_uncaught(exc, script)
        interrupted = isinstance(exc, KeyboardInterrupt)
        del exc
        return 1, interrupted, [module]
    return 0, False, [module]


def _run_helper(request, socket_path):
    """The helper process: become a fresh-looking interpreter running the script. Never returns."""
    os.setsid()
    launch_tag = request['token']
    stdout_connection = _connect(socket_path, launch_tag, HELLO_KIND_STDOUT)
    stderr_connection = _connect(socket_path, launch_tag, HELLO_KIND_STDERR)
    stdout_connection.settimeout(GO_TIMEOUT_SECONDS)
    try:
        go = stdout_connection.recv(1)
    except OSError:
        go = b''
    if go != GO_BYTE:
        os._exit(NOT_STARTED_STATUS)
    stdout_connection.settimeout(None)  # blocking again: the description is shared by fd 1
    null = os.open(os.devnull, os.O_RDONLY)
    os.dup2(null, 0)
    os.dup2(stdout_connection.fileno(), 1)
    os.dup2(stderr_connection.fileno(), 2)
    os.close(null)
    stdout_connection.close()
    stderr_connection.close()

    # A fresh process seeds numpy's legacy global generator from the OS;
    # Python's own ``random`` reseeds itself through os.register_at_fork.
    numpy_random = sys.modules.get('numpy.random')
    if numpy_random is not None:
        try:
            numpy_random.seed()
        except Exception:
            pass

    os.chdir(request['cwd'])
    code, interrupted, main_holder = run_as_main(request["script"], request["argv"])
    finalize_and_exit(code, interrupted, main_holder)


def request_lines(read_chunk, on_too_large, limit=MAX_REQUEST_LINE_BYTES):
    """Yield the request lines read from ``read_chunk()`` until it returns b''.

    A line longer than ``limit`` (Node never sends one) is dropped up to its
    newline, without holding it in memory, and reported once through
    ``on_too_large()``; serving goes on.
    """
    pending = b''
    skipping = False
    while True:
        chunk = read_chunk()
        if not chunk:
            return
        pending += chunk
        while b'\n' in pending:
            line, pending = pending.split(b'\n', 1)
            if skipping:
                skipping = False
                continue
            if len(line) > limit:
                on_too_large()
                continue
            yield line
        if len(pending) > limit:
            if not skipping:
                on_too_large()
            skipping = True
            pending = b''


def status_line(si_code, si_status):
    """The waiter's end line for a waitid() result: ``X <code>`` or ``S <signum>``."""
    if si_code in (os.CLD_KILLED, os.CLD_DUMPED):
        return b'S %d\n' % si_status
    return b'X %d\n' % si_status


def _run_waiter(request, socket_path, control_out):
    """The waiter process: fork the helper, report its PID and how it ended. Never returns."""
    try:
        os.close(control_out)
        null = os.open(os.devnull, os.O_RDONLY)
        os.dup2(null, 0)
        os.close(null)
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        status = _connect(socket_path, request['token'], HELLO_KIND_STATUS)
        pid = os.fork()
        if pid == 0:
            try:
                status.close()
                _run_helper(request, socket_path)
            except BaseException:  # noqa: BLE001 - the helper never returns into the waiter
                pass
            os._exit(NOT_STARTED_STATUS)
        try:
            status.sendall(b'P %d\n' % pid)
        except OSError:
            # Node gave up on this launch (its budget ran out, e.g. while the
            # zygote was stopped): the helper finds its go stream closed and
            # ends without running; it is still reaped here, never orphaned.
            pass
        # Read the end without reaping: the zombie keeps the PID (and the
        # group) reserved until Node has read the status.
        ended = os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
        try:
            status.sendall(status_line(ended.si_code, ended.si_status))
            status.recv(1)  # Node's acknowledgement, or b'' once it closes
        except OSError:
            pass
        os.waitpid(pid, 0)
        try:
            status.close()
        except OSError:
            pass
    except BaseException:  # noqa: BLE001 - Node treats a silent waiter as a lost helper
        pass
    os._exit(0)


def _preload(names):
    """Import ``names`` with fds 1 and 2 captured: a fresh helper would print what they print.

    Returns (loaded, failed, captured byte count, first bytes captured).
    """
    import importlib
    capture = _capture_descriptor()
    saved_out, saved_err = os.dup(1), os.dup(2)
    os.dup2(capture, 1)
    os.dup2(capture, 2)
    loaded, failed = [], []
    try:
        for name in names:
            try:
                importlib.import_module(name)
                loaded.append(name)
            except Exception:  # noqa: BLE001 - a helper importing it fails the same way
                failed.append(name)
    finally:
        for stream in (sys.stdout, sys.stderr):
            try:
                stream.flush()
            except Exception:
                pass
        os.dup2(saved_out, 1)
        os.dup2(saved_err, 2)
        os.close(saved_out)
        os.close(saved_err)
    size = os.lseek(capture, 0, os.SEEK_END)
    os.lseek(capture, 0, os.SEEK_SET)
    head = os.read(capture, IMPORT_OUTPUT_HEAD_BYTES) if size else b''
    os.close(capture)
    return loaded, failed, size, head


def _capture_descriptor():
    """An anonymous, seekable, unlinked file for the import-time output."""
    if hasattr(os, 'memfd_create'):
        try:
            return os.memfd_create('r3d-zygote-import-output', getattr(os, 'MFD_CLOEXEC', 0))
        except OSError:
            pass  # e.g. a seccomp policy that forbids it: the temporary directory instead
    # Where a helper's own tempfile calls go (TMPDIR, else /tmp): a data file,
    # never executed, so a noexec mount is fine; unlinked at once.
    import tempfile
    handle, name = tempfile.mkstemp(prefix='r3d-zygote-import-')
    os.unlink(name)
    return handle


def _settle_threads():
    """Ask library fork handlers (OpenBLAS) to park their pools: one throwaway fork."""
    if native_thread_count() <= 1:
        return
    import warnings
    with warnings.catch_warnings():
        warnings.simplefilter('ignore', DeprecationWarning)
        pid = os.fork()
    if pid == 0:
        os._exit(0)
    os.waitpid(pid, 0)


def _parse_arguments(args):
    if len(args) == 1 and args[0] == '--facts':
        return {'facts': True}
    if (len(args) == 4 and args[0] == '--socket' and os.path.isabs(args[1])
            and args[2] == '--env-sha256' and len(args[3]) == 64 and set(args[3]) <= _HEX):
        return {'facts': False, 'socket': args[1], 'env_digest': args[3]}
    return None


def main(argv=None, app_dir=None, helper_names=HELPER_NAMES, preload=PRELOAD_MODULES):
    args = sys.argv[1:] if argv is None else list(argv)
    parsed = _parse_arguments(args)
    if parsed is None:
        sys.stderr.write('usage: helper_zygote.py --socket <absolute path> --env-sha256 <hex> | --facts\n')
        return 2
    if parsed['facts']:
        sys.stdout.write(json.dumps(interpreter_facts(), sort_keys=True) + '\n')
        return 0
    socket_path = parsed['socket']
    boot_env_digest = parsed['env_digest']
    control_out = os.dup(1)
    os.dup2(2, 1)
    directory = app_dir or os.path.dirname(os.path.realpath(__file__))
    allowed = allowed_helpers(directory, helper_names)

    loaded, failed, output_bytes, output_head = _preload(preload)
    _settle_threads()
    facts = interpreter_facts()  # before SIGCHLD is ignored below
    import gc
    # The preloaded heap moves to the permanent generation: the collector never
    # writes to those objects' headers again, so children keep sharing them.
    gc.freeze()
    signal.signal(signal.SIGCHLD, signal.SIG_IGN)  # waiters are reaped by the kernel

    def reply(message):
        _write_all(control_out, (json.dumps(message, separators=(',', ':')) + '\n').encode('utf-8'))

    reply({
        'event': 'ready',
        'pid': os.getpid(),
        'rss_bytes': resident_bytes(),
        'threads': native_thread_count(),
        'extra_fds': open_descriptors({0, 1, 2, control_out}),
        'preloaded': loaded,
        'failed': failed,
        'import_output_bytes': output_bytes,
        'import_output_head': output_head.decode('utf-8', 'replace'),
        'facts': facts,
    })

    def too_large():
        reply({'id': None, 'ok': False, 'error': 'too_large'})

    for line in request_lines(lambda: os.read(0, 65536), too_large):
        request_id = None
        try:
            decoded = json.loads(line.decode('utf-8'))
            if isinstance(decoded, dict) and isinstance(decoded.get('id'), int):
                request_id = decoded['id']
            request = validate_request(decoded, allowed, boot_env_digest)
        except RequestRefused as refused:
            reply({'id': request_id, 'ok': False, 'error': refused.reason})
            continue
        except (ValueError, UnicodeDecodeError):
            reply({'id': request_id, 'ok': False, 'error': 'malformed'})
            continue
        for stream in (sys.stdout, sys.stderr):
            try:
                stream.flush()
            except Exception:
                pass
        try:
            pid = os.fork()
        except OSError:
            reply({'id': request['id'], 'ok': False, 'error': 'fork_failed'})
            continue
        if pid == 0:
            _run_waiter(request, socket_path, control_out)
            os._exit(0)
        reply({'id': request['id'], 'ok': True})
    return 0


if __name__ == '__main__':
    sys.exit(main())
