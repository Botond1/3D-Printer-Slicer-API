"""3.11.0: the 3MF parser detaches finished vertices and triangles; every answer is the 3.10.0 answer.

`reference/mesh2stl_3_10_0.py` is the 3.10.0 converter byte for byte (the blob
at 2dfde78). Each archive below goes through both: `flatten_three_mf` with and
without geometry (the scope dict, the sha256 of the vertex and face bytes, or
the same exception class and message), the inspection's scope pass
(`inspect_3mf_scope`, with each converter beside it) and the converter's STL
bytes. A 200 978-triangle part parses in seconds (3.10.0: about 36 s per mode).
"""
import contextlib
import hashlib
import importlib.util
import io
import pathlib
import tempfile
import time
import unittest
import zipfile

try:
    import numpy as np
    import trimesh
    from lxml import etree  # noqa: F401 - the walk streams with lxml
    AVAILABLE = True
except ImportError:
    AVAILABLE = False
if not AVAILABLE and __import__("os").environ.get("R3D_REQUIRE_GEOMETRY_DEPS") == "1":
    raise ImportError("R3D_REQUIRE_GEOMETRY_DEPS=1: the pinned geometry stack is required here, not skipped")

ROOT = pathlib.Path(__file__).resolve().parents[3]
NS = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02'
PNS = 'http://schemas.microsoft.com/3dmanufacturing/production/2015/06'
ROOT_MODEL = '3D/3dmodel.model'

CUBE_VERTICES = ('<vertices>'
                 '<vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="10" y="10" z="0"/><vertex x="0" y="10" z="0"/>'
                 '<vertex x="0" y="0" z="10"/><vertex x="10" y="0" z="10"/><vertex x="10" y="10" z="10"/><vertex x="0" y="10" z="10"/>'
                 '</vertices>')
CUBE_TRIANGLES = ('<triangles>'
                  '<triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="3" v3="2"/><triangle v1="4" v2="5" v3="6"/><triangle v1="4" v2="6" v3="7"/>'
                  '<triangle v1="0" v2="1" v3="5"/><triangle v1="0" v2="5" v3="4"/><triangle v1="1" v2="2" v3="6"/><triangle v1="1" v2="6" v3="5"/>'
                  '<triangle v1="2" v2="3" v3="7"/><triangle v1="2" v2="7" v3="6"/><triangle v1="3" v2="0" v3="4"/><triangle v1="3" v2="4" v3="7"/>'
                  '</triangles>')
CUBE = CUBE_VERTICES + CUBE_TRIANGLES
TETRA = ('<vertices><vertex x="0" y="0" z="0"/><vertex x="7" y="0" z="0"/><vertex x="0" y="7" z="0"/><vertex x="0" y="0" z="7"/></vertices>'
         '<triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/><triangle v1="1" v2="2" v3="3"/>'
         '<triangle v1="0" v2="3" v3="2"/></triangles>')


def model(body, unit='millimeter', production=False, prolog=''):
    extra = f' xmlns:p="{PNS}"' if production else ''
    unit_attr = f' unit="{unit}"' if unit is not None else ''
    return f'<?xml version="1.0" encoding="UTF-8"?>{prolog}<model{unit_attr} xmlns="{NS}"{extra}>{body}</model>'


def mesh_object(object_id, mesh=CUBE, kind=None):
    type_attr = f' type="{kind}"' if kind else ''
    return f'<object id="{object_id}"{type_attr}><mesh>{mesh}</mesh></object>'


def one_object(mesh):
    return {ROOT_MODEL: model(f'<resources>{mesh_object(1, mesh)}</resources><build><item objectid="1"/></build>')}


def grid_part(n):
    """An n x n grid surface (2 n^2 triangles) as one external Bambu-style object part."""
    rng = np.random.default_rng(20261207)
    xs, ys = np.meshgrid(np.arange(n + 1) * 0.2, np.arange(n + 1) * 0.2)
    zs = rng.random(xs.shape) * 3
    points = np.stack([xs.ravel(), ys.ravel(), zs.ravel()], 1)
    index = np.arange((n + 1) * (n + 1)).reshape(n + 1, n + 1)
    a, b, c, d = index[:-1, :-1].ravel(), index[:-1, 1:].ravel(), index[1:, 1:].ravel(), index[1:, :-1].ravel()
    faces = np.concatenate([np.stack([a, b, c], 1), np.stack([a, c, d], 1)])
    text = io.StringIO()
    text.write('<vertices>')
    for x, y, z in points:
        text.write(f'<vertex x="{x:.6g}" y="{y:.6g}" z="{z:.6g}"/>\n')
    text.write('</vertices><triangles>')
    for i, j, k in faces:
        text.write(f'<triangle v1="{i}" v2="{j}" v3="{k}"/>\n')
    text.write('</triangles>')
    root = model('<resources><object id="2" type="model"><components>'
                 '<component p:path="/3D/Objects/object_1.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>'
                 '</components></object></resources><build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 128 128 10"/></build>',
                 production=True)
    return {ROOT_MODEL: root,
            '3D/Objects/object_1.model': model(f'<resources>{mesh_object(1, text.getvalue())}</resources><build/>', production=True)}, len(faces)


def cases():
    production_objects = ''.join(
        f'<object id="{i}"><components><component objectid="1" p:path="/3D/Objects/object_1.model" '
        f'transform="1 0 0 0 1 0 0 0 1 {20 * i} 0 0"/></components></object>' for i in range(2, 6))
    production_items = ''.join(f'<item objectid="{i}" transform="1 0 0 0 1 0 0 0 1 0 {i} 0"/>' for i in range(2, 6))
    external = model(f'<resources>{mesh_object(1)}{mesh_object(7, TETRA)}</resources><build/>', production=True)
    nested = ('<object id="3"><components><component objectid="2" transform="0 1 0 -1 0 0 0 0 1 3 4 5"/>'
              '<component objectid="1" transform="2 0 0 0 2 0 0 0 2 0 0 30"/></components></object>'
              '<object id="2"><components><component objectid="1" transform="1 0 0 0 1 0 0 0 1 5 0 0"/></components></object>'
              + mesh_object(1))
    settings_modifier = '<config><object id="1"><part id="1" subtype="normal_part"/><part id="2" subtype="modifier_part"/></object></config>'
    settings_plain = '<config><object id="1"><part id="1" subtype="normal_part"/></object></config>'
    interleaved = ('<vertices><?r3d marker?><vertex x="0" y="0" z="0"/><extra a="1"><vertex x="1" y="1" z="1"/></extra>'
                   '<vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><!-- note --><vertex x="0" y="0" z="10"/></vertices>'
                   '<triangles><?r3d marker?><triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/>'
                   '<other/><triangle v1="1" v2="2" v3="3"/><triangle v1="0" v2="3" v3="2"/></triangles>')
    return {
        'single object': one_object(CUBE),
        'multi-object build with transforms': {ROOT_MODEL: model(
            f'<resources>{mesh_object(1)}{mesh_object(2, TETRA)}</resources><build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 1 2 3"/>'
            '<item objectid="2" transform="0 1 0 -1 0 0 0 0 1 40 0 0"/></build>')},
        'instanced objects': {ROOT_MODEL: model(
            f'<resources>{mesh_object(1)}</resources><build>' + ''.join(
                f'<item objectid="1" transform="1 0 0 0 1 0 0 0 1 {15 * i} 0 0"/>' for i in range(6)) + '</build>')},
        'nested components with transforms': {ROOT_MODEL: model(f'<resources>{nested}</resources><build><item objectid="3" transform="1 0 0 0 1 0 0 0 1 0 0 1"/><item objectid="2"/></build>')},
        'production extension external parts': {
            ROOT_MODEL: model(f'<resources>{production_objects}<object id="9"><components><component objectid="7" p:path="/3D/Objects/object_1.model"/>'
                              f'</components></object></resources><build>{production_items}<item objectid="9"/></build>', production=True),
            '3D/Objects/object_1.model': external},
        'external part in another unit': {
            ROOT_MODEL: model('<resources><object id="2"><components><component objectid="1" p:path="/3D/Objects/part.model"/></components></object>'
                              '</resources><build><item objectid="2"/><item p:path="/3D/Objects/part.model" objectid="1"/></build>', production=True),
            '3D/Objects/part.model': model(f'<resources>{mesh_object(1)}</resources><build/>', unit='inch', production=True)},
        'inch root': {ROOT_MODEL: model(f'<resources>{mesh_object(1)}</resources><build><item objectid="1"/></build>', unit='inch')},
        'no unit attribute': {ROOT_MODEL: model(f'<resources>{mesh_object(1)}</resources><build><item objectid="1"/></build>', unit=None)},
        'unprinted types skipped': {ROOT_MODEL: model(
            f'<resources>{mesh_object(1)}{mesh_object(2, kind="other")}{mesh_object(3, TETRA, kind="support")}</resources>'
            '<build><item objectid="1"/><item objectid="2"/><item objectid="3"/></build>')},
        'plain slicer settings': {ROOT_MODEL: model(f'<resources>{mesh_object(1)}</resources><build><item objectid="1"/></build>'),
                                  'Metadata/model_settings.config': settings_plain},
        'interleaved nodes, comments and instructions': one_object(interleaved),
        'empty object beside a mesh': {ROOT_MODEL: model(
            f'<resources><object id="5"><mesh><vertices/><triangles/></mesh></object>{mesh_object(1)}</resources>'
            '<build><item objectid="5"/><item objectid="1"/></build>')},
        'object without mesh or components': {ROOT_MODEL: model(
            f'<resources><object id="5"/>{mesh_object(1)}</resources><build><item objectid="5"/><item objectid="1"/></build>')},
        # Refusals.
        'bad vertex': one_object(CUBE.replace('<vertex x="10" y="0" z="0"/>', '<vertex x="ten" y="0" z="0"/>', 1)),
        'vertex missing a coordinate': one_object(CUBE.replace('<vertex x="10" y="0" z="0"/>', '<vertex x="10" y="0"/>', 1)),
        'non-finite vertex': one_object(CUBE.replace('<vertex x="10" y="0" z="0"/>', '<vertex x="nan" y="0" z="0"/>', 1)),
        'bad index': one_object(CUBE.replace('<triangle v1="0" v2="2" v3="1"/>', '<triangle v1="0" v2="2" v3="8"/>', 1)),
        'negative index': one_object(CUBE.replace('<triangle v1="0" v2="2" v3="1"/>', '<triangle v1="-1" v2="2" v3="1"/>', 1)),
        'fractional index': one_object(CUBE.replace('<triangle v1="0" v2="2" v3="1"/>', '<triangle v1="0.5" v2="2" v3="1"/>', 1)),
        'triangle missing an index': one_object(CUBE.replace('<triangle v1="0" v2="2" v3="1"/>', '<triangle v1="0" v2="2"/>', 1)),
        'missing object': {ROOT_MODEL: model(f'<resources>{mesh_object(1)}</resources><build><item objectid="9"/></build>')},
        'missing part': {ROOT_MODEL: model('<resources><object id="2"><components><component objectid="1" p:path="/3D/Objects/gone.model"/>'
                                           '</components></object></resources><build><item objectid="2"/></build>', production=True)},
        'entity declaration': {ROOT_MODEL: '<!DOCTYPE model [<!ENTITY x "safe">]>' + model(f'<resources>{mesh_object(1)}</resources><build><item objectid="1"/></build>')},
        'not well-formed': {ROOT_MODEL: model(f'<resources>{mesh_object(1)}</resources><build><item objectid="1"/></build>')[:-9]},
        'malformed transform': {ROOT_MODEL: model(f'<resources>{mesh_object(1)}</resources><build><item objectid="1" transform="1 0 0"/></build>')},
        'unsupported unit': {ROOT_MODEL: model(f'<resources>{mesh_object(1)}</resources><build><item objectid="1"/></build>', unit='furlong')},
        'modifier part': {ROOT_MODEL: model(f'<resources>{mesh_object(1)}</resources><build><item objectid="1"/></build>'),
                          'Metadata/model_settings.config': settings_modifier},
        'empty build': {ROOT_MODEL: model(f'<resources>{mesh_object(1)}</resources><build/>')},
        'no triangles': {ROOT_MODEL: model('<resources><object id="1"><mesh><vertices/><triangles/></mesh></object></resources><build><item objectid="1"/></build>')},
        'no root model': {'3D/other.model': model(f'<resources>{mesh_object(1)}</resources><build><item objectid="1"/></build>')},
        'self reference': {ROOT_MODEL: model('<resources><object id="1"><components><component objectid="1"/></components></object></resources><build><item objectid="1"/></build>')},
        'root element is a vertex after an instruction': {ROOT_MODEL: '<?xml version="1.0"?><?r3d marker?><vertex x="1" y="2" z="3"/>'},
        'root element is a triangle after an instruction': {ROOT_MODEL: '<?xml version="1.0"?><?r3d marker?><triangle v1="0" v2="1" v3="2"/>'},
        'instruction before the model': {ROOT_MODEL: model(f'<resources>{mesh_object(1)}</resources><build><item objectid="1"/></build>', prolog='<?r3d marker?>')},
    }


def _load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _outcome(call):
    try:
        return ('ok', call())
    except Exception as error:  # noqa: BLE001 - the class and message are the compared answer
        return ('error', type(error).__name__, str(error), getattr(error, 'reason', None))


@unittest.skipUnless(AVAILABLE, 'Pinned geometry dependencies unavailable')
class ThreeMfLinearParseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.new = _load(ROOT / 'app/mesh2stl.py', 'mesh2stl_3_11_0')
        cls.old = _load(ROOT / 'tests/unit/python/reference/mesh2stl_3_10_0.py', 'mesh2stl_3_10_0')
        cls.inspect = _load(ROOT / 'app/inspect_mesh.py', 'inspect_mesh_3mf_linear')

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='r3d-3mf-linear-')
        self.addCleanup(self.temporary.cleanup)
        self.file = pathlib.Path(self.temporary.name) / 'model.3mf'

    def write(self, parts):
        with zipfile.ZipFile(self.file, 'w', zipfile.ZIP_DEFLATED) as archive:
            for name, content in parts.items():
                archive.writestr(name, content)

    def flatten(self, module, with_geometry):
        def call():
            with zipfile.ZipFile(self.file) as archive:
                mesh, scope = module.flatten_three_mf(archive, with_geometry=with_geometry)
            if mesh is None:
                return scope, None
            return scope, (hashlib.sha256(np.asarray(mesh.vertices).tobytes()).hexdigest(),
                           hashlib.sha256(np.asarray(mesh.faces).tobytes()).hexdigest(),
                           str(np.asarray(mesh.vertices).dtype), str(np.asarray(mesh.faces).dtype))
        return _outcome(call)

    def scope_pass(self, module):
        original = self.inspect._mesh2stl
        self.inspect._mesh2stl = lambda: module
        try:
            return _outcome(lambda: self.inspect.inspect_3mf_scope(self.file))
        finally:
            self.inspect._mesh2stl = original

    def stl_bytes(self, module):
        def call():
            with contextlib.redirect_stdout(io.StringIO()):
                mesh = module._load_as_mesh(str(self.file))
            return hashlib.sha256(trimesh.exchange.stl.export_stl(mesh)).hexdigest()
        return _outcome(call)

    def test_every_case_answers_exactly_as_3_10_0(self):
        outcomes = set()
        for label, parts in cases().items():
            with self.subTest(case=label):
                self.write(parts)
                for with_geometry in (False, True):
                    old = self.flatten(self.old, with_geometry)
                    self.assertEqual(self.flatten(self.new, with_geometry), old, f'{label}, with_geometry={with_geometry}')
                    outcomes.add(old[0] if old[0] == 'ok' else old[2])
                self.assertEqual(self.scope_pass(self.new), self.scope_pass(self.old), label)
                self.assertEqual(self.stl_bytes(self.new), self.stl_bytes(self.old), label)
        # The cases reach both the answers and every refusal class they name.
        for expected in ('ok', '3mf vertex is not finite', '3mf triangle index out of range', '3mf model part is malformed',
                         '3mf references a missing object', '3mf references a missing model part', '3mf model part declares entities',
                         '3mf model part is not well-formed', '3mf transform is malformed', 'unsupported unit furlong',
                         '3mf build has no printable triangles', '3mf has no root model', '3mf component nesting is too deep'):
            self.assertIn(expected, outcomes)

    def test_modifier_and_empty_build_refusals_are_unchanged_in_the_scope_pass(self):
        all_cases = cases()
        for label, reason in (('modifier part', 'ambiguous_scope'), ('empty build', 'empty_mesh'), ('missing object', 'ambiguous_scope'),
                              ('entity declaration', 'unloadable_mesh'), ('root element is a vertex after an instruction', 'empty_mesh')):
            self.write(all_cases[label])
            self.assertEqual(self.scope_pass(self.new), ('error', 'ValueError', reason, None), label)

    def test_a_200k_triangle_part_parses_in_seconds(self):
        parts, triangle_count = grid_part(317)
        self.assertGreaterEqual(triangle_count, 200_000)
        self.write(parts)
        for with_geometry in (False, True):
            started = time.perf_counter()
            with zipfile.ZipFile(self.file) as archive:
                _, scope = self.new.flatten_three_mf(archive, with_geometry=with_geometry)
            elapsed = time.perf_counter() - started
            self.assertEqual(scope['triangle_count'], triangle_count)
            # Measured locally: 3.10.0 35.6 s / 36.2 s (scope / geometry), 3.11.0 1.2 s / 1.8 s.
            self.assertLess(elapsed, 10.0, f'with_geometry={with_geometry}: {elapsed:.1f} s')


if __name__ == '__main__':
    unittest.main()
