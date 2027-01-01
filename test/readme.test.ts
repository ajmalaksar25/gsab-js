import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readme = readFileSync(join(root, "README.md"), "utf-8");

test("README examples type-check against the source", () => {
  const examples = new Map(
    [...readme.matchAll(/```(js|ts)\n([\s\S]*?)```/g)].map(([, language, code], i) => [
      join(root, `readme-example-${i + 1}.m${language}`).replaceAll("\\", "/"),
      code!,
    ]),
  );
  assert.ok(examples.size, "README.md has no js or ts examples");

  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
    types: ["node"],
    allowJs: true,
    checkJs: true,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    paths: { "gsab-js": [join(root, "src/index.ts")], "gsab-js/*": [join(root, "src/*")] },
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (path) => examples.has(path) || fileExists(path);
  host.readFile = (path) => examples.get(path) ?? readFile(path);
  host.getSourceFile = (path, ...rest) =>
    examples.has(path)
      ? ts.createSourceFile(path, examples.get(path)!, ts.ScriptTarget.ES2022)
      : getSourceFile(path, ...rest);

  const program = ts.createProgram([...examples.keys()], options, host);
  const errors = [...examples.keys()].flatMap((path) =>
    ts
      .getPreEmitDiagnostics(program, program.getSourceFile(path))
      .map((d) => `${path.split("/").pop()}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`),
  );
  assert.deepEqual(errors, []);
});

test("README links are absolute", () => {
  const links = [...readme.matchAll(/\]\(([^)\s]+)\)|(?:src|srcset|href)="([^"]+)"/g)].map((m) => m[1] ?? m[2]!);
  assert.deepEqual(links.filter((link) => !link.startsWith("https://")), [], "use full https:// URLs");
});
