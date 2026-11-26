import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { DEFAULT_CHECKS, parseInputs } from "../../src/inputs";

// action.yml is read by the runner (to start the action) and by GitHub Marketplace (to list it): a file that is not valid
// YAML breaks both silently, so it is parsed here as strictly as they do.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const text = readFileSync(path.join(root, "action.yml"), "utf8");

interface ActionYml {
  name: string;
  description: string;
  author: string;
  branding: { icon: string; color: string };
  inputs: Record<string, { description: string; required: boolean; default?: string }>;
  outputs: Record<string, { description: string }>;
  runs: { using: string; main: string };
}

describe("action.yml", () => {
  const yml = parse(text, { strict: true, uniqueKeys: true, prettyErrors: true }) as ActionYml;

  it("is valid YAML with the keys the runner and the Marketplace need", () => {
    expect(Object.keys(yml)).toEqual(["name", "description", "author", "branding", "inputs", "outputs", "runs"]);
    expect(yml.runs).toEqual({ using: "node24", main: "dist/index.js" });
    expect(yml.name.length).toBeLessThanOrEqual(100);
    expect(yml.description.length).toBeLessThanOrEqual(125); // GitHub Marketplace limit
    expect(yml.branding).toEqual({ icon: "check-circle", color: "blue" });
  });

  it("gives every input and output a description and only the fields the runner knows", () => {
    for (const [name, input] of Object.entries(yml.inputs)) {
      expect(typeof input.description, name).toBe("string");
      expect(typeof input.required, name).toBe("boolean");
      for (const key of Object.keys(input)) expect(["description", "required", "default"], `${name}.${key}`).toContain(key);
      if (input.default !== undefined) expect(typeof input.default, name).toBe("string");
    }
    for (const [name, output] of Object.entries(yml.outputs)) expect(typeof output.description, name).toBe("string");
  });

  it("declares exactly the inputs the code reads, with the documented defaults", () => {
    const read = new Set<string>();
    try {
      parseInputs((name) => {
        read.add(name);
        return { url: "https://preview.example/", "api-key": `bk_${"T".repeat(43)}` }[name] ?? "";
      });
    } catch {
      // only the names matter here
    }
    read.add("github-token"); // read in run.ts through parseInputs as well; listed for clarity
    expect(Object.keys(yml.inputs).sort()).toEqual([...read].sort());
    expect(yml.inputs.checks?.default?.split(/,\s*/)).toEqual([...DEFAULT_CHECKS]);
    expect(yml.inputs["fail-on"]?.default).toBe("high");
    expect(yml.inputs["github-token"]?.default).toBe("${{ github.token }}");
    expect(Object.entries(yml.inputs).filter(([, i]) => i.required).map(([n]) => n)).toEqual(["url", "api-key"]);
  });
});
