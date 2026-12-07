"""orient.py's _binary_stl_triangle_count against the shared fixture that the
JS suite also asserts for input-processing.js's binaryStlTriangleCount (3.11.0):
both sides read the same expected values, so the two header rules cannot drift."""
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
ORIENT = ROOT / "app" / "orient.py"
FIXTURE = ROOT / "tests" / "fixtures" / "orientation" / "binary-stl-count.json"
try:
    import numpy  # noqa: F401  orient.py imports the geometry stack at load
    import trimesh  # noqa: F401
    AVAILABLE = True
except ImportError:
    AVAILABLE = False
if not AVAILABLE and os.environ.get("R3D_REQUIRE_GEOMETRY_DEPS") == "1":
    raise ImportError("R3D_REQUIRE_GEOMETRY_DEPS=1: the pinned geometry stack is required here, not skipped")


def build(case):
    if "text" in case:
        return case["text"].encode("latin-1")
    data = bytearray(case["length"])
    header = case["header"].encode("latin-1")[:case["length"]]
    data[:len(header)] = header
    if "count" in case:
        data[80:84] = case["count"].to_bytes(4, "little")
    return bytes(data)


@unittest.skipUnless(AVAILABLE, "Pinned geometry dependencies unavailable")
class BinaryStlCountFixtureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("orient_helper_count", ORIENT)
        cls.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.module)
        cls.cases = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]

    def test_the_fixture_covers_the_edge_cases(self):
        self.assertGreaterEqual(len(self.cases), 9)

    def test_orient_reads_every_fixture_case_as_expected(self):
        with tempfile.TemporaryDirectory(prefix="r3d-stl-count-") as directory:
            for index, case in enumerate(self.cases):
                with self.subTest(case["name"]):
                    path = Path(directory) / f"case-{index}.stl"
                    path.write_bytes(build(case))
                    self.assertEqual(self.module._binary_stl_triangle_count(str(path)), case["expected"])


if __name__ == "__main__":
    unittest.main()
