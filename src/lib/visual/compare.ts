/**
 * VISUAL COMPARISON ENGINE (PRD §2.2 step 12 + §2.3) — a REAL, documented
 * pixel-diff method. No invented accuracy percentages: every number comes
 * from the computed diff (changed-pixel share, region count, bounding
 * boxes, mean channel delta).
 *
 * Method (fixed, documented, deterministic):
 *   1. Load reference + actual; resize the ACTUAL to the reference's
 *      dimensions (reported when it happens — a size mismatch is itself
 *      a finding).
 *   2. Per-pixel channel delta; a pixel is "changed" when max channel
 *      delta exceeds the threshold (default 32/255).
 *   3. Grid clustering: 16×16 cells; cells with >5% changed pixels are
 *      clustered with BFS into regions; regions are reported as bounding
 *      boxes sorted by area (visual-impact ranking input).
 */

export interface DiffRegion {
  x: number; // px, on reference dimensions
  y: number;
  width: number;
  height: number;
  changedShare: number; // within the region, 0..1
}

export interface VisualDiffReport {
  reference: { path: string; width: number; height: number };
  actual: { path: string; width: number; height: number };
  resized: boolean;
  threshold: number;
  changedPixelShare: number; // 0..1 across the whole frame
  meanChannelDelta: number; // 0..255
  regions: DiffRegion[];
  regionCount: number;
  /** Same-dimension check — a dimension mismatch is always reported. */
  dimensionMismatch: boolean;
  method: string;
}

export function buildCompareScript(
  referencePath: string,
  actualPath: string,
  opts: { threshold?: number } = {},
): string {
  const threshold = opts.threshold ?? 32;
  const ref = JSON.stringify(referencePath);
  const act = JSON.stringify(actualPath);
  return `import json, sys
try:
    from PIL import Image
    import numpy as np
except ImportError:
    import subprocess
    subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "pillow", "numpy"], check=False)
    from PIL import Image
    import numpy as np

REF, ACT = ${ref}, ${act}
TH = ${threshold}
ref = Image.open(REF).convert("RGB")
act = Image.open(ACT).convert("RGB")
rw, rh = ref.size
aw, ah = act.size
resized = (aw, ah) != (rw, rh)
if resized:
    act = act.resize((rw, rh))
ra = np.asarray(ref, dtype=np.int16)
aa = np.asarray(act, dtype=np.int16)
delta = np.abs(ra - aa)
changed = (delta.max(axis=2) > TH)
changed_share = float(changed.mean())
mean_delta = float(delta.mean())
# 16x16 cell clustering (BFS over cells with >5% changed pixels)
gh, gw = 16, 16
H, W = changed.shape
cell = np.zeros((gh, gw), dtype=np.float32)
for gy in range(gh):
    for gx in range(gw):
        ys, ye = int(gy*H/gh), int((gy+1)*H/gh)
        xs, xe = int(gx*W/gw), int((gx+1)*W/gw)
        cell[gy, gx] = changed[ys:ye, xs:xe].mean()
hot = cell > 0.05
seen = np.zeros_like(hot)
regions = []
for gy in range(gh):
    for gx in range(gw):
        if not hot[gy, gx] or seen[gy, gx]:
            continue
        stack = [(gy, gx)]
        seen[gy, gx] = True
        cells = []
        while stack:
            cy, cx = stack.pop()
            cells.append((cy, cx))
            for ny, nx in ((cy-1,cx),(cy+1,cx),(cy,cx-1),(cy,cx+1)):
                if 0 <= ny < gh and 0 <= nx < gw and hot[ny, nx] and not seen[ny, nx]:
                    seen[ny, nx] = True
                    stack.append((ny, nx))
        y0 = min(c[0] for c in cells) / gh; y1 = (max(c[0] for c in cells) + 1) / gh
        x0 = min(c[1] for c in cells) / gw; x1 = (max(c[1] for c in cells) + 1) / gw
        regions.append({
            "x": int(x0 * W), "y": int(y0 * H),
            "width": int((x1 - x0) * W), "height": int((y1 - y0) * H),
            "changedShare": round(float(np.mean([cell[c] for c in cells])), 4),
        })
regions.sort(key=lambda r: -(r["width"] * r["height"]))
print(json.dumps({
    "reference": {"path": REF, "width": rw, "height": rh},
    "actual": {"path": ACT, "width": aw, "height": ah},
    "resized": resized, "threshold": TH,
    "changedPixelShare": round(changed_share, 5),
    "meanChannelDelta": round(mean_delta, 3),
    "regions": regions[:20],
    "regionCount": len(regions),
    "dimensionMismatch": resized,
    "method": "pixel max-channel delta > " + str(TH) + "/255; 16x16 cell BFS clustering (>5% changed cells); regions ranked by area",
}))
`;
}

export function parseCompareResult(stdout: string): VisualDiffReport {
  const start = stdout.indexOf("{");
  if (start < 0) throw new Error("visual comparison produced no JSON output");
  const parsed = JSON.parse(stdout.slice(start)) as VisualDiffReport;
  if (typeof parsed.changedPixelShare !== "number" || !Array.isArray(parsed.regions)) {
    throw new Error("visual comparison output malformed");
  }
  return parsed;
}

/** Rank issues by visual impact (region area × changed share) — PRD §2.3. */
export function rankDiffIssues(report: VisualDiffReport): DiffRegion[] {
  return [...report.regions].sort(
    (a, b) => b.width * b.height * b.changedShare - a.width * a.height * a.changedShare,
  );
}
