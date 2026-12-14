"""Offline GPU test on a moving textured sky hidden by an opaque corner badge."""
import sys
from pathlib import Path
from time import perf_counter

import cv2 as cv
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
from ai_repair import Painter, restore, opacity
from watermark import repair


def evaluate(engine, contour):
    rng = np.random.default_rng(14)
    h, w = 270, 480
    box = (338, 8, 134, 34)
    region = {"mask": "ai", "expand": 2, "bevel": 8}
    logo = opacity((h, w), box, {**region, "expand": 0}) > 0
    allowed = opacity((h, w), box, region) > 0
    cloud = np.full((h+100, w), 119.0)
    for cell, contrast in ((27, 17), (10, 12), (4, 6)):
        noise = rng.normal(0, contrast, ((h+100)//cell, w//cell))
        cloud += cv.resize(noise, (w, h+100), interpolation=cv.INTER_CUBIC)
    cloud = cloud.clip(16, 235).astype(np.uint8)
    originals, inputs, simple = [], [], []
    for i in range(18):
        clean = cloud[5*i:5*i+h].copy()
        if contour:
            center = (290 + 6*i, 60 - 2*i)
            cv.ellipse(clean, center, (78, 26), -27, 0, 360, 56, -1, cv.LINE_AA)
            cv.ellipse(clean, center, (78, 26), -27, 0, 360, 227, 3, cv.LINE_AA)
        originals.append(clean)
        marked = clean.copy()
        marked[logo] = 32
        cv.putText(marked, "CLIP", (355, 33), cv.FONT_HERSHEY_SIMPLEX, .85, 227, 2)
        planes = [marked, np.full((h//2, w//2), 128, np.uint8), np.full((h//2, w//2), 128, np.uint8)]
        inputs.append({"planes": planes, "boxes": {0: box}})
        basic = [p.copy() for p in planes]
        repair(basic, box, {"mask": "box", "expand": 2}, (0, 0, w, h))
        simple.append(basic[0])
    original = np.stack(originals).astype(float)
    before = np.stack([item["planes"][0] for item in inputs])
    start = perf_counter()
    result = np.stack([item["planes"][0] for item in restore(iter(inputs), [region], (0, 0, w, h), engine)])
    print("18 frames in %.2fs, peak CUDA allocation %.0f MiB" %
          (perf_counter()-start, engine.torch.cuda.max_memory_allocated()/2**20))
    np.testing.assert_array_equal(result[:, ~allowed], before[:, ~allowed])
    for name, frames in (("marked", before), ("OpenCV", simple), ("AI", result)):
        error = (frames-original)[:, logo]
        print("%s MAE %.2f, temporal delta error %.2f" %
              (name, np.abs(error).mean(), np.abs(np.diff(error, axis=0)).mean()))
    assert np.abs((result-original)[:, logo]).mean() < np.abs((before-original)[:, logo]).mean() / 2
    if "--demo" in sys.argv:
        return np.concatenate([np.asarray(arr, np.uint8)[:, :100, 280:] for arr in
                               (before, simple, result, original)], axis=2)


def main():
    start = perf_counter()
    engine = Painter()
    print("Loaded GPU models in %.2fs" % (perf_counter()-start), flush=True)
    print("Moving texture")
    first = evaluate(engine, False)
    print("Moving contour")
    second = evaluate(engine, True)
    if "--demo" in sys.argv:
        out = Path(__file__).resolve().parents[1] / ".test-v14"
        out.mkdir(exist_ok=True)
        # An aligned diagnostic contact sheet. Same frame index for all columns.
        rows = [np.full((26, 800), 28, np.uint8), first[9], second[9]]
        for i, name in enumerate(("Input", "OpenCV", "ProPainter", "Ground truth")):
            cv.putText(rows[0], name, (200*i+10, 18), cv.FONT_HERSHEY_SIMPLEX,
                       0.5, 240, 1, cv.LINE_AA)
        cv.imwrite(str(out / "ai-comparison.png"), np.vstack(rows))


if __name__ == "__main__":
    main()
