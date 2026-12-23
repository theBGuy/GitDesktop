import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LineEndingsSection } from "@/features/settings/GitSection";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitGlobalAutocrlf: vi.fn(async () => "true"),
}));

const clients: QueryClient[] = [];

afterEach(() => {
  cleanup();
  for (const c of clients.splice(0)) c.clear();
});

// The vendored trigger draws its value as a flex line clamp, which cuts without
// an ellipsis. jsdom lays nothing out, so this pins the call-site classes.
// Control: drop the SelectValue's className; red: the class assertion.
describe("the line endings select", () => {
  it("ends a choice that doesn't fit in an ellipsis", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    clients.push(client);
    render(
      <QueryClientProvider client={client}>
        <LineEndingsSection />
      </QueryClientProvider>,
    );
    const field = screen.getByRole("combobox");
    await screen.findByText(/check out CRLF/);
    const value = field.querySelector('[data-slot="select-value"]');
    expect(value).toHaveClass("truncate", "block!");
  });
});
