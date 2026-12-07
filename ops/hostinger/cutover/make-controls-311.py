#!/usr/bin/env python3
"""Deterministic 3MF control models of the 3.11.0 cutover (standard library only).

Usage: python3 -I make-controls-311.py <models dir>

Writes two files next to the operator-copied cube.stl and block.stl:

  plate3mf.3mf  a 3MF core build walk: object 1 is a 20 x 20 x 10 mm box mesh,
                object 2 is a component that places object 1 again 30 mm along
                X; the build has two items (object 1 and object 2), so the
                walk reaches one mesh object through an item and a component.
                24 triangles after flattening, bbox 50 x 20 x 10 mm.
  mesh3mf.3mf   one closed ellipsoid mesh of 40 x 32 x 24 mm (semi-axes
                20 / 16 / 12), 300 meridians x 201 latitude bands:
                120 000 triangles, 60 002 vertices; 3.11.0's linear 3MF parser
                reads it in about a second, 3.10.0's in tens of seconds.

Both archives are ZIP_STORED with a fixed timestamp and fixed attributes, so
two runs, on any machine and any zlib, give identical bytes. The script needs
no network and no third-party module (no trimesh, no numpy); it runs with the
host's python3 or inside the service image. It prints each file's size and
SHA-256 so the operator can compare the VPS copy with the workstation copy.
"""
import hashlib
import math
import os
import sys
import zipfile

FIXED_TIME = (1980, 1, 1, 0, 0, 0)
CONTENT_TYPES = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>'
    '</Types>\n'
)
RELS = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Target="/3D/3dmodel.model" Id="rel0" '
    'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>'
    '</Relationships>\n'
)
CORE_NS = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"


def number(value):
    """Fixed six-decimal text without a negative zero."""
    text = f"{value:.6f}"
    return "0.000000" if text == "-0.000000" else text


def mesh_xml(vertices, triangles):
    out = ["<mesh><vertices>"]
    out.extend(f'<vertex x="{number(x)}" y="{number(y)}" z="{number(z)}"/>' for x, y, z in vertices)
    out.append("</vertices><triangles>")
    out.extend(f'<triangle v1="{a}" v2="{b}" v3="{c}"/>' for a, b, c in triangles)
    out.append("</triangles></mesh>")
    return "".join(out)


def box(sx, sy, sz):
    vertices = [(x, y, z) for z in (0.0, sz) for y in (0.0, sy) for x in (0.0, sx)]
    # outward winding (counter-clockwise seen from outside)
    triangles = [
        (0, 2, 3), (0, 3, 1),  # bottom z=0
        (4, 5, 7), (4, 7, 6),  # top z=sz
        (0, 1, 5), (0, 5, 4),  # front y=0
        (2, 6, 7), (2, 7, 3),  # back y=sy
        (0, 4, 6), (0, 6, 2),  # left x=0
        (1, 3, 7), (1, 7, 5),  # right x=sx
    ]
    return vertices, triangles


def ellipsoid(ax, ay, az, meridians, bands):
    """Closed UV ellipsoid resting on z=0: 2 poles, (bands-1) rings of meridians."""
    vertices = [(0.0, 0.0, 0.0)]  # south pole (bottom), index 0
    for ring in range(1, bands):
        theta = math.pi * ring / bands  # 0 at the bottom pole
        z = az - az * math.cos(theta)
        r = math.sin(theta)
        for m in range(meridians):
            phi = 2.0 * math.pi * m / meridians
            vertices.append((ax * r * math.cos(phi), ay * r * math.sin(phi), z))
    top = len(vertices)
    vertices.append((0.0, 0.0, 2.0 * az))

    def at(ring, m):
        return 1 + (ring - 1) * meridians + (m % meridians)

    triangles = []
    for m in range(meridians):  # bottom fan, normals point down
        triangles.append((0, at(1, m + 1), at(1, m)))
    for ring in range(1, bands - 1):
        for m in range(meridians):
            a, b = at(ring, m), at(ring, m + 1)
            c, d = at(ring + 1, m), at(ring + 1, m + 1)
            triangles.append((a, b, d))
            triangles.append((a, d, c))
    last = bands - 1
    for m in range(meridians):  # top fan, normals point up
        triangles.append((top, at(last, m), at(last, m + 1)))
    return vertices, triangles


def model_xml(resources, build):
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<model unit="millimeter" xml:lang="en-US" xmlns="{CORE_NS}">'
        f"<resources>{resources}</resources><build>{build}</build></model>\n"
    )


def write_3mf(path, model):
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_STORED) as archive:
        for name, text in (("[Content_Types].xml", CONTENT_TYPES), ("_rels/.rels", RELS), ("3D/3dmodel.model", model)):
            info = zipfile.ZipInfo(name, date_time=FIXED_TIME)
            info.compress_type = zipfile.ZIP_STORED
            info.external_attr = 0o644 << 16
            info.create_system = 3
            archive.writestr(info, text.encode("utf-8"))


def plate():
    vertices, triangles = box(20.0, 20.0, 10.0)
    resources = (
        f'<object id="1" type="model">{mesh_xml(vertices, triangles)}</object>'
        '<object id="2" type="model"><components>'
        '<component objectid="1" transform="1 0 0 0 1 0 0 0 1 30 0 0"/>'
        "</components></object>"
    )
    build = '<item objectid="1"/><item objectid="2"/>'
    return model_xml(resources, build)


def mesh():
    vertices, triangles = ellipsoid(20.0, 16.0, 12.0, 300, 201)
    if len(triangles) != 120000 or len(vertices) != 60002:
        sys.exit("internal: the ellipsoid is not 120 000 triangles")
    resources = f'<object id="1" type="model">{mesh_xml(vertices, triangles)}</object>'
    return model_xml(resources, '<item objectid="1"/>')


def main(argv):
    if len(argv) != 2:
        sys.exit("usage: make-controls-311.py <models dir>")
    out = argv[1]
    os.makedirs(out, exist_ok=True)
    for name, build in (("plate3mf.3mf", plate), ("mesh3mf.3mf", mesh)):
        path = os.path.join(out, name)
        tmp = path + ".tmp"
        write_3mf(tmp, build())
        os.replace(tmp, path)
        with open(path, "rb") as handle:
            data = handle.read()
        print(f"{name} {len(data)} B sha256 {hashlib.sha256(data).hexdigest()}")


if __name__ == "__main__":
    main(sys.argv)
