import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * One line added to one file of the pinned OpenClaw package. Both hashes are
 * checked on every install, so a package the patch was not made for stops the
 * install instead of running without it.
 */
export type OpenClawRuntimePatch = {
  id: string;
  /** Relative to the openclaw package root. */
  file: string;
  originalSha256: string;
  patchedSha256: string;
  anchorLine: string;
  addedLine: string;
};

/**
 * OpenClaw applies `agents.defaults.models[...].params.provider` to agent
 * turns through its OpenRouter plugin's `wrapStreamFn`. `llm-task` runs on the
 * simple-completion path, for which the plugin registers no hook, so those
 * requests reached OpenRouter without the routing block. The added line
 * registers the same wrapper there. It resolves the params from the config
 * itself because that path hands the hook none.
 */
export const OPENCLAW_RUNTIME_PATCHES: readonly OpenClawRuntimePatch[] = [
  {
    id: "openrouter-routing-on-llm-task",
    file: "dist/extensions/openrouter/index.js",
    originalSha256: "ed6ec4fb81a00df86e2fbad431707b58219c7a071becc0dbed8d1137bad9a282",
    patchedSha256: "e528e6e6b0595212714d367472b6bb3762ad76481ff129376a4fdac52a84f757",
    anchorLine: "\t\t\twrapStreamFn: wrapOpenRouterProviderStream,",
    addedLine:
      "\t\t\twrapSimpleCompletionStreamFn: (ctx) => wrapOpenRouterProviderStream({ ...ctx, extraParams: resolveMergedOpenRouterPromptParams(ctx) }),",
  },
];

export const sha256Hex = (content: string | Buffer): string =>
  createHash("sha256").update(content).digest("hex");

const hashFile = async (path: string): Promise<string | null> => {
  try {
    return sha256Hex(await readFile(path));
  } catch {
    return null;
  }
};

const requireHash = async (
  patch: OpenClawRuntimePatch,
  path: string,
  expectedSha256: string,
  problem: string,
): Promise<void> => {
  const actualSha256 = await hashFile(path);
  if (actualSha256 !== expectedSha256) {
    throw {
      code: "OPENCLAW_INSTALL_FAILED",
      message: `The OpenClaw runtime patch ${patch.id} ${problem}`,
      retryable: false,
      details: { patch: patch.id, path, expectedSha256, actualSha256 },
    };
  }
};

/** Patch a freshly installed package; throws unless every file ends up exactly as expected. */
export const applyOpenClawRuntimePatches = async (
  packageRoot: string,
  patches: readonly OpenClawRuntimePatch[],
): Promise<void> => {
  for (const patch of patches) {
    const path = join(packageRoot, patch.file);
    await requireHash(
      patch,
      path,
      patch.originalSha256,
      `does not apply: ${patch.file} is not the expected original file`,
    );
    const lines = (await readFile(path, "utf8")).split("\n");
    await writeFile(
      path,
      lines
        .flatMap((line) => (line === patch.anchorLine ? [line, patch.addedLine] : [line]))
        .join("\n"),
      "utf8",
    );
    await requireHash(
      patch,
      path,
      patch.patchedSha256,
      `did not produce the expected ${patch.file}`,
    );
  }
};

export const areOpenClawRuntimePatchesApplied = async (
  packageRoot: string,
  patches: readonly OpenClawRuntimePatch[],
): Promise<boolean> => {
  for (const patch of patches) {
    if ((await hashFile(join(packageRoot, patch.file))) !== patch.patchedSha256) {
      return false;
    }
  }
  return true;
};
