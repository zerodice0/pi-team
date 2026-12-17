"""Blender tests for pose_checks: small moving meshes that pass, intersect, collapse, stand still or lose parts.

    blender -b --factory-startup -t 2 --python tests/test_pose_checks.py

Exits with 1 when a case fails. Everything is built from primitives; no files are read or written.
"""
import math
import os
import sys

import bmesh
import bpy
from mathutils import Matrix

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "role-skills", "model-delivery-checks", "scripts"))
from pose_checks import check_poses  # noqa: E402


def fresh():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.context.scene.frame_start, bpy.context.scene.frame_end = 1, 40
    return bpy.context.scene


def cube(name, size=1.0, at=(0, 0, 0)):
    bpy.ops.mesh.primitive_cube_add(size=size, location=at)
    obj = bpy.context.object
    obj.name = name
    return obj


def sphere(name, radius=0.5, at=(0, 0, 0)):
    bpy.ops.mesh.primitive_uv_sphere_add(radius=radius, location=at, segments=16, ring_count=8)
    obj = bpy.context.object
    obj.name = name
    return obj


def key(target, path, frame, value):
    setattr(target, path, value)
    target.keyframe_insert(path, frame=frame)


def move(obj, frame, at):
    key(obj, "location", frame, at)


def objects():
    return list(bpy.context.scene.objects)


def errors_of(report):
    return "\n".join(report["errors"])


def test_rigid_slide_passes():
    fresh()
    upper, lower, hand = cube("Upper"), cube("Lower", at=(1, 0, 0)), sphere("Hand", 0.2, (0, 0, 3))
    move(lower, 1, (1, 0, 0)), move(lower, 10, (1, 0, 0.3)), move(lower, 20, (1, 0, 0))
    move(hand, 1, (0, 0, 3)), move(hand, 20, (0, 0, 2))  # nears the arm without touching it
    report = check_poses({
        "extremes": [{"name": "slide", "frame": 10, "must_move": ["Lower"]}, {"name": "reach", "frame": 20, "must_move": ["Hand"]}],
        "no_penetration": [["Upper", "Lower"], ["Hand", ["Upper", "Lower"]]], "joints": [["Upper", "Lower"]],
    }, objects())
    assert not report["errors"] and not report["warnings"], report
    assert report["frames"]["10"]["motion"]["Lower"] > 0.29 and report["frames"]["10"]["penetration"]["Upper | Lower"]["crossings"] == 0, report
    assert upper and set(report["frames"]) == {"1", "10", "20"}


def test_penetration_contact_and_containment():
    fresh()
    cube("Block", 2.0)
    probe = cube("Probe", 0.4, (3, 0, 0))
    for frame, x in ((1, 3), (10, 0.9), (20, 1.2), (30, 0), (40, 1.1998)):  # sunk in, flush, wholly inside, 0.2 mm in
        move(probe, frame, (x, 0, 0))
    pairs = [["Block", "Probe"]]
    config = lambda extra, frames=(10, 20, 30, 40): {"extremes": {f"f{f}": f for f in frames}, "no_penetration": [extra] if extra else pairs}  # noqa: E731
    report = check_poses(config(None, (10,)), objects())
    assert "penetrate" in errors_of(report) and abs(report["frames"]["10"]["penetration"]["Block | Probe"]["depth"] - 0.3) < 0.02, report
    assert not check_poses(config(None, (20,)), objects())["errors"]  # flush contact is not a crossing
    inside = check_poses(config(None, (30,)), objects())
    assert "completely inside" in errors_of(inside) and inside["frames"]["30"]["penetration"]["Block | Probe"]["contained"] == "b in a", inside
    assert not check_poses(config({"a": "Block", "b": "Probe", "allow_containment": True}, (30,)), objects())["errors"]
    assert not check_poses(config({"a": "Block", "b": "Probe", "tolerance": 0.5}, (10,)), objects())["errors"]
    assert "penetrate" in errors_of(check_poses(config({"a": "Block", "b": "Probe", "tolerance": 1e-5}, (40,)), objects()))
    assert not check_poses(config({"a": "Block", "b": "Probe", "tolerance": 0.001}, (40,)), objects())["errors"]


def test_crossing_beams_and_mirrored_part():
    fresh()
    flat, thick = cube("Flat", 1.0), cube("Thick", 1.0, (5, 0, 0))
    flat.scale, thick.scale = (4, 0.2, 0.1), (0.2, 4, 0.4)  # a plus sign: no vertex of either lies inside the other
    move(thick, 1, (5, 0, 0)), move(thick, 10, (0, 0, 0))
    report = check_poses({"extremes": {"cross": 10}, "no_penetration": [["Flat", "Thick"]]}, objects())
    assert report["frames"]["10"]["penetration"]["Flat | Thick"]["crossings"] > 0 and "penetrate" in errors_of(report), report
    assert report["frames"]["10"]["penetration"]["Flat | Thick"]["depth"] > 0.03, report
    fresh()
    cube("Block", 2.0)
    probe = cube("Probe", 0.4, (3, 0, 0))
    probe.scale.x = -1  # a mirrored object has a flipped winding; depth and containment must not change
    move(probe, 1, (3, 0, 0)), move(probe, 10, (0.9, 0, 0)), move(probe, 20, (0, 0, 0))
    report = check_poses({"extremes": {"in": 10, "deep": 20}, "no_penetration": [["Block", "Probe"]]}, objects())
    assert abs(report["frames"]["10"]["penetration"]["Block | Probe"]["depth"] - 0.3) < 0.02, report
    assert report["frames"]["20"]["penetration"]["Block | Probe"]["contained"] == "b in a", report


def test_penetration_frames_filter():
    fresh()
    cube("Block", 2.0)
    probe = cube("Probe", 0.4, (3, 0, 0))
    move(probe, 1, (3, 0, 0)), move(probe, 10, (0.9, 0, 0)), move(probe, 20, (2, 0, 0))
    spec = {"extremes": {"in": 10, "out": 20}, "no_penetration": [{"a": "Block", "b": "Probe", "frames": [20]}]}
    assert not check_poses(spec, objects())["errors"]
    spec["no_penetration"][0]["frames"] = [10]
    assert "penetrate" in errors_of(check_poses(spec, objects()))


def test_reference_overlap_is_kept():
    fresh()
    cube("Socket", 2.0)
    peg = cube("Peg", 0.4, (1.3, 0, 0))  # a long peg 0.3 m deep in the reference: an intended joint
    peg.scale.x = 3
    move(peg, 1, (1.3, 0, 0)), move(peg, 10, (1.3, 0, 0.3)), move(peg, 20, (1.1, 0, 0))
    config = {"extremes": {"slide": 10, "deep": 20}, "no_penetration": [{"a": "Socket", "b": "Peg", "tolerance": 0.01}]}
    report = check_poses(config, objects())
    assert any("already penetrate" in w for w in report["warnings"]), report
    assert "penetrate" in errors_of(report) and "(frames 20)" in errors_of(report), report  # only the deeper pose fails


def test_local_stretch_and_collapse():
    fresh()
    ball = sphere("Ball", 0.5)
    ball.shape_key_add(name="Basis")
    spike, flat, mild = (ball.shape_key_add(name=n) for n in ("Spike", "Flat", "Mild"))
    top = max(range(len(ball.data.vertices)), key=lambda i: ball.data.vertices[i].co.z)
    spike.data[top].co.z += 1.5
    for i, v in enumerate(ball.data.vertices):
        flat.data[i].co.z = v.co.z * 0.02
        mild.data[i].co.z = v.co.z * 0.8
    for frame, name in ((1, None), (10, "Spike"), (20, "Flat"), (30, "Mild")):
        for shape in (spike, flat, mild):
            key(shape, "value", frame, 1.0 if shape.name == name else 0.0)
    report = check_poses({"extremes": {"spike": 10, "flat": 20, "mild": 30}, "stretch": {"min_area": 0.3}}, objects())
    text = errors_of(report)
    assert "over-stretches" in text and "(frames 10)" in text.split("over-stretches")[1].splitlines()[0], report
    assert "collapses" in text and "flattens" in text, report
    assert report["frames"]["10"]["deformation"]["Ball"]["edges_over"] > 0
    assert all("frames 30" not in line for line in report["errors"]), report  # an 0.8 squash is fine
    allowed = check_poses({"extremes": {"mild": 30}}, objects())
    assert not allowed["errors"], allowed
    widened = check_poses({"extremes": {"flat": 20}, "limits": {"Ball": {"min": 0.01, "min_area": 0.01}}}, objects())
    assert not widened["errors"], widened


def test_missing_and_still_poses():
    fresh()
    upper, lower = cube("Upper"), cube("Lower", at=(1, 0, 0))
    move(upper, 1, (0, 0, 0)), move(upper, 10, (0, 0, 0.5)), move(upper, 20, (0, 0, 0.5)), move(upper, 30, (0, 0, 0.5))
    report = check_poses({"extremes": [
        {"name": "up", "frame": 10, "must_move": ["Upper", "Lower", "Ghost"]}, {"name": "same", "frame": 20}, {"name": "still", "frame": 1}]}, objects())
    text = errors_of(report)
    assert "Lower does not move" in text and "'Ghost' named in the pose config is missing" in text, report
    assert "'up' (frame 10) and 'same' (frame 20) are the same pose" in text, report
    assert "'still' does not move" in text, report
    still = check_poses({"extremes": {"none": 20}}, [lower])
    assert "'none' does not move" in errors_of(still) and still["frames"]["20"]["max_motion"] == 0, still


def test_topology_and_visibility_changes():
    fresh()
    body = cube("Body")
    mod = body.modifiers.new("Subsurf", "SUBSURF")
    key(mod, "show_viewport", 1, False), key(mod, "show_viewport", 10, True)
    part = cube("Part", at=(2, 0, 0))
    key(part, "hide_viewport", 1, False), key(part, "hide_viewport", 20, True)
    config = {"extremes": {"morph": 10, "gone": 20}}
    text = errors_of(check_poses(config, objects()))
    assert "Body changes topology" in text and "Part disappears" in text, text
    allowed = check_poses({**config, "allow_topology_change": ["Body", "Part"]}, objects())
    assert not any("topology" in e or "disappears" in e for e in allowed["errors"]), allowed


def test_joint_separation():
    fresh()
    cube("Upper")
    lower = cube("Lower", at=(1, 0, 0))
    move(lower, 1, (1, 0, 0)), move(lower, 10, (1.005, 0, 0)), move(lower, 20, (1.6, 0, 0))
    report = check_poses({"extremes": {"slack": 10, "apart": 20}, "joints": [{"a": "Upper", "b": "Lower", "max_gap": 0.02}]}, objects())
    text = errors_of(report)
    assert "comes apart" in text and "(frames 20)" in text, report
    assert abs(report["frames"]["20"]["joints"]["Upper | Lower"] - 0.6) < 1e-3 and report["frames"]["10"]["joints"]["Upper | Lower"] < 0.01, report


def build_rig(weights=True):
    """A 2 m skinned tube on a Root > Upper > Lower armature; frame 10 bends the elbow by `bend` degrees."""
    bpy.ops.object.armature_add(location=(0, 0, 0))
    rig = bpy.context.object
    rig.name = "Rig"
    bpy.ops.object.mode_set(mode="EDIT")
    edit = rig.data.edit_bones
    root = edit[0]
    root.name, root.head, root.tail, root.use_deform = "Root", (0, 0, 0), (0, 0, 0.2), False
    for name, head, tail, parent in (("Upper", (0, 0, 0), (0, 0, 1), root), ("Lower", (0, 0, 1), (0, 0, 2), None)):
        bone = edit.new(name)
        bone.head, bone.tail = head, tail
        bone.parent = parent or edit["Upper"]
    bpy.ops.object.mode_set(mode="OBJECT")
    mesh = bpy.data.meshes.new("Body")
    body = bpy.data.objects.new("Body", mesh)
    bpy.context.scene.collection.objects.link(body)
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=8, radius1=0.2, radius2=0.2, depth=2.0, matrix=Matrix.Translation((0, 0, 1)))
    bmesh.ops.subdivide_edges(bm, edges=[e for e in bm.edges if abs(e.verts[0].co.z - e.verts[1].co.z) > 1], cuts=9, use_grid_fill=True)
    bm.to_mesh(mesh)
    bm.free()
    upper, lower = body.vertex_groups.new(name="Upper"), body.vertex_groups.new(name="Lower")
    for v in mesh.vertices:
        w = min(1.0, max(0.0, (v.co.z - 0.8) / 0.4))
        if weights or v.index:
            upper.add([v.index], 1 - w, "REPLACE"), lower.add([v.index], w, "REPLACE")
    modifier = body.modifiers.new("Armature", "ARMATURE")
    modifier.object = rig
    return rig, body


def pose_elbow(rig, degrees, frame, axis=0):
    """Rotate the Lower bone about local X (a bend) or, with axis=1, about its own length (a twist)."""
    bone = rig.pose.bones["Lower"]
    bone.rotation_mode = "XYZ"
    for f, deg in ((1, 0), (frame, degrees)):
        bone.rotation_euler = [math.radians(deg) if i == axis else 0 for i in range(3)]
        bone.keyframe_insert("rotation_euler", frame=f)


def test_rig_pass_and_rig_failures():
    fresh()
    rig, body = build_rig()
    pose_elbow(rig, 40, 10)
    config = {"extremes": [{"name": "bend", "frame": 10, "must_move": ["Body", "Rig/Lower"]}], "rig": {"armature": "Rig"}}
    report = check_poses(config, objects())
    assert not report["errors"] and report["rig"]["checked"] and report["rig"]["pass"], report
    assert report["frames"]["10"]["motion"]["Rig/Lower"] > 0.3 and report["frames"]["10"]["motion"]["Body"] > 0.1, report
    missing = check_poses(config, [body])
    assert "rig required but armature 'Rig' is not in the asset" in errors_of(missing), missing
    optional = check_poses({**config, "rig": {"armature": "Rig", "required": False}}, [body])
    assert not any("rig" in e for e in optional["errors"]), optional
    body.vertex_groups["Upper"].remove([0]), body.vertex_groups["Lower"].remove([0])
    broken = check_poses(config, objects())
    assert any(e.startswith("rig_check: Body: 1 unweighted verts") for e in broken["errors"]), broken
    soft = check_poses({**config, "rig": {"armature": "Rig", "required": False}}, objects())
    assert not any("rig_check" in e for e in soft["errors"]) and any("rig_check: Body: 1 unweighted" in w for w in soft["warnings"]), soft


def test_rig_joint_collapse():
    fresh()
    rig, _ = build_rig()
    pose_elbow(rig, 175, 10, axis=1)  # candy-wrapper twist: the tube pinches shut at the joint
    report = check_poses({"extremes": {"fold": 10}}, objects())
    assert any("Body" in e and ("collapses" in e or "flattens" in e or "over-stretches" in e) for e in report["errors"]), report


def test_state_is_restored():
    scene = fresh()
    rig, body = build_rig()
    pose_elbow(rig, 40, 10)
    lower = rig.pose.bones["Lower"]
    body.location = (0.25, 0.5, 0.75)
    body.keyframe_insert("location", frame=1)
    body.keyframe_insert("location", frame=10)
    scene.frame_set(5)
    body.location = (9, 9, 9)  # unkeyed edit in the middle of an animated object
    lower_before = tuple(lower.rotation_euler)
    check_poses({"extremes": {"bend": 10}}, objects())
    assert scene.frame_current == 5 and tuple(body.location) == (9, 9, 9) and tuple(lower.rotation_euler) == lower_before, (scene.frame_current, tuple(body.location))


def test_invalid_input_raises():
    fresh()
    cube("A")
    for bad in ({}, {"extremes": []}, {"extremes": {"a": 3}, "joints": []}, {"extremes": {"a": 3}, "colour": 1}, {"extremes": {"a": 3.5}},
                {"extremes": {"a": 3}, "no_penetration": [["A", "A"]]}, {"extremes": {"a": 3}, "stretch": {"max": 0.5}}):
        try:
            check_poses(bad, objects())
        except ValueError:
            continue
        raise AssertionError(f"accepted {bad!r}")


def main():
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    failed = 0
    for name, test in tests:
        try:
            test()
            print(f"PASS {name}")
        except Exception as error:  # report every case, then exit non-zero
            import traceback

            failed += 1
            print(f"FAIL {name}: {error!r}")
            traceback.print_exc()
    print(f"{len(tests) - failed}/{len(tests)} pose check cases passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
