import { describe, expect, it } from "vitest";
import {
  type ForgeCreateHoldKind,
  forgeCreateHold,
} from "@/features/pulls/create-pr-hold";
import { forgeFeatureReady } from "@/lib/git/queries";
import type {
  ForgeCapabilities,
  ForgeImplemented,
  ForgeStatus,
} from "@/lib/git/types";

type Facts = Parameters<typeof forgeCreateHold>[0];

const status = (over: Partial<ForgeStatus> = {}): ForgeStatus => ({
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "me/repo",
  host: "github.com",
  login: "me",
  capabilities: {} as ForgeCapabilities,
  implemented: { mrCreate: true } as ForgeImplemented,
  ...over,
});

const facts = (over: Partial<Facts> = {}): Facts => ({
  status: status(),
  probe: null,
  noRemote: false,
  prNoun: "pull request",
  ...over,
});

const SIGNED_OUT = { authenticated: false, login: null };
const NOT_INSTALLED = { ...SIGNED_OUT, installed: false, repo: null };
/** The backend names GitHub only once it has the repository, so a host nobody
 *  knows and a missing gh both arrive without a provider. */
const NO_PROVIDER: Partial<ForgeStatus> = {
  provider: null,
  repo: null,
  host: null,
  implemented: { mrCreate: false } as ForgeImplemented,
};

const NO_REMOTE =
  "Add a GitHub, GitLab, or Bitbucket remote to open a pull request here.";
const CHECKING = "Checking this repository's host…";
const GITHUB = "Connect this repository to GitHub to open a pull request here.";
const GITLAB_SIGN_IN =
  "Sign in to GitLab (glab auth login) to work with merge requests here.";

describe("forgeCreateHold", () => {
  it.each<[string, Partial<Facts>]>([
    ["GitHub", {}],
    [
      "GitLab",
      { status: status({ provider: "gitlab" }), prNoun: "merge request" },
    ],
  ])("holds nothing on a ready %s repository", (_name, over) => {
    expect(forgeCreateHold(facts(over))).toBeNull();
  });

  it.each<[string, Partial<Facts>, ForgeCreateHoldKind, string]>([
    ["no remote", { noRemote: true }, "noRemote", NO_REMOTE],
    [
      "the status still read",
      { status: undefined, probe: "checking" },
      "checking",
      CHECKING,
    ],
    [
      "the status failed",
      { status: undefined, probe: "unreachable" },
      "unreachable",
      "GitDesktop couldn't reach this repository's host, so you can't open a pull request right now. Check your network connection.",
    ],
    [
      "the status failed where a merge request is shown",
      { status: undefined, probe: "unreachable", prNoun: "merge request" },
      "unreachable",
      "GitDesktop couldn't reach this repository's host, so you can't open a merge request right now. Check your network connection.",
    ],
    [
      "GitLab signed out",
      { status: status({ ...SIGNED_OUT, provider: "gitlab" }) },
      "signedOut",
      GITLAB_SIGN_IN,
    ],
    [
      "glab missing",
      { status: status({ ...NOT_INSTALLED, provider: "gitlab" }) },
      "notInstalled",
      "Install the GitLab CLI (glab) to work with merge requests here.",
    ],
    [
      "Bitbucket not connected",
      { status: status({ ...SIGNED_OUT, provider: "bitbucket" }) },
      "notConnected",
      "Connect your Bitbucket account in Settings → Accounts to create pull requests here.",
    ],
    [
      "GitHub signed out",
      { status: status(SIGNED_OUT) },
      "notConnected",
      GITHUB,
    ],
    [
      "gh missing",
      { status: status({ ...NOT_INSTALLED, ...NO_PROVIDER }) },
      "notConnected",
      GITHUB,
    ],
    [
      "a host nobody knows, gh signed in",
      { status: status(NO_PROVIDER) },
      "notConnected",
      GITHUB,
    ],
  ])("%s", (_name, over, kind, reason) => {
    expect(forgeCreateHold(facts(over))).toEqual({ kind, reason });
  });

  it("reads a status with no provider as not ready to create", () => {
    expect(forgeFeatureReady(status(NO_PROVIDER), "mrCreate")).toBe(false);
  });

  it.each<[string, Partial<Facts>]>([
    ["a host still checked", { status: undefined, probe: "checking" }],
    ["a host not reached", { status: undefined, probe: "unreachable" }],
    [
      "GitLab signed out",
      { status: status({ ...SIGNED_OUT, provider: "gitlab" }) },
    ],
  ])("no remote outranks %s", (_name, over) => {
    expect(forgeCreateHold(facts({ ...over, noRemote: true }))).toEqual({
      kind: "noRemote",
      reason: NO_REMOTE,
    });
  });

  it("a host still checked outranks a provider's setup", () => {
    expect(
      forgeCreateHold(
        facts({
          status: status({ ...SIGNED_OUT, provider: "gitlab" }),
          probe: "checking",
        }),
      ),
    ).toEqual({ kind: "checking", reason: CHECKING });
  });
});
