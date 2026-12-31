import { cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import { diffLang } from "@/features/diff/diff-lang";
import { HighlightedCode } from "@/features/diff/HighlightedCode";
import { HighlightedLine } from "@/features/diff/HighlightedLine";
import { imageMime } from "@/features/diff/ImageDiff";
import { LanguagePicker } from "@/features/diff/LanguagePicker";
import { isBuiltinShikiLang } from "@/features/diff/shiki-highlighter";
import { FundingSection } from "@/features/repo-settings/FundingSection";
import { BrowseRegistryDialog } from "@/features/settings/mcp/BrowseRegistryDialog";
import {
  externalReviewerNames,
  fetchExternalFindings,
} from "@/lib/ai/external-context";
import { fundingGet } from "@/lib/git/api";
import type { ExternalReviewItem } from "@/lib/git/types";
import type { McpServer } from "@/lib/settings/api";
import {
  npmWeeklyDownloadsBatch,
  type RegistryCandidate,
  searchRegistry,
} from "@/lib/settings/mcp-registry";
import { startPrCreate, usePrCreatePhase } from "@/lib/stores/pr-create";
import { renderWithClient } from "./markdown-mermaid-fixtures";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  fundingGet: vi.fn(),
}));
vi.mock("@/lib/settings/mcp-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/mcp-registry")>()),
  searchRegistry: vi.fn(),
  npmWeeklyDownloadsBatch: vi.fn(),
}));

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

describe("isBuiltinShikiLang", () => {
  it.each(["constructor", "__proto__"])("answers false for %s", (id) => {
    expect(isBuiltinShikiLang(id)).toBe(false);
  });

  it("answers true for a language it has", () => {
    expect(isBuiltinShikiLang("rust")).toBe(true);
  });
});

describe("a head branch", () => {
  it.each(["constructor", "__proto__"])(
    "named %s has no create of its own while another runs",
    (head) => {
      // A repository of its own: the store outlives a test.
      const repo = `C:/${head}`;
      startPrCreate(repo, "feature-a", "main", {
        title: "A",
        draft: false,
        lens: "origin",
        noun: "pull request",
      });
      const phase = (name: string) =>
        renderHook(() => usePrCreatePhase(repo, name)).result.current;
      expect(phase("feature-a")).toBe("creating");
      expect(phase(head)).toBeNull();
    },
  );
});

describe("a forge login", () => {
  const by = (author: string): ExternalReviewItem => ({
    kind: "comment",
    author,
    isBot: true,
    body: "Looks good",
    path: "",
    line: 0,
    commitSha: "",
    state: "",
    isResolved: false,
    isOutdated: false,
    createdAt: "",
  });

  it("is an AI reviewer's only when the list names it", async () => {
    const authors = ["constructor", "Constructor", "__proto__", "coderabbitai"];
    const { items } = await fetchExternalFindings(
      "r",
      1,
      "gitlab",
      async () => ({
        items: authors.map(by),
        itemsTruncated: false,
      }),
    );
    expect(items.map(({ author }) => author)).toEqual(["coderabbitai"]);
  });

  it("is shown as written when the list has no name for it", () => {
    const authors = ["Constructor[bot]", "__proto__", "coderabbitai[bot]"];
    expect(externalReviewerNames(authors.map(by))).toEqual([
      "Constructor",
      "__proto__",
      "CodeRabbit",
    ]);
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
      expect(container.querySelector("[class*=hljs]")).toBeNull();
      expect(container).toHaveTextContent(/before.*after/);
    },
  );

  it("shows a Blame line of a file with such an extension", () => {
    const { container } = render(
      <HighlightedLine content={CODE} language={diffLang("a.constructor")} />,
    );
    expect(container).toHaveTextContent(CODE);
    expect(container.querySelector(".gd-code")).toBeNull();
  });

  it("shows a whole file with such a name", () => {
    const { container } = render(
      <HighlightedCode path="constructor" content={CODE} />,
    );
    expect(container).toHaveTextContent(CODE);
    expect(container.querySelector(".gd-code")).toBeNull();
  });

  it.each(["constructor", "__proto__"])(
    "shows a language a syntax file calls %s by that name",
    (name) => {
      render(<LanguagePicker value={name} onValueChange={() => undefined} />);
      expect(screen.getByRole("button")).toHaveTextContent(name);
    },
  );

  it("opens Sponsor on a funding file with such keys", async () => {
    vi.mocked(fundingGet).mockResolvedValue(
      "github: me\nconstructor: x\n__proto__: y\n",
    );
    renderWithClient(<FundingSection repoPath="C:/r" open />);
    expect(
      await screen.findByRole("textbox", { name: "GitHub Sponsors" }),
    ).toHaveValue("me");
  });

  it("gives no download count to a package that has none", async () => {
    const candidate = (npmPackage: string): RegistryCandidate => ({
      server: { name: npmPackage, transport: "stdio" } as unknown as McpServer,
      registryName: npmPackage,
      title: npmPackage,
      needsSetup: false,
      repo: null,
      npmPackage,
      status: "active",
      publishedAt: null,
      updatedAt: null,
    });
    vi.mocked(searchRegistry).mockResolvedValue({
      candidates: [candidate("constructor"), candidate("left-pad")],
      nextCursor: null,
    });
    vi.mocked(npmWeeklyDownloadsBatch).mockResolvedValue({ "left-pad": 5 });
    renderWithClient(
      <BrowseRegistryDialog
        existing={[]}
        allowedHosts={[]}
        onAllowHost={() => undefined}
        onAdd={() => undefined}
        onClose={() => undefined}
      />,
    );
    await screen.findByTitle("5 npm downloads last week");
    expect(
      screen.getAllByTitle(/npm downloads last week/).map((el) => el.title),
    ).toEqual(["5 npm downloads last week"]);
  });
});
