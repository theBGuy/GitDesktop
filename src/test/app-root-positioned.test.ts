import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const APP = "src/App.tsx";

/** Class-token lists of every JSX opening element whose `className` is a
 *  string literal. */
function literalClassNames(source: string): string[][] {
  const sf = ts.createSourceFile(
    APP,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const found: string[][] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      for (const prop of node.attributes.properties) {
        if (
          ts.isJsxAttribute(prop) &&
          prop.name.getText(sf) === "className" &&
          prop.initializer &&
          ts.isStringLiteral(prop.initializer)
        ) {
          found.push(prop.initializer.text.split(/\s+/).filter(Boolean));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** The failed clause's text, or null when the app root is positioned. */
function rootProblem(source: string): string | null {
  const roots = literalClassNames(source).filter(
    (tokens) => tokens.includes("h-screen") && tokens.includes("overflow-clip"),
  );
  if (roots.length !== 1)
    return `expected exactly one h-screen overflow-clip root, found ${roots.length}`;
  if (!roots[0].includes("relative"))
    return "the app root is not positioned (no `relative`)";
  return null;
}

describe("the app root", () => {
  const source = readFileSync(APP, "utf8");
  const ROOT = '"relative flex h-screen flex-col overflow-clip"';

  it("is positioned, so its clip contains unpositioned absolute descendants", () => {
    expect(rootProblem(source)).toBeNull();
  });

  it("pin controls go red", () => {
    expect(source.includes(ROOT)).toBe(true);
    expect(
      rootProblem(
        source.replace(ROOT, '"flex h-screen flex-col overflow-clip"'),
      ),
    ).toBe("the app root is not positioned (no `relative`)");
    expect(
      rootProblem(
        source.replace(
          `<div className=${ROOT}>`,
          `<div className=${ROOT} /><div className=${ROOT}>`,
        ),
      ),
    ).toBe("expected exactly one h-screen overflow-clip root, found 2");
  });
});
