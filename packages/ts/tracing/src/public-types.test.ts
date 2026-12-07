import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const packageDir = path.resolve(__dirname, "..");

/** Emits `src/client.ts`'s declarations with the build's own tsconfig. */
function emittedClientDeclarations(): ts.SourceFile {
  const configPath = path.join(packageDir, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    packageDir,
  );
  const program = ts.createProgram({
    rootNames: [path.join(packageDir, "src", "client.ts")],
    options: {
      ...parsed.options,
      emitDeclarationOnly: true,
      declarationMap: false,
      sourceMap: false,
    },
  });
  let text: string | undefined;
  program.emit(undefined, (fileName, data) => {
    if (path.basename(fileName) === "client.d.ts") text = data;
  });
  if (text === undefined) throw new Error("client.d.ts was not emitted");
  return ts.createSourceFile("client.d.ts", text, ts.ScriptTarget.Latest);
}

function classMembers(file: ts.SourceFile, name: string): string[] {
  const declaration = file.statements.find(
    (statement): statement is ts.ClassDeclaration =>
      ts.isClassDeclaration(statement) && statement.name?.text === name,
  );
  if (!declaration) throw new Error(`${name} is not declared`);
  return declaration.members.flatMap((member) =>
    member.name ? [member.name.getText(file)] : [],
  );
}

describe("published declarations", () => {
  // Emitting declarations type-checks client.ts's whole import graph, which
  // can outlast vitest's 5-second default on a loaded CI runner.
  it(
    "leave internal helpers off the exported client classes",
    { timeout: 60_000 },
    () => {
      const file = emittedClientDeclarations();

      const traceContext = classMembers(file, "TraceContext");
      expect(traceContext).toContain("output");
      expect(traceContext).not.toContain("hasOutput");
      expect(traceContext).not.toContain("markPayloadFinal");
      expect(traceContext).not.toContain("interrupt");

      for (const handle of ["SpanHandle", "NoopSpanHandle"]) {
        const members = classMembers(file, handle);
        expect(members).toContain("end");
        expect(members).not.toContain("failUnfinished");
        expect(members).not.toContain("closeUnfinished");
        expect(members).not.toContain("endUnfinished");
      }
    },
  );
});
