"""Bounded, offline video inpainting using a separately installed ProPainter."""
import contextlib
import json
import os
from pathlib import Path
import sys

import cv2 as cv
import numpy as np

ROOT = Path(os.environ.get("CLIPJOIN_AI_HOME") or Path(__file__).resolve().parents[1] / "tools") / "ProPainter"
WEIGHTS = ROOT / "weights"


def probe():
    import torch
    import torchvision
    import einops
    import scipy
    if not torch.cuda.is_available() or not torchvision.extension._has_ops():
        raise RuntimeError("CUDA or torchvision GPU operators unavailable")
    if not (ROOT / "model" / "propainter.py").is_file():
        raise RuntimeError("ProPainter not installed")
    for name in ("raft-things", "recurrent_flow_completion", "ProPainter"):
        if not (WEIGHTS / (name + ".pth")).is_file():
            raise RuntimeError("Missing " + name)
    free, total = torch.cuda.mem_get_info()
    return {"name": torch.cuda.get_device_name(), "free": free // 2**20, "total": total // 2**20}


class Painter:
    def __init__(self):
        import torch
        self.torch = torch
        sys.path.insert(0, str(ROOT))
        # Upstream modules print messages. stdout is the raw YUV pipe.
        with contextlib.redirect_stdout(sys.stderr):
            from model.modules.flow_comp_raft import RAFT_bi
            from model.recurrent_flow_completion import RecurrentFlowCompleteNet
            from model.propainter import InpaintGenerator
            self.raft = RAFT_bi(str(WEIGHTS / "raft-things.pth"), "cuda").eval()
            self.flow = RecurrentFlowCompleteNet(str(WEIGHTS / "recurrent_flow_completion.pth")).eval().cuda()
            self.model = InpaintGenerator(init_weights=False, model_path=str(WEIGHTS / "ProPainter.pth")).eval().cuda()
        torch.backends.cuda.matmul.allow_tf32 = True
        free = torch.cuda.mem_get_info()[0] // 2**20
        self.window = 12 if free >= 6500 else 8 if free >= 3500 else 4

    def stabilize(self, result, frames, mask, flows):
        # Compare generated pixels with motion-aligned neighbours. Reject
        # occlusions, inconsistent flow and large changes instead of ghosting.
        from model.modules.flow_loss_utils import flow_warp
        output = result.reshape_as(frames)[0]
        context = frames[0] * (1 - mask[0]) + output * mask[0]
        total = output.clone()
        weight = self.torch.ones_like(mask[0])
        for src, dst, forward, reverse in (
            (slice(1, None), slice(None, -1), flows[0][0], flows[1][0]),
            (slice(None, -1), slice(1, None), flows[1][0], flows[0][0]),
        ):
            grid = forward.permute(0, 2, 3, 1)
            fields = self.torch.cat((context[src], reverse, self.torch.ones_like(weight[src])), 1)
            aligned = flow_warp(fields, grid)
            diff = (output[dst] - aligned[:, :3]).square().mean(dim=1, keepdim=True)
            drift = (forward + aligned[:, 3:5]).square().sum(dim=1, keepdim=True)
            confidence = (aligned[:, 5:] > .999) * (-drift - diff / .018).exp()
            total[dst] += aligned[:, :3] * confidence
            weight[dst] += confidence
        return total / weight

    def infer(self, images, masks):
        torch = self.torch
        with torch.inference_mode(), contextlib.redirect_stdout(sys.stderr):
            rgb = torch.from_numpy(np.stack(images)).to("cuda", torch.float32)
            frames = rgb.permute(0, 3, 1, 2).unsqueeze(0).contiguous().div_(127.5).sub_(1)
            mask = torch.from_numpy(np.stack(masks)).to("cuda", torch.float32)[None, :, None]
            # Flow estimation sees the actual images. Propagation and generation
            # only see unmasked pixels and flow completed inside the hole.
            motion = self.raft(frames, iters=20)
            completed, _ = self.flow.forward_bidirect_flow(motion, mask)
            flows = self.flow.combine_flow(motion, completed, mask)
            visible = frames * (1 - mask)
            warped, unknown = self.model.img_propagation(visible, flows, mask, "nearest")
            initial = visible + warped.reshape_as(frames) * mask
            result = self.model(initial, flows, mask, unknown.reshape_as(mask), len(images))
            result = self.stabilize(result, frames, mask, flows)
            if not torch.isfinite(result).all():
                raise RuntimeError("ProPainter produced invalid pixels")
            return (result.permute(0, 2, 3, 1).add_(1)
                    .mul_(127.5).round_().clamp_(0, 255).byte().cpu().numpy())

    def __call__(self, images, masks):
        try:
            return self.infer(images, masks)
        except self.torch.cuda.OutOfMemoryError:
            if len(images) <= 3:
                raise
        self.torch.cuda.empty_cache()
        # Keep the same spatial detail on smaller GPUs. Include context
        # either side of the split and discard the duplicated predictions.
        mid = len(images) // 2
        a = self(images[:mid+1], masks[:mid+1])
        b = self(images[mid-1:], masks[mid-1:])
        return np.concatenate((a[:mid], b[1:]))


def crop_bounds(boxes, bounds, margin):
    left, top, width, height = bounds
    x0, y0 = min(b[0] for b in boxes), min(b[1] for b in boxes)
    x1, y1 = max(b[0]+b[2] for b in boxes), max(b[1]+b[3] for b in boxes)
    pad = max(48, min(192, min(x1-x0, y1-y0))) + margin
    # Even offsets and dimensions keep 4:2:0 chroma samples aligned.
    x, y = max(left, (x0-pad) & ~1), max(top, (y0-pad) & ~1)
    right = min(left+width, (x1+pad+1) & ~1)
    bottom = min(top+height, (y1+pad+1) & ~1)
    # Give corner badges context on the available side instead of stretching
    # a short patch to the minimum height needed by the RAFT pyramid.
    right = min(left+width, max(right, x+128))
    bottom = min(top+height, max(bottom, y+128))
    return max(left, min(x, right-128)), max(top, min(y, bottom-128)), right, bottom


def opacity(shape, box, region):
    x, y, w, h = box
    alpha = np.zeros(shape, np.uint8)
    cut = round(w * region.get("bevel", 0) / 100)
    right, bottom = x+w-1, y+h-1
    points = [(x, y+h//2), (x+cut, y), (right-cut, y), (right, y+h//2),
              (right-cut, bottom), (x+cut, bottom)]
    cv.fillConvexPoly(alpha, np.array(points, np.int32), 255)
    margin = region["expand"]
    if margin:
        dist = cv.distanceTransform(255-alpha, cv.DIST_L2, 5)
        # Keep the entire selected shape opaque. Only soften the added fringe.
        alpha = np.rint(np.clip(margin+1-dist, 0, 2) * 127.5).astype(np.uint8)
    return alpha


def views(planes, rect):
    x, y, w, h = rect
    return [p[y//d:(y+h)//d, x//d:(x+w)//d] for p, d in zip(planes, (1, 2, 2))]


def lettering(batch, positions, region):
    """Vote in coordinates relative to the tracked mark, not screen coordinates."""
    light = region["ink"] == "light"
    threshold = region.get("threshold", 12)
    _, _, w, h = next(b for b in positions if b)
    scale = min(1, 1024 / max(w, h))
    size = max(1, round(w*scale)), max(1, round(h*scale))
    radius = max(3, min(22, round(min(size)*.14)))
    kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, (2*radius+1,)*2)
    votes = np.zeros(size[::-1], np.uint8)
    count = 0
    for item, box in zip(batch, positions):
        if box is None:
            continue
        x, y, _, _ = box
        luma = cv.resize(item["planes"][0][y:y+h, x:x+w], size, interpolation=cv.INTER_AREA)
        contrast = cv.morphologyEx(luma, cv.MORPH_TOPHAT if light else cv.MORPH_BLACKHAT, kernel)
        votes += (contrast >= threshold).astype(np.uint8)
        count += 1
    core = (votes >= count*.6).astype(np.uint8)
    # Extend only around supported strokes. Do not fill the gaps between letters.
    margin = round(region["expand"]*scale)
    if margin:
        core = cv.dilate(core, np.ones((margin*2+1,)*2, np.uint8))
    return cv.resize(core*255, (w, h), interpolation=cv.INTER_LINEAR)


def unmix(batch, positions, result, rect, alpha, light):
    """Fit a common opacity per stroke pixel, keeping the source texture."""
    x, y, w, h = rect
    # Y = (1-a) * background + a * ink. Fit a from all visible frames,
    # using the model as a background estimate, never as a replacement face.
    ink = 235 if light else 16
    num = np.zeros(alpha.shape, np.float32)
    den = np.zeros_like(num)
    for item, box, image in zip(batch, positions, result):
        if box is None:
            continue
        u, v, bw, bh = box
        src = item["planes"][0][v:v+bh, u:u+bw]
        estimate = cv.resize(cv.cvtColor(image, cv.COLOR_RGB2GRAY), (w, h), interpolation=cv.INTER_LINEAR)
        bg = estimate[v-y:v-y+bh, u-x:u-x+bw].astype(np.float32) * (219/255) + 16
        num += (src-bg)*(ink-bg)
        den += (ink-bg)**2
    opacity_est = np.clip(num/(den + 400), 0, .48)
    return opacity_est/(1-opacity_est)


def guard_context(images, masks):
    """Exclude persistent bright captions from moving background samples."""
    if len(images) < 4:
        return
    gray = np.stack([cv.cvtColor(frame, cv.COLOR_RGB2GRAY) for frame in images])
    # Only look outside the union of all tracked locations in this window.
    valid = np.maximum.reduce(masks) == 0
    low = gray.min(axis=0)
    high = gray.max(axis=0)
    moving = cv.blur(((high-low > 18) & valid).astype(np.float32), (25, 25))
    stable = (low > 166) & (high-low < 32) & valid & (moving > .12)
    if not stable.any():
        return
    kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, (11, 11))
    thin = cv.morphologyEx(low, cv.MORPH_TOPHAT, kernel)
    seed = (stable & (thin > 42)).astype(np.uint8)
    # Require a small group of strokes. A single specular point isn't text.
    grouped = cv.dilate(seed, np.ones((7, 7), np.uint8))
    n, labels, stats, _ = cv.connectedComponentsWithStats(grouped)
    keep = np.zeros(n, np.uint8)
    for i in range(1, n):
        _, _, width, height, area = stats[i]
        if min(width, height) >= 10 and max(width, height) >= 17 and area >= 150:
            keep[i] = 1
    strokes = cv.dilate(seed * keep[labels], np.ones((5, 5), np.uint8))
    if not strokes.any() or strokes.mean() > .12:
        return
    # This auxiliary mask never enters the output alpha. The actual titles
    # outside the selected region are preserved byte for byte.
    for i, image in enumerate(images):
        images[i] = cv.inpaint(image, strokes, 3, cv.INPAINT_TELEA)


def suppress_ripple(image):
    # Attenuate weak oscillations on flat fills. Keep high-contrast edges
    # and textured areas, including hair and lettering, at their full detail.
    gray = cv.cvtColor(image, cv.COLOR_RGB2GRAY)
    span = cv.morphologyEx(gray, cv.MORPH_GRADIENT, np.ones((5, 5), np.uint8))
    blend = np.clip((36 - span.astype(np.float32)) / 28, 0, .7)
    smooth = cv.GaussianBlur(image, (5, 5), .95)
    return cv.blendLinear(image, smooth, 1-blend, blend)


def predict(painter, batch, key, region, bounds):
    positions = [item["boxes"].get(key) for item in batch]
    boxes = [b for b in positions if b is not None]
    if not boxes:
        return
    text = region.get("ink", "solid") != "solid"
    if text:
        strokes = lettering(batch, positions, region)
        if not cv.countNonZero(strokes):
            return
    x, y, right, bottom = crop_bounds(boxes, bounds, region["expand"])
    w, h = right-x, bottom-y
    rect = x, y, w, h
    scale = min(1, 640 / max(w, h), (192000 / (w*h))**0.5)
    size = tuple(max(128, round(dim * scale / 8) * 8) for dim in (w, h))
    images, masks, alphas = [], [], []
    for item, box in zip(batch, positions):
        planes = views(item["planes"], rect)
        packed = np.concatenate([p.ravel() for p in planes]).reshape(-1, w)
        rgb = cv.cvtColor(packed, cv.COLOR_YUV2RGB_I420)
        images.append(cv.resize(rgb, size, interpolation=cv.INTER_AREA))
        if box and text:
            u, v, bw, bh = box
            alpha = np.zeros((h, w), np.uint8)
            alpha[v-y:v-y+bh, u-x:u-x+bw] = strokes
        elif box:
            alpha = opacity((h, w), (box[0]-x, box[1]-y, *box[2:]), region)
        else:
            alpha = np.zeros((h, w), np.uint8)
        alphas.append(alpha)
        small = cv.resize(alpha, size, interpolation=cv.INTER_AREA)
        masks.append(cv.dilate((small > 0).astype(np.uint8), np.ones((3, 3), np.uint8)))
    if not text:
        guard_context(images, masks)
    # RAFT needs at least one pair, including for a single-frame cut.
    if len(batch) == 1:
        images *= 2
        masks *= 2
    result = painter(images, masks)
    if text:
        factor = unmix(batch, positions, result, rect, strokes, region["ink"] == "light")
    for item, box, alpha, image in zip(batch, positions, alphas, result):
        if not box:
            continue
        if text:
            u, v, bw, bh = box
            area = np.s_[v:v+bh, u:u+bw]
            source = item["planes"][0][area].astype(np.float32)
            ink = 235 if region["ink"] == "light" else 16
            clean = np.clip(np.rint(source + (source-ink)*factor), 16, 235).astype(np.uint8)
            item["predictions"][key] = [(area, clean, strokes)]
            continue
        restored = cv.resize(suppress_ripple(image), (w, h), interpolation=cv.INTER_CUBIC)
        yuv = cv.cvtColor(restored, cv.COLOR_RGB2YUV_I420).ravel()
        n = w*h
        colors = (yuv[:n].reshape(h, w), yuv[n:n+n//4].reshape(h//2, w//2),
                  yuv[n+n//4:].reshape(h//2, w//2))
        chroma = cv.resize(alpha, (w//2, h//2), interpolation=cv.INTER_AREA)
        # Keep only the predicted region so overlapping windows can be
        # cross-faded without feeding previously generated pixels into RAFT.
        patches = []
        for value, mask, d in zip(colors, (alpha, chroma, chroma), (1, 2, 2)):
            u, v, cw, ch = cv.boundingRect(mask)
            sl = np.s_[v:v+ch, u:u+cw]
            patches.append((np.s_[y//d+v:y//d+v+ch, x//d+u:x//d+u+cw],
                            value[sl].copy(), mask[sl].copy()))
        item["predictions"][key] = patches


def composite(item, previous, weight):
    # The set of supported strokes can change from one window to the next.
    # Fade the two masked corrections, never unmasked model predictions.
    current = item["predictions"]
    if previous is None:
        weight, previous = 1, {}
    for key in sorted(previous.keys() | current.keys()):
        for i, (area, _, _) in enumerate(current.get(key) or previous[key]):
            target = item["planes"][i][area]
            value = target.astype(np.float32)
            for group, fraction in ((previous, 1-weight), (current, weight)):
                if key in group and fraction:
                    _, color, mask = group[key][i]
                    value += (color.astype(np.float32)-target) * mask * (fraction/255)
            target[:] = np.rint(value)
        if key not in current:
            current[key] = previous[key]


def restore(source, regions, bounds, painter):
    """Process overlapping windows, flushing at hard cuts and end-of-stream."""
    keys = [i for i, r in enumerate(regions) if r["mask"] == "ai"]
    batch = []
    last = None
    overlap = painter.window // 3

    def flush(keep):
        old = [item["predictions"] for item in batch]
        for item in batch:
            item["predictions"] = {}
        for key in keys:
            predict(painter, batch, key, regions[key], bounds)
        for i, item in enumerate(batch[:len(batch)-keep]):
            composite(item, old[i], min(1, (i+1)/(overlap+1)))
            yield item
        del batch[:len(batch)-keep]

    for item in source:
        thumb = cv.resize(item["planes"][0], (32, 18), interpolation=cv.INTER_AREA)
        if last is not None and cv.absdiff(last, thumb).mean() > 42:
            yield from flush(0)
        last = thumb
        if len(batch) == painter.window:
            yield from flush(overlap)
        item["predictions"] = None
        batch.append(item)
    if batch:
        yield from flush(0)


if __name__ == "__main__":
    print(json.dumps(probe()))
