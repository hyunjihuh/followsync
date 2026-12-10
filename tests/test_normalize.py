"""Step boundaries and titles after refinement (bugs seen on a new video, 12/11)."""
from backend.analyze.pipeline import normalize, short_title


def test_done_frame_is_not_before_the_steps_own_last_action():
    # A 2.5 s step whose last actions ran past its end.
    steps = [
        {"start": 269.5, "done_at": 299.5, "actions": [{"t": 296.5}]},
        {"start": 301.5, "done_at": 303.5, "actions": [{"t": 300.5}, {"t": 307.5}]},
        {"start": 308.5, "done_at": 328.5, "actions": [{"t": 325.5}]},
    ]
    out = normalize(steps, 688)
    assert out[1]["end"] >= 307.5
    assert out[2]["start"] >= out[1]["end"] - 0.01


def test_no_video_is_skipped_between_steps():
    steps = [
        {"start": 161.0, "done_at": 183.5, "actions": []},
        {"start": 207.5, "done_at": 253.5, "actions": []},
    ]
    out = normalize(steps, 688)
    assert out[1]["start"] == out[0]["end"]


def test_short_gap_is_kept():
    steps = [
        {"start": 10.0, "done_at": 20.0, "actions": []},
        {"start": 22.0, "done_at": 30.0, "actions": []},
    ]
    out = normalize(steps, 100)
    assert out[1]["start"] == 22.0


def test_title_is_not_cut_mid_phrase():
    assert short_title("Fold the right side corner inward along the guide crease, then press it down") == "Fold the right side corner inward"
    assert short_title("Tuck and sharpen the fold so the lower edge lies flat") == "Tuck and sharpen the fold"
    assert not short_title("Complete the inward fold and begin sharpening the crease line").endswith(" the")
