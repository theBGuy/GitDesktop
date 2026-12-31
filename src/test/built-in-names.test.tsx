import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import { diffLang } from "@/features/diff/diff-lang";
import { HighlightedCode } from "@/features/diff/HighlightedCode";
import { HighlightedLine } from "@/features/diff/HighlightedLine";
import { imageMime } from "@/features/diff/ImageDiff";
import { renderWithClient } from "./markdown-mermaid-fixtures";

// Names every JavaScript object already has, which a plain lookup finds.

const CODE = "let a = 1;";

afterEach(cleanup);

describe("diffLang", () => {
  const NAMES = [
    "constructor",
    "a.constructor",
    "src/A.Constructor",
    "__proto__",
    "a.__proto__",
  ];

  it.each(NAMES)("knows no language for %s, with no user map", (path) => {
    expect(diffLang(path)).toBeUndefined();
  });

  it.each(NAMES)("knows no language for %s, with an empty user map", (path) => {
    expect(diffLang(path, {})).toBeUndefined();
  });

  it("answers a user map's own entry for such a name", () => {
    expect(diffLang("a.constructor", { constructor: "ruby" })).toBe("ruby");
    // JSON.parse makes "__proto__" an own entry; an object literal would not.
    expect(diffLang("a.__proto__", JSON.parse('{"__proto__":"ruby"}'))).toBe(
      "ruby",
    );
  });

  it("keeps its other answers", () => {
    expect(diffLang("src/a.ts")).toBe("typescript");
    expect(diffLang("src/Dockerfile")).toBe("dockerfile");
    expect(diffLang("a.ts", { ts: "ruby" })).toBe("ruby");
    // An empty entry falls through to the built-in one.
    expect(diffLang("a.ts", { ts: "" })).toBe("typescript");
    expect(diffLang(".gitignore")).toBeUndefined();
  });
});

describe("imageMime", () => {
  it.each(["a.constructor", "a.__proto__"])("takes %s for no image", (path) => {
    expect(imageMime(path)).toBeNull();
  });

  it("keeps its other answers", () => {
    expect(imageMime("a.png")).toBe("image/png");
    expect(imageMime("a.SVG")).toBe("image/svg+xml");
    expect(imageMime("a.txt")).toBeNull();
    expect(imageMime("png")).toBeNull();
  });
});

describe("rendered", () => {
  it.each(["constructor", "__proto__"])(
    "shows a Markdown code block labelled %s and the text around it",
    (tag) => {
      const body = ["before", "", `\`\`\`${tag}`, CODE, "```", "", "after"];
      const { container } = renderWithClient(
        <Markdown>{body.join("\n")}</Markdown>,
      );
      expect(container.querySelector("pre")).toHaveTextContent(CODE);
      expect(container).toHaveTextContent(/before.*after/);
    },
  );

  it("shows a Blame line of a file with such an extension", () => {
    const { container } = render(
      <HighlightedLine content={CODE} language={diffLang("a.constructor")} />,
    );
    expect(container).toHaveTextContent(CODE);
  });

  it("shows a whole file with such a name", () => {
    const { container } = render(
      <HighlightedCode path="constructor" content={CODE} />,
    );
    expect(container).toHaveTextContent(CODE);
  });
});
