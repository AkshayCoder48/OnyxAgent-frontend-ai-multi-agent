/**
 * VISUAL INTELLIGENCE — design reference analysis (PRD §2.1).
 *
 * Computes what CODE can compute from a reference image (dimensions,
 * palette, layout bands, region density, text-likelihood rows) inside the
 * E2B sandbox with Pillow+numpy, and returns a DESIGN SPEC SKELETON whose
 * interpretation fields the AGENT completes (observations from computation
 * stay separated from the model's assumptions — PRD §2.1 "Separate actual
 * observations from assumptions").
 *
 * The agent never turns a screenshot directly into arbitrary JSX: it gets
 * a structured specification first, then an implementation plan.
 */

export interface DesignPaletteEntry {
  hex: string;
  weight: number; // 0..1 share of the image
}

export interface LayoutBand {
  kind: "header" | "nav" | "content" | "hero" | "footer" | "unknown";
  yStart: number; // 0..1
  yEnd: number;
  edgeDensity: number; // 0..1
  note: string;
}

export interface ComputedDesignFacts {
  file: string;
  width: number;
  height: number;
  aspect: string;
  palette: DesignPaletteEntry[];
  bands: LayoutBand[];
  /** 8×8 grid of normalized edge density — component density map. */
  grid: number[][];
  /** Rows likely containing text (high-frequency small edges). */
  textRowRatio: number;
  darkTheme: boolean;
  method: string;
}

export interface DesignSpecSkeleton {
  computed: ComputedDesignFacts[];
  /** The agent completes these from its own visual reading: */
  toComplete: {
    layout_structure: string;
    spacing_system: string;
    typography: string;
    components: string[];
    navigation_patterns: string[];
    responsive_behavior: string;
    animations_interactions: string;
    design_tokens: Record<string, string>;
    implementation_plan: string[];
  };
  guidance: string;
}

/** Python (Pillow + numpy) run in the E2B sandbox. Deterministic: color
 * quantization for the palette, Sobel-edge row/column density for bands.
 * No invented numbers — every value is computed from pixels. */
export function buildDesignAnalysisScript(paths: string[]): string {
  const filesJson = JSON.stringify(paths);
  return `import json, sys
try:
    from PIL import Image, ImageFilter
    import numpy as np
except ImportError:
    import subprocess
    subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "pillow", "numpy"], check=False)
    from PIL import Image, ImageFilter
    import numpy as np

FILES = ${filesJson}
out = []

def band_kind(y0, y1, density):
    if y0 < 0.08: return "header" if density > 0.15 else "nav"
    if y1 > 0.92: return "footer"
    if y0 < 0.35 and density < 0.25: return "hero"
    return "content"

for f in FILES:
    im = Image.open(f).convert("RGB")
    w, h = im.size
    small = im.resize((min(w, 512), min(h, 512)))
    # palette: color quantization (documented method)
    q = small.quantize(colors=8, method=Image.MEDIANCUT)
    pal = q.getpalette()[:24]
    counts = sorted(q.getcolors() or [], reverse=True)
    total = sum(c for c, _ in counts) or 1
    palette = []
    for c, idx in counts[:8]:
        r, g, b = pal[idx*3:idx*3+3]
        palette.append({"hex": "#%02x%02x%02x" % (r, g, b), "weight": round(c / total, 4)})
    # edges + bands
    gray = small.convert("L").filter(ImageFilter.FIND_EDGES)
    a = np.asarray(gray, dtype=np.float32) / 255.0
    row_density = a.mean(axis=1)
    overall = float(a.mean())
    # separators: local minima under 40% of mean density
    bands = []
    start = 0
    for y in range(1, len(row_density)):
        if row_density[y] < overall * 0.4 <= row_density[y-1]:
            bands.append((start, y)); start = y
    bands.append((start, len(row_density)))
    band_out = []
    for (y0, y1) in bands:
        y0n, y1n = y0 / len(row_density), y1 / len(row_density)
        d = float(row_density[y0:y1].mean()) if y1 > y0 else 0.0
        k = band_kind(y0n, y1n, d)
        band_out.append({"kind": k, "yStart": round(y0n, 3), "yEnd": round(y1n, 3),
                         "edgeDensity": round(d, 4),
                         "note": "row-band separated by low edge density"})
    # 8x8 grid density
    gh, gw = 8, 8
    grid = []
    for gy in range(gh):
        row = []
        ys, ye = int(gy*h/gh/ (h/512) ), 0  # scale to small array
        ys2, ye2 = int(gy * a.shape[0] / gh), int((gy+1) * a.shape[0] / gh)
        for gx in range(gw):
            xs, xe = int(gx * a.shape[1] / gw), int((gx+1) * a.shape[1] / gw)
            row.append(round(float(a[ys2:ye2, xs:xe].mean()), 4))
        grid.append(row)
    # text-likelihood: rows with dense small-scale edges
    text_rows = sum(1 for v in row_density if v > overall * 1.6)
    lum = np.asarray(small.convert("L"), dtype=np.float32).mean()
    out.append({
        "file": f, "width": w, "height": h,
        "aspect": "landscape" if w > h * 1.2 else ("portrait" if h > w * 1.2 else "square"),
        "palette": palette, "bands": band_out, "grid": grid,
        "textRowRatio": round(text_rows / len(row_density), 4),
        "darkTheme": bool(lum < 110),
        "method": "Pillow MEDIANCUT color quantization (8 colors); FIND_EDGES row-density band separation; 8x8 edge-density grid; luminance mean for theme",
    })

print(json.dumps({"ok": True, "facts": out}))
`;
}

export interface DesignAnalysisOutput {
  ok: boolean;
  facts: ComputedDesignFacts[];
}

export function parseDesignAnalysis(stdout: string): DesignAnalysisOutput {
  const start = stdout.indexOf("{");
  if (start < 0) throw new Error("design analysis produced no JSON output");
  const parsed = JSON.parse(stdout.slice(start)) as DesignAnalysisOutput;
  if (!parsed.ok || !Array.isArray(parsed.facts)) throw new Error("design analysis output malformed");
  return parsed;
}

/** The skeleton the agent completes — observations (computed) vs the
 * fields the model must derive (assumptions). */
export function buildSpecSkeleton(facts: ComputedDesignFacts[]): DesignSpecSkeleton {
  return {
    computed: facts,
    toComplete: {
      layout_structure: "",
      spacing_system: "",
      typography: "",
      components: [],
      navigation_patterns: [],
      responsive_behavior: "",
      animations_interactions: "",
      design_tokens: {},
      implementation_plan: [],
    },
    guidance:
      "Fill toComplete from your own reading of the reference(s). Computed facts above are OBSERVATIONS from pixel analysis (palette, bands, grid density, theme). Everything you infer beyond them is an ASSUMPTION — mark it as such. Then produce the implementation plan BEFORE writing any code (PRD §2.1).",
  };
}
