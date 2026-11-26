// Entry point of dist/index.js (action.yml runs.main). Exit code 1 when the checks fail per fail-on or the run could not
// complete; 0 otherwise.
import { run } from "./run";
import { processRuntime } from "./runtime";

const rt = processRuntime();
run(rt).then(
  (outcome) => {
    process.exitCode = outcome === "passed" ? 0 : 1;
  },
  (e: unknown) => {
    rt.error(`BACKLNK action failed unexpectedly: ${e instanceof Error ? e.message : String(e)}`);
    rt.setOutput("result", "error");
    process.exitCode = 1;
  },
);
