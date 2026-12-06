"""Unit tests for the OBJ topology checker and winding repair."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from meshcheck.fixtures import FIXTURES, load_fixture
from meshcheck.objio import (
    append_face_normals, parse_obj_text, serialize_obj, with_flipped_faces,
)
from meshcheck.preview import Camera, render, render_pair
from meshcheck.repair import apply_repair, build_repair_plan
from meshcheck.report import compare_models
from meshcheck.topology import MeshTopology


def _outward(face, model):
    a, b, c = model.triangle(face)
    u = (b[0] - a[0], b[1] - a[1], b[2] - a[2])
    w = (c[0] - a[0], c[1] - a[1], c[2] - a[2])
    n = (u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0])
    cx = (a[0] + b[0] + c[0]) / 3
    cy = (a[1] + b[1] + c[1]) / 3
    cz = (a[2] + b[2] + c[2]) / 3
    return n[0] * cx + n[1] * cy + n[2] * cz >= 0


class ObjParsingTests(unittest.TestCase):
    def test_parses_triangle_corners_with_uv_and_normals(self):
        model = parse_obj_text(
            "v 0 0 0\nv 1 0 0\nv 0 1 0\nvt 0 0\nvt 1 0\nvt 0 1\nvn 0 0 1\n"
            "g part\nusemtl red\nf 1/1/1 2/2/1 3/3/1\n"
        )
        self.assertEqual(len(model.faces), 1)
        face = model.faces[0]
        self.assertEqual([(c.v, c.vt, c.vn) for c in face.corners],
                         [(1, 1, 1), (2, 2, 1), (3, 3, 1)])
        self.assertEqual(face.group, "part")
        self.assertEqual(face.material, "red")

    def test_negative_indices_are_resolved(self):
        model = parse_obj_text(
            "v 0 0 0\nv 1 0 0\nv 0 1 0\nvt 0 0\nvt 1 0\nvt 0 1\n"
            "f -3/-3 -2/-2 -1/-1\n"
        )
        self.assertEqual([c.v for c in model.faces[0].corners], [1, 2, 3])
        self.assertEqual([c.vt for c in model.faces[0].corners], [1, 2, 3])

    def test_rejects_quads_with_actionable_message(self):
        with self.assertRaisesRegex(ValueError, "triangles"):
            parse_obj_text(
                "v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1 2 3 4\n"
            )

    def test_rejects_out_of_range_indices(self):
        with self.assertRaisesRegex(ValueError, "out of range"):
            parse_obj_text("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 9\n")

    def test_round_trip_preserves_corner_pairing_and_directives(self):
        model = parse_obj_text(
            "v 0 0 0\nv 1 0 0\nv 0 1 0\nv 1 1 0\n"
            "vt 0 0\nvt 0.5 0\nvt 0 0.5\nvt 0.5 0.5\n"
            "g a\nusemtl first\nf 1/1 2/2 3/3\n"
            "g\nusemtl second\nf 2/2 4/4 3/3\n"
        )
        text = serialize_obj(model)
        again = parse_obj_text(text)
        self.assertEqual(
            [(f.group, f.material, f.corners) for f in again.faces],
            [(f.group, f.material, f.corners) for f in model.faces],
        )


class TopologyTests(unittest.TestCase):
    def test_uv_seam_faces_are_adjacent_by_position(self):
        _, model = load_fixture("uv_seam_open_patch")
        topology = MeshTopology(model)
        # Face 1 (left half) and face 4 (right half) meet along position edge
        # 2-3 even though their corners use different texture coordinates.
        neighbors = {face for face, _ in topology.manifold_neighbors(1)}
        self.assertIn(4, neighbors)
        self.assertEqual(topology.face_to_component[1], topology.face_to_component[4])
        self.assertEqual(topology.components[0].faces, (1, 2, 3, 4))

    def test_boundary_non_manifold_and_conflict_detection(self):
        _, model = load_fixture("three_faces_edge")
        topology = MeshTopology(model)
        self.assertEqual([str(edge.key) for edge in topology.non_manifold_edges], ["1-2"])
        self.assertEqual(len(topology.boundary_edges), 7)
        conflicts = {(issue.faces, issue.kind) for issue in topology.issues()}
        self.assertIn(((1, 2), "winding_conflict"), conflicts)
        self.assertIn(((1, 3, 4), "non_manifold_edge"), conflicts)

    def test_degenerate_face_is_reported(self):
        model = parse_obj_text(
            "v 0 0 0\nv 1 0 0\nv 2 0 0\nv 0 1 0\n"
            "f 1 2 4\nf 1 2 3\n"
        )
        topology = MeshTopology(model)
        self.assertIn(2, topology.degenerate)
        kinds = [issue.kind for issue in topology.issues()]
        self.assertIn("degenerate_face", kinds)

    def test_issue_groups_by_component_and_keeps_original_face_numbers(self):
        _, model = load_fixture("uv_seam_open_patch")
        grouped = MeshTopology(model).issues_by_component()
        self.assertEqual(set(grouped), {1, 2})
        for issues in grouped.values():
            for issue in issues:
                for face_number in issue.faces:
                    self.assertIn(face_number, range(1, len(model.faces) + 1))


class RepairTests(unittest.TestCase):
    def test_closed_box_is_oriented_outward(self):
        fixture, model = load_fixture("closed_box")
        topology = MeshTopology(model)
        plan = build_repair_plan(topology, reference_faces=fixture.reference_faces)
        self.assertEqual(list(plan.flipped_faces), [2, 6, 11])
        repaired = apply_repair(model, plan)
        repaired_topology = MeshTopology(repaired)
        self.assertEqual(repaired_topology.summary()["winding_conflicts"], 0)
        self.assertGreater(repaired_topology.signed_volume(
            {face.number for face in repaired.faces}), 0.0)
        for face in repaired.faces:
            self.assertTrue(_outward(face, repaired), f"face {face.number} points inward")
        comparison = compare_models(model, repaired, plan)
        self.assertTrue(comparison["ok"], comparison["errors"])
        self.assertTrue(comparison["pairing_preserved"])

    def test_open_patch_keeps_reference_face_and_leaves_detached_component(self):
        fixture, model = load_fixture("uv_seam_open_patch")
        plan = build_repair_plan(MeshTopology(model),
                                 reference_faces=fixture.reference_faces)
        self.assertEqual(list(plan.flipped_faces), [4])
        repaired = apply_repair(model, plan)
        self.assertEqual(model.faces[0].corners, repaired.faces[0].corners)
        self.assertEqual(model.faces[4].corners, repaired.faces[4].corners)
        # Detached triangle is its own island and its own component; no flips.
        plans = {island.island: island for island in plan.islands}
        untouched_island = plans[2]
        self.assertEqual(untouched_island.flips, ())
        self.assertEqual(len(untouched_island.faces), 1)

    def test_non_manifold_junction_limits_scope(self):
        fixture, model = load_fixture("three_faces_edge")
        plan = build_repair_plan(MeshTopology(model), reference_faces=fixture.reference_faces)
        self.assertEqual(list(plan.flipped_faces), [2])
        repaired = apply_repair(model, plan)
        for number in (3, 4):
            self.assertEqual(model.faces[number - 1].corners,
                             repaired.faces[number - 1].corners)
        self.assertEqual(plan.scope_limited_islands, (1, 2, 3))
        self.assertIn("非流形", " ".join(plan.notes))

    # The real projective plane's minimal 10-triangle, 6-vertex triangulation:
    # every edge has exactly two users, yet the surface cannot be oriented.
    RP2_FACES = [
        (1, 2, 3), (1, 3, 4), (1, 4, 5), (1, 5, 6), (1, 6, 2),
        (2, 3, 5), (3, 4, 6), (4, 5, 2), (5, 6, 3), (6, 2, 4),
    ]
    RP2_VERTS = [
        (1.0, 0.0, 0.0), (-1.0, 0.0, 0.0), (0.0, 1.0, 0.0),
        (0.0, -1.0, 0.0), (0.0, 0.0, 1.0), (0.0, 0.0, -1.0),
    ]

    def test_non_orientable_island_is_left_untouched(self):
        model = parse_obj_text(
            "".join(f"v {x} {y} {z}\n" for x, y, z in self.RP2_VERTS)
            + "".join("f " + " ".join(map(str, face)) + "\n" for face in self.RP2_FACES)
        )
        topology = MeshTopology(model)
        self.assertEqual(len(topology.non_manifold_edges), 0)
        plan = build_repair_plan(topology)
        unresolved = [island for island in plan.islands
                      if island.mode == "unresolved_non_orientable"]
        self.assertTrue(unresolved, "expected a non-orientable island")
        for island in unresolved:
            self.assertEqual(island.flips, ())
            self.assertTrue(all(face in plan.unresolved_faces for face in island.faces))
        self.assertEqual(list(plan.flipped_faces), [])

    def test_flip_preserves_corner_pairs_even_with_distinct_vt(self):
        fixture, model = load_fixture("three_faces_edge")
        flipped = with_flipped_faces(model, [1])
        self.assertEqual(
            [(c.v, c.vt) for c in flipped.faces[0].corners],
            [(c.v, c.vt) for c in reversed(model.faces[0].corners)],
        )

    def test_append_normals_only_touches_requested_faces(self):
        _, model = load_fixture("closed_box")
        updated = append_face_normals(model, [2])
        self.assertEqual(len(updated.normals), len(model.normals) + 1)
        self.assertEqual(
            [c.vn for c in updated.faces[0].corners],
            [c.vn for c in model.faces[0].corners],
        )
        self.assertEqual([c.vn for c in updated.faces[1].corners],
                         [len(updated.normals)] * 3)


class PreviewTests(unittest.TestCase):
    def test_same_camera_and_cull_switch_changes_pixels(self):
        _, model = load_fixture("closed_box")
        camera = Camera(width=200, height=160)
        two_sided, culled = render_pair(model, camera)
        self.assertEqual((two_sided.width, two_sided.height), (200, 160))
        differing = sum(1 for a, b in zip(two_sided.pixels, culled.pixels)
                        if a != b)
        self.assertGreater(differing, 0)
        self.assertGreater(culled.stats["culled_pixels"], 0)

    def test_repaired_box_renders_without_holes(self):
        fixture, model = load_fixture("closed_box")
        plan = build_repair_plan(MeshTopology(model), reference_faces=fixture.reference_faces)
        repaired = apply_repair(model, plan)
        camera = Camera(width=200, height=160)
        original_culled = render(model, camera, cull_backfaces=True)
        repaired_culled = render(repaired, camera, cull_backfaces=True)
        # The reversed faces are front-facing from this camera; culling them
        # punches visible holes (reported as culled_pixels).  After repair every
        # visible face is genuinely front-facing, so no culled footprint remains.
        self.assertGreater(original_culled.stats["culled_pixels"], 0)
        self.assertEqual(repaired_culled.stats["culled_pixels"], 0)


class CliTests(unittest.TestCase):
    def test_cli_inspect_repair_verify_round_trip(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            input_path = directory / "box.obj"
            fixed_path = directory / "box-fixed.obj"
            input_path.write_text(FIXTURES["closed_box"].text, encoding="utf-8")
            env = {"PYTHONDONTWRITEBYTECODE": "1"}

            def run(*args):
                return subprocess.run(
                    [sys.executable, "-m", "meshcheck.cli", *args],
                    cwd=Path(__file__).resolve().parent.parent,
                    capture_output=True, text=True, env={**__import__("os").environ, **env},
                    check=False,
                )

            result = run("inspect", str(input_path), "--no-preview",
                         "--json", str(directory / "inspect.json"))
            self.assertEqual(result.returncode, 0, result.stderr)
            report = json.loads((directory / "inspect.json").read_text(encoding="utf-8"))
            self.assertEqual(report["issue_counts"]["winding_conflict"], 9)

            result = run("repair", str(input_path), "-o", str(fixed_path),
                         "--no-preview", "--json", str(directory / "repair.json"))
            self.assertEqual(result.returncode, 0, result.stderr)
            repair_report = json.loads((directory / "repair.json").read_text(encoding="utf-8"))
            self.assertEqual(repair_report["repair"]["flipped_faces"], [2, 6, 11])

            result = run("verify", str(input_path), str(fixed_path),
                         "--no-preview", "--json", str(directory / "verify.json"))
            self.assertEqual(result.returncode, 0, result.stderr)
            verify_report = json.loads((directory / "verify.json").read_text(encoding="utf-8"))
            self.assertEqual(verify_report["after_issue_counts"]["winding_conflict"], 0)


class FixtureExpectationTests(unittest.TestCase):
    """All fixtures must satisfy the invariant their docstring promises."""

    def test_all_fixtures_meet_their_expectation(self):
        for name, fixture in FIXTURES.items():
            with self.subTest(fixture=name):
                _, model = load_fixture(name)
                topology = MeshTopology(model)
                plan = build_repair_plan(topology, reference_faces=fixture.reference_faces)
                repaired = apply_repair(model, plan)
                comparison = compare_models(model, repaired, plan)
                self.assertTrue(comparison["ok"], comparison["errors"])
                self.assertEqual(MeshTopology(repaired).summary()["winding_conflicts"], 0)


if __name__ == "__main__":
    unittest.main()
