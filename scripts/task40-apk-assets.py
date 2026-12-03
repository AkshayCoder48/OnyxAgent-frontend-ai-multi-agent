#!/usr/bin/env python3
"""Task 40 — APK shell asset setup.

1. Copies the adaptive-icon layer PNGs (the retired Expo port's source art)
   into the shell's mipmap-xxxhdpi.
2. Composites a legacy (pre-adaptive fallback, and for launchers that read
   the raster icon directly) launcher PNG per density from background +
   foreground.
3. Generates the fresh PREVIEW signing keystore (onyx-preview.jks, alias
   `onyx`, password from android-signing/keystore-password.txt) — the
   original key was lost to a sandbox recycle, so Task 40's APKs start a
   new signature chain (documented in android-signing/README.md).
"""
import pathlib
import shutil
import subprocess

APK = pathlib.Path("apk")
RES = APK / "app/src/main/res"
SRC = pathlib.Path("/home/z/my-project/onyxagent-expo/assets/images")
SIGNING = APK / "android-signing"

# ── 1. adaptive layers ────────────────────────────────────────────────
layers = {
    "android-icon-background.png": "ic_launcher_background.png",
    "android-icon-foreground.png": "ic_launcher_foreground.png",
    "android-icon-monochrome.png": "ic_launcher_monochrome.png",
}
dst = RES / "mipmap-xxxhdpi"
dst.mkdir(parents=True, exist_ok=True)
for src_name, dst_name in layers.items():
    src = SRC / src_name
    assert src.exists(), f"missing source icon: {src}"
    shutil.copyfile(src, dst / dst_name)
    print(f"  layer: {dst_name} ({(dst / dst_name).stat().st_size} bytes)")

# ── 2. legacy rasters (bg + fg composite, centered) ───────────────────
from PIL import Image

LEGACY = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}
bg = Image.open(SRC / "android-icon-background.png").convert("RGBA")
fg = Image.open(SRC / "android-icon-foreground.png").convert("RGBA")
assert bg.size == fg.size == (512, 512), (bg.size, fg.size)
legacy = bg.copy()
legacy.alpha_composite(fg)

# legacy round icon: circle-cropped
import math
mask = Image.new("L", (512, 512), 0)
px = mask.load()
cx = cy = 255.5
for y in range(512):
    for x in range(512):
        if math.hypot(x - cx, y - cy) <= 254:
            px[x, y] = 255
# a coarse circle mask via ellipse is cleaner than per-pixel:
from PIL import ImageDraw
mask = Image.new("L", (512, 512), 0)
ImageDraw.Draw(mask).ellipse((2, 2, 509, 509), fill=255)
legacy_round = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
legacy_round.paste(legacy, (0, 0), mask)

for density, size in LEGACY.items():
    d = RES / f"mipmap-{density}"
    d.mkdir(parents=True, exist_ok=True)
    legacy.resize((size, size), Image.LANCZOS).save(d / "ic_launcher.png")
    legacy_round.resize((size, size), Image.LANCZOS).save(d / "ic_launcher_round.png")
    print(f"  legacy {density}: {size}px ok")

# ── 3. fresh preview keystore ─────────────────────────────────────────
SIGNING.mkdir(parents=True, exist_ok=True)
pw = (pathlib.Path("/home/z/my-project/onyxagent-expo/android-signing/keystore-password.txt")
      .read_text().strip())
ks = SIGNING / "onyx-preview.jks"
if ks.exists():
    ks.unlink()
cmd = [
    "keytool", "-genkeypair", "-keystore", str(ks),
    "-storetype", "PKCS12", "-alias", "onyx",
    "-storepass", pw, "-keypass", pw,
    "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000",
    "-dname", "CN=Onyx Agent Preview, OU=OnyxAgent, O=OnyxAgent, C=IN",
]
subprocess.run(cmd, check=True, capture_output=True)
print(f"  keystore: {ks.name} regenerated ({ks.stat().st_size} bytes, alias onyx)")
# quick self-check: list it back
out = subprocess.run(
    ["keytool", "-list", "-keystore", str(ks), "-storepass", pw],
    check=True, capture_output=True, text=True).stdout
assert "onyx" in out and "PrivateKeyEntry" in out, out
print("  keystore: verified (alias onyx, PrivateKeyEntry)")

# keystore.properties (read by app/build.gradle's signingConfig)
(SIGNING / "keystore.properties").write_text(
    "storeFile=onyx-preview.jks\n"
    "storePassword=%s\n"
    "keyAlias=onyx\n"
    "keyPassword=%s\n" % (pw, pw)
)
print("  keystore.properties written")
print("SETUP COMPLETE")
