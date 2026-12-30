import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { SOVEREIGN_PINNED_OPENCLAW_VERSION } from "./bootstrap.js";
import {
  applyOpenClawRuntimePatches,
  areOpenClawRuntimePatchesApplied,
  OPENCLAW_RUNTIME_PATCHES,
  type OpenClawRuntimePatch,
  sha256Hex,
} from "./runtime-patches.js";

const ORIGINAL = "hooks({\n\tchat: route,\n\tlast: true\n});\n";
const PATCHED = "hooks({\n\tchat: route,\n\treview: route,\n\tlast: true\n});\n";
const PATCH: OpenClawRuntimePatch = {
  id: "review-route",
  file: "dist/plugin/index.js",
  originalSha256: sha256Hex(ORIGINAL),
  patchedSha256: sha256Hex(PATCHED),
  anchorLine: "\tchat: route,",
  addedLine: "\treview: route,",
};

const packageWith = async (content: string | null): Promise<{ root: string; path: string }> => {
  const root = await mkdtemp(join(tmpdir(), "openclaw-patches-"));
  const path = join(root, PATCH.file);
  if (content !== null) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
  }
  return { root, path };
};

describe("applyOpenClawRuntimePatches", () => {
  it("adds the line after its anchor and keeps the file mode", async () => {
    const { root, path } = await packageWith(ORIGINAL);
    await chmod(path, 0o640);

    await applyOpenClawRuntimePatches(root, [PATCH]);

    expect(await readFile(path, "utf8")).toBe(PATCHED);
    expect((await stat(path)).mode & 0o777).toBe(0o640);
    expect(await areOpenClawRuntimePatchesApplied(root, [PATCH])).toBe(true);
  });

  it("refuses a file whose hash is not the expected original and leaves it alone", async () => {
    const changed = `${ORIGINAL}// upstream change\n`;
    const { root, path } = await packageWith(changed);

    await expect(applyOpenClawRuntimePatches(root, [PATCH])).rejects.toEqual({
      code: "OPENCLAW_INSTALL_FAILED",
      message:
        "The OpenClaw runtime patch review-route does not apply: dist/plugin/index.js is not the expected original file",
      retryable: false,
      details: {
        patch: "review-route",
        path,
        expectedSha256: PATCH.originalSha256,
        actualSha256: sha256Hex(changed),
      },
    });
    expect(await readFile(path, "utf8")).toBe(changed);
  });

  it("refuses a runtime that lacks the file", async () => {
    const { root, path } = await packageWith(null);

    await expect(applyOpenClawRuntimePatches(root, [PATCH])).rejects.toMatchObject({
      code: "OPENCLAW_INSTALL_FAILED",
      retryable: false,
      details: { patch: "review-route", path, actualSha256: null },
    });
  });

  it("refuses a result whose hash is not the expected one", async () => {
    const { root, path } = await packageWith(ORIGINAL);
    const misplaced = { ...PATCH, anchorLine: "\tnot there," };

    await expect(applyOpenClawRuntimePatches(root, [misplaced])).rejects.toEqual({
      code: "OPENCLAW_INSTALL_FAILED",
      message:
        "The OpenClaw runtime patch review-route did not produce the expected dist/plugin/index.js",
      retryable: false,
      details: {
        patch: "review-route",
        path,
        expectedSha256: PATCH.patchedSha256,
        actualSha256: PATCH.originalSha256,
      },
    });
  });
});

describe("areOpenClawRuntimePatchesApplied", () => {
  it.each([
    ["the packaged file", ORIGINAL],
    ["a file edited after the patch", `${PATCHED}// edit\n`],
    ["a missing file", null],
  ])("is false for %s", async (_label, content) => {
    const { root } = await packageWith(content);
    expect(await areOpenClawRuntimePatchesApplied(root, [PATCH])).toBe(false);
  });
});

describe("the shipped OpenClaw runtime patches", () => {
  // Every hash belongs to one OpenClaw release: a new pin needs the patch
  // checked again, or dropped when OpenClaw no longer needs it.
  it("were made for the pinned OpenClaw version", () => {
    expect(SOVEREIGN_PINNED_OPENCLAW_VERSION).toBe("2026.8.35");
    expect(OPENCLAW_RUNTIME_PATCHES).toEqual([
      {
        id: "openrouter-routing-on-llm-task",
        file: "dist/extensions/openrouter/index.js",
        originalSha256: "ed6ec4fb81a00df86e2fbad431707b58219c7a071becc0dbed8d1137bad9a282",
        patchedSha256: "e528e6e6b0595212714d367472b6bb3762ad76481ff129376a4fdac52a84f757",
        anchorLine: "\t\t\twrapStreamFn: wrapOpenRouterProviderStream,",
        addedLine:
          "\t\t\twrapSimpleCompletionStreamFn: (ctx) => wrapOpenRouterProviderStream({ ...ctx, extraParams: resolveMergedOpenRouterPromptParams(ctx) }),",
      },
    ]);
  });
});
