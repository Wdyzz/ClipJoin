"""Streaming local repair. No paths, subprocesses, downloads or frame files."""
import json
import sys
import cv2 as cv
import numpy as np

cv.setNumThreads(2)
cv.ocl.setUseOpenCL(False)


def read_frame(stream, count):
    data = stream.read(count)
    if not data:
        return None
    if len(data) != count:
        raise ValueError("incomplete frame")
    return np.frombuffer(data, dtype=np.uint8).copy()


def detail(gray):
    # Remove slow changes in brightness so a translucent mark can cross backgrounds.
    return cv.addWeighted(gray, 1.0, cv.GaussianBlur(gray, (7, 7), 1.6), -1.0, 128)


def peak(image, needle):
    result = cv.matchTemplate(image, needle, cv.TM_CCOEFF_NORMED)
    _, score, _, (x, y) = cv.minMaxLoc(result)
    return x, y, score


class Tracker:
    def __init__(self, ref, box, threshold, mask):
        self.height, self.width = ref.shape
        x, y, w, h = box
        self.pad = min(4, x, y, self.width-x-w, self.height-y-h)
        self.mask = mask
        self.radius = min(15, max(3, h//8))
        self.ref = self.feature(ref)[y-self.pad:y+h+self.pad, x-self.pad:x+w+self.pad].copy()
        self.threshold = threshold
        self.prev = None
        self.valid = self.ref.std() > 1.4
        self.factor = max(1, min(5, min(self.ref.shape)//10, self.width//440))
        self.small = self.shrink(self.ref)
        self.origin = (x-self.pad, y-self.pad)

    def feature(self, image):
        if self.mask in ("box", "ai"):
            return detail(image)
        return contrast_map(image, self.mask, self.radius)

    def shrink(self, image):
        if self.factor == 1:
            return image
        return cv.resize(image, (image.shape[1]//self.factor, image.shape[0]//self.factor),
                         interpolation=cv.INTER_AREA)

    def near(self, image, point, margin):
        h, w = self.ref.shape
        x, y = point
        x0 = max(0, x-margin)
        y0 = max(0, y-margin)
        patch = image[y0:y+h+margin, x0:x+w+margin]
        dx, dy, score = peak(self.feature(patch), self.ref)
        return x0+dx, y0+dy, score

    def find(self, image):
        if not self.valid:
            return None
        x, y, score = self.near(image, self.prev or self.origin, max(24, self.width//30))
        if score < self.threshold:
            # A cut, jump or disappearance invalidates the previous location.
            u, v, _ = peak(self.shrink(self.feature(image)), self.small)
            h, w = self.ref.shape
            predicted = (min(u*self.factor, self.width-w), min(v*self.factor, self.height-h))
            x, y, score = self.near(image, predicted, 3*self.factor)
        if score < self.threshold:
            self.prev = None
            return None
        self.prev = (x, y)
        return x+self.pad, y+self.pad


def contrast_map(gray, kind, radius):
    kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, (2*radius+1,)*2)
    op = cv.MORPH_TOPHAT if kind == "light" else cv.MORPH_BLACKHAT
    return cv.morphologyEx(gray, op, kernel)


def stroke_mask(gray, kind, expansion):
    contrast = contrast_map(gray, kind, min(15, max(3, min(gray.shape)//8)))
    mask = cv.threshold(contrast, 22, 255, cv.THRESH_BINARY)[1]
    if expansion:
        mask = cv.dilate(mask, np.ones((2*expansion+1,)*2, np.uint8))
    return mask


_RELAX = np.array([[0, 1, 0], [1, 1, 1], [0, 1, 0]], np.float32) / 5


def fill_box(patch, x, y, w, h):
    """Approximate a harmonic fill using only pixels outside the logo."""
    edges = (
        patch[y-1, x:x+w] if y else None,
        patch[y+h, x:x+w] if y+h < patch.shape[0] else None,
        patch[y:y+h, x-1] if x else None,
        patch[y:y+h, x+w] if x+w < patch.shape[1] else None,
    )
    if all(edge is None for edge in edges):
        return patch[y:y+h, x:x+w].copy()

    # Coarse levels carry broad gradients across the hole. Finer levels
    # diffuse boundary texture in both directions instead of extending stripes.
    levels = [(w, h)]
    while min(w, h) > 10:
        w, h = (w+1)//2, (h+1)//2
        levels.append((w, h))
    field = None
    for w, h in reversed(levels):
        grid = np.zeros((h+2, w+2), np.float32)
        inside = grid[1:-1, 1:-1]
        if field is not None:
            cv.resize(field, (w, h), dst=inside, interpolation=cv.INTER_LINEAR)

        # Reflect at the edge of the visible picture, excluding letterbox bars.
        missing = []
        borders = (grid[0, 1:-1], grid[-1, 1:-1], grid[1:-1, 0], grid[1:-1, -1])
        adjacent = (inside[0], inside[-1], inside[:, 0], inside[:, -1])
        for edge, border, inner in zip(edges, borders, adjacent):
            if edge is None:
                missing.append((border, inner))
            else:
                line = edge.astype(np.float32).reshape(1, -1)
                border[:] = cv.resize(line, (border.size, 1), interpolation=cv.INTER_AREA)[0]

        if field is None:
            # Seed across the short axis to retain large light/dark transitions
            # on wide banners. Avoid using a missing side as a black sample.
            vertical = [borders[i] for i in (0, 1) if edges[i] is not None]
            horizontal = [borders[i] for i in (2, 3) if edges[i] is not None]
            if vertical and (w >= h or not horizontal):
                across, ends = inside, vertical
            else:
                across, ends = inside.T, horizontal
            across[:] = np.linspace(ends[0], ends[-1], across.shape[0]+2)[1:-1]

        scratch = np.empty_like(grid)
        for _ in range(5):
            for border, inner in missing:
                border[:] = inner
            cv.filter2D(grid, -1, _RELAX, dst=scratch)
            inside[:] = scratch[1:-1, 1:-1]
        field = inside
    return np.rint(field).astype(np.uint8)


def repair(planes, box, region, bounds):
    x, y, w, h = box
    left, top, width, height = bounds
    margin = region["expand"]
    x0, y0 = max(left, x-margin), max(top, y-margin)
    x1, y1 = min(left+width, x+w+margin), min(top+height, y+h+margin)
    mode = region["mask"]
    mask = None
    if mode != "box":
        mask = stroke_mask(planes[0][y0:y1, x0:x1], mode, margin)
        if not cv.countNonZero(mask):
            return False
    for i, plane in enumerate(planes):
        d = 2 if i else 1
        a, b, c, e = x0//d, y0//d, (x1+d-1)//d, (y1+d-1)//d
        ax, by = max(left//d, a-6), max(top//d, b-6)
        patch = plane[by:min((top+height)//d,e+6), ax:min((left+width)//d,c+6)]
        target = plane[b:e, a:c]
        if mask is None:
            target[:] = fill_box(patch, a-ax, b-by, c-a, e-b)
        else:
            m = np.zeros_like(patch)
            m[b-by:e-by,a-ax:c-ax] = cv.resize(mask, (c-a,e-b), interpolation=cv.INTER_AREA)
            fixed = cv.inpaint(patch, m, 3, cv.INPAINT_TELEA)
            target[:] = fixed[b-by:e-by,a-ax:c-ax]
    return True


def planes(raw, width, height):
    n = width*height
    return [raw[:n].reshape(height, width), raw[n:n+n//4].reshape(height//2,width//2),
            raw[n+n//4:].reshape(height//2,width//2)]


def main():
    src, dst = sys.stdin.buffer, sys.stdout.buffer
    config = json.loads(src.readline())
    w, h, fps = config["width"], config["height"], config["fps"]
    regions, bounds = config["regions"], config["bounds"]
    stats = []
    for region in regions:
        if region["mode"] == "track":
            ref = read_frame(src, w*h)
            kind = region["mask"]
            if kind == "ai" and region.get("ink") in ("light", "dark"):
                kind = region["ink"]
            region["tracker"] = Tracker(ref.reshape(h,w), region["box"], region["confidence"], kind)
        stats.append({"frames":0, "hits":0})
    def decoded():
        frame = 0
        while True:
            raw = read_frame(src, w*h*3//2)
            if raw is None:
                break
            current = planes(raw,w,h)
            before = [p.copy() for p in current] if config["compare"] else None
            t = config["seek"] + frame/fps
            boxes = {}
            for key, (region, stat) in enumerate(zip(regions, stats)):
                if not (region["start"] <= t < region["end"]):
                    continue
                stat["frames"] += 1
                x, y, rw, rh = region["box"]
                if region["mode"] == "track":
                    result = region["tracker"].find(current[0])
                    if result is None:
                        continue
                    x, y = result
                    if (x < bounds[0] or y < bounds[1] or x+rw > bounds[0]+bounds[2]
                            or y+rh > bounds[1]+bounds[3]):
                        continue
                elif region["mode"] == "linear":
                    fraction = (t-region["start"])/(region["end"]-region["start"])
                    x = round(x+(region["to"][0]-x)*fraction)
                    y = round(y+(region["to"][1]-y)*fraction)
                boxes[key] = (x,y,rw,rh)
            yield {"raw": raw, "planes": current, "before": before, "boxes": boxes}
            frame += 1

    stream = decoded()
    if any(r["mask"] == "ai" for r in regions):
        from ai_repair import Painter, restore
        stream = restore(stream, regions, bounds, Painter())
    frame = 0
    for item in stream:
        current, before = item["planes"], item["before"]
        for key, box in item["boxes"].items():
            region = regions[key]
            if region["mask"] == "ai":
                applied = key in item["predictions"]
            else:
                applied = repair(current, box, region, bounds)
            if applied:
                stats[key]["hits"] += 1
        if before:
            for a,b in zip(before,current):
                dst.write(np.hstack((a,b)).tobytes())
        else:
            dst.write(item["raw"])
        frame += 1
    if not frame:
        raise ValueError("empty stream")
    print(json.dumps(stats),file=sys.stderr)


if __name__ == "__main__":
    main()
