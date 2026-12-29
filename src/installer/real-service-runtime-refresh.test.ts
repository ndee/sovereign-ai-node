import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FilesystemBotCatalog } from "../bots/catalog.js";
import type { SovereignPaths } from "../config/paths.js";
import { createLogger } from "../logging/logger.js";
import {
  type OpenClawBootstrapper,
  type OpenClawLockedRuntimeRefresh,
  resolveOpenClawRuntimeDir,
  resolveOpenClawRuntimePackageRoot,
  ShellOpenClawBootstrapper,
  SOVEREIGN_PINNED_OPENCLAW_VERSION,
} from "../openclaw/bootstrap.js";
import type { ExecInput, ExecResult } from "../system/exec.js";
import type { ImapTester } from "../system/imap.js";
import type { BundledMatrixProvisioner } from "../system/matrix.js";
import type { HostPreflightChecker } from "../system/preflight.js";
import type { GatewayReadinessOutcome } from "./gateway-readiness.js";
import { RealInstallerService } from "./real-service.js";
import type { RuntimeConfig } from "./real-service-shared.js";

// The fake package below is not the one the shipped patches were made for.
vi.mock("../openclaw/runtime-patches.js", async (importActual) => ({
  ...(await importActual<typeof import("../openclaw/runtime-patches.js")>()),
  OPENCLAW_RUNTIME_PATCHES: [],
}));

type Internals = {
  writeOpenClawRuntimeArtifacts(config: RuntimeConfig): Promise<void>;
  setManagedOpenClawEnv(config: RuntimeConfig): void;
  refreshGatewayAfterRuntimeConfig(
    config: RuntimeConfig,
    options?: { preferInstalledSystemUnit?: boolean },
  ): Promise<GatewayReadinessOutcome>;
  clearOpenClawRuntimeCaches(): Promise<void>;
};

const readyOutcome = (
  overrides: Partial<GatewayReadinessOutcome> = {},
): GatewayReadinessOutcome => ({
  unitStarted: true,
  ready: true,
  waitedMs: 4_321,
  deadlineMs: 300_000,
  unit: "sovereign-openclaw-gateway.service",
  ...overrides,
});

describe("reconcileAgentWorkspaces runtime refresh", () => {
  let tempRoot: string;
  let paths: SovereignPaths;
  let catalogDir: string;
  let execCalls: ExecInput[];

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "runtime-refresh-test-"));
    paths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    catalogDir = join(tempRoot, "bots-catalog");
    execCalls = [];
    await mkdir(join(catalogDir, "bots"), { recursive: true });
    await mkdir(join(tempRoot, "etc"), { recursive: true });
    await writeFile(
      paths.configPath,
      `${JSON.stringify(
        {
          matrix: {
            publicBaseUrl: "http://matrix.example.org",
            adminBaseUrl: "http://127.0.0.1:8008",
            operator: { userId: "@operator:matrix.example.org" },
            bot: {
              localpart: "sovereign-bot",
              userId: "@sovereign-bot:matrix.example.org",
              accessTokenSecretRef: "file:/tmp/token",
            },
            alertRoom: { roomId: "!alerts:matrix.example.org" },
          },
          openclawProfile: { agents: [] },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tempRoot, { recursive: true, force: true });
  });

  const makeService = (
    respond: (serialized: string) => Partial<ExecResult> | "throw" = () => ({}),
    bootstrapper?: OpenClawBootstrapper,
  ) => {
    const order: string[] = [];
    const refreshLock = vi.fn(async (): Promise<OpenClawLockedRuntimeRefresh> => {
      order.push("lock");
      return { outcome: "current", version: "2026.8.35" };
    });
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper:
        bootstrapper ?? ({ refreshLockedRuntime: refreshLock } as unknown as OpenClawBootstrapper),
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      preflightChecker: {} as unknown as HostPreflightChecker,
      imapTester: {} as unknown as ImapTester,
      matrixProvisioner: {} as unknown as BundledMatrixProvisioner,
      botCatalog: new FilesystemBotCatalog(catalogDir),
      execRunner: {
        run: async (call: ExecInput): Promise<ExecResult> => {
          execCalls.push(call);
          const serialized = [call.command, ...(call.args ?? [])].join(" ");
          const response = respond(serialized);
          if (response === "throw") {
            throw new Error(`spawn ${call.command} ENOENT`);
          }
          return { command: serialized, exitCode: 0, stdout: "", stderr: "", ...response };
        },
      },
    });
    const internals = service as unknown as Internals;
    const write = vi
      .spyOn(internals, "writeOpenClawRuntimeArtifacts")
      .mockImplementation(async () => {
        order.push("render");
      });
    const env = vi.spyOn(internals, "setManagedOpenClawEnv").mockImplementation(() => {
      order.push("env");
    });
    const refresh = vi
      .spyOn(internals, "refreshGatewayAfterRuntimeConfig")
      .mockImplementation(async () => {
        order.push("gateway");
        return readyOutcome();
      });
    const clearCaches = vi
      .spyOn(internals, "clearOpenClawRuntimeCaches")
      .mockImplementation(async () => {
        order.push("clear-caches");
      });
    return { service, order, write, env, refresh, refreshLock, clearCaches };
  };

  const invocationIdShow = (serialized: string): Partial<ExecResult> | undefined =>
    serialized === "systemctl show -p InvocationID --value sovereign-openclaw-gateway.service"
      ? { stdout: "4b6f1e0c2a9d4f1b8e3c7a5d6f0e1b2c\n" }
      : undefined;

  it("does not touch the OpenClaw runtime without the flag", async () => {
    const { service, write, env, refresh, refreshLock } = makeService();

    const result = await service.reconcileAgentWorkspaces();

    expect(refreshLock).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(env).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(result).toEqual({
      reconciled: [],
      systemdUnits: { applied: [] },
      templateTransitions: [],
      releaseAuthorization: null,
    });
  });

  it("does not touch the OpenClaw runtime when the flag is false", async () => {
    const { service, write, refresh } = makeService();

    const result = await service.reconcileAgentWorkspaces({ refreshRuntime: false });

    expect(write).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty("runtimeRefresh");
  });

  it("checks the runtime lock, renders, sets the env and restarts the gateway in that order", async () => {
    const { service, order, write, refresh, clearCaches } = makeService(
      (serialized) => invocationIdShow(serialized) ?? {},
    );

    const result = await service.reconcileAgentWorkspaces({ refreshRuntime: true });

    expect(order).toEqual(["lock", "render", "env", "gateway"]);
    expect(clearCaches).not.toHaveBeenCalled();
    expect(write.mock.calls[0]?.[0]).toMatchObject({ openclawProfile: { agents: [] } });
    expect(refresh).toHaveBeenCalledWith(expect.anything(), { preferInstalledSystemUnit: true });
    expect(result.runtimeRefresh).toEqual({
      rendered: true,
      restarted: true,
      ready: true,
      waitedMs: 4_321,
      invocationId: "4b6f1e0c2a9d4f1b8e3c7a5d6f0e1b2c",
      runtimeLock: "current",
    });
  });

  it("reinstalls a runtime whose lock changed, clears its caches, then restarts once", async () => {
    const { service, order, refresh, refreshLock } = makeService();
    refreshLock.mockImplementation(async () => {
      order.push("lock");
      return { outcome: "reinstalled", version: "2026.8.35" };
    });

    const result = await service.reconcileAgentWorkspaces({ refreshRuntime: true });

    expect(order).toEqual(["lock", "clear-caches", "render", "env", "gateway"]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(result.runtimeRefresh).toMatchObject({ ready: true, runtimeLock: "reinstalled" });
  });

  it.each([
    ["held", { outcome: "held", version: "2026.3.13" }],
    ["absent", { outcome: "absent", version: null }],
  ] as const)("reports a %s runtime and restarts as before", async (outcome, refreshed) => {
    const { service, order, refreshLock, clearCaches } = makeService();
    refreshLock.mockImplementation(async () => {
      order.push("lock");
      return refreshed;
    });

    const result = await service.reconcileAgentWorkspaces({ refreshRuntime: true });

    expect(order).toEqual(["lock", "render", "env", "gateway"]);
    expect(clearCaches).not.toHaveBeenCalled();
    expect(result.runtimeRefresh).toMatchObject({ ready: true, runtimeLock: outcome });
  });

  it("fails before the render and never restarts the gateway when the reinstall fails", async () => {
    const { service, write, refresh, clearCaches, refreshLock } = makeService();
    refreshLock.mockRejectedValue({
      code: "OPENCLAW_INSTALL_FAILED",
      message: "OpenClaw locked runtime install (npm ci) exited with a non-zero status",
      retryable: true,
    });

    await expect(service.reconcileAgentWorkspaces({ refreshRuntime: true })).rejects.toMatchObject({
      code: "GATEWAY_REFRESH_FAILED",
      message: expect.stringContaining("Runtime refresh step openclaw-runtime-lock failed"),
      details: {
        step: "openclaw-runtime-lock",
        cause: { code: "OPENCLAW_INSTALL_FAILED" },
      },
    });
    expect(clearCaches).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("reads the invocation id of a user-level gateway unit from the user manager", async () => {
    const { service, refresh } = makeService((serialized) =>
      serialized === "systemctl --user show -p InvocationID --value openclaw-gateway.service"
        ? { stdout: "user-invocation\n" }
        : {},
    );
    refresh.mockResolvedValue(readyOutcome({ unit: "openclaw-gateway.service" }));

    const result = await service.reconcileAgentWorkspaces({ refreshRuntime: true });

    expect(result.runtimeRefresh?.invocationId).toBe("user-invocation");
  });

  it.each([
    ["the gateway reports no unit", undefined, () => ({})],
    ["systemctl cannot be run", "sovereign-openclaw-gateway.service", () => "throw" as const],
    ["systemctl show fails", "sovereign-openclaw-gateway.service", () => ({ exitCode: 1 })],
    [
      "the unit has no invocation id",
      "sovereign-openclaw-gateway.service",
      () => ({ stdout: "\n" }),
    ],
  ])("reports a null invocation id when %s", async (_label, unit, respond) => {
    const { service, refresh } = makeService(respond);
    const { unit: _systemUnit, ...withoutUnit } = readyOutcome();
    refresh.mockResolvedValue(unit === undefined ? withoutUnit : readyOutcome({ unit }));

    const result = await service.reconcileAgentWorkspaces({ refreshRuntime: true });

    expect(result.runtimeRefresh).toMatchObject({ ready: true, invocationId: null });
  });

  it("fails with GATEWAY_REFRESH_FAILED when the gateway does not become ready", async () => {
    const { service, refresh } = makeService();
    refresh.mockResolvedValue(
      readyOutcome({ ready: false, waitedMs: 300_000, lastProbe: "ECONNREFUSED" }),
    );

    await expect(service.reconcileAgentWorkspaces({ refreshRuntime: true })).rejects.toMatchObject({
      code: "GATEWAY_REFRESH_FAILED",
      retryable: true,
      message: expect.stringContaining("not listening after 300 s"),
      details: {
        step: "openclaw-runtime",
        gateway: { unitStarted: true, ready: false, waitedMs: 300_000 },
      },
    });
  });

  it("fails with GATEWAY_REFRESH_FAILED when the gateway restart throws", async () => {
    const { service, refresh } = makeService();
    refresh.mockRejectedValue({
      code: "OPENCLAW_GATEWAY_RESTART_FAILED",
      message: "OpenClaw gateway unit failed to start",
      retryable: true,
    });

    await expect(service.reconcileAgentWorkspaces({ refreshRuntime: true })).rejects.toMatchObject({
      code: "GATEWAY_REFRESH_FAILED",
      message: expect.stringContaining("OpenClaw gateway unit failed to start"),
      details: {
        step: "openclaw-runtime",
        cause: { code: "OPENCLAW_GATEWAY_RESTART_FAILED" },
      },
    });
  });

  it("fails with GATEWAY_REFRESH_FAILED and never restarts when the render throws", async () => {
    const { service, write, refresh } = makeService();
    write.mockRejectedValue(new Error("EACCES: openclaw.json5"));

    await expect(service.reconcileAgentWorkspaces({ refreshRuntime: true })).rejects.toMatchObject({
      code: "GATEWAY_REFRESH_FAILED",
      message: expect.stringContaining("EACCES: openclaw.json5"),
      details: { step: "openclaw-runtime", cause: { message: "EACCES: openclaw.json5" } },
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("reports nothing to refresh on a host without a core config", async () => {
    await rm(paths.configPath);
    const { service, write, refresh, refreshLock } = makeService();

    const result = await service.reconcileAgentWorkspaces({ refreshRuntime: true });

    expect(result.runtimeRefresh).toBeNull();
    expect(refreshLock).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("keeps the no-config result unchanged without the flag", async () => {
    await rm(paths.configPath);
    const { service } = makeService();

    expect(await service.reconcileAgentWorkspaces()).not.toHaveProperty("runtimeRefresh");
  });
  // The update path in miniature: a host runs the pinned OpenClaw from an
  // earlier lock, and the reconcile of a release whose lock moved must replace
  // the runtime with the real bootstrapper, then leave it alone on a rerun.
  it("reinstalls an installed runtime from a changed lock through the real bootstrapper, once", async () => {
    const serviceHome = join(tempRoot, "service-home");
    const runtimeDir = resolveOpenClawRuntimeDir(join(serviceHome, ".npm-global"));
    const lockPath = join(runtimeDir, "package-lock.json");
    const npmCi: string[] = [];
    const bootstrapper = new ShellOpenClawBootstrapper(
      {
        run: async (call: ExecInput): Promise<ExecResult> => {
          const serialized = [call.command, ...(call.args ?? [])].join(" ");
          if (call.command === "npm" && call.args?.[0] === "ci") {
            const packageRoot = resolveOpenClawRuntimePackageRoot(String(call.options?.cwd));
            npmCi.push(serialized);
            await mkdir(packageRoot, { recursive: true });
            await writeFile(
              join(packageRoot, "package.json"),
              JSON.stringify({
                name: "openclaw",
                version: SOVEREIGN_PINNED_OPENCLAW_VERSION,
                bin: { openclaw: "openclaw.mjs" },
              }),
              "utf8",
            );
            await writeFile(join(packageRoot, "openclaw.mjs"), "#!/usr/bin/env node\n", "utf8");
          }
          const stdout =
            call.command === "openclaw" ? `OpenClaw ${SOVEREIGN_PINNED_OPENCLAW_VERSION}` : "";
          return { command: serialized, exitCode: 0, stdout, stderr: "" };
        },
      },
      createLogger(),
      serviceHome,
    );
    const originalGetuid = process.getuid;
    Object.defineProperty(process, "getuid", { value: () => 1001, configurable: true });
    try {
      await bootstrapper.ensureInstalled({ version: SOVEREIGN_PINNED_OPENCLAW_VERSION });
      const shipped = await readFile(lockPath, "utf8");
      const earlier = JSON.parse(shipped);
      earlier.packages["node_modules/openclaw/node_modules/ws"].version = "8.21.3";
      await writeFile(lockPath, `${JSON.stringify(earlier, null, 2)}\n`, "utf8");
      const { service, refresh, clearCaches } = makeService(() => ({}), bootstrapper);

      const updated = await service.reconcileAgentWorkspaces({ refreshRuntime: true });

      expect(updated.runtimeRefresh).toMatchObject({ ready: true, runtimeLock: "reinstalled" });
      expect(await readFile(lockPath, "utf8")).toBe(shipped);
      expect(npmCi).toHaveLength(2);
      expect(clearCaches).toHaveBeenCalledTimes(1);

      const rerun = await service.reconcileAgentWorkspaces({ refreshRuntime: true });

      expect(rerun.runtimeRefresh).toMatchObject({ ready: true, runtimeLock: "current" });
      expect(npmCi).toHaveLength(2);
      expect(clearCaches).toHaveBeenCalledTimes(1);
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      Object.defineProperty(process, "getuid", { value: originalGetuid, configurable: true });
    }
  });
});
