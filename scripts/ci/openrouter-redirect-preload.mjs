// Loaded into a probe OpenClaw with --import. Sends every TLS connection to
// openrouter.ai to the local stand-in on 127.0.0.1:$SOVEREIGN_CI_STANDIN_PORT,
// below the HTTP layer: OpenClaw keeps its real provider address, which is what
// decides how it builds the request.
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import tls from "node:tls";

const HOST = "openrouter.ai";
const port = Number(process.env.SOVEREIGN_CI_STANDIN_PORT);
if (!Number.isInteger(port) || port <= 0) {
  throw new Error("SOVEREIGN_CI_STANDIN_PORT is not a port");
}
// OpenClaw refuses hosts that resolve to private or reserved addresses, so the
// lookup answers with a public one. It is never dialled.
const ADDRESS = "104.18.2.115";

const answer = (options) =>
  options?.all ? [{ address: ADDRESS, family: 4 }] : { address: ADDRESS, family: 4 };
const { lookup } = dns;
dns.lookup = function (hostname, options, callback) {
  if (hostname !== HOST) return lookup.apply(this, arguments);
  const done = typeof options === "function" ? options : callback;
  const result = answer(typeof options === "object" ? options : undefined);
  process.nextTick(() =>
    Array.isArray(result) ? done(null, result) : done(null, result.address, result.family),
  );
};
const promisesLookup = dns.promises.lookup;
dns.promises.lookup = async function (hostname, options) {
  return hostname === HOST ? answer(options) : promisesLookup.apply(this, arguments);
};

const { connect } = tls;
tls.connect = function (options, ...rest) {
  if (
    typeof options === "object" &&
    options !== null &&
    (options.servername === HOST || options.host === HOST || options.hostname === HOST)
  ) {
    const { lookup: _lookup, path: _path, ...kept } = options;
    return connect.call(
      this,
      { ...kept, servername: HOST, host: "127.0.0.1", hostname: "127.0.0.1", port },
      ...rest,
    );
  }
  return connect.call(this, options, ...rest);
};
syncBuiltinESMExports();
