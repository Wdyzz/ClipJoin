"""Synthetic checks for both stroke polarities, a changing background and a jump."""
import unittest
import sys
from pathlib import Path

import cv2 as cv
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
from watermark import Tracker, fill_box, repair
from ai_repair import composite, guard_context, opacity, restore, suppress_ripple


class WindowTest(unittest.TestCase):
    def test_strokes_follow_mark_anywhere_and_keep_gaps(self):
        class FlatBackground:
            window = 12

            def __call__(self, images, masks):
                return np.full_like(images, 128)

        boxes = [(0, 0), (160, 0), (0, 120), (160, 120), (80, 60), (86, 66)]
        for ink, value in [("light", 152), ("dark", 100)]:
            batch = []
            for x, y in boxes:
                gray = np.full((160, 240), 126, np.uint8)
                gray[y+8:y+29, x+10:x+14] = value
                gray[y+8:y+29, x+49:x+53] = value
                gray[y+15:y+22, x+25:x+39] = 124
                uv = np.full((80, 120), 138, np.uint8)
                batch.append({"planes": [gray, uv, uv.copy()], "boxes": {0: (x, y, 80, 40)}})
            params = {"mask": "ai", "ink": ink, "expand": 1}
            for (x, y), item in zip(boxes, restore(iter(batch), [params], (0, 0, 240, 160), FlatBackground())):
                gray, u, v = item["planes"]
                self.assertAlmostEqual(int(gray[y+12, x+11]), 126, delta=2)
                self.assertEqual(gray[y+16, x+32], 124)
                self.assertTrue((u == 138).all() and (v == 138).all())

    def test_no_supported_strokes_skips_gpu(self):
        class NoInference:
            window = 4
        item = {"planes": [np.zeros((90, 120), np.uint8)], "boxes": {0: (0, 0, 90, 30)}}
        output = list(restore([item], [{"mask":"ai", "ink":"dark", "expand":1}],
                              (0, 0, 120, 90), NoInference()))
        self.assertEqual(output[0]["predictions"], {})

    def test_overlap_fades_only_the_supported_pixels(self):
        area = np.s_[:, :]
        item = {"planes": [np.full((1, 2), 50, np.uint8)]}
        def patch(mask):
            return {0: [(area, np.full((1, 2), 150, np.uint8), np.array([mask], np.uint8))]}
        item["predictions"] = patch([255, 0])
        composite(item, patch([0, 255]), .25)
        np.testing.assert_array_equal(item["planes"][0], [[75, 125]])

    def test_weak_bands_and_strong_edges(self):
        image = np.full((72, 120, 3), 80, np.uint8)
        image[::2] += 10
        image[:, 80:] = 220
        fixed = suppress_ripple(image)
        self.assertLess(fixed[:, :75].std(), image[:, :75].std()*.5)
        np.testing.assert_array_equal(fixed[:, 79:82], image[:, 79:82])

    def test_context_guard_does_not_treat_static_scene_as_titles(self):
        title = np.zeros((96, 180, 3), np.uint8)
        cv.putText(title, 'TEST', (40, 55), cv.FONT_HERSHEY_SIMPLEX, .7, (230,)*3, 2)
        masks = [np.zeros(title.shape[:2], np.uint8)] * 6
        still = [title.copy() for _ in masks]
        guard_context(still, masks)
        np.testing.assert_array_equal(still[0], title)
        moving = [np.maximum(title, np.uint8(30+10*i)) for i in range(6)]
        guard_context(moving, masks)
        self.assertLess(moving[0].max(), 150)

    def test_window_blend_and_cuts(self):
        class Predictor:
            window = 6

            def __init__(self):
                self.sizes = []

            def __call__(self, images, masks):
                self.sizes.append(len(images))
                return np.full_like(images, 50 * len(self.sizes))

        model = Predictor()
        region = {"mask": "ai", "expand": 2, "bevel": 10}
        frames = []
        for i in range(11):
            planes = [np.full((120, 240), 80 if i < 10 else 170, np.uint8),
                      np.full((60, 120), 128, np.uint8), np.full((60, 120), 128, np.uint8)]
            box = (145+i, 1, 85, 27)
            frames.append({"planes": planes, "boxes": {} if i == 3 else {0: box}})
        out = list(restore(iter(frames), [region], (0, 0, 240, 120), model))
        self.assertEqual(len(out), 11)
        self.assertEqual(model.sizes, [6, 6, 2])
        levels = [item["planes"][0][15, 190] for item in out]
        self.assertTrue(levels[2] < levels[4] < levels[5] < levels[6] < levels[10])
        self.assertTrue(np.all(out[3]["planes"][0] == 80))
        for i, item in enumerate(out):
            self.assertEqual(item["planes"][0][1, 145+i], 80 if i < 10 else 170)

    def test_alpha_never_softens_logo_itself(self):
        box = (0, 0, 80, 20)
        mask = opacity((60, 120), box, {"expand": 1})
        self.assertTrue(np.all(mask[:20, :80] == 255))
        self.assertTrue(0 < mask[20, 50] < 255)
        self.assertFalse(mask[21:, :].any())


class BoxRepairTest(unittest.TestCase):
    def test_edge_texture_does_not_turn_into_stripes(self):
        # A wide upper-right logo over a light-to-dark transition. Fine texture
        # outside the box ends at the border and should not repeat inside.
        h, w = 60, 240
        x, y = 6, 4
        yy, xx = np.indices((y+h+6, x+w+3))
        clean = 65 + 110 / (1+np.exp((xx-104-0.35*yy)/16))
        noise = np.where((xx//3) % 2 == 0, 43, -43)
        patch = np.clip(clean+noise, 0, 255).astype(np.uint8)
        patch[y:y+h, x:x+w] = 255
        for transpose in (False, True):
            with self.subTest(transpose=transpose):
                result = (fill_box(patch.T, y, x, h, w).T if transpose
                          else fill_box(patch, x, y, w, h))
                middle = result[20:-20, 10:-10].astype(np.float32)
                expected = clean[y+20:y+h-20, x+10:x+w-10]
                stripes = np.abs(np.diff(middle, axis=1)).mean()
                error = np.abs(middle-expected).mean()
                self.assertLess(stripes, 1.5)
                self.assertLess(error, 7)
                self.assertGreater(middle[:, :20].mean()-middle[:, -20:].mean(), 95)

    def test_corner_repair_ignores_masked_pixels_and_letterbox(self):
        for x,y in [(0,0),(42,0),(0,32),(42,32)]:
            yuv = [np.full((64,96),92,np.uint8),np.full((32,48),120,np.uint8),
                   np.full((32,48),170,np.uint8)]
            for k,p in enumerate(yuv):
                d = 1 if not k else 2
                p[:8//d]=p[56//d:]=16
                p[:, :8//d]=p[:,88//d:]=16
            original=[p.copy() for p in yuv]
            for k,p in enumerate(yuv):
                d = 1 if not k else 2
                p[(8+y)//d:(24+y)//d,(8+x)//d:(46+x)//d]=245
            repair(yuv, (8+x,8+y,38,16), {"mask":"box","expand":1}, (8,8,80,48))
            for p,clean in zip(yuv,original):
                np.testing.assert_array_equal(p,clean)


class StrokeTest(unittest.TestCase):
    def test_translucent(self):
        for kind in ['light', 'dark']:
            with self.subTest(kind=kind):
                def render(x, n):
                    background = (np.indices((192, 384))[1] / 8 + 50 + n*2).astype('uint8')
                    if kind == 'dark':
                        background = 255-background
                    overlay = background.copy()
                    if x is not None:
                        cv.putText(overlay, 'CLIP', (x+3, 76), cv.FONT_HERSHEY_SIMPLEX, 0.85,
                                   245 if kind == 'light' else 10, 2, cv.LINE_AA)
                    return background, cv.addWeighted(overlay, 0.43, background, 0.57, 0)

                ref = render(15, 0)[1]
                tracker = Tracker(ref, (15, 50, 70, 32), 0.58, kind)
                for n,x in enumerate([15,25,35,None,268,250]):
                    original, marked = render(x,n)
                    position = tracker.find(marked)
                    if x is None:
                        self.assertIsNone(position)
                        continue
                    self.assertEqual(position,(x,50))
                    chroma = np.full((96,192),128,np.uint8)
                    before = cv.absdiff(original,marked).sum()
                    self.assertTrue(repair([marked,chroma,chroma.copy()],(x,50,70,32),
                                           {"mask":kind,"expand":2},(0,0,384,192)))
                    self.assertLess(cv.absdiff(original,marked).sum(),before*0.15)
                    np.testing.assert_array_equal(marked[:45],original[:45])

    def test_empty_template(self):
        image = np.full((90,160),30,np.uint8)
        self.assertIsNone(Tracker(image,(0,0,80,40),0.3,"box").find(image))


if __name__ == '__main__':
    unittest.main()
