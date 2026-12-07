"""Synthetic heavy models for the 3.11.0 private A/B (no customer file).

Usage (inside the service image, no network; it needs the image's numpy + trimesh):
  python3 -I -B make-heavy-311.py <corpus dir>

Run AFTER make-corpus.js has written <corpus dir>/cases.json. Writes:
  the three 3.10.0 heavy STLs, byte for byte as make-heavy-310.py made them
    ellipsoid-540k.stl, ellipsoid-540k-open.stl, pillars-900-open.stl
  three heavy 3MFs for the 3.11.0 parser (deterministic, ZIP_STORED, numbers
  written with six decimals by Python's own formatting; no trimesh involved):
    ellipsoid-200k.3mf      one part, 200 000 triangles, 60 x 40 x 24 mm
    ellipsoid-500k.3mf      one part, 500 000 triangles, 60 x 40 x 24 mm
    multipart-150k.3mf      production extension: the root's one object has three
                            components, each in its own /3D/Objects/part_<n>.model
                            (50 000 triangles each, 40 x 30 x 20 mm, 45 mm apart)
and adds (or replaces) seven heavy cases in cases.json with timeoutSec 900:
  the four 3.10.0 heavy cases (ellipsoid540k-auto, ellipsoid540k-open-preserve,
  ellipsoid540k-open-auto, pillars900-open-preserve) and ellipsoid200k-3mf-auto,
  ellipsoid500k-3mf-auto, multipart150k-3mf-preserve.
Prints one JSON line: files (bytes, sha256) and triangle counts.
"""
import hashlib
import json
import math
import os
import sys
import zipfile

import numpy as np
import trimesh

FIXED_TIME = (1980, 1, 1, 0, 0, 0)
CORE_NS = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
PROD_NS = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"
MODEL_TYPE = "http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"
CONTENT_TYPES = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>'
    '</Types>\n'
)
PLA_DEFAULTS = {"printerProfile": "P1S", "material": "PLA", "layerHeight": "0.2", "infill": 20, "supports": False,
                "orientationMode": "auto", "sizeUnit": "mm", "rotationX": 0, "rotationY": 0, "rotationZ": 0}
HEAVY_TIMEOUT_SEC = 900

out = sys.argv[1] if len(sys.argv) == 2 else sys.exit("usage: make-heavy-311.py <corpus dir>")
manifest = {}
triangles = {}


def digest(data):
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


# ---------------------------------------------------------------- 3.10.0 STLs (verbatim)

def write(name, tris):
    tris = np.asarray(tris, dtype=np.float32)
    record = np.zeros(len(tris), dtype=[('normal', '<f4', 3), ('corners', '<f4', (3, 3)), ('attribute', '<u2')])
    record['corners'] = tris
    data = b'\0' * 80 + np.uint32(len(tris)).tobytes() + record.tobytes()
    open(f'{out}/{name}', 'wb').write(data)
    manifest[name] = digest(data)
    triangles[name] = len(tris)


sphere = trimesh.creation.uv_sphere(radius=1.0, count=[368, 368])
sphere.apply_scale([30.0, 20.0, 12.0])
sphere.apply_transform(trimesh.transformations.rotation_matrix(0.5, [1, 0.3, 0]))
closed = np.asarray(sphere.triangles)
write('ellipsoid-540k.stl', closed)
hole = np.ones(len(closed), dtype=bool)
hole[np.argsort(closed[:, :, 2].mean(axis=1))[-60:]] = False   # 60 triangles off the top
write('ellipsoid-540k-open.stl', closed[hole])
box = trimesh.creation.box([3.0, 3.0, 8.0])
for _ in range(3):
    box = box.subdivide()
base = np.asarray(box.triangles)
pillars = []
for ix in range(30):
    for iy in range(30):
        pillars.append(base + np.array([ix * 5.0, iy * 5.0, 4.0]))
for index in (17, 404, 811):
    pillars[index] = pillars[index][:-1]
write('pillars-900-open.stl', np.concatenate(pillars))


# ---------------------------------------------------------------- 3.11.0 3MFs (standard library)

def number(value):
    text = f"{value:.6f}"
    return "0.000000" if text == "-0.000000" else text


def ellipsoid(ax, ay, az, meridians, bands):
    """Closed UV ellipsoid resting on z=0, outward winding: 2 * meridians * (bands - 1) triangles."""
    vertices = [(0.0, 0.0, 0.0)]
    for ring in range(1, bands):
        theta = math.pi * ring / bands
        z = az - az * math.cos(theta)
        r = math.sin(theta)
        for m in range(meridians):
            phi = 2.0 * math.pi * m / meridians
            vertices.append((ax * r * math.cos(phi), ay * r * math.sin(phi), z))
    top = len(vertices)
    vertices.append((0.0, 0.0, 2.0 * az))

    def at(ring, m):
        return 1 + (ring - 1) * meridians + (m % meridians)

    faces = [(0, at(1, m + 1), at(1, m)) for m in range(meridians)]
    for ring in range(1, bands - 1):
        for m in range(meridians):
            a, b = at(ring, m), at(ring, m + 1)
            c, d = at(ring + 1, m), at(ring + 1, m + 1)
            faces.append((a, b, d))
            faces.append((a, d, c))
    faces.extend((top, at(bands - 1, m), at(bands - 1, m + 1)) for m in range(meridians))
    return vertices, faces


def mesh_xml(vertices, faces):
    parts = ["<mesh><vertices>"]
    parts.extend(f'<vertex x="{number(x)}" y="{number(y)}" z="{number(z)}"/>' for x, y, z in vertices)
    parts.append("</vertices><triangles>")
    parts.extend(f'<triangle v1="{a}" v2="{b}" v3="{c}"/>' for a, b, c in faces)
    parts.append("</triangles></mesh>")
    return "".join(parts)


def model(resources, build, extra_ns=""):
    return (f'<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="{CORE_NS}"{extra_ns}>'
            f"<resources>{resources}</resources><build>{build}</build></model>\n")


def rels(targets, rel_id_prefix="rel"):
    body = "".join(f'<Relationship Target="{t}" Id="{rel_id_prefix}{i}" Type="{MODEL_TYPE}"/>' for i, t in enumerate(targets))
    return ('<?xml version="1.0" encoding="UTF-8"?>\n'
            f'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{body}</Relationships>\n')


def write_3mf(name, entries, count):
    path = f"{out}/{name}"
    with zipfile.ZipFile(path + ".tmp", "w", compression=zipfile.ZIP_STORED) as archive:
        for entry, text in entries:
            info = zipfile.ZipInfo(entry, date_time=FIXED_TIME)
            info.compress_type = zipfile.ZIP_STORED
            info.external_attr = 0o644 << 16
            info.create_system = 3
            archive.writestr(info, text.encode("utf-8"))
    os.replace(path + ".tmp", path)
    with open(path, "rb") as handle:
        manifest[name] = digest(handle.read())
    triangles[name] = count


def single_part(name, meridians, bands, want):
    vertices, faces = ellipsoid(30.0, 20.0, 12.0, meridians, bands)
    if len(faces) != want:
        sys.exit(f"internal: {name} has {len(faces)} triangles, not {want}")
    write_3mf(name, [("[Content_Types].xml", CONTENT_TYPES), ("_rels/.rels", rels(["/3D/3dmodel.model"])),
                     ("3D/3dmodel.model", model(f'<object id="1" type="model">{mesh_xml(vertices, faces)}</object>',
                                                '<item objectid="1"/>'))], len(faces))


single_part("ellipsoid-200k.3mf", 500, 201, 200000)
single_part("ellipsoid-500k.3mf", 1000, 251, 500000)

part_vertices, part_faces = ellipsoid(20.0, 15.0, 10.0, 250, 101)
if len(part_faces) != 50000:
    sys.exit("internal: a multipart part is not 50 000 triangles")
part_model = model(f'<object id="1" type="model">{mesh_xml(part_vertices, part_faces)}</object>', "")
part_names = [f"/3D/Objects/part_{n}.model" for n in (1, 2, 3)]
components = "".join(f'<component p:path="{p}" objectid="1" transform="1 0 0 0 1 0 0 0 1 {45 * i} 0 0"/>'
                     for i, p in enumerate(part_names))
root = model(f'<object id="10" type="model"><components>{components}</components></object>',
             '<item objectid="10" transform="1 0 0 0 1 0 0 0 1 20 20 0" p:UUID="00000000-0000-4000-8000-000000000010"/>',
             f' xmlns:p="{PROD_NS}" requiredextensions="p"')
write_3mf("multipart-150k.3mf",
          [("[Content_Types].xml", CONTENT_TYPES), ("_rels/.rels", rels(["/3D/3dmodel.model"])),
           ("3D/3dmodel.model", root), ("3D/_rels/3dmodel.model.rels", rels(part_names))]
          + [(p.lstrip("/"), part_model) for p in part_names], 3 * len(part_faces))


# ---------------------------------------------------------------- cases.json

def case(case_id, file, **overrides):
    return {"id": case_id, "file": file, **PLA_DEFAULTS, **overrides, "timeoutSec": HEAVY_TIMEOUT_SEC,
            "sourceSha256": manifest[file]["sha256"]}


heavy = [
    case("ellipsoid540k-auto", "ellipsoid-540k.stl"),
    case("ellipsoid540k-open-preserve", "ellipsoid-540k-open.stl", orientationMode="preserve"),
    case("ellipsoid540k-open-auto", "ellipsoid-540k-open.stl"),
    case("pillars900-open-preserve", "pillars-900-open.stl", orientationMode="preserve"),
    case("ellipsoid200k-3mf-auto", "ellipsoid-200k.3mf"),
    case("ellipsoid500k-3mf-auto", "ellipsoid-500k.3mf"),
    case("multipart150k-3mf-preserve", "multipart-150k.3mf", orientationMode="preserve"),
]
cases_file = f"{out}/cases.json"
if os.path.exists(cases_file):
    with open(cases_file, encoding="utf-8") as handle:
        body = json.load(handle)
    ids = {c["id"] for c in heavy}
    body["cases"] = [c for c in body["cases"] if c["id"] not in ids] + heavy
    body.setdefault("files", {}).update(manifest)
    body["heavy_generator"] = "make-heavy-311.py"
    with open(cases_file + ".tmp", "w", encoding="utf-8", newline="\n") as handle:
        handle.write(json.dumps(body, indent=2) + "\n")
    os.replace(cases_file + ".tmp", cases_file)
else:
    print("note: no cases.json in the corpus dir; run make-corpus.js first, then this script again", file=sys.stderr)
print(json.dumps({"files": manifest, "triangles": triangles, "heavy_cases": [c["id"] for c in heavy]}))
