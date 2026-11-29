#!/usr/bin/env python3
"""Task 63 part 4b — remaining test rewrites: probe test, boot.sh install
describe (patchright pin), live-panel badge mapping, self-recovery pin."""
import pathlib

def repl(path, old, new, label):
    s = pathlib.Path(path).read_text()
    if old not in s and new in s:
        print(f"  {label}: already applied"); return
    assert s.count(old) == 1, f"{label}: count {s.count(old)}"
    pathlib.Path(path).write_text(s.replace(old, new))
    print(f"  {label}: applied")

DT = "src/lib/e2b/browser-driver.test.ts"

# 1. probe test — drop the patchright import assert
repl(DT,
'''  it("runtime probe demands the pinned versions exactly", () => {
    expect(BOOT).toContain("import cloakbrowser");
    expect(BOOT).toContain("import patchright");
    // version assertions in BOTH the warm probe and the post-install probe
    const n = (BOOT.match(/cloakbrowser.__version__ == '0.6.5'/g) ?? []).length;
    expect(n).toBeGreaterThanOrEqual(2);''',
'''  it("runtime probe demands the pinned versions exactly", () => {
    expect(BOOT).toContain("import cloakbrowser");
    // Single engine (Task 63): patchright is not installed or probed.
    expect(BOOT).not.toContain("import patchright");
    // version assertions in BOTH the warm probe and the post-install probe
    const n = (BOOT.match(/cloakbrowser.__version__ == '0.6.5'/g) ?? []).length;
    expect(n).toBeGreaterThanOrEqual(2);''',
"probe test")

# 2. boot.sh install describe — patchright pin out
repl(DT,
'''describe("browser-driver boot.sh engine ladder install (keyless, Task 58)", () => {
  it("boot.sh: version-ENFORCED install + quarantine + py<3.14 (Task 60)", () => {
    expect(BOOT).toContain("cloakbrowser==0.6.5");
    expect(BOOT).toContain("patchright==1.64.4");''',
'''describe("browser-driver boot.sh engine install (cloak-only, Task 63)", () => {
  it("boot.sh: version-ENFORCED install + quarantine + py<3.14 (Task 60)", () => {
    expect(BOOT).toContain("cloakbrowser==0.6.5");
    expect(BOOT).not.toContain("patchright==1.64.4");''',
"boot.sh install describe")

# 3. live-panel badge mapping test — cloak only
s = pathlib.Path("src/components/chat/browser-live-panel.test.tsx").read_text()
print("--- live-panel test current bodies:")
import re
for m in re.finditer(r'it\("maps lightpanda[^"]*"[^{]*\{.*?\n  \}\);', s, re.S):
    print(m.group(0)[:400])
    print("~~~")
