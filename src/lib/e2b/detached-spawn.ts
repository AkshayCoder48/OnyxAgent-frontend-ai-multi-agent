/**
 * Detached process spawning inside an E2B sandbox (extracted from the
 * retired browser driver — Task 65 removed the use_browser tool; the
 * headless-agent runner's detached launch still needs this).
 *
 * The launcher (python3) exits in under a second, and the spawned process
 * runs in its own session, reparented away from the command tree, with
 * stdin from /dev/null and stdout/stderr appended to `logPath`. Use this
 * for anything that must survive the HTTP request that spawned it, E2B
 * envd's post-command cleanup, and any serverless function timeout
 * behind that request.
 */

function shellQuote(s: string): string {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

export function buildDetachedSpawnCommand(opts: {
  cwd: string;
  argv: string[];
  logPath: string;
}): string {
  const py = [
    "import os,subprocess,json;",
    "subprocess.Popen(json.loads(os.environ[\"ONYX_SPAWN_ARGV\"]),",
    "stdin=subprocess.DEVNULL,",
    "stdout=open(os.environ[\"ONYX_SPAWN_LOG\"],\"ab\"),",
    "stderr=subprocess.STDOUT,",
    "start_new_session=True)",
  ].join("");
  return [
    `cd ${shellQuote(opts.cwd)}`,
    `&& ONYX_SPAWN_ARGV=${shellQuote(JSON.stringify(opts.argv))}`,
    `ONYX_SPAWN_LOG=${shellQuote(opts.logPath)}`,
    `python3 -c ${shellQuote(py)}`,
  ].join(" ");
}
