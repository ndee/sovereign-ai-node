import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer as createTlsServer } from "node:tls";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { LoadedBotPackage } from "../bots/catalog.js";
import type { SovereignPaths } from "../config/paths.js";
import type {
  InstallJobStatusResponse,
  InstallRequest,
  ReconfigureOpenrouterRequest,
} from "../contracts/index.js";
import { createLogger } from "../logging/logger.js";
import type {
  OpenClawBootstrapper,
  OpenClawInstallInfo,
  OpenClawInstallOptions,
} from "../openclaw/bootstrap.js";
import { SOVEREIGN_PINNED_OPENCLAW_VERSION } from "../openclaw/bootstrap.js";
import { type ExecPinningEnvironment, planExecWrapper } from "../openclaw/exec-pinning.js";
import type { ExecInput, ExecResult } from "../system/exec.js";
import type { ImapTester } from "../system/imap.js";
import type { BundledMatrixProvisioner, BundledMatrixProvisionResult } from "../system/matrix.js";
import type { OpenrouterServabilityChecker } from "../system/openrouter-servability.js";
import type { HostPreflightChecker } from "../system/preflight.js";
import {
  RECLAIM_OWNERSHIP_HELPER_PATH,
  SYSTEMD_UNIT_HELPER_PATH,
} from "../system/privileged-helpers.js";
import { RealInstallerService } from "./real-service.js";
import type { RelayEnrollmentData } from "./real-service-relay-enrollment.js";
import type { RuntimeConfig } from "./real-service-shared.js";
import type { InstallerService } from "./service.js";

// The gateway unit takes the host's system node; these tests are about other
// behaviour and must not depend on whether the test host has one.
vi.mock("../system/service-node.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../system/service-node.js")>()),
  resolveServiceNode: async () => ({ ok: true, path: "/usr/bin/node" }),
}));

// Any HTTP response from the gateway's loopback port means it is listening.
const gatewayListeningFetch = async (): Promise<Response> => new Response("", { status: 200 });

const waitForJob = async (
  service: InstallerService,
  jobId: string,
): Promise<InstallJobStatusResponse> => {
  for (let i = 0; i < 200; i++) {
    const result = await service.getInstallJob(jobId);
    if (result.job.state !== "pending" && result.job.state !== "running") {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Job ${jobId} did not reach a terminal state within 2s`);
};

const priorBotRepoDir = process.env.SOVEREIGN_BOTS_REPO_DIR;
const priorBotRepoUrl = process.env.SOVEREIGN_BOTS_REPO_URL;
const priorBotRepoRef = process.env.SOVEREIGN_BOTS_REPO_REF;

let testBotRepoDir = "";

const managedAgentAccessTokenDir = (paths: SovereignPaths): string =>
  join(dirname(paths.configPath), "matrix-agent-access-tokens");

const managedAgentAccessTokenPath = (paths: SovereignPaths, agentId: string): string =>
  join(managedAgentAccessTokenDir(paths), `matrix-agent-${agentId}-access-token`);

const buildInstallRequest = (): InstallRequest => ({
  mode: "bundled_matrix",
  openclaw: {
    manageInstallation: true,
    installMethod: "install_sh",
    version: "pinned-by-sovereign",
    skipIfCompatibleInstalled: true,
    forceReinstall: false,
    runOnboard: false,
  },
  openrouter: {
    model: "qwen/qwen-2.5-7b-instruct",
    apiKey: "sk-or-test",
  },
  imap: {
    host: "imap.example.org",
    port: 993,
    tls: true,
    username: "operator@example.org",
    secretRef: "file:/tmp/imap-secret",
    mailbox: "INBOX",
  },
  matrix: {
    homeserverDomain: "matrix.example.org",
    publicBaseUrl: "https://matrix.example.org",
    federationEnabled: false,
    tlsMode: "local-dev",
    alertRoomName: "Sovereign Alerts",
  },
  operator: {
    username: "operator",
  },
  bots: {
    config: {
      "mail-sentinel": {
        pollInterval: "30m",
        lookbackWindow: "1h",
        e2eeAlertRoom: false,
      },
    },
    instances: [],
  },
  advanced: {
    nonInteractive: true,
  },
});

const maybeHandleInstalledLobsterExec = (input: {
  command: string;
  args?: string[];
}): ExecResult | null => {
  const serialized = [input.command, ...(input.args ?? [])].join(" ");
  // The probe runs the lobster binary by its absolute path
  // (<serviceHome>/.npm-global/bin/lobster) so it does not depend on PATH.
  // Match by basename + args rather than a fixed string.
  const argsJoined = (input.args ?? []).join(" ");
  const isLobsterProbe =
    (input.command === "lobster" || input.command.endsWith("/bin/lobster")) &&
    argsJoined === "commands.list | json";
  if (isLobsterProbe) {
    return {
      command: serialized,
      exitCode: 0,
      stdout: JSON.stringify(["commands.list", "clawd.invoke", "llm_task.invoke"]),
      stderr: "",
    };
  }
  if (serialized === "npm list -g @clawdbot/lobster --json --depth=0") {
    return {
      command: serialized,
      exitCode: 0,
      stdout: JSON.stringify({
        dependencies: {
          "@clawdbot/lobster": {
            version: "2026.1.24",
          },
        },
      }),
      stderr: "",
    };
  }
  if (serialized === "npm install -g @clawdbot/lobster@2026.1.24") {
    return {
      command: serialized,
      exitCode: 0,
      stdout: "installed lobster",
      stderr: "",
    };
  }
  return null;
};

const createTestExecPinning = (
  wrapperRoot: string,
  overrides: Partial<ExecPinningEnvironment> = {},
): ExecPinningEnvironment => ({
  wrapperRoot,
  runningAsRoot: () => true,
  resolveServiceUser: async () => ({ uid: 4242, gids: [4242] }),
  isPathWritable: async () => false,
  chownToRoot: async () => {},
  ...overrides,
});

const handleExecApprovalsExec = (
  serialized: string,
  approvals: Record<string, string[]> = {},
): ExecResult | null => {
  if (serialized === "openclaw approvals get --json") {
    return {
      command: serialized,
      exitCode: 0,
      stdout: JSON.stringify({
        path: "/openclaw-home/.openclaw/exec-approvals.json",
        file: {
          version: 1,
          agents: Object.fromEntries(
            Object.entries(approvals).map(([agent, patterns]) => [
              agent,
              { allowlist: patterns.map((pattern) => ({ pattern })) },
            ]),
          ),
        },
      }),
      stderr: "",
    };
  }
  if (serialized.startsWith("openclaw approvals allowlist ")) {
    return { command: serialized, exitCode: 0, stdout: "ok", stderr: "" };
  }
  return null;
};

const TYPED_SENTINEL_SCRIPT = "#!/usr/bin/env node\nconsole.log(JSON.stringify({ ok: true }));\n";

const TYPED_SENTINEL_TOOL = {
  name: "typed_sentinel",
  description: "Typed fixture commands.",
  script: "workspace/bin/dist/typed-sentinel.js",
  operations: [
    {
      name: "status",
      description: "Status",
      effect: "read",
      argv: ["status", "--instance", "<tool-instance-id>", "--json"],
    },
    {
      name: "version",
      description: "Version",
      effect: "read",
      argv: ["version", "--json"],
      slashCommand: "version",
    },
    {
      name: "feedback",
      description: "Feedback",
      effect: "change",
      argv: ["feedback", "--instance", "<tool-instance-id>", "--json"],
      params: {
        action: {
          type: "string",
          description: "Action",
          enum: ["important", "not-important"],
          argv: ["--action", "{value}"],
        },
      },
      required: ["action"],
      confirm: { param: "action", values: ["not-important"] },
    },
  ],
};

const writeBotRepoFixture = async (rootDir: string): Promise<void> => {
  const writeBotPackage = async (input: {
    id: string;
    displayName: string;
    description: string;
    defaultInstall: boolean;
    helloMessage?: string;
    matrixMode: "dedicated-account" | "service-account";
    matrixRouting?: {
      defaultAccount?: boolean;
      dm?: {
        enabled?: boolean;
      };
      alertRoom?: {
        autoReply?: boolean;
        requireMention?: boolean;
      };
    };
    configDefaults?: Record<string, string | boolean | number>;
    toolTemplates?: unknown[];
    toolInstances?: unknown[];
    openclaw?: Record<string, unknown>;
    requiredToolTemplates?: Array<{ id: string; version: string }>;
    optionalToolTemplates?: Array<{ id: string; version: string }>;
    agentTemplateModel?: string;
    extraWorkspaceFiles?: Array<{ path: string; source: string; content: string; mode?: string }>;
  }): Promise<void> => {
    const packageDir = join(rootDir, "bots", input.id);
    await mkdir(join(packageDir, "workspace", "skills", `${input.id}-core`), { recursive: true });
    await writeFile(join(packageDir, "workspace", "README.md"), `# ${input.displayName}\n`, "utf8");
    await writeFile(
      join(packageDir, "workspace", "AGENTS.md"),
      `# ${input.id}\nOperator: {{MATRIX_OPERATOR_USER_ID}}\n`,
      "utf8",
    );
    await writeFile(join(packageDir, "workspace", "TOOLS.md"), "{{TOOL_SECTION}}\n", "utf8");
    await writeFile(
      join(packageDir, "workspace", "skills", `${input.id}-core`, "SKILL.md"),
      `# ${input.displayName}\n`,
      "utf8",
    );
    for (const file of input.extraWorkspaceFiles ?? []) {
      await mkdir(dirname(join(packageDir, file.source)), { recursive: true });
      await writeFile(join(packageDir, file.source), file.content, "utf8");
    }
    await writeFile(
      join(packageDir, "sovereign-bot.json"),
      `${JSON.stringify(
        {
          kind: "sovereign-bot-package",
          manifestVersion: 2,
          id: input.id,
          version: "2.0.0",
          displayName: input.displayName,
          description: input.description,
          defaultInstall: input.defaultInstall,
          ...(input.helloMessage === undefined ? {} : { helloMessage: input.helloMessage }),
          matrixIdentity: {
            mode: input.matrixMode,
            localpartPrefix: input.id,
          },
          ...(input.matrixRouting === undefined ? {} : { matrixRouting: input.matrixRouting }),
          configDefaults: input.configDefaults ?? {},
          toolTemplates: input.toolTemplates ?? [],
          toolInstances: input.toolInstances ?? [],
          hostResources: [
            {
              id: "workspace-readme",
              kind: "managedFile",
              spec: {
                path: { join: [{ from: "agent.workspace" }, "/README.md"] },
                source: "workspace/README.md",
                writePolicy: "always",
              },
            },
            {
              id: "workspace-agents",
              kind: "managedFile",
              spec: {
                path: { join: [{ from: "agent.workspace" }, "/AGENTS.md"] },
                source: "workspace/AGENTS.md",
                writePolicy: "always",
              },
            },
            {
              id: "workspace-tools",
              kind: "managedFile",
              spec: {
                path: { join: [{ from: "agent.workspace" }, "/TOOLS.md"] },
                source: "workspace/TOOLS.md",
                writePolicy: "always",
              },
            },
            {
              id: "workspace-skill",
              kind: "managedFile",
              spec: {
                path: { join: [{ from: "agent.workspace" }, `/skills/${input.id}-core/SKILL.md`] },
                source: `workspace/skills/${input.id}-core/SKILL.md`,
                writePolicy: "always",
              },
            },
            ...(input.extraWorkspaceFiles ?? []).map((file) => ({
              id: `workspace-${file.path.replaceAll(/[/.]/g, "-")}`,
              kind: "managedFile",
              spec: {
                path: { join: [{ from: "agent.workspace" }, `/${file.path}`] },
                source: file.source,
                writePolicy:
                  file.path.startsWith("config/") ||
                  (file.path.startsWith("data/") && !file.path.toLowerCase().endsWith("readme.md"))
                    ? "ifMissing"
                    : "always",
                ...(file.mode === undefined ? {} : { mode: file.mode }),
              },
            })),
            ...(() => {
              const cron = (input.openclaw as { cron?: Record<string, unknown> } | undefined)?.cron;
              if (cron === undefined) {
                return [];
              }
              return [
                {
                  id: "managed-openclaw-cron",
                  kind: "openclawCron",
                  spec: {
                    id: typeof cron.id === "string" ? cron.id : `${input.id}-cron`,
                    agentId: input.id,
                    every:
                      typeof cron.defaultEvery === "string"
                        ? cron.defaultEvery
                        : typeof cron.every === "string"
                          ? cron.every
                          : "5m",
                    session: cron.session === "isolated" ? "isolated" : "isolated",
                    message: typeof cron.message === "string" ? cron.message : "hello",
                    ...(cron.announce === false
                      ? {}
                      : { announceRoomId: { from: "matrix.alertRoomId" } }),
                    desiredState: "present",
                  },
                },
              ];
            })(),
          ],
          agentTemplate: {
            id: input.id,
            version: "2.0.0",
            description: input.description,
            ...(input.agentTemplateModel === undefined ? {} : { model: input.agentTemplateModel }),
            matrix: {
              localpartPrefix: input.id,
            },
            requiredToolTemplates: input.requiredToolTemplates ?? [],
            optionalToolTemplates: input.optionalToolTemplates ?? [],
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  };

  await writeBotPackage({
    id: "bitcoin-skill-match",
    displayName: "Bitcoin Skill Match",
    description:
      "Matrix-based community matchmaker that stores local skill profiles and trusted matches.",
    defaultInstall: false,
    helloMessage:
      "Hello from Bitcoin Skill Match. I can capture profiles and suggest trusted matches for your local Bitcoin community.",
    matrixMode: "dedicated-account",
    matrixRouting: {
      defaultAccount: true,
      dm: {
        enabled: true,
      },
      alertRoom: {
        autoReply: true,
        requireMention: false,
      },
    },
    configDefaults: {
      statePath: "data/community-state.json",
      statePolicyPath: "data/community-state.policy.json",
      stateAuditPath: "data/community-state.audit.jsonl",
    },
    toolTemplates: [
      {
        kind: "sovereign-tool-template",
        id: "guarded-json-state",
        version: "1.0.0",
        description: "Guarded JSON state access for self-owned records with auditable mutations.",
        capabilities: ["json-state.read", "json-state.self-upsert", "json-state.self-delete"],
        requiredSecretRefs: [],
        requiredConfigKeys: ["statePath", "policyPath"],
        allowedCommands: [],
        openclawPlugins: ["guarded-json-state"],
        openclawToolNames: ["guarded_json_state"],
      },
    ],
    toolInstances: [
      {
        id: "bitcoin-skill-match-state",
        templateRef: "guarded-json-state@1.0.0",
        config: {
          statePath: {
            from: "bots.config.bitcoin-skill-match.statePath",
          },
          policyPath: {
            from: "bots.config.bitcoin-skill-match.statePolicyPath",
          },
          auditPath: {
            from: "bots.config.bitcoin-skill-match.stateAuditPath",
          },
        },
        secretRefs: {},
      },
    ],
    requiredToolTemplates: [
      {
        id: "guarded-json-state",
        version: "1.0.0",
      },
    ],
  });

  await writeBotPackage({
    id: "mail-sentinel",
    displayName: "Mail Sentinel",
    description:
      "Local-first inbox sentinel that detects important mail, alerts Matrix, and adapts from feedback.",
    defaultInstall: true,
    helloMessage:
      "Hello from Mail Sentinel. I watch incoming mail, alert only on important signals, and learn from your feedback.",
    matrixMode: "dedicated-account",
    matrixRouting: {
      dm: {
        enabled: true,
      },
      alertRoom: {
        autoReply: true,
        requireMention: false,
      },
    },
    configDefaults: {
      agentId: "mail-sentinel",
      imapInstanceId: "mail-sentinel-imap",
      pollInterval: "5m",
      lookbackWindow: "15m",
      defaultReminderDelay: "4h",
      e2eeAlertRoom: false,
      model: "qwen/qwen-2.5-32b-instruct",
      statePath: "data/mail-sentinel-state.json",
      rulesPath: "config/default-rules.json",
    },
    toolTemplates: [
      {
        kind: "sovereign-tool-template",
        id: "mail-sentinel-tool",
        version: "1.0.0",
        description:
          "Local-first mail watcher for IMAP scoring, Matrix alerts, and feedback-driven tuning.",
        capabilities: ["mail-sentinel.scan", "mail-sentinel.feedback", "mail-sentinel.alerts.read"],
        requiredSecretRefs: [],
        requiredConfigKeys: ["agentId", "imapInstanceId", "statePath", "rulesPath"],
        openclawBundledPlugins: ["lobster", "llm-task"],
        openclawToolNames: ["lobster", "llm-task"],
        allowedCommands: [
          "<agent-workspace>/bin/mail-sentinel.js scan --instance <tool-instance-id> --json",
          "<agent-workspace>/bin/mail-sentinel.js list-alerts --instance <tool-instance-id> --view today --json",
          "<agent-workspace>/bin/mail-sentinel.js list-alerts --instance <tool-instance-id> --view recent --json",
          "<agent-workspace>/bin/mail-sentinel.js feedback --instance <tool-instance-id> --latest --action important --json",
          "<agent-workspace>/bin/mail-sentinel.js feedback --instance <tool-instance-id> --alert-id <alert-id> --action important --json",
          "<agent-workspace>/bin/mail-sentinel.js feedback --instance <tool-instance-id> --alert-id <alert-id> --action remind-later --delay <duration> --json",
          "mail-sentinel-helper report --json",
        ],
      },
    ],
    toolInstances: [
      {
        id: "mail-sentinel-imap",
        templateRef: "imap-readonly@1.0.0",
        enabledWhen: {
          path: "imap.status",
          equals: "configured",
        },
        config: {
          host: {
            from: "imap.host",
          },
          port: {
            from: "imap.port",
            stringify: true,
          },
          tls: {
            from: "imap.tls",
            stringify: true,
          },
          username: {
            from: "imap.username",
          },
          mailbox: {
            from: "imap.mailbox",
          },
        },
        secretRefs: {
          password: {
            from: "imap.secretRef",
          },
        },
      },
      {
        id: "mail-sentinel-core",
        templateRef: "mail-sentinel-tool@1.0.0",
        config: {
          agentId: {
            from: "bots.config.mail-sentinel.agentId",
          },
          imapInstanceId: {
            from: "bots.config.mail-sentinel.imapInstanceId",
          },
          statePath: {
            from: "bots.config.mail-sentinel.statePath",
          },
          rulesPath: {
            from: "bots.config.mail-sentinel.rulesPath",
          },
          lookbackWindow: {
            from: "bots.config.mail-sentinel.lookbackWindow",
          },
          defaultReminderDelay: {
            from: "bots.config.mail-sentinel.defaultReminderDelay",
          },
        },
        secretRefs: {},
      },
    ],
    openclaw: {
      cron: {
        id: "mail-sentinel-poll",
        everyConfigKey: "pollInterval",
        defaultEvery: "30m",
        session: "isolated",
        announce: false,
        message:
          "Run the Mail Sentinel scan command from TOOLS.md for the configured instance. Do not summarize the inbox manually. Do not add extra commentary beyond the tool result.",
      },
    },
    requiredToolTemplates: [
      {
        id: "mail-sentinel-tool",
        version: "1.0.0",
      },
      {
        id: "imap-readonly",
        version: "1.0.0",
      },
    ],
    optionalToolTemplates: [],
    agentTemplateModel: "qwen/qwen-2.5-32b-instruct",
    extraWorkspaceFiles: [
      {
        path: "bin/mail-sentinel.js",
        source: "workspace/bin/mail-sentinel.js",
        content: "#!/usr/bin/env node\n",
        mode: "755",
      },
      {
        path: "config/default-rules.json",
        source: "workspace/config/default-rules.json",
        content: "{}\n",
      },
      {
        path: "config/user-policy.json",
        source: "workspace/config/user-policy.json",
        content:
          '{\n  "version": 1,\n  "senderPolicies": [],\n  "domainPolicies": [],\n  "categoryPolicies": [],\n  "contentPolicies": [],\n  "timePolicies": [],\n  "mutePolicies": []\n}\n',
      },
      {
        path: "data/README.md",
        source: "workspace/data/README.md",
        content: "Mail Sentinel data.\n",
      },
    ],
  });

  await writeBotPackage({
    id: "typed-sentinel",
    displayName: "Typed Sentinel",
    description: "Fixture bot whose chat commands go through a typed tool.",
    defaultInstall: false,
    agentTemplateModel: "qwen/qwen-2.5-32b-instruct",
    matrixMode: "dedicated-account",
    matrixRouting: { dm: { enabled: true }, alertRoom: { autoReply: true, requireMention: false } },
    toolTemplates: [
      {
        kind: "sovereign-tool-template",
        id: "typed-sentinel-tool",
        version: "1.0.0",
        description: "Typed fixture tool.",
        capabilities: ["typed.read", "typed.change"],
        requiredSecretRefs: [],
        requiredConfigKeys: ["agentId"],
        openclawBundledPlugins: ["llm-task"],
        allowedCommands: [],
        openclawTypedTool: TYPED_SENTINEL_TOOL,
        openclawScanAgent: { toolNames: ["llm-task"] },
      },
    ],
    toolInstances: [
      {
        id: "typed-sentinel-imap",
        templateRef: "imap-readonly@1.0.0",
        config: {
          host: { from: "imap.host" },
          port: { from: "imap.host" },
          tls: { from: "imap.host" },
          username: { from: "imap.host" },
          mailbox: { from: "imap.mailbox" },
        },
        secretRefs: { password: { from: "imap.secretRef" } },
      },
      {
        id: "typed-sentinel-core",
        templateRef: "typed-sentinel-tool@1.0.0",
        config: { agentId: { from: "agent.id" } },
        secretRefs: {},
      },
    ],
    requiredToolTemplates: [
      { id: "typed-sentinel-tool", version: "1.0.0" },
      { id: "imap-readonly", version: "1.0.0" },
    ],
    extraWorkspaceFiles: [
      {
        path: "bin/typed-sentinel.js",
        source: "workspace/bin/dist/typed-sentinel.js",
        content: TYPED_SENTINEL_SCRIPT,
        mode: "755",
      },
    ],
  });

  await writeBotPackage({
    id: "node-operator",
    displayName: "Node Operator",
    description: "Conversational operator that manages Sovereign Node and managed agents.",
    defaultInstall: false,
    helloMessage: "Hello from Node Operator. Ask me for Sovereign Node and system status.",
    matrixMode: "dedicated-account",
    matrixRouting: {
      dm: {
        enabled: true,
      },
      alertRoom: {
        autoReply: false,
        requireMention: true,
      },
    },
    toolInstances: [
      {
        id: "node-operator-cli",
        templateRef: "node-cli-ops@1.0.0",
        config: {},
        secretRefs: {},
      },
    ],
    requiredToolTemplates: [
      {
        id: "node-cli-ops",
        version: "1.0.0",
      },
    ],
    optionalToolTemplates: [
      {
        id: "imap-readonly",
        version: "1.0.0",
      },
    ],
    agentTemplateModel: "qwen/qwen3.5-27b",
  });
};

const buildTestLoadedBotPackage = (input: {
  id: string;
  displayName: string;
  description: string;
  matrixMode: "dedicated-account" | "service-account";
  model?: string;
  helloMessage?: string;
  matrixRouting?: {
    defaultAccount?: boolean;
    dm?: {
      enabled?: boolean;
    };
    alertRoom?: {
      autoReply?: boolean;
      requireMention?: boolean;
    };
  };
}): LoadedBotPackage => ({
  manifest: {
    kind: "sovereign-bot-package",
    manifestVersion: 2,
    id: input.id,
    version: "2.0.0",
    displayName: input.displayName,
    description: input.description,
    defaultInstall: false,
    ...(input.helloMessage === undefined ? {} : { helloMessage: input.helloMessage }),
    matrixIdentity: {
      mode: input.matrixMode,
      localpartPrefix: input.id,
    },
    ...(input.matrixRouting === undefined ? {} : { matrixRouting: input.matrixRouting }),
    configDefaults: {},
    toolTemplates: [],
    toolInstances: [],
    hostResources: [],
    agentTemplate: {
      id: input.id,
      version: "2.0.0",
      description: input.description,
      ...(input.model === undefined ? {} : { model: input.model }),
      matrix: {
        localpartPrefix: input.id,
      },
      requiredToolTemplates: [],
      optionalToolTemplates: [],
    },
  },
  template: {
    kind: "sovereign-agent-template",
    id: input.id,
    version: "2.0.0",
    description: input.description,
    ...(input.model === undefined ? {} : { model: input.model }),
    matrix: {
      localpartPrefix: input.id,
    },
    requiredToolTemplates: [],
    optionalToolTemplates: [],
    signature: {
      algorithm: "ed25519",
      keyId: "repo:sovereign-ai-bots",
      value: "filesystem-trust",
    },
  },
  toolTemplates: [],
  templateRef: `${input.id}@1.0.0`,
  keyId: "repo:sovereign-ai-bots",
  manifestSha256: `test-sha-${input.id}`,
  manifestFileSha256: `test-file-sha-${input.id}`,
  rootDir: join("/tmp", "sovereign-bot-tests", input.id),
});

beforeAll(async () => {
  testBotRepoDir = await mkdtemp(join(tmpdir(), "sovereign-node-bot-repo-test-"));
  await writeBotRepoFixture(testBotRepoDir);
  process.env.SOVEREIGN_BOTS_REPO_DIR = testBotRepoDir;
  delete process.env.SOVEREIGN_BOTS_REPO_URL;
  delete process.env.SOVEREIGN_BOTS_REPO_REF;
});

afterAll(async () => {
  await rm(testBotRepoDir, { recursive: true, force: true });
  if (priorBotRepoDir === undefined) {
    delete process.env.SOVEREIGN_BOTS_REPO_DIR;
  } else {
    process.env.SOVEREIGN_BOTS_REPO_DIR = priorBotRepoDir;
  }
  if (priorBotRepoUrl === undefined) {
    delete process.env.SOVEREIGN_BOTS_REPO_URL;
  } else {
    process.env.SOVEREIGN_BOTS_REPO_URL = priorBotRepoUrl;
  }
  if (priorBotRepoRef === undefined) {
    delete process.env.SOVEREIGN_BOTS_REPO_REF;
  } else {
    process.env.SOVEREIGN_BOTS_REPO_REF = priorBotRepoRef;
  }
});

const writeRuntimeArtifacts = async (
  paths: SovereignPaths,
  options: {
    openrouterPrivacy?: Record<string, unknown>;
    agents?: Record<string, unknown>[];
    runtimePayload?: Record<string, unknown>;
  } = {},
): Promise<void> => {
  const runtimeConfigPath = join(paths.openclawServiceHome, ".openclaw", "openclaw.json5");
  const runtimeProfilePath = join(
    paths.openclawServiceHome,
    "profiles",
    "sovereign-runtime-profile.json5",
  );
  const gatewayEnvPath = join(paths.openclawServiceHome, "gateway.env");
  const matrixOperatorTokenPath = join(paths.secretsDir, "matrix-operator-access-token");
  const matrixBotTokenPath = join(paths.secretsDir, "matrix-bot-access-token");
  const matrixOperatorPasswordPath = join(paths.secretsDir, "matrix-operator.password");
  const projectDir = join(paths.stateDir, "bundled-matrix", "matrix-example-org");
  const onboardingStatePath = join(projectDir, "onboarding", "state.json");

  await mkdir(dirname(paths.configPath), { recursive: true });
  await mkdir(paths.secretsDir, { recursive: true });
  await mkdir(dirname(runtimeConfigPath), { recursive: true });
  await mkdir(dirname(runtimeProfilePath), { recursive: true });
  await mkdir(join(paths.stateDir, "mail-sentinel"), { recursive: true });
  await mkdir(dirname(onboardingStatePath), { recursive: true });

  await writeFile(matrixOperatorPasswordPath, "operator-password\n", "utf8");
  await writeFile(matrixOperatorTokenPath, "operator-token\n", "utf8");
  await writeFile(matrixBotTokenPath, "bot-token\n", "utf8");
  await writeFile(
    paths.configPath,
    `${JSON.stringify(
      {
        contractVersion: "1.0.0",
        mode: "bundled_matrix",
        openclaw: {
          managedInstallation: true,
          installMethod: "install_sh",
          requestedVersion: "0.2.0",
          serviceHome: paths.openclawServiceHome,
          openclawHome: join(paths.openclawServiceHome, ".openclaw"),
          runtimeConfigPath,
          runtimeProfilePath,
          gatewayEnvPath,
        },
        openrouter: {
          model: "qwen/qwen-2.5-7b-instruct",
          apiKeySecretRef: "env:OPENROUTER_API_KEY",
          ...(options.openrouterPrivacy === undefined
            ? {}
            : { privacy: options.openrouterPrivacy }),
        },
        openclawProfile: {
          plugins: {
            allow: ["matrix"],
          },
          agents: options.agents ?? [
            {
              id: "mail-sentinel",
              workspace: join(paths.stateDir, "mail-sentinel", "workspace"),
            },
          ],
          cron: {
            id: "mail-sentinel-poll",
            every: "5m",
          },
        },
        imap: {
          host: "imap.example.org",
          mailbox: "INBOX",
          secretRef: "file:/tmp/imap-secret",
        },
        matrix: {
          accessMode: "direct",
          homeserverDomain: "matrix.example.org",
          publicBaseUrl: "https://matrix.example.org",
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: false,
          projectDir,
          onboardingStatePath,
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: `file:${matrixOperatorPasswordPath}`,
            accessTokenSecretRef: `file:${matrixOperatorTokenPath}`,
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:matrix.example.org",
            accessTokenSecretRef: `file:${matrixBotTokenPath}`,
          },
          alertRoom: {
            roomId: "!alerts:matrix.example.org",
            roomName: "Sovereign Alerts",
          },
        },
        bots: {
          config: {
            "mail-sentinel": {
              pollInterval: "30m",
              lookbackWindow: "1h",
              e2eeAlertRoom: false,
            },
          },
          instances: [],
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(
    runtimeConfigPath,
    `${JSON.stringify(options.runtimePayload ?? { source: "test" }, null, 2)}\n`,
    "utf8",
  );
  await writeFile(runtimeProfilePath, '{\n  "source": "test"\n}\n', "utf8");
  await writeFile(
    gatewayEnvPath,
    [
      `HOME=${paths.openclawServiceHome}`,
      `OPENCLAW_HOME=${paths.openclawServiceHome}`,
      `OPENCLAW_CONFIG=${runtimeConfigPath}`,
      `OPENCLAW_CONFIG_PATH=${runtimeConfigPath}`,
      `SOVEREIGN_NODE_CONFIG=${paths.configPath}`,
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(paths.stateDir, "mail-sentinel", "registration.json"),
    `${JSON.stringify(
      {
        agentId: "mail-sentinel",
        cronJobId: "mail-sentinel-poll",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
};

const writeDedicatedBotRuntimeArtifacts = async (paths: SovereignPaths): Promise<void> => {
  await writeRuntimeArtifacts(paths);

  const bitcoinWorkspace = join(paths.stateDir, "bitcoin-skill-match", "workspace");
  const nodeOperatorWorkspace = join(paths.stateDir, "node-operator", "workspace");
  const bitcoinTokenPath = managedAgentAccessTokenPath(paths, "bitcoin-skill-match");
  const bitcoinPasswordPath = join(paths.secretsDir, "matrix-agent-bitcoin-skill-match-password");
  const nodeOperatorTokenPath = managedAgentAccessTokenPath(paths, "node-operator");
  const nodeOperatorPasswordPath = join(paths.secretsDir, "matrix-agent-node-operator-password");

  await mkdir(bitcoinWorkspace, { recursive: true });
  await mkdir(nodeOperatorWorkspace, { recursive: true });
  await mkdir(managedAgentAccessTokenDir(paths), { recursive: true });
  await writeFile(bitcoinTokenPath, "bitcoin-skill-match-token\n", "utf8");
  await writeFile(bitcoinPasswordPath, "bitcoin-skill-match-password\n", "utf8");
  await writeFile(nodeOperatorTokenPath, "node-operator-token\n", "utf8");
  await writeFile(nodeOperatorPasswordPath, "node-operator-password\n", "utf8");

  const raw = await readFile(paths.configPath, "utf8");
  const parsed = JSON.parse(raw) as {
    openclawProfile?: {
      agents?: Array<Record<string, unknown>>;
      crons?: Array<Record<string, unknown>>;
    };
    matrix?: {
      bot?: Record<string, unknown>;
    };
  };

  parsed.openclawProfile = {
    ...(parsed.openclawProfile ?? {}),
    agents: [
      {
        id: "bitcoin-skill-match",
        workspace: bitcoinWorkspace,
        templateRef: "bitcoin-skill-match@2.0.0",
        botId: "bitcoin-skill-match",
        matrix: {
          localpart: "bitcoin-skill-match",
          userId: "@bitcoin-skill-match:matrix.example.org",
          passwordSecretRef: `file:${bitcoinPasswordPath}`,
          accessTokenSecretRef: `file:${bitcoinTokenPath}`,
        },
      },
      {
        id: "node-operator",
        workspace: nodeOperatorWorkspace,
        templateRef: "node-operator@2.0.0",
        botId: "node-operator",
        toolInstanceIds: ["node-operator-cli"],
        default: true,
        matrix: {
          localpart: "node-operator",
          userId: "@node-operator:matrix.example.org",
          passwordSecretRef: `file:${nodeOperatorPasswordPath}`,
          accessTokenSecretRef: `file:${nodeOperatorTokenPath}`,
        },
      },
    ],
    crons: [],
  };
  parsed.matrix = {
    ...(parsed.matrix ?? {}),
    bot: {
      localpart: "bitcoin-skill-match",
      userId: "@bitcoin-skill-match:matrix.example.org",
      passwordSecretRef: `file:${bitcoinPasswordPath}`,
      accessTokenSecretRef: `file:${bitcoinTokenPath}`,
    },
  };

  await writeFile(paths.configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
};

const writeLegacyCorePinnedMailSentinelTemplate = async (paths: SovereignPaths): Promise<void> => {
  const raw = await readFile(paths.configPath, "utf8");
  const parsed = JSON.parse(raw) as {
    openclawProfile?: {
      agents?: Array<Record<string, unknown>>;
      crons?: Array<Record<string, unknown>>;
    };
    templates?: {
      installed?: Array<Record<string, unknown>>;
    };
  };

  parsed.openclawProfile = {
    ...(parsed.openclawProfile ?? {}),
    agents: [
      {
        id: "mail-sentinel",
        workspace: join(paths.stateDir, "mail-sentinel", "workspace"),
        templateRef: "mail-sentinel@2.0.0",
        botId: "mail-sentinel",
        matrix: {
          localpart: "mail-sentinel",
          userId: "@mail-sentinel:matrix.example.org",
          passwordSecretRef: "file:/tmp/mail-sentinel.password",
        },
      },
    ],
    crons: [
      {
        id: "mail-sentinel-poll",
        every: "5m",
        agentId: "mail-sentinel",
        botId: "mail-sentinel",
      },
    ],
  };
  parsed.templates = {
    installed: [
      {
        kind: "agent",
        id: "mail-sentinel",
        version: "1.0.0",
        description: "Legacy Mail Sentinel template",
        trusted: true,
        pinned: true,
        keyId: "sovereign-core-ed25519-2026-01",
        manifestSha256: "legacy-core-mail-sentinel-pin",
        installedAt: "2026-03-01T00:00:00.000Z",
        source: "core",
      },
    ],
  };

  await writeFile(paths.configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
};

const writeNoCronManagedAgentRuntime = async (paths: SovereignPaths): Promise<void> => {
  const raw = await readFile(paths.configPath, "utf8");
  const parsed = JSON.parse(raw) as {
    openclawProfile?: {
      agents?: Array<Record<string, unknown>>;
      crons?: Array<Record<string, unknown>>;
    };
    matrix?: {
      bot?: Record<string, unknown>;
    };
  };

  parsed.openclawProfile = {
    ...(parsed.openclawProfile ?? {}),
    agents: [
      {
        id: "node-operator",
        workspace: join(paths.stateDir, "node-operator", "workspace"),
        templateRef: "node-operator@2.0.0",
        botId: "node-operator",
        matrix: {
          localpart: "node-operator",
          userId: "@node-operator:matrix.example.org",
          passwordSecretRef: "file:/tmp/node-operator.password",
        },
      },
    ],
    crons: [],
  };

  parsed.matrix = {
    ...(parsed.matrix ?? {}),
    bot: {
      localpart: "node-operator",
      userId: "@node-operator:matrix.example.org",
      accessTokenSecretRef: "file:/tmp/node-operator-access-token",
    },
  };

  await mkdir(join(paths.stateDir, "node-operator"), { recursive: true });
  await writeFile(
    join(paths.stateDir, "node-operator", "registration.json"),
    `${JSON.stringify(
      {
        agentId: "node-operator",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(paths.configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
};

const buildManagedAgentMatrixProvisionResponse = (
  url: string,
  init?: RequestInit,
): Response | null => {
  if (url.includes("/_synapse/admin/v2/users/")) {
    const encoded = url.split("/_synapse/admin/v2/users/")[1] ?? "";
    const decoded = decodeURIComponent(encoded);
    return new Response(JSON.stringify({ name: decoded }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.endsWith("/_matrix/client/v3/login")) {
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as { identifier?: { user?: string } })
        : {};
    const localpart = body.identifier?.user ?? "unknown";
    return new Response(
      JSON.stringify({
        user_id: `@${localpart}:matrix.example.org`,
        access_token: `${localpart}-token`,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
  if (url.includes("/_matrix/client/v3/rooms/") && url.endsWith("/invite")) {
    return new Response("{}", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.includes("/_matrix/client/v3/rooms/") && url.endsWith("/join")) {
    return new Response("{}", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return null;
};

describe("RealInstallerService", () => {
  it("honors the caller-provided relay slug when enrolling with an enrollment token", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    let capturedRequestedSlug = "";
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "pinned-by-sovereign",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: "/tmp/ws",
          agentCommand: "openclaw agents add mail-sentinel",
          cronCommand: "openclaw cron add --name mail-sentinel-poll",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: "/tmp/fake-matrix",
          composeFilePath: "/tmp/fake-matrix/compose.yaml",
          accessMode: "relay",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: req.matrix.publicBaseUrl,
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: false,
          tlsMode: "auto",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:pilot-node.relay.sovereign-ai-node.com",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:pilot-node.relay.sovereign-ai-node.com",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:pilot-node.relay.sovereign-ai-node.com",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { requestedSlug?: unknown };
        capturedRequestedSlug = typeof body.requestedSlug === "string" ? body.requestedSlug : "";
        return new Response(
          JSON.stringify({
            result: {
              assignedHostname: "pilot-node.relay.sovereign-ai-node.com",
              publicBaseUrl: "https://pilot-node.relay.sovereign-ai-node.com",
              tunnel: {
                serverAddr: "relay.sovereign-ai-node.com",
                serverPort: 7000,
                token: "relay-token",
                proxyName: "relay-pilot-node",
              },
            },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
            },
          },
        );
      },
    });

    try {
      const req = buildInstallRequest() as InstallRequest & {
        relay: { controlUrl: string; enrollmentToken: string; requestedSlug: string };
      };
      req.connectivity = { mode: "relay" };
      req.relay = {
        controlUrl: "https://relay.sovereign-ai-node.com",
        enrollmentToken: "relay-enrollment-token",
        requestedSlug: "user-picked-name",
      };
      req.imap = undefined;
      req.matrix.homeserverDomain = "relay-pending.invalid";
      req.matrix.publicBaseUrl = "https://relay-pending.invalid";
      req.matrix.federationEnabled = false;
      req.matrix.tlsMode = "auto";

      const enrollment = await (
        service as unknown as {
          resolveRelayEnrollment: (
            value: InstallRequest,
            installationId: string,
          ) => Promise<{
            hostname: string;
            publicBaseUrl: string;
          }>;
        }
      ).resolveRelayEnrollment(req, "inst_test_custom_relay");

      // Authenticated enrollment sends the caller's slug unchanged so
      // operators running their own relay (or re-enrolling with a known
      // token) can pick a stable, human-readable hostname.
      expect(capturedRequestedSlug).toBe("user-picked-name");
      expect(enrollment.hostname).toBe("pilot-node.relay.sovereign-ai-node.com");
      expect(enrollment.publicBaseUrl).toBe("https://pilot-node.relay.sovereign-ai-node.com");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("falls back to a generated relay slug when the caller-provided slug is already taken", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    const capturedSlugs: string[] = [];
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "pinned-by-sovereign",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: "/tmp/ws",
          agentCommand: "openclaw agents add mail-sentinel",
          cronCommand: "openclaw cron add --name mail-sentinel-poll",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: "/tmp/fake-matrix",
          composeFilePath: "/tmp/fake-matrix/compose.yaml",
          accessMode: "relay",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: req.matrix.publicBaseUrl,
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: false,
          tlsMode: "auto",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:pilot-node.relay.sovereign-ai-node.com",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:pilot-node.relay.sovereign-ai-node.com",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:pilot-node.relay.sovereign-ai-node.com",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { requestedSlug?: unknown };
        const slug = typeof body.requestedSlug === "string" ? body.requestedSlug : "";
        capturedSlugs.push(slug);
        // First attempt (caller's "taken-name") — 409 conflict.
        if (capturedSlugs.length === 1) {
          return new Response(JSON.stringify({ error: "slug taken" }), {
            status: 409,
            headers: { "Content-Type": "application/json" },
          });
        }
        // Second attempt (generated) — accept.
        return new Response(
          JSON.stringify({
            result: {
              assignedHostname: "pilot-node.relay.sovereign-ai-node.com",
              publicBaseUrl: "https://pilot-node.relay.sovereign-ai-node.com",
              tunnel: {
                serverAddr: "relay.sovereign-ai-node.com",
                serverPort: 7000,
                token: "relay-token",
                proxyName: "relay-pilot-node",
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      const req = buildInstallRequest() as InstallRequest & {
        relay: { controlUrl: string; enrollmentToken: string; requestedSlug: string };
      };
      req.connectivity = { mode: "relay" };
      req.relay = {
        controlUrl: "https://relay.sovereign-ai-node.com",
        enrollmentToken: "relay-enrollment-token",
        requestedSlug: "taken-name",
      };
      req.imap = undefined;
      req.matrix.homeserverDomain = "relay-pending.invalid";
      req.matrix.publicBaseUrl = "https://relay-pending.invalid";
      req.matrix.federationEnabled = false;
      req.matrix.tlsMode = "auto";

      const enrollment = await (
        service as unknown as {
          resolveRelayEnrollment: (
            value: InstallRequest,
            installationId: string,
          ) => Promise<{ hostname: string; publicBaseUrl: string }>;
        }
      ).resolveRelayEnrollment(req, "inst_test_collision");

      expect(capturedSlugs).toHaveLength(2);
      expect(capturedSlugs[0]).toBe("taken-name");
      expect(capturedSlugs[1]).not.toBe("taken-name");
      expect(capturedSlugs[1]).toMatch(/^[a-z0-9-]{1,63}$/);
      expect(enrollment.hostname).toBe("pilot-node.relay.sovereign-ai-node.com");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("uses public enrollment for the default managed relay when no token is provided", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    let capturedUrl = "";
    let capturedInstallationId = "";
    let capturedEnrollmentToken = "";
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "pinned-by-sovereign",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: "/tmp/ws",
          agentCommand: "openclaw agents add mail-sentinel",
          cronCommand: "openclaw cron add --name mail-sentinel-poll",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: "/tmp/fake-matrix",
          composeFilePath: "/tmp/fake-matrix/compose.yaml",
          accessMode: "relay",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: req.matrix.publicBaseUrl,
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: false,
          tlsMode: "auto",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:pilot-node.relay.sovereign-ai-node.com",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:pilot-node.relay.sovereign-ai-node.com",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:pilot-node.relay.sovereign-ai-node.com",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      fetchImpl: async (input, init) => {
        capturedUrl = input;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          installationId?: unknown;
          enrollmentToken?: unknown;
        };
        capturedInstallationId = typeof body.installationId === "string" ? body.installationId : "";
        capturedEnrollmentToken =
          typeof body.enrollmentToken === "string" ? body.enrollmentToken : "";
        return new Response(
          JSON.stringify({
            result: {
              assignedHostname: "pilot-node.relay.sovereign-ai-node.com",
              publicBaseUrl: "https://pilot-node.relay.sovereign-ai-node.com",
              tunnel: {
                serverAddr: "relay.sovereign-ai-node.com",
                serverPort: 7000,
                token: "relay-token",
                proxyName: "relay-pilot-node",
              },
            },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
            },
          },
        );
      },
    });

    try {
      const req = buildInstallRequest() as InstallRequest & {
        relay: { controlUrl: string };
      };
      req.connectivity = { mode: "relay" };
      req.relay = {
        controlUrl: "https://relay.sovereign-ai-node.com",
      };
      req.imap = undefined;
      req.matrix.homeserverDomain = "relay-pending.invalid";
      req.matrix.publicBaseUrl = "https://relay-pending.invalid";
      req.matrix.federationEnabled = false;
      req.matrix.tlsMode = "auto";

      // Public enrollment sends a STABLE machine-derived installation id (not the
      // per-run correlation id passed below). Stub the resolver so the assertion is
      // deterministic regardless of the host's /etc/machine-id.
      (
        service as unknown as { resolveStableInstallationId: () => Promise<string> }
      ).resolveStableInstallationId = async () => "stable-machine-id";

      const enrollment = await (
        service as unknown as {
          resolveRelayEnrollment: (
            value: InstallRequest,
            installationId: string,
          ) => Promise<{
            hostname: string;
            publicBaseUrl: string;
          }>;
        }
      ).resolveRelayEnrollment(req, "inst_public_managed_relay");

      expect(capturedUrl).toBe("https://relay.sovereign-ai-node.com/api/v1/enroll-public");
      expect(capturedInstallationId).toBe("stable-machine-id");
      expect(capturedEnrollmentToken).toBe("");
      expect(enrollment.hostname).toBe("pilot-node.relay.sovereign-ai-node.com");
      expect(enrollment.publicBaseUrl).toBe("https://pilot-node.relay.sovereign-ai-node.com");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves requested federation when building the effective relay install request", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "pinned-by-sovereign",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: "/tmp/ws",
          agentCommand: "openclaw agents add mail-sentinel",
          cronCommand: "openclaw cron add --name mail-sentinel-poll",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      fetchImpl: async () =>
        new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } }),
    });

    try {
      const req = buildInstallRequest() as InstallRequest & {
        relay: { controlUrl: string; enrollmentToken: string };
      };
      req.connectivity = { mode: "relay" };
      req.relay = {
        controlUrl: "https://relay.sovereign-ai-node.com",
        enrollmentToken: "relay-enrollment-token",
      };
      req.matrix.homeserverDomain = "relay-pending.invalid";
      req.matrix.publicBaseUrl = "https://relay-pending.invalid";
      req.matrix.federationEnabled = true;
      req.matrix.tlsMode = "auto";

      const effectiveReq = await (
        service as unknown as {
          buildRelayProvisionRequest: (
            value: InstallRequest,
            enrollment: {
              controlUrl: string;
              hostname: string;
              publicBaseUrl: string;
              tunnel: {
                serverAddr: string;
                serverPort: number;
                token: string;
                proxyName: string;
                type: "http";
                localIp: string;
                localPort: number;
              };
            },
          ) => InstallRequest;
        }
      ).buildRelayProvisionRequest(req, {
        controlUrl: "https://relay.sovereign-ai-node.com",
        hostname: "pilot-node.relay.sovereign-ai-node.com",
        publicBaseUrl: "https://pilot-node.relay.sovereign-ai-node.com",
        tunnel: {
          serverAddr: "relay.sovereign-ai-node.com",
          serverPort: 7000,
          token: "relay-token",
          proxyName: "relay-pilot-node",
          type: "http",
          localIp: "127.0.0.1",
          localPort: 18080,
        },
      });

      expect(effectiveReq.connectivity?.mode).toBe("relay");
      expect(effectiveReq.matrix.homeserverDomain).toBe("pilot-node.relay.sovereign-ai-node.com");
      expect(effectiveReq.matrix.publicBaseUrl).toBe(
        "https://pilot-node.relay.sovereign-ai-node.com",
      );
      expect(effectiveReq.matrix.federationEnabled).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves the existing bundled homeserver when switching a direct install to relay", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "pinned-by-sovereign",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          workspaceDir: "/tmp/ws",
          agentCommand: "openclaw agents add mail-sentinel",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
    });

    try {
      const req = buildInstallRequest();
      req.connectivity = { mode: "relay" };
      req.relay = {
        controlUrl: "https://relay.sovereign-ai-node.com",
      };

      const previousRuntimeConfig: RuntimeConfig = {
        openrouter: {
          model: "qwen/qwen-2.5-7b-instruct",
          apiKeySecretRef: "env:OPENROUTER_API_KEY",
          privacy: { zdr: true, dataCollection: "deny", allowFallbacks: false },
        },
        openclaw: {
          managedInstallation: true,
          installMethod: "install_sh",
          requestedVersion: "0.2.0",
          openclawHome: "/tmp/openclaw-home",
          runtimeConfigPath: "/tmp/openclaw.json5",
          runtimeProfilePath: "/tmp/runtime.json5",
          gatewayEnvPath: "/tmp/gateway.env",
        },
        openclawProfile: {
          plugins: { allow: ["matrix"] },
          agents: [],
          crons: [],
        },
        imap: {
          status: "configured",
          protocol: "imap",
          host: "imap.example.org",
          port: 993,
          tls: true,
          username: "operator@example.org",
          mailbox: "INBOX",
          secretRef: "file:/tmp/imap-secret",
        },
        bots: {
          config: {},
          instances: [],
        },
        matrix: {
          accessMode: "direct",
          homeserverDomain: "e2e.sovereign.local",
          federationEnabled: false,
          publicBaseUrl: "http://127.0.0.1:8008",
          adminBaseUrl: "http://127.0.0.1:8008",
          operator: {
            userId: "@operator:e2e.sovereign.local",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:e2e.sovereign.local",
            accessTokenSecretRef: "file:/tmp/mail-sentinel.token",
          },
          alertRoom: {
            roomId: "!alerts:e2e.sovereign.local",
            roomName: "Sovereign Alerts",
          },
        },
        templates: {
          installed: [],
        },
        sovereignTools: {
          instances: [],
        },
      };

      const effectiveReq = await (
        service as unknown as {
          buildRelayProvisionRequest: (
            value: InstallRequest,
            enrollment: {
              controlUrl: string;
              hostname: string;
              publicBaseUrl: string;
              tunnel: {
                serverAddr: string;
                serverPort: number;
                token: string;
                proxyName: string;
                type: "http";
                localIp: string;
                localPort: number;
              };
            },
            previousRuntimeConfig?: RuntimeConfig | null,
          ) => InstallRequest;
        }
      ).buildRelayProvisionRequest(
        req,
        {
          controlUrl: "https://relay.sovereign-ai-node.com",
          hostname: "wild-liberty-yak-82f6.sovereign-ai-node.com",
          publicBaseUrl: "https://wild-liberty-yak-82f6.sovereign-ai-node.com",
          tunnel: {
            serverAddr: "relay.sovereign-ai-node.com",
            serverPort: 7000,
            token: "relay-token",
            proxyName: "relay-wild-liberty-yak-82f6",
            type: "http",
            localIp: "127.0.0.1",
            localPort: 18080,
          },
        },
        previousRuntimeConfig,
      );

      expect(effectiveReq.connectivity?.mode).toBe("relay");
      expect(effectiveReq.matrix.homeserverDomain).toBe("e2e.sovereign.local");
      expect(effectiveReq.matrix.publicBaseUrl).toBe(
        "https://wild-liberty-yak-82f6.sovereign-ai-node.com",
      );
      expect(effectiveReq.matrix.federationEnabled).toBe(false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("passes superseded OpenClaw cron matches to managed agent registration", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    let capturedInput:
      | {
          agentId: string;
          workspaceDir: string;
          removeCronMatchers?: Array<{ id?: string; name?: string; agentId?: string }>;
        }
      | undefined;
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "pinned-by-sovereign",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async (input) => {
          capturedInput = input;
          return {
            agentId: input.agentId,
            workspaceDir: input.workspaceDir,
            agentCommand: `openclaw agents upsert --id ${input.agentId}`,
          };
        },
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
    });

    const botPackage = buildTestLoadedBotPackage({
      id: "mail-sentinel",
      displayName: "Mail Sentinel",
      description: "Test bot",
      matrixMode: "dedicated-account",
    });
    const runtimeConfig = {
      openrouter: {
        model: "qwen/qwen-2.5-7b-instruct",
        apiKeySecretRef: "env:OPENROUTER_API_KEY",
        privacy: { zdr: true, dataCollection: "deny", allowFallbacks: false },
      },
      openclaw: {
        managedInstallation: true,
        installMethod: "install_sh",
        requestedVersion: "0.2.0",
        openclawHome: "/tmp/openclaw-home",
        runtimeConfigPath: "/tmp/openclaw.json5",
        runtimeProfilePath: "/tmp/runtime.json5",
        gatewayEnvPath: "/tmp/gateway.env",
        serviceUser: "sovereign-node",
        serviceGroup: "sovereign-node",
      },
      openclawProfile: {
        plugins: { allow: ["matrix"] },
        session: { dmScope: "per-channel-peer" },
        agents: [
          {
            id: "mail-sentinel",
            botId: "mail-sentinel",
            workspace: "/tmp/mail-sentinel",
            matrix: {
              localpart: "mail-sentinel",
              userId: "@mail-sentinel:e2e.sovereign.local",
              accessTokenSecretRef: "file:/tmp/mail-sentinel.token",
            },
          },
        ],
        crons: [],
      },
      imap: {
        status: "configured",
        protocol: "imap",
        host: "imap.example.org",
        port: 993,
        tls: true,
        username: "operator@example.org",
        mailbox: "INBOX",
        secretRef: "file:/tmp/imap-secret",
      },
      bots: {
        config: {},
        instances: [],
      },
      matrix: {
        accessMode: "direct",
        homeserverDomain: "e2e.sovereign.local",
        federationEnabled: false,
        publicBaseUrl: "http://127.0.0.1:8008",
        adminBaseUrl: "http://127.0.0.1:8008",
        operator: {
          userId: "@operator:e2e.sovereign.local",
        },
        bot: {
          localpart: "mail-sentinel",
          userId: "@mail-sentinel:e2e.sovereign.local",
          accessTokenSecretRef: "file:/tmp/mail-sentinel.token",
        },
        alertRoom: {
          roomId: "!alerts:e2e.sovereign.local",
          roomName: "Sovereign Alerts",
        },
      },
      hostResources: {
        planPath: "/tmp/host-resources.json",
        resources: [
          {
            id: "scan-timer::supersede::0",
            botId: "mail-sentinel",
            agentId: "mail-sentinel",
            kind: "openclawCron",
            desiredState: "absent",
            match: {
              name: "mail-sentinel-poll",
              agentId: "mail-sentinel",
            },
            checks: [],
          },
        ],
        botStatus: [],
      },
      templates: {
        installed: [],
      },
      sovereignTools: {
        instances: [],
      },
    } as RuntimeConfig;

    try {
      (
        service as unknown as { persistManagedBotRegistrationRecords: () => Promise<void> }
      ).persistManagedBotRegistrationRecords = async () => {};
      (
        service as unknown as { ensureManagedAgentOpenClawBindings: () => Promise<void> }
      ).ensureManagedAgentOpenClawBindings = async () => {};

      await (
        service as unknown as {
          registerManagedBots: (
            config: RuntimeConfig,
            botPackages: LoadedBotPackage[],
          ) => Promise<unknown>;
        }
      ).registerManagedBots(runtimeConfig, [botPackage]);

      expect(capturedInput?.removeCronMatchers).toEqual([
        {
          name: "mail-sentinel-poll",
          agentId: "mail-sentinel",
        },
      ]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("persists install job snapshots and serves them via getInstallJob", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    const ensureInstalledCalls: OpenClawInstallOptions[] = [];
    let preflightCalls = 0;
    let imapTestCalls = 0;
    let matrixProvisionCalls = 0;
    const fakeBootstrapper: OpenClawBootstrapper = {
      refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
      detectInstalled: async () => null,
      ensureInstalled: async (opts): Promise<OpenClawInstallInfo> => {
        ensureInstalledCalls.push(opts);
        return {
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        };
      },
    };
    const fakePreflightChecker: HostPreflightChecker = {
      run: async () => {
        preflightCalls += 1;
        return {
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        };
      },
    };
    const fakeImapTester: ImapTester = {
      test: async (req) => {
        imapTestCalls += 1;
        return {
          ok: false,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "failed",
          mailbox: req.imap.mailbox ?? "INBOX",
          error: {
            code: "IMAP_AUTH_FAILED",
            message: "Fake IMAP auth failure for installer-service unit test",
            retryable: false,
          },
        };
      },
    };
    const fakeMatrixProvisioner: BundledMatrixProvisioner = {
      provision: async (): Promise<BundledMatrixProvisionResult> => {
        matrixProvisionCalls += 1;
        return {
          projectDir: "/tmp/fake-matrix",
          composeFilePath: "/tmp/fake-matrix/compose.yaml",
          accessMode: "direct",
          homeserverDomain: "matrix.example.org",
          publicBaseUrl: "https://matrix.example.org",
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: false,
          tlsMode: "local-dev",
          passthrough: false,
        };
      },
      bootstrapAccounts: async () => {
        throw new Error("unexpected bootstrapAccounts call");
      },
      bootstrapRoom: async () => {
        throw new Error("unexpected bootstrapRoom call");
      },
      test: async (req) => ({
        ok: false,
        homeserverUrl: req.publicBaseUrl,
        checks: [],
      }),
    };
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: fakeBootstrapper,
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("unexpected mail-sentinel register call");
        },
      },
      preflightChecker: fakePreflightChecker,
      imapTester: fakeImapTester,
      matrixProvisioner: fakeMatrixProvisioner,
    });

    try {
      const started = await service.startInstall(buildInstallRequest());
      const finished = await waitForJob(service, started.job.jobId);

      expect(finished.job.state).toBe("failed");
      expect(finished.job.steps[0]?.id).toBe("preflight");
      expect(finished.job.steps[0]?.state).toBe("succeeded");
      expect(finished.job.steps[1]?.id).toBe("openclaw_bootstrap_cli");
      expect(finished.job.steps[1]?.state).toBe("succeeded");
      expect(finished.job.steps[2]?.id).toBe("openclaw_bundled_plugin_tools");
      expect(finished.job.steps[3]?.id).toBe("imap_validate");
      expect(finished.job.steps[3]?.state).toBe("warned");
      expect(finished.job.steps[3]?.error?.code).toBe("IMAP_TEST_FAILED");

      const stored = await service.getInstallJob(started.job.jobId);
      expect(stored.job.jobId).toBe(started.job.jobId);
      expect(stored.job.state).toBe("failed");

      // An unknown / stale jobId must throw a typed INSTALL_JOB_NOT_FOUND
      // error so the wizard can clear the localStorage jobId on rehydrate
      // instead of looping on a generic API error.
      await expect(service.getInstallJob("job_does-not-exist")).rejects.toMatchObject({
        code: "INSTALL_JOB_NOT_FOUND",
        retryable: false,
        details: { jobId: "job_does-not-exist" },
      });

      const files = await readdir(paths.installJobsDir);
      expect(files.some((name) => name.includes(started.job.jobId))).toBe(true);
      expect(preflightCalls).toBe(1);
      expect(ensureInstalledCalls).toHaveLength(1);
      expect(imapTestCalls).toBe(1);
      expect(matrixProvisionCalls).toBe(1);
      expect(ensureInstalledCalls[0]).toMatchObject({
        version: SOVEREIGN_PINNED_OPENCLAW_VERSION,
        noOnboard: true,
        noPrompt: true,
        forceReinstall: false,
        skipIfCompatibleInstalled: true,
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("runs through bots_configure and fails at smoke_checks when matrix probe fails", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    let matrixProvisionCalls = 0;
    let failMatrixProvision = false;
    let matrixBootstrapAccountCalls = 0;
    let matrixBootstrapRoomCalls = 0;
    let gatewayInstallCalls = 0;
    let gatewayInstallForceArg: boolean | undefined;
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async (options) => {
          gatewayInstallCalls += 1;
          gatewayInstallForceArg = options?.force;
        },
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert --id mail-sentinel",
          cronCommand: "openclaw cron add --name mail-sentinel-poll --every 5m",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => {
          matrixProvisionCalls += 1;
          if (failMatrixProvision) {
            throw new Error("simulated pre-config failure");
          }
          return {
            projectDir: join(tempRoot, "matrix"),
            composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
            accessMode: "direct",
            homeserverDomain: req.matrix.homeserverDomain,
            publicBaseUrl: req.matrix.publicBaseUrl,
            adminBaseUrl: "http://127.0.0.1:8008",
            federationEnabled: req.matrix.federationEnabled ?? false,
            tlsMode: "local-dev",
            passthrough: false,
          };
        },
        bootstrapAccounts: async () => {
          matrixBootstrapAccountCalls += 1;
          return {
            operator: {
              localpart: "operator",
              userId: "@operator:matrix.example.org",
              passwordSecretRef: "file:/tmp/operator.password",
              accessToken: "operator-token",
            },
            bot: {
              localpart: "mail-sentinel",
              userId: "@mail-sentinel:matrix.example.org",
              passwordSecretRef: "file:/tmp/mail-sentinel.password",
              accessToken: "bot-token",
            },
          };
        },
        bootstrapRoom: async (req) => {
          matrixBootstrapRoomCalls += 1;
          return {
            roomId: "!alerts:matrix.example.org",
            roomName: req.matrix.alertRoomName ?? "Sovereign Alerts",
          };
        },
        test: async (req) => ({
          ok: false,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
    });

    try {
      const requestPath = join(dirname(paths.configPath), "install-request.json");
      await mkdir(dirname(requestPath), { recursive: true });
      const priorRequest = `${JSON.stringify(buildInstallRequest(), null, 2)}\n`;
      await writeFile(requestPath, priorRequest, "utf8");
      failMatrixProvision = true;
      const earlyFailure = await service.startInstall(buildInstallRequest());
      const failedEarly = await waitForJob(service, earlyFailure.job.jobId);
      expect(failedEarly.job.state).toBe("failed");
      expect(failedEarly.job.currentStepId).toBe("matrix_provision");
      expect(await readFile(requestPath, "utf8")).toBe(priorRequest);
      failMatrixProvision = false;

      const installRequest = buildInstallRequest();
      installRequest.imap = {
        protocol: "pop3",
        host: "pop.example.org",
        port: 995,
        tls: true,
        username: "operator@example.org",
        password: "imap-inline-password",
        mailbox: "INBOX",
      };
      installRequest.operator = {
        username: "operator",
        password: "operator-inline-password",
      };
      const started = await service.startInstall(installRequest);
      const finished = await waitForJob(service, started.job.jobId);

      expect(finished.job.state).toBe("failed");
      expect(matrixProvisionCalls).toBe(2);
      expect(matrixBootstrapAccountCalls).toBe(1);
      expect(matrixBootstrapRoomCalls).toBe(1);
      expect(gatewayInstallCalls).toBe(1);
      expect(gatewayInstallForceArg).toBe(false);

      const stepStates = Object.fromEntries(
        finished.job.steps.map((step) => [step.id, step.state]),
      );
      expect(stepStates.preflight).toBe("succeeded");
      expect(stepStates.prepare_docker_runtime).toBe("succeeded");
      expect(stepStates.openclaw_bootstrap_cli).toBe("succeeded");
      expect(stepStates.imap_validate).toBe("succeeded");
      expect(stepStates.matrix_provision).toBe("succeeded");
      expect(stepStates.matrix_bootstrap_accounts).toBe("succeeded");
      expect(stepStates.matrix_bootstrap_room).toBe("succeeded");
      expect(stepStates.openclaw_gateway_service_install).toBe("succeeded");
      expect(stepStates.openclaw_configure).toBe("succeeded");
      expect(stepStates.bots_configure).toBe("succeeded");
      expect(stepStates.smoke_checks).toBe("failed");
      expect(stepStates.test_alert).toBe("pending");

      const stored = await service.getInstallJob(started.job.jobId);
      expect(stored.error?.code).toBe("SMOKE_CHECKS_FAILED");
      expect(stored.job.currentStepId).toBe("smoke_checks");

      const writtenConfigRaw = await readFile(paths.configPath, "utf8");
      const writtenConfig = JSON.parse(writtenConfigRaw) as {
        openclaw?: { requestedVersion?: string };
        matrix?: {
          alertRoom?: { roomId?: string };
          bot?: { accessTokenSecretRef?: string };
        };
      };
      expect(writtenConfig.openclaw?.requestedVersion).toBe(SOVEREIGN_PINNED_OPENCLAW_VERSION);
      expect(writtenConfig.matrix?.alertRoom?.roomId).toBe("!alerts:matrix.example.org");
      expect(writtenConfig.matrix?.bot?.accessTokenSecretRef?.startsWith("file:")).toBe(true);
      expect((writtenConfig as { imap?: { protocol?: string } }).imap?.protocol).toBe("pop3");

      const savedRequestRaw = await readFile(requestPath, "utf8");
      expect(savedRequestRaw).not.toContain("imap-inline-password");
      expect(savedRequestRaw).not.toContain("sk-or-test");
      expect(savedRequestRaw).not.toContain("operator-inline-password");
      const savedRequest = JSON.parse(savedRequestRaw) as InstallRequest;
      const imapSecretRef = `file:${join(paths.secretsDir, "imap-password")}`;
      const openrouterSecretRef = `file:${join(paths.secretsDir, "openrouter-api-key")}`;
      expect(savedRequest.imap?.secretRef).toBe(imapSecretRef);
      expect(savedRequest.openrouter.secretRef).toBe(openrouterSecretRef);
      expect(savedRequest.operator).toEqual({ username: "operator" });
      expect(
        savedRequest.bots?.instances?.some((entry) => entry.packageId === "mail-sentinel"),
      ).toBe(true);
      expect(await readFile(imapSecretRef.slice("file:".length), "utf8")).toBe(
        "imap-inline-password\n",
      );
      expect(await readFile(openrouterSecretRef.slice("file:".length), "utf8")).toBe(
        "sk-or-test\n",
      );
      const requestStat = await stat(requestPath);
      const configStat = await stat(paths.configPath);
      expect(requestStat.mode & 0o777).toBe(0o640);
      expect({ uid: requestStat.uid, gid: requestStat.gid }).toEqual({
        uid: configStat.uid,
        gid: configStat.gid,
      });

      const previousRequest = savedRequestRaw;
      const requestWriter = vi
        .spyOn(
          service as unknown as {
            writeSavedInstallRequest: (request: InstallRequest) => Promise<string>;
          },
          "writeSavedInstallRequest",
        )
        .mockRejectedValueOnce(new Error("simulated canonical request write failure"));
      const retry = await service.startInstall(installRequest);
      const failedRetry = await waitForJob(service, retry.job.jobId);
      expect(failedRetry.job.state).toBe("failed");
      expect(failedRetry.job.currentStepId).toBe("openclaw_configure");
      expect(await readFile(requestPath, "utf8")).toBe(previousRequest);
      requestWriter.mockRestore();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("completes install flow through test_alert when smoke checks and alert delivery pass", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    let matrixTestCalls = 0;
    const matrixProbeUrls: string[] = [];
    const observedMatrixUrls: string[] = [];
    let sentMessageBody = "";
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "2026.3.13",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert --id mail-sentinel",
          cronCommand: "openclaw cron add --name mail-sentinel-poll --every 5m",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: "http://matrix.example.org",
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:matrix.example.org",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => {
          matrixTestCalls += 1;
          matrixProbeUrls.push(req.publicBaseUrl);
          return {
            ok: true,
            homeserverUrl: req.publicBaseUrl,
            checks: [],
          };
        },
      },
      fetchImpl: async (url, init) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url, init);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        if (!url.includes("/_matrix/client/v3/rooms/")) {
          return new Response("not found", { status: 404 });
        }
        observedMatrixUrls.push(url);
        sentMessageBody = typeof init?.body === "string" ? init.body : "";
        return new Response(JSON.stringify({ event_id: "$evt1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    try {
      const started = await service.startInstall(buildInstallRequest());
      const finished = await waitForJob(service, started.job.jobId);

      expect(finished.job.state).toBe("succeeded");
      expect(matrixTestCalls).toBe(1);

      const stepStates = Object.fromEntries(
        finished.job.steps.map((step) => [step.id, step.state]),
      );
      expect(stepStates.preflight).toBe("succeeded");
      expect(stepStates.openclaw_bootstrap_cli).toBe("succeeded");
      expect(stepStates.imap_validate).toBe("succeeded");
      expect(stepStates.matrix_provision).toBe("succeeded");
      expect(stepStates.matrix_bootstrap_accounts).toBe("succeeded");
      expect(stepStates.matrix_bootstrap_room).toBe("succeeded");
      expect(stepStates.openclaw_gateway_service_install).toBe("succeeded");
      expect(stepStates.openclaw_configure).toBe("succeeded");
      expect(stepStates.bots_configure).toBe("succeeded");
      expect(stepStates.smoke_checks).toBe("succeeded");
      expect(stepStates.test_alert).toBe("succeeded");
      expect(matrixProbeUrls).toEqual(["http://127.0.0.1:8008"]);
      expect(observedMatrixUrls).toHaveLength(2);
      expect(observedMatrixUrls.every((url) => url.startsWith("http://127.0.0.1:8008/"))).toBe(
        true,
      );
      expect(sentMessageBody).toContain("Hello from Mail Sentinel");

      const stored = await service.getInstallJob(started.job.jobId);
      expect(stored.job.state).toBe("succeeded");
      expect(stored.error).toBeUndefined();

      const registrationRaw = await readFile(
        join(paths.stateDir, "mail-sentinel", "registration.json"),
        "utf8",
      );
      const registration = JSON.parse(registrationRaw) as { agentId?: string };
      expect(registration.agentId).toBe("mail-sentinel");

      const runtimeConfigStat = await stat(paths.configPath);
      expect(runtimeConfigStat.mode & 0o777).toBe(0o644);

      const openclawConfigRaw = await readFile(
        join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
        "utf8",
      );
      const openclawConfig = JSON.parse(openclawConfigRaw) as {
        generatedAt?: string;
        source?: string;
        profileRef?: string;
        matrix?: unknown;
        session?: {
          dmScope?: string;
        };
        cron?: { enabled?: boolean; jobs?: unknown };
        agents?: {
          list?: Array<{
            id?: string;
            workspace?: string;
            tools?: {
              allow?: string[];
              deny?: string[];
              exec?: {
                host?: string;
                security?: string;
                ask?: string;
              };
            };
          }>;
          defaults?: {
            model?: string;
            workspace?: string;
            models?: Record<string, { params?: { provider?: Record<string, unknown> } }>;
          };
        };
        tools?: unknown;
        browser?: unknown;
        discovery?: unknown;
        plugins?: {
          allow?: string[];
          entries?: Record<string, { enabled?: boolean; config?: unknown }>;
        };
        channels?: {
          matrix?: {
            enabled?: boolean;
            homeserver?: string;
            threadReplies?: string;
            userId?: string;
            defaultAccount?: string;
            dm?: { enabled?: boolean; policy?: string; allowFrom?: string[] };
            groupAllowFrom?: string[];
            groups?: Record<string, { allow?: boolean; users?: string[] }>;
            accounts?: Record<
              string,
              {
                userId?: string;
                homeserver?: string;
                accessToken?: string;
                groupPolicy?: string;
                groupAllowFrom?: string[];
                dm?: { enabled?: boolean; policy?: string; allowFrom?: string[] };
                groups?: Record<string, { autoReply?: boolean; requireMention?: boolean }>;
              }
            >;
          };
        };
      };
      expect(openclawConfig.generatedAt).toBeUndefined();
      expect(openclawConfig.source).toBeUndefined();
      expect(openclawConfig.profileRef).toBeUndefined();
      expect(openclawConfig.matrix).toBeUndefined();
      expect(openclawConfig.session?.dmScope).toBe("per-channel-peer");
      expect(openclawConfig.cron?.enabled).toBe(true);
      expect(openclawConfig.cron?.jobs).toBeUndefined();
      expect(openclawConfig.plugins?.allow).toEqual(
        expect.arrayContaining(["matrix", "lobster", "llm-task"]),
      );
      expect(openclawConfig.plugins?.entries?.matrix?.enabled).toBe(true);
      expect(openclawConfig.plugins?.entries?.matrix?.config).toBeUndefined();
      expect(openclawConfig.plugins?.entries?.lobster?.enabled).toBe(true);
      expect(openclawConfig.plugins?.entries?.["llm-task"]?.enabled).toBe(true);
      expect(openclawConfig.channels?.matrix?.enabled).toBe(true);
      // Top-level homeserver is intentionally absent under modern OpenClaw
      // shape; per-account homeservers live under accounts.<id>.homeserver.
      // Setting it at the top would trigger doctor's single-account
      // migration prompt and block subsequent CLI calls.
      expect(openclawConfig.channels?.matrix?.homeserver).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.threadReplies).toBe("always");
      expect(openclawConfig.channels?.matrix?.userId).toBeUndefined();
      // Top-level dm/groupPolicy/groupAllowFrom/groups are intentionally
      // absent — modern OpenClaw expects them per-account. Per-account
      // assertions below cover the behavior.
      expect(openclawConfig.channels?.matrix?.dm).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.groupAllowFrom).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.groups).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.defaultAccount).toBe("mail-sentinel");
      expect(Object.keys(openclawConfig.channels?.matrix?.accounts ?? {}).sort()).toEqual([
        "mail-sentinel",
      ]);
      expect(openclawConfig.channels?.matrix?.accounts?.["mail-sentinel"]?.userId).toBe(
        "@mail-sentinel:matrix.example.org",
      );
      expect(openclawConfig.channels?.matrix?.accounts?.["mail-sentinel"]?.dm).toEqual({
        enabled: true,
        policy: "allowlist",
        allowFrom: ["@operator:matrix.example.org"],
      });
      expect(openclawConfig.channels?.matrix?.accounts?.["mail-sentinel"]?.groupPolicy).toBe(
        "allowlist",
      );
      expect(openclawConfig.channels?.matrix?.accounts?.["mail-sentinel"]?.groupAllowFrom).toEqual([
        "@operator:matrix.example.org",
      ]);
      expect(
        openclawConfig.channels?.matrix?.accounts?.["mail-sentinel"]?.groups?.[
          "!alerts:matrix.example.org"
        ],
      ).toEqual(
        expect.objectContaining({
          autoReply: true,
          requireMention: false,
        }),
      );
      expect(openclawConfig.channels?.matrix?.accounts?.["mail-sentinel"]?.groups?.["*"]).toEqual(
        expect.objectContaining({
          autoReply: true,
          requireMention: false,
        }),
      );

      expect(
        openclawConfig.agents?.list?.every((entry) => Object.hasOwn(entry, "matrix") === false),
      ).toBe(true);
      // Mail Sentinel's tool template opts into exec (allowedCommands) and
      // lobster/llm-task (openclawToolNames); every other default-denied tool
      // stays denied, and elevated access is never granted per agent.
      expect(openclawConfig.agents?.list).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "mail-sentinel",
            model: "openrouter/qwen/qwen-2.5-32b-instruct",
            tools: {
              allow: ["exec", "llm-task", "lobster", "session_status"],
              deny: ["process", "browser", "web_fetch", "web_search"],
              exec: {
                host: "gateway",
                security: "allowlist",
                ask: "off",
              },
            },
          }),
        ]),
      );
      expect(JSON.stringify(openclawConfig.agents?.list)).not.toContain("elevated");
      expect(openclawConfig.tools).toEqual({
        deny: ["process", "browser", "web_fetch", "web_search"],
        elevated: { enabled: false },
        fs: { workspaceOnly: true },
      });
      expect(openclawConfig.browser).toEqual({ enabled: false });
      expect(openclawConfig.discovery).toEqual({ mdns: { mode: "off" } });
      expect(openclawConfig.agents?.defaults?.model).toBe("openrouter/qwen/qwen-2.5-7b-instruct");
      // Strict OpenRouter privacy routing is the default and reaches the
      // request body via agents.defaults.models[<model>].params.provider,
      // for the default model and for mail-sentinel's own model alike.
      expect(openclawConfig.agents?.defaults?.models).toEqual({
        "openrouter/qwen/qwen-2.5-7b-instruct": {
          params: {
            provider: { data_collection: "deny", zdr: true, allow_fallbacks: false },
          },
        },
        "openrouter/qwen/qwen-2.5-32b-instruct": {
          params: {
            provider: { data_collection: "deny", zdr: true, allow_fallbacks: false },
          },
        },
      });
      // llm-task runs in a dedicated empty workspace so no bootstrap files
      // (AGENTS.md / SOUL.md / TOOLS.md / USER.md / MEMORY.md) get injected.
      const llmTaskWorkspaceDir = join(paths.openclawServiceHome, "llm-task-workspace");
      expect(openclawConfig.agents?.defaults?.workspace).toBe(llmTaskWorkspaceDir);
      const llmTaskWorkspaceStat = await stat(llmTaskWorkspaceDir);
      expect(llmTaskWorkspaceStat.isDirectory()).toBe(true);
      expect(llmTaskWorkspaceStat.mode & 0o777).toBe(0o750);
      expect(await readdir(llmTaskWorkspaceDir)).toEqual([]);
      expect(
        openclawConfig.agents?.list?.some((entry) => entry.workspace === llmTaskWorkspaceDir),
      ).toBe(false);

      const runtimeConfigRaw = await readFile(paths.configPath, "utf8");
      const runtimeConfig = JSON.parse(runtimeConfigRaw) as {
        openclawProfile?: {
          session?: {
            dmScope?: string;
          };
        };
      };
      expect(runtimeConfig.openclawProfile?.session?.dmScope).toBe("per-channel-peer");

      const mailSentinelToolsRaw = await readFile(
        join(paths.stateDir, "mail-sentinel", "workspace", "TOOLS.md"),
        "utf8",
      );
      expect(mailSentinelToolsRaw).toContain(
        "Use only the documented OpenClaw tools or CLI commands listed below.",
      );
      expect(mailSentinelToolsRaw).toContain(
        `${join(paths.stateDir, "mail-sentinel", "workspace", "bin", "mail-sentinel.js")} scan --instance mail-sentinel-core --json`,
      );
      expect(mailSentinelToolsRaw).toContain(
        `${join(paths.stateDir, "mail-sentinel", "workspace", "bin", "mail-sentinel.js")} list-alerts --instance mail-sentinel-core --view today --json`,
      );
      expect(mailSentinelToolsRaw).toContain("openclaw-tool: `lobster`");
      expect(mailSentinelToolsRaw).toContain("openclaw-tool: `llm-task`");
      expect((await service.getPendingMigrations()).pending).toEqual([]);
      const reconfigured = await service.reconfigureImap({
        imap: {
          protocol: "pop3",
          host: "pop.example.org",
          port: 995,
          tls: true,
          username: "operator@example.org",
          password: "new-password",
        },
      });
      expect(reconfigured.job).toBeDefined();
      if (reconfigured.job === undefined) {
        throw new Error("Reconfiguration did not start an install job");
      }
      const reapplied = await waitForJob(service, reconfigured.job.jobId);
      expect(reapplied.job.state).toBe("succeeded");
      const reconfiguredRuntime = JSON.parse(await readFile(paths.configPath, "utf8")) as {
        imap?: { protocol?: string };
      };
      expect(reconfiguredRuntime.imap?.protocol).toBe("pop3");
      const canonicalRequest = JSON.parse(
        await readFile(join(dirname(paths.configPath), "install-request.json"), "utf8"),
      ) as InstallRequest;
      expect(canonicalRequest.imap?.protocol).toBe("pop3");
      expect((await service.getPendingMigrations()).pending).toEqual([]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps a held earlier OpenClaw on its own config shape after its CLI stops answering", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    const execCalls: string[] = [];
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        // The kept CLI answered the bootstrap step, then stopped answering, so
        // the config shape falls back to the version the step recorded.
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "2026.3.13",
          installMethod: "npm_fallback",
          reinstalled: false,
          held: true,
        }),
      },
      execRunner: {
        run: async (input: ExecInput): Promise<ExecResult> => {
          const command = [input.command, ...(input.args ?? [])].join(" ");
          execCalls.push(command);
          return (
            maybeHandleInstalledLobsterExec(input) ??
            handleExecApprovalsExec(command) ?? { command, exitCode: 0, stdout: "", stderr: "" }
          );
        },
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert --id mail-sentinel",
          cronCommand: "openclaw cron add --name mail-sentinel-poll --every 5m",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: "http://matrix.example.org",
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:matrix.example.org",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({ ok: true, homeserverUrl: req.publicBaseUrl, checks: [] }),
      },
      fetchImpl: async (url, init) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url, init);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        if (!url.includes("/_matrix/client/v3/rooms/")) {
          return new Response("not found", { status: 404 });
        }
        return new Response(JSON.stringify({ event_id: "$evt1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    try {
      const started = await service.startInstall(buildInstallRequest());
      const finished = await waitForJob(service, started.job.jobId);

      const stepStates = Object.fromEntries(
        finished.job.steps.map((step) => [step.id, step.state]),
      );
      expect(stepStates.openclaw_bootstrap_cli).toBe("succeeded");
      expect(stepStates.openclaw_configure).toBe("succeeded");

      const writtenConfig = JSON.parse(await readFile(paths.configPath, "utf8")) as {
        openclaw?: { requestedVersion?: string };
      };
      expect(writtenConfig.openclaw?.requestedVersion).toBe("2026.3.13");

      const openclawConfig = JSON.parse(
        await readFile(join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"), "utf8"),
      ) as { agents?: { list?: unknown; entries?: unknown } };
      expect(Array.isArray(openclawConfig.agents?.list)).toBe(true);
      expect(openclawConfig.agents?.entries).toBeUndefined();

      expect(execCalls.filter((command) => /\bplugins install\b/.test(command))).toEqual([]);
      expect(execCalls.filter((command) => /\bdoctor\b/.test(command))).toEqual([]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("renders the OpenClaw 2026.8 config shape when 2026.8 is installed", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    let matrixTestCalls = 0;
    const matrixProbeUrls: string[] = [];
    const observedMatrixUrls: string[] = [];
    let sentMessageBody = "";
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "2026.8.35",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert --id mail-sentinel",
          cronCommand: "openclaw cron add --name mail-sentinel-poll --every 5m",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: "http://matrix.example.org",
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:matrix.example.org",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => {
          matrixTestCalls += 1;
          matrixProbeUrls.push(req.publicBaseUrl);
          return {
            ok: true,
            homeserverUrl: req.publicBaseUrl,
            checks: [],
          };
        },
      },
      fetchImpl: async (url, init) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url, init);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        if (!url.includes("/_matrix/client/v3/rooms/")) {
          return new Response("not found", { status: 404 });
        }
        observedMatrixUrls.push(url);
        sentMessageBody = typeof init?.body === "string" ? init.body : "";
        return new Response(JSON.stringify({ event_id: "$evt1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    try {
      const started = await service.startInstall(buildInstallRequest());
      const finished = await waitForJob(service, started.job.jobId);

      expect(finished.job.state).toBe("succeeded");
      expect(matrixTestCalls).toBe(1);

      const stepStates = Object.fromEntries(
        finished.job.steps.map((step) => [step.id, step.state]),
      );
      expect(stepStates.preflight).toBe("succeeded");
      expect(stepStates.openclaw_bootstrap_cli).toBe("succeeded");
      expect(stepStates.imap_validate).toBe("succeeded");
      expect(stepStates.matrix_provision).toBe("succeeded");
      expect(stepStates.matrix_bootstrap_accounts).toBe("succeeded");
      expect(stepStates.matrix_bootstrap_room).toBe("succeeded");
      expect(stepStates.openclaw_gateway_service_install).toBe("succeeded");
      expect(stepStates.openclaw_configure).toBe("succeeded");
      expect(stepStates.bots_configure).toBe("succeeded");
      expect(stepStates.smoke_checks).toBe("succeeded");
      expect(stepStates.test_alert).toBe("succeeded");
      expect(matrixProbeUrls).toEqual(["http://127.0.0.1:8008"]);
      expect(observedMatrixUrls).toHaveLength(2);
      expect(observedMatrixUrls.every((url) => url.startsWith("http://127.0.0.1:8008/"))).toBe(
        true,
      );
      expect(sentMessageBody).toContain("Hello from Mail Sentinel");

      const stored = await service.getInstallJob(started.job.jobId);
      expect(stored.job.state).toBe("succeeded");
      expect(stored.error).toBeUndefined();

      const registrationRaw = await readFile(
        join(paths.stateDir, "mail-sentinel", "registration.json"),
        "utf8",
      );
      const registration = JSON.parse(registrationRaw) as { agentId?: string };
      expect(registration.agentId).toBe("mail-sentinel");

      const runtimeConfigStat = await stat(paths.configPath);
      expect(runtimeConfigStat.mode & 0o777).toBe(0o644);

      const openclawConfigRaw = await readFile(
        join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
        "utf8",
      );
      const openclawConfig = JSON.parse(openclawConfigRaw) as {
        meta?: unknown;
        agents?: {
          list?: unknown;
          ownership?: string;
          defaults?: Record<string, unknown>;
          entries?: Record<string, { default?: unknown; skills?: unknown; tools?: unknown }>;
        };
        bindings?: unknown[];
        plugins?: { allow?: string[]; entries?: Record<string, unknown> };
        channels?: {
          matrix?: { accounts?: Record<string, { network?: unknown; groups?: unknown }> };
        };
        tools?: { deny?: string[]; web?: unknown };
        skills?: unknown;
        memory?: unknown;
        update?: unknown;
        models?: unknown;
      };
      expect(finished.job.state).toBe("succeeded");
      expect(openclawConfig.meta).toEqual({ migrations: { modelPolicyAllowlist: true } });
      expect(openclawConfig.agents?.list).toBeUndefined();
      expect(openclawConfig.agents?.ownership).toBe("explicit");
      const entries = openclawConfig.agents?.entries ?? {};
      expect(Object.keys(entries)).toEqual(["mail-sentinel"]);
      expect(Object.values(entries).every((entry) => entry.default === undefined)).toBe(true);
      expect(entries["mail-sentinel"]?.tools).toEqual({
        allow: ["exec", "llm-task", "lobster", "session_status"],
        deny: ["process", "browser", "web_fetch", "web_search"],
        exec: { host: "gateway", mode: "allowlist" },
      });
      expect(openclawConfig.agents?.defaults).toEqual(
        expect.objectContaining({
          modelPolicy: {
            allow: [
              "openrouter/qwen/qwen-2.5-7b-instruct",
              "openrouter/qwen/qwen-2.5-32b-instruct",
            ],
          },
          heartbeat: { every: "0m" },
          systemAgent: { agentId: "mail-sentinel" },
        }),
      );
      expect(openclawConfig.bindings).toEqual(
        expect.arrayContaining([
          { agentId: "mail-sentinel", match: { channel: "matrix", accountId: "*" } },
        ]),
      );
      expect(openclawConfig.plugins?.allow).toEqual(expect.arrayContaining(["openrouter"]));
      expect(openclawConfig.plugins?.entries?.openrouter).toEqual({ enabled: true });
      expect(openclawConfig.plugins?.entries?.["llm-task"]).toEqual({
        enabled: true,
        config: {
          defaultProvider: "openrouter",
          defaultModel: "qwen/qwen-2.5-7b-instruct",
          timeoutMs: 30_000,
        },
        llm: {
          allowModelOverride: true,
          allowAuthProfileOverride: false,
          allowedCompletionModels: ["openrouter/qwen/qwen-2.5-7b-instruct"],
        },
      });
      const account = openclawConfig.channels?.matrix?.accounts?.["mail-sentinel"];
      expect(account?.network).toEqual({ dangerouslyAllowPrivateNetwork: true });
      expect(JSON.stringify(account?.groups)).not.toContain('"allow"');
      expect(openclawConfig.tools?.web).toEqual({ search: { enabled: false } });
      expect(openclawConfig.tools?.deny).toEqual(
        expect.arrayContaining(["web_search", "code_execution", "terminal", "x_search"]),
      );
      expect(openclawConfig.skills).toEqual({ workshop: { autonomous: { mode: "off" } } });
      expect(openclawConfig.memory).toEqual({ search: { enabled: false } });
      expect(openclawConfig.update).toEqual({ checkOnStart: false });
      expect(openclawConfig.models).toEqual({ catalogRefresh: { enabled: false } });

      // Status reads the keyed roster: the managed agent is still found.
      const status = await service.getStatus();
      expect(status.openclaw.agentPresent).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("renders bot-repo tool templates and per-bot model overrides for bitcoin-skill-match", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "2026.3.13",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async (input) => ({
          agentId: input.agentId,
          workspaceDir: input.workspaceDir,
          agentCommand: `openclaw agents upsert --id ${input.agentId}`,
          ...(input.cron === undefined
            ? {}
            : {
                cronJobId: input.cron.id,
                cronCommand: `openclaw cron add --name ${input.cron.id}`,
              }),
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: "http://matrix.example.org",
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator-password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "bitcoin-skill-match",
            userId: "@bitcoin-skill-match:matrix.example.org",
            passwordSecretRef: "file:/tmp/bitcoin-password",
            accessToken: "bitcoin-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      fetchImpl: async (url, init) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url, init);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        if (!url.includes("/_matrix/client/v3/rooms/")) {
          return new Response("not found", { status: 404 });
        }
        return new Response(JSON.stringify({ event_id: "$evt-bitcoin" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    try {
      const req = buildInstallRequest();
      req.bots = {
        selected: ["bitcoin-skill-match"],
        config: {
          "bitcoin-skill-match": {
            model: "openai/gpt-5-mini",
            statePath: "data/community-state.json",
            statePolicyPath: "data/community-state.policy.json",
            stateAuditPath: "data/community-state.audit.jsonl",
          },
        },
      };

      const started = await service.startInstall(req);
      const finished = await waitForJob(service, started.job.jobId);
      expect(finished.job.state).toBe("succeeded");

      const openclawConfigRaw = await readFile(
        join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
        "utf8",
      );
      const openclawConfig = JSON.parse(openclawConfigRaw) as {
        plugins?: {
          allow?: string[];
          load?: {
            paths?: string[];
          };
          entries?: Record<string, { enabled?: boolean }>;
        };
        agents?: {
          list?: Array<{
            id?: string;
            model?: string;
            tools?: {
              allow?: string[];
              deny?: string[];
            };
          }>;
        };
        tools?: { deny?: string[] };
      };
      expect(openclawConfig.plugins?.allow).toEqual(
        expect.arrayContaining(["matrix", "guarded-json-state"]),
      );
      expect(openclawConfig.plugins?.load?.paths).toEqual(
        expect.arrayContaining([
          join(paths.openclawServiceHome, ".openclaw", "extensions", "guarded-json-state"),
        ]),
      );
      expect(openclawConfig.plugins?.entries?.["guarded-json-state"]?.enabled).toBe(true);
      expect(openclawConfig.agents?.list).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "bitcoin-skill-match",
            model: "openrouter/openai/gpt-5-mini",
            tools: expect.objectContaining({
              allow: expect.arrayContaining(["session_status", "guarded_json_state"]),
            }),
          }),
        ]),
      );
      const bitcoinAgent = openclawConfig.agents?.list?.find(
        (entry) => entry.id === "bitcoin-skill-match",
      );
      expect(bitcoinAgent?.tools?.allow).not.toEqual(
        expect.arrayContaining(["read", "write", "edit", "exec"]),
      );
      expect(bitcoinAgent?.tools?.deny).toEqual([
        "exec",
        "process",
        "lobster",
        "browser",
        "web_fetch",
        "web_search",
      ]);
      expect(openclawConfig.tools?.deny).toEqual(bitcoinAgent?.tools?.deny);

      const runtimeConfigRaw = await readFile(paths.configPath, "utf8");
      const runtimeConfig = JSON.parse(runtimeConfigRaw) as {
        openclawProfile?: {
          agents?: Array<{ id?: string; model?: string }>;
        };
        templates?: {
          installed?: Array<{
            kind?: string;
            id?: string;
            version?: string;
            source?: string;
          }>;
        };
      };
      expect(runtimeConfig.openclawProfile?.agents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "bitcoin-skill-match",
            model: "openai/gpt-5-mini",
          }),
        ]),
      );
      expect(runtimeConfig.templates?.installed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "tool",
            id: "guarded-json-state",
            version: "1.0.0",
            source: "bot-repo",
          }),
        ]),
      );

      const toolsRaw = await readFile(
        join(paths.stateDir, "bitcoin-skill-match", "workspace", "TOOLS.md"),
        "utf8",
      );
      expect(toolsRaw).toContain("template: `guarded-json-state@1.0.0`");
      expect(toolsRaw).toContain("openclaw-tool: `guarded_json_state`");
      expect(toolsRaw).toContain(
        "resolves the current Matrix sender from the active OpenClaw session",
      );
      expect(toolsRaw).toContain("normalizes a single scalar into a one-item array");
      await expect(
        readFile(
          join(
            paths.openclawServiceHome,
            ".openclaw",
            "extensions",
            "guarded-json-state",
            "index.js",
          ),
          "utf8",
        ),
      ).resolves.toEqual(expect.stringContaining('const TOOL_NAME = "guarded_json_state"'));
      await expect(
        readFile(
          join(
            paths.openclawServiceHome,
            ".openclaw",
            "extensions",
            "guarded-json-state",
            "index.js",
          ),
          "utf8",
        ),
      ).resolves.toEqual(expect.stringContaining("api.registerTool(\n    (toolContext) => ({"));
      await expect(
        readFile(
          join(
            paths.openclawServiceHome,
            ".openclaw",
            "extensions",
            "guarded-json-state",
            "index.js",
          ),
          "utf8",
        ),
      ).resolves.toEqual(
        expect.stringContaining("resolveGuardedJsonStateToolContext(toolContext ?? {})"),
      );
      await expect(
        readFile(
          join(
            paths.openclawServiceHome,
            ".openclaw",
            "extensions",
            "guarded-json-state",
            "index.js",
          ),
          "utf8",
        ),
      ).resolves.not.toContain("\\`");
      await expect(
        readFile(
          join(
            paths.openclawServiceHome,
            ".openclaw",
            "extensions",
            "guarded-json-state",
            "index.js",
          ),
          "utf8",
        ),
      ).resolves.not.toContain("ctx.cwd");
      await expect(
        readFile(
          join(
            paths.openclawServiceHome,
            ".openclaw",
            "extensions",
            "guarded-json-state",
            "index.js",
          ),
          "utf8",
        ),
      ).resolves.not.toContain("sessionManager");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("fails install during bots_configure when the OpenClaw matrix plugin is broken", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    let pluginEnableCalls = 0;
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert --id mail-sentinel",
          cronCommand: "openclaw cron add --name mail-sentinel-poll --every 5m",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: req.matrix.publicBaseUrl,
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:matrix.example.org",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          const lobsterResult = maybeHandleInstalledLobsterExec(input);
          if (lobsterResult !== null) {
            return lobsterResult;
          }
          if (serialized === "openclaw plugins enable matrix") {
            pluginEnableCalls += 1;
            return {
              command: serialized,
              exitCode: 1,
              stdout: "",
              stderr:
                "[plugins] matrix failed to load from /usr/lib/node_modules/openclaw/extensions/matrix/index.ts: Error: Cannot find module '/usr/lib/node_modules/openclaw/dist/plugin-sdk/index.js/keyed-async-queue'\nUnknown channel \"matrix\".",
            };
          }
          return {
            command: serialized,
            exitCode: 0,
            stdout: "ok",
            stderr: "",
          };
        },
      },
      fetchImpl: async (url) => {
        if (url.includes("/_matrix/client/v3/rooms/")) {
          return new Response(JSON.stringify({ event_id: "$evt1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const started = await service.startInstall(buildInstallRequest());
      const finished = await waitForJob(service, started.job.jobId);

      expect(pluginEnableCalls).toBe(1);
      expect(finished.job.state).toBe("failed");

      const stepStates = Object.fromEntries(
        finished.job.steps.map((step) => [step.id, step.state]),
      );
      expect(stepStates.preflight).toBe("succeeded");
      expect(stepStates.openclaw_bootstrap_cli).toBe("succeeded");
      expect(stepStates.imap_validate).toBe("succeeded");
      expect(stepStates.matrix_provision).toBe("succeeded");
      expect(stepStates.matrix_bootstrap_accounts).toBe("succeeded");
      expect(stepStates.matrix_bootstrap_room).toBe("succeeded");
      expect(stepStates.openclaw_gateway_service_install).toBe("succeeded");
      expect(stepStates.openclaw_configure).toBe("succeeded");
      expect(stepStates.bots_configure).toBe("failed");
      expect(stepStates.smoke_checks).toBe("pending");

      const stored = await service.getInstallJob(started.job.jobId);
      expect(stored.error?.code).toBe("MANAGED_AGENT_REGISTER_FAILED");
      expect(stored.job.currentStepId).toBe("bots_configure");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("migrates legacy core-pinned bot templates during update installs", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    await writeRuntimeArtifacts(paths);
    await writeLegacyCorePinnedMailSentinelTemplate(paths);

    const observedMatrixUrls: string[] = [];
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert --id mail-sentinel",
          cronCommand: "openclaw cron add --name mail-sentinel-poll --every 5m",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: "http://matrix.example.org",
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:matrix.example.org",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      fetchImpl: async (url) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        observedMatrixUrls.push(url.toString());
        return new Response(JSON.stringify({ event_id: "$evt1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    try {
      const started = await service.startInstall(buildInstallRequest());
      const finished = await waitForJob(service, started.job.jobId);

      expect(finished.job.state).toBe("succeeded");

      const updatedConfigRaw = await readFile(paths.configPath, "utf8");
      const updatedConfig = JSON.parse(updatedConfigRaw) as {
        templates?: {
          installed?: Array<{
            id?: string;
            version?: string;
            keyId?: string;
            manifestSha256?: string;
            source?: string;
            installedAt?: string;
          }>;
        };
      };
      const installedMailSentinel = updatedConfig.templates?.installed?.find(
        (entry) => entry.id === "mail-sentinel" && entry.version === "2.0.0",
      );

      expect(installedMailSentinel?.source).toBe("bot-repo");
      expect(installedMailSentinel?.keyId).toBe("repo:sovereign-ai-bots");
      expect(installedMailSentinel?.manifestSha256).not.toBe("legacy-core-mail-sentinel-pin");
      expect(typeof installedMailSentinel?.installedAt).toBe("string");
      expect(observedMatrixUrls).not.toHaveLength(0);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves mutable managed workspace files during update installs", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    await writeRuntimeArtifacts(paths);

    const workspaceDir = join(paths.stateDir, "mail-sentinel", "workspace");
    const userPolicyPath = join(workspaceDir, "config", "user-policy.json");
    const defaultRulesPath = join(workspaceDir, "config", "default-rules.json");
    const readmePath = join(workspaceDir, "README.md");
    const customUserPolicy = [
      "{",
      '  "version": 1,',
      '  "senderPolicies": [',
      "    {",
      '      "id": "custom-sender-policy",',
      '      "match": "alerts@example.org",',
      '      "minZone": "amber"',
      "    }",
      "  ],",
      '  "domainPolicies": [],',
      '  "categoryPolicies": [],',
      '  "contentPolicies": [],',
      '  "timePolicies": [],',
      '  "mutePolicies": []',
      "}",
      "",
    ].join("\n");
    const customDefaultRules = [
      "{",
      '  "version": 2,',
      '  "thresholds": {',
      '    "candidate": 3,',
      '    "alert": 4,',
      '    "category": 4',
      "  },",
      '  "zoneThresholds": {',
      '    "redMinConfidence": 75,',
      '    "amberMinConfidence": 40,',
      '    "redMinHeuristicScore": 4,',
      '    "amberMinHeuristicScore": 3',
      "  },",
      '  "rules": [',
      "    {",
      '      "id": "custom-important-sender",',
      '      "field": "from",',
      '      "pattern": "alerts@example\\\\.org",',
      '      "weight": 10,',
      '      "reason": "Local override"',
      "    }",
      "  ]",
      "}",
      "",
    ].join("\n");

    await mkdir(join(workspaceDir, "config"), { recursive: true });
    await writeFile(userPolicyPath, customUserPolicy, "utf8");
    await writeFile(defaultRulesPath, customDefaultRules, "utf8");
    await writeFile(readmePath, "custom readme\n", "utf8");

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir,
          agentCommand: "openclaw agents upsert --id mail-sentinel",
          cronCommand: "openclaw cron add --name mail-sentinel-poll --every 5m",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: "http://matrix.example.org",
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:matrix.example.org",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      fetchImpl: async (url) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        return new Response(JSON.stringify({ event_id: "$evt1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    try {
      const started = await service.startInstall(buildInstallRequest());
      const finished = await waitForJob(service, started.job.jobId);

      expect(finished.job.state).toBe("succeeded");
      await expect(readFile(userPolicyPath, "utf8")).resolves.toBe(customUserPolicy);
      await expect(readFile(defaultRulesPath, "utf8")).resolves.toBe(customDefaultRules);
      await expect(readFile(readmePath, "utf8")).resolves.toBe("# Mail Sentinel\n");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("continues install when gateway user systemd bus is unavailable", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    let gatewayInstallCalls = 0;
    let gatewayRestartCalls = 0;
    let registrarCalls = 0;
    let sentMessageBody = "";

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {
          gatewayInstallCalls += 1;
          throw {
            code: "OPENCLAW_GATEWAY_INSTALL_FAILED",
            message: "OpenClaw gateway command exited with non-zero status",
            retryable: true,
            details: {
              command: "openclaw gateway install",
              stderr:
                "Gateway service check failed: Error: systemctl --user unavailable: Failed to connect to bus: No medium found",
            },
          };
        },
        start: async () => {},
        restart: async () => {
          gatewayRestartCalls += 1;
        },
      },
      managedAgentRegistrar: {
        register: async () => {
          registrarCalls += 1;
          throw {
            code: "MAIL_SENTINEL_REGISTER_FAILED",
            message: "OpenClaw mail-sentinel-cron registration commands failed",
            retryable: true,
            details: {
              failures: [
                {
                  command:
                    "openclaw cron add --name mail-sentinel-poll --every 5m --session isolated --message hello",
                  exitCode: 1,
                  stderr:
                    "Error: gateway closed (1006 abnormal closure (no close frame)): no close reason\nGateway target: ws://127.0.0.1:18789",
                  stdout: "",
                },
              ],
            },
          };
        },
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: req.matrix.publicBaseUrl,
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:matrix.example.org",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      fetchImpl: async (url, init) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url, init);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        if (url.includes("/joined_members")) {
          return new Response(JSON.stringify({ joined: {} }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (url.includes("/send/m.room.message/")) {
          sentMessageBody = typeof init?.body === "string" ? init.body : "";
          return new Response(JSON.stringify({ event_id: "$evt1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        return new Response("not found", { status: 404 });
      },
    });

    try {
      const started = await service.startInstall(buildInstallRequest());
      const finished = await waitForJob(service, started.job.jobId);
      expect(finished.job.state).toBe("succeeded");
      expect(gatewayInstallCalls).toBe(1);
      expect(gatewayRestartCalls).toBe(0);
      expect(registrarCalls).toBe(1);

      const stepStates = Object.fromEntries(
        finished.job.steps.map((step) => [step.id, step.state]),
      );
      expect(stepStates.openclaw_gateway_service_install).toBe("succeeded");
      expect(stepStates.openclaw_configure).toBe("succeeded");
      expect(stepStates.bots_configure).toBe("succeeded");
      expect(stepStates.smoke_checks).toBe("succeeded");
      expect(stepStates.test_alert).toBe("succeeded");
      expect(sentMessageBody).toContain("Hello from Mail Sentinel");

      const registrationRaw = await readFile(
        join(paths.stateDir, "mail-sentinel", "registration.json"),
        "utf8",
      );
      const registration = JSON.parse(registrationRaw) as {
        deferred?: boolean;
        cronJobId?: string;
      };
      expect(registration.deferred).toBe(true);
      expect(registration.cronJobId).toBe("mail-sentinel-poll");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("renders the gateway unit from the service user's npm prefix under a sudo-like PATH (#285)", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const priorUnitPath = process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
    const priorPath = process.env.PATH;
    const unitPath = join(tempRoot, "systemd", "sovereign-openclaw-gateway.service");
    const serviceHome = join(tempRoot, "svc-home");
    const npmBin = join(serviceHome, ".npm-global", "bin");
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    const makeService = () =>
      new RealInstallerService(createLogger(), paths, {
        fetchImpl: gatewayListeningFetch,
        execRunner: {
          run: async ({ command, args }: ExecInput): Promise<ExecResult> => {
            const serialized = [command, ...(args ?? [])].join(" ");
            return {
              command: serialized,
              exitCode: 0,
              stdout:
                serialized === "getent passwd sovereign-node"
                  ? `sovereign-node:x:999:999::${serviceHome}:/bin/bash\n`
                  : "",
              stderr: "",
            };
          },
        },
      } as unknown as ConstructorParameters<typeof RealInstallerService>[2]);
    const runtimeConfig = {
      matrix: { adminBaseUrl: "https://matrix.example.org" },
      openclaw: {
        serviceUser: "sovereign-node",
        serviceGroup: "sovereign-node",
        gatewayEnvPath: join(tempRoot, "gateway.env"),
      },
    } as unknown as RuntimeConfig;
    const render = async (): Promise<string> => {
      const outcome = await (
        makeService() as unknown as {
          ensureSystemGatewayServiceFallback(config: RuntimeConfig): Promise<{ ready: boolean }>;
        }
      ).ensureSystemGatewayServiceFallback(runtimeConfig);
      expect(outcome.ready).toBe(true);
      return readFile(unitPath, "utf8");
    };

    process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = unitPath;
    // sudo secure_path: no npm bin dir, no openclaw anywhere on it.
    process.env.PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
    try {
      // Binary not installed yet: still an absolute ExecStart in the prefix.
      let unit = await render();
      expect(unit).toContain(`ExecStart=${join(npmBin, "openclaw")} gateway run`);
      expect(unit).toMatch(new RegExp(`Environment=PATH=${npmBin}:/usr/local/sbin`));

      // Binary present in the prefix: resolved from there, not the caller PATH.
      await mkdir(npmBin, { recursive: true });
      await writeFile(join(npmBin, "openclaw"), "#!/bin/sh\n", { mode: 0o755 });
      unit = await render();
      expect(unit).toContain(`ExecStart=${join(npmBin, "openclaw")} gateway run`);

      // The caller's PATH never reaches the unit, whatever it carries.
      const systemPath = `${npmBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n`;
      process.env.PATH = `${npmBin}:/opt/caller/bin`;
      unit = await render();
      expect(unit).toContain(`Environment=PATH=${systemPath}`);
      delete process.env.PATH;
      unit = await render();
      expect(unit).toContain(`Environment=PATH=${systemPath}`);
    } finally {
      process.env.PATH = priorPath;
      if (priorUnitPath === undefined) {
        delete process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
      } else {
        process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = priorUnitPath;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("starts system-level gateway fallback when user services are unavailable", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const priorGatewayUnitPath = process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
    const priorServiceUser = process.env.SOVEREIGN_NODE_SERVICE_USER;
    const priorServiceGroup = process.env.SOVEREIGN_NODE_SERVICE_GROUP;
    const gatewayUnitPath = join(tempRoot, "systemd", "sovereign-openclaw-gateway.service");
    process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = gatewayUnitPath;
    process.env.SOVEREIGN_NODE_SERVICE_USER = "sovereign-node";
    process.env.SOVEREIGN_NODE_SERVICE_GROUP = "sovereign-node";
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    let gatewayInstallCalls = 0;
    let gatewayRestartCalls = 0;
    let registrarCalls = 0;
    const commandCalls: string[] = [];
    const execCalls: ExecInput[] = [];
    let sentMessageBody = "";

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "2026.3.13",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {
          gatewayInstallCalls += 1;
          // Production-shaped failure (issue #177): the Pro API service runs as
          // a non-root service user with no user-systemd session, so the
          // OpenClaw CLI's internal `systemctl daemon-reload` hits the system
          // scope bus without polkit consent. The install step must classify
          // this as systemd-unavailable and defer to the system-level gateway
          // service fallback rather than hard-failing the install.
          throw {
            code: "OPENCLAW_GATEWAY_INSTALL_FAILED",
            message: "OpenClaw gateway command exited with non-zero status",
            retryable: true,
            details: {
              command: "openclaw gateway install",
              stdout: "No gateway token found. Auto-generated one and saving to config.",
              stderr:
                "Gateway install failed: Error: systemctl daemon-reload failed: " +
                "Failed to connect to system scope bus via machine transport: Permission denied\n" +
                "Reload daemon failed: Transport endpoint is not connected",
            },
          };
        },
        start: async () => {},
        restart: async () => {
          gatewayRestartCalls += 1;
        },
      },
      managedAgentRegistrar: {
        register: async () => {
          registrarCalls += 1;
          return {
            agentId: "mail-sentinel",
            cronJobId: "mail-sentinel-poll",
            workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
            agentCommand: "openclaw agents add mail-sentinel --workspace /tmp/ws",
            cronCommand: "openclaw cron add --name mail-sentinel-poll --every 5m",
          };
        },
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: req.matrix.publicBaseUrl,
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:matrix.example.org",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      execPinning: createTestExecPinning(join(tempRoot, "exec-wrappers")),
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          execCalls.push(input);
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          commandCalls.push(serialized);
          const approvalsResult = handleExecApprovalsExec(serialized);
          if (approvalsResult !== null) {
            return approvalsResult;
          }
          const lobsterResult = maybeHandleInstalledLobsterExec(input);
          if (lobsterResult !== null) {
            return lobsterResult;
          }

          if (serialized.startsWith("systemctl ")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "active",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized === "openclaw gateway status") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "Service: systemd (disabled)\nState: failed",
              stderr: "",
            };
          }
          if (serialized === "openclaw agents list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel\nnode-operator",
              stderr: "",
            };
          }
          if (serialized === "openclaw cron list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel-poll",
              stderr: "",
            };
          }
          if (serialized === "openclaw plugins enable matrix") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "enabled",
              stderr: "",
            };
          }
          if (serialized.startsWith("openclaw agents ")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized.startsWith("openclaw approvals allowlist add --agent ")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
      fetchImpl: async (url, init) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url, init);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        if (url.includes("/joined_members")) {
          return new Response(JSON.stringify({ joined: {} }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (url.includes("/send/m.room.message/")) {
          sentMessageBody = typeof init?.body === "string" ? init.body : "";
          return new Response(JSON.stringify({ event_id: "$evt1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        return new Response("not found", { status: 404 });
      },
    });

    try {
      const started = await service.startInstall(buildInstallRequest());
      const finished = await waitForJob(service, started.job.jobId);
      expect(finished.job.state).toBe("succeeded");
      expect(gatewayInstallCalls).toBe(1);
      expect(gatewayRestartCalls).toBe(0);
      expect(registrarCalls).toBe(1);
      expect(commandCalls.some((command) => command === "systemctl daemon-reload")).toBe(true);
      expect(commandCalls.some((command) => command.includes("enable --now"))).toBe(true);
      expect(commandCalls.some((command) => command.includes("is-active"))).toBe(true);
      // Every allowlisted command is pinned by its own wrapper, and the
      // approvals store holds only wrapper paths.
      expect(commandCalls).toContain("openclaw approvals get --json");
      const wrapperDir = join(tempRoot, "exec-wrappers", "mail-sentinel");
      const allowlisted = commandCalls
        .filter((command) =>
          command.startsWith("openclaw approvals allowlist add --agent mail-sentinel "),
        )
        .map((command) => command.split(" ").at(-1) ?? "");
      expect(allowlisted.length).toBeGreaterThan(0);
      expect(allowlisted.every((path) => path.startsWith(`${wrapperDir}/`))).toBe(true);
      expect(allowlisted.some((path) => path.includes("mail-sentinel-helper"))).toBe(false);
      expect(
        await readFile(join(paths.stateDir, "mail-sentinel", "workspace", "TOOLS.md"), "utf8"),
      ).toContain("  command: `mail-sentinel-helper report --json`\n");
      const searchWrapper = allowlisted.find((path) => path.includes("/imap-search-mail-"));
      expect(await readFile(searchWrapper ?? "", "utf8")).toContain(
        "exec '/usr/local/bin/sovereign-tool' 'imap-search-mail' '--instance' 'mail-sentinel-imap' '--query' \"$1\"",
      );

      const stepStates = Object.fromEntries(
        finished.job.steps.map((step) => [step.id, step.state]),
      );
      expect(stepStates.openclaw_gateway_service_install).toBe("succeeded");
      expect(stepStates.openclaw_configure).toBe("succeeded");
      expect(stepStates.bots_configure).toBe("succeeded");
      expect(stepStates.smoke_checks).toBe("succeeded");
      expect(stepStates.test_alert).toBe("succeeded");
      expect(sentMessageBody).toContain("Hello from Mail Sentinel");

      const unitRaw = await readFile(gatewayUnitPath, "utf8");
      expect(unitRaw).toContain("User=sovereign-node");
      expect(unitRaw).toContain("Group=sovereign-node");
      expect(unitRaw).toContain(`Environment=TMPDIR=${join(paths.openclawServiceHome, "tmp")}`);
      expect(unitRaw).toContain(`Environment=TMP=${join(paths.openclawServiceHome, "tmp")}`);
      expect(unitRaw).toContain(`Environment=TEMP=${join(paths.openclawServiceHome, "tmp")}`);

      const matrixEnableCall = execCalls.find((call) => {
        const args = call.args ?? [];
        return (
          (call.command === "openclaw" &&
            args[0] === "plugins" &&
            args[1] === "enable" &&
            args[2] === "matrix") ||
          (call.command === "sudo" &&
            args.includes("openclaw") &&
            args.includes("plugins") &&
            args.includes("enable") &&
            args.includes("matrix"))
        );
      });
      expect(matrixEnableCall?.options).toMatchObject({
        env: {
          TMPDIR: join(paths.openclawServiceHome, "tmp"),
          TMP: join(paths.openclawServiceHome, "tmp"),
          TEMP: join(paths.openclawServiceHome, "tmp"),
        },
      });

      // When the command is delegated to the service user, the drop must pin
      // a traversable cwd. The exec runner's default is a no-op here (the
      // parent is root), while sudo preserves the caller's cwd — so a drop
      // performed from /root would hand the unprivileged child a directory it
      // cannot traverse, and the spawn dies EACCES naming an innocent binary.
      // Only the `sudo -u <user>` privilege drop is in scope: `sudo -n tee` /
      // `sudo -n systemctl` stay root-to-root and correctly inherit.
      const delegatedCalls = execCalls.filter(
        (call) => call.command === "sudo" && (call.args ?? [])[0] === "-u",
      );
      for (const call of delegatedCalls) {
        expect(call.options).toMatchObject({ cwd: "/" });
      }

      const registrationRaw = await readFile(
        join(paths.stateDir, "mail-sentinel", "registration.json"),
        "utf8",
      );
      const registration = JSON.parse(registrationRaw) as {
        deferred?: boolean;
      };
      expect(registration.deferred).not.toBe(true);
    } finally {
      if (priorGatewayUnitPath === undefined) {
        delete process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
      } else {
        process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = priorGatewayUnitPath;
      }
      if (priorServiceUser === undefined) {
        delete process.env.SOVEREIGN_NODE_SERVICE_USER;
      } else {
        process.env.SOVEREIGN_NODE_SERVICE_USER = priorServiceUser;
      }
      if (priorServiceGroup === undefined) {
        delete process.env.SOVEREIGN_NODE_SERVICE_GROUP;
      } else {
        process.env.SOVEREIGN_NODE_SERVICE_GROUP = priorServiceGroup;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("falls back to the system gateway when post-config refresh leaves the gateway stopped", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const priorGatewayUnitPath = process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
    const gatewayUnitPath = join(tempRoot, "systemd", "sovereign-openclaw-gateway.service");
    process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = gatewayUnitPath;
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    let gatewayInstallCalls = 0;
    let gatewayRestartCalls = 0;
    let gatewayStartCalls = 0;
    let registrarCalls = 0;
    let systemGatewayStarted = false;
    const commandCalls: string[] = [];
    let sentMessageBody = "";

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "2026.3.13",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {
          gatewayInstallCalls += 1;
        },
        start: async () => {
          gatewayStartCalls += 1;
        },
        restart: async () => {
          gatewayRestartCalls += 1;
          throw new Error("gateway restart returned before the service was healthy");
        },
      },
      managedAgentRegistrar: {
        register: async () => {
          registrarCalls += 1;
          return {
            agentId: "mail-sentinel",
            cronJobId: "mail-sentinel-poll",
            workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
            agentCommand: "openclaw agents add mail-sentinel --workspace /tmp/ws",
            cronCommand: "openclaw cron add --name mail-sentinel-poll --every 5m",
          };
        },
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: req.matrix.publicBaseUrl,
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:matrix.example.org",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          commandCalls.push(serialized);
          const lobsterResult = maybeHandleInstalledLobsterExec(input);
          if (lobsterResult !== null) {
            return lobsterResult;
          }

          if (serialized.startsWith("systemctl ")) {
            if (!serialized.endsWith("daemon-reload")) {
              systemGatewayStarted = true;
            }
            if (serialized === "systemctl is-active sovereign-openclaw-gateway.service") {
              return {
                command: serialized,
                exitCode: 3,
                stdout: "activating",
                stderr: "",
              };
            }
            return {
              command: serialized,
              exitCode: 0,
              stdout: "active",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return systemGatewayStarted
              ? {
                  command: serialized,
                  exitCode: 0,
                  stdout: "ok",
                  stderr: "",
                }
              : {
                  command: serialized,
                  exitCode: 1,
                  stdout: "",
                  stderr: "Error: gateway closed (1006 abnormal closure (no close frame))",
                };
          }
          if (serialized === "openclaw gateway status") {
            return systemGatewayStarted
              ? {
                  command: serialized,
                  exitCode: 0,
                  stdout: "Service: systemd\nState: running",
                  stderr: "",
                }
              : {
                  command: serialized,
                  exitCode: 3,
                  stdout: "inactive",
                  stderr: "",
                };
          }
          if (serialized === "openclaw agents list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel\nnode-operator",
              stderr: "",
            };
          }
          if (serialized === "openclaw cron list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel-poll",
              stderr: "",
            };
          }
          if (serialized === "openclaw plugins enable matrix") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "enabled",
              stderr: "",
            };
          }
          if (serialized.startsWith("openclaw agents ")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized.startsWith("openclaw approvals allowlist add --agent ")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
      fetchImpl: async (url, init) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url, init);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        if (url.includes("/joined_members")) {
          return new Response(JSON.stringify({ joined: {} }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (url.includes("/send/m.room.message/")) {
          sentMessageBody = typeof init?.body === "string" ? init.body : "";
          return new Response(JSON.stringify({ event_id: "$evt1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        return new Response("not found", { status: 404 });
      },
    });

    try {
      const started = await service.startInstall(buildInstallRequest());
      const finished = await waitForJob(service, started.job.jobId);
      expect(finished.job.state).toBe("succeeded");
      expect(gatewayInstallCalls).toBe(1);
      expect(gatewayRestartCalls).toBe(1);
      expect(gatewayStartCalls).toBe(2);
      expect(registrarCalls).toBe(1);
      expect(systemGatewayStarted).toBe(true);

      const stepStates = Object.fromEntries(
        finished.job.steps.map((step) => [step.id, step.state]),
      );
      expect(stepStates.openclaw_configure).toBe("succeeded");
      expect(stepStates.bots_configure).toBe("succeeded");
      expect(stepStates.smoke_checks).toBe("succeeded");
      expect(sentMessageBody).toContain("Hello from Mail Sentinel");
    } finally {
      if (priorGatewayUnitPath === undefined) {
        delete process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
      } else {
        process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = priorGatewayUnitPath;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("accepts a healthy gateway when gateway status still reports inactive after runtime configure", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    let gatewayRestartCalls = 0;
    let gatewayStartCalls = 0;
    const commandCalls: string[] = [];

    const service = new RealInstallerService(createLogger(), paths, {
      fetchImpl: gatewayListeningFetch,
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => {
          throw new Error("not used");
        },
      },
      openclawGatewayServiceManager: {
        install: async () => {
          throw new Error("not used");
        },
        start: async () => {
          gatewayStartCalls += 1;
        },
        restart: async () => {
          gatewayRestartCalls += 1;
        },
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => {
          throw new Error("not used");
        },
      },
      imapTester: {
        test: async () => {
          throw new Error("not used");
        },
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }): Promise<ExecResult> => {
          const handled = maybeHandleInstalledLobsterExec(
            args === undefined ? { command } : { command, args },
          );
          if (handled !== null) {
            return handled;
          }
          const serialized = [command, ...(args ?? [])].join(" ");
          commandCalls.push(serialized);
          const lobsterResult = maybeHandleInstalledLobsterExec(
            args === undefined ? { command } : { command, args },
          );
          if (lobsterResult !== null) {
            return lobsterResult;
          }

          if (serialized === "systemctl is-active sovereign-openclaw-gateway.service") {
            return {
              command: serialized,
              exitCode: 4,
              stdout: "",
              stderr: "Unit sovereign-openclaw-gateway.service could not be found.",
            };
          }
          if (serialized === "openclaw gateway status") {
            return {
              command: serialized,
              exitCode: 3,
              stdout: "inactive",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }

          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
    });

    const runtimeConfig = {
      openclaw: {
        managedInstallation: true,
        installMethod: "install_sh",
        requestedVersion: "0.2.0",
        openclawHome: join(paths.openclawServiceHome, ".openclaw"),
        runtimeConfigPath: join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
        runtimeProfilePath: join(paths.openclawServiceHome, "profiles", "runtime.json5"),
        gatewayEnvPath: join(paths.openclawServiceHome, "gateway.env"),
      },
    } as RuntimeConfig;

    try {
      await (
        service as unknown as {
          refreshGatewayAfterRuntimeConfig(config: RuntimeConfig): Promise<void>;
        }
      ).refreshGatewayAfterRuntimeConfig(runtimeConfig);

      expect(gatewayRestartCalls).toBe(1);
      expect(gatewayStartCalls).toBe(0);
      // A listening port is the readiness signal; the stale "inactive" status
      // is never consulted and no fallback unit is written.
      expect(commandCalls).not.toContain("openclaw gateway status");
      expect(commandCalls).toContain("openclaw health");
      expect(commandCalls).not.toContain("systemctl daemon-reload");
      expect(commandCalls.some((command) => command.includes("enable --now"))).toBe(false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("waits through activating systemd state when starting the system gateway fallback", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const priorGatewayUnitPath = process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
    const gatewayUnitPath = join(tempRoot, "systemd", "sovereign-openclaw-gateway.service");
    process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = gatewayUnitPath;

    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    const commandCalls: string[] = [];

    const service = new RealInstallerService(createLogger(), paths, {
      fetchImpl: gatewayListeningFetch,
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => {
          throw new Error("not used");
        },
      },
      openclawGatewayServiceManager: {
        install: async () => {
          throw new Error("not used");
        },
        start: async () => {
          throw new Error("not used");
        },
        restart: async () => {
          throw new Error("not used");
        },
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => {
          throw new Error("not used");
        },
      },
      imapTester: {
        test: async () => {
          throw new Error("not used");
        },
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }): Promise<ExecResult> => {
          const serialized = [command, ...(args ?? [])].join(" ");
          commandCalls.push(serialized);
          const lobsterResult = maybeHandleInstalledLobsterExec(
            args === undefined ? { command } : { command, args },
          );
          if (lobsterResult !== null) {
            return lobsterResult;
          }

          if (serialized === "systemctl is-active sovereign-openclaw-gateway.service") {
            return {
              command: serialized,
              exitCode: 3,
              stdout: "activating",
              stderr: "",
            };
          }
          if (serialized.startsWith("systemctl ")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }

          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
    });

    const runtimeConfig = {
      openclaw: {
        managedInstallation: true,
        installMethod: "install_sh",
        requestedVersion: "0.2.0",
        openclawHome: join(paths.openclawServiceHome, ".openclaw"),
        runtimeConfigPath: join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
        runtimeProfilePath: join(paths.openclawServiceHome, "profiles", "runtime.json5"),
        gatewayEnvPath: join(paths.openclawServiceHome, "gateway.env"),
        serviceUser: "sovereign-node",
        serviceGroup: "sovereign-node",
      },
      matrix: {
        adminBaseUrl: "http://127.0.0.1:8008",
      },
    } as RuntimeConfig;

    try {
      const started = await (
        service as unknown as {
          ensureSystemGatewayServiceFallback(config: RuntimeConfig): Promise<{ ready: boolean }>;
        }
      ).ensureSystemGatewayServiceFallback(runtimeConfig);

      expect(started.ready).toBe(true);
      expect(commandCalls).toContain("systemctl daemon-reload");
      expect(commandCalls).toContain("systemctl enable --now sovereign-openclaw-gateway.service");
      expect(commandCalls).toContain("systemctl restart sovereign-openclaw-gateway.service");
      expect(commandCalls).toContain("systemctl is-active sovereign-openclaw-gateway.service");
      const unitRaw = await readFile(gatewayUnitPath, "utf8");
      expect(unitRaw).toContain("After=network-online.target docker.service");
      expect(unitRaw).toContain("Requires=docker.service");
      // The wait runs on the unit's own node runtime, so it needs no shell or
      // curl inside the ExecPaths= allow-list.
      const waitNode = unitRaw.match(/^ExecStartPre=(\S+) -e "/m)?.[1];
      expect(waitNode).toMatch(/node$/);
      expect(unitRaw).not.toContain("sh -lc");
      const execPaths = unitRaw.match(/^ExecPaths=(.*)$/m)?.[1]?.split(" ") ?? [];
      expect(execPaths).toContain(`-${waitNode}`);
      expect(unitRaw).toContain("/_matrix/client/versions");
      expect(unitRaw).toContain("User=sovereign-node");
      expect(unitRaw).toContain("Group=sovereign-node");
      expect(unitRaw).toContain("Environment=PATH=");
    } finally {
      if (priorGatewayUnitPath === undefined) {
        delete process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
      } else {
        process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = priorGatewayUnitPath;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("skips Docker and Matrix readiness gating when the gateway targets a remote homeserver", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const priorGatewayUnitPath = process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
    const gatewayUnitPath = join(tempRoot, "systemd", "sovereign-openclaw-gateway.service");
    process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = gatewayUnitPath;

    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    const service = new RealInstallerService(createLogger(), paths, {
      fetchImpl: gatewayListeningFetch,
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => {
          throw new Error("not used");
        },
      },
      openclawGatewayServiceManager: {
        install: async () => {
          throw new Error("not used");
        },
        start: async () => {
          throw new Error("not used");
        },
        restart: async () => {
          throw new Error("not used");
        },
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => {
          throw new Error("not used");
        },
      },
      imapTester: {
        test: async () => {
          throw new Error("not used");
        },
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }): Promise<ExecResult> => {
          const serialized = [command, ...(args ?? [])].join(" ");
          const lobsterResult = maybeHandleInstalledLobsterExec(
            args === undefined ? { command } : { command, args },
          );
          if (lobsterResult !== null) {
            return lobsterResult;
          }
          if (serialized.startsWith("systemctl ")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }

          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
    });

    const runtimeConfig = {
      openclaw: {
        managedInstallation: true,
        installMethod: "install_sh",
        requestedVersion: "0.2.0",
        openclawHome: join(paths.openclawServiceHome, ".openclaw"),
        runtimeConfigPath: join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
        runtimeProfilePath: join(paths.openclawServiceHome, "profiles", "runtime.json5"),
        gatewayEnvPath: join(paths.openclawServiceHome, "gateway.env"),
        serviceUser: "sovereign-node",
        serviceGroup: "sovereign-node",
      },
      matrix: {
        adminBaseUrl: "https://matrix.example.org",
      },
    } as RuntimeConfig;

    try {
      const started = await (
        service as unknown as {
          ensureSystemGatewayServiceFallback(config: RuntimeConfig): Promise<{ ready: boolean }>;
        }
      ).ensureSystemGatewayServiceFallback(runtimeConfig);

      expect(started.ready).toBe(true);
      const unitRaw = await readFile(gatewayUnitPath, "utf8");
      expect(unitRaw).toContain("After=network-online.target");
      expect(unitRaw).not.toContain("docker.service");
      expect(unitRaw).not.toContain("ExecStartPre=");
    } finally {
      if (priorGatewayUnitPath === undefined) {
        delete process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
      } else {
        process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = priorGatewayUnitPath;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not fail smoke checks when `openclaw health` errors on a listening gateway", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const priorGatewayUnitPath = process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
    const priorServiceUser = process.env.SOVEREIGN_NODE_SERVICE_USER;
    const priorServiceGroup = process.env.SOVEREIGN_NODE_SERVICE_GROUP;
    const gatewayUnitPath = join(tempRoot, "systemd", "sovereign-openclaw-gateway.service");
    process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = gatewayUnitPath;
    process.env.SOVEREIGN_NODE_SERVICE_USER = "sovereign-node";
    process.env.SOVEREIGN_NODE_SERVICE_GROUP = "sovereign-node";
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "var", "backups"),
    };

    let sentMessageBody = "";
    let healthProbeCalls = 0;

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "2026.3.13",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {
          throw {
            code: "OPENCLAW_GATEWAY_INSTALL_FAILED",
            message: "OpenClaw gateway command exited with non-zero status",
            retryable: true,
            details: {
              command: "openclaw gateway install",
              stderr:
                "Gateway service check failed: Error: systemctl --user unavailable: Failed to connect to bus: No medium found",
            },
          };
        },
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents add mail-sentinel --workspace /tmp/ws",
          cronCommand: "openclaw cron add --name mail-sentinel-poll --every 5m",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: req.matrix.publicBaseUrl,
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:matrix.example.org",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          const lobsterResult = maybeHandleInstalledLobsterExec(input);
          if (lobsterResult !== null) {
            return lobsterResult;
          }

          if (serialized.startsWith("systemctl is-active")) {
            return { command: serialized, exitCode: 0, stdout: "active\n", stderr: "" };
          }
          if (serialized.startsWith("systemctl ")) {
            return { command: serialized, exitCode: 0, stdout: "active", stderr: "" };
          }
          if (serialized === "openclaw health") {
            healthProbeCalls += 1;
            if (healthProbeCalls === 1) {
              return { command: serialized, exitCode: 0, stdout: "ok", stderr: "" };
            }
            return {
              command: serialized,
              exitCode: 1,
              stdout:
                "[openclaw] Failed to start CLI: Error: gateway closed (1006 abnormal closure (no close frame)): no close reason\nGateway target: ws://127.0.0.1:18789",
              stderr: "",
            };
          }
          if (serialized === "openclaw gateway status") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "Service: systemd (disabled)\nState: failed",
              stderr: "",
            };
          }
          if (serialized === "openclaw agents list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel\nnode-operator",
              stderr: "",
            };
          }
          if (serialized === "openclaw cron list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel-poll",
              stderr: "",
            };
          }
          if (serialized === "openclaw plugins enable matrix") {
            return { command: serialized, exitCode: 0, stdout: "enabled", stderr: "" };
          }
          if (serialized.startsWith("openclaw agents ")) {
            return { command: serialized, exitCode: 0, stdout: "ok", stderr: "" };
          }
          if (serialized.startsWith("openclaw approvals allowlist add --agent ")) {
            return { command: serialized, exitCode: 0, stdout: "ok", stderr: "" };
          }
          return { command: serialized, exitCode: 1, stdout: "", stderr: "unexpected command" };
        },
      },
      fetchImpl: async (url, init) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url, init);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        if (url.includes("/joined_members")) {
          return new Response(JSON.stringify({ joined: {} }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/send/m.room.message/")) {
          sentMessageBody = typeof init?.body === "string" ? init.body : "";
          return new Response(JSON.stringify({ event_id: "$evt1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const started = await service.startInstall(buildInstallRequest());
      const finished = await waitForJob(service, started.job.jobId);
      expect(finished.job.state).toBe("succeeded");

      const stepStates = Object.fromEntries(
        finished.job.steps.map((step) => [step.id, step.state]),
      );
      expect(stepStates.smoke_checks).toBe("succeeded");
      expect(stepStates.test_alert).toBe("succeeded");
      expect(sentMessageBody).toContain("Hello from Mail Sentinel");
      // Smoke checks rely on the port; `openclaw health` runs once, after the
      // restart, and is too slow on small hosts to gate anything.
      expect(healthProbeCalls).toBe(1);
      expect(finished.job.steps.find((step) => step.id === "smoke_checks")?.details).toEqual({
        checks: [expect.objectContaining({ id: "openclaw-gateway", status: "pass" })],
      });
    } finally {
      if (priorGatewayUnitPath === undefined) {
        delete process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
      } else {
        process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = priorGatewayUnitPath;
      }
      if (priorServiceUser === undefined) {
        delete process.env.SOVEREIGN_NODE_SERVICE_USER;
      } else {
        process.env.SOVEREIGN_NODE_SERVICE_USER = priorServiceUser;
      }
      if (priorServiceGroup === undefined) {
        delete process.env.SOVEREIGN_NODE_SERVICE_GROUP;
      } else {
        process.env.SOVEREIGN_NODE_SERVICE_GROUP = priorServiceGroup;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reports a gateway that is not listening by the deadline as a warned gateway_ready step, not a silent success", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const priorGatewayUnitPath = process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
    const priorServiceUser = process.env.SOVEREIGN_NODE_SERVICE_USER;
    const priorServiceGroup = process.env.SOVEREIGN_NODE_SERVICE_GROUP;
    const gatewayUnitPath = join(tempRoot, "systemd", "sovereign-openclaw-gateway.service");
    process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = gatewayUnitPath;
    process.env.SOVEREIGN_NODE_SERVICE_USER = "sovereign-node";
    process.env.SOVEREIGN_NODE_SERVICE_GROUP = "sovereign-node";
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "var", "backups"),
    };

    let sentMessageBody = "";
    let healthProbeCalls = 0;
    let gatewayProbes = 0;
    let clock = 0;

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "2026.3.13",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {
          throw {
            code: "OPENCLAW_GATEWAY_INSTALL_FAILED",
            message: "OpenClaw gateway command exited with non-zero status",
            retryable: true,
            details: {
              command: "openclaw gateway install",
              stderr:
                "Gateway service check failed: Error: systemctl --user unavailable: Failed to connect to bus: No medium found",
            },
          };
        },
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents add mail-sentinel --workspace /tmp/ws",
          cronCommand: "openclaw cron add --name mail-sentinel-poll --every 5m",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: req.matrix.publicBaseUrl,
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:matrix.example.org",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          const lobsterResult = maybeHandleInstalledLobsterExec(input);
          if (lobsterResult !== null) {
            return lobsterResult;
          }

          if (serialized.startsWith("systemctl is-active")) {
            return { command: serialized, exitCode: 0, stdout: "active\n", stderr: "" };
          }
          if (serialized.startsWith("systemctl ")) {
            return { command: serialized, exitCode: 0, stdout: "active", stderr: "" };
          }
          if (serialized === "openclaw health") {
            healthProbeCalls += 1;
            if (healthProbeCalls === 1) {
              return { command: serialized, exitCode: 0, stdout: "ok", stderr: "" };
            }
            return {
              command: serialized,
              exitCode: 1,
              stdout:
                "[openclaw] Failed to start CLI: Error: gateway closed (1006 abnormal closure (no close frame)): no close reason\nGateway target: ws://127.0.0.1:18789",
              stderr: "",
            };
          }
          if (serialized === "openclaw gateway status") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "Service: systemd (disabled)\nState: failed",
              stderr: "",
            };
          }
          if (serialized === "openclaw agents list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel\nnode-operator",
              stderr: "",
            };
          }
          if (serialized === "openclaw cron list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel-poll",
              stderr: "",
            };
          }
          if (serialized === "openclaw plugins enable matrix") {
            return { command: serialized, exitCode: 0, stdout: "enabled", stderr: "" };
          }
          if (serialized.startsWith("openclaw agents ")) {
            return { command: serialized, exitCode: 0, stdout: "ok", stderr: "" };
          }
          if (serialized.startsWith("openclaw approvals allowlist add --agent ")) {
            return { command: serialized, exitCode: 0, stdout: "ok", stderr: "" };
          }
          return { command: serialized, exitCode: 1, stdout: "", stderr: "unexpected command" };
        },
      },
      fetchImpl: async (url, init) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url, init);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        if (url.includes("/joined_members")) {
          return new Response(JSON.stringify({ joined: {} }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url === "http://127.0.0.1:18789/") {
          gatewayProbes += 1;
          throw Object.assign(new TypeError("fetch failed"), {
            cause: { code: "ECONNREFUSED" },
          });
        }
        if (url.includes("/send/m.room.message/")) {
          sentMessageBody = typeof init?.body === "string" ? init.body : "";
          return new Response(JSON.stringify({ event_id: "$evt1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    (
      service as unknown as {
        gatewayReadinessClock: { now: () => number; sleep: (ms: number) => Promise<void> };
      }
    ).gatewayReadinessClock = {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    };

    try {
      const started = await service.startInstall(buildInstallRequest());
      const finished = await waitForJob(service, started.job.jobId);
      // The configuration was applied, so the job still succeeds, but the
      // missing gateway is now visible instead of silently skipped.
      expect(finished.job.state).toBe("succeeded");
      const steps = Object.fromEntries(finished.job.steps.map((step) => [step.id, step]));
      expect(steps.openclaw_configure?.state).toBe("succeeded");
      expect(steps.gateway_ready?.state).toBe("warned");
      expect(steps.gateway_ready?.error).toMatchObject({
        code: "OPENCLAW_GATEWAY_NOT_READY",
        message:
          "OpenClaw gateway unit is running but not listening after 300 s (deadline 300 s); last probe: ECONNREFUSED",
        details: {
          unit: "sovereign-openclaw-gateway.service",
          unitStarted: true,
          waitedMs: 300_000,
          deadlineMs: 300_000,
          lastProbe: "ECONNREFUSED",
        },
      });
      expect(finished.gateway).toEqual({ ready: false, waitedMs: 300_000, deadlineMs: 300_000 });
      expect(steps.smoke_checks?.state).toBe("succeeded");
      expect(steps.smoke_checks?.details).toEqual({
        checks: [
          expect.objectContaining({
            id: "openclaw-gateway",
            status: "warn",
            message: expect.stringContaining("not listening after 300 s"),
          }),
        ],
      });
      // The wait polls the port, never the slow CLI.
      expect(gatewayProbes).toBe(151);
      expect(healthProbeCalls).toBe(0);
      expect(sentMessageBody).toContain("Hello from Mail Sentinel");
    } finally {
      if (priorGatewayUnitPath === undefined) {
        delete process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH;
      } else {
        process.env.SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH = priorGatewayUnitPath;
      }
      if (priorServiceUser === undefined) {
        delete process.env.SOVEREIGN_NODE_SERVICE_USER;
      } else {
        process.env.SOVEREIGN_NODE_SERVICE_USER = priorServiceUser;
      }
      if (priorServiceGroup === undefined) {
        delete process.env.SOVEREIGN_NODE_SERVICE_GROUP;
      } else {
        process.env.SOVEREIGN_NODE_SERVICE_GROUP = priorServiceGroup;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("binds the shared default Matrix account to the matching managed agent", async () => {
    const botPackage = buildTestLoadedBotPackage({
      id: "bitcoin-skill-match",
      displayName: "Bitcoin Skill Match",
      description: "Matrix-based community matchmaker for a local Bitcoin community.",
      matrixMode: "service-account",
      matrixRouting: {
        defaultAccount: true,
      },
    });
    const paths: SovereignPaths = {
      configPath: "/tmp/sovereign-node.json5",
      secretsDir: "/tmp/sovereign-secrets",
      stateDir: "/tmp/sovereign-state",
      logsDir: "/tmp/sovereign-logs",
      installJobsDir: "/tmp/sovereign-install-jobs",
      openclawServiceHome: "/tmp/sovereign-openclaw-home",
      provenancePath: "/tmp/sovereign-install-provenance.json",
      backupsDir: "/tmp/sovereign-backups",
    };

    const commandCalls: string[] = [];
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      botCatalog: {
        listPackages: async () => [botPackage],
        getPackage: async (id) => {
          if (id !== "bitcoin-skill-match") {
            throw new Error(`unexpected bot package lookup: ${id}`);
          }
          return botPackage;
        },
        getDefaultSelectedIds: async () => [],
        findPackageByTemplateRef: async (ref) =>
          ref === botPackage.templateRef ? botPackage : null,
        getRepoDir: async () => "/tmp/sovereign-ai-bots-mock",
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execPinning: createTestExecPinning("/tmp/sovereign-exec-wrappers"),
      execRunner: {
        run: async ({ command, args }) => {
          const serialized = [command, ...(args ?? [])].join(" ");
          commandCalls.push(serialized);
          const approvalsResult = handleExecApprovalsExec(serialized);
          if (approvalsResult !== null) {
            return approvalsResult;
          }
          return {
            command: serialized,
            exitCode: 0,
            stdout: "ok",
            stderr: "",
          };
        },
      },
    });

    const runtimeConfig: RuntimeConfig = {
      openrouter: {
        model: "qwen/qwen-2.5-7b-instruct",
        apiKeySecretRef: "env:OPENROUTER_API_KEY",
        privacy: { zdr: true, dataCollection: "deny", allowFallbacks: false },
      },
      openclaw: {
        managedInstallation: true,
        installMethod: "install_sh",
        requestedVersion: "0.2.0",
        openclawHome: "/tmp/sovereign-openclaw-home/.openclaw",
        runtimeConfigPath: "/tmp/sovereign-openclaw-home/.openclaw/openclaw.json5",
        runtimeProfilePath: "/tmp/sovereign-openclaw-home/profiles/runtime.json5",
        gatewayEnvPath: "/tmp/sovereign-openclaw-home/gateway.env",
      },
      openclawProfile: {
        plugins: {
          allow: ["matrix"],
        },
        agents: [
          {
            id: "bitcoin-skill-match",
            templateRef: botPackage.templateRef,
            workspace: "/tmp/bitcoin-skill-match",
            matrix: {
              localpart: "bitcoin-skill-match",
              userId: "@bitcoin-skill-match:matrix.example.org",
              accessTokenSecretRef: "file:/tmp/bitcoin-skill-match.token",
            },
          },
          {
            id: "node-operator",
            workspace: "/tmp/node-operator",
            matrix: {
              localpart: "node-operator",
              userId: "@node-operator:matrix.example.org",
              accessTokenSecretRef: "file:/tmp/node-operator.token",
            },
          },
        ],
        crons: [],
      },
      imap: {
        status: "configured",
        protocol: "imap",
        host: "imap.example.org",
        port: 993,
        tls: true,
        username: "operator@example.org",
        mailbox: "INBOX",
        secretRef: "file:/tmp/imap-secret",
      },
      bots: {
        config: {},
        instances: [],
      },
      matrix: {
        accessMode: "direct",
        homeserverDomain: "matrix.example.org",
        federationEnabled: false,
        publicBaseUrl: "https://matrix.example.org",
        adminBaseUrl: "http://127.0.0.1:8008",
        operator: {
          userId: "@operator:matrix.example.org",
        },
        bot: {
          localpart: "bitcoin-skill-match",
          userId: "@bitcoin-skill-match:matrix.example.org",
          accessTokenSecretRef: "file:/tmp/bitcoin-skill-match.token",
        },
        alertRoom: {
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        },
      },
      templates: {
        installed: [],
      },
      sovereignTools: {
        instances: [],
      },
    };

    const bindingsInvoker = service as unknown as {
      ensureManagedAgentOpenClawBindings(config: RuntimeConfig): Promise<void>;
    };

    await bindingsInvoker.ensureManagedAgentOpenClawBindings(runtimeConfig);

    expect(commandCalls.includes("openclaw plugins enable matrix")).toBe(true);
    expect(
      commandCalls.includes(
        "openclaw agents bind --agent bitcoin-skill-match --bind matrix:bitcoin-skill-match",
      ),
    ).toBe(false);
    expect(
      commandCalls.includes("openclaw agents bind --agent bitcoin-skill-match --bind matrix"),
    ).toBe(true);
    expect(
      commandCalls.includes(
        "openclaw agents bind --agent node-operator --bind matrix:node-operator",
      ),
    ).toBe(true);
    expect(
      commandCalls.includes("openclaw agents bind --agent node-operator --bind matrix:default"),
    ).toBe(false);
    expect(
      commandCalls.includes(
        "openclaw agents bind --agent bitcoin-skill-match --bind matrix:default",
      ),
    ).toBe(false);
  });

  it("persists agent.matrix before attempting room-membership calls so a failed invite still yields usable config", async () => {
    // Regression: the mail-sentinel live e2e bricked after a Matrix wipe
    // because ensureManagedAgentMatrixIdentity persisted agent.matrix only
    // AFTER calling ensureMatrixUserInAlertRoom. When that invite failed
    // (Synapse 403 "already in the room" for a fresh agent-equals-bot case
    // that the tolerance regex occasionally missed during eventual-consistency
    // gaps), the whole call threw and agent.matrix stayed null. The
    // mail-sentinel CLI then failed every subsequent `policy list --json`
    // with "Missing secret reference" and the test harness couldn't boot.
    //
    // The fix reorders the writes: agent.matrix is populated from the just-
    // minted login session BEFORE the invite/join calls. A failed invite
    // now still propagates the error upward (and the install step warn-wraps
    // it), but subsequent runs find agent.matrix populated and proceed.
    const botPackage = buildTestLoadedBotPackage({
      id: "solo-agent",
      displayName: "Solo Agent",
      description: "Dedicated-account agent with no localpart collision.",
      matrixMode: "dedicated-account",
    });
    const paths: SovereignPaths = {
      configPath: "/tmp/sovereign-node.json5",
      secretsDir: "/tmp/sovereign-secrets",
      stateDir: "/tmp/sovereign-state",
      logsDir: "/tmp/sovereign-logs",
      installJobsDir: "/tmp/sovereign-install-jobs",
      openclawServiceHome: "/tmp/sovereign-openclaw-home",
      provenancePath: "/tmp/sovereign-install-provenance.json",
      backupsDir: "/tmp/sovereign-backups",
    };
    const fetchCalls: string[] = [];
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => {
          throw new Error("not used");
        },
      },
      openclawGatewayServiceManager: {
        install: async () => {
          throw new Error("not used");
        },
        start: async () => {
          throw new Error("not used");
        },
        restart: async () => {
          throw new Error("not used");
        },
      },
      botCatalog: {
        listPackages: async () => [botPackage],
        getPackage: async () => botPackage,
        getDefaultSelectedIds: async () => [],
        findPackageByTemplateRef: async (ref) =>
          ref === botPackage.templateRef ? botPackage : null,
        getRepoDir: async () => "/tmp/sovereign-ai-bots-mock",
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async () => {
          throw new Error("not used");
        },
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.e2e.sovereign.local",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }) => ({
          command: [command, ...(args ?? [])].join(" "),
          exitCode: 0,
          stdout: "",
          stderr: "",
        }),
      },
      fetchImpl: async (url: string) => {
        fetchCalls.push(url);
        // Admin user upsert (PUT /_synapse/admin/v2/users/...): ok
        if (url.includes("/_synapse/admin/v2/users/")) {
          return new Response(JSON.stringify({ name: "@solo-agent:e2e.sovereign.local" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        // Login: succeed with a fresh token
        if (url.includes("/_matrix/client/v3/login")) {
          return new Response(
            JSON.stringify({
              user_id: "@solo-agent:e2e.sovereign.local",
              access_token: "solo-agent-fresh-token",
              device_id: "DEV",
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        // Invite: simulate a transient 403 that the tolerance regex doesn't
        // match (e.g. "You are not in the room") to force the post-fix path
        // through its error propagation.
        if (url.includes("/invite")) {
          return new Response(
            JSON.stringify({
              errcode: "M_FORBIDDEN",
              error: "Some other forbidden reason without the magic phrase",
            }),
            {
              status: 403,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    const runtimeConfig: RuntimeConfig = {
      openrouter: {
        model: "qwen/qwen-2.5-7b-instruct",
        apiKeySecretRef: "env:OPENROUTER_API_KEY",
        privacy: { zdr: true, dataCollection: "deny", allowFallbacks: false },
      },
      openclaw: {
        managedInstallation: true,
        installMethod: "install_sh",
        requestedVersion: "0.2.0",
        openclawHome: "/tmp/sovereign-openclaw-home/.openclaw",
        runtimeConfigPath: "/tmp/sovereign-openclaw-home/.openclaw/openclaw.json5",
        runtimeProfilePath: "/tmp/sovereign-openclaw-home/profiles/runtime.json5",
        gatewayEnvPath: "/tmp/sovereign-openclaw-home/gateway.env",
      },
      openclawProfile: {
        plugins: { allow: ["matrix"] },
        agents: [
          {
            id: "solo-agent",
            templateRef: botPackage.templateRef,
            workspace: "/tmp/solo-agent",
          },
        ],
        crons: [],
      },
      imap: {
        status: "configured",
        protocol: "imap",
        host: "imap.example.org",
        port: 993,
        tls: true,
        username: "operator@example.org",
        mailbox: "INBOX",
        secretRef: "file:/tmp/imap-secret",
      },
      bots: { config: {}, instances: [] },
      matrix: {
        accessMode: "direct",
        homeserverDomain: "e2e.sovereign.local",
        federationEnabled: false,
        publicBaseUrl: "https://matrix.e2e.sovereign.local",
        adminBaseUrl: "http://127.0.0.1:8008",
        operator: {
          userId: "@operator:e2e.sovereign.local",
          accessTokenSecretRef: "file:/tmp/operator.token",
        },
        bot: {
          localpart: "primary-bot",
          userId: "@primary-bot:e2e.sovereign.local",
          accessTokenSecretRef: "file:/tmp/bot.token",
        },
        alertRoom: {
          roomId: "!alerts:e2e.sovereign.local",
          roomName: "Sovereign Alerts",
        },
      },
      templates: { installed: [] },
      sovereignTools: { instances: [] },
    };

    // Pre-stub secret resolution/writing so we don't touch disk.
    const secretOverrides = new Map<string, string>([
      ["file:/tmp/operator.token", "operator-token"],
      ["file:/tmp/sovereign-secrets/matrix-agent-solo-agent-password", "solo-agent-password"],
    ]);
    (
      service as unknown as {
        resolveSecretRef(ref: string): Promise<string>;
      }
    ).resolveSecretRef = async (ref: string) => {
      const value = secretOverrides.get(ref);
      if (value === undefined) throw new Error(`Unexpected secret ref: ${ref}`);
      return value;
    };
    (
      service as unknown as {
        writeManagedSecretFile(name: string, contents: string): Promise<string>;
      }
    ).writeManagedSecretFile = async (name) => `file:/tmp/sovereign-secrets/${name}`;
    (
      service as unknown as {
        writeManagedAgentAccessTokenFile(
          config: RuntimeConfig,
          name: string,
          token: string,
        ): Promise<string>;
      }
    ).writeManagedAgentAccessTokenFile = async (_config, name) =>
      `file:/tmp/sovereign-secrets/matrix-agent-access-tokens/${name}`;

    const invoker = service as unknown as {
      ensureManagedAgentMatrixIdentity(
        config: RuntimeConfig,
        agentId: string,
      ): Promise<{ runtimeConfig: RuntimeConfig; changed: boolean }>;
    };
    await expect(
      invoker.ensureManagedAgentMatrixIdentity(runtimeConfig, "solo-agent"),
    ).rejects.toThrow(/Failed to invite @solo-agent/);
    // The critical assertion: even though the invite failed and the call
    // threw, entry.matrix is now populated so the mail-sentinel CLI and
    // downstream tooling can still resolve secretRefs.
    expect(runtimeConfig.openclawProfile.agents[0]?.matrix).toEqual({
      localpart: "solo-agent",
      userId: "@solo-agent:e2e.sovereign.local",
      passwordSecretRef: "file:/tmp/sovereign-secrets/matrix-agent-solo-agent-password",
      accessTokenSecretRef:
        "file:/tmp/sovereign-secrets/matrix-agent-access-tokens/matrix-agent-solo-agent-access-token",
    });
    // Sanity: the admin/login/invite calls all fired.
    expect(fetchCalls.some((u) => u.includes("/_synapse/admin/v2/users/"))).toBe(true);
    expect(fetchCalls.some((u) => u.includes("/login"))).toBe(true);
    expect(fetchCalls.some((u) => u.includes("/invite"))).toBe(true);
  });

  describe("ensureManagedAgentMatrixIdentity avatar provisioning", () => {
    type UploadMediaInput = {
      baseUrl: string;
      accessToken: string;
      fileName: string;
      contentType: string;
      data: Uint8Array;
    };
    type SetUserAvatarInput = {
      baseUrl: string;
      userId: string;
      accessToken: string;
      contentUri: string;
    };

    const buildAvatarHarness = async (options: {
      botAvatarBytes?: Buffer;
      serviceBotAvatarBytes?: Buffer;
      previousAvatarSha256?: string;
      uploadMediaImpl?: (input: UploadMediaInput) => Promise<{ contentUri: string }>;
      setUserAvatarImpl?: (input: SetUserAvatarInput) => Promise<void>;
    }): Promise<{
      service: RealInstallerService;
      runtimeConfig: RuntimeConfig;
      botPackage: LoadedBotPackage;
      uploadCalls: UploadMediaInput[];
      setUserAvatarCalls: SetUserAvatarInput[];
      cleanup: () => Promise<void>;
    }> => {
      const uploadMediaImpl = options.uploadMediaImpl;
      const setUserAvatarImpl = options.setUserAvatarImpl;
      const repoDir = await mkdtemp(join(tmpdir(), "sovereign-agent-avatar-"));
      const botPackage = buildTestLoadedBotPackage({
        id: "solo-agent",
        displayName: "Solo Agent",
        description: "Dedicated-account agent.",
        matrixMode: "dedicated-account",
      });
      const botPackageDir = join(repoDir, "bots", botPackage.manifest.id);
      await mkdir(botPackageDir, { recursive: true });
      if (options.botAvatarBytes !== undefined) {
        await writeFile(join(botPackageDir, "avatar.png"), options.botAvatarBytes);
      }
      if (options.serviceBotAvatarBytes !== undefined) {
        await writeFile(join(repoDir, "service-bot.png"), options.serviceBotAvatarBytes);
      }

      const patchedBotPackage: LoadedBotPackage = { ...botPackage, rootDir: botPackageDir };

      const paths: SovereignPaths = {
        configPath: "/tmp/sovereign-node.json5",
        secretsDir: "/tmp/sovereign-secrets",
        stateDir: "/tmp/sovereign-state",
        logsDir: "/tmp/sovereign-logs",
        installJobsDir: "/tmp/sovereign-install-jobs",
        openclawServiceHome: "/tmp/sovereign-openclaw-home",
        provenancePath: "/tmp/sovereign-install-provenance.json",
        backupsDir: "/tmp/sovereign-backups",
      };
      const uploadCalls: UploadMediaInput[] = [];
      const setUserAvatarCalls: SetUserAvatarInput[] = [];
      const service = new RealInstallerService(createLogger(), paths, {
        openclawBootstrapper: {
          refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
          detectInstalled: async () => null,
          ensureInstalled: async () => {
            throw new Error("not used");
          },
        },
        openclawGatewayServiceManager: {
          install: async () => {
            throw new Error("not used");
          },
          start: async () => {
            throw new Error("not used");
          },
          restart: async () => {
            throw new Error("not used");
          },
        },
        botCatalog: {
          listPackages: async () => [patchedBotPackage],
          getPackage: async (id) => {
            if (id !== patchedBotPackage.manifest.id) {
              throw { code: "BOT_PACKAGE_NOT_FOUND", message: "x", retryable: false };
            }
            return patchedBotPackage;
          },
          getDefaultSelectedIds: async () => [],
          findPackageByTemplateRef: async (ref) =>
            ref === patchedBotPackage.templateRef ? patchedBotPackage : null,
          getRepoDir: async () => repoDir,
        },
        preflightChecker: {
          run: async () => ({
            mode: "bundled_matrix",
            overall: "pass",
            checks: [],
            recommendedActions: [],
          }),
        },
        imapTester: {
          test: async () => {
            throw new Error("not used");
          },
        },
        matrixProvisioner: {
          provision: async () => {
            throw new Error("not used");
          },
          bootstrapAccounts: async () => {
            throw new Error("not used");
          },
          bootstrapRoom: async () => {
            throw new Error("not used");
          },
          test: async () => ({
            ok: true,
            homeserverUrl: "https://matrix.e2e.sovereign.local",
            checks: [],
          }),
          ...(uploadMediaImpl === undefined
            ? {}
            : {
                uploadMedia: async (input: UploadMediaInput) => {
                  uploadCalls.push(input);
                  return await uploadMediaImpl(input);
                },
              }),
          ...(setUserAvatarImpl === undefined
            ? {}
            : {
                setUserAvatar: async (input: SetUserAvatarInput) => {
                  setUserAvatarCalls.push(input);
                  return await setUserAvatarImpl(input);
                },
              }),
        },
        execRunner: {
          run: async ({ command, args }) => ({
            command: [command, ...(args ?? [])].join(" "),
            exitCode: 0,
            stdout: "",
            stderr: "",
          }),
        },
        fetchImpl: async (url: string) => {
          if (url.includes("/_synapse/admin/v2/users/")) {
            return new Response(JSON.stringify({ name: "@solo-agent:e2e.sovereign.local" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (url.includes("/_matrix/client/v3/login")) {
            return new Response(
              JSON.stringify({
                user_id: "@solo-agent:e2e.sovereign.local",
                access_token: "solo-agent-fresh-token",
                device_id: "DEV",
              }),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            );
          }
          // Tolerate invite/join success + allowedUsers no-op.
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      });

      const secretOverrides = new Map<string, string>([
        ["file:/tmp/operator.token", "operator-token"],
        ["file:/tmp/sovereign-secrets/matrix-agent-solo-agent-password", "solo-agent-password"],
      ]);
      (service as unknown as { resolveSecretRef(ref: string): Promise<string> }).resolveSecretRef =
        async (ref: string) => {
          const value = secretOverrides.get(ref);
          if (value === undefined) throw new Error(`Unexpected secret ref: ${ref}`);
          return value;
        };
      (
        service as unknown as {
          writeManagedSecretFile(name: string, contents: string): Promise<string>;
        }
      ).writeManagedSecretFile = async (name) => `file:/tmp/sovereign-secrets/${name}`;
      (
        service as unknown as {
          writeManagedAgentAccessTokenFile(
            config: RuntimeConfig,
            name: string,
            token: string,
          ): Promise<string>;
        }
      ).writeManagedAgentAccessTokenFile = async (_config, name) =>
        `file:/tmp/sovereign-secrets/matrix-agent-access-tokens/${name}`;

      const runtimeConfig: RuntimeConfig = {
        openrouter: {
          model: "qwen/qwen-2.5-7b-instruct",
          apiKeySecretRef: "env:OPENROUTER_API_KEY",
          privacy: { zdr: true, dataCollection: "deny", allowFallbacks: false },
        },
        openclaw: {
          managedInstallation: true,
          installMethod: "install_sh",
          requestedVersion: "0.2.0",
          openclawHome: "/tmp/sovereign-openclaw-home/.openclaw",
          runtimeConfigPath: "/tmp/sovereign-openclaw-home/.openclaw/openclaw.json5",
          runtimeProfilePath: "/tmp/sovereign-openclaw-home/profiles/runtime.json5",
          gatewayEnvPath: "/tmp/sovereign-openclaw-home/gateway.env",
        },
        openclawProfile: {
          plugins: { allow: ["matrix"] },
          agents: [
            {
              id: "solo-agent",
              templateRef: patchedBotPackage.templateRef,
              workspace: "/tmp/solo-agent",
              ...(options.previousAvatarSha256 === undefined
                ? {}
                : {
                    matrix: {
                      localpart: "solo-agent",
                      userId: "@solo-agent:e2e.sovereign.local",
                      passwordSecretRef:
                        "file:/tmp/sovereign-secrets/matrix-agent-solo-agent-password",
                      accessTokenSecretRef:
                        "file:/tmp/sovereign-secrets/matrix-agent-access-tokens/matrix-agent-solo-agent-access-token",
                      avatarSha256: options.previousAvatarSha256,
                    },
                  }),
            },
          ],
          crons: [],
        },
        imap: {
          status: "configured",
          protocol: "imap",
          host: "imap.example.org",
          port: 993,
          tls: true,
          username: "operator@example.org",
          mailbox: "INBOX",
          secretRef: "file:/tmp/imap-secret",
        },
        bots: { config: {}, instances: [] },
        matrix: {
          accessMode: "direct",
          homeserverDomain: "e2e.sovereign.local",
          federationEnabled: false,
          publicBaseUrl: "https://matrix.e2e.sovereign.local",
          adminBaseUrl: "http://127.0.0.1:8008",
          operator: {
            userId: "@operator:e2e.sovereign.local",
            accessTokenSecretRef: "file:/tmp/operator.token",
          },
          bot: {
            localpart: "primary-bot",
            userId: "@primary-bot:e2e.sovereign.local",
            accessTokenSecretRef: "file:/tmp/bot.token",
          },
          alertRoom: {
            roomId: "!alerts:e2e.sovereign.local",
            roomName: "Sovereign Alerts",
          },
        },
        templates: { installed: [] },
        sovereignTools: { instances: [] },
      };

      return {
        service,
        runtimeConfig,
        botPackage: patchedBotPackage,
        uploadCalls,
        setUserAvatarCalls,
        cleanup: async () => await rm(repoDir, { recursive: true, force: true }),
      };
    };

    const invokeEnsure = (
      service: RealInstallerService,
    ): ((
      config: RuntimeConfig,
      agentId: string,
    ) => Promise<{ runtimeConfig: RuntimeConfig; changed: boolean }>) => {
      return (
        service as unknown as {
          ensureManagedAgentMatrixIdentity(
            config: RuntimeConfig,
            agentId: string,
          ): Promise<{ runtimeConfig: RuntimeConfig; changed: boolean }>;
        }
      ).ensureManagedAgentMatrixIdentity.bind(service);
    };

    it("uploads the bot package avatar and persists its sha on first run", async () => {
      const botBytes = Buffer.from("bot-avatar-bytes");
      const { service, runtimeConfig, uploadCalls, setUserAvatarCalls, cleanup } =
        await buildAvatarHarness({
          botAvatarBytes: botBytes,
          uploadMediaImpl: async () => ({ contentUri: "mxc://example/bot" }),
          setUserAvatarImpl: async () => undefined,
        });
      try {
        await invokeEnsure(service)(runtimeConfig, "solo-agent");
        expect(uploadCalls).toHaveLength(1);
        expect(uploadCalls[0]?.fileName).toBe("avatar.png");
        expect(Buffer.from(uploadCalls[0]?.data ?? new Uint8Array()).equals(botBytes)).toBe(true);
        expect(uploadCalls[0]?.accessToken).toBe("solo-agent-fresh-token");
        expect(setUserAvatarCalls).toHaveLength(1);
        expect(setUserAvatarCalls[0]?.userId).toBe("@solo-agent:e2e.sovereign.local");
        expect(setUserAvatarCalls[0]?.contentUri).toBe("mxc://example/bot");
        const sha = createHash("sha256").update(botBytes).digest("hex");
        expect(runtimeConfig.openclawProfile.agents[0]?.matrix?.avatarSha256).toBe(sha);
      } finally {
        await cleanup();
      }
    });

    it("falls back to service-bot.png when the bot package has no avatar", async () => {
      const serviceBytes = Buffer.from("service-bot-bytes");
      const { service, runtimeConfig, uploadCalls, cleanup } = await buildAvatarHarness({
        serviceBotAvatarBytes: serviceBytes,
        uploadMediaImpl: async () => ({ contentUri: "mxc://example/service" }),
        setUserAvatarImpl: async () => undefined,
      });
      try {
        await invokeEnsure(service)(runtimeConfig, "solo-agent");
        expect(uploadCalls).toHaveLength(1);
        expect(uploadCalls[0]?.fileName).toBe("service-bot.png");
        expect(Buffer.from(uploadCalls[0]?.data ?? new Uint8Array()).equals(serviceBytes)).toBe(
          true,
        );
        const sha = createHash("sha256").update(serviceBytes).digest("hex");
        expect(runtimeConfig.openclawProfile.agents[0]?.matrix?.avatarSha256).toBe(sha);
      } finally {
        await cleanup();
      }
    });

    it("skips upload when the persisted sha matches the bot avatar", async () => {
      const botBytes = Buffer.from("bot-avatar-bytes");
      const sha = createHash("sha256").update(botBytes).digest("hex");
      const { service, runtimeConfig, uploadCalls, setUserAvatarCalls, cleanup } =
        await buildAvatarHarness({
          botAvatarBytes: botBytes,
          previousAvatarSha256: sha,
          uploadMediaImpl: async () => ({ contentUri: "mxc://should/not/be/called" }),
          setUserAvatarImpl: async () => undefined,
        });
      try {
        await invokeEnsure(service)(runtimeConfig, "solo-agent");
        expect(uploadCalls).toHaveLength(0);
        expect(setUserAvatarCalls).toHaveLength(0);
        expect(runtimeConfig.openclawProfile.agents[0]?.matrix?.avatarSha256).toBe(sha);
      } finally {
        await cleanup();
      }
    });

    it("clears the avatarSha256 when no avatar is available anywhere", async () => {
      const { service, runtimeConfig, uploadCalls, setUserAvatarCalls, cleanup } =
        await buildAvatarHarness({
          uploadMediaImpl: async () => ({ contentUri: "mxc://should/not/be/called" }),
          setUserAvatarImpl: async () => undefined,
        });
      try {
        await invokeEnsure(service)(runtimeConfig, "solo-agent");
        expect(uploadCalls).toHaveLength(0);
        expect(setUserAvatarCalls).toHaveLength(0);
        expect(runtimeConfig.openclawProfile.agents[0]?.matrix?.avatarSha256).toBeUndefined();
      } finally {
        await cleanup();
      }
    });

    it("keeps the previous sha and does not fail the identity step when uploadMedia throws", async () => {
      const botBytes = Buffer.from("bot-avatar-bytes");
      const { service, runtimeConfig, cleanup } = await buildAvatarHarness({
        botAvatarBytes: botBytes,
        previousAvatarSha256: "previous-sha",
        uploadMediaImpl: async () => {
          throw new Error("rate limited");
        },
        setUserAvatarImpl: async () => undefined,
      });
      try {
        const result = await invokeEnsure(service)(runtimeConfig, "solo-agent");
        expect(result.runtimeConfig.openclawProfile.agents[0]?.matrix?.avatarSha256).toBe(
          "previous-sha",
        );
      } finally {
        await cleanup();
      }
    });

    it("skips avatar provisioning entirely when the provisioner exposes no uploadMedia", async () => {
      const botBytes = Buffer.from("bot-avatar-bytes");
      const { service, runtimeConfig, uploadCalls, setUserAvatarCalls, cleanup } =
        await buildAvatarHarness({
          botAvatarBytes: botBytes,
        });
      try {
        await invokeEnsure(service)(runtimeConfig, "solo-agent");
        expect(uploadCalls).toHaveLength(0);
        expect(setUserAvatarCalls).toHaveLength(0);
        expect(runtimeConfig.openclawProfile.agents[0]?.matrix?.avatarSha256).toBeUndefined();
      } finally {
        await cleanup();
      }
    });
  });

  it("resolves configured runtime ownership from the service identity when running as root", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-ownership-test-"));
    const getuidMock =
      typeof process.getuid === "function"
        ? vi
            .spyOn(process as typeof process & { getuid: () => number }, "getuid")
            .mockImplementation(() => 0)
        : null;
    const commandCalls: string[] = [];
    const service = new RealInstallerService(
      createLogger(),
      {
        configPath: "/tmp/sovereign-node.json5",
        secretsDir: "/tmp/sovereign-secrets",
        stateDir: "/tmp/sovereign-state",
        logsDir: "/tmp/sovereign-logs",
        installJobsDir: "/tmp/sovereign-install-jobs",
        openclawServiceHome: "/tmp/sovereign-openclaw-home",
        provenancePath: "/tmp/sovereign-install-provenance.json",
        backupsDir: "/tmp/sovereign-backups",
      },
      {
        openclawBootstrapper: {
          refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
          detectInstalled: async () => null,
          ensureInstalled: async () => {
            throw new Error("not used");
          },
        },
        openclawGatewayServiceManager: {
          install: async () => {
            throw new Error("not used");
          },
          start: async () => {
            throw new Error("not used");
          },
          restart: async () => {
            throw new Error("not used");
          },
        },
        managedAgentRegistrar: {
          register: async () => {
            throw new Error("not used");
          },
        },
        preflightChecker: {
          run: async () => {
            throw new Error("not used");
          },
        },
        imapTester: {
          test: async () => {
            throw new Error("not used");
          },
        },
        matrixProvisioner: {
          provision: async () => {
            throw new Error("not used");
          },
          bootstrapAccounts: async () => {
            throw new Error("not used");
          },
          bootstrapRoom: async () => {
            throw new Error("not used");
          },
          test: async () => ({
            ok: true,
            homeserverUrl: "https://matrix.example.org",
            checks: [],
          }),
        },
        execRunner: {
          run: async ({ command, args }): Promise<ExecResult> => {
            const serialized = [command, ...(args ?? [])].join(" ");
            commandCalls.push(serialized);
            if (serialized === "getent passwd runner") {
              return {
                command: serialized,
                exitCode: 0,
                stdout: "runner:x:1001:1001::/home/runner:/bin/bash\n",
                stderr: "",
              };
            }
            return {
              command: serialized,
              exitCode: 1,
              stdout: "",
              stderr: "unexpected command",
            };
          },
        },
      },
    );

    const runtimeConfig = {
      openclaw: {
        serviceUser: "runner",
        serviceGroup: "runner",
      },
    } as RuntimeConfig;

    try {
      const ownership = await (
        service as unknown as {
          resolveConfiguredRuntimeOwnership(
            config: RuntimeConfig,
          ): Promise<{ uid: number; gid: number } | null>;
        }
      ).resolveConfiguredRuntimeOwnership(runtimeConfig);

      expect(ownership).toEqual({ uid: 1001, gid: 1001 });
      expect(commandCalls).toEqual(["getent passwd runner"]);

      const tempFile = join(tempRoot, "ownership-seed-test");
      await writeFile(tempFile, "test", "utf8");
      await (
        service as unknown as {
          applyConfiguredRuntimeOwnership(path: string, config: RuntimeConfig): Promise<void>;
        }
      ).applyConfiguredRuntimeOwnership(tempFile, runtimeConfig);

      const cachedOwnership = (
        service as unknown as {
          resolvedRuntimeOwnership: { uid: number; gid: number } | null | undefined;
        }
      ).resolvedRuntimeOwnership;
      expect(cachedOwnership).toEqual({ uid: 1001, gid: 1001 });
    } finally {
      getuidMock?.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("stores managed agent access tokens under a shared node-owned directory", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-agent-token-test-"));
    const getuidMock =
      typeof process.getuid === "function"
        ? vi
            .spyOn(process as typeof process & { getuid: () => number }, "getuid")
            .mockImplementation(() => 0)
        : null;
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await mkdir(dirname(paths.configPath), { recursive: true });
    await mkdir(paths.secretsDir, { recursive: true });
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => {
          throw new Error("not used");
        },
      },
      openclawGatewayServiceManager: {
        install: async () => {
          throw new Error("not used");
        },
        start: async () => {
          throw new Error("not used");
        },
        restart: async () => {
          throw new Error("not used");
        },
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async () => ({
          ok: true,
          host: "imap.example.org",
          port: 993,
          tls: true,
          auth: "ok",
          mailbox: "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }): Promise<ExecResult> => {
          const serialized = [command, ...(args ?? [])].join(" ");
          if (serialized === "getent passwd runner") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "runner:x:1001:1001::/home/runner:/bin/bash\n",
              stderr: "",
            };
          }
          if (serialized === "getent group gateway-bots") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "gateway-bots:x:1002:\n",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
    });
    const runtimeConfig = {
      openclaw: {
        serviceUser: "runner",
        serviceGroup: "gateway-bots",
      },
    } as RuntimeConfig;

    try {
      const ownership = await (
        service as unknown as {
          resolveManagedAgentAccessTokenOwnership(
            config: RuntimeConfig,
          ): Promise<{ uid: number; gid: number } | null>;
        }
      ).resolveManagedAgentAccessTokenOwnership(runtimeConfig);

      expect(ownership).toEqual({
        uid: (await stat(dirname(paths.configPath))).uid,
        gid: 1002,
      });

      const secretRef = await (
        service as unknown as {
          writeManagedAgentAccessTokenFile(
            config: RuntimeConfig,
            fileName: string,
            value: string,
          ): Promise<string>;
        }
      ).writeManagedAgentAccessTokenFile(
        runtimeConfig,
        "matrix-agent-mail-sentinel-access-token",
        "shared-token",
      );

      const tokenPath = managedAgentAccessTokenPath(paths, "mail-sentinel");
      expect(secretRef).toBe(`file:${tokenPath}`);
      expect(await readFile(tokenPath, "utf8")).toBe("shared-token\n");
      expect((await stat(tokenPath)).mode & 0o777).toBe(0o640);
      expect((await stat(managedAgentAccessTokenDir(paths))).mode & 0o7777).toBe(0o2750);
    } finally {
      getuidMock?.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("stores managed secrets under the configured service identity in root installs", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-managed-secret-test-"));
    const getuidMock =
      typeof process.getuid === "function"
        ? vi
            .spyOn(process as typeof process & { getuid: () => number }, "getuid")
            .mockImplementation(() => 0)
        : null;
    const priorSudoUser = process.env.SUDO_USER;
    const priorServiceUser = process.env.SOVEREIGN_NODE_SERVICE_USER;
    const priorServiceGroup = process.env.SOVEREIGN_NODE_SERVICE_GROUP;
    process.env.SUDO_USER = "runner";
    delete process.env.SOVEREIGN_NODE_SERVICE_USER;
    delete process.env.SOVEREIGN_NODE_SERVICE_GROUP;

    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => {
          throw new Error("not used");
        },
      },
      openclawGatewayServiceManager: {
        install: async () => {
          throw new Error("not used");
        },
        start: async () => {
          throw new Error("not used");
        },
        restart: async () => {
          throw new Error("not used");
        },
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async () => ({
          ok: true,
          host: "imap.example.org",
          port: 993,
          tls: true,
          auth: "ok",
          mailbox: "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }): Promise<ExecResult> => {
          const serialized = [command, ...(args ?? [])].join(" ");
          if (serialized === "getent passwd runner") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "runner:x:1001:1001::/home/runner:/bin/bash\n",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
    });

    try {
      const secretRef = await (
        service as unknown as {
          writeManagedSecretFile(fileName: string, value: string): Promise<string>;
        }
      ).writeManagedSecretFile("matrix-agent-mail-sentinel-access-token", "token-value");

      expect(secretRef).toBe(
        `file:${join(paths.secretsDir, "matrix-agent-mail-sentinel-access-token")}`,
      );
      expect(
        await readFile(join(paths.secretsDir, "matrix-agent-mail-sentinel-access-token"), "utf8"),
      ).toBe("token-value\n");
      expect((await stat(paths.secretsDir)).mode & 0o777).toBe(0o700);

      const cachedOwnership = (
        service as unknown as {
          resolvedRuntimeOwnership: { uid: number; gid: number } | null | undefined;
        }
      ).resolvedRuntimeOwnership;
      expect(cachedOwnership).toEqual({ uid: 1001, gid: 1001 });

      const runtimeOwnership = await (
        service as unknown as {
          resolveRuntimeOwnership(): Promise<{ uid: number; gid: number } | null>;
        }
      ).resolveRuntimeOwnership();
      expect(runtimeOwnership).toEqual({ uid: 1001, gid: 1001 });
    } finally {
      getuidMock?.mockRestore();
      if (priorSudoUser === undefined) {
        delete process.env.SUDO_USER;
      } else {
        process.env.SUDO_USER = priorSudoUser;
      }
      if (priorServiceUser === undefined) {
        delete process.env.SOVEREIGN_NODE_SERVICE_USER;
      } else {
        process.env.SOVEREIGN_NODE_SERVICE_USER = priorServiceUser;
      }
      if (priorServiceGroup === undefined) {
        delete process.env.SOVEREIGN_NODE_SERVICE_GROUP;
      } else {
        process.env.SOVEREIGN_NODE_SERVICE_GROUP = priorServiceGroup;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("defaults the managed service identity to the invoking sudo user in root installs", () => {
    const getuidMock =
      typeof process.getuid === "function"
        ? vi
            .spyOn(process as typeof process & { getuid: () => number }, "getuid")
            .mockImplementation(() => 0)
        : null;
    const priorSudoUser = process.env.SUDO_USER;
    const priorServiceUser = process.env.SOVEREIGN_NODE_SERVICE_USER;
    const priorServiceGroup = process.env.SOVEREIGN_NODE_SERVICE_GROUP;
    process.env.SUDO_USER = "runner";
    delete process.env.SOVEREIGN_NODE_SERVICE_USER;
    delete process.env.SOVEREIGN_NODE_SERVICE_GROUP;

    const service = new RealInstallerService(
      createLogger(),
      {
        configPath: "/tmp/sovereign-node.json5",
        secretsDir: "/tmp/sovereign-secrets",
        stateDir: "/tmp/sovereign-state",
        logsDir: "/tmp/sovereign-logs",
        installJobsDir: "/tmp/sovereign-install-jobs",
        openclawServiceHome: "/tmp/sovereign-openclaw-home",
        provenancePath: "/tmp/sovereign-install-provenance.json",
        backupsDir: "/tmp/sovereign-backups",
      },
      {
        openclawBootstrapper: {
          refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
          detectInstalled: async () => null,
          ensureInstalled: async () => {
            throw new Error("not used");
          },
        },
        openclawGatewayServiceManager: {
          install: async () => {
            throw new Error("not used");
          },
          start: async () => {
            throw new Error("not used");
          },
          restart: async () => {
            throw new Error("not used");
          },
        },
        managedAgentRegistrar: {
          register: async () => {
            throw new Error("not used");
          },
        },
        preflightChecker: {
          run: async () => ({
            ok: true,
            mode: "bundled_matrix",
            overall: "pass",
            checks: [],
            recommendedActions: [],
          }),
        },
        imapTester: {
          test: async () => {
            throw new Error("not used");
          },
        },
        matrixProvisioner: {
          provision: async () => {
            throw new Error("not used");
          },
          bootstrapAccounts: async () => {
            throw new Error("not used");
          },
          bootstrapRoom: async () => {
            throw new Error("not used");
          },
          test: async () => ({
            ok: true,
            homeserverUrl: "https://matrix.example.org",
            checks: [],
          }),
        },
      },
    );

    try {
      const internals = service as unknown as {
        getConfiguredServiceIdentity(config?: RuntimeConfig): {
          user: string;
          group: string;
        };
        shouldPreferSystemGatewayService(config?: RuntimeConfig): boolean;
      };

      expect(internals.getConfiguredServiceIdentity()).toEqual({
        user: "runner",
        group: "runner",
      });
      expect(internals.shouldPreferSystemGatewayService()).toBe(true);
    } finally {
      if (priorSudoUser === undefined) {
        delete process.env.SUDO_USER;
      } else {
        process.env.SUDO_USER = priorSudoUser;
      }
      if (priorServiceUser === undefined) {
        delete process.env.SOVEREIGN_NODE_SERVICE_USER;
      } else {
        process.env.SOVEREIGN_NODE_SERVICE_USER = priorServiceUser;
      }
      if (priorServiceGroup === undefined) {
        delete process.env.SOVEREIGN_NODE_SERVICE_GROUP;
      } else {
        process.env.SOVEREIGN_NODE_SERVICE_GROUP = priorServiceGroup;
      }
      getuidMock?.mockRestore();
    }
  });

  it("builds status from runtime config and OpenClaw probes", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }) => {
          const serialized = [command, ...(args ?? [])].join(" ");
          if (serialized === "openclaw gateway status") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "running",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized === "openclaw agents list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel\nnode-operator",
              stderr: "",
            };
          }
          if (serialized === "openclaw cron list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel-poll",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
      fetchImpl: async (url) => {
        if (!url.includes("/joined_members")) {
          return new Response("not found", { status: 404 });
        }
        return new Response(JSON.stringify({ joined: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    try {
      const status = await service.getStatus();
      expect(status.mode).toBe("bundled_matrix");
      expect(status.openclaw.cliInstalled).toBe(true);
      expect(status.openclaw.serviceInstalled).toBe(true);
      expect(status.openclaw.serviceState).toBe("running");
      expect(status.openclaw.agentPresent).toBe(true);
      expect(status.openclaw.cronPresent).toBe(true);
      expect(status.matrix.roomReachable).toBe(true);
      expect(status.services.some((entry) => entry.kind === "openclaw")).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("repairs stale Matrix tokens during status and rewrites the OpenClaw runtime", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "var", "backups"),
    };
    const priorOpenrouterApiKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";

    let gatewayRestarts = 0;
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {
          gatewayRestarts += 1;
        },
      },
      managedAgentRegistrar: {
        register: async (input) => ({
          agentId: input.agentId,
          workspaceDir: input.workspaceDir,
          agentCommand: `openclaw agents upsert --id ${input.agentId}`,
          ...(input.cron === undefined ? {} : { cronJobId: input.cron.id }),
          ...(input.cron === undefined
            ? {}
            : { cronCommand: `openclaw cron add --name ${input.cron.id}` }),
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: req.matrix.publicBaseUrl,
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => {
          const operatorPasswordPath = join(paths.secretsDir, "matrix-operator.password");
          const botPasswordPath = join(paths.secretsDir, "matrix-mail-sentinel.password");
          await mkdir(paths.secretsDir, { recursive: true });
          await writeFile(operatorPasswordPath, "operator-password\n", "utf8");
          await writeFile(botPasswordPath, "mail-sentinel-password\n", "utf8");
          return {
            operator: {
              localpart: "operator",
              userId: "@operator:matrix.example.org",
              passwordSecretRef: `file:${operatorPasswordPath}`,
              accessToken: "operator-token",
            },
            bot: {
              localpart: "mail-sentinel",
              userId: "@mail-sentinel:matrix.example.org",
              passwordSecretRef: `file:${botPasswordPath}`,
              accessToken: "mail-sentinel-bootstrap-token",
            },
          };
        },
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      execPinning: createTestExecPinning(join(tempRoot, "exec-wrappers")),
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const lobster = maybeHandleInstalledLobsterExec(input);
          if (lobster !== null) {
            return lobster;
          }
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          const approvalsResult = handleExecApprovalsExec(serialized);
          if (approvalsResult !== null) {
            return approvalsResult;
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized === "openclaw gateway status") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "Service: systemd\nState: running",
              stderr: "",
            };
          }
          if (serialized === "openclaw agents list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel",
              stderr: "",
            };
          }
          if (serialized === "openclaw cron list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel-poll",
              stderr: "",
            };
          }
          if (serialized.startsWith("openclaw ")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
      fetchImpl: async (url, init) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url, init);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        const authorization = new Headers(init?.headers).get("Authorization") ?? "";
        const token = authorization.replace(/^Bearer\s+/u, "");
        const validTokens = new Set(["mail-sentinel-bootstrap-token", "mail-sentinel-token"]);
        if (url.endsWith("/_matrix/client/v3/account/whoami")) {
          return new Response(JSON.stringify({ user_id: "@mail-sentinel:matrix.example.org" }), {
            status: validTokens.has(token) ? 200 : 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/joined_members")) {
          return new Response(JSON.stringify({ joined: {} }), {
            status: validTokens.has(token) ? 200 : 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/send/m.room.message/")) {
          return new Response(JSON.stringify({ event_id: "$evt1" }), {
            status: validTokens.has(token) ? 200 : 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const req = buildInstallRequest();
      req.openrouter = {
        model: "qwen/qwen-2.5-7b-instruct",
        secretRef: "env:OPENROUTER_API_KEY",
      };
      req.bots = {
        selected: ["mail-sentinel"],
      };

      const started = await service.startInstall(req);
      const finished = await waitForJob(service, started.job.jobId);
      expect(finished.job.state).toBe("succeeded");

      const runtimeConfigRaw = await readFile(paths.configPath, "utf8");
      const runtimeConfig = JSON.parse(runtimeConfigRaw) as {
        openrouter?: { apiKeySecretRef?: string };
        matrix?: {
          bot?: {
            accessTokenSecretRef?: string;
          };
        };
        openclawProfile?: {
          agents?: Array<{
            id?: string;
            matrix?: {
              accessTokenSecretRef?: string;
            };
          }>;
        };
      };

      // Issue #164: env: secretRefs must be materialized to file: refs at
      // install time so the api service (running under systemd, without the
      // installer shell's env) can still resolve them later.
      const expectedOpenrouterSecretRef = `file:${join(paths.secretsDir, "openrouter-api-key")}`;
      expect(runtimeConfig.openrouter?.apiKeySecretRef).toBe(expectedOpenrouterSecretRef);
      expect((await readFile(join(paths.secretsDir, "openrouter-api-key"), "utf8")).trim()).toBe(
        "sk-or-test",
      );
      const botTokenPath =
        runtimeConfig.matrix?.bot?.accessTokenSecretRef?.startsWith("file:") === true
          ? runtimeConfig.matrix.bot.accessTokenSecretRef.slice("file:".length)
          : "";
      const agentTokenPath =
        runtimeConfig.openclawProfile?.agents
          ?.find((agent) => agent.id === "mail-sentinel")
          ?.matrix?.accessTokenSecretRef?.startsWith("file:") === true
          ? (runtimeConfig.openclawProfile.agents
              .find((agent) => agent.id === "mail-sentinel")
              ?.matrix?.accessTokenSecretRef?.slice("file:".length) ?? "")
          : "";
      const openclawConfigPath = join(paths.openclawServiceHome, ".openclaw", "openclaw.json5");
      const initialOpenClawConfig = await readFile(openclawConfigPath, "utf8");
      expect(botTokenPath.length).toBeGreaterThan(0);
      expect(agentTokenPath.length).toBeGreaterThan(0);
      expect(botTokenPath).toBe(managedAgentAccessTokenPath(paths, "mail-sentinel"));
      expect(agentTokenPath).toBe(managedAgentAccessTokenPath(paths, "mail-sentinel"));
      expect(botTokenPath.startsWith(`${paths.secretsDir}/`)).toBe(false);
      expect((await stat(botTokenPath)).mode & 0o777).toBe(0o640);
      expect((await stat(managedAgentAccessTokenDir(paths))).mode & 0o7777).toBe(0o2750);
      expect(initialOpenClawConfig).toContain("mail-sentinel-token");
      const restartCountBeforeRepair = gatewayRestarts;

      await writeFile(botTokenPath, "stale-primary-token\n", "utf8");
      await writeFile(agentTokenPath, "stale-agent-token\n", "utf8");
      await writeFile(
        openclawConfigPath,
        initialOpenClawConfig.replaceAll("mail-sentinel-token", "stale-agent-token"),
        "utf8",
      );
      delete process.env.OPENROUTER_API_KEY;

      const status = await service.getStatus();

      expect(status.matrix.roomReachable).toBe(true);
      expect((await readFile(botTokenPath, "utf8")).trim()).toBe("mail-sentinel-token");
      expect((await readFile(agentTokenPath, "utf8")).trim()).toBe("mail-sentinel-token");
      expect(await readFile(openclawConfigPath, "utf8")).toBe(initialOpenClawConfig);
      expect(gatewayRestarts).toBe(restartCountBeforeRepair + 1);
    } finally {
      if (priorOpenrouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = priorOpenrouterApiKey;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("migrates legacy mail-sentinel request data into bot instances", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);
    const requestPath = join(dirname(paths.configPath), "install-request.json");
    await writeFile(requestPath, `${JSON.stringify(buildInstallRequest(), null, 2)}\n`, "utf8");

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => {
          throw new Error("not used");
        },
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async () => ({
          ok: true,
          host: "imap.example.org",
          port: 993,
          tls: true,
          auth: "ok",
          mailbox: "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
    });

    try {
      const result = await service.migrateLegacyMailSentinel({
        allowedUsers: ["operator"],
      });

      expect(result.changed).toBe(true);
      expect(result.requestFile).toBe(requestPath);
      expect(result.instance.id).toBe("mail-sentinel");
      expect(result.instance.allowedUsers).toEqual(["@operator:matrix.example.org"]);

      const raw = await readFile(requestPath, "utf8");
      // The rewritten request must not carry inline credentials: the
      // fixture's inline OpenRouter key is replaced by its file secretRef.
      expect(raw).not.toMatch(/sk-or-|"password"/);
      expect((await stat(requestPath)).mode & 0o777).toBe(0o640);
      const request = JSON.parse(raw) as {
        openrouter?: { apiKey?: string; secretRef?: string };
        bots?: {
          selected?: string[];
          instances?: Array<{
            id?: string;
            packageId?: string;
            workspace?: string;
            config?: Record<string, unknown>;
            secretRefs?: Record<string, unknown>;
            matrix?: {
              localpart?: string;
              alertRoom?: { roomId?: string; roomName?: string };
              allowedUsers?: string[];
            };
          }>;
        };
      };
      expect(request.openrouter).toEqual({
        model: "qwen/qwen-2.5-7b-instruct",
        secretRef: `file:${join(paths.secretsDir, "openrouter-api-key")}`,
      });
      expect(request.bots?.selected).toContain("mail-sentinel");
      expect(request.bots?.instances).toEqual([
        {
          id: "mail-sentinel",
          packageId: "mail-sentinel",
          workspace: join(paths.stateDir, "mail-sentinel", "workspace"),
          config: {
            pollInterval: "30m",
            lookbackWindow: "1h",
            e2eeAlertRoom: false,
            imapConfigured: true,
            imapHost: "imap.example.org",
            imapPort: 993,
            imapProtocol: "imap",
            imapTls: true,
            imapUsername: "pending",
            imapMailbox: "INBOX",
          },
          secretRefs: {
            imapPassword: "file:/tmp/imap-secret",
          },
          matrix: {
            localpart: "mail-sentinel",
            alertRoom: {
              roomId: "!alerts:matrix.example.org",
              roomName: "Sovereign Alerts",
            },
            allowedUsers: ["@operator:matrix.example.org"],
          },
        },
      ]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("overwrites stale instance imap port/tls/mailbox from the authoritative top-level imap config", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => {
          throw new Error("not used");
        },
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async () => ({
          ok: true,
          host: "127.0.0.1",
          port: 1143,
          tls: true,
          auth: "ok",
          mailbox: "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
    });

    try {
      const internals = service as unknown as {
        applyLegacyMailSentinelRequestedInstanceDefaults(input: {
          entry: {
            id: string;
            packageId: string;
            workspace: string;
            config: Record<string, unknown>;
            secretRefs: Record<string, string>;
            matrix?: Record<string, unknown>;
          };
          imap: RuntimeConfig["imap"];
          matrixRoom: { roomId: string; roomName: string };
          homeserverDomain: string;
          previousRuntimeConfig: RuntimeConfig | null;
        }): {
          id: string;
          config: Record<string, unknown>;
        };
      };

      // Simulate a host that went through PRs #93-#95 and then PR #97:
      // the earlier fixes corrected imapHost/imapUsername/imapConfigured
      // into the install-request, but imapPort stayed at the manifest
      // default 993. PR #97's trigger (`isImapSentinel(imapConfigured)`)
      // does not fire because imapConfigured is already `true`, so the
      // per-key `=== undefined` check in the else branch is reached and
      // the stale 993 survives (it's not undefined, and previous runtime
      // config is also 993).
      const staleInstanceConfig = {
        imapConfigured: true,
        imapHost: "127.0.0.1",
        imapPort: 993,
        imapTls: true,
        imapUsername: "are-you-anatta@pm.me",
        imapMailbox: "INBOX",
        pollInterval: "30m",
      };

      const result = internals.applyLegacyMailSentinelRequestedInstanceDefaults({
        entry: {
          id: "mail-sentinel",
          packageId: "mail-sentinel",
          workspace: "/var/lib/sovereign-node/mail-sentinel/workspace",
          config: { ...staleInstanceConfig },
          secretRefs: {},
        },
        imap: {
          status: "configured",
          protocol: "imap",
          host: "127.0.0.1",
          port: 1143,
          tls: true,
          username: "are-you-anatta@pm.me",
          mailbox: "INBOX",
          secretRef: "file:/etc/sovereign-node/secrets/proton-bridge-imap-password",
        },
        matrixRoom: {
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        },
        homeserverDomain: "matrix.example.org",
        previousRuntimeConfig: {
          bots: {
            instances: [
              {
                id: "mail-sentinel",
                packageId: "mail-sentinel",
                workspace: "/var/lib/sovereign-node/mail-sentinel/workspace",
                config: { ...staleInstanceConfig },
                secretRefs: {},
              },
            ],
          },
        } as unknown as RuntimeConfig,
      });

      // The authoritative top-level imap section says port 1143. The
      // instance must adopt it, regardless of whether imapConfigured was
      // already a non-sentinel value.
      expect(result.config.imapPort).toBe(1143);
      expect(result.config.imapHost).toBe("127.0.0.1");
      expect(result.config.imapTls).toBe(true);
      expect(result.config.imapUsername).toBe("are-you-anatta@pm.me");
      expect(result.config.imapMailbox).toBe("INBOX");
      expect(result.config.imapConfigured).toBe(true);
      // Non-IMAP keys in the entry must be preserved.
      expect(result.config.pollInterval).toBe("30m");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rotates a stale bot-instance alertRoom to the freshly-bootstrapped room", async () => {
    // Regression: when the homeserver is reprovisioned (fresh Matrix
    // provision, postgres wipe, relay slug rotation, etc.) the top-level
    // matrix.alertRoom.roomId gets refreshed but bot-instance
    // matrix.alertRoom.roomId was silently preserved from the previous
    // runtime config. Tool bindings (`instance.matrix.alertRoom.roomId`)
    // then posted alerts into a non-existent room. The e2e manifested as
    // "N recorded alerts, 0 Matrix alerts" forever. The fix rotates the
    // bot-instance roomId to the current install's matrixRoom whenever
    // the previous roomId doesn't match.
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => {
          throw new Error("not used");
        },
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async () => ({
          ok: true,
          host: "127.0.0.1",
          port: 1143,
          tls: true,
          auth: "ok",
          mailbox: "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
    });

    type BotInstanceShape = {
      id: string;
      packageId: string;
      workspace?: string;
      config?: Record<string, unknown>;
      secretRefs?: Record<string, unknown>;
      matrix?: {
        alertRoom?: { roomId: string; roomName: string };
        [key: string]: unknown;
      };
    };
    try {
      const internals = service as unknown as {
        normalizeRequestedBotInstance(input: {
          entry: BotInstanceShape;
          configById: Record<string, Record<string, unknown>>;
          matrixRoom: { roomId: string; roomName: string };
          homeserverDomain: string;
          previousRuntimeConfig: RuntimeConfig | null;
        }): BotInstanceShape;
        applyLegacyMailSentinelRequestedInstanceDefaults(input: {
          entry: BotInstanceShape;
          imap: RuntimeConfig["imap"];
          matrixRoom: { roomId: string; roomName: string };
          homeserverDomain: string;
          previousRuntimeConfig: RuntimeConfig | null;
        }): BotInstanceShape;
      };

      const currentRoom = {
        roomId: "!fresh:matrix.example.org",
        roomName: "Sovereign Alerts",
      };
      const staleRoom = {
        roomId: "!stale:old.homeserver.example",
        roomName: "Sovereign Alerts (old)",
      };

      const previousRuntimeConfig = {
        bots: {
          instances: [
            {
              id: "mail-sentinel",
              packageId: "mail-sentinel",
              workspace: "/var/lib/sovereign-node/mail-sentinel/workspace",
              config: {},
              secretRefs: {},
              matrix: { alertRoom: staleRoom },
            },
          ],
        },
      } as unknown as RuntimeConfig;

      // Path 1: normalizeRequestedBotInstance — the caller doesn't pass a
      // matrix.alertRoom, and the previous runtime has a stale one. The
      // normalized result must use the current install's room.
      const normalized = internals.normalizeRequestedBotInstance({
        entry: {
          id: "mail-sentinel",
          packageId: "mail-sentinel",
        },
        configById: {},
        matrixRoom: currentRoom,
        homeserverDomain: "matrix.example.org",
        previousRuntimeConfig,
      });
      expect(normalized.matrix?.alertRoom?.roomId).toBe(currentRoom.roomId);
      expect(normalized.matrix?.alertRoom?.roomName).toBe(currentRoom.roomName);

      // Path 2: applyLegacyMailSentinelRequestedInstanceDefaults — the
      // legacy mail-sentinel synthesis path also has to rotate. Start
      // from an entry without matrix.alertRoom so the branch fires.
      const legacyResult = internals.applyLegacyMailSentinelRequestedInstanceDefaults({
        entry: {
          id: "mail-sentinel",
          packageId: "mail-sentinel",
          workspace: "/var/lib/sovereign-node/mail-sentinel/workspace",
          config: {},
          secretRefs: {},
        },
        imap: {
          status: "pending",
        } as RuntimeConfig["imap"],
        matrixRoom: currentRoom,
        homeserverDomain: "matrix.example.org",
        previousRuntimeConfig,
      });
      expect(legacyResult.matrix?.alertRoom?.roomId).toBe(currentRoom.roomId);
      expect(legacyResult.matrix?.alertRoom?.roomName).toBe(currentRoom.roomName);

      // Sanity: when the previous roomId DOES match the current one, the
      // fix must not discard the previous entry's metadata (e.g. a custom
      // roomName the operator set explicitly).
      const matchingPreviousRuntimeConfig = {
        bots: {
          instances: [
            {
              id: "mail-sentinel",
              packageId: "mail-sentinel",
              workspace: "/var/lib/sovereign-node/mail-sentinel/workspace",
              config: {},
              secretRefs: {},
              matrix: {
                alertRoom: {
                  roomId: currentRoom.roomId,
                  roomName: "Custom operator-picked name",
                },
              },
            },
          ],
        },
      } as unknown as RuntimeConfig;
      const preserved = internals.normalizeRequestedBotInstance({
        entry: {
          id: "mail-sentinel",
          packageId: "mail-sentinel",
        },
        configById: {},
        matrixRoom: currentRoom,
        homeserverDomain: "matrix.example.org",
        previousRuntimeConfig: matchingPreviousRuntimeConfig,
      });
      expect(preserved.matrix?.alertRoom?.roomId).toBe(currentRoom.roomId);
      expect(preserved.matrix?.alertRoom?.roomName).toBe("Custom operator-picked name");

      // Regression for the explicit-roomId branch. The saved install
      // request file (populated by migrateLegacyMailSentinel) persists
      // bots.instances[].matrix.alertRoom.roomId and replays it across
      // updates. When that saved roomId predates a room rotation, it
      // disagrees with the freshly-bootstrapped matrixRoom. The earlier
      // normalization trusted the explicit value unconditionally,
      // short-circuiting the staleness check. Rotate in this case too.
      const explicitlyStaleResult = internals.normalizeRequestedBotInstance({
        entry: {
          id: "mail-sentinel",
          packageId: "mail-sentinel",
          matrix: {
            alertRoom: staleRoom,
          },
        },
        configById: {},
        matrixRoom: currentRoom,
        homeserverDomain: "matrix.example.org",
        previousRuntimeConfig,
      });
      expect(explicitlyStaleResult.matrix?.alertRoom?.roomId).toBe(currentRoom.roomId);
      expect(explicitlyStaleResult.matrix?.alertRoom?.roomName).toBe(currentRoom.roomName);

      // Operator-picked roomName preserved when explicit roomId matches
      // current install.
      const explicitlyMatchingResult = internals.normalizeRequestedBotInstance({
        entry: {
          id: "mail-sentinel",
          packageId: "mail-sentinel",
          matrix: {
            alertRoom: {
              roomId: currentRoom.roomId,
              roomName: "Custom operator-picked name",
            },
          },
        },
        configById: {},
        matrixRoom: currentRoom,
        homeserverDomain: "matrix.example.org",
        previousRuntimeConfig: null,
      });
      expect(explicitlyMatchingResult.matrix?.alertRoom?.roomId).toBe(currentRoom.roomId);
      expect(explicitlyMatchingResult.matrix?.alertRoom?.roomName).toBe(
        "Custom operator-picked name",
      );

      // Same explicit-roomId rotation in
      // applyLegacyMailSentinelRequestedInstanceDefaults. The earlier
      // check only fired when entry.matrix.alertRoom was undefined; when
      // the entry carried a stale alertRoom (from a replayed install
      // request), the alertRoom was spread straight through.
      const legacyExplicitlyStaleResult =
        internals.applyLegacyMailSentinelRequestedInstanceDefaults({
          entry: {
            id: "mail-sentinel",
            packageId: "mail-sentinel",
            workspace: "/var/lib/sovereign-node/mail-sentinel/workspace",
            config: {},
            secretRefs: {},
            matrix: {
              alertRoom: staleRoom,
            },
          },
          imap: {
            status: "pending",
          } as RuntimeConfig["imap"],
          matrixRoom: currentRoom,
          homeserverDomain: "matrix.example.org",
          previousRuntimeConfig,
        });
      expect(legacyExplicitlyStaleResult.matrix?.alertRoom?.roomId).toBe(currentRoom.roomId);
      expect(legacyExplicitlyStaleResult.matrix?.alertRoom?.roomName).toBe(currentRoom.roomName);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rotates a stale alertRoom through buildLegacyMailSentinelRequestedInstance when no explicit bot instance is in the request", async () => {
    // Follow-up to #120. The install request path where no explicit
    // bots.instances[] is provided (the common case — install.sh only
    // sets bots.selected) routes through
    // buildLegacyMailSentinelRequestedInstance, which was still reading
    // `previous?.matrix?.alertRoom ?? input.matrixRoom` without the
    // staleness check. That left instance.matrix.alertRoom pinned to the
    // old dead room across installer runs.
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => {
          throw new Error("not used");
        },
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async () => ({
          ok: true,
          host: "127.0.0.1",
          port: 1143,
          tls: true,
          auth: "ok",
          mailbox: "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
    });

    try {
      const internals = service as unknown as {
        buildLegacyMailSentinelRequestedInstance(input: {
          configById: Record<string, Record<string, unknown>>;
          imap: RuntimeConfig["imap"];
          matrixRoom: { roomId: string; roomName: string };
          homeserverDomain: string;
          previousRuntimeConfig: RuntimeConfig | null;
        }): {
          id: string;
          matrix?: {
            alertRoom?: { roomId: string; roomName: string };
            allowedUsers?: string[];
          };
        };
      };

      const currentRoom = {
        roomId: "!fresh:matrix.example.org",
        roomName: "Sovereign Alerts",
      };
      const staleRoom = {
        roomId: "!stale:old.homeserver.example",
        roomName: "Sovereign Alerts (old)",
      };

      const previousRuntimeConfig = {
        bots: {
          instances: [
            {
              id: "mail-sentinel",
              packageId: "mail-sentinel",
              workspace: "/var/lib/sovereign-node/mail-sentinel/workspace",
              config: {},
              secretRefs: {},
              matrix: { alertRoom: staleRoom },
            },
          ],
        },
        openclawProfile: { agents: [] },
      } as unknown as RuntimeConfig;

      // Stale previous → rotate to current.
      const rotated = internals.buildLegacyMailSentinelRequestedInstance({
        configById: {},
        imap: { status: "pending" } as RuntimeConfig["imap"],
        matrixRoom: currentRoom,
        homeserverDomain: "matrix.example.org",
        previousRuntimeConfig,
      });
      expect(rotated.matrix?.alertRoom?.roomId).toBe(currentRoom.roomId);
      expect(rotated.matrix?.alertRoom?.roomName).toBe(currentRoom.roomName);

      // Matching previous → preserve operator-picked metadata.
      const matchingPreviousRuntimeConfig = {
        bots: {
          instances: [
            {
              id: "mail-sentinel",
              packageId: "mail-sentinel",
              workspace: "/var/lib/sovereign-node/mail-sentinel/workspace",
              config: {},
              secretRefs: {},
              matrix: {
                alertRoom: {
                  roomId: currentRoom.roomId,
                  roomName: "Custom operator-picked name",
                },
              },
            },
          ],
        },
        openclawProfile: { agents: [] },
      } as unknown as RuntimeConfig;

      const preserved = internals.buildLegacyMailSentinelRequestedInstance({
        configById: {},
        imap: { status: "pending" } as RuntimeConfig["imap"],
        matrixRoom: currentRoom,
        homeserverDomain: "matrix.example.org",
        previousRuntimeConfig: matchingPreviousRuntimeConfig,
      });
      expect(preserved.matrix?.alertRoom?.roomId).toBe(currentRoom.roomId);
      expect(preserved.matrix?.alertRoom?.roomName).toBe("Custom operator-picked name");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rotates stale bot-instance allowedUsers MXIDs to the current homeserver domain", async () => {
    // Repro from the Mail Sentinel Live E2E run that hung waiting for a
    // bot reply: the top-level matrix section had rotated to
    // `brave-freedom-badger-ad52.sovereign-ai-node.com` (bundled-matrix
    // recreated the Synapse container with a fresh relay-picked hostname)
    // but bots.instances[mail-sentinel].matrix.allowedUsers still carried
    // the pre-rotation `@operator:e2e.sovereign.local`. OpenClaw's group
    // allowlist therefore excluded the real operator and every chat
    // message silently became non-reply — scan-driven alerts still fired
    // because the bot is the sender there, only the reply path compared
    // against allowedUsers.
    //
    // The three rotation sites (normalizeRequestedBotInstance,
    // buildLegacyMailSentinelRequestedInstance,
    // applyLegacyMailSentinelRequestedInstanceDefaults) mirror the
    // alertRoom rotation pattern added in #120-#122.
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => {
          throw new Error("not used");
        },
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async () => ({
          ok: true,
          host: "127.0.0.1",
          port: 1143,
          tls: true,
          auth: "ok",
          mailbox: "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
    });

    try {
      type BotInstanceShape = {
        id: string;
        packageId: string;
        workspace?: string;
        config?: Record<string, unknown>;
        secretRefs?: Record<string, unknown>;
        matrix?: {
          allowedUsers?: string[];
          alertRoom?: { roomId: string; roomName: string };
          [key: string]: unknown;
        };
      };
      const internals = service as unknown as {
        normalizeRequestedBotInstance(input: {
          entry: BotInstanceShape;
          configById: Record<string, Record<string, unknown>>;
          matrixRoom: { roomId: string; roomName: string };
          homeserverDomain: string;
          previousRuntimeConfig: RuntimeConfig | null;
        }): BotInstanceShape;
        buildLegacyMailSentinelRequestedInstance(input: {
          configById: Record<string, Record<string, unknown>>;
          imap: RuntimeConfig["imap"];
          matrixRoom: { roomId: string; roomName: string };
          homeserverDomain: string;
          previousRuntimeConfig: RuntimeConfig | null;
        }): BotInstanceShape;
        applyLegacyMailSentinelRequestedInstanceDefaults(input: {
          entry: BotInstanceShape;
          imap: RuntimeConfig["imap"];
          matrixRoom: { roomId: string; roomName: string };
          homeserverDomain: string;
          previousRuntimeConfig: RuntimeConfig | null;
        }): BotInstanceShape;
      };

      const currentRoom = {
        roomId: "!fresh:brave-freedom-badger-ad52.sovereign-ai-node.com",
        roomName: "Sovereign Alerts",
      };
      const currentDomain = "brave-freedom-badger-ad52.sovereign-ai-node.com";

      // Previous runtime saved from before the homeserver rotation.
      const stalePreviousRuntimeConfig = {
        bots: {
          instances: [
            {
              id: "mail-sentinel",
              packageId: "mail-sentinel",
              workspace: "/var/lib/sovereign-node/mail-sentinel/workspace",
              config: {},
              secretRefs: {},
              matrix: {
                alertRoom: currentRoom,
                allowedUsers: ["@operator:e2e.sovereign.local"],
              },
            },
          ],
        },
        openclawProfile: { agents: [] },
      } as unknown as RuntimeConfig;

      // Path 1: normalizeRequestedBotInstance falls back to the previous
      // runtime's allowedUsers when the entry doesn't provide one.
      const fallback = internals.normalizeRequestedBotInstance({
        entry: { id: "mail-sentinel", packageId: "mail-sentinel" },
        configById: {},
        matrixRoom: currentRoom,
        homeserverDomain: currentDomain,
        previousRuntimeConfig: stalePreviousRuntimeConfig,
      });
      expect(fallback.matrix?.allowedUsers).toEqual([`@operator:${currentDomain}`]);

      // Path 2: normalizeRequestedBotInstance with an explicit stale list
      // on the entry (the install-request replay case reproduced on the
      // E2E VPS).
      const explicit = internals.normalizeRequestedBotInstance({
        entry: {
          id: "mail-sentinel",
          packageId: "mail-sentinel",
          matrix: { allowedUsers: ["@operator:e2e.sovereign.local"] },
        },
        configById: {},
        matrixRoom: currentRoom,
        homeserverDomain: currentDomain,
        previousRuntimeConfig: null,
      });
      expect(explicit.matrix?.allowedUsers).toEqual([`@operator:${currentDomain}`]);

      // Path 3: buildLegacyMailSentinelRequestedInstance — the
      // no-explicit-bot-instance path inherits the previous runtime's
      // allowedUsers.
      const legacyBuild = internals.buildLegacyMailSentinelRequestedInstance({
        configById: {},
        imap: { status: "pending" } as RuntimeConfig["imap"],
        matrixRoom: currentRoom,
        homeserverDomain: currentDomain,
        previousRuntimeConfig: stalePreviousRuntimeConfig,
      });
      expect(legacyBuild.matrix?.allowedUsers).toEqual([`@operator:${currentDomain}`]);

      // Path 4: applyLegacyMailSentinelRequestedInstanceDefaults with a
      // stale explicit entry (the replayed install request).
      const legacyApply = internals.applyLegacyMailSentinelRequestedInstanceDefaults({
        entry: {
          id: "mail-sentinel",
          packageId: "mail-sentinel",
          workspace: "/var/lib/sovereign-node/mail-sentinel/workspace",
          config: {},
          secretRefs: {},
          matrix: {
            allowedUsers: ["@operator:e2e.sovereign.local"],
          },
        },
        imap: { status: "pending" } as RuntimeConfig["imap"],
        matrixRoom: currentRoom,
        homeserverDomain: currentDomain,
        previousRuntimeConfig: stalePreviousRuntimeConfig,
      });
      expect(legacyApply.matrix?.allowedUsers).toEqual([`@operator:${currentDomain}`]);

      // Path 5: when the previous runtime's allowedUsers already match
      // the current homeserver, the rewrite must be a no-op so
      // operator-picked localparts aren't mangled (e.g. mixed-case
      // preservation would regress if we always re-derived).
      const freshPreviousRuntimeConfig = {
        bots: {
          instances: [
            {
              id: "mail-sentinel",
              packageId: "mail-sentinel",
              workspace: "/var/lib/sovereign-node/mail-sentinel/workspace",
              config: {},
              secretRefs: {},
              matrix: {
                alertRoom: currentRoom,
                allowedUsers: [`@operator:${currentDomain}`, `@second:${currentDomain}`],
              },
            },
          ],
        },
        openclawProfile: { agents: [] },
      } as unknown as RuntimeConfig;
      const noop = internals.normalizeRequestedBotInstance({
        entry: { id: "mail-sentinel", packageId: "mail-sentinel" },
        configById: {},
        matrixRoom: currentRoom,
        homeserverDomain: currentDomain,
        previousRuntimeConfig: freshPreviousRuntimeConfig,
      });
      expect(noop.matrix?.allowedUsers).toEqual([
        `@operator:${currentDomain}`,
        `@second:${currentDomain}`,
      ]);

      // Path 6: entries without an explicit `@localpart:domain` shape
      // (plain localparts from a hand-authored install-request) are
      // rewritten to the current homeserver, matching what
      // normalizeMatrixUserIdentifier does for interactive invite flows.
      const localpartOnly = internals.normalizeRequestedBotInstance({
        entry: {
          id: "mail-sentinel",
          packageId: "mail-sentinel",
          matrix: { allowedUsers: ["operator"] },
        },
        configById: {},
        matrixRoom: currentRoom,
        homeserverDomain: currentDomain,
        previousRuntimeConfig: null,
      });
      expect(localpartOnly.matrix?.allowedUsers).toEqual([`@operator:${currentDomain}`]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("treats disabled systemd host resources as healthy when they match desired state", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);

    const raw = await readFile(paths.configPath, "utf8");
    const parsed = JSON.parse(raw) as {
      hostResources?: {
        planPath?: string;
        resources?: Array<Record<string, unknown>>;
        botStatus?: Array<Record<string, unknown>>;
      };
    };
    parsed.hostResources = {
      planPath: join(dirname(paths.configPath), "host-resources.json"),
      resources: [
        {
          id: "scan-service",
          botId: "mail-sentinel",
          kind: "systemdService",
          name: "sovereign-mail-sentinel-scan.service",
          content: "[Unit]\nDescription=test\n",
          desiredState: {
            enabled: false,
            active: false,
          },
          checks: [],
        },
      ],
      botStatus: [],
    };
    await writeFile(paths.configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }) => {
          const serialized = [command, ...(args ?? [])].join(" ");
          if (serialized === "openclaw gateway status") {
            return { command: serialized, exitCode: 0, stdout: "running", stderr: "" };
          }
          if (serialized === "openclaw health") {
            return { command: serialized, exitCode: 0, stdout: "ok", stderr: "" };
          }
          if (serialized === "openclaw agents list") {
            return { command: serialized, exitCode: 0, stdout: "mail-sentinel", stderr: "" };
          }
          if (serialized === "openclaw cron list") {
            return { command: serialized, exitCode: 0, stdout: "", stderr: "" };
          }
          if (serialized === "systemctl is-enabled sovereign-mail-sentinel-scan.service") {
            return { command: serialized, exitCode: 1, stdout: "disabled", stderr: "" };
          }
          if (serialized === "systemctl is-active sovereign-mail-sentinel-scan.service") {
            return { command: serialized, exitCode: 3, stdout: "inactive", stderr: "" };
          }
          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
      fetchImpl: async () =>
        new Response(JSON.stringify({ joined: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });

    try {
      const status = await service.getStatus();
      expect(status.bots["mail-sentinel"]?.health).toBe("healthy");
      expect(status.hostResources.find((entry) => entry.id === "scan-service")?.health).toBe(
        "healthy",
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("treats OpenClaw agent and cron probes as satisfied when none are configured", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);

    const configRaw = await readFile(paths.configPath, "utf8");
    const parsed = JSON.parse(configRaw) as {
      openclawProfile?: {
        agents?: Array<Record<string, unknown>>;
        crons?: Array<Record<string, unknown>>;
      };
    };
    parsed.openclawProfile = {
      ...(parsed.openclawProfile ?? {}),
      agents: [],
      crons: [],
    };
    await writeFile(paths.configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }) => {
          const serialized = [command, ...(args ?? [])].join(" ");
          if (serialized === "openclaw gateway status") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "running",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized === "openclaw agents list" || serialized === "openclaw cron list") {
            throw new Error("unexpected probe command");
          }
          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
      fetchImpl: async (url) => {
        if (!url.includes("/joined_members")) {
          return new Response("not found", { status: 404 });
        }
        return new Response(JSON.stringify({ joined: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    try {
      const status = await service.getStatus();
      expect(status.openclaw.health).toBe("healthy");
      expect(status.openclaw.agentPresent).toBe(true);
      expect(status.openclaw.cronPresent).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reports OpenClaw as stopped when gateway status is inactive", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }) => {
          const serialized = [command, ...(args ?? [])].join(" ");
          if (serialized === "openclaw gateway status") {
            return {
              command: serialized,
              exitCode: 3,
              stdout: "inactive",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 1,
              stdout: "",
              stderr: "health check failed",
            };
          }
          if (serialized === "openclaw agents list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel\nnode-operator",
              stderr: "",
            };
          }
          if (serialized === "openclaw cron list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel-poll",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
      fetchImpl: async (url) => {
        if (!url.includes("/joined_members")) {
          return new Response("not found", { status: 404 });
        }
        return new Response(JSON.stringify({ joined: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    try {
      const status = await service.getStatus();
      expect(status.openclaw.serviceState).toBe("stopped");
      expect(status.services.find((entry) => entry.name === "openclaw-gateway")?.state).toBe(
        "stopped",
      );
      expect(status.openclaw.health).toBe("degraded");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("returns degraded OpenClaw status when quick probes time out", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          if (serialized.startsWith("systemctl is-active")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "active",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            throw new Error("Command timed out after 5000 milliseconds");
          }
          if (
            serialized === "openclaw agents list" ||
            serialized === "openclaw agents list --json" ||
            serialized === "openclaw cron list" ||
            serialized === "openclaw cron list --json"
          ) {
            throw new Error("Command timed out after 5000 milliseconds");
          }
          return {
            command: serialized,
            exitCode: 0,
            stdout: "",
            stderr: "",
          };
        },
      },
    });

    try {
      const status = await service.getStatus();

      expect(status.openclaw.health).toBe("degraded");
      // A probe that timed out observed nothing, so it cannot assert presence.
      // These previously read `true`, which is the defect this test now pins:
      // an unrunnable probe was scored as a positive result, and because
      // `every()` short-circuits, that turned a wholly unverifiable node into
      // a green one. `health` was already "degraded" here only because the
      // health probe failed independently.
      expect(status.openclaw.agentPresent).toBe(false);
      // `cronPresent` stays true, and that is correct rather than an
      // oversight: this runtime configures no crons, so the set is empty and
      // there is nothing a probe could have failed to confirm. The fix must
      // not turn a legitimately "not applicable" case into a false alarm.
      expect(status.openclaw.cronPresent).toBe(true);
      expect(status.services.find((entry) => entry.name === "openclaw-gateway")?.state).toBe(
        "running",
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("treats cron presence as satisfied when no managed crons are configured", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);
    await writeNoCronManagedAgentRuntime(paths);

    const service = new RealInstallerService(createLogger(), paths, {
      fetchImpl: gatewayListeningFetch,
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          if (serialized.startsWith("systemctl is-active")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "active",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized === "openclaw agents list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "node-operator",
              stderr: "",
            };
          }
          if (serialized === "openclaw cron list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 0,
            stdout: "",
            stderr: "",
          };
        },
      },
    });

    try {
      const status = await service.getStatus();
      expect(status.openclaw.agentPresent).toBe(true);
      expect(status.openclaw.cronPresent).toBe(true);
      expect(status.openclaw.health).toBe("healthy");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reports the agent present when the OpenClaw probe runs and finds it", async () => {
    const openclawSpawnPaths: (string | undefined)[] = [];
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);
    await writeNoCronManagedAgentRuntime(paths);

    const service = new RealInstallerService(createLogger(), paths, {
      fetchImpl: gatewayListeningFetch,
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          if (serialized.startsWith("openclaw ")) {
            openclawSpawnPaths.push(
              (input.options?.env as Record<string, string> | undefined)?.PATH,
            );
          }
          if (serialized.startsWith("systemctl is-active")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "active",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized === "openclaw agents list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "node-operator",
              stderr: "",
            };
          }
          if (serialized === "openclaw cron list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 0,
            stdout: "",
            stderr: "",
          };
        },
      },
    });

    try {
      const status = await service.getStatus();
      // The probe RAN (exit 0) and the id appeared in its output.
      expect(status.openclaw.agentPresent).toBe(true);
      expect(status.openclaw.health).toBe("healthy");
      // Every OpenClaw spawn must be handed a concrete lookup PATH. Passing
      // undefined/"" is what let the CLI go unresolved and die ENOENT.
      expect(openclawSpawnPaths.length).toBeGreaterThan(0);
      for (const spawnPath of openclawSpawnPaths) {
        expect(typeof spawnPath).toBe("string");
        expect(spawnPath).not.toBe("");
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("scores a configured cron by its probe result rather than by unverifiability", async () => {
    const openclawSpawnPaths: (string | undefined)[] = [];
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);
    await writeDedicatedBotRuntimeArtifacts(paths);

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          if (serialized.startsWith("openclaw ")) {
            openclawSpawnPaths.push(
              (input.options?.env as Record<string, string> | undefined)?.PATH,
            );
          }
          if (serialized.startsWith("systemctl is-active")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "active",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized.startsWith("openclaw agents list")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel",
              stderr: "",
            };
          }
          if (serialized.startsWith("openclaw cron list")) {
            // The cron probe cannot run; the agent probe can.
            throw new Error("spawn openclaw ENOENT");
          }
          return {
            command: serialized,
            exitCode: 0,
            stdout: "",
            stderr: "",
          };
        },
      },
    });

    try {
      const status = await service.getStatus();
      // This runtime DOES configure a cron, so the cron set is non-empty and
      // the probe arm is actually evaluated. The probe could not run, yet
      // `cronPresent` stays true because the managed runtime JSON confirms
      // the job independently — the deliberate escape hatch that keeps a
      // legitimately unverifiable-but-registered node from being downgraded.
      // That fallback is the ONLY reason it is true here; without it an
      // unrunnable probe scores nothing.
      expect(status.openclaw.cronPresent).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reports managed bot registration in the doctor report from probe results", async () => {
    const openclawSpawnPaths: (string | undefined)[] = [];
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);
    await writeLegacyCorePinnedMailSentinelTemplate(paths);

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          if (serialized.startsWith("openclaw ")) {
            openclawSpawnPaths.push(
              (input.options?.env as Record<string, string> | undefined)?.PATH,
            );
          }
          if (serialized.startsWith("systemctl is-active")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "active",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized.startsWith("openclaw agents list")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel",
              stderr: "",
            };
          }
          if (serialized.startsWith("openclaw cron list")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "mail-sentinel-poll",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 0,
            stdout: "",
            stderr: "",
          };
        },
      },
    });

    try {
      const report = await service.getDoctorReport();
      const registration = report.checks.find((entry) => entry.id === "managed-bot-registration");
      // Both probes RAN and found their ids, so the doctor passes this check
      // on evidence rather than on the absence of it.
      expect(registration?.status).toBe("pass");
      const status = await service.getStatus();
      // Both probes ran and confirmed their ids.
      expect(status.openclaw.cronPresent).toBe(true);
      expect(status.openclaw.agentPresent).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not score an OpenClaw agent probe that could not run as present", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);
    await writeNoCronManagedAgentRuntime(paths);

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          if (serialized.startsWith("systemctl is-active")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "active",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized.startsWith("openclaw agents list")) {
            // Exactly what defect A produced: the CLI could not be resolved on
            // the spawn PATH, so the probe never observed anything at all.
            throw new Error("spawn openclaw ENOENT");
          }
          if (serialized === "openclaw cron list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 0,
            stdout: "",
            stderr: "",
          };
        },
      },
    });

    try {
      const status = await service.getStatus();
      // An unverifiable probe is not evidence of presence, and must not be
      // laundered into a green install.
      expect(status.openclaw.agentPresent).toBe(false);
      expect(status.openclaw.health).not.toBe("healthy");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("falls back to JSON list output when plain OpenClaw list output omits the full id", async () => {
    const paths: SovereignPaths = {
      configPath: "/tmp/sovereign-node.json5",
      secretsDir: "/tmp/sovereign-secrets",
      stateDir: "/tmp/sovereign-state",
      logsDir: "/tmp/sovereign-logs",
      installJobsDir: "/tmp/sovereign-install-jobs",
      openclawServiceHome: "/tmp/sovereign-openclaw-home",
      provenancePath: "/tmp/sovereign-install-provenance.json",
      backupsDir: "/tmp/sovereign-backups",
    };

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "2026.3.13",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async () => ({
          ok: true,
          host: "imap.example.org",
          port: 993,
          tls: true,
          auth: "ok",
          mailbox: "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }) => {
          const serialized = [command, ...(args ?? [])].join(" ");
          if (serialized === "openclaw agents list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "Agents:\n- mail-se...",
              stderr: "",
            };
          }
          if (serialized === "openclaw agents list --json") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: JSON.stringify([{ id: "mail-sentinel" }]),
              stderr: "",
            };
          }
          throw new Error(`unexpected command: ${serialized}`);
        },
      },
    });

    const inspect = service as unknown as {
      inspectOpenClawListContains(
        baseArgs: string[],
        expectedId: string,
      ): Promise<{
        present: boolean;
        verified: boolean;
      }>;
    };

    await expect(
      inspect.inspectOpenClawListContains(["agents", "list"], "mail-sentinel"),
    ).resolves.toEqual({
      present: true,
      verified: true,
    });
  });

  it("issues a one-time Matrix onboarding code and writes hashed onboarding state", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
    });

    try {
      const issued = await service.issueMatrixOnboardingCode();
      expect(issued.code).toMatch(/^[A-Z2-9]{4}(?:-[A-Z2-9]{4}){2}$/);
      expect(issued.username).toBe("@operator:matrix.example.org");
      expect(issued.onboardingUrl).toBe("https://matrix.example.org/onboard");
      expect(issued.onboardingLink).toBe(`https://matrix.example.org/onboard#code=${issued.code}`);

      const onboardingStateRaw = await readFile(
        join(paths.stateDir, "bundled-matrix", "matrix-example-org", "onboarding", "state.json"),
        "utf8",
      );
      const onboardingState = JSON.parse(onboardingStateRaw) as {
        codeHash?: string;
        codeSalt?: string;
        username?: string;
        homeserverUrl?: string;
        passwordSecretRef?: string;
      };
      expect(onboardingState.codeHash).toBeTruthy();
      expect(onboardingState.codeSalt).toBeTruthy();
      expect(onboardingStateRaw).not.toContain(issued.code);
      expect(onboardingState.username).toBe("@operator:matrix.example.org");
      expect(onboardingState.homeserverUrl).toBe("https://matrix.example.org");
      expect(onboardingState.passwordSecretRef).toBe(
        `file:${join(paths.secretsDir, "matrix-operator.password")}`,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("returns the public onboarding state with secrets stripped", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
    });

    try {
      expect(await service.getMatrixOnboardingState()).toBeNull();

      const issued = await service.issueMatrixOnboardingCode();
      const publicState = await service.getMatrixOnboardingState();

      expect(publicState).not.toBeNull();
      expect(publicState).toMatchObject({
        issuedAt: expect.any(String),
        expiresAt: issued.expiresAt,
        failedAttempts: 0,
        maxAttempts: expect.any(Number),
        username: "@operator:matrix.example.org",
        homeserverUrl: "https://matrix.example.org",
      });
      expect(publicState).not.toHaveProperty("codeHash");
      expect(publicState).not.toHaveProperty("codeSalt");
      expect(publicState).not.toHaveProperty("passwordSecretRef");
      expect(publicState).not.toHaveProperty("consumedAt");

      const onboardingStatePath = join(
        paths.stateDir,
        "bundled-matrix",
        "matrix-example-org",
        "onboarding",
        "state.json",
      );
      const stateRaw = JSON.parse(await readFile(onboardingStatePath, "utf8")) as Record<
        string,
        unknown
      >;
      stateRaw.consumedAt = "2025-01-02T00:00:00.000Z";
      await writeFile(onboardingStatePath, JSON.stringify(stateRaw, null, 2), "utf8");

      const consumedState = await service.getMatrixOnboardingState();
      expect(consumedState?.consumedAt).toBe("2025-01-02T00:00:00.000Z");

      await writeFile(onboardingStatePath, "{not json", "utf8");
      expect(await service.getMatrixOnboardingState()).toBeNull();

      await writeFile(onboardingStatePath, JSON.stringify({ version: 99 }), "utf8");
      expect(await service.getMatrixOnboardingState()).toBeNull();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("returns null public onboarding state when no runtime config is present", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => {
          throw new Error("not used");
        },
      },
      imapTester: {
        test: async () => {
          throw new Error("not used");
        },
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => {
          throw new Error("not used");
        },
      },
    });

    try {
      expect(await service.getMatrixOnboardingState()).toBeNull();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("invites a local Matrix user with a shareable onboarding link", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);
    const priorOpenrouterApiKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    const fetchCalls: string[] = [];

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      fetchImpl: async (input, init) => {
        const url = String(input);
        fetchCalls.push(url);
        if (url.includes("/_synapse/admin/v2/users/")) {
          return new Response(
            JSON.stringify({
              name: "@satoshi:matrix.example.org",
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        if (url.endsWith("/_matrix/client/v3/login")) {
          return new Response(
            JSON.stringify({
              user_id: "@satoshi:matrix.example.org",
              access_token: "satoshi-access-token",
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        if (url.endsWith("/invite") || url.endsWith("/join")) {
          return new Response("{}", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            method: init?.method ?? "GET",
            url,
          }),
          {
            status: 404,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
    });

    try {
      const issued = await service.inviteMatrixUser({ username: "Satoshi" });
      expect(issued.username).toBe("@satoshi:matrix.example.org");
      expect(issued.onboardingUrl).toBe("https://matrix.example.org/onboard");
      expect(issued.onboardingLink).toBe(`https://matrix.example.org/onboard#code=${issued.code}`);

      const onboardingStateRaw = await readFile(
        join(paths.stateDir, "bundled-matrix", "matrix-example-org", "onboarding", "state.json"),
        "utf8",
      );
      const onboardingState = JSON.parse(onboardingStateRaw) as {
        username?: string;
        passwordSecretRef?: string;
      };
      expect(onboardingState.username).toBe("@satoshi:matrix.example.org");
      expect(onboardingState.passwordSecretRef).toBe(
        `file:${join(paths.secretsDir, "matrix-user-satoshi.password")}`,
      );
      expect(onboardingStateRaw).not.toContain(issued.code);
      expect(fetchCalls.some((url) => url.includes("/_synapse/admin/v2/users/"))).toBe(true);
      expect(fetchCalls.some((url) => url.endsWith("/_matrix/client/v3/login"))).toBe(true);
      expect(fetchCalls.some((url) => url.endsWith("/invite"))).toBe(true);
      expect(fetchCalls.some((url) => url.endsWith("/join"))).toBe(true);
    } finally {
      if (priorOpenrouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = priorOpenrouterApiKey;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("refreshes Matrix DM and room allowlists for all managed bots when inviting a local user", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeDedicatedBotRuntimeArtifacts(paths);
    const priorOpenrouterApiKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    let gatewayRestartCalls = 0;

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {
          gatewayRestartCalls += 1;
        },
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes("/_synapse/admin/v2/users/")) {
          return new Response(
            JSON.stringify({
              name: "@satoshi:matrix.example.org",
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        if (url.endsWith("/_matrix/client/v3/login")) {
          return new Response(
            JSON.stringify({
              user_id: "@satoshi:matrix.example.org",
              access_token: "satoshi-access-token",
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        if (url.endsWith("/invite") || url.endsWith("/join")) {
          return new Response("{}", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            method: init?.method ?? "GET",
            url,
          }),
          {
            status: 404,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
    });

    try {
      const issued = await service.inviteMatrixUser({ username: "satoshi" });
      expect(issued.username).toBe("@satoshi:matrix.example.org");
      expect(gatewayRestartCalls).toBe(1);

      const openclawConfigRaw = await readFile(
        join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
        "utf8",
      );
      const openclawConfig = JSON.parse(openclawConfigRaw) as {
        bindings?: Array<{
          agentId?: string;
          match?: {
            channel?: string;
            accountId?: string;
          };
        }>;
        channels?: {
          matrix?: {
            defaultAccount?: string;
            dm?: { allowFrom?: string[] };
            groupAllowFrom?: string[];
            groups?: Record<string, { users?: string[] }>;
            accounts?: Record<
              string,
              {
                dm?: { allowFrom?: string[] };
                groupAllowFrom?: string[];
                groups?: Record<string, { users?: string[] }>;
              }
            >;
          };
        };
      };

      expect(openclawConfig.channels?.matrix?.defaultAccount).toBe("bitcoin-skill-match");
      expect(openclawConfig.bindings).toEqual([
        {
          agentId: "bitcoin-skill-match",
          match: {
            channel: "matrix",
            accountId: "bitcoin-skill-match",
          },
        },
        {
          agentId: "bitcoin-skill-match",
          match: {
            channel: "matrix",
          },
        },
        {
          agentId: "node-operator",
          match: {
            channel: "matrix",
            accountId: "node-operator",
          },
        },
      ]);
      // Top-level legacy single-account fields are absent; per-account
      // variants below carry the allowlist.
      expect(openclawConfig.channels?.matrix?.dm).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.groupAllowFrom).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.groups).toBeUndefined();
      expect(
        openclawConfig.channels?.matrix?.accounts?.["bitcoin-skill-match"]?.dm?.allowFrom,
      ).toEqual(["@operator:matrix.example.org", "@satoshi:matrix.example.org"]);
      expect(
        openclawConfig.channels?.matrix?.accounts?.["bitcoin-skill-match"]?.groupAllowFrom,
      ).toEqual(["@operator:matrix.example.org", "@satoshi:matrix.example.org"]);
      expect(
        openclawConfig.channels?.matrix?.accounts?.["bitcoin-skill-match"]?.groups?.[
          "!alerts:matrix.example.org"
        ]?.users,
      ).toEqual(["@operator:matrix.example.org", "@satoshi:matrix.example.org"]);
      expect(
        openclawConfig.channels?.matrix?.accounts?.["bitcoin-skill-match"]?.groups?.["*"]?.users,
      ).toEqual(["@operator:matrix.example.org", "@satoshi:matrix.example.org"]);
      expect(openclawConfig.channels?.matrix?.accounts?.["node-operator"]?.dm?.allowFrom).toEqual([
        "@operator:matrix.example.org",
        "@satoshi:matrix.example.org",
      ]);
      expect(openclawConfig.channels?.matrix?.accounts?.["node-operator"]?.groupAllowFrom).toEqual([
        "@operator:matrix.example.org",
        "@satoshi:matrix.example.org",
      ]);
      expect(
        openclawConfig.channels?.matrix?.accounts?.["node-operator"]?.groups?.[
          "!alerts:matrix.example.org"
        ]?.users,
      ).toEqual(["@operator:matrix.example.org", "@satoshi:matrix.example.org"]);
      expect(
        openclawConfig.channels?.matrix?.accounts?.["node-operator"]?.groups?.["*"]?.users,
      ).toEqual(["@operator:matrix.example.org", "@satoshi:matrix.example.org"]);
    } finally {
      if (priorOpenrouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = priorOpenrouterApiKey;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("deactivates a local Matrix user, removes the managed invite secret, and refreshes bot allowlists", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeDedicatedBotRuntimeArtifacts(paths);
    await writeFile(join(paths.secretsDir, "matrix-user-satoshi.password"), "secret\n", "utf8");
    const priorOpenrouterApiKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    const fetchCalls: string[] = [];
    let gatewayRestartCalls = 0;

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {
          gatewayRestartCalls += 1;
        },
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      fetchImpl: async (input) => {
        const url = String(input);
        fetchCalls.push(url);
        if (url.includes("/_synapse/admin/v1/deactivate/")) {
          return new Response(JSON.stringify({ id_server_unbind_result: "no-support" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const removed = await service.removeMatrixUser({ username: "@satoshi:matrix.example.org" });
      expect(removed).toEqual({
        localpart: "satoshi",
        userId: "@satoshi:matrix.example.org",
        removed: true,
      });
      expect(gatewayRestartCalls).toBe(1);
      await expect(
        stat(join(paths.secretsDir, "matrix-user-satoshi.password")),
      ).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(fetchCalls.some((url) => url.includes("/_synapse/admin/v1/deactivate/"))).toBe(true);

      const openclawConfigRaw = await readFile(
        join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
        "utf8",
      );
      const openclawConfig = JSON.parse(openclawConfigRaw) as {
        channels?: {
          matrix?: {
            dm?: { allowFrom?: string[] };
            groupAllowFrom?: string[];
            groups?: Record<string, { users?: string[] }>;
            accounts?: Record<
              string,
              {
                dm?: { allowFrom?: string[] };
                groupAllowFrom?: string[];
                groups?: Record<string, { users?: string[] }>;
              }
            >;
          };
        };
      };

      // Top-level fields absent; per-account variants carry the allowlist.
      expect(openclawConfig.channels?.matrix?.dm).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.groupAllowFrom).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.groups).toBeUndefined();
      expect(
        openclawConfig.channels?.matrix?.accounts?.["bitcoin-skill-match"]?.dm?.allowFrom,
      ).toEqual(["@operator:matrix.example.org"]);
      expect(
        openclawConfig.channels?.matrix?.accounts?.["bitcoin-skill-match"]?.groupAllowFrom,
      ).toEqual(["@operator:matrix.example.org"]);
      expect(
        openclawConfig.channels?.matrix?.accounts?.["bitcoin-skill-match"]?.groups?.[
          "!alerts:matrix.example.org"
        ]?.users,
      ).toEqual(["@operator:matrix.example.org"]);
      expect(
        openclawConfig.channels?.matrix?.accounts?.["bitcoin-skill-match"]?.groups?.["*"]?.users,
      ).toEqual(["@operator:matrix.example.org"]);
      expect(openclawConfig.channels?.matrix?.accounts?.["node-operator"]?.dm?.allowFrom).toEqual([
        "@operator:matrix.example.org",
      ]);
      expect(openclawConfig.channels?.matrix?.accounts?.["node-operator"]?.groupAllowFrom).toEqual([
        "@operator:matrix.example.org",
      ]);
      expect(
        openclawConfig.channels?.matrix?.accounts?.["node-operator"]?.groups?.[
          "!alerts:matrix.example.org"
        ]?.users,
      ).toEqual(["@operator:matrix.example.org"]);
      expect(
        openclawConfig.channels?.matrix?.accounts?.["node-operator"]?.groups?.["*"]?.users,
      ).toEqual(["@operator:matrix.example.org"]);
    } finally {
      if (priorOpenrouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = priorOpenrouterApiKey;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects Matrix onboarding code issuance for local-dev installs without HTTPS onboarding", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);
    const rawConfig = await readFile(paths.configPath, "utf8");
    const parsedConfig = JSON.parse(rawConfig) as {
      matrix?: {
        publicBaseUrl?: string;
      };
    };
    if (parsedConfig.matrix) {
      parsedConfig.matrix.publicBaseUrl = "http://127.0.0.1:8008";
    }
    await writeFile(paths.configPath, `${JSON.stringify(parsedConfig, null, 2)}\n`, "utf8");

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "http://127.0.0.1:8008",
          checks: [],
        }),
      },
    });

    try {
      await expect(service.issueMatrixOnboardingCode()).rejects.toMatchObject({
        code: "MATRIX_ONBOARDING_UNAVAILABLE",
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reconfigures OpenRouter settings and syncs the saved install request", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths, {
      openrouterPrivacy: {
        zdr: false,
        dataCollection: "allow",
        allowFallbacks: true,
        only: ["together", "deepinfra"],
      },
    });

    const requestPath = join(dirname(paths.configPath), "install-request.json");
    await writeFile(requestPath, `${JSON.stringify(buildInstallRequest(), null, 2)}\n`, "utf8");

    let gatewayRestartCalls = 0;
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {
          gatewayRestartCalls += 1;
        },
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents add",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
    });

    try {
      const result = await service.reconfigureOpenrouter({
        openrouter: {
          model: "openai/gpt-5",
          apiKey: "sk-or-updated",
        },
      });

      expect(result.target).toBe("openrouter");
      expect(result.changed).toEqual(
        expect.arrayContaining([
          "openrouter.model",
          "openrouter.apiKeySecretRef",
          "request.openrouter.model",
          "request.openrouter.secretRef",
        ]),
      );
      expect(result.restartRequiredServices).toEqual(["openclaw-gateway"]);
      expect(gatewayRestartCalls).toBe(1);

      const updatedConfigRaw = await readFile(paths.configPath, "utf8");
      const updatedConfig = JSON.parse(updatedConfigRaw) as {
        openrouter?: { model?: string; apiKeySecretRef?: string; privacy?: unknown };
      };
      const expectedSecretRef = `file:${join(paths.secretsDir, "openrouter-api-key")}`;
      expect(updatedConfig.openrouter?.model).toBe("openai/gpt-5");
      expect(updatedConfig.openrouter?.apiKeySecretRef).toBe(expectedSecretRef);
      // An explicit privacy opt-out survives a model/credential reconfigure.
      expect(updatedConfig.openrouter?.privacy).toEqual({
        zdr: false,
        dataCollection: "allow",
        allowFallbacks: true,
        only: ["together", "deepinfra"],
      });

      const secretRaw = await readFile(join(paths.secretsDir, "openrouter-api-key"), "utf8");
      expect(secretRaw).toBe("sk-or-updated\n");

      const openclawConfigRaw = await readFile(
        join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
        "utf8",
      );
      const openclawConfig = JSON.parse(openclawConfigRaw) as {
        agents?: {
          defaults?: {
            model?: string;
            workspace?: string;
            models?: Record<string, { params?: { provider?: Record<string, unknown> } }>;
          };
        };
      };
      expect(openclawConfig.agents?.defaults?.model).toBe("openrouter/openai/gpt-5");
      // The routing block follows the new model key and honours the override.
      expect(openclawConfig.agents?.defaults?.models).toEqual({
        "openrouter/openai/gpt-5": {
          params: {
            provider: {
              data_collection: "allow",
              zdr: false,
              allow_fallbacks: true,
              only: ["together", "deepinfra"],
            },
          },
        },
      });
      expect(openclawConfig.agents?.defaults?.workspace).toBe(
        join(paths.openclawServiceHome, "llm-task-workspace"),
      );

      const gatewayEnvRaw = await readFile(join(paths.openclawServiceHome, "gateway.env"), "utf8");
      expect(gatewayEnvRaw).toContain(`HOME=${paths.openclawServiceHome}`);
      expect(gatewayEnvRaw).toContain(`OPENCLAW_HOME=${paths.openclawServiceHome}`);
      expect(gatewayEnvRaw).toContain("OPENROUTER_API_KEY=sk-or-updated");
      expect(gatewayEnvRaw).toContain(`TMPDIR=${join(paths.openclawServiceHome, "tmp")}`);
      expect(gatewayEnvRaw).toContain(`TMP=${join(paths.openclawServiceHome, "tmp")}`);
      expect(gatewayEnvRaw).toContain(`TEMP=${join(paths.openclawServiceHome, "tmp")}`);

      const updatedRequestRaw = await readFile(requestPath, "utf8");
      const updatedRequest = JSON.parse(updatedRequestRaw) as {
        openrouter?: { model?: string; secretRef?: string; apiKey?: string };
      };
      expect(updatedRequest.openrouter?.model).toBe("openai/gpt-5");
      expect(updatedRequest.openrouter?.secretRef).toBe(expectedSecretRef);
      expect(updatedRequest.openrouter?.apiKey).toBeUndefined();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  const buildReconfigureService = async (
    paths: SovereignPaths,
    overrides: {
      imapTester?: ImapTester;
      openrouterKeyValidator?: {
        validate: (key: string) => Promise<{
          ok: boolean;
          error?: { code: string; message: string; retryable: boolean };
        }>;
      };
      /**
       * Supply Matrix stubs that actually succeed, so `startInstall` runs for
       * real and reaches the step that rewrites sovereign-node.json5. The
       * default stubs throw, which is right for tests that never apply.
       */
      applyForReal?: boolean;
      openrouterServabilityChecker?: OpenrouterServabilityChecker;
      execRunner?: { run: (input: ExecInput) => Promise<ExecResult> };
      gatewayRestart?: () => Promise<void>;
      fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
    } = {},
  ): Promise<RealInstallerService> =>
    new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({ binaryPath: "/usr/local/bin/openclaw", version: "0.2.0" }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: overrides.gatewayRestart ?? (async () => {}),
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents add",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      ...(overrides.openrouterServabilityChecker === undefined
        ? {}
        : { openrouterServabilityChecker: overrides.openrouterServabilityChecker }),
      ...(overrides.execRunner === undefined ? {} : { execRunner: overrides.execRunner }),
      ...(overrides.fetchImpl === undefined ? {} : { fetchImpl: overrides.fetchImpl }),
      imapTester: overrides.imapTester ?? {
        test: async (req) => ({
          ok: true,
          protocol: req.imap.protocol ?? "imap",
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      ...(overrides.openrouterKeyValidator === undefined
        ? {}
        : { openrouterKeyValidator: overrides.openrouterKeyValidator }),
      matrixProvisioner: overrides.applyForReal
        ? {
            provision: async (req) => ({
              projectDir: join(dirname(paths.configPath), "matrix"),
              composeFilePath: join(dirname(paths.configPath), "matrix", "compose.yaml"),
              accessMode: "direct",
              homeserverDomain: req.matrix.homeserverDomain,
              publicBaseUrl: "http://matrix.example.org",
              adminBaseUrl: "http://127.0.0.1:8008",
              federationEnabled: req.matrix.federationEnabled ?? false,
              tlsMode: "local-dev",
              passthrough: false,
            }),
            bootstrapAccounts: async () => ({
              operator: {
                localpart: "operator",
                userId: "@operator:matrix.example.org",
                passwordSecretRef: `file:${join(paths.secretsDir, "matrix-operator.password")}`,
                accessToken: "operator-token",
              },
              bot: {
                localpart: "mail-sentinel",
                userId: "@mail-sentinel:matrix.example.org",
                passwordSecretRef: `file:${join(paths.secretsDir, "matrix-operator.password")}`,
                accessToken: "bot-token",
              },
            }),
            bootstrapRoom: async () => ({
              roomId: "!alerts:matrix.example.org",
              roomName: "Sovereign Alerts",
            }),
            test: async () => ({
              ok: true,
              homeserverUrl: "https://matrix.example.org",
              checks: [],
            }),
          }
        : {
            provision: async () => {
              throw new Error("not used");
            },
            bootstrapAccounts: async () => {
              throw new Error("not used");
            },
            bootstrapRoom: async () => {
              throw new Error("not used");
            },
            test: async () => ({
              ok: true,
              homeserverUrl: "https://matrix.example.org",
              checks: [],
            }),
          },
    });

  const buildReconfigurePaths = (tempRoot: string): SovereignPaths => ({
    configPath: join(tempRoot, "etc", "sovereign-node.json5"),
    secretsDir: join(tempRoot, "etc", "secrets"),
    stateDir: join(tempRoot, "var", "lib"),
    logsDir: join(tempRoot, "var", "log"),
    installJobsDir: join(tempRoot, "install-jobs"),
    openclawServiceHome: join(tempRoot, "openclaw-home"),
    provenancePath: join(tempRoot, "install-provenance.json"),
    backupsDir: join(tempRoot, "backups"),
  });

  // Saved request with a migrated mail-sentinel instance so no migration is pending.
  // Pass `paths` when the test actually runs the install job: the default
  // workspace points at the real /var/lib/sovereign-node, which an unprivileged
  // test run cannot create.
  const buildReconfigureRequest = (paths?: SovereignPaths): InstallRequest => {
    const request = buildInstallRequest();
    request.bots = {
      ...request.bots,
      selected: ["mail-sentinel"],
      instances: [
        {
          id: "mail-sentinel",
          packageId: "mail-sentinel",
          workspace:
            paths === undefined
              ? "/var/lib/sovereign-node/mail-sentinel/workspace"
              : join(paths.stateDir, "mail-sentinel", "workspace"),
          config: { imapConfigured: true, imapHost: "imap.example.org" },
          secretRefs: { imapPassword: "file:/tmp/imap-secret" },
          matrix: { allowedUsers: ["@operator:matrix.example.org"] },
        },
      ],
    } as InstallRequest["bots"];
    return request;
  };

  it("reports a slow gateway after an OpenRouter reconfigure as a warning, not a failure", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths, {
      openrouterPrivacy: {
        zdr: false,
        dataCollection: "allow",
        allowFallbacks: true,
        only: ["together", "deepinfra"],
      },
    });

    const requestPath = join(dirname(paths.configPath), "install-request.json");
    await writeFile(requestPath, `${JSON.stringify(buildInstallRequest(), null, 2)}\n`, "utf8");

    let gatewayRestartCalls = 0;
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {
          gatewayRestartCalls += 1;
        },
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents add",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      execRunner: {
        run: async ({ command, args }): Promise<ExecResult> => {
          const serialized = [command, ...(args ?? [])].join(" ");
          if (serialized.startsWith("systemctl --user show -p ActiveState")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ActiveState=activating\n",
              stderr: "",
            };
          }
          return { command: serialized, exitCode: 0, stdout: "", stderr: "" };
        },
      },
      fetchImpl: async (url) => {
        if (url === "http://127.0.0.1:18789/") {
          throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
        }
        return new Response("not found", { status: 404 });
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
    });

    let clock = 0;
    (
      service as unknown as {
        gatewayReadinessClock: { now: () => number; sleep: (ms: number) => Promise<void> };
      }
    ).gatewayReadinessClock = {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    };

    try {
      const result = await service.reconfigureOpenrouter({
        openrouter: {
          model: "openai/gpt-5",
          apiKey: "sk-or-updated",
        },
      });

      expect(result.restartRequiredServices).toEqual(["openclaw-gateway"]);
      expect(gatewayRestartCalls).toBe(1);
      expect(result.validation).toContainEqual(
        expect.objectContaining({
          id: "openclaw-gateway-restart",
          status: "warn",
          message:
            "Settings applied, but OpenClaw gateway unit is running but not listening after 300 s (deadline 300 s); last probe: ECONNREFUSED",
        }),
      );
      expect(result.gateway).toEqual({
        ready: false,
        waitedMs: 300_000,
        deadlineMs: 300_000,
        invocationIdBefore: null,
        invocationIdAfter: null,
        restarted: false,
      });

      // Asking for the settings already in place restarts nothing.
      const unchanged = await service.reconfigureOpenrouter({
        openrouter: { model: "openai/gpt-5" },
      });
      expect(unchanged.restartRequiredServices).toEqual([]);
      expect(unchanged).not.toHaveProperty("gateway");
      expect(gatewayRestartCalls).toBe(1);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reconfigureImap fails closed when the canonical request is missing", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths = buildReconfigurePaths(tempRoot);
    await writeRuntimeArtifacts(paths);
    const testImap = vi.fn();
    const service = await buildReconfigureService(paths, {
      imapTester: { test: testImap },
    });
    try {
      await expect(
        service.reconfigureImap({
          imap: {
            host: "imap.example.org",
            port: 993,
            tls: true,
            username: "operator",
            password: "password",
          },
        }),
      ).rejects.toMatchObject({ code: "REQUEST_NOT_FOUND", retryable: false });
      expect(testImap).not.toHaveBeenCalled();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reconfigureImap leaves the working configuration untouched when the new connection fails", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths = buildReconfigurePaths(tempRoot);
    await writeRuntimeArtifacts(paths);
    const requestPath = join(dirname(paths.configPath), "install-request.json");
    const originalRequest = `${JSON.stringify(buildReconfigureRequest(), null, 2)}\n`;
    await writeFile(requestPath, originalRequest, "utf8");
    const originalConfig = await readFile(paths.configPath, "utf8");

    const service = await buildReconfigureService(paths, {
      imapTester: {
        test: async (req) => ({
          ok: false,
          protocol: req.imap.protocol ?? "imap",
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "failed",
          mailbox: "INBOX",
          error: {
            code: "POP3_AUTH_FAILED",
            message: "POP3 authentication failed",
            retryable: false,
          },
        }),
      },
    });
    const startInstall = vi.spyOn(service, "startInstall");

    try {
      const result = await service.reconfigureImap({
        imap: {
          protocol: "pop3",
          host: "pop.example.org",
          port: 995,
          tls: true,
          username: "new@example.org",
          password: "wrong-password",
        },
      });
      expect(result.target).toBe("imap");
      expect(result.changed).toEqual([]);
      expect(result.job).toBeUndefined();
      expect(result.validation.find((entry) => entry.id === "mail-connection")?.status).toBe(
        "fail",
      );
      expect(JSON.stringify(result)).not.toContain("wrong-password");
      expect(startInstall).not.toHaveBeenCalled();
      expect(await readFile(requestPath, "utf8")).toBe(originalRequest);
      expect(await readFile(paths.configPath, "utf8")).toBe(originalConfig);
      await expect(stat(join(paths.secretsDir, "imap-password"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reconfigureImap switches IMAP to POP3 after a successful test and applies via the install job", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths = buildReconfigurePaths(tempRoot);
    await writeRuntimeArtifacts(paths);
    const requestPath = join(dirname(paths.configPath), "install-request.json");
    await writeFile(
      requestPath,
      `${JSON.stringify(buildReconfigureRequest(paths), null, 2)}\n`,
      "utf8",
    );

    const tested: Array<{ protocol?: string; password?: string }> = [];
    const service = await buildReconfigureService(paths, {
      applyForReal: true,
      imapTester: {
        test: async (req) => {
          tested.push({
            ...(req.imap.protocol === undefined ? {} : { protocol: req.imap.protocol }),
            ...(req.imap.password === undefined ? {} : { password: req.imap.password }),
          });
          return {
            ok: true,
            protocol: req.imap.protocol ?? "imap",
            host: req.imap.host,
            port: req.imap.port,
            tls: req.imap.tls,
            auth: "ok",
            mailbox: "INBOX",
          };
        },
      },
    });
    // Deliberately NOT mocked: this test claims the switch is "applied via the
    // install job", so it has to run the install job. Mocking startInstall here
    // removed the only thing under test and left the assertions checking the
    // arguments handed to a stub.
    const startInstall = vi.spyOn(service, "startInstall");

    try {
      const result = await service.reconfigureImap({
        imap: {
          protocol: "pop3",
          host: "pop.example.org",
          port: 995,
          tls: true,
          username: "new@example.org",
          password: "new-password",
          mailbox: "Archive",
        },
      });
      expect(tested).toEqual([{ protocol: "pop3", password: "new-password" }]);
      expect(result.changed).toEqual(
        expect.arrayContaining([
          "imap.protocol",
          "imap.host",
          "imap.port",
          "imap.username",
          "imap.secretRef",
        ]),
      );
      expect(result.job?.jobId).toBeTruthy();
      expect(startInstall).toHaveBeenCalledTimes(1);
      const applied = startInstall.mock.calls[0]?.[0] as InstallRequest;
      expect(applied.imap).toEqual({
        protocol: "pop3",
        host: "pop.example.org",
        port: 995,
        tls: true,
        username: "new@example.org",
        mailbox: "INBOX",
        secretRef: `file:${join(paths.secretsDir, "imap-password")}`,
      });
      expect(applied.imap?.password).toBeUndefined();
      const instance = applied.bots?.instances?.[0] as {
        config: Record<string, unknown>;
        secretRefs: Record<string, string>;
      };
      expect(instance.config.imapProtocol).toBe("pop3");
      expect(instance.config.imapHost).toBe("pop.example.org");
      expect(instance.config.imapMailbox).toBe("INBOX");
      expect(instance.secretRefs.imapPassword).toBe(
        `file:${join(paths.secretsDir, "imap-password")}`,
      );

      const secretStat = await stat(join(paths.secretsDir, "imap-password"));
      expect(secretStat.mode & 0o777).toBe(0o600);
      expect(await readFile(join(paths.secretsDir, "imap-password"), "utf8")).toBe(
        "new-password\n",
      );
      const savedRequest = await readFile(requestPath, "utf8");
      expect(savedRequest).not.toContain("new-password");
      expect(JSON.parse(savedRequest).imap.protocol).toBe("pop3");

      // The assertions above all describe the install-request handoff, and
      // every one of them passed while startInstall was mocked away. The apply
      // itself is only proven by the file the install job actually rewrites.
      const jobId = result.job?.jobId;
      if (jobId === undefined) throw new Error("expected reconfigureImap to start an install job");
      const finished = await waitForJob(service, jobId);
      // The step that rewrites sovereign-node.json5 must genuinely have run.
      // (The later smoke_checks step needs a live Matrix homeserver, which this
      // harness deliberately does not stand up; it is not what this test is
      // about.)
      const configureStep = finished.job.steps.find((step) => step.id === "openclaw_configure");
      expect(configureStep?.state).toBe("succeeded");

      const runtimeConfig = JSON.parse(await readFile(paths.configPath, "utf8")) as {
        imap?: {
          protocol?: string;
          host?: string;
          port?: number;
          username?: string;
          mailbox?: string;
        };
      };
      // sovereign-node.json5 is what the node actually reads at runtime. If the
      // switch stops here, mail-sentinel keeps polling the old IMAP server no
      // matter how correct install-request.json looks.
      expect(runtimeConfig.imap?.protocol).toBe("pop3");
      expect(runtimeConfig.imap?.host).toBe("pop.example.org");
      expect(runtimeConfig.imap?.port).toBe(995);
      expect(runtimeConfig.imap?.username).toBe("new@example.org");
      // POP3 has no folders: the requested "Archive" must not survive.
      expect(runtimeConfig.imap?.mailbox).toBe("INBOX");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reconfigureImap requires a credential so the connection can be tested", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths = buildReconfigurePaths(tempRoot);
    await writeRuntimeArtifacts(paths);
    await writeFile(
      join(dirname(paths.configPath), "install-request.json"),
      `${JSON.stringify(buildReconfigureRequest(), null, 2)}\n`,
      "utf8",
    );
    const service = await buildReconfigureService(paths);
    try {
      await expect(
        service.reconfigureImap({
          imap: { host: "imap.example.org", port: 993, tls: true, username: "a@example.org" },
        }),
      ).rejects.toMatchObject({ code: "MAIL_CREDENTIALS_REQUIRED" });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("getSettings reports non-secret values, secret presence flags and immutable fields", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths = buildReconfigurePaths(tempRoot);
    await writeRuntimeArtifacts(paths);
    const service = await buildReconfigureService(paths);
    try {
      const settings = await service.getSettings();
      expect(settings.mail).toEqual({
        configured: true,
        protocol: "imap",
        host: "imap.example.org",
        port: 993,
        tls: true,
        username: "pending",
        mailbox: "INBOX",
        passwordSet: false,
        editable: true,
      });
      // The fixture references env:OPENROUTER_API_KEY, so presence mirrors the
      // ambient environment; the important part is that no value is echoed.
      expect(settings.openrouter).toEqual({
        model: "qwen/qwen-2.5-7b-instruct",
        apiKeySet: (process.env.OPENROUTER_API_KEY ?? "").length > 0,
        editable: true,
      });
      expect(settings.matrix.editable).toBe(false);
      expect(settings.matrix.homeserverDomain).toBe("matrix.example.org");
      expect(settings.relay).toBeUndefined();
      expect(JSON.stringify(settings)).not.toMatch(/secretRef|apiKey[^S]/);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reconfigureOpenrouter keeps the previous key when the replacement is rejected", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths = buildReconfigurePaths(tempRoot);
    await writeRuntimeArtifacts(paths);
    const requestPath = join(dirname(paths.configPath), "install-request.json");
    await writeFile(requestPath, `${JSON.stringify(buildInstallRequest(), null, 2)}\n`, "utf8");
    const originalConfig = await readFile(paths.configPath, "utf8");
    const validated: string[] = [];
    const service = await buildReconfigureService(paths, {
      openrouterKeyValidator: {
        validate: async (key) => {
          validated.push(key);
          return {
            ok: false,
            error: {
              code: "OPENROUTER_KEY_INVALID",
              message: "OpenRouter rejected the API key",
              retryable: false,
            },
          };
        },
      },
    });
    try {
      const result = await service.reconfigureOpenrouter({ openrouter: { apiKey: "sk-or-bad" } });
      expect(validated).toEqual(["sk-or-bad"]);
      expect(result.changed).toEqual([]);
      expect(result.validation.find((entry) => entry.id === "openrouter-key")?.status).toBe("fail");
      expect(JSON.stringify(result)).not.toContain("sk-or-bad");
      expect(await readFile(paths.configPath, "utf8")).toBe(originalConfig);
      await expect(stat(join(paths.secretsDir, "openrouter-api-key"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("renders OpenRouter privacy routing for every agent model on re-render", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths = buildReconfigurePaths(tempRoot);
    const agentWorkspace = (id: string) => join(paths.stateDir, id, "workspace");
    await writeRuntimeArtifacts(paths, {
      agents: [
        {
          id: "mail-sentinel",
          workspace: agentWorkspace("mail-sentinel"),
          model: "qwen/qwen3.5-27b",
        },
        {
          id: "reality-alignment",
          workspace: agentWorkspace("reality-alignment"),
          model: "openrouter/qwen/qwen3.5-27b",
        },
        { id: "helper", workspace: agentWorkspace("helper"), model: "openai/gpt-5-mini" },
        { id: "local", workspace: agentWorkspace("local"), model: "ollama/llama3.2:3b/q4" },
      ],
      // A previously rendered map: extra per-model params survive, a weakened
      // provider block does not, and a model no longer in use is dropped.
      runtimePayload: {
        agents: {
          defaults: {
            models: {
              "openrouter/qwen/qwen3.5-27b": {
                params: {
                  temperature: 0.2,
                  provider: { data_collection: "allow", zdr: false, allow_fallbacks: true },
                },
              },
              "openrouter/qwen/qwen-2.5-7b-instruct": { params: { temperature: 0.9 } },
            },
          },
        },
      },
    });
    const service = await buildReconfigureService(paths);
    const runtimeConfigPath = join(paths.openclawServiceHome, ".openclaw", "openclaw.json5");
    const readModels = async () =>
      (
        JSON.parse(await readFile(runtimeConfigPath, "utf8")) as {
          agents?: {
            defaults?: { models?: Record<string, unknown> };
            list?: { id: string; model?: string; params?: unknown }[];
          };
        }
      ).agents;
    const strict = { data_collection: "deny", zdr: true, allow_fallbacks: false };
    try {
      await service.reconfigureOpenrouter({
        openrouter: { model: "openai/gpt-5", apiKey: "sk-or-test" },
      });
      const agents = await readModels();
      expect(agents?.defaults?.models).toEqual({
        "openrouter/openai/gpt-5": { params: { provider: strict } },
        "openrouter/qwen/qwen3.5-27b": { params: { temperature: 0.2, provider: strict } },
        "openrouter/openai/gpt-5-mini": { params: { provider: strict } },
      });
      // Every OpenRouter model an agent runs on resolves to the strict block.
      for (const entry of agents?.list ?? []) {
        if (entry.model?.startsWith("openrouter/") === true) {
          expect(agents?.defaults?.models?.[entry.model]).toMatchObject({
            params: { provider: strict },
          });
        }
        expect(entry.params).toBeUndefined();
      }
      expect(agents?.list?.find((entry) => entry.id === "local")?.model).toBe(
        "ollama/llama3.2:3b/q4",
      );

      // A second re-render with nothing changed yields the same map.
      await service.reconfigureOpenrouter({ openrouter: { model: "openai/gpt-4o" } });
      await service.reconfigureOpenrouter({ openrouter: { model: "openai/gpt-5" } });
      expect((await readModels())?.defaults?.models).toEqual(agents?.defaults?.models);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  describe("reconfigureOpenrouter routing restrictions", () => {
    const strict = { zdr: true, dataCollection: "deny", allowFallbacks: false };
    const strictRouting = { data_collection: "deny", zdr: true, allow_fallbacks: false };

    // The runtime fixtures reference the key as env:OPENROUTER_API_KEY.
    beforeEach(() => {
      vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test");
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const setup = async (
      options: { openrouterPrivacy?: Record<string, unknown>; requestPrivacy?: unknown } = {},
    ) => {
      const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
      const paths = buildReconfigurePaths(tempRoot);
      await writeRuntimeArtifacts(
        paths,
        options.openrouterPrivacy === undefined
          ? {}
          : { openrouterPrivacy: options.openrouterPrivacy },
      );
      const requestPath = join(dirname(paths.configPath), "install-request.json");
      const request = buildReconfigureRequest();
      if (options.requestPrivacy !== undefined) {
        (request.openrouter as Record<string, unknown>).privacy = options.requestPrivacy;
      }
      await writeFile(requestPath, `${JSON.stringify(request, null, 2)}\n`, "utf8");
      const validate = vi.fn(async () => ({ ok: true }));
      const service = await buildReconfigureService(paths, {
        openrouterKeyValidator: { validate },
      });
      const runtimeConfigPath = join(paths.openclawServiceHome, ".openclaw", "openclaw.json5");
      const read = async () => ({
        config: JSON.parse(await readFile(paths.configPath, "utf8")) as {
          openrouter: { model: string; privacy?: unknown };
        },
        models: (
          JSON.parse(await readFile(runtimeConfigPath, "utf8")) as {
            agents: { defaults: { models: Record<string, { params?: { provider?: unknown } }> } };
          }
        ).agents.defaults.models,
        request: JSON.parse(await readFile(requestPath, "utf8")) as {
          openrouter: { model?: string; privacy?: unknown };
        },
      });
      return { tempRoot, paths, service, validate, read };
    };

    it("sets the provider allow-list without a model change and writes it through", async () => {
      const { tempRoot, service, read } = await setup();
      try {
        const result = await service.reconfigureOpenrouter({
          openrouter: { privacy: { only: [" together ", "deepinfra", "together"] } },
        });

        expect(result.changed).toEqual(["openrouter.privacy", "request.openrouter.privacy"]);
        expect(result.restartRequiredServices).toEqual(["openclaw-gateway"]);
        const { config, models, request } = await read();
        const privacy = { ...strict, only: ["together", "deepinfra"] };
        expect(config.openrouter.model).toBe("qwen/qwen-2.5-7b-instruct");
        expect(config.openrouter.privacy).toEqual(privacy);
        expect(models["openrouter/qwen/qwen-2.5-7b-instruct"]?.params?.provider).toEqual({
          ...strictRouting,
          only: ["together", "deepinfra"],
        });
        expect(request.openrouter.privacy).toEqual(privacy);
        expect(request.openrouter.model).toBe(buildReconfigureRequest().openrouter.model);
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("keeps an existing allow-list on a model-only change", async () => {
      const { tempRoot, service, read } = await setup({
        openrouterPrivacy: { ...strict, only: ["together"] },
        requestPrivacy: { only: ["together"] },
      });
      try {
        const result = await service.reconfigureOpenrouter({
          openrouter: { model: "openai/gpt-5" },
        });

        expect(result.changed).toEqual(["openrouter.model", "request.openrouter.model"]);
        const { config, models, request } = await read();
        expect(config.openrouter.privacy).toEqual({ ...strict, only: ["together"] });
        expect(models["openrouter/openai/gpt-5"]?.params?.provider).toEqual({
          ...strictRouting,
          only: ["together"],
        });
        expect(request.openrouter.privacy).toEqual({ only: ["together"] });
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("reports nothing to change when the allow-list already matches", async () => {
      const { tempRoot, paths, service } = await setup({
        openrouterPrivacy: { ...strict, only: ["together"] },
        requestPrivacy: { only: ["together"] },
      });
      try {
        const before = await readFile(paths.configPath, "utf8");
        const result = await service.reconfigureOpenrouter({
          openrouter: { privacy: { only: ["together"], zdr: true } },
        });

        expect(result.changed).toEqual([]);
        expect(result.restartRequiredServices).toEqual([]);
        expect(await readFile(paths.configPath, "utf8")).toBe(before);
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("clears the allow-list on an empty list", async () => {
      const { tempRoot, service, read } = await setup({
        openrouterPrivacy: { ...strict, only: ["together"] },
        requestPrivacy: { only: ["together"] },
      });
      try {
        const result = await service.reconfigureOpenrouter({
          openrouter: { privacy: { only: [] } },
        });

        expect(result.changed).toEqual(["openrouter.privacy", "request.openrouter.privacy"]);
        const { config, models, request } = await read();
        expect(config.openrouter.privacy).toEqual(strict);
        expect(models["openrouter/qwen/qwen-2.5-7b-instruct"]?.params?.provider).toEqual(
          strictRouting,
        );
        expect(request.openrouter.privacy).toEqual(strict);
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("leaves a saved request that already carries the allow-list untouched", async () => {
      const { tempRoot, service, read } = await setup({
        requestPrivacy: { only: ["together"] },
      });
      try {
        const result = await service.reconfigureOpenrouter({
          openrouter: { privacy: { only: ["together"] } },
        });

        expect(result.changed).toEqual(["openrouter.privacy"]);
        expect(result.validation).toContainEqual(
          expect.objectContaining({
            id: "install-request-sync",
            message: "Saved install request already matched the current OpenRouter settings",
          }),
        );
        expect((await read()).request.openrouter.privacy).toEqual({ only: ["together"] });
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("keeps an install-time opt-out and only ever tightens it", async () => {
      const optedOut = { zdr: false, dataCollection: "allow", allowFallbacks: true };
      const { tempRoot, service, read } = await setup({ openrouterPrivacy: optedOut });
      try {
        await service.reconfigureOpenrouter({ openrouter: { privacy: { only: ["together"] } } });
        expect((await read()).config.openrouter.privacy).toEqual({
          ...optedOut,
          only: ["together"],
        });

        await service.reconfigureOpenrouter({
          openrouter: { privacy: { zdr: true, dataCollection: "deny", allowFallbacks: false } },
        });
        const { config, models } = await read();
        expect(config.openrouter.privacy).toEqual({ ...strict, only: ["together"] });
        expect(models["openrouter/qwen/qwen-2.5-7b-instruct"]?.params?.provider).toEqual({
          ...strictRouting,
          only: ["together"],
        });
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it.each([
      [{ zdr: false }, "openrouter.privacy.zdr cannot be turned off through reconfigure"],
      [
        { dataCollection: "allow" },
        'openrouter.privacy.dataCollection cannot be set to "allow" through reconfigure',
      ],
      [
        { allowFallbacks: true },
        "openrouter.privacy.allowFallbacks cannot be turned on through reconfigure",
      ],
      [{ only: [""] }, "openrouter.privacy.only entries must be non-empty provider slugs"],
    ])("rejects %j and writes nothing", async (privacy, message) => {
      const { tempRoot, paths, service, validate } = await setup();
      try {
        const before = await readFile(paths.configPath, "utf8");
        await expect(
          service.reconfigureOpenrouter({
            openrouter: {
              apiKey: "sk-or-new",
              privacy: privacy as ReconfigureOpenrouterRequest["openrouter"]["privacy"],
            },
          }),
        ).rejects.toMatchObject({
          code: "OPENROUTER_PRIVACY_INVALID",
          retryable: false,
          message: expect.stringContaining(message),
        });
        expect(validate).not.toHaveBeenCalled();
        expect(await readFile(paths.configPath, "utf8")).toBe(before);
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });
  });

  describe("reconfigureOpenrouter servability guard", () => {
    const REVIEW = "qwen/qwen3-30b-a3b-instruct-2507";
    const CHAT = "qwen/qwen3.5-27b";

    beforeEach(() => {
      vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test");
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    type Verdict = Awaited<ReturnType<OpenrouterServabilityChecker["check"]>>[number];
    const servable = (model: string): Verdict => ({
      model,
      status: "servable",
      endpoints: ["nebius/fp8"],
    });
    const unservable = (model: string): Verdict => ({
      model,
      status: "unservable",
      reason: "no-allowed-endpoint",
      endpoints: ["alibaba", "deepinfra/fp8"],
    });
    const unknown = (model: string): Verdict => ({
      model,
      status: "unknown",
      message: "Timed out contacting OpenRouter for the model endpoint lookup",
    });

    const setup = async (
      options: {
        verdicts?: Record<string, (model: string) => Verdict>;
        agents?: Record<string, unknown>[];
        withoutChecker?: boolean;
        openrouterPrivacy?: Record<string, unknown>;
      } = {},
    ) => {
      const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
      const paths = buildReconfigurePaths(tempRoot);
      await writeRuntimeArtifacts(paths, {
        ...(options.openrouterPrivacy === undefined
          ? {}
          : { openrouterPrivacy: options.openrouterPrivacy }),
        agents: options.agents ?? [
          {
            id: "mail-sentinel",
            workspace: join(paths.stateDir, "mail-sentinel", "workspace"),
            model: CHAT,
          },
        ],
      });
      const requestPath = join(dirname(paths.configPath), "install-request.json");
      await writeFile(
        requestPath,
        `${JSON.stringify(buildReconfigureRequest(), null, 2)}\n`,
        "utf8",
      );
      const check = vi.fn(async (models: readonly string[]) =>
        models.map((model) => {
          const bare = model.replace(/^openrouter\//, "");
          return (options.verdicts?.[bare] ?? servable)(model);
        }),
      );
      const gatewayRestart = vi.fn(async () => {});
      const service = await buildReconfigureService(paths, {
        openrouterKeyValidator: { validate: async () => ({ ok: true }) },
        gatewayRestart,
        ...(options.withoutChecker === true ? {} : { openrouterServabilityChecker: { check } }),
      });
      const runtimeConfigPath = join(paths.openclawServiceHome, ".openclaw", "openclaw.json5");
      const snapshot = async () => ({
        config: await readFile(paths.configPath, "utf8"),
        runtime: await readFile(runtimeConfigPath, "utf8"),
        request: await readFile(requestPath, "utf8"),
      });
      return { tempRoot, paths, service, check, gatewayRestart, snapshot };
    };

    it("refuses an unservable review model and writes nothing", async () => {
      const { tempRoot, paths, service, check, gatewayRestart, snapshot } = await setup({
        verdicts: { [CHAT]: unservable },
      });
      try {
        const before = await snapshot();
        await expect(
          service.reconfigureOpenrouter({
            openrouter: { model: CHAT, apiKey: "sk-or-new", privacy: { only: ["nebius"] } },
          }),
        ).rejects.toMatchObject({
          code: "OPENROUTER_MODEL_NOT_SERVABLE",
          retryable: false,
          message: expect.stringContaining(CHAT),
          details: {
            model: CHAT,
            reason: "no-allowed-endpoint",
            endpoints: ["alibaba", "deepinfra/fp8"],
            restriction: { only: ["nebius"], zdr: true },
          },
        });
        // The lookup used the merged restriction the save would have applied.
        expect(check).toHaveBeenCalledWith(
          [CHAT],
          expect.objectContaining({ only: ["nebius"], zdr: true }),
        );
        expect(await snapshot()).toEqual(before);
        expect(gatewayRestart).not.toHaveBeenCalled();
        await expect(stat(join(paths.secretsDir, "openrouter-api-key"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("refuses a restriction the current review model cannot be served under", async () => {
      const { tempRoot, service, gatewayRestart, snapshot } = await setup({
        verdicts: { "qwen/qwen-2.5-7b-instruct": unservable },
      });
      try {
        const before = await snapshot();
        await expect(
          service.reconfigureOpenrouter({ openrouter: { privacy: { only: ["nebius"] } } }),
        ).rejects.toMatchObject({
          code: "OPENROUTER_MODEL_NOT_SERVABLE",
          details: { model: "qwen/qwen-2.5-7b-instruct" },
        });
        expect(await snapshot()).toEqual(before);
        expect(gatewayRestart).not.toHaveBeenCalled();
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("names a model OpenRouter does not list", async () => {
      const { tempRoot, service } = await setup({
        verdicts: {
          "vendor/typo": (model) => ({
            model,
            status: "unservable",
            reason: "unknown-model",
            endpoints: [],
          }),
        },
      });
      try {
        await expect(
          service.reconfigureOpenrouter({ openrouter: { model: "vendor/typo" } }),
        ).rejects.toMatchObject({
          code: "OPENROUTER_MODEL_NOT_SERVABLE",
          message:
            "OpenRouter cannot serve vendor/typo under the routing restrictions (zero data retention): OpenRouter does not list this model. Nothing was changed.",
          details: { reason: "unknown-model", endpoints: [], restriction: { zdr: true } },
        });
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("describes an agent model without endpoints under an install-time opt-out", async () => {
      const { tempRoot, service } = await setup({
        openrouterPrivacy: { zdr: false, dataCollection: "allow", allowFallbacks: true },
        verdicts: {
          [CHAT]: (model) => ({
            model,
            status: "unservable",
            reason: "no-allowed-endpoint",
            endpoints: [],
          }),
        },
      });
      try {
        const result = await service.reconfigureOpenrouter({ openrouter: { model: REVIEW } });
        expect(result.warnings?.[0]?.message).toBe(
          `Agent mail-sentinel uses ${CHAT}, which OpenRouter cannot serve under the routing restrictions (no provider restriction): OpenRouter lists no endpoint for it. Its replies fail until its model or the restrictions change.`,
        );
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("saves and warns when a chat agent's model is not servable", async () => {
      const { tempRoot, service, check, gatewayRestart, snapshot } = await setup({
        verdicts: { [CHAT]: unservable },
      });
      try {
        const result = await service.reconfigureOpenrouter({
          openrouter: { model: REVIEW, privacy: { only: ["nebius"] } },
        });

        expect(check).toHaveBeenCalledWith([REVIEW, CHAT], expect.anything());
        expect(result.changed).toEqual(
          expect.arrayContaining(["openrouter.model", "openrouter.privacy"]),
        );
        expect(gatewayRestart).toHaveBeenCalledTimes(1);
        expect(result.warnings).toEqual([
          {
            code: "OPENROUTER_AGENT_MODEL_NOT_SERVABLE",
            message: expect.stringContaining(`Agent mail-sentinel uses ${CHAT}`),
            agentId: "mail-sentinel",
            model: CHAT,
          },
        ]);
        expect(JSON.parse((await snapshot()).config).openrouter).toMatchObject({
          model: REVIEW,
          privacy: { only: ["nebius"] },
        });

        // Re-saving the same setting changes nothing but still reports it.
        const again = await service.reconfigureOpenrouter({
          openrouter: { model: REVIEW, privacy: { only: ["nebius"] } },
        });
        expect(again.changed).toEqual([]);
        expect(gatewayRestart).toHaveBeenCalledTimes(1);
        expect(again.warnings).toEqual(result.warnings);
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("never blocks a save on a lookup that could not be completed", async () => {
      const { tempRoot, service, gatewayRestart } = await setup({
        verdicts: { [REVIEW]: unknown, [CHAT]: unknown },
      });
      try {
        const result = await service.reconfigureOpenrouter({
          openrouter: { model: REVIEW, privacy: { only: ["nebius"] } },
        });

        expect(result.changed).toContain("openrouter.model");
        expect(gatewayRestart).toHaveBeenCalledTimes(1);
        expect(result.warnings).toEqual([
          {
            code: "OPENROUTER_SERVABILITY_UNKNOWN",
            message: expect.stringContaining(
              `Could not check whether OpenRouter can serve ${REVIEW}`,
            ),
            model: REVIEW,
          },
          {
            code: "OPENROUTER_SERVABILITY_UNKNOWN",
            message: expect.stringContaining(
              `Could not check whether OpenRouter can serve ${CHAT} (agent mail-sentinel)`,
            ),
            agentId: "mail-sentinel",
            model: CHAT,
          },
        ]);
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("looks up each OpenRouter model in use once and skips other providers", async () => {
      const workspace = (id: string) => join(tmpdir(), id);
      const { tempRoot, service, check } = await setup({
        verdicts: { "openai/gpt-5-mini": unservable },
        agents: [
          { id: "mail-sentinel", workspace: workspace("mail-sentinel") },
          { id: "same", workspace: workspace("same"), model: `openrouter/${REVIEW}` },
          { id: "helper", workspace: workspace("helper"), model: "openai/gpt-5-mini" },
          { id: "helper-2", workspace: workspace("helper-2"), model: "openai/gpt-5-mini" },
          { id: "local", workspace: workspace("local"), model: "ollama/llama3.2:3b/q4" },
        ],
      });
      try {
        const result = await service.reconfigureOpenrouter({ openrouter: { model: REVIEW } });

        expect(check).toHaveBeenCalledTimes(1);
        expect(check).toHaveBeenCalledWith([REVIEW, "openai/gpt-5-mini"], expect.anything());
        expect(result.warnings?.map((warning) => warning.agentId)).toEqual(["helper", "helper-2"]);
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("runs no lookup for a key-only change and reports no warnings when all is servable", async () => {
      const { tempRoot, service, check } = await setup();
      try {
        const keyOnly = await service.reconfigureOpenrouter({ openrouter: { apiKey: "sk-or-2" } });
        expect(check).not.toHaveBeenCalled();
        expect(keyOnly).not.toHaveProperty("warnings");

        const clean = await service.reconfigureOpenrouter({ openrouter: { model: REVIEW } });
        expect(check).toHaveBeenCalledTimes(1);
        expect(clean).not.toHaveProperty("warnings");
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("skips the check when no checker is configured", async () => {
      const { tempRoot, service } = await setup({ withoutChecker: true });
      try {
        const result = await service.reconfigureOpenrouter({
          openrouter: { model: CHAT, privacy: { only: ["nebius"] } },
        });
        expect(result.changed).toContain("openrouter.model");
        expect(result).not.toHaveProperty("warnings");
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });
  });

  describe("reconfigureOpenrouter gateway restart report", () => {
    const USER_UNIT = "openclaw-gateway.service";
    const SYSTEM_UNIT = "sovereign-openclaw-gateway.service";

    beforeEach(() => {
      vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test");
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    /**
     * `invocations[unit]` lists the InvocationID systemd reports for that unit
     * before and after the restart; `null` makes the read fail.
     */
    const setup = async (invocations: Record<string, [string | null, string | null]>) => {
      const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
      vi.stubEnv("SOVEREIGN_NODE_GATEWAY_SYSTEMD_UNIT_PATH", join(tempRoot, "absent.service"));
      const paths = buildReconfigurePaths(tempRoot);
      await writeRuntimeArtifacts(paths);
      await writeFile(
        join(dirname(paths.configPath), "install-request.json"),
        `${JSON.stringify(buildReconfigureRequest(), null, 2)}\n`,
        "utf8",
      );
      let restarted = false;
      const execRunner = {
        run: async ({ command, args }: ExecInput): Promise<ExecResult> => {
          const serialized = [command, ...(args ?? [])].join(" ");
          const invocationRead = /show -p InvocationID --value (\S+)$/.exec(serialized);
          if (invocationRead?.[1] !== undefined) {
            const value = invocations[invocationRead[1]]?.[restarted ? 1 : 0] ?? null;
            return value === null
              ? { command: serialized, exitCode: 1, stdout: "", stderr: "no bus" }
              : { command: serialized, exitCode: 0, stdout: `${value}\n`, stderr: "" };
          }
          if (serialized.startsWith("systemctl --user show")) {
            return { command: serialized, exitCode: 0, stdout: "ActiveState=active\n", stderr: "" };
          }
          return { command: serialized, exitCode: 0, stdout: "", stderr: "" };
        },
      };
      const service = await buildReconfigureService(paths, {
        execRunner,
        gatewayRestart: async () => {
          restarted = true;
        },
        fetchImpl: async () => new Response("ok", { status: 200 }),
      });
      return {
        tempRoot,
        service,
        markRestarted: () => {
          restarted = true;
        },
      };
    };

    const restartCheck = (result: { validation: Array<{ id: string }> }) =>
      result.validation.find((entry) => entry.id === "openclaw-gateway-restart");

    it("reports a real restart from a changed systemd invocation", async () => {
      const { tempRoot, service } = await setup({ [USER_UNIT]: ["inv-before", "inv-after"] });
      try {
        const result = await service.reconfigureOpenrouter({
          openrouter: { privacy: { only: ["nebius"] } },
        });

        expect(result.gateway).toMatchObject({
          ready: true,
          invocationIdBefore: "inv-before",
          invocationIdAfter: "inv-after",
          restarted: true,
        });
        expect(restartCheck(result)).toMatchObject({
          status: "pass",
          message: "OpenClaw gateway restarted with updated OpenRouter settings",
        });
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("does not claim a restart when the invocation stayed the same", async () => {
      const { tempRoot, service } = await setup({ [USER_UNIT]: ["inv-same", "inv-same"] });
      try {
        const result = await service.reconfigureOpenrouter({
          openrouter: { privacy: { only: ["nebius"] } },
        });

        expect(result.gateway).toMatchObject({
          ready: true,
          invocationIdBefore: "inv-same",
          invocationIdAfter: "inv-same",
          restarted: false,
        });
        expect(restartCheck(result)).toMatchObject({
          status: "warn",
          message:
            "Settings written, but the OpenClaw gateway was not restarted (systemd invocation unchanged); the new OpenRouter settings may not be active until it restarts",
        });
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("counts a gateway that was not running before as restarted", async () => {
      const { tempRoot, service } = await setup({ [USER_UNIT]: [null, "inv-new"] });
      try {
        const result = await service.reconfigureOpenrouter({
          openrouter: { privacy: { only: ["nebius"] } },
        });
        expect(result.gateway).toMatchObject({
          invocationIdBefore: null,
          invocationIdAfter: "inv-new",
          restarted: true,
        });
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("says so when the restart cannot be confirmed", async () => {
      const { tempRoot, service } = await setup({});
      try {
        const result = await service.reconfigureOpenrouter({
          openrouter: { privacy: { only: ["nebius"] } },
        });

        expect(result.gateway).toMatchObject({
          ready: true,
          invocationIdBefore: null,
          invocationIdAfter: null,
          restarted: false,
        });
        expect(restartCheck(result)).toMatchObject({
          status: "warn",
          message:
            "Settings written and the OpenClaw gateway answers, but its restart could not be confirmed (systemd invocation unreadable)",
        });
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("restarts an installed system unit and reads that unit's invocation", async () => {
      const { tempRoot, service, markRestarted } = await setup({
        [USER_UNIT]: ["user-1", "user-1"],
        [SYSTEM_UNIT]: ["sys-1", "sys-2"],
      });
      const refresh = vi
        .spyOn(
          service as unknown as {
            refreshGatewayAfterRuntimeConfig: (
              config: RuntimeConfig,
              options?: { preferInstalledSystemUnit?: boolean },
            ) => Promise<unknown>;
          },
          "refreshGatewayAfterRuntimeConfig",
        )
        .mockImplementation(async () => {
          markRestarted();
          return {
            unitStarted: true,
            ready: true,
            waitedMs: 1_200,
            deadlineMs: 300_000,
            unit: SYSTEM_UNIT,
          };
        });
      try {
        const result = await service.reconfigureOpenrouter({
          openrouter: { privacy: { only: ["nebius"] } },
        });

        // A plain `openclaw gateway restart` only signals a system unit's
        // process, so the installed unit is restarted through systemd.
        expect(refresh).toHaveBeenCalledWith(expect.anything(), {
          preferInstalledSystemUnit: true,
        });
        expect(result.gateway).toEqual({
          ready: true,
          waitedMs: 1_200,
          deadlineMs: 300_000,
          invocationIdBefore: "sys-1",
          invocationIdAfter: "sys-2",
          restarted: true,
        });
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });
  });

  it("provisions Matrix identity for created managed agents and exposes matrixUserId", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);
    const priorOpenrouterApiKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";

    let gatewayRestartCalls = 0;
    const fetchCalls: string[] = [];
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {
          gatewayRestartCalls += 1;
        },
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      fetchImpl: async (url, init) => {
        fetchCalls.push(url);
        if (url.includes("/_synapse/admin/v2/users/")) {
          const encoded = url.split("/_synapse/admin/v2/users/")[1] ?? "";
          const decoded = decodeURIComponent(encoded);
          return new Response(JSON.stringify({ name: decoded }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/_matrix/client/v3/login")) {
          const body =
            typeof init?.body === "string"
              ? (JSON.parse(init.body) as { identifier?: { user?: string } })
              : {};
          const localpart = body.identifier?.user ?? "unknown";
          return new Response(
            JSON.stringify({
              user_id: `@${localpart}:matrix.example.org`,
              access_token: `${localpart}-token`,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        if (url.includes("/_matrix/client/v3/rooms/") && url.endsWith("/invite")) {
          return new Response("{}", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/_matrix/client/v3/rooms/") && url.endsWith("/join")) {
          return new Response("{}", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const created = await service.createManagedAgent({ id: "ops-helper" });
      expect(created.changed).toBe(true);
      expect(created.restartRequiredServices).toEqual(["openclaw-gateway"]);
      expect(created.agent.id).toBe("ops-helper");
      expect(created.agent.workspace).toBe(join(paths.stateDir, "ops-helper", "workspace"));
      expect(created.agent.matrixUserId).toBe("@ops-helper:matrix.example.org");
      expect(
        (await stat(join(paths.stateDir, "ops-helper", "workspace", ".openclaw"))).isDirectory(),
      ).toBe(true);
      expect(gatewayRestartCalls).toBe(1);

      const listed = await service.listManagedAgents();
      const listedAgent = listed.agents.find((agent) => agent.id === "ops-helper");
      expect(listedAgent?.matrixUserId).toBe("@ops-helper:matrix.example.org");

      const configRaw = await readFile(paths.configPath, "utf8");
      const config = JSON.parse(configRaw) as {
        openclawProfile?: {
          agents?: Array<{
            id?: string;
            matrix?: { userId?: string; localpart?: string };
          }>;
        };
      };
      const persisted = config.openclawProfile?.agents?.find((agent) => agent.id === "ops-helper");
      expect(persisted?.matrix?.localpart).toBe("ops-helper");
      expect(persisted?.matrix?.userId).toBe("@ops-helper:matrix.example.org");

      const updated = await service.updateManagedAgent({ id: "ops-helper" });
      expect(updated.changed).toBe(false);
      expect(updated.restartRequiredServices).toEqual([]);
      expect(gatewayRestartCalls).toBe(1);

      const openclawConfig = JSON.parse(
        await readFile(join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"), "utf8"),
      ) as {
        agents?: { list?: Array<{ id?: string; tools?: unknown }> };
        tools?: { deny?: string[] };
      };
      // An agent without bound tool templates opts into nothing.
      expect(
        openclawConfig.agents?.list?.find((agent) => agent.id === "ops-helper")?.tools,
      ).toEqual({
        deny: ["exec", "process", "lobster", "browser", "web_fetch", "web_search"],
      });
      expect(openclawConfig.tools?.deny).toEqual([
        "exec",
        "process",
        "lobster",
        "browser",
        "web_fetch",
        "web_search",
      ]);

      const removed = await service.deleteManagedAgent({ id: "ops-helper" });
      expect(removed.deleted).toBe(true);
      expect(removed.restartRequiredServices).toEqual(["openclaw-gateway"]);
      expect(gatewayRestartCalls).toBe(2);

      const listedAfterDelete = await service.listManagedAgents();
      expect(listedAfterDelete.agents.some((agent) => agent.id === "ops-helper")).toBe(false);

      expect(fetchCalls.some((url) => url.includes("/_synapse/admin/v2/users/"))).toBe(true);
      expect(fetchCalls.some((url) => url.endsWith("/_matrix/client/v3/login"))).toBe(true);
      expect(fetchCalls.some((url) => url.endsWith("/invite"))).toBe(true);
      expect(fetchCalls.some((url) => url.endsWith("/join"))).toBe(true);
    } finally {
      if (priorOpenrouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = priorOpenrouterApiKey;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("lists available bot packages and instantiates node-operator from the bot repo", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);
    const priorOpenrouterApiKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";

    let gatewayRestartCalls = 0;
    const fetchCalls: string[] = [];
    const openclawCommands: string[] = [];
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {
          gatewayRestartCalls += 1;
        },
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execPinning: createTestExecPinning(join(tempRoot, "exec-wrappers")),
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          openclawCommands.push(serialized);
          const approvalsResult = handleExecApprovalsExec(serialized);
          if (approvalsResult !== null) {
            return approvalsResult;
          }
          if (serialized.startsWith("openclaw ")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
      fetchImpl: async (url, init) => {
        fetchCalls.push(url);
        if (url.includes("/_synapse/admin/v2/users/")) {
          const encoded = url.split("/_synapse/admin/v2/users/")[1] ?? "";
          const decoded = decodeURIComponent(encoded);
          return new Response(JSON.stringify({ name: decoded }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/_matrix/client/v3/login")) {
          const body =
            typeof init?.body === "string"
              ? (JSON.parse(init.body) as { identifier?: { user?: string } })
              : {};
          const localpart = body.identifier?.user ?? "unknown";
          return new Response(
            JSON.stringify({
              user_id: `@${localpart}:matrix.example.org`,
              access_token: `${localpart}-token`,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        if (url.endsWith("/_matrix/client/v3/account/whoami")) {
          const authorization = new Headers(init?.headers).get("Authorization") ?? "";
          const token = authorization.replace(/^Bearer\s+/u, "");
          const isFreshToken = token.endsWith("-token");
          return new Response(
            JSON.stringify({
              user_id: `@${token.replace(/-token$/, "")}:matrix.example.org`,
            }),
            {
              status: isFreshToken ? 200 : 401,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        if (url.includes("/_matrix/client/v3/rooms/") && url.endsWith("/invite")) {
          return new Response("{}", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/_matrix/client/v3/rooms/") && url.endsWith("/join")) {
          return new Response("{}", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const listed = await service.listSovereignBots();
      const listedNodeOperator = listed.bots.find((bot) => bot.id === "node-operator");
      expect(listedNodeOperator).toMatchObject({
        id: "node-operator",
        defaultInstall: false,
        instantiated: false,
      });

      const instantiated = await service.instantiateSovereignBot({ id: "node-operator" });
      expect(instantiated.changed).toBe(true);
      expect(instantiated.restartRequiredServices).toEqual(["openclaw-gateway"]);
      expect(instantiated.bot.id).toBe("node-operator");
      expect(instantiated.bot.instantiated).toBe(true);
      expect(instantiated.agent.id).toBe("node-operator");
      expect(instantiated.agent.workspace).toBe(join(paths.stateDir, "node-operator", "workspace"));
      expect(instantiated.agent.matrixUserId).toBe("@node-operator:matrix.example.org");
      expect(instantiated.agent.toolInstanceIds).toEqual(["node-operator-cli"]);
      expect(instantiated.agent.model).toBe("qwen/qwen3.5-27b");
      expect(
        openclawCommands.some((command) =>
          command.startsWith("openclaw approvals allowlist add --agent node-operator "),
        ),
      ).toBe(true);
      const openclawConfig = JSON.parse(
        await readFile(join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"), "utf8"),
      ) as { agents?: { list?: Array<{ id?: string; tools?: unknown }> } };
      // allowedCommands opt the agent into exec only; process stays denied.
      expect(
        openclawConfig.agents?.list?.find((agent) => agent.id === "node-operator")?.tools,
      ).toEqual({
        allow: ["exec"],
        deny: ["process", "lobster", "browser", "web_fetch", "web_search"],
        exec: { host: "gateway", security: "allowlist", ask: "off" },
      });
      expect(
        (await stat(join(paths.stateDir, "node-operator", "workspace", ".openclaw"))).isDirectory(),
      ).toBe(true);
      const toolsDoc = await readFile(
        join(paths.stateDir, "node-operator", "workspace", "TOOLS.md"),
        "utf8",
      );
      expect(toolsDoc).toContain(
        "sovereign-node users invite <username> --ttl-minutes <minutes> --json",
      );
      expect(toolsDoc).toContain("sovereign-node users remove <username> --json");
      const agentsDoc = await readFile(
        join(paths.stateDir, "node-operator", "workspace", "AGENTS.md"),
        "utf8",
      );
      expect(agentsDoc).toContain("Operator: @operator:matrix.example.org");
      expect(gatewayRestartCalls).toBe(1);

      // Regression: an update replaces the bot CATALOG but nothing re-applied
      // the agent WORKSPACE, so the code systemd runs stayed at the previously
      // installed build. Simulate that drift and prove reconcile repairs it.
      const workspaceToolsPath = join(paths.stateDir, "node-operator", "workspace", "TOOLS.md");
      await writeFile(workspaceToolsPath, "STALE — left over from an older release\n", "utf8");

      const reconciled = await service.reconcileAgentWorkspaces();
      expect(reconciled.reconciled).toContain("node-operator");

      const repaired = await readFile(workspaceToolsPath, "utf8");
      expect(repaired).not.toContain("STALE");
      expect(repaired).toContain("sovereign-node users remove <username> --json");

      // Reconcile must NOT restart the gateway: an updater has to be able to
      // call it without side effects it did not ask for.
      expect(gatewayRestartCalls).toBe(1);

      const configRaw = await readFile(paths.configPath, "utf8");
      const config = JSON.parse(configRaw) as {
        templates?: {
          installed?: Array<{ id?: string; source?: string }>;
        };
        openclawProfile?: {
          agents?: Array<{ id?: string; botId?: string; model?: string }>;
        };
        sovereignTools?: {
          instances?: Array<{ id?: string; templateRef?: string }>;
        };
      };
      expect(
        config.templates?.installed?.some(
          (entry) => entry.id === "node-operator" && entry.source === "bot-repo",
        ),
      ).toBe(true);
      expect(
        config.openclawProfile?.agents?.some(
          (entry) => entry.id === "node-operator" && entry.botId === "node-operator",
        ),
      ).toBe(true);
      expect(
        config.openclawProfile?.agents?.find((entry) => entry.id === "node-operator")?.model,
      ).toBe("qwen/qwen3.5-27b");
      expect(config.sovereignTools?.instances).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "node-operator-cli",
            templateRef: "node-cli-ops@1.0.0",
          }),
        ]),
      );
      const toolsMd = await readFile(
        join(paths.stateDir, "node-operator", "workspace", "TOOLS.md"),
        "utf8",
      );
      expect(toolsMd).toContain("sovereign-node users invite <username> --json");
      expect(toolsMd).toContain("sovereign-node users remove <username> --json");
      expect(toolsMd).toContain("sovereign-node onboarding issue --ttl-minutes <minutes> --json");

      expect(fetchCalls.some((url) => url.includes("/_synapse/admin/v2/users/"))).toBe(true);
      expect(fetchCalls.some((url) => url.endsWith("/_matrix/client/v3/login"))).toBe(true);
      expect(fetchCalls.some((url) => url.endsWith("/invite"))).toBe(true);
      expect(fetchCalls.some((url) => url.endsWith("/join"))).toBe(true);
      expect(fetchCalls.some((url) => url.endsWith("/_matrix/client/v3/account/whoami"))).toBe(
        true,
      );
    } finally {
      if (priorOpenrouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = priorOpenrouterApiKey;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("deduplicates shared service-account Matrix bindings for managed repo bots", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    const botPackage = buildTestLoadedBotPackage({
      id: "bitcoin-skill-match",
      displayName: "Bitcoin Skill Match",
      description: "Matrix-based community matchmaker for a local Bitcoin community.",
      matrixMode: "service-account",
      helloMessage: "Hello from Bitcoin Skill Match.",
    });
    const priorOpenrouterApiKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";

    const commandCalls: string[] = [];
    let sentMessageBody = "";
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "2026.3.13",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "bitcoin-skill-match",
          workspaceDir: join(paths.stateDir, "bitcoin-skill-match", "workspace"),
          agentCommand: "openclaw agents upsert --id bitcoin-skill-match",
        }),
      },
      botCatalog: {
        listPackages: async () => [botPackage],
        getPackage: async (id) => {
          if (id !== "bitcoin-skill-match") {
            throw new Error(`unexpected bot package lookup: ${id}`);
          }
          return botPackage;
        },
        getDefaultSelectedIds: async () => [],
        findPackageByTemplateRef: async (ref) =>
          ref === botPackage.templateRef ? botPackage : null,
        getRepoDir: async () => "/tmp/sovereign-ai-bots-mock",
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: req.matrix.publicBaseUrl,
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "bitcoin-skill-match",
            userId: "@bitcoin-skill-match:matrix.example.org",
            passwordSecretRef: "file:/tmp/bitcoin-skill-match.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          commandCalls.push(serialized);

          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized === "openclaw gateway status") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "Service: systemd\nState: running",
              stderr: "",
            };
          }
          if (serialized === "openclaw agents list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "bitcoin-skill-match",
              stderr: "",
            };
          }
          if (serialized === "openclaw cron list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "",
              stderr: "",
            };
          }
          if (serialized === "openclaw plugins enable matrix") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "enabled",
              stderr: "",
            };
          }
          if (serialized.startsWith("openclaw agents ")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
      fetchImpl: async (url, init) => {
        if (url.includes("/joined_members")) {
          return new Response(JSON.stringify({ joined: {} }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/send/m.room.message/")) {
          sentMessageBody = typeof init?.body === "string" ? init.body : "";
          return new Response(JSON.stringify({ event_id: "$evt1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const req = buildInstallRequest();
      req.bots = {
        selected: ["bitcoin-skill-match"],
      };

      const started = await service.startInstall(req);
      const finished = await waitForJob(service, started.job.jobId);
      expect(finished.job.state).toBe("succeeded");

      const openclawConfigRaw = await readFile(
        join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
        "utf8",
      );
      const openclawConfig = JSON.parse(openclawConfigRaw) as {
        channels?: {
          matrix?: {
            accounts?: Record<string, { userId?: string }>;
          };
        };
      };
      expect(Object.keys(openclawConfig.channels?.matrix?.accounts ?? {}).sort()).toEqual([
        "default",
      ]);
      expect(openclawConfig.channels?.matrix?.accounts?.default?.userId).toBe(
        "@bitcoin-skill-match:matrix.example.org",
      );
      expect(commandCalls).toContain(
        "openclaw agents bind --agent bitcoin-skill-match --bind matrix",
      );
      expect(commandCalls).not.toContain(
        "openclaw agents bind --agent bitcoin-skill-match --bind matrix:bitcoin-skill-match",
      );
      expect(commandCalls).not.toContain(
        "openclaw agents bind --agent bitcoin-skill-match --bind matrix:default",
      );
      expect(
        (
          await stat(join(paths.stateDir, "bitcoin-skill-match", "workspace", ".openclaw"))
        ).isDirectory(),
      ).toBe(true);
      const freshSessionsDir = join(
        paths.openclawServiceHome,
        ".openclaw",
        ".openclaw",
        "agents",
        "bitcoin-skill-match",
        "sessions",
      );
      expect((await stat(freshSessionsDir)).isDirectory()).toBe(true);
      const freshSessionsEntries = await readdir(dirname(freshSessionsDir));
      expect(freshSessionsEntries).toContain("sessions");
      expect(freshSessionsEntries.some((e) => e.startsWith("sessions.reset."))).toBe(false);
      expect(sentMessageBody).toContain("Hello from Bitcoin Skill Match");
    } finally {
      if (priorOpenrouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = priorOpenrouterApiKey;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("uses a dedicated repo bot as the primary Matrix account and narrows room auto-replies per bot", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    const priorOpenrouterApiKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";

    let bootstrapBotLocalpart = "";
    const commandCalls: string[] = [];
    const sentBodies: string[] = [];
    const joinedMemberAuthorizations: string[] = [];
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "2026.3.13",
        }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async (input) => ({
          agentId: input.agentId,
          workspaceDir: input.workspaceDir,
          agentCommand: `openclaw agents upsert --id ${input.agentId}`,
          ...(input.cron === undefined ? {} : { cronJobId: input.cron.id }),
          ...(input.cron === undefined
            ? {}
            : { cronCommand: `openclaw cron add --name ${input.cron.id}` }),
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: req.matrix.publicBaseUrl,
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async (_req, _provision, options) => {
          bootstrapBotLocalpart = options?.botLocalpart ?? "service-bot";
          return {
            operator: {
              localpart: "operator",
              userId: "@operator:matrix.example.org",
              passwordSecretRef: "file:/tmp/operator.password",
              accessToken: "operator-token",
            },
            bot: {
              localpart: bootstrapBotLocalpart,
              userId: `@${bootstrapBotLocalpart}:matrix.example.org`,
              passwordSecretRef: `file:/tmp/${bootstrapBotLocalpart}.password`,
              accessToken: `${bootstrapBotLocalpart}-bootstrap-token`,
            },
          };
        },
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({
          ok: true,
          homeserverUrl: req.publicBaseUrl,
          checks: [],
        }),
      },
      execPinning: createTestExecPinning(join(tempRoot, "exec-wrappers")),
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          commandCalls.push(serialized);
          const approvalsResult = handleExecApprovalsExec(serialized);
          if (approvalsResult !== null) {
            return approvalsResult;
          }

          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          if (serialized === "openclaw gateway status") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "Service: systemd\nState: running",
              stderr: "",
            };
          }
          if (serialized === "openclaw agents list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "bitcoin-skill-match\nnode-operator",
              stderr: "",
            };
          }
          if (serialized === "openclaw cron list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "",
              stderr: "",
            };
          }
          if (serialized.startsWith("openclaw ")) {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
      fetchImpl: async (url, init) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url, init);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        if (url.includes("/joined_members")) {
          const authorization = new Headers(init?.headers).get("Authorization") ?? "";
          joinedMemberAuthorizations.push(authorization);
          return new Response(JSON.stringify({ joined: {} }), {
            status: authorization === "Bearer bitcoin-skill-match-token" ? 200 : 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/send/m.room.message/")) {
          sentBodies.push(typeof init?.body === "string" ? init.body : "");
          return new Response(JSON.stringify({ event_id: "$evt1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const req = buildInstallRequest();
      req.bots = {
        selected: ["bitcoin-skill-match", "node-operator"],
      };
      const nodeOperatorSessionsDir = join(
        paths.openclawServiceHome,
        ".openclaw",
        ".openclaw",
        "agents",
        "node-operator",
        "sessions",
      );
      await mkdir(nodeOperatorSessionsDir, { recursive: true });
      await writeFile(
        join(nodeOperatorSessionsDir, "legacy-session.jsonl"),
        '{"legacy":true}\n',
        "utf8",
      );

      const started = await service.startInstall(req);
      const finished = await waitForJob(service, started.job.jobId);
      expect(finished.job.state).toBe("succeeded");
      expect(bootstrapBotLocalpart).toBe("bitcoin-skill-match");

      const configRaw = await readFile(paths.configPath, "utf8");
      expect(configRaw).not.toContain("@service-bot:");
      const config = JSON.parse(configRaw) as {
        matrix?: {
          bot?: {
            localpart?: string;
            userId?: string;
            passwordSecretRef?: string;
            accessTokenSecretRef?: string;
          };
        };
      };
      expect(config.matrix?.bot?.localpart).toBe("bitcoin-skill-match");
      expect(config.matrix?.bot?.userId).toBe("@bitcoin-skill-match:matrix.example.org");
      expect(config.matrix?.bot?.passwordSecretRef).toBe(
        `file:${join(paths.secretsDir, "matrix-agent-bitcoin-skill-match-password")}`,
      );
      expect(config.matrix?.bot?.accessTokenSecretRef).toBe(
        `file:${managedAgentAccessTokenPath(paths, "bitcoin-skill-match")}`,
      );
      expect(commandCalls).toContain(
        "openclaw agents bind --agent bitcoin-skill-match --bind matrix:bitcoin-skill-match",
      );
      expect(commandCalls).toContain(
        "openclaw agents bind --agent bitcoin-skill-match --bind matrix",
      );
      expect(commandCalls).toContain(
        "openclaw agents bind --agent node-operator --bind matrix:node-operator",
      );
      expect(commandCalls).not.toContain(
        "openclaw agents bind --agent node-operator --bind matrix",
      );
      expect(joinedMemberAuthorizations).toContain("Bearer bitcoin-skill-match-token");
      expect(joinedMemberAuthorizations).not.toContain(
        "Bearer bitcoin-skill-match-bootstrap-token",
      );

      const openclawConfigRaw = await readFile(
        join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
        "utf8",
      );
      expect(openclawConfigRaw).not.toContain("@service-bot:");
      const openclawConfig = JSON.parse(openclawConfigRaw) as {
        agents?: {
          list?: Array<{ id?: string; default?: boolean }>;
        };
        bindings?: Array<{
          agentId?: string;
          match?: {
            channel?: string;
            accountId?: string;
          };
        }>;
        channels?: {
          matrix?: {
            threadReplies?: string;
            userId?: string;
            defaultAccount?: string;
            accounts?: Record<
              string,
              {
                userId?: string;
                groupPolicy?: string;
                groupAllowFrom?: string[];
                dm?: { enabled?: boolean; policy?: string; allowFrom?: string[] };
                groups?: Record<string, { autoReply?: boolean; requireMention?: boolean }>;
              }
            >;
          };
        };
      };
      expect(openclawConfig.channels?.matrix?.userId).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.threadReplies).toBe("always");
      expect(openclawConfig.channels?.matrix?.defaultAccount).toBe("bitcoin-skill-match");
      expect(openclawConfig.bindings).toEqual([
        {
          agentId: "bitcoin-skill-match",
          match: {
            channel: "matrix",
            accountId: "bitcoin-skill-match",
          },
        },
        {
          agentId: "bitcoin-skill-match",
          match: {
            channel: "matrix",
          },
        },
        {
          agentId: "node-operator",
          match: {
            channel: "matrix",
            accountId: "node-operator",
          },
        },
      ]);
      expect(openclawConfig.agents?.list).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "node-operator",
            default: true,
          }),
        ]),
      );
      expect(
        openclawConfig.agents?.list?.find((entry) => entry.id === "bitcoin-skill-match")?.default,
      ).not.toBe(true);
      expect(Object.keys(openclawConfig.channels?.matrix?.accounts ?? {}).sort()).toEqual([
        "bitcoin-skill-match",
        "node-operator",
      ]);
      expect(openclawConfig.channels?.matrix?.accounts?.["bitcoin-skill-match"]).toEqual(
        expect.objectContaining({
          userId: "@bitcoin-skill-match:matrix.example.org",
          dm: {
            enabled: true,
            policy: "allowlist",
            allowFrom: ["@operator:matrix.example.org"],
          },
          groupPolicy: "allowlist",
          groupAllowFrom: ["@operator:matrix.example.org"],
        }),
      );
      expect(
        openclawConfig.channels?.matrix?.accounts?.["bitcoin-skill-match"]?.groups?.[
          "!alerts:matrix.example.org"
        ],
      ).toEqual(
        expect.objectContaining({
          autoReply: true,
          requireMention: false,
        }),
      );
      expect(
        openclawConfig.channels?.matrix?.accounts?.["bitcoin-skill-match"]?.groups?.["*"],
      ).toEqual(
        expect.objectContaining({
          autoReply: true,
          requireMention: false,
        }),
      );
      expect(openclawConfig.channels?.matrix?.accounts?.["node-operator"]).toEqual(
        expect.objectContaining({
          userId: "@node-operator:matrix.example.org",
          dm: {
            enabled: true,
            policy: "allowlist",
            allowFrom: ["@operator:matrix.example.org"],
          },
          groupPolicy: "allowlist",
          groupAllowFrom: ["@operator:matrix.example.org"],
        }),
      );
      expect(
        openclawConfig.channels?.matrix?.accounts?.["node-operator"]?.groups?.[
          "!alerts:matrix.example.org"
        ],
      ).toEqual(
        expect.objectContaining({
          autoReply: false,
          requireMention: true,
        }),
      );
      expect(openclawConfig.channels?.matrix?.accounts?.["node-operator"]?.groups?.["*"]).toEqual(
        expect.objectContaining({
          autoReply: false,
          requireMention: true,
        }),
      );
      expect((await stat(nodeOperatorSessionsDir)).isDirectory()).toBe(true);
      const nodeOperatorSessionsEntries = await readdir(dirname(nodeOperatorSessionsDir));
      expect(nodeOperatorSessionsEntries).toContain("sessions");
      const archivedNodeOperatorSessionsEntry = nodeOperatorSessionsEntries.find((entry) =>
        entry.startsWith("sessions.reset."),
      );
      expect(archivedNodeOperatorSessionsEntry).toBeDefined();
      expect(
        (
          await stat(
            join(dirname(nodeOperatorSessionsDir), archivedNodeOperatorSessionsEntry ?? "missing"),
          )
        ).isDirectory(),
      ).toBe(true);
      expect(
        await readFile(
          join(
            dirname(nodeOperatorSessionsDir),
            archivedNodeOperatorSessionsEntry ?? "missing",
            "legacy-session.jsonl",
          ),
          "utf8",
        ),
      ).toContain('"legacy":true');
      const bsmSessionsDir = join(
        paths.openclawServiceHome,
        ".openclaw",
        ".openclaw",
        "agents",
        "bitcoin-skill-match",
        "sessions",
      );
      expect((await stat(bsmSessionsDir)).isDirectory()).toBe(true);
      const bsmSessionsEntries = await readdir(dirname(bsmSessionsDir));
      expect(bsmSessionsEntries).toContain("sessions");
      expect(bsmSessionsEntries.some((e) => e.startsWith("sessions.reset."))).toBe(false);
      expect(sentBodies.some((body) => body.includes("Hello from Bitcoin Skill Match"))).toBe(true);
      expect(sentBodies.some((body) => body.includes("Hello from Node Operator"))).toBe(true);
    } finally {
      if (priorOpenrouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = priorOpenrouterApiKey;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reports doctor failures when gateway health and registration checks fail", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: false,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }) => {
          const serialized = [command, ...(args ?? [])].join(" ");
          if (serialized === "openclaw gateway status") {
            return {
              command: serialized,
              exitCode: 3,
              stdout: "inactive",
              stderr: "",
            };
          }
          if (serialized === "openclaw health") {
            return {
              command: serialized,
              exitCode: 1,
              stdout: "",
              stderr: "health check failed",
            };
          }
          if (serialized === "openclaw agents list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "other-agent",
              stderr: "",
            };
          }
          if (serialized === "openclaw cron list") {
            return {
              command: serialized,
              exitCode: 0,
              stdout: "other-cron",
              stderr: "",
            };
          }
          return {
            command: serialized,
            exitCode: 1,
            stdout: "",
            stderr: "unexpected command",
          };
        },
      },
      fetchImpl: async () => new Response("not found", { status: 404 }),
    });

    try {
      const report = await service.getDoctorReport();
      expect(report.overall).toBe("fail");
      expect(report.checks.find((entry) => entry.id === "gateway-service-health")?.status).toBe(
        "fail",
      );
      expect(report.checks.find((entry) => entry.id === "managed-bot-registration")?.status).toBe(
        "fail",
      );
      expect(
        report.suggestedCommands.some((entry) => entry.includes("openclaw gateway restart")),
      ).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("treats running gateway with failed health probe as warn, not fail", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }) => {
          const serialized = [command, ...(args ?? [])].join(" ");
          if (serialized.startsWith("systemctl is-active")) {
            return { command: serialized, exitCode: 0, stdout: "active\n", stderr: "" };
          }
          if (serialized === "openclaw gateway status") {
            return { command: serialized, exitCode: 0, stdout: "running", stderr: "" };
          }
          if (serialized === "openclaw health") {
            return { command: serialized, exitCode: 1, stdout: "", stderr: "" };
          }
          if (serialized.startsWith("openclaw agents list")) {
            return { command: serialized, exitCode: 0, stdout: "mail-sentinel", stderr: "" };
          }
          if (serialized.startsWith("openclaw cron list")) {
            return { command: serialized, exitCode: 0, stdout: "mail-sentinel-poll", stderr: "" };
          }
          return { command: serialized, exitCode: 0, stdout: "", stderr: "" };
        },
      },
      fetchImpl: async () => new Response(JSON.stringify({ joined: {} }), { status: 200 }),
    });

    try {
      const report = await service.getDoctorReport();
      expect(report.checks.find((entry) => entry.id === "gateway-service-health")?.status).toBe(
        "warn",
      );
      expect(report.overall).not.toBe("fail");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("applies the bot sender allowlist when federation is enabled", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "var", "backups"),
    };
    await writeDedicatedBotRuntimeArtifacts(paths);

    // Set federationEnabled: true in the runtime config
    const raw = await readFile(paths.configPath, "utf8");
    const parsed = JSON.parse(raw) as { matrix?: { federationEnabled?: boolean } };
    parsed.matrix = { ...parsed.matrix, federationEnabled: true };
    await writeFile(paths.configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");

    const seededGatewayAuth = {
      mode: "token",
      token: "existing-gateway-token",
    } as const;
    await writeFile(
      join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
      `${JSON.stringify(
        {
          meta: {
            lastTouchedVersion: "2026.3.13",
          },
          gateway: {
            bind: "loopback",
            auth: seededGatewayAuth,
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const priorOpenrouterApiKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      fetchImpl: async (input, init) => {
        const url = String(input);
        return (
          buildManagedAgentMatrixProvisionResponse(url, init) ??
          new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } })
        );
      },
    });

    try {
      // Trigger an invite which regenerates the OpenClaw config with the current federationEnabled=true
      const issued = await service.inviteMatrixUser({ username: "satoshi" });
      expect(issued.username).toBe("@satoshi:matrix.example.org");

      const openclawConfigRaw = await readFile(
        join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
        "utf8",
      );
      const openclawConfig = JSON.parse(openclawConfigRaw) as {
        meta?: {
          lastTouchedVersion?: string;
        };
        gateway?: {
          auth?: {
            mode?: string;
            token?: string;
          };
        };
        channels?: {
          matrix?: {
            dm?: { policy?: string; allowFrom?: string[] };
            groupPolicy?: string;
            groupAllowFrom?: string[];
            groups?: Record<
              string,
              {
                users?: string[];
                autoReply?: boolean;
                requireMention?: boolean;
              }
            >;
            accounts?: Record<
              string,
              {
                dm?: { enabled?: boolean; policy?: string; allowFrom?: string[] };
                groupPolicy?: string;
                groupAllowFrom?: string[];
                groups?: Record<
                  string,
                  {
                    users?: string[];
                    autoReply?: boolean;
                    requireMention?: boolean;
                  }
                >;
              }
            >;
          };
        };
      };

      expect(openclawConfig.meta?.lastTouchedVersion).toBe("2026.3.13");
      expect(openclawConfig.gateway?.auth).toEqual(seededGatewayAuth);
      // Top-level dm/groupPolicy/groups absent — federation policy is now
      // expressed per-account inside accounts.<id>.{...}.
      expect(openclawConfig.channels?.matrix?.dm).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.groupPolicy).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.groupAllowFrom).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.groups).toBeUndefined();

      const participants = ["@operator:matrix.example.org", "@satoshi:matrix.example.org"];
      const btcAccount = openclawConfig.channels?.matrix?.accounts?.["bitcoin-skill-match"];
      expect(btcAccount?.dm?.enabled).toBe(true);
      expect(btcAccount?.dm?.policy).toBe("allowlist");
      expect(btcAccount?.dm?.allowFrom).toEqual(participants);
      expect(btcAccount?.groupPolicy).toBe("allowlist");
      expect(btcAccount?.groupAllowFrom).toEqual(participants);
      expect(btcAccount?.groups?.["!alerts:matrix.example.org"]?.users).toEqual(participants);
      expect(btcAccount?.groups?.["!alerts:matrix.example.org"]?.autoReply).toBe(true);
      expect(btcAccount?.groups?.["!alerts:matrix.example.org"]?.requireMention).toBe(false);

      const opAccount = openclawConfig.channels?.matrix?.accounts?.["node-operator"];
      expect(opAccount?.dm?.enabled).toBe(true);
      expect(opAccount?.dm?.policy).toBe("allowlist");
      expect(opAccount?.dm?.allowFrom).toEqual(participants);
      expect(opAccount?.groupPolicy).toBe("allowlist");
      expect(opAccount?.groupAllowFrom).toEqual(participants);
      expect(opAccount?.groups?.["!alerts:matrix.example.org"]?.autoReply).toBe(false);
      expect(opAccount?.groups?.["!alerts:matrix.example.org"]?.requireMention).toBe(true);
    } finally {
      if (priorOpenrouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = priorOpenrouterApiKey;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reconfigures matrix federation from disabled to enabled", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "var", "backups"),
    };
    await writeDedicatedBotRuntimeArtifacts(paths);

    // Write a matching install request so updateInstallRequestFederation can update it
    const installRequestPath = join(dirname(paths.configPath), "install-request.json");
    await writeFile(
      installRequestPath,
      JSON.stringify({
        mode: "bundled_matrix",
        openrouter: { model: "qwen/qwen-2.5-7b-instruct", secretRef: "env:OPENROUTER_API_KEY" },
        matrix: {
          homeserverDomain: "matrix.example.org",
          publicBaseUrl: "https://matrix.example.org",
          federationEnabled: false,
        },
        operator: { username: "operator" },
      }),
      "utf8",
    );

    const priorOpenrouterApiKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    let gatewayRestartCalls = 0;

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {
          gatewayRestartCalls += 1;
        },
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      fetchImpl: async () =>
        new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } }),
    });

    try {
      const result = await service.reconfigureMatrix({
        matrix: { federationEnabled: true },
      });
      expect(result.changed).toContain("matrix.federationEnabled");
      expect(gatewayRestartCalls).toBe(1);

      // Runtime config should reflect the change
      const configRaw = await readFile(paths.configPath, "utf8");
      const config = JSON.parse(configRaw) as { matrix?: { federationEnabled?: boolean } };
      expect(config.matrix?.federationEnabled).toBe(true);

      const openclawRaw = await readFile(
        join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"),
        "utf8",
      );
      type AccountShape = {
        dm?: { policy?: string; allowFrom?: string[] };
        groupPolicy?: string;
        groupAllowFrom?: string[];
        groups?: Record<string, { autoReply?: boolean; requireMention?: boolean }>;
      };
      const openclawConfig = JSON.parse(openclawRaw) as {
        channels?: {
          matrix?: {
            dm?: { policy?: string; allowFrom?: string[] };
            groupPolicy?: string;
            groups?: Record<string, { autoReply?: boolean; requireMention?: boolean }>;
            accounts?: Record<string, AccountShape>;
          };
        };
      };
      // Federation policy is per-account under modern OpenClaw shape.
      // Top-level fields are intentionally absent.
      expect(openclawConfig.channels?.matrix?.dm).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.groupPolicy).toBeUndefined();
      expect(openclawConfig.channels?.matrix?.groups).toBeUndefined();
      const accounts = openclawConfig.channels?.matrix?.accounts ?? {};
      const accountIds = Object.keys(accounts);
      expect(accountIds.length).toBeGreaterThan(0);
      for (const id of accountIds) {
        const a = accounts[id];
        expect(a?.dm?.policy).toBe("allowlist");
        expect(a?.dm?.allowFrom).toEqual(["@operator:matrix.example.org"]);
        expect(a?.groupPolicy).toBe("allowlist");
        expect(a?.groupAllowFrom).toEqual(["@operator:matrix.example.org"]);
        expect(a?.groups?.["!alerts:matrix.example.org"]).toBeDefined();
      }
    } finally {
      if (priorOpenrouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = priorOpenrouterApiKey;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("enables federation in relay mode", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "var", "backups"),
    };
    await writeDedicatedBotRuntimeArtifacts(paths);

    // Set access mode to relay
    const raw = await readFile(paths.configPath, "utf8");
    const parsed = JSON.parse(raw) as { matrix?: { accessMode?: string } };
    parsed.matrix = { ...parsed.matrix, accessMode: "relay" };
    await writeFile(paths.configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");

    const priorOpenrouterApiKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    let federationUpdateArgs: Record<string, unknown> | null = null;

    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          cronJobId: "mail-sentinel-poll",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
          cronCommand: "openclaw cron add",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        updateFederationConfig: async (params) => {
          federationUpdateArgs = params as Record<string, unknown>;
          return undefined;
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      fetchImpl: async () =>
        new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } }),
    });

    try {
      const result = await service.reconfigureMatrix({
        matrix: { federationEnabled: true },
      });

      expect(result.changed).toContain("matrix.federationEnabled");
      expect(federationUpdateArgs).toMatchObject({
        federationEnabled: true,
        accessMode: "relay",
        homeserverDomain: "matrix.example.org",
        publicBaseUrl: "https://matrix.example.org",
      });

      const configRaw = await readFile(paths.configPath, "utf8");
      const config = JSON.parse(configRaw) as { matrix?: { federationEnabled?: boolean } };
      expect(config.matrix?.federationEnabled).toBe(true);
      expect(result.restartRequiredServices).toEqual(["openclaw-gateway", "synapse"]);
      expect(result.gateway?.ready).toBe(true);

      // Asking for the value already in place restarts nothing.
      const unchanged = await service.reconfigureMatrix({ matrix: { federationEnabled: true } });
      expect(unchanged.restartRequiredServices).toEqual([]);
      expect(unchanged).not.toHaveProperty("gateway");
      expect(unchanged.validation.map((entry) => entry.id)).not.toContain(
        "openclaw-gateway-restart",
      );
    } finally {
      if (priorOpenrouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = priorOpenrouterApiKey;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("writes compiled systemd units to disk when content differs", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const systemdDir = join(tempRoot, "etc", "systemd", "system");
    await mkdir(systemdDir, { recursive: true });

    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);

    const serviceContent =
      "[Unit]\nDescription=Sovereign Mail Sentinel Scan\n\n[Service]\nType=oneshot\nUser=sovereign-ai-node\n\n[Install]\n";
    const timerContent =
      "[Unit]\nDescription=Sovereign Mail Sentinel Scan Timer\n\n[Timer]\nOnUnitActiveSec=30min\n\n[Install]\nWantedBy=timers.target\n";

    const raw = await readFile(paths.configPath, "utf8");
    const parsed = JSON.parse(raw) as {
      hostResources?: {
        planPath?: string;
        resources?: Array<Record<string, unknown>>;
        botStatus?: Array<Record<string, unknown>>;
      };
    };
    parsed.hostResources = {
      planPath: join(dirname(paths.configPath), "host-resources.json"),
      resources: [
        {
          id: "scan-service",
          botId: "mail-sentinel",
          kind: "systemdService",
          name: "sovereign-mail-sentinel-scan.service",
          content: serviceContent,
          desiredState: { enabled: false, active: false },
          checks: [],
        },
        {
          id: "scan-timer",
          botId: "mail-sentinel",
          kind: "systemdTimer",
          name: "sovereign-mail-sentinel-scan.timer",
          content: timerContent,
          desiredState: { enabled: true, active: true },
          checks: [],
        },
      ],
      botStatus: [],
    };
    await writeFile(paths.configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");

    // Write an outdated unit to verify it gets overwritten
    await writeFile(
      join(systemdDir, "sovereign-mail-sentinel-scan.service"),
      "[Unit]\nDescription=Old\n\n[Service]\nType=oneshot\nUser=sovereign-node\n\n[Install]\n",
      "utf8",
    );

    const execCommands: string[] = [];
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }) => {
          const serialized = [command, ...(args ?? [])].join(" ");
          execCommands.push(serialized);
          return { command: serialized, exitCode: 0, stdout: "", stderr: "" };
        },
      },
      fetchImpl: async () =>
        new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    });

    const getuidMock =
      typeof process.getuid === "function"
        ? vi
            .spyOn(process as typeof process & { getuid: () => number }, "getuid")
            .mockImplementation(() => 0)
        : null;
    process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR = systemdDir;
    try {
      const configRaw = await readFile(paths.configPath, "utf8");
      const runtimeConfig = JSON.parse(configRaw) as RuntimeConfig;
      runtimeConfig.hostResources = parsed.hostResources as NonNullable<
        RuntimeConfig["hostResources"]
      >;
      await (
        service as unknown as {
          applyCompiledSystemdResources(config: RuntimeConfig): Promise<void>;
        }
      ).applyCompiledSystemdResources(runtimeConfig);

      // Verify the service unit was overwritten with new content
      const writtenService = await readFile(
        join(systemdDir, "sovereign-mail-sentinel-scan.service"),
        "utf8",
      );
      expect(writtenService).toBe(serviceContent);

      // Verify the timer unit was created
      const writtenTimer = await readFile(
        join(systemdDir, "sovereign-mail-sentinel-scan.timer"),
        "utf8",
      );
      expect(writtenTimer).toBe(timerContent);

      // Verify systemctl daemon-reload was called
      expect(execCommands).toContain("systemctl daemon-reload");

      // Verify enable and restart were called for the timer (desiredState.enabled + active)
      expect(execCommands).toContain("systemctl enable sovereign-mail-sentinel-scan.timer");
      expect(execCommands).toContain("systemctl restart sovereign-mail-sentinel-scan.timer");

      // The service has desiredState enabled=false, active=false, so no enable/restart
      expect(execCommands).not.toContain("systemctl enable sovereign-mail-sentinel-scan.service");
      expect(execCommands).not.toContain("systemctl restart sovereign-mail-sentinel-scan.service");
    } finally {
      getuidMock?.mockRestore();
      delete process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("skips writing systemd units when content is unchanged", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-installer-test-"));
    const systemdDir = join(tempRoot, "etc", "systemd", "system");
    await mkdir(systemdDir, { recursive: true });

    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);

    const serviceContent =
      "[Unit]\nDescription=Sovereign Mail Sentinel Scan\n\n[Service]\nType=oneshot\nUser=sovereign-ai-node\n\n[Install]\n";

    const raw = await readFile(paths.configPath, "utf8");
    const parsed = JSON.parse(raw) as {
      hostResources?: {
        planPath?: string;
        resources?: Array<Record<string, unknown>>;
        botStatus?: Array<Record<string, unknown>>;
      };
    };
    parsed.hostResources = {
      planPath: join(dirname(paths.configPath), "host-resources.json"),
      resources: [
        {
          id: "scan-service",
          botId: "mail-sentinel",
          kind: "systemdService",
          name: "sovereign-mail-sentinel-scan.service",
          content: serviceContent,
          desiredState: { enabled: false, active: false },
          checks: [],
        },
      ],
      botStatus: [],
    };
    await writeFile(paths.configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");

    // Write the exact same content so nothing should change
    await writeFile(
      join(systemdDir, "sovereign-mail-sentinel-scan.service"),
      serviceContent,
      "utf8",
    );

    const execCommands: string[] = [];
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
        }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => ({
          agentId: "mail-sentinel",
          workspaceDir: join(paths.stateDir, "mail-sentinel", "workspace"),
          agentCommand: "openclaw agents upsert",
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: {
        run: async ({ command, args }) => {
          const serialized = [command, ...(args ?? [])].join(" ");
          execCommands.push(serialized);
          return { command: serialized, exitCode: 0, stdout: "", stderr: "" };
        },
      },
      fetchImpl: async () =>
        new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    });

    const getuidMock2 =
      typeof process.getuid === "function"
        ? vi
            .spyOn(process as typeof process & { getuid: () => number }, "getuid")
            .mockImplementation(() => 0)
        : null;
    process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR = systemdDir;
    try {
      const configRaw = await readFile(paths.configPath, "utf8");
      const runtimeConfig = JSON.parse(configRaw) as RuntimeConfig;
      runtimeConfig.hostResources = parsed.hostResources as NonNullable<
        RuntimeConfig["hostResources"]
      >;
      await (
        service as unknown as {
          applyCompiledSystemdResources(config: RuntimeConfig): Promise<void>;
        }
      ).applyCompiledSystemdResources(runtimeConfig);

      // Content is identical, so no daemon-reload should be called
      expect(execCommands).not.toContain("systemctl daemon-reload");
    } finally {
      getuidMock2?.mockRestore();
      delete process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("ensureRelayTunnelService", () => {
  const buildPaths = (tempRoot: string): SovereignPaths => ({
    configPath: join(tempRoot, "etc", "sovereign-node.json5"),
    secretsDir: join(tempRoot, "etc", "secrets"),
    stateDir: join(tempRoot, "var", "lib"),
    logsDir: join(tempRoot, "var", "log"),
    installJobsDir: join(tempRoot, "install-jobs"),
    openclawServiceHome: join(tempRoot, "openclaw-home"),
    provenancePath: join(tempRoot, "install-provenance.json"),
    backupsDir: join(tempRoot, "backups"),
  });

  const unusedDeps = {
    openclawBootstrapper: {
      refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
      detectInstalled: async () => null,
      ensureInstalled: async () => ({
        binaryPath: "/usr/local/bin/openclaw",
        version: "test",
        installMethod: "install_sh" as const,
      }),
    },
    openclawGatewayServiceManager: {
      install: async () => {},
      start: async () => {},
      restart: async () => {},
    },
    preflightChecker: {
      run: async () => ({
        mode: "bundled_matrix" as const,
        overall: "pass" as const,
        checks: [],
        recommendedActions: [],
      }),
    },
    imapTester: {
      test: async () => {
        throw new Error("not used");
      },
    },
    matrixProvisioner: {
      provision: async () => {
        throw new Error("not used");
      },
      bootstrapAccounts: async () => {
        throw new Error("not used");
      },
      bootstrapRoom: async () => {
        throw new Error("not used");
      },
      test: async () => {
        throw new Error("not used");
      },
    },
  };

  const buildService = (
    paths: SovereignPaths,
    execRunner: { run: (input: ExecInput) => Promise<ExecResult> },
  ): RealInstallerService =>
    new RealInstallerService(createLogger(), paths, {
      ...unusedDeps,
      execRunner,
    } as ConstructorParameters<typeof RealInstallerService>[2]);

  const buildRelayRuntimeConfig = (paths: SovereignPaths): RuntimeConfig =>
    ({
      relay: {
        enabled: true,
        controlUrl: "https://relay.sovereign-ai-node.com",
        hostname: "node.sovereign-ai-node.com",
        publicBaseUrl: "https://node.sovereign-ai-node.com",
        connected: false,
        serviceName: "sovereign-matrix-relay-tunnel.service",
        configPath: join(paths.stateDir, "relay", "frpc.toml"),
        tunnel: {
          serverAddr: "relay.sovereign-ai-node.com",
          serverPort: 7000,
          tokenSecretRef: "file:/tmp/relay-token",
          proxyName: "relay-node",
          type: "http",
          localIp: "127.0.0.1",
          localPort: 18080,
        },
      },
    }) as unknown as RuntimeConfig;

  const stubSecret = (service: RealInstallerService, token: string): void => {
    (service as unknown as { resolveSecretRef(ref: string): Promise<string> }).resolveSecretRef =
      async () => token;
  };

  const invoke = (service: RealInstallerService, config: RuntimeConfig): Promise<boolean> =>
    (
      service as unknown as {
        ensureRelayTunnelService(config: RuntimeConfig): Promise<boolean>;
      }
    ).ensureRelayTunnelService(config);

  it("writes the frpc config and unit then enables the service (happy path)", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-tunnel-test-"));
    const systemdDir = join(tempRoot, "systemd");
    await mkdir(systemdDir, { recursive: true });
    process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR = systemdDir;
    const execCommands: string[] = [];
    const service = buildService(buildPaths(tempRoot), {
      run: async ({ command, args }) => {
        const serialized = [command, ...(args ?? [])].join(" ");
        execCommands.push(serialized);
        return { command: serialized, exitCode: 0, stdout: "active", stderr: "" };
      },
    });
    stubSecret(service, "secret-token");
    const paths = buildPaths(tempRoot);
    try {
      const result = await invoke(service, buildRelayRuntimeConfig(paths));
      expect(result).toBe(true);
      const unit = await readFile(
        join(systemdDir, "sovereign-matrix-relay-tunnel.service"),
        "utf8",
      );
      expect(unit).toContain("Sovereign Matrix Relay Tunnel");
      const config = await readFile(join(paths.stateDir, "relay", "frpc.toml"), "utf8");
      expect(config).toContain('token = "secret-token"');
      expect(execCommands).toEqual([
        "systemctl daemon-reload",
        "systemctl enable --now sovereign-matrix-relay-tunnel.service",
        "systemctl restart sovereign-matrix-relay-tunnel.service",
        "systemctl is-active sovereign-matrix-relay-tunnel.service",
      ]);
    } finally {
      delete process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("returns false when relay is not enabled", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-tunnel-test-"));
    const service = buildService(buildPaths(tempRoot), {
      run: async ({ command, args }) => ({
        command: [command, ...(args ?? [])].join(" "),
        exitCode: 0,
        stdout: "",
        stderr: "",
      }),
    });
    try {
      const result = await invoke(service, {
        relay: { enabled: false },
      } as unknown as RuntimeConfig);
      expect(result).toBe(false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

  // Reproduces the real Pi failure: the unprivileged runtime API service cannot
  // write to /etc/systemd/system, so writeFile throws EACCES and the helper must
  // fall back to the unit helper. Driven by a real read-only target dir — reliable
  // for any non-root uid (local dev and the non-root CI runner). Skipped under
  // root, where the kernel bypasses the directory permission bits.
  it.skipIf(isRoot)("falls back to the unit install helper on EACCES", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-tunnel-test-"));
    const systemdDir = join(tempRoot, "systemd");
    await mkdir(systemdDir, { recursive: true });
    process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR = systemdDir;
    const teeInputs: string[] = [];
    const teeTargets: Array<string | undefined> = [];
    const execCommands: string[] = [];
    const service = buildService(buildPaths(tempRoot), {
      run: async (input) => {
        const serialized = [input.command, ...(input.args ?? [])].join(" ");
        execCommands.push(serialized);
        if (input.command === "sudo" && input.args?.[1] === SYSTEMD_UNIT_HELPER_PATH) {
          teeInputs.push(String(input.options?.input ?? ""));
          teeTargets.push(input.args?.[2]);
          return { command: serialized, exitCode: 0, stdout: "", stderr: "" };
        }
        return { command: serialized, exitCode: 0, stdout: "active", stderr: "" };
      },
    });
    stubSecret(service, "secret-token");
    // Drop write permission so the direct writeFile throws EACCES.
    await chmod(systemdDir, 0o500);
    try {
      const result = await invoke(service, buildRelayRuntimeConfig(buildPaths(tempRoot)));
      expect(result).toBe(true);
      expect(teeInputs.length).toBe(1);
      expect(teeInputs[0]).toContain("Sovereign Matrix Relay Tunnel");
      expect(teeTargets[0]).toBe("sovereign-matrix-relay-tunnel.service");
      expect(execCommands.some((c) => c.startsWith("sudo -n tee"))).toBe(false);
    } finally {
      await chmod(systemdDir, 0o700);
      delete process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(isRoot)(
    "returns false when the unit write fails with EACCES and no exec runner",
    async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), "relay-tunnel-test-"));
      const systemdDir = join(tempRoot, "systemd");
      await mkdir(systemdDir, { recursive: true });
      process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR = systemdDir;
      // No execRunner -> the helper cannot fall back to sudo tee, so the EACCES
      // propagates and ensureRelayTunnelService returns false.
      const service = new RealInstallerService(createLogger(), buildPaths(tempRoot), {
        ...unusedDeps,
      } as ConstructorParameters<typeof RealInstallerService>[2]);
      stubSecret(service, "secret-token");
      await chmod(systemdDir, 0o500);
      try {
        const result = await invoke(service, buildRelayRuntimeConfig(buildPaths(tempRoot)));
        expect(result).toBe(false);
      } finally {
        await chmod(systemdDir, 0o700);
        delete process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR;
        await rm(tempRoot, { recursive: true, force: true });
      }
    },
  );

  it("retries via `sudo -n systemctl` on polkit interactive-auth failure", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-tunnel-test-"));
    const systemdDir = join(tempRoot, "systemd");
    await mkdir(systemdDir, { recursive: true });
    process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR = systemdDir;
    const execCommands: string[] = [];
    const service = buildService(buildPaths(tempRoot), {
      run: async ({ command, args }) => {
        const serialized = [command, ...(args ?? [])].join(" ");
        execCommands.push(serialized);
        if (command === "sudo") {
          return { command: serialized, exitCode: 0, stdout: "active", stderr: "" };
        }
        // Direct systemctl fails with polkit auth required.
        return {
          command: serialized,
          exitCode: 1,
          stdout: "",
          stderr: "Interactive authentication required.",
        };
      },
    });
    stubSecret(service, "secret-token");
    try {
      const result = await invoke(service, buildRelayRuntimeConfig(buildPaths(tempRoot)));
      expect(result).toBe(true);
      // Each systemctl verb retried under sudo.
      expect(execCommands.filter((c) => c.startsWith("sudo -n systemctl")).length).toBe(4);
    } finally {
      delete process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("returns false and warns when a systemctl command exits non-zero", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-tunnel-test-"));
    const systemdDir = join(tempRoot, "systemd");
    await mkdir(systemdDir, { recursive: true });
    process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR = systemdDir;
    const service = buildService(buildPaths(tempRoot), {
      run: async ({ command, args }) => ({
        command: [command, ...(args ?? [])].join(" "),
        exitCode: 1,
        stdout: "",
        stderr: "boom",
      }),
    });
    stubSecret(service, "secret-token");
    try {
      const result = await invoke(service, buildRelayRuntimeConfig(buildPaths(tempRoot)));
      expect(result).toBe(false);
    } finally {
      delete process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("returns false when the relay token secret cannot be resolved", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-tunnel-test-"));
    const systemdDir = join(tempRoot, "systemd");
    await mkdir(systemdDir, { recursive: true });
    process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR = systemdDir;
    const service = buildService(buildPaths(tempRoot), {
      run: async ({ command, args }) => ({
        command: [command, ...(args ?? [])].join(" "),
        exitCode: 0,
        stdout: "",
        stderr: "",
      }),
    });
    (service as unknown as { resolveSecretRef(ref: string): Promise<string> }).resolveSecretRef =
      async () => {
        throw new Error("missing token");
      };
    try {
      const result = await invoke(service, buildRelayRuntimeConfig(buildPaths(tempRoot)));
      expect(result).toBe(false);
    } finally {
      delete process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(isRoot)("returns false when the unit install helper exits non-zero", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-tunnel-test-"));
    const systemdDir = join(tempRoot, "systemd");
    await mkdir(systemdDir, { recursive: true });
    process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR = systemdDir;
    const service = buildService(buildPaths(tempRoot), {
      run: async (input) => {
        const serialized = [input.command, ...(input.args ?? [])].join(" ");
        if (input.command === "sudo" && input.args?.[1] === SYSTEMD_UNIT_HELPER_PATH) {
          return { command: serialized, exitCode: 1, stdout: "", stderr: "denied" };
        }
        return { command: serialized, exitCode: 0, stdout: "active", stderr: "" };
      },
    });
    stubSecret(service, "secret-token");
    await chmod(systemdDir, 0o500);
    try {
      const result = await invoke(service, buildRelayRuntimeConfig(buildPaths(tempRoot)));
      expect(result).toBe(false);
    } finally {
      await chmod(systemdDir, 0o700);
      delete process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("returns false when systemctl cannot run (no exec runner)", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-tunnel-test-"));
    const systemdDir = join(tempRoot, "systemd");
    await mkdir(systemdDir, { recursive: true });
    process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR = systemdDir;
    // No execRunner: the unit write succeeds (writable temp dir), then the
    // first systemctl call comes back !ok ("Exec runner is not configured").
    const service = new RealInstallerService(createLogger(), buildPaths(tempRoot), {
      ...unusedDeps,
    } as ConstructorParameters<typeof RealInstallerService>[2]);
    stubSecret(service, "secret-token");
    try {
      const result = await invoke(service, buildRelayRuntimeConfig(buildPaths(tempRoot)));
      expect(result).toBe(false);
    } finally {
      delete process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  describe("installRelayTunnelServiceOrThrow", () => {
    const invokeOrThrow = (
      service: RealInstallerService,
      config: RuntimeConfig,
    ): Promise<boolean> =>
      (
        service as unknown as {
          installRelayTunnelServiceOrThrow(config: RuntimeConfig): Promise<boolean>;
        }
      ).installRelayTunnelServiceOrThrow(config);

    it("returns true when the tunnel installs successfully", async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), "relay-tunnel-test-"));
      const systemdDir = join(tempRoot, "systemd");
      await mkdir(systemdDir, { recursive: true });
      process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR = systemdDir;
      const service = buildService(buildPaths(tempRoot), {
        run: async ({ command, args }) => ({
          command: [command, ...(args ?? [])].join(" "),
          exitCode: 0,
          stdout: "active",
          stderr: "",
        }),
      });
      stubSecret(service, "secret-token");
      try {
        await expect(
          invokeOrThrow(service, buildRelayRuntimeConfig(buildPaths(tempRoot))),
        ).resolves.toBe(true);
      } finally {
        delete process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR;
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("throws RELAY_TUNNEL_INSTALL_FAILED when the tunnel cannot start", async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), "relay-tunnel-test-"));
      const systemdDir = join(tempRoot, "systemd");
      await mkdir(systemdDir, { recursive: true });
      process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR = systemdDir;
      const service = buildService(buildPaths(tempRoot), {
        run: async ({ command, args }) => ({
          command: [command, ...(args ?? [])].join(" "),
          exitCode: 1,
          stdout: "",
          stderr: "boom",
        }),
      });
      stubSecret(service, "secret-token");
      try {
        await expect(
          invokeOrThrow(service, buildRelayRuntimeConfig(buildPaths(tempRoot))),
        ).rejects.toMatchObject({
          code: "RELAY_TUNNEL_INSTALL_FAILED",
          retryable: true,
          details: { serviceName: "sovereign-matrix-relay-tunnel.service" },
        });
      } finally {
        delete process.env.SOVEREIGN_NODE_SYSTEMD_UNIT_DIR;
        await rm(tempRoot, { recursive: true, force: true });
      }
    });
  });
});

describe("tryReuseExistingRelayEnrollment", () => {
  const buildPaths = (tempRoot: string): SovereignPaths => ({
    configPath: join(tempRoot, "etc", "sovereign-node.json5"),
    secretsDir: join(tempRoot, "etc", "secrets"),
    stateDir: join(tempRoot, "var", "lib"),
    logsDir: join(tempRoot, "var", "log"),
    installJobsDir: join(tempRoot, "install-jobs"),
    openclawServiceHome: join(tempRoot, "openclaw-home"),
    provenancePath: join(tempRoot, "install-provenance.json"),
    backupsDir: join(tempRoot, "backups"),
  });

  const unusedDeps = {
    openclawBootstrapper: {
      refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
      detectInstalled: async () => null,
      ensureInstalled: async () => ({
        binaryPath: "/usr/local/bin/openclaw",
        version: "test",
        installMethod: "install_sh" as const,
      }),
    },
    openclawGatewayServiceManager: {
      install: async () => {},
      start: async () => {},
      restart: async () => {},
    },
    preflightChecker: {
      run: async () => ({
        mode: "bundled_matrix" as const,
        overall: "pass" as const,
        checks: [],
        recommendedActions: [],
      }),
    },
    imapTester: {
      test: async () => {
        throw new Error("not used");
      },
    },
    matrixProvisioner: {
      provision: async () => {
        throw new Error("not used");
      },
      bootstrapAccounts: async () => {
        throw new Error("not used");
      },
      bootstrapRoom: async () => {
        throw new Error("not used");
      },
      test: async () => {
        throw new Error("not used");
      },
    },
    execRunner: {
      run: async ({ command, args }: ExecInput) => ({
        command: [command, ...(args ?? [])].join(" "),
        exitCode: 0,
        stdout: "",
        stderr: "",
      }),
    },
  };

  const buildService = (paths: SovereignPaths): RealInstallerService =>
    new RealInstallerService(createLogger(), paths, {
      ...unusedDeps,
    } as ConstructorParameters<typeof RealInstallerService>[2]);

  const stubRuntimeConfig = (
    service: RealInstallerService,
    runtimeConfig: RuntimeConfig | null,
  ): void => {
    (
      service as unknown as { tryReadRuntimeConfig(): Promise<RuntimeConfig | null> }
    ).tryReadRuntimeConfig = async () => runtimeConfig;
  };

  const stubSecret = (service: RealInstallerService, token: string): void => {
    (service as unknown as { resolveSecretRef(ref: string): Promise<string> }).resolveSecretRef =
      async () => token;
  };

  const invoke = (
    service: RealInstallerService,
    relay: NonNullable<InstallRequest["relay"]>,
  ): Promise<RelayEnrollmentData | null> =>
    (
      service as unknown as {
        tryReuseExistingRelayEnrollment(
          relay: NonNullable<InstallRequest["relay"]>,
        ): Promise<RelayEnrollmentData | null>;
      }
    ).tryReuseExistingRelayEnrollment(relay);

  const passthroughRuntimeConfig = (): RuntimeConfig =>
    ({
      relay: {
        enabled: true,
        controlUrl: "https://relay.sovereign-ai-node.com",
        hostname: "node.relay.sovereign-ai-node.com",
        publicBaseUrl: "https://node.relay.sovereign-ai-node.com",
        connected: false,
        serviceName: "sovereign-matrix-relay-tunnel.service",
        configPath: "/var/lib/relay/frpc.toml",
        tunnel: {
          serverAddr: "relay.sovereign-ai-node.com",
          serverPort: 7000,
          tokenSecretRef: "file:/tmp/relay-token",
          proxyName: "relay-node",
          type: "https",
          localIp: "127.0.0.1",
          localPort: 18443,
        },
        dns01: {
          provider: "desec",
          apiBase: "https://desec.io/api/v1",
          zone: "relay.sovereign-ai-node.com",
          subname: "_acme-challenge.node",
          acmeEmail: "ops@example.org",
          tokenSecretRef: "file:/tmp/relay-desec-token",
        },
      },
    }) as unknown as RuntimeConfig;

  it("preserves the persisted dns01 block on a TLS-passthrough re-enroll", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-reuse-test-"));
    try {
      const service = buildService(buildPaths(tempRoot));
      stubRuntimeConfig(service, passthroughRuntimeConfig());
      stubSecret(service, "reused-tunnel-token");

      const reused = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      expect(reused).not.toBeNull();
      // The whole point of the fix: dns01 survives reuse so `passthrough`
      // stays true downstream and the node keeps rendering its TLS-terminating
      // Caddyfile instead of silently downgrading to plaintext on upgrade.
      expect(reused?.dns01).toEqual({
        provider: "desec",
        apiBase: "https://desec.io/api/v1",
        zone: "relay.sovereign-ai-node.com",
        subname: "_acme-challenge.node",
        acmeEmail: "ops@example.org",
      });
      // The raw token is NOT persisted inline; the tunnel token is resolved
      // from its secret ref. dns01's concrete token is resolved later, from
      // the persisted dns01.tokenSecretRef, by buildRelayProvisionRequest.
      expect(reused?.dns01?.token).toBeUndefined();
      expect(reused?.tunnel.type).toBe("https");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves dns01 without acmeEmail when none was persisted", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-reuse-test-"));
    try {
      const runtimeConfig = passthroughRuntimeConfig();
      const relay = runtimeConfig.relay as NonNullable<RuntimeConfig["relay"]>;
      delete (relay.dns01 as { acmeEmail?: string }).acmeEmail;

      const service = buildService(buildPaths(tempRoot));
      stubRuntimeConfig(service, runtimeConfig);
      stubSecret(service, "reused-tunnel-token");

      const reused = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      expect(reused?.dns01).toEqual({
        provider: "desec",
        apiBase: "https://desec.io/api/v1",
        zone: "relay.sovereign-ai-node.com",
        subname: "_acme-challenge.node",
      });
      expect(reused?.dns01?.acmeEmail).toBeUndefined();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("omits dns01 (and acmeEmail) for a legacy http re-enroll", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-reuse-test-"));
    try {
      const runtimeConfig = passthroughRuntimeConfig();
      const relay = runtimeConfig.relay as NonNullable<RuntimeConfig["relay"]>;
      relay.tunnel.type = "http";
      relay.tunnel.localPort = 18080;
      delete (relay as { dns01?: unknown }).dns01;

      const service = buildService(buildPaths(tempRoot));
      stubRuntimeConfig(service, runtimeConfig);
      stubSecret(service, "reused-tunnel-token");

      const reused = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      expect(reused).not.toBeNull();
      expect(reused?.dns01).toBeUndefined();
      expect(reused?.tunnel.type).toBe("http");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("returns null when no relay enrollment is persisted", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-reuse-test-"));
    try {
      const service = buildService(buildPaths(tempRoot));
      stubRuntimeConfig(service, null);

      const reused = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      expect(reused).toBeNull();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("returns null when the persisted controlUrl differs from the request", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-reuse-test-"));
    try {
      const service = buildService(buildPaths(tempRoot));
      stubRuntimeConfig(service, passthroughRuntimeConfig());

      const reused = await invoke(service, {
        controlUrl: "https://other-relay.example.org",
      });

      expect(reused).toBeNull();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("returns null when the persisted tunnel secret cannot be resolved", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-reuse-test-"));
    try {
      const service = buildService(buildPaths(tempRoot));
      stubRuntimeConfig(service, passthroughRuntimeConfig());
      (service as unknown as { resolveSecretRef(ref: string): Promise<string> }).resolveSecretRef =
        async () => {
          throw new Error("secret missing");
        };

      const reused = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      expect(reused).toBeNull();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("probeRelayPassthroughTls (fail-closed gating)", () => {
  const buildPaths = (tempRoot: string): SovereignPaths => ({
    configPath: join(tempRoot, "etc", "sovereign-node.json5"),
    secretsDir: join(tempRoot, "etc", "secrets"),
    stateDir: join(tempRoot, "var", "lib"),
    logsDir: join(tempRoot, "var", "log"),
    installJobsDir: join(tempRoot, "install-jobs"),
    openclawServiceHome: join(tempRoot, "openclaw-home"),
    provenancePath: join(tempRoot, "install-provenance.json"),
    backupsDir: join(tempRoot, "backups"),
  });

  const unusedDeps = {
    openclawBootstrapper: {
      refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
      detectInstalled: async () => null,
      ensureInstalled: async () => ({
        binaryPath: "/usr/local/bin/openclaw",
        version: "test",
        installMethod: "install_sh" as const,
      }),
    },
    openclawGatewayServiceManager: {
      install: async () => {},
      start: async () => {},
      restart: async () => {},
    },
    preflightChecker: {
      run: async () => ({
        mode: "bundled_matrix" as const,
        overall: "pass" as const,
        checks: [],
        recommendedActions: [],
      }),
    },
    imapTester: {
      test: async () => {
        throw new Error("not used");
      },
    },
    matrixProvisioner: {
      provision: async () => {
        throw new Error("not used");
      },
      bootstrapAccounts: async () => {
        throw new Error("not used");
      },
      bootstrapRoom: async () => {
        throw new Error("not used");
      },
      test: async () => {
        throw new Error("not used");
      },
    },
    execRunner: {
      run: async ({ command, args }: ExecInput) => ({
        command: [command, ...(args ?? [])].join(" "),
        exitCode: 0,
        stdout: "",
        stderr: "",
      }),
    },
  };

  const buildService = (paths: SovereignPaths): RealInstallerService =>
    new RealInstallerService(createLogger(), paths, {
      ...unusedDeps,
    } as ConstructorParameters<typeof RealInstallerService>[2]);

  const invoke = (
    service: RealInstallerService,
    runtimeConfig: RuntimeConfig,
  ): Promise<{ ok: boolean; message?: string }> =>
    (
      service as unknown as {
        probeRelayPassthroughTls(config: RuntimeConfig): Promise<{ ok: boolean; message?: string }>;
      }
    ).probeRelayPassthroughTls(runtimeConfig);

  const relayConfig = (
    overrides: { tunnelType?: "http" | "https"; dns01?: boolean; localPort?: number } = {},
  ): RuntimeConfig =>
    ({
      relay: {
        enabled: true,
        controlUrl: "https://relay.sovereign-ai-node.com",
        hostname: "node.relay.sovereign-ai-node.com",
        publicBaseUrl: "https://node.relay.sovereign-ai-node.com",
        connected: false,
        serviceName: "sovereign-matrix-relay-tunnel.service",
        configPath: "/var/lib/relay/frpc.toml",
        tunnel: {
          serverAddr: "relay.sovereign-ai-node.com",
          serverPort: 7000,
          tokenSecretRef: "file:/tmp/relay-token",
          proxyName: "relay-node",
          type: overrides.tunnelType ?? "http",
          localIp: "127.0.0.1",
          localPort: overrides.localPort ?? (overrides.tunnelType === "https" ? 18443 : 18080),
        },
        ...(overrides.dns01 === true
          ? {
              dns01: {
                provider: "desec",
                apiBase: "https://desec.io/api/v1",
                zone: "relay.sovereign-ai-node.com",
                subname: "_acme-challenge.node",
                tokenSecretRef: "file:/tmp/relay-desec-token",
              },
            }
          : {}),
      },
    }) as unknown as RuntimeConfig;

  it("skips (ok) when there is no relay block at all", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-probe-test-"));
    try {
      const service = buildService(buildPaths(tempRoot));
      const result = await invoke(service, {} as unknown as RuntimeConfig);
      expect(result).toEqual({ ok: true });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("skips (ok) for a legacy http relay with no dns01 block", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-probe-test-"));
    try {
      const service = buildService(buildPaths(tempRoot));
      const result = await invoke(service, relayConfig({ tunnelType: "http" }));
      expect(result).toEqual({ ok: true });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("fails closed when the tunnel is https-passthrough but dns01 is missing", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-probe-test-"));
    try {
      const service = buildService(buildPaths(tempRoot));
      // This is the exact downgrade symptom: the reuse path dropped dns01,
      // the render fell back to plaintext, but the tunnel still advertises
      // https. The probe must NOT skip — it must fail closed.
      const result = await invoke(service, relayConfig({ tunnelType: "https" }));
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/https-passthrough/);
      expect(result.message).toMatch(/no dns01/);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("probes the local TLS port and passes when a certificate is presented", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-probe-test-"));
    // Self-signed fixture cert + key (CN=node.relay.sovereign-ai-node.com, 10y),
    // stored base64-of-PEM so the literal stays single-line and robust to
    // formatter re-wrapping. Used only to make the local TLS listener present
    // *a* certificate; the probe connects with rejectUnauthorized:false and
    // merely asserts a cert is presented.
    const TLS_FIXTURE_CERT_B64 =
      "LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0tCk1JSUROekNDQWgrZ0F3SUJBZ0lVRmRaNlZ0b3dtWHAzeGNnem4wSzBWdWFVSUpjd0RRWUpLb1pJaHZjTkFRRUwKQlFBd0t6RXBNQ2NHQTFVRUF3d2dibTlrWlM1eVpXeGhlUzV6YjNabGNtVnBaMjR0WVdrdGJtOWtaUzVqYjIwdwpIaGNOTWpZd05qSXlNVGcxTURFeldoY05Nell3TmpFNU1UZzFNREV6V2pBck1Ta3dKd1lEVlFRRERDQnViMlJsCkxuSmxiR0Y1TG5OdmRtVnlaV2xuYmkxaGFTMXViMlJsTG1OdmJUQ0NBU0l3RFFZSktvWklodmNOQVFFQkJRQUQKZ2dFUEFEQ0NBUW9DZ2dFQkFNYVdNaG9rUXlsckt3QmFGaythaTJZcEtoN2dEdjdEdm1FK083dUpVTVRYcmdjVgpNa2Ntc3kxZUNTNE9uSU43aEJ0dXkyYXhvUVIxKzY5WExVcFdXY1hPWVp5ekZ5WXNkQjA0czQwRTArbVk0OUNQCmY5dTQreGxJS0VERE1Pdmhwc0pGTFZFSnMrNEFjUFVLYmFYeldCbGI2c01xTjdHQ1hSQ3hRREtPaXVkem5MSDMKeUl6cmtEbVVpSFFWRnBUeURZa0FiZGExQTFndVAzSUlKUDhBYnV3dkV4Z290alpCVXVkYjlmdmdFd3VETER5TQoxcjRubXZkejJSbnZ0NnJCUnFEWmRtdFVTbEQ0U21YUm5OUkIwZG41SFUxRm1pMjFBUWtPM204Q2xNT2xxbG9RCmUrNi8yK01Wak1FcWc2ODN0blRzbUlPbElMUXYzYTVjL2dzN3BhRUNBd0VBQWFOVE1GRXdIUVlEVlIwT0JCWUUKRk40Z3Z1NTJkMjhod1NiWE10K0FzNjAvMjNUa01COEdBMVVkSXdRWU1CYUFGTjRndnU1MmQyOGh3U2JYTXQrQQpzNjAvMjNUa01BOEdBMVVkRXdFQi93UUZNQU1CQWY4d0RRWUpLb1pJaHZjTkFRRUxCUUFEZ2dFQkFGTWRaQ21MClJ5c0dQcWZoK3pidlFaL0l1RTFvTDF5c3gxR1ZZUmVyRndJVDFvQlJ4b3Z0SHJtVmF2akwvNmFhNjFtUE8rd2MKZXcrS251aE8rNS9teDNvTWcvRzZ6TGpxMFBOUG04QlUreU8xbjJkMlRNTFpuQTVnYUhRdGtHRzlmOUpYTnZIMgp1c2N1cEhjZ0ZXeEVESVZLeFIxckoxcHRxSHdJc1RCVGRNRWRyNGs3REJ4anlSWmNyYVk3SlpIQVJ6NVo5SzNKCnduVXFwUkJsS2NQaTdmTGQ2UHZnbEgyaW5teVZueUxJZTNNKzJYZWhIdlkxU1c5KzNTSlJaaFphZGkyUWlrdXkKK2FOT1Bra01mM0RMQmdaOHN5cG1lMjdSWktSRU9zL1dxd3Q4SzlUOEtOYzRFY2owcnJYSXllelJDVFpKdFBobQpZcnowWnRlc3pLcnFwQms9Ci0tLS0tRU5EIENFUlRJRklDQVRFLS0tLS0K";
    const TLS_FIXTURE_KEY_B64 =
      "LS0tLS1CRUdJTiBQUklWQVRFIEtFWS0tLS0tCk1JSUV2Z0lCQURBTkJna3Foa2lHOXcwQkFRRUZBQVNDQktnd2dnU2tBZ0VBQW9JQkFRREdsaklhSkVNcGF5c0EKV2haUG1vdG1LU29lNEE3K3c3NWhQanU3aVZERTE2NEhGVEpISnJNdFhna3VEcHlEZTRRYmJzdG1zYUVFZGZ1dgpWeTFLVmxuRnptR2NzeGNtTEhRZE9MT05CTlBwbU9QUWozL2J1UHNaU0NoQXd6RHI0YWJDUlMxUkNiUHVBSEQxCkNtMmw4MWdaVytyREtqZXhnbDBRc1VBeWpvcm5jNXl4OThpTTY1QTVsSWgwRlJhVThnMkpBRzNXdFFOWUxqOXkKQ0NUL0FHN3NMeE1ZS0xZMlFWTG5XL1g3NEJNTGd5dzhqTmErSjVyM2M5a1o3N2Vxd1VhZzJYWnJWRXBRK0VwbAowWnpVUWRIWitSMU5SWm90dFFFSkR0NXZBcFREcGFwYUVIdnV2OXZqRll6QktvT3ZON1owN0ppRHBTQzBMOTJ1ClhQNExPNldoQWdNQkFBRUNnZ0VBQ1AyaG5OMHMwejd0Si9nNDlpcXA4TTNUczl4Wk93eU5FT1ZuZ0xYSnRYRlgKaVdFbmwzcDNrQW4wandyQTZFYWJBUXdsL0xmMWNWNzFybTEwMzVIUVFVWGRiMGhBQkkyNVJoRUNuYUJUYmNvZQpJK2hzNG1IYUZ0ZHUrazdWbWthMytmU3BPTjVUZldhMHRuNlJFbnR2Q0k0VmZDcTQyQzF0M2RHQWowTUJjTG1vCmhKclQxMkQzcjRjMnpVWm5haDcxYUpzR25iTG1pVWtIQUdhV1lpeGVleHhRSTdGMUlNOUUzdElUQjRtUTdFc3kKTnpIaTdOQ1RITmhYbko2UkFEaHlpNkVtUVR2OEExbjdNZVhuY2Nuejl4VmZhdXBPMzJGNjd2MHpTRWtTdStBQwpieC96MU52cFE1WU9PL24zZyt5bm00ZzJaUjA1bGwrWTNZSVhyd1dIQ1FLQmdRRHBQSUdHVXh3azRUZ1pBZHVxCnJqZVlkcUpMNVlYT0N2MTd5UkR6ZXBXTEFKaVMwemxvTzJ0OG5Xek9BS3B1elMxbHpRZmIySHRER0s4ajZlOWYKS1FXSURQQVJuK3hlS1Jwa09oQnVEYngxWVYvbFk1TzA1S2pDZEx6N0ZrRkZCUlcrNGVaaXBnM1RiVFVhS0MrYwpBd3FwNFBCYWYvYVVYQjFiNVRidWhrZU8xUUtCZ1FEWjkvU3dVV1gyZ1h0ZlljTDhpY08wTktCWGRZMlQ1azRtCitWWC9yVTBHTjllZTJ0Wk1pSDFCYm43Z1ZYRHBFRUtZS2lpKzJ1b0gzcjhUMG53ZTM0aEY1RmVINldibWViWkkKdnovam9HbFhja3Y5VUJiWC84OG9SU2ZOcW5jMmhVMm9CWTk5VjJLYUpNZnFweHpTZVhSdkhuckFhQVh3ektlUApabkxUQUcxWm5RS0JnUURnU1MwTkxQTE5qRDdUM1hPT0NJYXgrTE5OWk9SdEpTaHBWd3NUK0hmQitjcSt0cHhuCjNXd1pvNUV6OEhQMHBSM1kzWGVITkFBa242SWNXU08xVU05ZTY0SVlrTDlPTlJ5SjhVUkhjTElmOW9tdkh6aTEKSllZYnFRTHFPWlorZHN0WWlnZHdLZHIxeS9qYXRIWkVBckRJZCtUcVFrK3VqMzQwRnBIaWdnSmlHUUtCZ0EvQQpXMjVpYzN2YzM0MkZBeEk4NG1lalpmTHNDODhrVllGN2d6dDJ5cG9vYnV5TDQvQ2o3R2xPRXQwalQ0V0lKMGZYCnhCb0d0K0xadGZVNHdMOTZaOTZsSWE0d3I3NzRETFExSGVqVkxzZWkrdHJUYnRNdEtVcy90Q0Nvc1BTL3JWejMKQ2VlRTZSczZqVGZuMjYxYUdZL3VJL0REazZwVEg4aTlIbzhnK01ZQkFvR0JBSytEdnRwNVNJdHlHM1BibDQxUApZaktWTnF2N0JKeTZUc0YxeGRGL25Md1JTcjRtRFhZbnF4WmxGREU3VnU0K011M1lUTEliWm5PQkRQUTZoSmorCktna2NSd05BY2gxa25lMHd3UktLSThSODhoNm83QW9oTU9xSGxncXRYT3AyOGNPNHNjV1hzamxaNCt1M0N6WGwKTnN1UmhhdWoxOVNyYVlTY3RpMGFnbFVXCi0tLS0tRU5EIFBSSVZBVEUgS0VZLS0tLS0K";
    const server = createTlsServer(
      {
        cert: Buffer.from(TLS_FIXTURE_CERT_B64, "base64").toString("utf8"),
        key: Buffer.from(TLS_FIXTURE_KEY_B64, "base64").toString("utf8"),
      },
      (socket) => socket.end(),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const service = buildService(buildPaths(tempRoot));
      const result = await invoke(
        service,
        relayConfig({ tunnelType: "https", dns01: true, localPort: port }),
      );
      expect(result).toEqual({ ok: true });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("fails closed after exhausting the smoke window when no certificate ever appears", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-probe-test-"));
    // Bind then immediately release a port so the probe target refuses every
    // connection (no TLS listener -> no cert is ever presented). This is the
    // "cert never materialised" case: the loop must exhaust its attempts and
    // STILL fail closed (ok:false) rather than passing.
    const refusedPort = await new Promise<number>((resolve) => {
      const probe = createTlsServer({}, () => {});
      probe.listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    try {
      const service = buildService(buildPaths(tempRoot));
      // Shrink the poll cadence so the loop-exhaustion path runs fast in tests;
      // this only changes timing, not the fail-closed semantics under test.
      (
        service as unknown as {
          relayPassthroughTlsProbeIntervalMs: number;
          relayPassthroughTlsProbeAttempts: number;
        }
      ).relayPassthroughTlsProbeIntervalMs = 1;
      (
        service as unknown as {
          relayPassthroughTlsProbeIntervalMs: number;
          relayPassthroughTlsProbeAttempts: number;
        }
      ).relayPassthroughTlsProbeAttempts = 2;
      const result = await invoke(
        service,
        relayConfig({ tunnelType: "https", dns01: true, localPort: refusedPort }),
      );
      expect(result.ok).toBe(false);
      expect(result.message).toBeDefined();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("sizes the default smoke window to outlast the DNS-01 propagation delay", () => {
    // Regression guard for the false-negative-install finding: the cert cannot
    // exist until Caddy has waited out propagation_delay (150s), so the smoke
    // window must comfortably exceed that. Assert the derived defaults cover at
    // least propagation_delay with headroom, so a future edit can't silently
    // shrink the window back below propagation and reintroduce the bug.
    const service = buildService(buildPaths("/nonexistent"));
    const defaults = service as unknown as {
      relayPassthroughTlsProbeIntervalMs: number;
      relayPassthroughTlsProbeAttempts: number;
    };
    const windowMs =
      defaults.relayPassthroughTlsProbeAttempts * defaults.relayPassthroughTlsProbeIntervalMs;
    // propagation_delay is 150s; require the window to exceed it with margin.
    expect(windowMs).toBeGreaterThan(150_000);
  });
});

describe("runSmokeChecks relay passthrough gate", () => {
  const buildPaths = (tempRoot: string): SovereignPaths => ({
    configPath: join(tempRoot, "etc", "sovereign-node.json5"),
    secretsDir: join(tempRoot, "etc", "secrets"),
    stateDir: join(tempRoot, "var", "lib"),
    logsDir: join(tempRoot, "var", "log"),
    installJobsDir: join(tempRoot, "install-jobs"),
    openclawServiceHome: join(tempRoot, "openclaw-home"),
    provenancePath: join(tempRoot, "install-provenance.json"),
    backupsDir: join(tempRoot, "backups"),
  });

  const unusedDeps = {
    openclawBootstrapper: {
      refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
      detectInstalled: async () => null,
      ensureInstalled: async () => ({
        binaryPath: "/usr/local/bin/openclaw",
        version: "test",
        installMethod: "install_sh" as const,
      }),
    },
    openclawGatewayServiceManager: {
      install: async () => {},
      start: async () => {},
      restart: async () => {},
    },
    preflightChecker: {
      run: async () => ({
        mode: "bundled_matrix" as const,
        overall: "pass" as const,
        checks: [],
        recommendedActions: [],
      }),
    },
    imapTester: {
      test: async () => {
        throw new Error("not used");
      },
    },
    matrixProvisioner: {
      provision: async () => {
        throw new Error("not used");
      },
      bootstrapAccounts: async () => {
        throw new Error("not used");
      },
      bootstrapRoom: async () => {
        throw new Error("not used");
      },
      test: async () => {
        throw new Error("not used");
      },
    },
    execRunner: {
      run: async ({ command, args }: ExecInput) => ({
        command: [command, ...(args ?? [])].join(" "),
        exitCode: 0,
        stdout: "",
        stderr: "",
      }),
    },
  };

  const buildService = (paths: SovereignPaths): RealInstallerService =>
    new RealInstallerService(createLogger(), paths, {
      ...unusedDeps,
    } as ConstructorParameters<typeof RealInstallerService>[2]);

  // Stub every smoke-check helper that runs BEFORE the relay block so execution
  // reaches the relay TLS-passthrough gate without touching the network/disk.
  const stubPreRelayChecks = (service: RealInstallerService, relayRunning = true): void => {
    const overrides = service as unknown as {
      testMatrix(input: unknown): Promise<{ ok: boolean; checks: unknown[] }>;
      safeDetectOpenClaw(): Promise<unknown>;
      probeMatrixRoomReachable(config: RuntimeConfig): Promise<boolean>;
      inspectRelayTunnelService(): Promise<{
        installed: boolean;
        state: string;
        message?: string;
      }>;
    };
    overrides.testMatrix = async () => ({ ok: true, checks: [] });
    overrides.safeDetectOpenClaw = async () => ({ binaryPath: "/usr/local/bin/openclaw" });
    overrides.probeMatrixRoomReachable = async () => true;
    overrides.inspectRelayTunnelService = async () => ({
      installed: relayRunning,
      state: relayRunning ? "running" : "stopped",
    });
  };

  const runtimeConfigWithRelay = (
    paths: SovereignPaths,
    tunnelType: "http" | "https",
  ): RuntimeConfig =>
    ({
      matrix: {
        alertRoom: { roomId: "!alerts:node.relay.sovereign-ai-node.com" },
      },
      relay: {
        enabled: true,
        controlUrl: "https://relay.sovereign-ai-node.com",
        hostname: "node.relay.sovereign-ai-node.com",
        publicBaseUrl: "https://node.relay.sovereign-ai-node.com",
        connected: false,
        serviceName: "sovereign-matrix-relay-tunnel.service",
        configPath: join(paths.stateDir, "relay", "frpc.toml"),
        tunnel: {
          serverAddr: "relay.sovereign-ai-node.com",
          serverPort: 7000,
          tokenSecretRef: "file:/tmp/relay-token",
          proxyName: "relay-node",
          type: tunnelType,
          localIp: "127.0.0.1",
          localPort: tunnelType === "https" ? 18443 : 18080,
        },
      },
    }) as unknown as RuntimeConfig;

  const matrixProvision = (passthrough: boolean): BundledMatrixProvisionResult =>
    ({
      projectDir: "/tmp/fake-matrix",
      composeFilePath: "/tmp/fake-matrix/compose.yaml",
      accessMode: "relay",
      homeserverDomain: "node.relay.sovereign-ai-node.com",
      publicBaseUrl: "https://node.relay.sovereign-ai-node.com",
      adminBaseUrl: "http://127.0.0.1:8008",
      federationEnabled: false,
      tlsMode: "auto",
      passthrough,
    }) as unknown as BundledMatrixProvisionResult;

  const invoke = (
    service: RealInstallerService,
    provision: BundledMatrixProvisionResult,
    runtimeConfig: RuntimeConfig,
  ): Promise<void> =>
    (
      service as unknown as {
        runSmokeChecks(
          matrixProvision: BundledMatrixProvisionResult,
          runtimeConfig: RuntimeConfig,
          gatewayServiceSkipped: boolean,
          relayModeEnabled: boolean,
        ): Promise<void>;
      }
    ).runSmokeChecks(provision, runtimeConfig, true, true);

  it("runs the TLS probe and fails closed when passthrough collapsed but the tunnel is https", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "smoke-relay-test-"));
    try {
      const service = buildService(buildPaths(tempRoot));
      stubPreRelayChecks(service);
      // Spy the probe so we can assert it was invoked despite passthrough=false.
      let probed = false;
      (
        service as unknown as {
          probeRelayPassthroughTls(
            config: RuntimeConfig,
          ): Promise<{ ok: boolean; message?: string }>;
        }
      ).probeRelayPassthroughTls = async () => {
        probed = true;
        return { ok: false, message: "no dns01 block; would serve plaintext" };
      };

      // passthrough=false simulates the reuse-path downgrade; the persisted
      // tunnel type is still https, so the gate MUST still run the probe.
      await expect(
        invoke(
          service,
          matrixProvision(false),
          runtimeConfigWithRelay(buildPaths(tempRoot), "https"),
        ),
      ).rejects.toMatchObject({
        code: "SMOKE_CHECKS_FAILED",
        message: "Relay passthrough node did not obtain a TLS certificate",
      });
      expect(probed).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("skips the TLS probe for a legacy http relay when passthrough is false", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "smoke-relay-test-"));
    try {
      const service = buildService(buildPaths(tempRoot));
      stubPreRelayChecks(service);
      let probed = false;
      (
        service as unknown as {
          probeRelayPassthroughTls(
            config: RuntimeConfig,
          ): Promise<{ ok: boolean; message?: string }>;
        }
      ).probeRelayPassthroughTls = async () => {
        probed = true;
        return { ok: true };
      };
      // Short-circuit everything after the relay block so the call resolves.
      (
        service as unknown as {
          inspectOpenClawRuntimeWiring(
            config: RuntimeConfig,
          ): Promise<{ status: string; details?: unknown }>;
        }
      ).inspectOpenClawRuntimeWiring = async () => ({ status: "fail", details: {} });

      await expect(
        invoke(
          service,
          matrixProvision(false),
          runtimeConfigWithRelay(buildPaths(tempRoot), "http"),
        ),
      ).rejects.toMatchObject({
        code: "SMOKE_CHECKS_FAILED",
        message: "OpenClaw runtime wiring check failed",
      });
      // http relay + passthrough false ⇒ the gate must NOT run the probe.
      expect(probed).toBe(false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("resolveRelayEnrollment passthrough refresh on upgrade", () => {
  const buildPaths = (tempRoot: string): SovereignPaths => ({
    configPath: join(tempRoot, "etc", "sovereign-node.json5"),
    secretsDir: join(tempRoot, "etc", "secrets"),
    stateDir: join(tempRoot, "var", "lib"),
    logsDir: join(tempRoot, "var", "log"),
    installJobsDir: join(tempRoot, "install-jobs"),
    openclawServiceHome: join(tempRoot, "openclaw-home"),
    provenancePath: join(tempRoot, "install-provenance.json"),
    backupsDir: join(tempRoot, "backups"),
  });

  const unusedDeps = {
    openclawBootstrapper: {
      refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
      detectInstalled: async () => null,
      ensureInstalled: async () => ({
        binaryPath: "/usr/local/bin/openclaw",
        version: "test",
        installMethod: "install_sh" as const,
      }),
    },
    openclawGatewayServiceManager: {
      install: async () => {},
      start: async () => {},
      restart: async () => {},
    },
    preflightChecker: {
      run: async () => ({
        mode: "bundled_matrix" as const,
        overall: "pass" as const,
        checks: [],
        recommendedActions: [],
      }),
    },
    imapTester: {
      test: async () => {
        throw new Error("not used");
      },
    },
    matrixProvisioner: {
      provision: async () => {
        throw new Error("not used");
      },
      bootstrapAccounts: async () => {
        throw new Error("not used");
      },
      bootstrapRoom: async () => {
        throw new Error("not used");
      },
      test: async () => {
        throw new Error("not used");
      },
    },
    execRunner: {
      run: async ({ command, args }: ExecInput) => ({
        command: [command, ...(args ?? [])].join(" "),
        exitCode: 0,
        stdout: "",
        stderr: "",
      }),
    },
  };

  type CapturedRequest = { url: string; body: Record<string, unknown> };

  const buildService = (
    paths: SovereignPaths,
    fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
  ): RealInstallerService =>
    new RealInstallerService(createLogger(), paths, {
      ...unusedDeps,
      fetchImpl,
    } as ConstructorParameters<typeof RealInstallerService>[2]);

  const stubRuntimeConfig = (
    service: RealInstallerService,
    runtimeConfig: RuntimeConfig | null,
  ): void => {
    (
      service as unknown as { tryReadRuntimeConfig(): Promise<RuntimeConfig | null> }
    ).tryReadRuntimeConfig = async () => runtimeConfig;
  };

  const stubSecret = (service: RealInstallerService, token: string): void => {
    (service as unknown as { resolveSecretRef(ref: string): Promise<string> }).resolveSecretRef =
      async () => token;
  };

  const stubStableId = (service: RealInstallerService, id: string): void => {
    (
      service as unknown as { resolveStableInstallationId(): Promise<string> }
    ).resolveStableInstallationId = async () => id;
  };

  // Legacy http enrollment for example-node-style node (no dns01).
  const legacyRuntimeConfig = (controlUrl = "https://relay.sovereign-ai-node.com"): RuntimeConfig =>
    ({
      relay: {
        enabled: true,
        controlUrl,
        hostname: "example-node.relay.sovereign-ai-node.com",
        publicBaseUrl: "https://example-node.relay.sovereign-ai-node.com",
        connected: false,
        serviceName: "sovereign-matrix-relay-tunnel.service",
        configPath: "/var/lib/relay/frpc.toml",
        tunnel: {
          serverAddr: "relay.sovereign-ai-node.com",
          serverPort: 7000,
          tokenSecretRef: "file:/tmp/relay-token",
          proxyName: "relay-example-node",
          type: "http",
          localIp: "127.0.0.1",
          localPort: 18080,
        },
      },
    }) as unknown as RuntimeConfig;

  const passthroughResponse = (hostname: string): Response =>
    new Response(
      JSON.stringify({
        result: {
          assignedHostname: hostname,
          publicBaseUrl: `https://${hostname}`,
          mode: "https-passthrough",
          tunnel: {
            serverAddr: "relay.sovereign-ai-node.com",
            serverPort: 7000,
            token: "refreshed-token",
            proxyName: `relay-${hostname.split(".")[0]}`,
            type: "https",
          },
          dns01: {
            provider: "desec",
            apiBase: "https://desec.io/api/v1",
            zone: "relay.sovereign-ai-node.com",
            subname: "_acme-challenge.example-node",
            acmeEmail: "ops@example.org",
            token: "scoped-desec-secret",
          },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  const httpResponse = (hostname: string): Response =>
    new Response(
      JSON.stringify({
        result: {
          assignedHostname: hostname,
          publicBaseUrl: `https://${hostname}`,
          tunnel: {
            serverAddr: "relay.sovereign-ai-node.com",
            serverPort: 7000,
            token: "relay-token",
            proxyName: `relay-${hostname.split(".")[0]}`,
          },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  const invoke = (
    service: RealInstallerService,
    relay: NonNullable<InstallRequest["relay"]>,
  ): Promise<RelayEnrollmentData> =>
    (
      service as unknown as {
        resolveRelayEnrollment(
          relay: { relay: NonNullable<InstallRequest["relay"]> },
          installationId: string,
        ): Promise<RelayEnrollmentData>;
      }
    ).resolveRelayEnrollment(
      { connectivity: { mode: "relay" }, relay } as unknown as {
        relay: NonNullable<InstallRequest["relay"]>;
      },
      "inst_run_correlation",
    );

  it("upgrades a legacy node to passthrough when the relay returns the same slug", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      const captured: CapturedRequest[] = [];
      const service = buildService(buildPaths(tempRoot), async (url, init) => {
        captured.push({
          url,
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return passthroughResponse("example-node.relay.sovereign-ai-node.com");
      });
      stubRuntimeConfig(service, legacyRuntimeConfig());
      stubSecret(service, "reused-tunnel-token");
      stubStableId(service, "stable-machine-id");

      const enrollment = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      expect(captured).toHaveLength(1);
      expect(captured[0]?.url).toBe("https://relay.sovereign-ai-node.com/api/v1/enroll-public");
      // The existing slug is sent on the PUBLIC enroll path (refresh exception).
      expect(captured[0]?.body.requestedSlug).toBe("example-node");
      expect(captured[0]?.body.installationId).toBe("stable-machine-id");
      expect(captured[0]?.body.capabilities).toEqual(["tls-passthrough"]);
      // A legacy node refreshing to passthrough has no dns01 secret yet, so it
      // forces the relay to (re)mint and return the token inline — otherwise a
      // prior failed refresh's persisted desecTokenId traps it without a secret.
      expect(captured[0]?.body.rotateDns01).toBe(true);
      // Result is now passthrough, hostname unchanged.
      expect(enrollment.hostname).toBe("example-node.relay.sovereign-ai-node.com");
      expect(enrollment.dns01).toBeDefined();
      expect(enrollment.tunnel.type).toBe("https");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("stays legacy when the relay returns http (no deSEC token / kill switch)", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      let calls = 0;
      const service = buildService(buildPaths(tempRoot), async () => {
        calls += 1;
        return httpResponse("example-node.relay.sovereign-ai-node.com");
      });
      stubRuntimeConfig(service, legacyRuntimeConfig());
      stubSecret(service, "reused-tunnel-token");
      stubStableId(service, "stable-machine-id");

      const enrollment = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
        // Blank token on the default managed relay still uses public enroll.
        enrollmentToken: "  ",
      });

      expect(calls).toBe(1);
      // Refresh returned http ⇒ keep-legacy ⇒ reuse the persisted legacy block.
      expect(enrollment.dns01).toBeUndefined();
      expect(enrollment.tunnel.type).toBe("http");
      expect(enrollment.hostname).toBe("example-node.relay.sovereign-ai-node.com");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("fails closed (keeps legacy) when the relay returns a different slug", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      const service = buildService(buildPaths(tempRoot), async () =>
        passthroughResponse("someone-else.relay.sovereign-ai-node.com"),
      );
      stubRuntimeConfig(service, legacyRuntimeConfig());
      stubSecret(service, "reused-tunnel-token");
      stubStableId(service, "stable-machine-id");

      const enrollment = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      // Hostname would have changed ⇒ refuse the refresh, keep the legacy node.
      expect(enrollment.hostname).toBe("example-node.relay.sovereign-ai-node.com");
      expect(enrollment.dns01).toBeUndefined();
      expect(enrollment.tunnel.type).toBe("http");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps legacy when the relay refresh request fails on the network", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      const service = buildService(buildPaths(tempRoot), async () => {
        throw new Error("connection refused");
      });
      stubRuntimeConfig(service, legacyRuntimeConfig());
      stubSecret(service, "reused-tunnel-token");
      stubStableId(service, "stable-machine-id");

      const enrollment = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      expect(enrollment.hostname).toBe("example-node.relay.sovereign-ai-node.com");
      expect(enrollment.dns01).toBeUndefined();
      expect(enrollment.tunnel.type).toBe("http");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps legacy when the relay rejects the refresh with a non-2xx status", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      const service = buildService(
        buildPaths(tempRoot),
        async () =>
          new Response(JSON.stringify({ error: "slug taken" }), {
            status: 409,
            headers: { "Content-Type": "application/json" },
          }),
      );
      stubRuntimeConfig(service, legacyRuntimeConfig());
      stubSecret(service, "reused-tunnel-token");
      stubStableId(service, "stable-machine-id");

      const enrollment = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      expect(enrollment.hostname).toBe("example-node.relay.sovereign-ai-node.com");
      expect(enrollment.dns01).toBeUndefined();
      expect(enrollment.tunnel.type).toBe("http");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("refreshes via the authenticated endpoint for a custom relay with a token", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      const captured: CapturedRequest[] = [];
      const service = buildService(buildPaths(tempRoot), async (url, init) => {
        captured.push({
          url,
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return passthroughResponse("example-node.relay.sovereign-ai-node.com");
      });
      // Custom relay: persisted runtime config points at a non-default control URL.
      stubRuntimeConfig(service, legacyRuntimeConfig("https://relay.example.com"));
      stubSecret(service, "reused-tunnel-token");
      stubStableId(service, "stable-machine-id");

      const enrollment = await invoke(service, {
        controlUrl: "https://relay.example.com",
        enrollmentToken: "custom-relay-token",
      });

      expect(captured).toHaveLength(1);
      expect(captured[0]?.url).toBe("https://relay.example.com/api/v1/enroll");
      expect(captured[0]?.body.enrollmentToken).toBe("custom-relay-token");
      expect(captured[0]?.body.requestedSlug).toBe("example-node");
      expect(captured[0]?.body.installationId).toBeUndefined();
      expect(enrollment.dns01).toBeDefined();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not re-contact the relay when the existing enrollment is already passthrough", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      let calls = 0;
      const service = buildService(buildPaths(tempRoot), async () => {
        calls += 1;
        return passthroughResponse("example-node.relay.sovereign-ai-node.com");
      });
      const config = legacyRuntimeConfig();
      (config.relay as NonNullable<RuntimeConfig["relay"]>).dns01 = {
        provider: "desec",
        apiBase: "https://desec.io/api/v1",
        zone: "relay.sovereign-ai-node.com",
        subname: "_acme-challenge.example-node",
        tokenSecretRef: "file:/tmp/relay-desec-token",
      };
      (config.relay as NonNullable<RuntimeConfig["relay"]>).tunnel.type = "https";
      stubRuntimeConfig(service, config);
      stubSecret(service, "reused-tunnel-token");
      stubStableId(service, "stable-machine-id");

      const enrollment = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      // Already passthrough ⇒ reuse path returns dns01, no network call.
      expect(calls).toBe(0);
      expect(enrollment.dns01).toBeDefined();
      expect(enrollment.tunnel.type).toBe("https");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not attempt a refresh when no relay enrollment is persisted (fresh install)", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      const captured: CapturedRequest[] = [];
      const service = buildService(buildPaths(tempRoot), async (url, init) => {
        captured.push({
          url,
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return passthroughResponse("freshly-allocated.relay.sovereign-ai-node.com");
      });
      // Disabled relay block ⇒ tryReadExistingRelayRuntimeConfig returns null.
      const disabled = legacyRuntimeConfig();
      (disabled.relay as NonNullable<RuntimeConfig["relay"]>).enabled = false;
      stubRuntimeConfig(service, disabled);
      stubStableId(service, "stable-machine-id");

      const enrollment = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      // No existing enrollment ⇒ a normal fresh public enroll runs (one call),
      // not a slug-preserving refresh.
      expect(captured).toHaveLength(1);
      expect(captured[0]?.body.requestedSlug).toMatch(/^[a-z0-9-]+$/);
      expect(enrollment.hostname).toBe("freshly-allocated.relay.sovereign-ai-node.com");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not refresh when the persisted enrollment is for a different control URL", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      let calls = 0;
      const service = buildService(buildPaths(tempRoot), async () => {
        calls += 1;
        return passthroughResponse("other.relay.sovereign-ai-node.com");
      });
      // Persisted enrollment points at a DIFFERENT control URL than requested.
      stubRuntimeConfig(service, legacyRuntimeConfig("https://relay.example.com"));
      stubStableId(service, "stable-machine-id");

      // Request the default managed relay (mismatch) ⇒ no refresh; fresh enroll.
      const enrollment = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      // One fresh enroll call with a generated slug (not the existing one).
      expect(calls).toBe(1);
      expect(enrollment.hostname).toBe("other.relay.sovereign-ai-node.com");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("derives the existing slug from publicBaseUrl when the hostname is empty", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      const captured: CapturedRequest[] = [];
      const service = buildService(buildPaths(tempRoot), async (url, init) => {
        captured.push({
          url,
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return passthroughResponse("example-node.relay.sovereign-ai-node.com");
      });
      const config = legacyRuntimeConfig();
      (config.relay as NonNullable<RuntimeConfig["relay"]>).hostname = "";
      stubRuntimeConfig(service, config);
      stubSecret(service, "reused-tunnel-token");
      stubStableId(service, "stable-machine-id");

      const enrollment = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      // Slug came from publicBaseUrl's first label.
      expect(captured[0]?.body.requestedSlug).toBe("example-node");
      expect(enrollment.dns01).toBeDefined();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps legacy when no slug can be derived from the existing enrollment", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      let calls = 0;
      const service = buildService(buildPaths(tempRoot), async () => {
        calls += 1;
        return passthroughResponse("example-node.relay.sovereign-ai-node.com");
      });
      const config = legacyRuntimeConfig();
      // Neither a usable hostname nor a parseable publicBaseUrl ⇒ slug "".
      (config.relay as NonNullable<RuntimeConfig["relay"]>).hostname = "";
      (config.relay as NonNullable<RuntimeConfig["relay"]>).publicBaseUrl = "not a url";
      stubRuntimeConfig(service, config);
      stubSecret(service, "reused-tunnel-token");
      stubStableId(service, "stable-machine-id");

      const enrollment = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      // No slug ⇒ refresh aborted before any network call ⇒ keep legacy.
      expect(calls).toBe(0);
      expect(enrollment.dns01).toBeUndefined();
      expect(enrollment.tunnel.type).toBe("http");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps legacy for a custom relay refresh when no enrollment token is available", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      let calls = 0;
      const service = buildService(buildPaths(tempRoot), async () => {
        calls += 1;
        return passthroughResponse("example-node.relay.sovereign-ai-node.com");
      });
      // Custom (non-default) relay enrollment persisted, but the request carries
      // a blank enrollmentToken ⇒ cannot re-enroll ⇒ keep legacy without a call.
      stubRuntimeConfig(service, legacyRuntimeConfig("https://relay.example.com"));
      stubSecret(service, "reused-tunnel-token");
      stubStableId(service, "stable-machine-id");

      const enrollment = await invoke(service, {
        controlUrl: "https://relay.example.com",
        enrollmentToken: "   ",
      });

      expect(calls).toBe(0);
      expect(enrollment.dns01).toBeUndefined();
      expect(enrollment.tunnel.type).toBe("http");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps legacy when the relay returns 200 with an unparseable refresh response", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      const service = buildService(
        buildPaths(tempRoot),
        async () =>
          // 200 OK but missing the required tunnel/hostname fields ⇒ the parser
          // throws RELAY_ENROLL_INVALID ⇒ refresh keeps legacy.
          new Response(JSON.stringify({ result: {} }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      );
      stubRuntimeConfig(service, legacyRuntimeConfig());
      stubSecret(service, "reused-tunnel-token");
      stubStableId(service, "stable-machine-id");

      const enrollment = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
      });

      expect(enrollment.dns01).toBeUndefined();
      expect(enrollment.tunnel.type).toBe("http");
      expect(enrollment.hostname).toBe("example-node.relay.sovereign-ai-node.com");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("returns the pre-enrolled legacy block when a refresh keeps legacy", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-refresh-test-"));
    try {
      const service = buildService(buildPaths(tempRoot), async () =>
        httpResponse("example-node.relay.sovereign-ai-node.com"),
      );
      stubRuntimeConfig(service, legacyRuntimeConfig());
      stubSecret(service, "reused-tunnel-token");
      stubStableId(service, "stable-machine-id");

      // Request file ALSO carries a legacy pre-enrolled tunnel block, so the
      // pre-enrolled short-circuit is the fallback after the refresh declines.
      const enrollment = await invoke(service, {
        controlUrl: "https://relay.sovereign-ai-node.com",
        hostname: "example-node.relay.sovereign-ai-node.com",
        publicBaseUrl: "https://example-node.relay.sovereign-ai-node.com",
        tunnel: {
          serverAddr: "relay.sovereign-ai-node.com",
          serverPort: 7000,
          token: "pre-enrolled-token",
          proxyName: "relay-example-node",
        },
      });

      // Refresh returned http ⇒ keep-legacy ⇒ pre-enrolled block is used.
      expect(enrollment.hostname).toBe("example-node.relay.sovereign-ai-node.com");
      expect(enrollment.dns01).toBeUndefined();
      expect(enrollment.tunnel.type).toBe("http");
      expect(enrollment.tunnel.token).toBe("pre-enrolled-token");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  describe("per-node relay secret", () => {
    type CapturedAuthRequest = {
      url: string;
      authorization: string;
      body: Record<string, unknown>;
    };

    const capture = (
      captured: CapturedAuthRequest[],
      respond: (request: CapturedAuthRequest) => Response,
    ) => {
      return async (url: string, init?: RequestInit): Promise<Response> => {
        const request: CapturedAuthRequest = {
          url,
          authorization: new Headers(init?.headers).get("Authorization") ?? "",
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        };
        captured.push(request);
        return respond(request);
      };
    };

    const withNodeSecret = (response: Response, nodeSecret: string): Promise<Response> =>
      response.json().then((value: unknown) => {
        const payload = value as { result: Record<string, unknown> };
        return new Response(JSON.stringify({ result: { ...payload.result, nodeSecret } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });

    const relayError = (status: number, code?: string): Response =>
      new Response(JSON.stringify({ ok: false, error: "rejected", ...(code ? { code } : {}) }), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    const secretPath = (paths: SovereignPaths): string =>
      join(paths.secretsDir, "relay-node-secret");

    it("persists a freshly issued node secret (0600) and strips it from the enrollment", async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), "relay-node-secret-"));
      try {
        const paths = buildPaths(tempRoot);
        const captured: CapturedAuthRequest[] = [];
        let issued: Response | null = null;
        const service = buildService(paths, async (url, init) => {
          issued ??= await withNodeSecret(
            httpResponse("pilot.relay.sovereign-ai-node.com"),
            "issued-node-secret",
          );
          return capture(captured, () => issued as Response)(url, init);
        });
        stubRuntimeConfig(service, null);
        stubStableId(service, "stable-machine-id");

        const enrollment = await invoke(service, {
          controlUrl: "https://relay.sovereign-ai-node.com",
        });

        // First enrollment: the node has no secret yet, so no bearer is sent.
        expect(captured).toHaveLength(1);
        expect(captured[0]?.authorization).toBe("");
        // The secret is persisted 0600 and NOT part of the returned enrollment
        // (so runtime config / job records can never capture it).
        await expect(readFile(secretPath(paths), "utf8")).resolves.toBe("issued-node-secret\n");
        expect((await stat(secretPath(paths))).mode & 0o777).toBe(0o600);
        expect(enrollment).not.toHaveProperty("nodeSecret");
        expect(JSON.stringify(enrollment)).not.toContain("issued-node-secret");
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("sends the persisted secret as a bearer token on a later enrollment", async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), "relay-node-secret-"));
      try {
        const paths = buildPaths(tempRoot);
        await mkdir(paths.secretsDir, { recursive: true });
        await writeFile(secretPath(paths), "persisted-node-secret\n", "utf8");
        const captured: CapturedAuthRequest[] = [];
        const service = buildService(
          paths,
          capture(captured, () => httpResponse("pilot.relay.sovereign-ai-node.com")),
        );
        stubRuntimeConfig(service, null);
        stubStableId(service, "stable-machine-id");

        await invoke(service, { controlUrl: "https://relay.sovereign-ai-node.com" });

        expect(captured).toHaveLength(1);
        expect(captured[0]?.authorization).toBe("Bearer persisted-node-secret");
        // An unchanged re-enroll issues no new secret; the file is untouched.
        await expect(readFile(secretPath(paths), "utf8")).resolves.toBe("persisted-node-secret\n");
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("reads the secret from the resolved fallback secrets dir too", async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), "relay-node-secret-"));
      try {
        const paths = buildPaths(tempRoot);
        const fallback = join(tempRoot, "fallback-secrets");
        await mkdir(fallback, { recursive: true });
        await writeFile(join(fallback, "relay-node-secret"), "fallback-secret\n", "utf8");
        const captured: CapturedAuthRequest[] = [];
        const service = buildService(
          paths,
          capture(captured, () => httpResponse("pilot.relay.sovereign-ai-node.com")),
        );
        (service as unknown as { resolvedSecretsDir: string | null }).resolvedSecretsDir = fallback;
        stubRuntimeConfig(service, null);
        stubStableId(service, "stable-machine-id");

        await invoke(service, { controlUrl: "https://relay.sovereign-ai-node.com" });

        expect(captured[0]?.authorization).toBe("Bearer fallback-secret");
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("fails without retry on 401 and tells the operator to re-key the node", async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), "relay-node-secret-"));
      try {
        const captured: CapturedAuthRequest[] = [];
        const service = buildService(
          buildPaths(tempRoot),
          capture(captured, () => relayError(401, "NODE_SECRET_REQUIRED")),
        );
        stubRuntimeConfig(service, null);
        stubStableId(service, "stable-machine-id");

        await expect(
          invoke(service, { controlUrl: "https://relay.sovereign-ai-node.com" }),
        ).rejects.toMatchObject({
          code: "RELAY_NODE_SECRET_REJECTED",
          retryable: false,
          message: expect.stringContaining("/etc/sovereign-node/secrets/relay-node-secret"),
          details: { status: 401, relayCode: "NODE_SECRET_REQUIRED" },
        });
        expect(captured).toHaveLength(1);
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("fails without retry on 429", async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), "relay-node-secret-"));
      try {
        const captured: CapturedAuthRequest[] = [];
        const service = buildService(
          buildPaths(tempRoot),
          capture(captured, () => relayError(429)),
        );
        stubRuntimeConfig(service, null);
        stubStableId(service, "stable-machine-id");

        await expect(
          invoke(service, { controlUrl: "https://relay.sovereign-ai-node.com" }),
        ).rejects.toMatchObject({ code: "RELAY_THROTTLED", retryable: true });
        expect(captured).toHaveLength(1);
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("fails without retry on 409 SLUG_TAKEN for an operator-chosen name", async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), "relay-node-secret-"));
      try {
        const captured: CapturedAuthRequest[] = [];
        const service = buildService(
          buildPaths(tempRoot),
          capture(captured, () => relayError(409, "SLUG_TAKEN")),
        );
        stubRuntimeConfig(service, null);

        await expect(
          invoke(service, {
            controlUrl: "https://relay.example.org",
            enrollmentToken: "custom-token",
            requestedSlug: "my-node",
          }),
        ).rejects.toMatchObject({
          code: "RELAY_SLUG_TAKEN",
          retryable: false,
          details: { requestedSlug: "my-node" },
        });
        expect(captured).toHaveLength(1);
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("still regenerates on 409 SLUG_TAKEN for a generated public name", async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), "relay-node-secret-"));
      try {
        const captured: CapturedAuthRequest[] = [];
        const service = buildService(
          buildPaths(tempRoot),
          capture(captured, (request) =>
            captured.length === 1
              ? relayError(409, "SLUG_TAKEN")
              : httpResponse(`${String(request.body.requestedSlug)}.relay.sovereign-ai-node.com`),
          ),
        );
        stubRuntimeConfig(service, null);
        stubStableId(service, "stable-machine-id");

        const enrollment = await invoke(service, {
          controlUrl: "https://relay.sovereign-ai-node.com",
        });

        expect(captured).toHaveLength(2);
        expect(captured[0]?.body.requestedSlug).not.toBe(captured[1]?.body.requestedSlug);
        expect(enrollment.hostname).toBe(
          `${String(captured[1]?.body.requestedSlug)}.relay.sovereign-ai-node.com`,
        );
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("persists a secret issued on a legacy refresh even when the node stays legacy", async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), "relay-node-secret-"));
      try {
        const paths = buildPaths(tempRoot);
        const captured: CapturedAuthRequest[] = [];
        let adopted: Response | null = null;
        const service = buildService(paths, async (url, init) => {
          adopted ??= await withNodeSecret(
            httpResponse("example-node.relay.sovereign-ai-node.com"),
            "adopted-node-secret",
          );
          return capture(captured, () => adopted as Response)(url, init);
        });
        stubRuntimeConfig(service, legacyRuntimeConfig());
        stubSecret(service, "reused-tunnel-token");
        stubStableId(service, "stable-machine-id");

        const enrollment = await invoke(service, {
          controlUrl: "https://relay.sovereign-ai-node.com",
        });

        // Relay adopted the legacy record and issued the secret, but returned
        // http ⇒ keep-legacy. The secret must still be kept for the next call.
        expect(captured).toHaveLength(1);
        expect(captured[0]?.authorization).toBe("");
        expect(enrollment.tunnel.type).toBe("http");
        await expect(readFile(secretPath(paths), "utf8")).resolves.toBe("adopted-node-secret\n");
        expect(JSON.stringify(enrollment)).not.toContain("adopted-node-secret");
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("sends the bearer on a legacy refresh and strips a rotated secret from the result", async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), "relay-node-secret-"));
      try {
        const paths = buildPaths(tempRoot);
        await mkdir(paths.secretsDir, { recursive: true });
        await writeFile(secretPath(paths), "persisted-node-secret\n", "utf8");
        const captured: CapturedAuthRequest[] = [];
        let refreshed: Response | null = null;
        const service = buildService(paths, async (url, init) => {
          refreshed ??= await withNodeSecret(
            passthroughResponse("example-node.relay.sovereign-ai-node.com"),
            "rotated-node-secret",
          );
          return capture(captured, () => refreshed as Response)(url, init);
        });
        stubRuntimeConfig(service, legacyRuntimeConfig());
        stubSecret(service, "reused-tunnel-token");
        stubStableId(service, "stable-machine-id");

        const enrollment = await invoke(service, {
          controlUrl: "https://relay.sovereign-ai-node.com",
        });

        expect(captured[0]?.authorization).toBe("Bearer persisted-node-secret");
        expect(enrollment.tunnel.type).toBe("https");
        expect(enrollment).not.toHaveProperty("nodeSecret");
        await expect(readFile(secretPath(paths), "utf8")).resolves.toBe("rotated-node-secret\n");
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("keeps the legacy enrollment on a 401 refresh but logs the re-key instruction", async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), "relay-node-secret-"));
      try {
        const captured: CapturedAuthRequest[] = [];
        const service = buildService(
          buildPaths(tempRoot),
          capture(captured, () => relayError(401, "NODE_SECRET_INVALID")),
        );
        const errors: string[] = [];
        vi.spyOn(
          (service as unknown as { logger: { error: (...args: unknown[]) => void } }).logger,
          "error",
        ).mockImplementation((...args: unknown[]) => {
          errors.push(String(args[1]));
        });
        stubRuntimeConfig(service, legacyRuntimeConfig());
        stubSecret(service, "reused-tunnel-token");
        stubStableId(service, "stable-machine-id");

        const enrollment = await invoke(service, {
          controlUrl: "https://relay.sovereign-ai-node.com",
        });

        expect(captured).toHaveLength(1);
        expect(enrollment.tunnel.type).toBe("http");
        expect(enrollment.tunnel.token).toBe("reused-tunnel-token");
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain("re-keyed");
        expect(errors[0]).toContain("/etc/sovereign-node/secrets/relay-node-secret");
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });
  });
});

describe("resolveStableInstallationId", () => {
  const buildPaths = (tempRoot: string): SovereignPaths => ({
    configPath: join(tempRoot, "etc", "sovereign-node.json5"),
    secretsDir: join(tempRoot, "etc", "secrets"),
    stateDir: join(tempRoot, "var", "lib"),
    logsDir: join(tempRoot, "var", "log"),
    installJobsDir: join(tempRoot, "install-jobs"),
    openclawServiceHome: join(tempRoot, "openclaw-home"),
    provenancePath: join(tempRoot, "install-provenance.json"),
    backupsDir: join(tempRoot, "backups"),
  });

  const unusedDeps = {
    openclawBootstrapper: {
      refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
      detectInstalled: async () => null,
      ensureInstalled: async () => ({
        binaryPath: "/usr/local/bin/openclaw",
        version: "test",
        installMethod: "install_sh" as const,
      }),
    },
    openclawGatewayServiceManager: {
      install: async () => {},
      start: async () => {},
      restart: async () => {},
    },
    preflightChecker: {
      run: async () => ({
        mode: "bundled_matrix" as const,
        overall: "pass" as const,
        checks: [],
        recommendedActions: [],
      }),
    },
    imapTester: {
      test: async () => {
        throw new Error("not used");
      },
    },
    matrixProvisioner: {
      provision: async () => {
        throw new Error("not used");
      },
      bootstrapAccounts: async () => {
        throw new Error("not used");
      },
      bootstrapRoom: async () => {
        throw new Error("not used");
      },
      test: async () => {
        throw new Error("not used");
      },
    },
  };

  const buildService = (paths: SovereignPaths): RealInstallerService =>
    new RealInstallerService(createLogger(), paths, {
      ...unusedDeps,
    } as ConstructorParameters<typeof RealInstallerService>[2]);

  const call = (service: RealInstallerService): Promise<string> =>
    (
      service as unknown as { resolveStableInstallationId(): Promise<string> }
    ).resolveStableInstallationId();

  const setMachineIdPaths = (service: RealInstallerService, paths: readonly string[]): void => {
    (service as unknown as { machineIdCandidatePaths: readonly string[] }).machineIdCandidatePaths =
      paths;
  };

  it("reads /etc/machine-id when present and memoises it", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-stableid-test-"));
    try {
      const machineIdPath = join(tempRoot, "machine-id");
      await writeFile(machineIdPath, "abc123def456\n", "utf8");
      const service = buildService(buildPaths(tempRoot));
      setMachineIdPaths(service, [machineIdPath]);

      const first = await call(service);
      expect(first).toBe("abc123def456");

      // Memoised: a later read of a different file is ignored.
      await writeFile(machineIdPath, "changed\n", "utf8");
      const second = await call(service);
      expect(second).toBe("abc123def456");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("skips empty machine-id files and falls through to the next candidate", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-stableid-test-"));
    try {
      const emptyPath = join(tempRoot, "empty-machine-id");
      const realPath = join(tempRoot, "real-machine-id");
      await writeFile(emptyPath, "   \n", "utf8");
      await writeFile(realPath, "second-source-id\n", "utf8");
      const service = buildService(buildPaths(tempRoot));
      setMachineIdPaths(service, [emptyPath, realPath]);

      expect(await call(service)).toBe("second-source-id");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("generates and persists a stable id when no machine-id is available", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-stableid-test-"));
    try {
      const service = buildService(buildPaths(tempRoot));
      setMachineIdPaths(service, [join(tempRoot, "does-not-exist")]);

      const first = await call(service);
      expect(first).toMatch(/^inst_/);

      // Persisted to disk under the state dir.
      const persisted = (
        await readFile(join(buildPaths(tempRoot).stateDir, "relay", "installation-id"), "utf8")
      ).trim();
      expect(persisted).toBe(first);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reuses a previously persisted generated id across fresh service instances", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-stableid-test-"));
    try {
      const paths = buildPaths(tempRoot);
      const missing = [join(tempRoot, "does-not-exist")];

      const first = buildService(paths);
      setMachineIdPaths(first, missing);
      const id = await call(first);

      // A brand-new service instance (no in-memory cache) reads the persisted id.
      const second = buildService(paths);
      setMachineIdPaths(second, missing);
      expect(await call(second)).toBe(id);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("still returns a generated id when it cannot be persisted", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "relay-stableid-test-"));
    try {
      const paths = buildPaths(tempRoot);
      // Pre-create state-dir/relay as a FILE so mkdir of that directory fails and
      // the persist step throws (exercising the warn-and-continue fallback).
      await mkdir(paths.stateDir, { recursive: true });
      await writeFile(join(paths.stateDir, "relay"), "blocker", "utf8");

      const service = buildService(paths);
      setMachineIdPaths(service, [join(tempRoot, "does-not-exist")]);

      const id = await call(service);
      expect(id).toMatch(/^inst_/);
      // Memoised even though persistence failed.
      expect(await call(service)).toBe(id);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("RealInstallerService.resolveServiceUserHome", () => {
  const buildPaths = (): SovereignPaths => ({
    configPath: "/etc/sovereign-node/sovereign-node.json5",
    secretsDir: "/etc/sovereign-node/secrets",
    stateDir: "/var/lib/sovereign-node",
    logsDir: "/var/log/sovereign-node",
    installJobsDir: "/var/lib/sovereign-node/install-jobs",
    openclawServiceHome: "/var/lib/sovereign-node/openclaw-home",
    provenancePath: "/var/lib/sovereign-node/install-provenance.json",
    backupsDir: "/var/lib/sovereign-node/backups",
  });

  const buildService = (
    execRun: ((input: ExecInput) => Promise<ExecResult>) | null,
  ): RealInstallerService =>
    new RealInstallerService(createLogger(), buildPaths(), {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async (opts): Promise<OpenClawInstallInfo> => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async (): Promise<BundledMatrixProvisionResult> => {
          throw new Error("unexpected provision call");
        },
        bootstrapAccounts: async () => {
          throw new Error("unexpected bootstrapAccounts call");
        },
        bootstrapRoom: async () => {
          throw new Error("unexpected bootstrapRoom call");
        },
        test: async (req) => ({ ok: true, homeserverUrl: req.publicBaseUrl, checks: [] }),
      },
      ...(execRun === null ? {} : { execRunner: { run: execRun } }),
    });

  const callResolve = (service: RealInstallerService, user: string): Promise<string | null> =>
    (
      service as unknown as {
        resolveServiceUserHome: (serviceUser: string) => Promise<string | null>;
      }
    ).resolveServiceUserHome(user);

  it("returns null for root or empty service users without invoking getent", async () => {
    const calls: string[] = [];
    const service = buildService(async (input) => {
      calls.push([input.command, ...(input.args ?? [])].join(" "));
      return { command: "", exitCode: 0, stdout: "", stderr: "" };
    });
    expect(await callResolve(service, "root")).toBeNull();
    expect(await callResolve(service, "   ")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("returns null when no exec runner is configured", async () => {
    const service = buildService(null);
    expect(await callResolve(service, "sovereign-node")).toBeNull();
  });

  it("parses the home directory (field 6) from getent passwd output", async () => {
    const service = buildService(async (input) => {
      expect([input.command, ...(input.args ?? [])].join(" ")).toBe("getent passwd sovereign-node");
      return {
        command: "getent passwd sovereign-node",
        exitCode: 0,
        stdout: "sovereign-node:x:998:998::/var/lib/sovereign-node:/usr/sbin/nologin\n",
        stderr: "",
      };
    });
    expect(await callResolve(service, "sovereign-node")).toBe("/var/lib/sovereign-node");
  });

  it("returns null when getent exits non-zero", async () => {
    const service = buildService(async () => ({
      command: "getent",
      exitCode: 2,
      stdout: "",
      stderr: "",
    }));
    expect(await callResolve(service, "sovereign-node")).toBeNull();
  });

  it("returns null when the passwd entry has no home field", async () => {
    const service = buildService(async () => ({
      command: "getent",
      exitCode: 0,
      stdout: "sovereign-node:x:998:998\n",
      stderr: "",
    }));
    expect(await callResolve(service, "sovereign-node")).toBeNull();
  });

  it("returns null when the exec runner throws", async () => {
    const service = buildService(async () => {
      throw new Error("boom");
    });
    expect(await callResolve(service, "sovereign-node")).toBeNull();
  });
});

// #232: bot-declared units get the service user's npm prefix bin dir on PATH
// — the directory ensureLobsterCliInstalled installs into — so they can exec
// `lobster` by bare name. Before this nothing bridged the manifest's literal
// PATH and the install location, and mail-sentinel's semantic review failed
// with `spawn lobster ENOENT` wherever lobster lived only in that prefix.
describe("RealInstallerService bot unit PATH carries the service npm prefix (#232)", () => {
  const buildPaths = (): SovereignPaths => ({
    configPath: "/etc/sovereign-node/sovereign-node.json5",
    secretsDir: "/etc/sovereign-node/secrets",
    stateDir: "/var/lib/sovereign-node",
    logsDir: "/var/log/sovereign-node",
    installJobsDir: "/var/lib/sovereign-node/install-jobs",
    openclawServiceHome: "/var/lib/sovereign-node/openclaw-home",
    provenancePath: "/var/lib/sovereign-node/install-provenance.json",
    backupsDir: "/var/lib/sovereign-node/backups",
  });

  const buildService = (
    execRun: ((input: ExecInput) => Promise<ExecResult>) | null,
  ): RealInstallerService =>
    new RealInstallerService(createLogger(), buildPaths(), {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async (opts): Promise<OpenClawInstallInfo> => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async (): Promise<BundledMatrixProvisionResult> => {
          throw new Error("unexpected provision call");
        },
        bootstrapAccounts: async () => {
          throw new Error("unexpected bootstrapAccounts call");
        },
        bootstrapRoom: async () => {
          throw new Error("unexpected bootstrapRoom call");
        },
        test: async (req) => ({ ok: true, homeserverUrl: req.publicBaseUrl, checks: [] }),
      },
      ...(execRun === null ? {} : { execRunner: { run: execRun } }),
    });

  type Internals = {
    resolveHostResourceEnvironmentValue: (
      context: { serviceNpmBinDir?: string },
      key: string,
      value: string,
    ) => string;
    resolveServiceNpmBinDir: (runtimeConfig: RuntimeConfig) => Promise<string | undefined>;
    renderSystemdServiceResource: (
      context: {
        serviceNpmBinDir?: string;
        agent: { workspace: string };
        sandboxPrograms: readonly string[];
      },
      resource: Record<string, unknown>,
    ) => string;
  };
  const internalsOf = (service: RealInstallerService): Internals => service as unknown as Internals;

  const systemPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const npmBin = "/var/lib/sovereign-node/.npm-global/bin";

  it("prepends the service npm bin dir to a declared PATH, once", () => {
    const { resolveHostResourceEnvironmentValue } = internalsOf(buildService(null));
    const context = { serviceNpmBinDir: npmBin };
    // Pure function of (context, key, value); no `this` involved.
    expect(resolveHostResourceEnvironmentValue(context, "PATH", systemPath)).toBe(
      `${npmBin}:${systemPath}`,
    );
    // Already present (anywhere) → unchanged, no duplicate.
    expect(
      resolveHostResourceEnvironmentValue(context, "PATH", `/opt/bin:${npmBin}:/usr/bin`),
    ).toBe(`/opt/bin:${npmBin}:/usr/bin`);
    // Empty segments are dropped rather than turned into ".".
    expect(resolveHostResourceEnvironmentValue(context, "PATH", "/usr/bin::/bin")).toBe(
      `${npmBin}:/usr/bin:/bin`,
    );
  });

  it("leaves non-PATH variables and contexts without a resolved dir alone", () => {
    const { resolveHostResourceEnvironmentValue } = internalsOf(buildService(null));
    expect(
      resolveHostResourceEnvironmentValue({ serviceNpmBinDir: npmBin }, "HOME", "/srv/home"),
    ).toBe("/srv/home");
    expect(resolveHostResourceEnvironmentValue({}, "PATH", systemPath)).toBe(systemPath);
  });

  it("resolves the dir from the configured service user's passwd home", async () => {
    const service = buildService(async (input) => {
      expect([input.command, ...(input.args ?? [])].join(" ")).toBe("getent passwd sovereign-node");
      return {
        command: "getent passwd sovereign-node",
        exitCode: 0,
        stdout: "sovereign-node:x:998:998::/var/lib/sovereign-node:/usr/sbin/nologin\n",
        stderr: "",
      };
    });
    const runtimeConfig = {
      openclaw: { serviceUser: "sovereign-node", serviceGroup: "sovereign-node" },
    } as unknown as RuntimeConfig;
    const previousUser = process.env.SOVEREIGN_NODE_SERVICE_USER;
    const previousGroup = process.env.SOVEREIGN_NODE_SERVICE_GROUP;
    delete process.env.SOVEREIGN_NODE_SERVICE_USER;
    delete process.env.SOVEREIGN_NODE_SERVICE_GROUP;
    try {
      expect(await internalsOf(service).resolveServiceNpmBinDir(runtimeConfig)).toBe(npmBin);
    } finally {
      if (previousUser !== undefined) process.env.SOVEREIGN_NODE_SERVICE_USER = previousUser;
      if (previousGroup !== undefined) process.env.SOVEREIGN_NODE_SERVICE_GROUP = previousGroup;
    }
  });

  it("renders the mail-sentinel scan unit with the npm bin dir ahead of the declared PATH", () => {
    const internals = internalsOf(buildService(null));
    const resource = {
      id: "scan-service",
      kind: "systemdService",
      spec: {
        name: "sovereign-mail-sentinel-scan.service",
        description: "Sovereign Mail Sentinel Scan mail-sentinel",
        after: ["network-online.target"],
        wants: ["network-online.target"],
        type: "oneshot",
        user: "sovereign-node",
        group: "sovereign-node",
        workingDirectory: "/var/lib/sovereign-node/mail-sentinel/workspace",
        environment: {
          HOME: "/var/lib/sovereign-node/openclaw-home",
          PATH: systemPath,
        },
        execStart: ["/usr/bin/env", "node", "bin/mail-sentinel.js", "scan"],
        timeoutStartSec: 300,
        wantedBy: [],
        desiredState: { enabled: false, active: false },
      },
    };
    const sandboxContext = {
      agent: { workspace: "/var/lib/sovereign-node/mail-sentinel/workspace" },
      sandboxPrograms: ["/usr/bin/node"],
    };
    const rendered = internals.renderSystemdServiceResource(
      { ...sandboxContext, serviceNpmBinDir: npmBin },
      resource,
    );
    expect(rendered).toContain(`Environment=PATH=${npmBin}:${systemPath}\n`);
    expect(rendered).toContain("Environment=HOME=/var/lib/sovereign-node/openclaw-home\n");
    // Without a resolved dir the manifest's literal PATH is rendered verbatim.
    expect(internals.renderSystemdServiceResource(sandboxContext, resource)).toContain(
      `Environment=PATH=${systemPath}\n`,
    );
  });
});

describe("ensureMatrixCryptoRuntimeWritable (issue #207)", () => {
  const buildPaths = (tempRoot: string): SovereignPaths => ({
    configPath: join(tempRoot, "etc", "sovereign-node.json5"),
    secretsDir: join(tempRoot, "etc", "secrets"),
    stateDir: join(tempRoot, "var", "lib"),
    logsDir: join(tempRoot, "var", "log"),
    installJobsDir: join(tempRoot, "install-jobs"),
    openclawServiceHome: join(tempRoot, "openclaw-home"),
    provenancePath: join(tempRoot, "install-provenance.json"),
    backupsDir: join(tempRoot, "backups"),
  });

  const baseDeps = (
    execRun: (input: ExecInput) => Promise<ExecResult>,
  ): ConstructorParameters<typeof RealInstallerService>[2] =>
    ({
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => null,
        ensureInstalled: async () => {
          throw new Error("not used");
        },
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => ({
          ok: true,
          mode: "bundled_matrix" as const,
          overall: "pass" as const,
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async () => {
          throw new Error("not used");
        },
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({
          ok: true,
          homeserverUrl: "https://matrix.example.org",
          checks: [],
        }),
      },
      execRunner: { run: execRun },
    }) as ConstructorParameters<typeof RealInstallerService>[2];

  const cryptoRelPath = join(
    "openclaw",
    "extensions",
    "matrix",
    "node_modules",
    "@matrix-org",
    "matrix-sdk-crypto-nodejs",
  );

  const invoke = (service: RealInstallerService, runtimeConfig?: RuntimeConfig): Promise<void> =>
    (
      service as unknown as {
        ensureMatrixCryptoRuntimeWritable(config?: RuntimeConfig): Promise<void>;
      }
    ).ensureMatrixCryptoRuntimeWritable(runtimeConfig);

  const withGlobalRoot = async (root: string, fn: () => Promise<void>): Promise<void> => {
    const prior = process.env.SOVEREIGN_NODE_OPENCLAW_GLOBAL_ROOT;
    process.env.SOVEREIGN_NODE_OPENCLAW_GLOBAL_ROOT = root;
    try {
      await fn();
    } finally {
      if (prior === undefined) {
        delete process.env.SOVEREIGN_NODE_OPENCLAW_GLOBAL_ROOT;
      } else {
        process.env.SOVEREIGN_NODE_OPENCLAW_GLOBAL_ROOT = prior;
      }
    }
  };

  const spyGetuid = (value: number) =>
    typeof process.getuid === "function"
      ? vi
          .spyOn(process as typeof process & { getuid: () => number }, "getuid")
          .mockImplementation(() => value)
      : null;

  it("no-ops when the crypto dir is absent", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "crypto-writable-test-"));
    const calls: string[] = [];
    const service = new RealInstallerService(
      createLogger(),
      buildPaths(tempRoot),
      baseDeps(async ({ command, args }) => {
        calls.push([command, ...(args ?? [])].join(" "));
        return { command, exitCode: 0, stdout: "", stderr: "" };
      }),
    );
    const getuidMock = spyGetuid(0);
    try {
      // No crypto dir created under the env-overridden global root.
      await withGlobalRoot(tempRoot, async () => {
        await expect(invoke(service)).resolves.toBeUndefined();
      });
      // No chown / npm root attempted.
      expect(calls).toEqual([]);
    } finally {
      getuidMock?.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("no-ops when process uid/gid are unavailable", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "crypto-writable-test-"));
    const cryptoDir = join(tempRoot, cryptoRelPath);
    await mkdir(cryptoDir, { recursive: true });
    const calls: string[] = [];
    const service = new RealInstallerService(
      createLogger(),
      buildPaths(tempRoot),
      baseDeps(async ({ command, args }) => {
        calls.push([command, ...(args ?? [])].join(" "));
        return { command, exitCode: 0, stdout: "", stderr: "" };
      }),
    );
    // Simulate a non-POSIX platform where process.getuid is not a function.
    const proc = process as unknown as { getuid?: unknown; getgid?: unknown };
    const priorGetuid = proc.getuid;
    const priorGetgid = proc.getgid;
    proc.getuid = undefined;
    proc.getgid = undefined;
    try {
      await withGlobalRoot(tempRoot, async () => {
        await expect(invoke(service)).resolves.toBeUndefined();
      });
      // Bailed before resolving ownership / chowning.
      expect(calls).toEqual([]);
    } finally {
      proc.getuid = priorGetuid;
      proc.getgid = priorGetgid;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("warns and never throws when sudo cannot run because no exec runner is configured", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "crypto-writable-test-"));
    const cryptoDir = join(tempRoot, cryptoRelPath);
    await mkdir(cryptoDir, { recursive: true });
    // Build the service WITHOUT an execRunner so the non-root sudo path hits
    // the "exec runner unavailable" guard. The env override means no exec is
    // needed to resolve the global root.
    const depsNoRunner = baseDeps(async ({ command }) => ({
      command,
      exitCode: 0,
      stdout: "",
      stderr: "",
    })) as Record<string, unknown>;
    delete depsNoRunner.execRunner;
    const service = new RealInstallerService(
      createLogger(),
      buildPaths(tempRoot),
      depsNoRunner as ConstructorParameters<typeof RealInstallerService>[2],
    );
    const getuidMock = spyGetuid(1234);
    try {
      await withGlobalRoot(tempRoot, async () => {
        await expect(invoke(service)).resolves.toBeUndefined();
      });
    } finally {
      getuidMock?.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("no-ops when the crypto path exists but is not a directory", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "crypto-writable-test-"));
    const cryptoDir = join(tempRoot, cryptoRelPath);
    await mkdir(dirname(cryptoDir), { recursive: true });
    await writeFile(cryptoDir, "not-a-dir", "utf8");
    const service = new RealInstallerService(
      createLogger(),
      buildPaths(tempRoot),
      baseDeps(async ({ command }) => ({ command, exitCode: 0, stdout: "", stderr: "" })),
    );
    const getuidMock = spyGetuid(0);
    try {
      await withGlobalRoot(tempRoot, async () => {
        await expect(invoke(service)).resolves.toBeUndefined();
      });
    } finally {
      getuidMock?.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("warns and skips when stat fails with a non-ENOENT error", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "crypto-writable-test-"));
    // Make a PARENT of the crypto dir a regular file so stat() of the crypto
    // path raises ENOTDIR (a non-ENOENT error) -> the warn-and-skip branch.
    const matrixExtDir = join(tempRoot, "openclaw", "extensions", "matrix");
    await mkdir(dirname(matrixExtDir), { recursive: true });
    await writeFile(matrixExtDir, "blocker", "utf8");
    const calls: string[] = [];
    const service = new RealInstallerService(
      createLogger(),
      buildPaths(tempRoot),
      baseDeps(async ({ command, args }) => {
        calls.push([command, ...(args ?? [])].join(" "));
        return { command, exitCode: 0, stdout: "", stderr: "" };
      }),
    );
    const getuidMock = spyGetuid(0);
    try {
      await withGlobalRoot(tempRoot, async () => {
        await expect(invoke(service)).resolves.toBeUndefined();
      });
      // Bailed before resolving ownership / chowning.
      expect(calls).toEqual([]);
    } finally {
      getuidMock?.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("does a direct chown to the resolved service uid:gid when running as root", async () => {
    if (typeof process.getuid !== "function" || typeof process.getgid !== "function") {
      return; // platform without uid/gid; root branch is not exercisable here
    }
    // Resolve the real uid/gid of this test process BEFORE mocking getuid, so
    // the helper's direct node:fs chown(2) actually succeeds (a no-op chown to
    // the current owner) and we exercise the root branch end-to-end.
    const realUid = process.getuid();
    const realGid = process.getgid();
    const tempRoot = await mkdtemp(join(tmpdir(), "crypto-writable-test-"));
    const cryptoDir = join(tempRoot, cryptoRelPath);
    await mkdir(cryptoDir, { recursive: true });
    const priorServiceUser = process.env.SOVEREIGN_NODE_SERVICE_USER;
    const priorServiceGroup = process.env.SOVEREIGN_NODE_SERVICE_GROUP;
    process.env.SOVEREIGN_NODE_SERVICE_USER = "gateway-user";
    process.env.SOVEREIGN_NODE_SERVICE_GROUP = "gateway-user";
    const calls: string[] = [];
    const service = new RealInstallerService(
      createLogger(),
      buildPaths(tempRoot),
      baseDeps(async ({ command, args }) => {
        const serialized = [command, ...(args ?? [])].join(" ");
        calls.push(serialized);
        if (serialized === "getent passwd gateway-user") {
          return {
            command: serialized,
            exitCode: 0,
            stdout: `gateway-user:x:${realUid}:${realGid}::/home/gateway-user:/bin/bash\n`,
            stderr: "",
          };
        }
        return { command: serialized, exitCode: 1, stdout: "", stderr: "unexpected" };
      }),
    );
    const getuidMock = spyGetuid(0);
    try {
      await withGlobalRoot(tempRoot, async () => {
        await expect(invoke(service)).resolves.toBeUndefined();
      });
      // Resolved the service identity via getent (root branch) and used a
      // direct fs chown -- no sudo was issued.
      expect(calls).toEqual(["getent passwd gateway-user"]);
      expect(calls.some((c) => c.startsWith("sudo "))).toBe(false);
      await expect(stat(cryptoDir)).resolves.toBeDefined();
    } finally {
      getuidMock?.mockRestore();
      if (priorServiceUser === undefined) delete process.env.SOVEREIGN_NODE_SERVICE_USER;
      else process.env.SOVEREIGN_NODE_SERVICE_USER = priorServiceUser;
      if (priorServiceGroup === undefined) delete process.env.SOVEREIGN_NODE_SERVICE_GROUP;
      else process.env.SOVEREIGN_NODE_SERVICE_GROUP = priorServiceGroup;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("warns but never throws when the root direct chown fails", async () => {
    if (typeof process.getuid !== "function") {
      return;
    }
    const tempRoot = await mkdtemp(join(tmpdir(), "crypto-writable-test-"));
    const cryptoDir = join(tempRoot, cryptoRelPath);
    await mkdir(cryptoDir, { recursive: true });
    const priorServiceUser = process.env.SOVEREIGN_NODE_SERVICE_USER;
    const priorServiceGroup = process.env.SOVEREIGN_NODE_SERVICE_GROUP;
    process.env.SOVEREIGN_NODE_SERVICE_USER = "gateway-user";
    process.env.SOVEREIGN_NODE_SERVICE_GROUP = "gateway-user";
    const service = new RealInstallerService(
      createLogger(),
      buildPaths(tempRoot),
      baseDeps(async ({ command, args }) => {
        const serialized = [command, ...(args ?? [])].join(" ");
        if (serialized === "getent passwd gateway-user") {
          // A bogus high uid:gid the unprivileged test process cannot chown to
          // -> real fs chown(2) raises EPERM, which the helper warns on.
          return {
            command: serialized,
            exitCode: 0,
            stdout: "gateway-user:x:65530:65530::/home/gateway-user:/bin/bash\n",
            stderr: "",
          };
        }
        return { command: serialized, exitCode: 1, stdout: "", stderr: "unexpected" };
      }),
    );
    const getuidMock = spyGetuid(0);
    try {
      await withGlobalRoot(tempRoot, async () => {
        await expect(invoke(service)).resolves.toBeUndefined();
      });
      await expect(stat(cryptoDir)).resolves.toBeDefined();
    } finally {
      getuidMock?.mockRestore();
      if (priorServiceUser === undefined) delete process.env.SOVEREIGN_NODE_SERVICE_USER;
      else process.env.SOVEREIGN_NODE_SERVICE_USER = priorServiceUser;
      if (priorServiceGroup === undefined) delete process.env.SOVEREIGN_NODE_SERVICE_GROUP;
      else process.env.SOVEREIGN_NODE_SERVICE_GROUP = priorServiceGroup;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("leaves the dir untouched when running as root but service ownership cannot be resolved", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "crypto-writable-test-"));
    const cryptoDir = join(tempRoot, cryptoRelPath);
    await mkdir(cryptoDir, { recursive: true });
    const priorServiceUser = process.env.SOVEREIGN_NODE_SERVICE_USER;
    const priorServiceGroup = process.env.SOVEREIGN_NODE_SERVICE_GROUP;
    process.env.SOVEREIGN_NODE_SERVICE_USER = "ghost-user";
    process.env.SOVEREIGN_NODE_SERVICE_GROUP = "ghost-user";
    const calls: string[] = [];
    const service = new RealInstallerService(
      createLogger(),
      buildPaths(tempRoot),
      baseDeps(async ({ command, args }) => {
        const serialized = [command, ...(args ?? [])].join(" ");
        calls.push(serialized);
        // getent passwd fails -> ownership resolves to null.
        return { command: serialized, exitCode: 2, stdout: "", stderr: "no such user" };
      }),
    );
    const getuidMock = spyGetuid(0);
    try {
      await withGlobalRoot(tempRoot, async () => {
        await expect(invoke(service)).resolves.toBeUndefined();
      });
      expect(calls).toContain("getent passwd ghost-user");
    } finally {
      getuidMock?.mockRestore();
      if (priorServiceUser === undefined) delete process.env.SOVEREIGN_NODE_SERVICE_USER;
      else process.env.SOVEREIGN_NODE_SERVICE_USER = priorServiceUser;
      if (priorServiceGroup === undefined) delete process.env.SOVEREIGN_NODE_SERVICE_GROUP;
      else process.env.SOVEREIGN_NODE_SERVICE_GROUP = priorServiceGroup;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reclaims the crypto dir through the ownership helper when non-root", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "crypto-writable-test-"));
    const cryptoDir = join(tempRoot, cryptoRelPath);
    await mkdir(cryptoDir, { recursive: true });
    const calls: string[] = [];
    const service = new RealInstallerService(
      createLogger(),
      buildPaths(tempRoot),
      baseDeps(async ({ command, args }) => {
        const serialized = [command, ...(args ?? [])].join(" ");
        calls.push(serialized);
        return { command: serialized, exitCode: 0, stdout: "", stderr: "" };
      }),
    );
    const getuidMock = spyGetuid(1234);
    const getgidMock =
      typeof process.getgid === "function"
        ? vi
            .spyOn(process as typeof process & { getgid: () => number }, "getgid")
            .mockImplementation(() => 4321)
        : null;
    try {
      await withGlobalRoot(tempRoot, async () => {
        await expect(invoke(service)).resolves.toBeUndefined();
      });
      expect(calls).toContain(`sudo -n ${RECLAIM_OWNERSHIP_HELPER_PATH} ${cryptoDir}`);
    } finally {
      getuidMock?.mockRestore();
      getgidMock?.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("warns but never throws when the non-root sudo chown fails", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "crypto-writable-test-"));
    const cryptoDir = join(tempRoot, cryptoRelPath);
    await mkdir(cryptoDir, { recursive: true });
    const service = new RealInstallerService(
      createLogger(),
      buildPaths(tempRoot),
      baseDeps(async ({ command, args }) => {
        const serialized = [command, ...(args ?? [])].join(" ");
        return {
          command: serialized,
          exitCode: 1,
          stdout: "",
          stderr: "sudo: a password is required",
        };
      }),
    );
    const getuidMock = spyGetuid(1234);
    try {
      await withGlobalRoot(tempRoot, async () => {
        await expect(invoke(service)).resolves.toBeUndefined();
      });
    } finally {
      getuidMock?.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("resolves the global root via `npm root -g` when no env override is set", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "crypto-writable-test-"));
    const cryptoDir = join(tempRoot, cryptoRelPath);
    await mkdir(cryptoDir, { recursive: true });
    const calls: string[] = [];
    const service = new RealInstallerService(
      createLogger(),
      buildPaths(tempRoot),
      baseDeps(async ({ command, args }) => {
        const serialized = [command, ...(args ?? [])].join(" ");
        calls.push(serialized);
        if (serialized === "npm root -g") {
          return { command: serialized, exitCode: 0, stdout: `${tempRoot}\n`, stderr: "" };
        }
        return { command: serialized, exitCode: 0, stdout: "", stderr: "" };
      }),
    );
    const priorOverride = process.env.SOVEREIGN_NODE_OPENCLAW_GLOBAL_ROOT;
    delete process.env.SOVEREIGN_NODE_OPENCLAW_GLOBAL_ROOT;
    const getuidMock = spyGetuid(1234);
    const getgidMock =
      typeof process.getgid === "function"
        ? vi
            .spyOn(process as typeof process & { getgid: () => number }, "getgid")
            .mockImplementation(() => 1234)
        : null;
    try {
      await expect(invoke(service)).resolves.toBeUndefined();
      expect(calls).toContain("npm root -g");
      expect(calls).toContain(`sudo -n ${RECLAIM_OWNERSHIP_HELPER_PATH} ${cryptoDir}`);
    } finally {
      getuidMock?.mockRestore();
      getgidMock?.mockRestore();
      if (priorOverride === undefined) delete process.env.SOVEREIGN_NODE_OPENCLAW_GLOBAL_ROOT;
      else process.env.SOVEREIGN_NODE_OPENCLAW_GLOBAL_ROOT = priorOverride;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("falls back to /usr/lib/node_modules when `npm root -g` yields nothing", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "crypto-writable-test-"));
    const calls: string[] = [];
    const service = new RealInstallerService(
      createLogger(),
      buildPaths(tempRoot),
      baseDeps(async ({ command, args }) => {
        const serialized = [command, ...(args ?? [])].join(" ");
        calls.push(serialized);
        if (serialized === "npm root -g") {
          return { command: serialized, exitCode: 0, stdout: "   \n", stderr: "" };
        }
        return { command: serialized, exitCode: 0, stdout: "", stderr: "" };
      }),
    );
    const priorOverride = process.env.SOVEREIGN_NODE_OPENCLAW_GLOBAL_ROOT;
    delete process.env.SOVEREIGN_NODE_OPENCLAW_GLOBAL_ROOT;
    const getuidMock = spyGetuid(1234);
    try {
      // /usr/lib/node_modules/.../matrix-sdk-crypto-nodejs is absent in tests,
      // so this resolves to the fallback root and then no-ops on the absent dir.
      await expect(invoke(service)).resolves.toBeUndefined();
      expect(calls).toEqual(["npm root -g"]);
    } finally {
      getuidMock?.mockRestore();
      if (priorOverride === undefined) delete process.env.SOVEREIGN_NODE_OPENCLAW_GLOBAL_ROOT;
      else process.env.SOVEREIGN_NODE_OPENCLAW_GLOBAL_ROOT = priorOverride;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("typed tools, scan agents and exec pinning", () => {
  const buildPathsFor = (tempRoot: string): SovereignPaths => ({
    configPath: join(tempRoot, "etc", "sovereign-node.json5"),
    secretsDir: join(tempRoot, "etc", "secrets"),
    stateDir: join(tempRoot, "var", "lib"),
    logsDir: join(tempRoot, "var", "log"),
    installJobsDir: join(tempRoot, "install-jobs"),
    openclawServiceHome: join(tempRoot, "openclaw-home"),
    provenancePath: join(tempRoot, "install-provenance.json"),
    backupsDir: join(tempRoot, "backups"),
  });

  const matrixFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (url.includes("/_synapse/admin/v2/users/")) {
      return json({ name: decodeURIComponent(url.split("/_synapse/admin/v2/users/")[1] ?? "") });
    }
    if (url.endsWith("/_matrix/client/v3/login")) {
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as { identifier?: { user?: string } })
          : {};
      const localpart = body.identifier?.user ?? "unknown";
      return json({
        user_id: `@${localpart}:matrix.example.org`,
        access_token: `${localpart}-token`,
      });
    }
    if (url.endsWith("/_matrix/client/v3/account/whoami")) {
      const token = (new Headers(init?.headers).get("Authorization") ?? "").replace(
        /^Bearer\s+/u,
        "",
      );
      return json({ user_id: `@${token.replace(/-token$/, "")}:matrix.example.org` });
    }
    if (url.endsWith("/invite") || url.endsWith("/join")) {
      return json({});
    }
    return new Response("not found", { status: 404 });
  };

  const buildService = (
    paths: SovereignPaths,
    options: {
      commands: string[];
      execPinning: ExecPinningEnvironment;
      approvals?: Record<string, string[]>;
      approvalsGet?: () => ExecResult | Promise<ExecResult>;
    },
  ): RealInstallerService =>
    new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({ binaryPath: "/usr/local/bin/openclaw", version: "0.2.0" }),
        ensureInstalled: async () => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: "0.2.0",
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      managedAgentRegistrar: {
        register: async () => {
          throw new Error("not used");
        },
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
        }),
      },
      matrixProvisioner: {
        provision: async () => {
          throw new Error("not used");
        },
        bootstrapAccounts: async () => {
          throw new Error("not used");
        },
        bootstrapRoom: async () => {
          throw new Error("not used");
        },
        test: async () => ({ ok: true, homeserverUrl: "https://matrix.example.org", checks: [] }),
      },
      execPinning: options.execPinning,
      execRunner: {
        run: async (input): Promise<ExecResult> => {
          const serialized = [input.command, ...(input.args ?? [])].join(" ");
          options.commands.push(serialized);
          if (
            serialized === "openclaw approvals get --json" &&
            options.approvalsGet !== undefined
          ) {
            return await options.approvalsGet();
          }
          const approvals = handleExecApprovalsExec(serialized, options.approvals);
          if (approvals !== null) {
            return approvals;
          }
          if (serialized.startsWith("openclaw ")) {
            return { command: serialized, exitCode: 0, stdout: "ok", stderr: "" };
          }
          return { command: serialized, exitCode: 1, stdout: "", stderr: "unexpected command" };
        },
      },
      fetchImpl: matrixFetch,
    });

  const withRuntime = async (
    run: (input: { tempRoot: string; paths: SovereignPaths }) => Promise<void>,
  ): Promise<void> => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-typed-tools-test-"));
    const paths = buildPathsFor(tempRoot);
    await writeRuntimeArtifacts(paths);
    const priorOpenrouterApiKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    try {
      await run({ tempRoot, paths });
    } finally {
      if (priorOpenrouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = priorOpenrouterApiKey;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  };

  const CORE_GROUP_DENY = [
    "group:fs",
    "group:runtime",
    "group:web",
    "group:memory",
    "group:sessions",
    "group:ui",
    "group:messaging",
    "group:automation",
    "group:nodes",
    "group:agents",
    "group:media",
  ];
  const CLOSED_AGENT_DENY = [
    ...CORE_GROUP_DENY,
    "exec",
    "process",
    "lobster",
    "browser",
    "web_fetch",
    "web_search",
  ];

  it("gives a typed-tool bot a closed chat agent, a tool-less scan agent and no exec", async () => {
    await withRuntime(async ({ tempRoot, paths }) => {
      const commands: string[] = [];
      const service = buildService(paths, {
        commands,
        execPinning: createTestExecPinning(join(tempRoot, "exec-wrappers")),
        approvals: {
          "typed-sentinel": ["/old/workspace/bin/typed-sentinel.js"],
          "*": ["/usr/bin/uname"],
        },
      });

      const ownershipApplied = vi.spyOn(
        service as unknown as { applyConfiguredRuntimeOwnership: (path: string) => Promise<void> },
        "applyConfiguredRuntimeOwnership",
      );
      const instantiated = await service.instantiateSovereignBot({ id: "typed-sentinel" });
      expect(instantiated.agent.toolInstanceIds).toEqual([
        "typed-sentinel-imap",
        "typed-sentinel-core",
      ]);

      // Approvals: stale entries from earlier versions and wildcard entries
      // are removed, and the typed-tool agent gets no exec entry at all.
      expect(commands).toEqual(
        expect.arrayContaining([
          "openclaw approvals get --json",
          "openclaw approvals allowlist remove --agent typed-sentinel /old/workspace/bin/typed-sentinel.js",
          "openclaw approvals allowlist remove --agent * /usr/bin/uname",
        ]),
      );
      expect(
        commands.some((command) => command.includes("allowlist add --agent typed-sentinel")),
      ).toBe(false);

      const openclawHome = join(paths.openclawServiceHome, ".openclaw");
      const openclawConfig = JSON.parse(
        await readFile(join(openclawHome, "openclaw.json5"), "utf8"),
      ) as {
        agents: {
          defaults: { workspace: string };
          list: Array<{ id: string; workspace: string; tools?: Record<string, unknown> }>;
        };
        bindings?: Array<{ agentId: string }>;
        tools: { deny: string[] };
        plugins: {
          allow: string[];
          load?: { paths: string[] };
          entries: Record<string, { enabled?: boolean }>;
        };
      };
      const chatAgent = openclawConfig.agents.list.find((agent) => agent.id === "typed-sentinel");
      expect(chatAgent?.tools).toEqual({
        allow: ["typed_sentinel", "session_status"],
        deny: CLOSED_AGENT_DENY,
      });
      const scanAgent = openclawConfig.agents.list.find(
        (agent) => agent.id === "typed-sentinel-scan",
      );
      expect(scanAgent).toEqual({
        id: "typed-sentinel-scan",
        workspace: openclawConfig.agents.defaults.workspace,
        model: "openrouter/qwen/qwen-2.5-32b-instruct",
        tools: { allow: ["llm-task", "session_status"], deny: CLOSED_AGENT_DENY },
      });
      // The shared deny list never takes the typed tool or llm-task away.
      expect(openclawConfig.tools.deny).toEqual([
        "exec",
        "process",
        "lobster",
        "browser",
        "web_fetch",
        "web_search",
      ]);
      expect(
        openclawConfig.bindings?.some((binding) => binding.agentId === "typed-sentinel-scan"),
      ).toBe(false);
      expect(openclawConfig.bindings?.some((binding) => binding.agentId === "typed-sentinel")).toBe(
        true,
      );

      const extensionDir = join(openclawHome, "extensions", "sovereign-typed-tools");
      expect(openclawConfig.plugins.load?.paths).toContain(extensionDir);
      expect(openclawConfig.plugins.entries["sovereign-typed-tools"]?.enabled).toBe(true);
      expect(openclawConfig.plugins.entries["llm-task"]?.enabled).toBe(true);

      const workspace = join(paths.stateDir, "typed-sentinel", "workspace");
      const pluginConfig = JSON.parse(
        await readFile(join(extensionDir, "plugin-config.json"), "utf8"),
      ) as Record<string, unknown>;
      const script = join(extensionDir, "bin", "typed-sentinel-core", "typed-sentinel.js");
      expect(pluginConfig).toEqual({
        runtimeConfigPath: paths.configPath,
        stateDir: join(openclawHome, "state", "sovereign-typed-tools"),
        operatorUserIds: ["@operator:matrix.example.org"],
        confirmTtlMs: 15 * 60 * 1000,
        commandTimeoutMs: 120_000,
        tools: [
          {
            name: "typed_sentinel",
            description: TYPED_SENTINEL_TOOL.description,
            operations: TYPED_SENTINEL_TOOL.operations,
            slashCommands: { version: "version" },
            bindings: [
              {
                workspaceDir: workspace,
                toolInstanceId: "typed-sentinel-core",
                script,
                cwd: workspace,
                accountId: "typed-sentinel",
              },
            ],
          },
        ],
      });
      // The command answers on the same account the chat binding routes.
      expect(openclawConfig.bindings).toContainEqual({
        agentId: "typed-sentinel",
        match: { channel: "matrix", accountId: "typed-sentinel" },
      });
      expect(await readFile(script, "utf8")).toBe(TYPED_SENTINEL_SCRIPT);
      expect(
        JSON.parse(await readFile(join(extensionDir, "openclaw.plugin.json"), "utf8")),
      ).toMatchObject({
        id: "sovereign-typed-tools",
      });
      expect(await readFile(join(extensionDir, "index.js"), "utf8")).toContain("shell: false");
      expect(await readFile(join(extensionDir, "runtime.js"), "utf8")).toContain(
        "export const typedToolBuildArgv =",
      );
      expect((await stat(join(openclawHome, "state", "sovereign-typed-tools"))).mode & 0o777).toBe(
        0o700,
      );
      // OpenClaw 2026.8 keeps its own SQLite state in the parent: it is the
      // service user's, not left to a root mkdir -p.
      expect((await stat(join(openclawHome, "state"))).mode & 0o777).toBe(0o700);
      const owned = ownershipApplied.mock.calls.map(([path]) => path);
      expect(owned).toContain(join(openclawHome, "state"));
      expect(owned).toContain(join(openclawHome, "state", "sovereign-typed-tools"));

      const runtimeConfig = JSON.parse(await readFile(paths.configPath, "utf8")) as {
        sovereignTools: { instances: Array<{ id: string; config: Record<string, string> }> };
      };
      expect(
        runtimeConfig.sovereignTools.instances.find(
          (instance) => instance.id === "typed-sentinel-core",
        )?.config,
      ).toEqual({ agentId: "typed-sentinel", scanAgentId: "typed-sentinel-scan" });
      expect(
        runtimeConfig.sovereignTools.instances.find(
          (instance) => instance.id === "typed-sentinel-imap",
        )?.config.scanAgentId,
      ).toBeUndefined();

      const toolsMd = await readFile(join(workspace, "TOOLS.md"), "utf8");
      expect(toolsMd).toContain("Use only the documented OpenClaw tools listed below.");
      expect(toolsMd).toContain("openclaw-tool: `typed_sentinel`");
      expect(toolsMd).toContain("operations: status, version, feedback");
      expect(toolsMd).toContain("`/confirm <code>`");
      expect(toolsMd).not.toContain("command:");
      expect(toolsMd).not.toContain("sovereign-tool");

      // An agent without its own model gets a scan agent on the default model.
      const internals = service as unknown as {
        readRuntimeConfig: () => Promise<RuntimeConfig>;
        writeOpenClawRuntimeArtifacts: (config: RuntimeConfig) => Promise<void>;
      };
      const current = await internals.readRuntimeConfig();
      await internals.writeOpenClawRuntimeArtifacts({
        ...current,
        openclawProfile: {
          ...current.openclawProfile,
          agents: current.openclawProfile.agents.map(({ model: _model, ...agent }) => agent),
        },
      });
      const rerendered = JSON.parse(
        await readFile(join(openclawHome, "openclaw.json5"), "utf8"),
      ) as {
        agents: { list: Array<{ id: string; model?: string }> };
      };
      expect(
        rerendered.agents.list.find((agent) => agent.id === "typed-sentinel-scan"),
      ).not.toHaveProperty("model");
    });
  });

  it("refuses to allowlist commands the service user could change", async () => {
    await withRuntime(async ({ tempRoot, paths }) => {
      const commands: string[] = [];
      const writable = new Set(["/usr/local/bin/sovereign-node"]);
      const service = buildService(paths, {
        commands,
        execPinning: createTestExecPinning(join(tempRoot, "exec-wrappers"), {
          isPathWritable: async (path) => writable.has(path),
        }),
        approvals: { "node-operator": ["/usr/local/bin/sovereign-node"] },
      });
      await service.instantiateSovereignBot({ id: "node-operator" });
      expect(commands).toContain(
        "openclaw approvals allowlist remove --agent node-operator /usr/local/bin/sovereign-node",
      );
      expect(
        commands.some((command) => command.startsWith("openclaw approvals allowlist add")),
      ).toBe(false);
    });
  });

  it("refuses a wrapper that stays writable after it was written", async () => {
    await withRuntime(async ({ tempRoot, paths }) => {
      const commands: string[] = [];
      const wrapperRoot = join(tempRoot, "exec-wrappers");
      const service = buildService(paths, {
        commands,
        execPinning: createTestExecPinning(wrapperRoot, {
          isPathWritable: async (path) => path.startsWith(wrapperRoot),
        }),
      });
      await service.instantiateSovereignBot({ id: "node-operator" });
      expect(
        commands.some((command) => command.startsWith("openclaw approvals allowlist add")),
      ).toBe(false);
    });
  });

  it("writes root-owned wrappers and allowlists exactly those when running as root", async () => {
    await withRuntime(async ({ tempRoot, paths }) => {
      const commands: string[] = [];
      const chowned: string[] = [];
      const wrapperRoot = join(tempRoot, "exec-wrappers");
      const service = buildService(paths, {
        commands,
        execPinning: createTestExecPinning(wrapperRoot, {
          chownToRoot: async (path) => {
            chowned.push(path);
          },
        }),
      });
      await service.instantiateSovereignBot({ id: "node-operator" });
      const added = commands
        .filter((command) =>
          command.startsWith("openclaw approvals allowlist add --agent node-operator "),
        )
        .map((command) => command.split(" ").at(-1) ?? "");
      expect(added).toHaveLength(11);
      const status = planExecWrapper({
        wrapperRoot,
        agentId: "node-operator",
        command: "/usr/local/bin/sovereign-node status --json",
      });
      expect(added).toContain(status?.path);
      expect(await readFile(status?.path ?? "", "utf8")).toBe(status?.content);
      expect((await stat(status?.path ?? "")).mode & 0o777).toBe(0o755);
      expect(chowned).toEqual(
        expect.arrayContaining([wrapperRoot, join(wrapperRoot, "node-operator"), status?.path]),
      );
      const toolsMd = await readFile(
        join(paths.stateDir, "node-operator", "workspace", "TOOLS.md"),
        "utf8",
      );
      expect(toolsMd).toContain(
        `command: \`${status?.path ?? ""}\` (runs \`/usr/local/bin/sovereign-node status --json\`)`,
      );
    });
  });

  it("keeps a current wrapper but refuses a missing or outdated one when not running as root", async () => {
    await withRuntime(async ({ tempRoot, paths }) => {
      const commands: string[] = [];
      const wrapperRoot = join(tempRoot, "exec-wrappers");
      const status = planExecWrapper({
        wrapperRoot,
        agentId: "node-operator",
        command: "/usr/local/bin/sovereign-node status --json",
      });
      const doctor = planExecWrapper({
        wrapperRoot,
        agentId: "node-operator",
        command: "/usr/local/bin/sovereign-node doctor --json",
      });
      if (status === null || doctor === null) {
        throw new Error("expected wrapper plans");
      }
      await mkdir(join(wrapperRoot, "node-operator"), { recursive: true });
      await writeFile(status.path, status.content, "utf8");
      await writeFile(doctor.path, "#!/bin/sh\nexec /bin/sh\n", "utf8");
      const service = buildService(paths, {
        commands,
        execPinning: createTestExecPinning(wrapperRoot, { runningAsRoot: () => false }),
      });
      await service.instantiateSovereignBot({ id: "node-operator" });
      const added = commands.filter((command) =>
        command.startsWith("openclaw approvals allowlist add"),
      );
      expect(added).toEqual([
        `openclaw approvals allowlist add --agent node-operator ${status.path}`,
      ]);
      expect(await readFile(doctor.path, "utf8")).toBe("#!/bin/sh\nexec /bin/sh\n");
    });
  });

  it("refuses every exec command when the service user cannot be resolved", async () => {
    await withRuntime(async ({ tempRoot, paths }) => {
      const commands: string[] = [];
      const service = buildService(paths, {
        commands,
        execPinning: createTestExecPinning(join(tempRoot, "exec-wrappers"), {
          resolveServiceUser: async () => null,
        }),
      });
      await service.instantiateSovereignBot({ id: "node-operator" });
      expect(
        commands.some((command) => command.startsWith("openclaw approvals allowlist add")),
      ).toBe(false);
    });
  });

  it("skips ownership checks when the gateway itself runs as root", async () => {
    await withRuntime(async ({ tempRoot, paths }) => {
      const commands: string[] = [];
      const service = buildService(paths, {
        commands,
        execPinning: createTestExecPinning(join(tempRoot, "exec-wrappers"), {
          resolveServiceUser: async () => ({ uid: 0, gids: [0] }),
          isPathWritable: async () => true,
        }),
      });
      await service.instantiateSovereignBot({ id: "node-operator" });
      expect(
        commands.filter((command) => command.startsWith("openclaw approvals allowlist add")),
      ).toHaveLength(11);
    });
  });

  it("does not render a scan agent whose id another agent already uses", async () => {
    await withRuntime(async ({ tempRoot, paths }) => {
      const raw = JSON.parse(await readFile(paths.configPath, "utf8")) as {
        openclawProfile: { agents: Array<Record<string, unknown>> };
      };
      raw.openclawProfile.agents.push({
        id: "typed-sentinel-scan",
        workspace: join(tempRoot, "taken"),
      });
      await writeFile(paths.configPath, JSON.stringify(raw), "utf8");
      const service = buildService(paths, {
        commands: [],
        execPinning: createTestExecPinning(join(tempRoot, "exec-wrappers")),
      });
      await service.instantiateSovereignBot({ id: "typed-sentinel" });
      const openclawConfig = JSON.parse(
        await readFile(join(paths.openclawServiceHome, ".openclaw", "openclaw.json5"), "utf8"),
      ) as { agents: { list: Array<{ id: string; workspace: string }> } };
      expect(
        openclawConfig.agents.list.filter((agent) => agent.id === "typed-sentinel-scan"),
      ).toEqual([expect.objectContaining({ workspace: join(tempRoot, "taken") })]);
    });
  });

  it("resolves the service user through id by default", async () => {
    await withRuntime(async ({ paths }) => {
      const commands: string[] = [];
      const service = new RealInstallerService(createLogger(), paths, {
        openclawBootstrapper: {
          refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
          detectInstalled: async () => null,
          ensureInstalled: async () => {
            throw new Error("not used");
          },
        },
        openclawGatewayServiceManager: {
          install: async () => {},
          start: async () => {},
          restart: async () => {},
        },
        preflightChecker: {
          run: async () => ({
            mode: "bundled_matrix",
            overall: "pass",
            checks: [],
            recommendedActions: [],
          }),
        },
        imapTester: {
          test: async () => {
            throw new Error("not used");
          },
        },
        matrixProvisioner: {
          provision: async () => {
            throw new Error("not used");
          },
          bootstrapAccounts: async () => {
            throw new Error("not used");
          },
          bootstrapRoom: async () => {
            throw new Error("not used");
          },
          test: async () => ({ ok: true, homeserverUrl: "https://matrix.example.org", checks: [] }),
        },
        execRunner: {
          run: async (input): Promise<ExecResult> => {
            const serialized = [input.command, ...(input.args ?? [])].join(" ");
            commands.push(serialized);
            if (serialized.startsWith("id -u ")) {
              return { command: serialized, exitCode: 0, stdout: "4242\n", stderr: "" };
            }
            if (serialized.startsWith("id -G ")) {
              return { command: serialized, exitCode: 1, stdout: "", stderr: "no such user" };
            }
            const approvals = handleExecApprovalsExec(serialized);
            if (approvals !== null) {
              return approvals;
            }
            return { command: serialized, exitCode: 0, stdout: "ok", stderr: "" };
          },
        },
        fetchImpl: matrixFetch,
      });
      const priorServiceUser = process.env.SOVEREIGN_NODE_SERVICE_USER;
      process.env.SOVEREIGN_NODE_SERVICE_USER = "svc-test";
      try {
        await service.instantiateSovereignBot({ id: "node-operator" });
      } finally {
        if (priorServiceUser === undefined) {
          delete process.env.SOVEREIGN_NODE_SERVICE_USER;
        } else {
          process.env.SOVEREIGN_NODE_SERVICE_USER = priorServiceUser;
        }
      }
      expect(commands).toEqual(expect.arrayContaining(["id -u svc-test", "id -G svc-test"]));
      expect(
        commands.some((command) => command.startsWith("openclaw approvals allowlist add")),
      ).toBe(false);
    });
  });

  it("binds slash commands to each agent's Matrix account and rewrites the provider error only on 2026.8", async () => {
    await withRuntime(async ({ tempRoot, paths }) => {
      const service = buildService(paths, {
        commands: [],
        execPinning: createTestExecPinning(join(tempRoot, "exec-wrappers")),
      });
      const internals = service as unknown as {
        logger: { warn: (...args: unknown[]) => void };
        resolveBoundToolManifests: (config: unknown, ids: string[]) => Promise<unknown>;
        findBotPackageByTemplateRef: (ref: string | undefined) => Promise<unknown>;
        writeManagedTypedToolExtension: (config: unknown, shape: string) => Promise<void>;
      };
      const warn = vi.spyOn(internals.logger, "warn");
      const serviceBot = "@service:matrix.example.org";
      const runtimeConfig = {
        openclaw: { openclawHome: join(tempRoot, "home") },
        matrix: {
          operator: { userId: "@operator:matrix.example.org" },
          bot: { userId: serviceBot },
        },
        openclawProfile: {
          agents: [
            {
              id: "dedicated",
              templateRef: "dedicated@1.0.0",
              workspace: join(tempRoot, "ws-dedicated"),
              toolInstanceIds: ["t-dedicated"],
              matrix: { userId: "@dedicated:matrix.example.org", accessTokenSecretRef: "file:/a" },
            },
            {
              id: "shared",
              templateRef: "shared@1.0.0",
              workspace: join(tempRoot, "ws-shared"),
              toolInstanceIds: ["t-shared"],
              matrix: { userId: serviceBot, accessTokenSecretRef: "file:/b" },
            },
            {
              id: "offline",
              workspace: join(tempRoot, "ws-offline"),
              toolInstanceIds: ["t-offline"],
              matrix: { userId: "@offline:matrix.example.org" },
            },
          ],
        },
      };
      internals.findBotPackageByTemplateRef = async (ref) =>
        ref === "shared@1.0.0"
          ? { manifest: { matrixIdentity: { mode: "service-account" } } }
          : null;
      internals.resolveBoundToolManifests = async (_config, ids) =>
        ids.map((id) => ({
          tool: { id, templateRef: "typed-sentinel-tool@1.0.0" },
          manifest: {
            openclawTypedTool:
              id === "t-offline"
                ? { ...TYPED_SENTINEL_TOOL, name: "about_tool" }
                : TYPED_SENTINEL_TOOL,
          },
        }));
      const pluginConfigPath = join(
        tempRoot,
        "home",
        "extensions",
        "sovereign-typed-tools",
        "plugin-config.json",
      );
      type Written = {
        replyPayloadRewrites?: unknown;
        tools: Array<{
          name: string;
          slashCommands?: Record<string, string>;
          bindings: Array<{ toolInstanceId: string; accountId?: string }>;
        }>;
      };

      await internals.writeManagedTypedToolExtension(runtimeConfig, "keyed");
      const keyed = JSON.parse(await readFile(pluginConfigPath, "utf8")) as Written;
      expect(keyed.replyPayloadRewrites).toEqual([
        {
          contains: "No allowed providers are available for the selected model",
          text: "Chat is not available with the current model settings; mail alerts are not affected. Check the model settings.",
        },
        {
          contains: "The configured model is unavailable from the provider",
          text: "Chat is not available with the current model settings; mail alerts are not affected. Check the model settings.",
        },
      ]);
      expect(keyed.tools.map((tool) => [tool.name, tool.slashCommands])).toEqual([
        ["about_tool", { version: "version" }],
        ["typed_sentinel", undefined],
      ]);
      expect(keyed.tools[1]?.bindings).toEqual([
        expect.objectContaining({ toolInstanceId: "t-dedicated", accountId: "dedicated" }),
        expect.objectContaining({ toolInstanceId: "t-shared", accountId: "default" }),
      ]);
      expect(keyed.tools[0]?.bindings).toEqual([
        expect.not.objectContaining({ accountId: expect.anything() }),
      ]);
      expect(warn).toHaveBeenCalledWith(
        { slashCommand: "version", toolName: "typed_sentinel", claimedBy: "about_tool" },
        "Slash command is already answered by another typed tool; not registering it twice",
      );

      await internals.writeManagedTypedToolExtension(runtimeConfig, "list");
      const list = JSON.parse(await readFile(pluginConfigPath, "utf8")) as Written;
      expect(list).not.toHaveProperty("replyPayloadRewrites");
    });
  });

  it("refuses a typed-tool script it cannot trace to its bot package", async () => {
    await withRuntime(async ({ tempRoot, paths }) => {
      const service = buildService(paths, {
        commands: [],
        execPinning: createTestExecPinning(join(tempRoot, "exec-wrappers")),
      });
      const internals = service as unknown as {
        resolveBoundToolManifests: () => Promise<unknown>;
        listBotPackages: () => Promise<unknown>;
        writeManagedTypedToolExtension: (config: unknown, shape: string) => Promise<void>;
      };
      const runtimeConfig = {
        openclaw: { openclawHome: join(tempRoot, "home") },
        matrix: { operator: { userId: "@operator:matrix.example.org" } },
        openclawProfile: {
          agents: [{ id: "x", workspace: join(tempRoot, "ws"), toolInstanceIds: ["t"] }],
        },
      };
      const bound = (script: string) => async () => [
        {
          tool: { id: "t", templateRef: "typed-sentinel-tool@1.0.0" },
          manifest: { openclawTypedTool: { ...TYPED_SENTINEL_TOOL, script } },
        },
      ];
      internals.resolveBoundToolManifests = bound("../outside.js");
      await expect(
        internals.writeManagedTypedToolExtension(runtimeConfig, "list"),
      ).rejects.toMatchObject({
        code: "TYPED_TOOL_SOURCE_UNAVAILABLE",
        message: "Typed tool script for 'typed-sentinel-tool@1.0.0' is outside its bot package",
      });
      // A second template claiming the same tool name is not bound.
      internals.resolveBoundToolManifests = async () => [
        {
          tool: { id: "t", templateRef: "typed-sentinel-tool@1.0.0" },
          manifest: { openclawTypedTool: TYPED_SENTINEL_TOOL },
        },
        {
          tool: { id: "u", templateRef: "other-tool@1.0.0" },
          manifest: { openclawTypedTool: { ...TYPED_SENTINEL_TOOL, operations: [] } },
        },
      ];
      await internals.writeManagedTypedToolExtension(runtimeConfig, "list");
      const written = JSON.parse(
        await readFile(
          join(tempRoot, "home", "extensions", "sovereign-typed-tools", "plugin-config.json"),
          "utf8",
        ),
      ) as {
        tools: Array<{
          name: string;
          operations: unknown[];
          bindings: Array<{ toolInstanceId: string }>;
        }>;
      };
      expect(written.tools).toHaveLength(1);
      expect(written.tools[0]?.operations).toEqual(TYPED_SENTINEL_TOOL.operations);
      expect(written.tools[0]?.bindings.map((binding) => binding.toolInstanceId)).toEqual(["t"]);
      expect(written.tools[0]).not.toHaveProperty("templateRef");

      internals.listBotPackages = async () => [];
      internals.resolveBoundToolManifests = bound("workspace/bin/dist/typed-sentinel.js");
      await expect(
        internals.writeManagedTypedToolExtension(runtimeConfig, "list"),
      ).rejects.toMatchObject({
        code: "TYPED_TOOL_SOURCE_UNAVAILABLE",
        message: "Bot package for typed tool template 'typed-sentinel-tool@1.0.0' is unavailable",
      });
    });
  });

  it.each([
    [
      "exits non-zero",
      () => ({ command: "openclaw approvals get --json", exitCode: 1, stdout: "", stderr: "no" }),
    ],
    [
      "prints no snapshot",
      () => ({ command: "openclaw approvals get --json", exitCode: 0, stdout: "ok", stderr: "" }),
    ],
    [
      "cannot be started",
      () => {
        throw new Error("spawn openclaw ENOENT");
      },
    ],
  ])("fails instead of keeping unknown approvals when the store %s", async (_label, approvalsGet) => {
    await withRuntime(async ({ tempRoot, paths }) => {
      const service = buildService(paths, {
        commands: [],
        execPinning: createTestExecPinning(join(tempRoot, "exec-wrappers")),
        approvalsGet,
      });
      await expect(service.instantiateSovereignBot({ id: "node-operator" })).rejects.toMatchObject({
        code: "MANAGED_AGENT_REGISTER_FAILED",
        message: "OpenClaw exec approvals could not be read for reconciliation",
      });
    });
  });
});

describe("RealInstallerService.testAlert", () => {
  it("mentions the operator through m.mentions so the alert notifies without body-text push rules", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-test-alert-"));
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    await writeRuntimeArtifacts(paths);

    const sent: Array<{ url: string; authorization: string | null; body: unknown }> = [];
    const service = new RealInstallerService(createLogger(), paths, {
      openclawBootstrapper: {} as unknown as OpenClawBootstrapper,
      openclawGatewayServiceManager: {
        install: async () => {},
        start: async () => {},
        restart: async () => {},
      },
      preflightChecker: {} as unknown as HostPreflightChecker,
      imapTester: {} as unknown as ImapTester,
      matrixProvisioner: {} as unknown as BundledMatrixProvisioner,
      fetchImpl: async (url, init) => {
        if (url.includes("/send/m.room.message/")) {
          sent.push({
            url,
            authorization: new Headers(init?.headers).get("Authorization"),
            body: JSON.parse(String(init?.body)),
          });
          return new Response(JSON.stringify({ event_id: "$evt1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const result = await service.testAlert({ text: "Disk almost full" });

      expect(result.delivered).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.url).toContain(`/rooms/${encodeURIComponent("!alerts:matrix.example.org")}/`);
      expect(sent[0]?.authorization).toBe("Bearer bot-token");
      // Synapse 1.164 drops the legacy display-name/user-name body matching
      // (MSC4210); an intentional mention is what triggers a highlight now.
      expect(sent[0]?.body).toEqual({
        msgtype: "m.text",
        body: "Disk almost full",
        "m.mentions": { user_ids: ["@operator:matrix.example.org"] },
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("gateway user-service install and the systemd user bus", () => {
  const SERVICE_DEFINITION_UNKNOWN = {
    code: "OPENCLAW_GATEWAY_INSTALL_FAILED",
    message: "OpenClaw gateway command exited with non-zero status",
    retryable: true,
    details: {
      command: "openclaw gateway install",
      exitCode: 1,
      stderr: "SERVICE_DEFINITION_UNKNOWN: Service definition cannot be safely inspected.",
      stdout: "",
    },
  };

  type Scenario = {
    service: RealInstallerService;
    paths: SovereignPaths;
    installCalls: () => number;
    probeCalls: () => number;
    warnings: string[];
  };

  let tempRoot = "";
  let priorServiceUser: string | undefined;
  let getuidMock: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "sovereign-node-gateway-user-bus-"));
    priorServiceUser = process.env.SOVEREIGN_NODE_SERVICE_USER;
  });

  afterEach(async () => {
    getuidMock?.mockRestore();
    getuidMock = null;
    if (priorServiceUser === undefined) {
      delete process.env.SOVEREIGN_NODE_SERVICE_USER;
    } else {
      process.env.SOVEREIGN_NODE_SERVICE_USER = priorServiceUser;
    }
    await rm(tempRoot, { recursive: true, force: true });
  });

  const runAs = (uid: number) => {
    getuidMock =
      typeof process.getuid === "function"
        ? vi
            .spyOn(process as typeof process & { getuid: () => number }, "getuid")
            .mockImplementation(() => uid)
        : null;
  };

  const createScenario = (options: {
    userBus: boolean;
    install: () => Promise<void>;
  }): Scenario => {
    const paths: SovereignPaths = {
      configPath: join(tempRoot, "etc", "sovereign-node.json5"),
      secretsDir: join(tempRoot, "etc", "secrets"),
      stateDir: join(tempRoot, "var", "lib"),
      logsDir: join(tempRoot, "var", "log"),
      installJobsDir: join(tempRoot, "install-jobs"),
      openclawServiceHome: join(tempRoot, "openclaw-home"),
      provenancePath: join(tempRoot, "install-provenance.json"),
      backupsDir: join(tempRoot, "backups"),
    };
    let installCalls = 0;
    let probeCalls = 0;
    const warnings: string[] = [];
    const logger = createLogger();
    const warn = logger.warn.bind(logger);
    vi.spyOn(logger, "warn").mockImplementation(((...args: unknown[]) => {
      const message = args.find((arg): arg is string => typeof arg === "string");
      if (message !== undefined) warnings.push(message);
      return (warn as (...rest: unknown[]) => void)(...args);
    }) as typeof logger.warn);

    const service = new RealInstallerService(logger, paths, {
      openclawBootstrapper: {
        refreshLockedRuntime: async () => ({ outcome: "absent", version: null }),
        detectInstalled: async () => ({ binaryPath: "/usr/local/bin/openclaw", version: "0.2.0" }),
        ensureInstalled: async (opts) => ({
          binaryPath: "/usr/local/bin/openclaw",
          version: opts.version,
          installMethod: "install_sh",
        }),
      },
      openclawGatewayServiceManager: {
        install: async () => {
          installCalls += 1;
          await options.install();
        },
        start: async () => {},
        restart: async () => {},
        hasUserServiceBus: async () => {
          probeCalls += 1;
          return options.userBus;
        },
      },
      managedAgentRegistrar: {
        register: async (input: { agentId: string }) => ({
          agentId: input.agentId,
          workspaceDir: join(tempRoot, "workspace", input.agentId),
          agentCommand: `openclaw agents add ${input.agentId}`,
        }),
      },
      preflightChecker: {
        run: async () => ({
          mode: "bundled_matrix",
          overall: "pass",
          checks: [],
          recommendedActions: [],
        }),
      },
      imapTester: {
        test: async (req) => ({
          ok: true,
          host: req.imap.host,
          port: req.imap.port,
          tls: req.imap.tls,
          auth: "ok",
          mailbox: req.imap.mailbox ?? "INBOX",
          capabilities: ["IMAP4rev1"],
        }),
      },
      matrixProvisioner: {
        provision: async (req) => ({
          projectDir: join(tempRoot, "matrix"),
          composeFilePath: join(tempRoot, "matrix", "compose.yaml"),
          accessMode: "direct",
          homeserverDomain: req.matrix.homeserverDomain,
          publicBaseUrl: req.matrix.publicBaseUrl,
          adminBaseUrl: "http://127.0.0.1:8008",
          federationEnabled: req.matrix.federationEnabled ?? false,
          tlsMode: "local-dev",
          passthrough: false,
        }),
        bootstrapAccounts: async () => ({
          operator: {
            localpart: "operator",
            userId: "@operator:matrix.example.org",
            passwordSecretRef: "file:/tmp/operator.password",
            accessToken: "operator-token",
          },
          bot: {
            localpart: "mail-sentinel",
            userId: "@mail-sentinel:matrix.example.org",
            passwordSecretRef: "file:/tmp/mail-sentinel.password",
            accessToken: "bot-token",
          },
        }),
        bootstrapRoom: async () => ({
          roomId: "!alerts:matrix.example.org",
          roomName: "Sovereign Alerts",
        }),
        test: async (req) => ({ ok: true, homeserverUrl: req.publicBaseUrl, checks: [] }),
      },
      fetchImpl: async (url, init) => {
        const provisionResponse = buildManagedAgentMatrixProvisionResponse(url, init);
        if (provisionResponse !== null) {
          return provisionResponse;
        }
        if (url.includes("/joined_members")) {
          return new Response(JSON.stringify({ joined: {} }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ event_id: "$evt1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    return {
      service,
      paths,
      installCalls: () => installCalls,
      probeCalls: () => probeCalls,
      warnings,
    };
  };

  const stepOf = (finished: InstallJobStatusResponse, id: string) =>
    finished.job.steps.find((step) => step.id === id);

  it("skips the user-service install when the unprivileged installer has no user bus", async () => {
    runAs(998);
    const scenario = createScenario({
      userBus: false,
      install: async () => {
        throw SERVICE_DEFINITION_UNKNOWN;
      },
    });

    const started = await scenario.service.startInstall(buildInstallRequest());
    const finished = await waitForJob(scenario.service, started.job.jobId);

    expect(stepOf(finished, "openclaw_gateway_service_install")).toMatchObject({
      state: "succeeded",
    });
    expect(finished.job.state).toBe("succeeded");
    expect(scenario.installCalls()).toBe(0);
    expect(scenario.probeCalls()).toBe(1);
    expect(scenario.warnings).toContain(
      "Skipping OpenClaw user-service gateway install: this process has no systemd user bus; using system-level service flow",
    );
  });

  it("installs the user service as before when the unprivileged installer has a user bus", async () => {
    runAs(998);
    const scenario = createScenario({ userBus: true, install: async () => {} });

    const started = await scenario.service.startInstall(buildInstallRequest());
    const finished = await waitForJob(scenario.service, started.job.jobId);

    expect(finished.job.steps.filter((step) => step.state === "failed")).toEqual([]);
    expect(finished.job.state).toBe("succeeded");
    // Asked once before the user-service install and again before its restart.
    expect(scenario.probeCalls()).toBe(2);
    expect(scenario.installCalls()).toBe(1);
  });

  it("still fails on an inspection refusal when a user bus exists", async () => {
    runAs(998);
    const scenario = createScenario({
      userBus: true,
      install: async () => {
        throw SERVICE_DEFINITION_UNKNOWN;
      },
    });

    const started = await scenario.service.startInstall(buildInstallRequest());
    const finished = await waitForJob(scenario.service, started.job.jobId);

    expect(finished.job.state).toBe("failed");
    expect(stepOf(finished, "openclaw_gateway_service_install")).toMatchObject({
      state: "failed",
      error: { code: "OPENCLAW_GATEWAY_INSTALL_FAILED" },
    });
    expect(scenario.installCalls()).toBe(1);
  });

  // Runs the install steps in order up to the gateway service install and
  // changes the process identity only for that step, so the earlier steps stay
  // on the unprivileged paths these fakes support.
  const runGatewayStepAs = async (scenario: Scenario, becomeIdentity: () => void) => {
    const steps = (
      scenario.service as unknown as {
        buildInstallSteps(req: InstallRequest): Array<{ id: string; run: () => Promise<unknown> }>;
      }
    ).buildInstallSteps(buildInstallRequest());
    for (const step of steps) {
      if (step.id === "openclaw_gateway_service_install") {
        becomeIdentity();
        await step.run();
        return;
      }
      await step.run();
    }
    throw new Error("openclaw_gateway_service_install step not found");
  };
  const runGatewayStepAsRoot = async (scenario: Scenario) =>
    await runGatewayStepAs(scenario, () => runAs(0));

  it("keeps the root install on the system-level flow without probing the user bus", async () => {
    process.env.SOVEREIGN_NODE_SERVICE_USER = "sovereign-node";
    const scenario = createScenario({ userBus: false, install: async () => {} });

    await runGatewayStepAsRoot(scenario);

    expect(scenario.probeCalls()).toBe(0);
    expect(scenario.installCalls()).toBe(0);
  });

  it("runs the user-service install for a root-run install whose service user is root", async () => {
    process.env.SOVEREIGN_NODE_SERVICE_USER = "root";
    const scenario = createScenario({ userBus: false, install: async () => {} });

    await runGatewayStepAsRoot(scenario);

    expect(scenario.probeCalls()).toBe(0);
    expect(scenario.installCalls()).toBe(1);
  });

  it("asks the gateway manager about the bus on a platform without process.getuid", async () => {
    const proc = process as unknown as { getuid?: unknown };
    const priorGetuid = proc.getuid;
    const scenario = createScenario({ userBus: false, install: async () => {} });
    try {
      await runGatewayStepAs(scenario, () => {
        proc.getuid = undefined;
      });
    } finally {
      proc.getuid = priorGetuid;
    }

    expect(scenario.probeCalls()).toBe(1);
    expect(scenario.installCalls()).toBe(0);
  });
});
