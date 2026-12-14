"""GPU regression: transparent lettering over moving lines and text beside a badge."""
from pathlib import Path
import sys

import cv2 as cv
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'server'))
import ai_repair as ai


def sample(kind):
    rng = np.random.default_rng(47)
    h, w = 270, 480
    solid = kind == "solid"
    box = (331, 6, 142, 42) if solid else (90, 97, 300, 70)
    data, clean = [], []
    overlay = np.zeros((h, w), np.uint8)
    x, y, bw, bh = box
    if solid:
        overlay[y:y+bh, x:x+bw] = 255
    else:
        cv.putText(overlay, "ClipJoin", (104, 148), cv.FONT_HERSHEY_DUPLEX, 2, 255, 4, cv.LINE_AA)
    texture = cv.resize(rng.normal(0, 11, (64, 92)), (w+100, h+100), interpolation=cv.INTER_CUBIC)
    yy, xx = np.indices(texture.shape)
    texture += 115 + 48*np.tanh((xx-1.4*yy-144)/15)
    for j in range(10):
        cv.line(texture, (120+6*j, 0), (400+5*j, 260), float(rng.integers(80, 190)), 2, cv.LINE_AA)
    for i in range(18):
        base = texture[i*3:i*3+h, 2*i:2*i+w].clip(16, 235).astype(np.uint8)
        ref = base.copy()
        if solid:
            for j, letter in enumerate('TEXT'):
                cv.putText(ref, letter, (380, 67+19*j), cv.FONT_HERSHEY_DUPLEX, .55, 234, 1, cv.LINE_AA)
            marked = ref.copy()
            marked[overlay > 0] = 32
            cv.putText(marked, "CLIP", (350, 38), cv.FONT_HERSHEY_SIMPLEX, .85, 227, 2)
        else:
            color = 235 if kind == "light" else 16
            marked = np.rint(ref + (color-ref.astype(float))*(overlay/255)*.22).astype(np.uint8)
        clean.append(ref)
        planes = [marked, np.full((h//2, w//2), 128, np.uint8), np.full((h//2, w//2), 128, np.uint8)]
        data.append({"planes": planes, "boxes": {0: box}})
    return data, np.stack(clean), overlay > 0, box


def evaluate(engine, kind, module=ai):
    items, clean, logo, box = sample(kind)
    region = {"mask": "ai", "ink": kind, "expand": 2}
    original = np.stack([item["planes"][0] for item in items])
    output = np.stack([item["planes"][0] for item in
                       module.restore(iter(items), [region], (0, 0, 480, 270), engine)])
    x, y, w, h = box
    outside = ai.opacity(clean.shape[1:], box, region) == 0
    np.testing.assert_array_equal(output[:, outside], original[:, outside])
    delta = output.astype(float)-clean
    err = np.abs(delta[:, logo]).mean()
    change = np.abs(np.diff(delta[:, logo], axis=0)).mean()
    bg = np.abs(delta[:, ~outside & ~logo]).mean()
    print("%s | %s: MAE %.2f, temporal error %.2f, background %.2f" %
          (module.__name__, kind, err, change, bg), flush=True)
    if kind != "solid" and module is ai:
        assert err < np.abs((original.astype(float)-clean)[:, logo]).mean()
        assert bg < 5
    return [array[9, y-6:y+h+12, x-6:x+w+6] for array in (original, output, clean)]


if __name__ == "__main__":
    engine = ai.Painter()
    for kind in ("solid", "light", "dark"):
        evaluate(engine, kind)
