// The few GitHub Actions runner features this action needs (inputs, outputs, job summary, log commands, masking), written
// out instead of depending on @actions/core: the bundle stays small and has no third-party runtime code.
// Runner reference: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { EOL } from "node:os";

export type Env = Record<string, string | undefined>;

/** The runner side of the action, injectable for tests. */
export interface Runtime {
  input(name: string): string;
  setOutput(name: string, value: string): void;
  appendSummary(markdown: string): void;
  info(message: string): void;
  warning(message: string): void;
  error(message: string): void;
  mask(secret: string): void;
  group<T>(title: string, run: () => Promise<T>): Promise<T>;
  env: Env;
}

/** Workflow command property and message escaping (as the runner expects it). */
export const escapeData = (s: string) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

/** `name<<delimiter` file format of GITHUB_OUTPUT, with a delimiter that cannot occur in the value. */
export function fileCommand(name: string, value: string): string {
  let delimiter = `ghadelimiter_${randomUUID()}`;
  while (value.includes(delimiter)) delimiter = `ghadelimiter_${randomUUID()}`;
  return `${name}<<${delimiter}${EOL}${value}${EOL}${delimiter}${EOL}`;
}

/** The input as the runner passes it (INPUT_<NAME>, spaces as underscores, upper case), trimmed. */
export const readInput = (env: Env, name: string) => (env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();

export function processRuntime(env: Env = process.env, write: (s: string) => void = (s) => process.stdout.write(s)): Runtime {
  const command = (name: string, message: string) => write(`::${name}::${escapeData(message)}${EOL}`);
  return {
    env,
    input: (name) => readInput(env, name),
    setOutput(name, value) {
      if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, fileCommand(name, value), "utf8");
    },
    appendSummary(markdown) {
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown + EOL, "utf8");
    },
    info: (message) => write(message + EOL),
    warning: (message) => command("warning", message),
    error: (message) => command("error", message),
    mask: (secret) => {
      if (secret) command("add-mask", secret);
    },
    async group(title, run) {
      command("group", title);
      try {
        return await run();
      } finally {
        write(`::endgroup::${EOL}`);
      }
    },
  };
}
