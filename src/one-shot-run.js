// Folio (#77): whether the Claude Code run that started a hook ends with its turn.
//
// `asyncRewake` runs a hook in the background, except in a run that got its prompt as an argument or
// as plain text (`claude -p "<prompt>"`): there Claude Code waits for the hook before it exits, so
// a wake hook would hold the run open for its whole 24 hours. A run fed with `--input-format
// stream-json` keeps the hook in the background and is woken as usual.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const COMMAND_LINE_TIMEOUT_MS = 5000;

/**
 * The arguments of a Windows command line. Inside an argument, `\"` is a literal quote.
 * @param {string} line
 */
export function splitWindowsCommandLine(line) {
  const tokens = line.match(/(?:\\["\\]|"(?:\\["\\]|[^"])*"?|[^\s"])+/g) || [];
  return tokens.map((token) => token.replace(/\\"|"/g, (quote) => (quote === '"' ? "" : '"')));
}

/**
 * @param {string[]} args the command line, the program first
 * @param {{ unattended?: boolean }} [options] `unattended`: nobody is at the run, print flag or not
 */
export function isOneShotCommand(args, { unattended = false } = {}) {
  const end = args.indexOf("--");
  const flags = args.slice(1, end < 0 ? undefined : end);
  const streamed = flags.some(
    (flag, index) =>
      flag === "--input-format=stream-json" || (flag === "--input-format" && flags[index + 1] === "stream-json"),
  );
  if (streamed) return false;
  // Short flags combine: `-cp` is `-c -p`.
  return unattended || flags.some((flag) => flag === "--print" || /^-[a-z]*p[a-z]*$/i.test(flag));
}

/**
 * The arguments of a running process; throws or answers none when they cannot be read.
 * @param {string} pid
 * @returns {Promise<string[]>}
 */
export async function processArgs(pid) {
  if (process.platform === "linux") {
    return (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").slice(0, -1);
  }
  const options = { encoding: /** @type {const} */ ("utf8"), timeout: COMMAND_LINE_TIMEOUT_MS, windowsHide: true };
  if (process.platform !== "win32") {
    // `ps` joins the arguments with spaces, so a prompt that names a flag can look like one.
    const { stdout } = await execFileAsync("ps", ["-ww", "-o", "command=", "-p", pid], options);
    return stdout.trim().split(/\s+/).filter(Boolean);
  }
  // UTF-8, because the console code page turns a prompt's curly quotes into plain ones.
  const script =
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
    `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`;
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    options,
  );
  return splitWindowsCommandLine(stdout.trim());
}

/**
 * Claude Code sets both variables for its hooks. `CLAUDE_CODE_SESSION_ATTENDED` is 1 in a terminal
 * and in the desktop app, which settles it without reading anything. Anything else is decided by
 * the command line of `CLAUDE_PID`, and a run that cannot be looked at counts as one-shot: a missed
 * wake is covered by the background poll, a run that never ends by nothing.
 * @param {NodeJS.ProcessEnv} env
 * @param {(pid: string) => Promise<string[]>} [readArgs]
 */
export async function isOneShotRun(env, readArgs = processArgs) {
  if (env.CLAUDE_CODE_SESSION_ATTENDED === "1") return false;
  const pid = env.CLAUDE_PID || "";
  if (!/^\d+$/.test(pid)) return true;
  const args = await readArgs(pid).catch(() => []);
  return args.length === 0 || isOneShotCommand(args, { unattended: env.CLAUDE_CODE_SESSION_ATTENDED === "0" });
}
