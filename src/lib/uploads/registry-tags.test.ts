import { describe, expect, it } from "vitest";
import {
  buildUploadTag,
  buildUploadTags,
  parseUploadTags,
  stripUploadTags,
} from "@/lib/uploads/registry";

/**
 * Upload-tag protocol — the hidden `<user_uploaded_file …/>` tag that rides
 * on user messages. A verified sandbox mirror now adds sandbox_path so the
 * model gets the EXACT filesystem path (no rediscovery, no guessing).
 */
describe("upload tag protocol with sandbox_path", () => {
  const file = {
    id: "file_abc",
    filename: 'report "final".zip',
    mime_type: "application/zip",
    size: 2048,
  };

  it("round-trips without a sandbox path (no sandbox configured)", () => {
    const tag = buildUploadTag(file);
    expect(tag).toBe(
      '<user_uploaded_file file_id="file_abc" name="report &quot;final&quot;.zip" mime_type="application/zip" size="2048" />',
    );
    const parsed = parseUploadTags(tag);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      fileId: "file_abc",
      name: 'report "final".zip',
      mimeType: "application/zip",
      size: 2048,
    });
    expect(parsed[0]!.sandboxPath).toBeUndefined();
  });

  it("round-trips the verified sandbox path (collision-safe names included)", () => {
    const tag = buildUploadTag(file, "uploads/report (2).zip");
    expect(tag).toContain('sandbox_path="uploads/report (2).zip"');
    const parsed = parseUploadTags(tag);
    expect(parsed[0]!.sandboxPath).toBe("uploads/report (2).zip");
    expect(parsed[0]!.name).toBe('report "final".zip');
  });

  it("builds a tag block mapping each file id to its mirror path", () => {
    const block = buildUploadTags(
      [
        { id: "f1", filename: "a.txt", mime_type: "text/plain", size: 10 },
        { id: "f2", filename: "b.png", mime_type: "image/png", size: 20 },
      ],
      { f1: "uploads/a.txt", f2: null },
    );
    const parsed = parseUploadTags(block);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.sandboxPath).toBe("uploads/a.txt");
    expect(parsed[1]!.sandboxPath).toBeUndefined();
  });

  it("strips the tag from user-visible text either way", () => {
    const content = `Please analyze this.\n\n${buildUploadTag(file, "uploads/report.zip")}`;
    const stripped = stripUploadTags(content);
    expect(stripped).toBe("Please analyze this.");
  });
});
