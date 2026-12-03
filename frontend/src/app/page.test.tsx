import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/app/lib/serverToken", () => ({
  getSession: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  RedirectType: { replace: "replace" },
  redirect: vi.fn(() => {
    throw new Error("NEXT_REDIRECT");
  }),
}));

import Home from "./page";
import { getSession } from "@/app/lib/serverToken";
import { redirect } from "next/navigation";

describe("/ (home)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("redirects to /datasets when signed in", async () => {
    vi.mocked(getSession).mockResolvedValue({ token: "t" });

    await expect(Home()).rejects.toThrow("NEXT_REDIRECT");
    expect(redirect).toHaveBeenCalledWith("/datasets", "replace");
  });

  it("renders the sign-in message when unauthenticated", async () => {
    vi.mocked(getSession).mockResolvedValue(null);

    const html = renderToStaticMarkup(await Home());

    expect(redirect).not.toHaveBeenCalled();
    expect(html).toContain(
      "You need to be signed in to see and download datasets.",
    );
  });
});
