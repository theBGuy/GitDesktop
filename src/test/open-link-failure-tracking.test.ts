import { beforeEach, describe, expect, it, vi } from "vitest";
import { posthog } from "@/lib/analytics/posthog";
import { redactOpenedUrl } from "@/lib/analytics/scrub-error";
import { trackOpenLinkFailure } from "@/lib/analytics/track";

vi.mock("@/lib/analytics/posthog", () => ({
  posthog: { capture: vi.fn() },
}));

const capture = () => vi.mocked(posthog?.capture ?? vi.fn());

function sent() {
  expect(capture()).toHaveBeenCalledTimes(1);
  const [name, properties] = capture().mock.calls[0];
  expect(name).toBe("error_caught");
  return properties as { error_kind: string; fatal: boolean; message: string };
}

beforeEach(() => {
  capture().mockReset();
});

describe("trackOpenLinkFailure", () => {
  it("redacts the URL from the plugin's string refusal", () => {
    const href = "ftp://example.com/a/b?c=d";
    trackOpenLinkFailure(`Not allowed to open url ${href}`, href);
    const props = sent();
    expect(props.error_kind).toBe("string");
    expect(props.fatal).toBe(false);
    expect(props.message).toContain("<url>");
    expect(props.message).not.toContain("example.com");
    expect(props.message).not.toContain("a/b?c=d");
  });

  it("redacts an Error's message, keeps its name and leaves it unchanged", () => {
    const href = "https://example.com/owner/repo/pull/7";
    const failure = new TypeError(`could not open ${href} in a browser`);
    trackOpenLinkFailure(failure, href);
    const props = sent();
    expect(props.error_kind).toBe("TypeError");
    expect(props.message).toBe("could not open <url> in a browser");
    expect(failure.message).toBe(`could not open ${href} in a browser`);
  });

  it("replaces every occurrence of the URL", () => {
    const href = "https://example.com/x";
    trackOpenLinkFailure(`first ${href} then ${href}`, href);
    expect(sent().message).toBe("first <url> then <url>");
  });

  it("redacts a URL argument by its href", () => {
    const url = new URL("../x", "https://example.com/a/b/");
    trackOpenLinkFailure(`Not allowed to open url ${url.href}`, url);
    expect(sent().message).toBe("Not allowed to open url <url>");
  });
});

describe("redactOpenedUrl", () => {
  const href = "https://example.com/x";

  it("returns the very same value when the text lacks the URL", () => {
    const text = "the OS could not open it";
    const error = new Error("the OS could not open it");
    const other = { code: 5 };
    expect(redactOpenedUrl(text, href)).toBe(text);
    expect(redactOpenedUrl(error, href)).toBe(error);
    expect(redactOpenedUrl(other, href)).toBe(other);
  });

  it("returns the value untouched for an empty href", () => {
    const text = "Not allowed to open url ";
    const error = new Error("abc");
    expect(redactOpenedUrl(text, "")).toBe(text);
    expect(redactOpenedUrl(error, "")).toBe(error);
  });

  it("returns a new Error rather than mutating the caught one", () => {
    const error = new RangeError(`bad ${href}`);
    const out = redactOpenedUrl(error, href);
    expect(out).not.toBe(error);
    expect(out).toBeInstanceOf(Error);
    expect((out as Error).message).toBe("bad <url>");
    expect((out as Error).name).toBe("RangeError");
    expect(error.message).toBe(`bad ${href}`);
  });

  it("redacts the URL from an Error's name, which is sent as its kind", () => {
    const error = new Error("no browser");
    error.name = `OpenError(${href})`;
    const out = redactOpenedUrl(error, href);
    expect(out).not.toBe(error);
    expect((out as Error).name).toBe("OpenError(<url>)");
    expect((out as Error).message).toBe("no browser");
    expect(error.name).toBe(`OpenError(${href})`);
    trackOpenLinkFailure(error, href);
    expect(sent().error_kind).toBe("OpenError(<url>)");
  });
});
