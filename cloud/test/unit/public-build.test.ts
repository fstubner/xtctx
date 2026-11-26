import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

// The public server ships no payment integration: a deployment that charges for
// access composes its own code through `runCli({ access })`. These checks read
// what is built and shipped, not the TypeScript, so a stray import fails here.

const cloud = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

// `[REDACTED:stripe_key]` is the secret redactor's label for a leaked key and stays.
const PAYMENT = [/stripe(?!_key\])/i, /\/billing\b/i, /HOSTED_MESSAGE_QUOTA/, /\bcheckout\b/i, /\btrial\b/i];

function paymentMatches(text: string): string[] {
  return PAYMENT.flatMap((re) => {
    const m = re.exec(text);
    return m ? [`${re} at …${text.slice(Math.max(0, m.index - 40), m.index + 40)}…`] : [];
  });
}

describe("public cloud build", () => {
  it.each(["server", "worker"])("bundles %s with no payment code", async (entry) => {
    // Same options as build.mjs.
    const result = await build({
      entryPoints: [cloud(`src/${entry}.ts`)],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      packages: "external",
      write: false,
      metafile: true,
    });
    expect(paymentMatches(result.outputFiles[0].text)).toEqual([]);
    expect(Object.keys(result.metafile.inputs).filter((p) => /billing|stripe/i.test(p))).toEqual([]);
  });

  it("ships dashboard assets with no payment UI", () => {
    const dir = cloud("src/dashboard");
    for (const file of readdirSync(dir)) {
      expect(paymentMatches(readFileSync(`${dir}/${file}`, "utf8")), file).toEqual([]);
    }
  });

  it("declares no payment dependency or configuration", () => {
    const pkg = JSON.parse(readFileSync(cloud("package.json"), "utf8")) as Record<string, Record<string, string>>;
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    expect(deps.filter((d) => /stripe|billing|payment/i.test(d))).toEqual([]);
    for (const file of ["docker-compose.yml", "README.md", "Dockerfile"]) {
      expect(paymentMatches(readFileSync(cloud(file), "utf8")), file).toEqual([]);
    }
  });

  it("creates no payment schema", () => {
    const dir = cloud("migrations");
    for (const file of readdirSync(dir)) {
      const sql = readFileSync(`${dir}/${file}`, "utf8");
      expect([...paymentMatches(sql), ...(/subscriptions/i.test(sql) ? ["subscriptions"] : [])], file).toEqual([]);
    }
  });
});
