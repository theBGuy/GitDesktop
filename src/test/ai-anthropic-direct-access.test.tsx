import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { generateText, streamText } from "ai";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createModel } from "@/lib/ai/model-factory";
import { useAvailableModels } from "@/lib/ai/models";
import type { AiSettings } from "@/lib/ai/types";

const tauriFetchMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: tauriFetchMock }));
vi.mock("@/lib/git/api", () => ({ getSecret: async () => "test-key" }));

const OPT_IN = "anthropic-dangerous-direct-browser-access";

const settings = {
  provider: "anthropic",
  model: "claude-test",
} as AiSettings;

/** Headers of the request the app handed to the Tauri fetch for exactly
 *  `host`, and `pathname` when given. */
function sentHeaders(host: string, pathname?: string): Headers {
  const call = tauriFetchMock.mock.calls.find(([input]) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    return (
      url.hostname === host &&
      (pathname === undefined || url.pathname === pathname)
    );
  });
  if (!call) throw new Error(`no request reached ${host}${pathname ?? ""}`);
  const [input, init] = call as [RequestInfo | URL, RequestInit | undefined];
  return new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
}

describe("Anthropic direct-access opt-in header", () => {
  beforeEach(() => {
    tauriFetchMock.mockReset();
  });

  it("rides the inference request", async () => {
    tauriFetchMock.mockResolvedValue(new Response("{}", { status: 500 }));
    await generateText({
      model: createModel(settings, "test-key"),
      prompt: "hi",
      maxRetries: 0,
    }).catch(() => undefined);
    const headers = sentHeaders("api.anthropic.com");
    expect(headers.get(OPT_IN)).toBe("true");
    expect(headers.get("x-api-key")).toBe("test-key");
  });

  it("rides the streaming inference request", async () => {
    tauriFetchMock.mockResolvedValue(new Response("{}", { status: 500 }));
    await streamText({
      model: createModel(settings, "test-key"),
      prompt: "hi",
      maxRetries: 0,
      onError: () => undefined,
    }).consumeStream();
    const headers = sentHeaders("api.anthropic.com");
    expect(headers.get(OPT_IN)).toBe("true");
    expect(headers.get("x-api-key")).toBe("test-key");
  });

  it("rides the live model-list request", async () => {
    tauriFetchMock.mockResolvedValue(
      Response.json({ data: [{ id: "claude-test" }] }),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => useAvailableModels(settings, true), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    await waitFor(() => expect(result.current.data?.live).toBe(true));
    const headers = sentHeaders("api.anthropic.com", "/v1/models");
    expect(headers.get(OPT_IN)).toBe("true");
    expect(headers.get("x-api-key")).toBe("test-key");
  });

  it("stays off other providers' requests", async () => {
    tauriFetchMock.mockResolvedValue(new Response("{}", { status: 500 }));
    await generateText({
      model: createModel({ ...settings, provider: "openai" }, "test-key"),
      prompt: "hi",
      maxRetries: 0,
    }).catch(() => undefined);
    const headers = sentHeaders("api.openai.com");
    expect(headers.has(OPT_IN)).toBe(false);
    expect(headers.has("x-api-key")).toBe(false);
  });
});
