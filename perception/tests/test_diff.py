import numpy as np

from skydive_perception.diff import changed_regions


def frame(h=200, w=320, value=255):
    return np.full((h, w, 3), value, dtype=np.uint8)


def test_no_previous_frame_means_everything_changed():
    assert changed_regions(None, frame()) == [(0, 0, 320, 200)]


def test_size_change_means_everything_changed():
    assert changed_regions(frame(100, 100), frame()) == [(0, 0, 320, 200)]


def test_identical_frames_have_no_changes():
    assert changed_regions(frame(), frame()) == []


def test_small_patch_yields_one_covering_region():
    cur = frame()
    cur[50:70, 100:150] = 0
    regions = changed_regions(frame(), cur, tile=32)
    assert len(regions) == 1
    x0, y0, x1, y1 = regions[0]
    assert x0 <= 100 and y0 <= 50 and x1 >= 150 and y1 >= 70
    assert x0 >= 100 - 32 and y0 >= 50 - 32 and x1 <= 150 + 32 and y1 <= 70 + 32


def test_far_apart_patches_yield_separate_regions():
    cur = frame()
    cur[5:10, 5:10] = 0
    cur[180:190, 300:310] = 0
    assert len(changed_regions(frame(), cur, tile=32)) == 2


def test_sub_threshold_noise_is_ignored():
    cur = frame()
    cur[10:20, 10:20] = 250
    assert changed_regions(frame(), cur, thresh=12) == []
