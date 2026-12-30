// Runs the installed OpenClaw gateway on a copy of the rendered config, makes
// one chat turn and one llm-task call, and reads the requests it sends to
// OpenRouter:
//   installed  the runtime as node installed it: both requests carry the
//              configured provider routing rule, complete and unchanged;
//   control    the same runtime with the packaged OpenRouter plugin: the
//              llm-task request carries no rule, so the check can fail.
// The provider keeps its real address, https://openrouter.ai: with any other
// base URL OpenClaw builds the request differently and sends the rule even
// without the patch. openrouter-redirect-preload.mjs leads the connections to a
// local stand-in, so no request leaves the host and no real key is needed.
//
// Usage: node openrouter-routing-probe.mjs <openclaw.mjs> <control openclaw.mjs> <openclaw.json5> <scratch dir>
// Prints one JSON summary line; exits 1 when a check fails.
import { execFile, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";

const [openclawEntry, controlEntry, renderedConfigPath, scratchDir] = process.argv.slice(2);
if (!scratchDir) {
  console.error(
    "usage: openrouter-routing-probe.mjs <openclaw.mjs> <control openclaw.mjs> <openclaw.json5> <scratch dir>",
  );
  process.exit(64);
}
const preload = join(dirname(fileURLToPath(import.meta.url)), "openrouter-redirect-preload.mjs");
const HOST = "openrouter.ai";
const CHAT_MARKER = "routing-probe-chat";
const REVIEW_MARKER = "routing-probe-review";
const PROBE_REPLY = "routing-probe-ok";
const EXTERNAL_PLUGINS = ["matrix", "lobster"];
const failures = [];
const check = (ok, message) => {
  console.error(`${ok ? "PASS" : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const rendered = JSON.parse(await readFile(renderedConfigPath, "utf8"));
const entries = rendered.agents?.entries ?? {};
const chatAgent = rendered.agents?.defaults?.systemAgent?.agentId ?? Object.keys(entries)[0];
const allowsLlmTask = (id) => (entries[id].tools?.allow ?? []).includes("llm-task");
const scanAgent =
  Object.keys(entries).find((id) => allowsLlmTask(id) && entries[id].skills?.length === 0) ??
  Object.keys(entries).find(allowsLlmTask);
const modelKey = (model) => `openrouter/${String(model).replace(/^openrouter\//, "")}`;
const chatModel = modelKey(entries[chatAgent]?.model ?? rendered.agents?.defaults?.model);
const reviewModel = modelKey(rendered.plugins?.entries?.["llm-task"]?.config?.defaultModel);
const models = structuredClone(rendered.agents?.defaults?.models ?? {});
check(scanAgent !== undefined, `the rendered config has an agent that may call llm-task (${scanAgent})`);
check(
  rendered.models?.providers?.openrouter?.baseUrl === undefined,
  "the rendered config leaves OpenRouter at its built-in address",
);
for (const key of new Set([chatModel, reviewModel])) {
  const rule = models[key]?.params?.provider;
  check(
    typeof rule?.zdr === "boolean" &&
      typeof rule.data_collection === "string" &&
      typeof rule.allow_fallbacks === "boolean",
    `the rendered config has a routing rule for ${key} (${JSON.stringify(rule)})`,
  );
  // An install without a provider allow-list renders no `only`; add one so the
  // probe covers every field of the rule.
  if (rule !== undefined) rule.only = ["probe-first", "probe-second"];
}
const expectedRule = (model) => models[model]?.params?.provider;

const keyPath = join(scratchDir, "standin.key");
const certPath = join(scratchDir, "standin.crt");
await promisify(execFile)("openssl", [
  ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${HOST}`],
  ...["-addext", `subjectAltName=DNS:${HOST}`, "-keyout", keyPath, "-out", certPath],
]);
const tlsFiles = { key: await readFile(keyPath), cert: await readFile(certPath) };

const sendJson = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

const answerModelList = (res) =>
  sendJson(res, 200, {
    data: Object.keys(models).map((key) => {
      const id = key.replace(/^openrouter\//, "");
      return {
        id,
        name: id,
        context_length: 32768,
        architecture: { input_modalities: ["text"], output_modalities: ["text"] },
        pricing: { prompt: "0", completion: "0" },
        supported_parameters: ["tools", "response_format"],
        top_provider: { max_completion_tokens: 4096 },
      };
    }),
  });

const answerCompletion = (res, { model, stream }) => {
  const message = { role: "assistant", content: JSON.stringify({ probe: PROBE_REPLY }) };
  if (!stream) {
    sendJson(res, 200, {
      id: "probe",
      object: "chat.completion",
      created: 0,
      model,
      choices: [{ index: 0, message, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    return;
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const choice of [
    { index: 0, delta: message, finish_reason: null },
    { index: 0, delta: {}, finish_reason: "stop" },
  ]) {
    const chunk = { id: "probe", object: "chat.completion.chunk", created: 0, model, choices: [choice] };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.end("data: [DONE]\n\n");
};

const startStandIn = async () => {
  const completions = [];
  const server = createHttpsServer(tlsFiles, (req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/api/v1/chat/completions") {
        const body = JSON.parse(raw);
        completions.push({ host: req.headers.host, raw, body });
        answerCompletion(res, body);
      } else if (req.method === "GET" && /\/models(\?|$)/.test(req.url)) {
        answerModelList(res);
      } else {
        sendJson(res, 404, {});
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, completions, port: server.address().port };
};

const freePort = () =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const run = (args, env) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("exit", (code) => resolve({ code, stdout, output }));
  });

const runCase = async (name, entry) => {
  const dir = join(scratchDir, name);
  const home = join(dir, "home");
  const configPath = join(home, ".openclaw", "openclaw.json5");
  await mkdir(dirname(configPath), { recursive: true });
  await mkdir(join(dir, "tmp"), { recursive: true });
  const standIn = await startStandIn();
  const port = await freePort();

  const config = structuredClone(rendered);
  config.gateway = { ...config.gateway, port };
  config.agents.defaults.models = structuredClone(models);
  // Matrix and lobster are plugins node installs into the gateway's own state
  // dir; the probe calls llm-task the way lobster does, over /tools/invoke.
  delete config.channels?.matrix;
  config.bindings = (config.bindings ?? []).filter((binding) => binding.match?.channel !== "matrix");
  if (config.bindings.length === 0) delete config.bindings;
  for (const plugin of EXTERNAL_PLUGINS) delete config.plugins?.entries?.[plugin];
  if (Array.isArray(config.plugins?.allow)) {
    config.plugins.allow = config.plugins.allow.filter((plugin) => !EXTERNAL_PLUGINS.includes(plugin));
  }
  await writeFile(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });

  // The agent CLI gets the preload too: it may run the turn itself when it
  // cannot reach the gateway.
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    OPENCLAW_HOME: home,
    OPENCLAW_CONFIG: configPath,
    OPENCLAW_CONFIG_PATH: configPath,
    TMPDIR: join(dir, "tmp"),
    OPENROUTER_API_KEY: "routing-probe-key",
    CI: "1",
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    NODE_EXTRA_CA_CERTS: certPath,
    SOVEREIGN_CI_STANDIN_PORT: String(standIn.port),
  };
  const gatewayLog = createWriteStream(join(dir, "gateway.log"));
  const gateway = spawn(
    process.execPath,
    [entry, "gateway", "run", "--allow-unconfigured", "--bind", "loopback", "--port", String(port)],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  gateway.stdout.pipe(gatewayLog, { end: false });
  gateway.stderr.pipe(gatewayLog, { end: false });
  let exited = null;
  gateway.on("exit", (code, signal) => {
    exited = { code, signal };
  });

  const result = { case: name, listening: false };
  try {
    for (let i = 0; i < 180 && exited === null && !result.listening; i += 1) {
      result.listening = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) })
        .then(() => true)
        .catch(() => false);
      if (!result.listening) await sleep(1000);
    }
    result.exited = exited;
    if (!result.listening) return result;

    const chat = await run(
      [entry, "agent", "--agent", chatAgent, "--message", CHAT_MARKER, "--json", "--timeout", "120"],
      env,
    );
    result.chatReplied = chat.code === 0 && chat.stdout.includes(PROBE_REPLY);
    if (!result.chatReplied) result.chatOutput = chat.output.slice(-2000);

    const response = await fetch(`http://127.0.0.1:${port}/tools/invoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.gateway?.auth?.token}`,
      },
      body: JSON.stringify({
        tool: "llm-task",
        action: "json",
        args: { prompt: REVIEW_MARKER, timeoutMs: 60000, input: { subject: "probe" } },
        sessionKey: `agent:${scanAgent}:main`,
      }),
      signal: AbortSignal.timeout(90000),
    });
    const reviewText = await response.text();
    result.reviewReplied = response.status === 200 && reviewText.includes(PROBE_REPLY);
    if (!result.reviewReplied) result.reviewOutput = reviewText.slice(0, 2000);
  } finally {
    if (exited === null) {
      gateway.kill("SIGTERM");
      for (let i = 0; i < 20 && exited === null; i += 1) await sleep(500);
      if (exited === null) gateway.kill("SIGKILL");
    }
    gatewayLog.end();
    standIn.server.closeAllConnections();
    standIn.server.close();
  }
  await writeFile(
    join(dir, "requests.json"),
    JSON.stringify(standIn.completions.map(({ host, body }) => ({ host, body })), null, 2),
  );
  const requestsWith = (marker) =>
    standIn.completions
      .filter(({ raw }) => raw.includes(marker))
      .map(({ host, body }) => ({ host, model: body.model, provider: body.provider ?? null }));
  result.chatRequests = requestsWith(CHAT_MARKER);
  result.reviewRequests = requestsWith(REVIEW_MARKER);
  return result;
};

const carriesRule = (requests, model) =>
  requests.length > 0 &&
  requests.every(({ provider }) => isDeepStrictEqual(provider, expectedRule(model)));
const wentToOpenRouter = (requests, model) =>
  requests.length > 0 &&
  requests.every((request) => request.host === HOST && modelKey(request.model) === model);

const summary = { chatAgent, scanAgent, chatModel, reviewModel, cases: [] };
if (failures.length === 0) {
  summary.cases = await Promise.all([
    runCase("installed", openclawEntry),
    runCase("control", controlEntry),
  ]);
}
for (const result of summary.cases) {
  const { case: name, chatRequests, reviewRequests } = result;
  check(result.listening, `${name}: the gateway listens (${JSON.stringify(result.exited)})`);
  if (!result.listening) continue;
  check(
    result.chatReplied && wentToOpenRouter(chatRequests, chatModel),
    `${name}: the chat turn of ${chatAgent} reached ${HOST} as ${chatModel}`,
  );
  check(
    result.reviewReplied && wentToOpenRouter(reviewRequests, reviewModel),
    `${name}: the llm-task call of ${scanAgent} reached ${HOST} as ${reviewModel}`,
  );
  check(carriesRule(chatRequests, chatModel), `${name}: chat requests carry the configured routing rule`);
  if (name === "installed") {
    check(
      carriesRule(reviewRequests, reviewModel),
      `${name}: llm-task requests carry the configured routing rule`,
    );
  } else {
    check(
      reviewRequests.length > 0 && reviewRequests.every(({ provider }) => provider === null),
      `${name}: llm-task requests of the packaged plugin carry no routing rule`,
    );
  }
}
console.log(JSON.stringify(summary));
process.exitCode = failures.length === 0 ? 0 : 1;
