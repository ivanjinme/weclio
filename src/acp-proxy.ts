import { ProxyArgumentError } from "./acp-proxy/args.js";
import { runProxy } from "./acp-proxy/proxy.js";
import { log, setLogStream } from "./logger.js";

setLogStream("stderr");
try {
  const result = await runProxy(process.argv.slice(2));
  if (result.signal) process.kill(process.pid, result.signal);
  else process.exitCode = result.code ?? 1;
} catch (error) {
  if (error instanceof ProxyArgumentError) process.stderr.write(error.message + "\n");
  else log("startup_failed");
  process.exitCode = 1;
}
