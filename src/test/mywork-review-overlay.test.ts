import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  applyMyWorkReviews,
  lateRowsMayMatch,
  type MyWorkOverlay,
  pendingRowMayMatch,
  shownMyWorkReviews,
} from "@/features/mywork/mywork-utils";
import type {
  ForgeProvider,
  MyWorkItem,
  MyWorkPage,
  MyWorkReviewState,
  MyWorkReviews,
} from "@/lib/git/types";

// The equivalence table: each case's phase-1 page, review facts and the
// single-pass result, byte-identical to the Rust suites' literals (read from
// disk below), so both sides of the overlay are pinned to one table. Two final
// flags differ from the single-pass reference by design (D7): `gh:hidden-requested`
// and `gh:hidden-reviewed` read `truncated: true` where it read false, since a
// hit that renders in no row now marks the page incomplete.

/** One literal and its tag, as the shared extraction reads them. */
const TP_LINE = /(\{.*\})[^{}]*\/\/ tp:([a-z0-9:-]+:(?:page|facts|final))\s*$/;

const TABLE: readonly string[] = [
  '{"rows":[["https://github.com/org/repo/pull/1",true,"","pending"],["https://github.com/org/repo/issues/2",false,"","none"],["https://github.com/org/repo/pull/3",true,"","requested"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:reviewed-fails:page
  '{"failed":true}', // tp:gh:reviewed-fails:facts
  '{"rows":[["https://github.com/org/repo/pull/1","notRequested"],["https://github.com/org/repo/issues/2","none"],["https://github.com/org/repo/pull/3","requested"]],"truncated":true}', // tp:gh:reviewed-fails:final
  '{"rows":[["https://github.com/org/repo/pull/1",true,"","requested"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:request-wins:page
  '{"urls":["https://github.com/org/repo/pull/1"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/1",true,"","pending"]]}', // tp:gh:request-wins:facts
  '{"rows":[["https://github.com/org/repo/pull/1","requested"]],"truncated":false}', // tp:gh:request-wins:final
  '{"rows":[["https://github.com/org/repo/pull/1",true,"","requested"],["https://github.com/org/repo/pull/2",true,"","pending"],["https://github.com/org/repo/pull/3",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:dropped-display-fields:page
  '{"urls":["https://github.com/org/repo/pull/2"],"incomplete":false,"limit":200,"rows":[]}', // tp:gh:dropped-display-fields:facts
  '{"rows":[["https://github.com/org/repo/pull/1","requested"],["https://github.com/org/repo/pull/2","reviewed"],["https://github.com/org/repo/pull/3","none"]],"truncated":false}', // tp:gh:dropped-display-fields:final
  '{"rows":[["https://github.com/org/repo/pull/1",true,"","requested"],["https://github.com/org/repo/pull/2",true,"","unknown"]],"truncated":true,"seed":{"requestedIncomplete":true,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:unidentified-requested-hit:page
  '{"urls":["https://github.com/org/repo/pull/2"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/2",true,"","pending"]]}', // tp:gh:unidentified-requested-hit:facts
  '{"rows":[["https://github.com/org/repo/pull/1","requested"],["https://github.com/org/repo/pull/2","unknown"]],"truncated":true}', // tp:gh:unidentified-requested-hit:final
  '{"rows":[["https://github.com/org/repo/pull/1",true,"","pending"],["https://github.com/org/repo/pull/2",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:unidentified-reviewed-hit:page
  '{"urls":["https://github.com/org/repo/pull/1"],"incomplete":true,"limit":200,"rows":[]}', // tp:gh:unidentified-reviewed-hit:facts
  '{"rows":[["https://github.com/org/repo/pull/1","reviewed"],["https://github.com/org/repo/pull/2","notRequested"]],"truncated":true}', // tp:gh:unidentified-reviewed-hit:final
  '{"rows":[],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:reviewed-only:page
  '{"urls":["https://github.com/org/repo/pull/1"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/1",true,"","pending"]]}', // tp:gh:reviewed-only:facts
  '{"rows":[["https://github.com/org/repo/pull/1","reviewed"]],"truncated":false}', // tp:gh:reviewed-only:final
  '{"rows":[["https://github.com/org/repo/pull/1",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:absent-from-both:page
  '{"urls":[],"incomplete":false,"limit":200,"rows":[]}', // tp:gh:absent-from-both:facts
  '{"rows":[["https://github.com/org/repo/pull/1","none"]],"truncated":false}', // tp:gh:absent-from-both:final
  '{"rows":[["https://github.com/org/repo/pull/1",true,"","pending"],["https://github.com/org/repo/issues/2",false,"","none"],["https://github.com/org/repo/pull/3",true,"","requested"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:unreadable-reviewed:page
  '{"failed":true}', // tp:gh:unreadable-reviewed:facts
  '{"rows":[["https://github.com/org/repo/pull/1","notRequested"],["https://github.com/org/repo/issues/2","none"],["https://github.com/org/repo/pull/3","requested"]],"truncated":true}', // tp:gh:unreadable-reviewed:final
  '{"rows":[["https://github.com/org/repo/pull/1",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:capped-reviewed:page
  '{"urls":["https://github.com/org/repo/pull/2"],"incomplete":true,"limit":200,"rows":[["https://github.com/org/repo/pull/2",true,"","pending"]]}', // tp:gh:capped-reviewed:facts
  '{"rows":[["https://github.com/org/repo/pull/1","notRequested"],["https://github.com/org/repo/pull/2","reviewed"]],"truncated":true}', // tp:gh:capped-reviewed:final
  '{"rows":[["https://github.com/org/repo/pull/2",true,"","unknown"],["https://github.com/org/repo/pull/1",true,"","requested"]],"truncated":true,"seed":{"requestedIncomplete":true,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:capped-requested:page
  '{"urls":["https://github.com/org/repo/pull/2"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/2",true,"","pending"]]}', // tp:gh:capped-requested:facts
  '{"rows":[["https://github.com/org/repo/pull/2","unknown"],["https://github.com/org/repo/pull/1","requested"]],"truncated":true}', // tp:gh:capped-requested:final
  '{"rows":[["https://github.com/org/repo/pull/2",true,"","unknown"],["https://github.com/org/repo/pull/1",true,"","requested"]],"truncated":true,"seed":{"requestedIncomplete":true,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:capped-requested:failed:page
  '{"failed":true}', // tp:gh:capped-requested:failed:facts
  '{"rows":[["https://github.com/org/repo/pull/2","unknown"],["https://github.com/org/repo/pull/1","requested"]],"truncated":true}', // tp:gh:capped-requested:failed:final
  '{"rows":[["https://github.com/org/repo/issues/2",false,"","none"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:issue-in-review-search:page
  '{"failed":true}', // tp:gh:issue-in-review-search:facts
  '{"rows":[["https://github.com/org/repo/issues/2","none"]],"truncated":true}', // tp:gh:issue-in-review-search:final
  '{"rows":[],"truncated":true,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":true,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:hidden-requested:page
  '{"urls":[],"incomplete":false,"limit":200,"rows":[]}', // tp:gh:hidden-requested:facts
  '{"rows":[],"truncated":true}', // tp:gh:hidden-requested:final
  '{"rows":[],"truncated":true,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":true,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:hidden-requested:failed:page
  '{"failed":true}', // tp:gh:hidden-requested:failed:facts
  '{"rows":[],"truncated":true}', // tp:gh:hidden-requested:failed:final
  '{"rows":[],"truncated":true,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":true,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:hidden-requested-late-row:page
  '{"urls":["https://github.com/org/repo/pull/1"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/1",true,"","pending"]]}', // tp:gh:hidden-requested-late-row:facts
  '{"rows":[["https://github.com/org/repo/pull/1","requested"]],"truncated":false}', // tp:gh:hidden-requested-late-row:final
  '{"rows":[],"truncated":true,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":true,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:hidden-requested-late-row:failed:page
  '{"failed":true}', // tp:gh:hidden-requested-late-row:failed:facts
  '{"rows":[],"truncated":true}', // tp:gh:hidden-requested-late-row:failed:final
  '{"rows":[["https://github.com/org/repo/pull/2",true,"","pending"]],"truncated":true,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:hidden-requested-plus-cap:page
  '{"urls":["https://github.com/org/repo/pull/1"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/1",true,"","pending"]]}', // tp:gh:hidden-requested-plus-cap:facts
  '{"rows":[["https://github.com/org/repo/pull/2","none"],["https://github.com/org/repo/pull/1","requested"]],"truncated":true}', // tp:gh:hidden-requested-plus-cap:final
  '{"rows":[],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:hidden-reviewed:page
  '{"urls":["https://github.com/org/repo/pull/1"],"incomplete":false,"limit":200,"rows":[]}', // tp:gh:hidden-reviewed:facts
  '{"rows":[],"truncated":true}', // tp:gh:hidden-reviewed:final
  '{"rows":[],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:late-issue-typed:page
  '{"urls":["https://github.com/org/repo/pull/1"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/1",false,"","none"]]}', // tp:gh:late-issue-typed:facts
  '{"rows":[["https://github.com/org/repo/pull/1","none"]],"truncated":false}', // tp:gh:late-issue-typed:final
  '{"rows":[],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:blank-url-reviewed-row:page
  '{"urls":[],"incomplete":true,"limit":200,"rows":[]}', // tp:gh:blank-url-reviewed-row:facts
  '{"rows":[],"truncated":true}', // tp:gh:blank-url-reviewed-row:final
  '{"rows":[["https://github.com/org/repo/pull/2",true,"","unknown"]],"truncated":true,"seed":{"requestedIncomplete":true,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:urlless-plus-hidden-requested:page
  '{"urls":["https://github.com/org/repo/pull/1","https://github.com/org/repo/pull/2"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/1",true,"","pending"],["https://github.com/org/repo/pull/2",true,"","pending"]]}', // tp:gh:urlless-plus-hidden-requested:facts
  '{"rows":[["https://github.com/org/repo/pull/2","unknown"],["https://github.com/org/repo/pull/1","requested"]],"truncated":true}', // tp:gh:urlless-plus-hidden-requested:final
  '{"rows":[["https://github.com/org/repo/pull/2",true,"","unknown"]],"truncated":true,"seed":{"requestedIncomplete":true,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}', // tp:gh:urlless-plus-hidden-requested:failed:page
  '{"failed":true}', // tp:gh:urlless-plus-hidden-requested:failed:facts
  '{"rows":[["https://github.com/org/repo/pull/2","unknown"]],"truncated":true}', // tp:gh:urlless-plus-hidden-requested:failed:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"],["https://gl/g/p/-/merge_requests/2",true,"","pending"],["https://gl/g/p/-/merge_requests/3",true,"","pending"],["https://gl/g/p/-/merge_requests/4",true,"","pending"],["https://gl/g/p/-/merge_requests/5",true,"","pending"],["https://gl/g/p/-/merge_requests/6",true,"","pending"],["https://gl/g/p/-/merge_requests/7",true,"","pending"],["https://gl/g/p/-/merge_requests/8",true,"","pending"],["https://gl/g/p/-/merge_requests/9",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":["https://gl/g/p/-/merge_requests/2","https://gl/g/p/-/merge_requests/3","https://gl/g/p/-/merge_requests/5","https://gl/g/p/-/merge_requests/6","https://gl/g/p/-/merge_requests/8","https://gl/g/p/-/merge_requests/9"],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1","https://gl/g/p/-/merge_requests/2","https://gl/g/p/-/merge_requests/3","https://gl/g/p/-/merge_requests/4","https://gl/g/p/-/merge_requests/5","https://gl/g/p/-/merge_requests/6","https://gl/g/p/-/merge_requests/7","https://gl/g/p/-/merge_requests/8","https://gl/g/p/-/merge_requests/9"]}]}}', // tp:gl:stale-rest-list:page
  '{"hosts":[{"host":"gl","states":{"https://gl/g/p/-/merge_requests/1":"reviewed","https://gl/g/p/-/merge_requests/2":"reviewed","https://gl/g/p/-/merge_requests/3":"reviewed","https://gl/g/p/-/merge_requests/4":"requested","https://gl/g/p/-/merge_requests/5":"requested","https://gl/g/p/-/merge_requests/6":"requested","https://gl/g/p/-/merge_requests/7":"unknown","https://gl/g/p/-/merge_requests/8":"unknown","https://gl/g/p/-/merge_requests/9":"unknown"}}]}', // tp:gl:stale-rest-list:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","reviewed"],["https://gl/g/p/-/merge_requests/2","reviewed"],["https://gl/g/p/-/merge_requests/3","reviewed"],["https://gl/g/p/-/merge_requests/4","requested"],["https://gl/g/p/-/merge_requests/5","requested"],["https://gl/g/p/-/merge_requests/6","requested"],["https://gl/g/p/-/merge_requests/7","unknown"],["https://gl/g/p/-/merge_requests/8","unknown"],["https://gl/g/p/-/merge_requests/9","unknown"]],"truncated":false}', // tp:gl:stale-rest-list:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"],["https://gl/g/p/-/merge_requests/2",true,"","pending"],["https://gl/g/p/-/merge_requests/3",true,"","pending"],["https://gl/g/p/-/merge_requests/4",true,"","pending"],["https://gl/g/p/-/merge_requests/5",true,"","pending"],["https://gl/g/p/-/merge_requests/6",true,"","pending"],["https://gl/g/p/-/merge_requests/7",true,"","pending"],["https://gl/g/p/-/merge_requests/8",true,"","pending"],["https://gl/g/p/-/merge_requests/9",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":["https://gl/g/p/-/merge_requests/2","https://gl/g/p/-/merge_requests/3","https://gl/g/p/-/merge_requests/5","https://gl/g/p/-/merge_requests/6","https://gl/g/p/-/merge_requests/8","https://gl/g/p/-/merge_requests/9"],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1","https://gl/g/p/-/merge_requests/2","https://gl/g/p/-/merge_requests/3","https://gl/g/p/-/merge_requests/4","https://gl/g/p/-/merge_requests/5","https://gl/g/p/-/merge_requests/6","https://gl/g/p/-/merge_requests/7","https://gl/g/p/-/merge_requests/8","https://gl/g/p/-/merge_requests/9"]}]}}', // tp:gl:stale-rest-list:failed:page
  '{"hosts":[{"host":"gl","states":null}]}', // tp:gl:stale-rest-list:failed:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","unknown"],["https://gl/g/p/-/merge_requests/2","none"],["https://gl/g/p/-/merge_requests/3","none"],["https://gl/g/p/-/merge_requests/4","unknown"],["https://gl/g/p/-/merge_requests/5","none"],["https://gl/g/p/-/merge_requests/6","none"],["https://gl/g/p/-/merge_requests/7","unknown"],["https://gl/g/p/-/merge_requests/8","none"],["https://gl/g/p/-/merge_requests/9","none"]],"truncated":false}', // tp:gl:stale-rest-list:failed:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"],["https://gl/g/p/-/merge_requests/2",true,"","pending"],["https://gl/g/p/-/merge_requests/3",true,"","pending"],["https://gl/g/p/-/merge_requests/4",true,"","pending"],["https://gl/g/p/-/merge_requests/5",true,"","pending"],["https://gl/g/p/-/merge_requests/6",true,"","pending"],["https://gl/g/p/-/merge_requests/7",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1","https://gl/g/p/-/merge_requests/2","https://gl/g/p/-/merge_requests/3","https://gl/g/p/-/merge_requests/4","https://gl/g/p/-/merge_requests/5","https://gl/g/p/-/merge_requests/6","https://gl/g/p/-/merge_requests/7"]}]}}', // tp:gl:interaction-states:page
  '{"hosts":[{"host":"gl","states":{"https://gl/g/p/-/merge_requests/1":"requested","https://gl/g/p/-/merge_requests/2":"requested","https://gl/g/p/-/merge_requests/3":"requested","https://gl/g/p/-/merge_requests/4":"reviewed","https://gl/g/p/-/merge_requests/5":"reviewed","https://gl/g/p/-/merge_requests/6":"reviewed","https://gl/g/p/-/merge_requests/7":"unknown"}}]}', // tp:gl:interaction-states:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","requested"],["https://gl/g/p/-/merge_requests/2","requested"],["https://gl/g/p/-/merge_requests/3","requested"],["https://gl/g/p/-/merge_requests/4","reviewed"],["https://gl/g/p/-/merge_requests/5","reviewed"],["https://gl/g/p/-/merge_requests/6","reviewed"],["https://gl/g/p/-/merge_requests/7","unknown"]],"truncated":false}', // tp:gl:interaction-states:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"],["https://gl/g/p/-/merge_requests/2",true,"","pending"],["https://gl/g/p/-/merge_requests/3",true,"","pending"],["https://gl/g/p/-/merge_requests/4",true,"","pending"],["https://gl/g/p/-/merge_requests/5",true,"","pending"],["https://gl/g/p/-/merge_requests/6",true,"","pending"],["https://gl/g/p/-/merge_requests/7",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1","https://gl/g/p/-/merge_requests/2","https://gl/g/p/-/merge_requests/3","https://gl/g/p/-/merge_requests/4","https://gl/g/p/-/merge_requests/5","https://gl/g/p/-/merge_requests/6","https://gl/g/p/-/merge_requests/7"]}]}}', // tp:gl:interaction-states:failed:page
  '{"hosts":[{"host":"gl","states":null}]}', // tp:gl:interaction-states:failed:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","unknown"],["https://gl/g/p/-/merge_requests/2","unknown"],["https://gl/g/p/-/merge_requests/3","unknown"],["https://gl/g/p/-/merge_requests/4","unknown"],["https://gl/g/p/-/merge_requests/5","unknown"],["https://gl/g/p/-/merge_requests/6","unknown"],["https://gl/g/p/-/merge_requests/7","unknown"]],"truncated":false}', // tp:gl:interaction-states:failed:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"],["https://gl/g/p/-/merge_requests/2",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1","https://gl/g/p/-/merge_requests/2"]}]}}', // tp:gl:field-errors:page
  '{"hosts":[{"host":"gl","states":{"https://gl/g/p/-/merge_requests/1":"reviewed","https://gl/g/p/-/merge_requests/2":"unknown"}}]}', // tp:gl:field-errors:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","reviewed"],["https://gl/g/p/-/merge_requests/2","unknown"]],"truncated":false}', // tp:gl:field-errors:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"],["https://gl/g/p/-/merge_requests/2",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1","https://gl/g/p/-/merge_requests/2"]}]}}', // tp:gl:field-errors:failed:page
  '{"hosts":[{"host":"gl","states":null}]}', // tp:gl:field-errors:failed:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","unknown"],["https://gl/g/p/-/merge_requests/2","unknown"]],"truncated":false}', // tp:gl:field-errors:failed:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1"]}]}}', // tp:gl:reviewer-missing-from-page:page
  '{"hosts":[{"host":"gl","states":{}}]}', // tp:gl:reviewer-missing-from-page:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","unknown"]],"truncated":false}', // tp:gl:reviewer-missing-from-page:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1"]}]}}', // tp:gl:reviewer-missing-from-page:failed:page
  '{"hosts":[{"host":"gl","states":null}]}', // tp:gl:reviewer-missing-from-page:failed:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","unknown"]],"truncated":false}', // tp:gl:reviewer-missing-from-page:failed:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","none"],["https://gl/g/p/-/merge_requests/2",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/2"]}]}}', // tp:gl:authorship-first:page
  '{"hosts":[{"host":"gl","states":{"https://gl/g/p/-/merge_requests/1":"requested","https://gl/g/p/-/merge_requests/2":"requested"}}]}', // tp:gl:authorship-first:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","none"],["https://gl/g/p/-/merge_requests/2","requested"]],"truncated":false}', // tp:gl:authorship-first:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","none"],["https://gl/g/p/-/merge_requests/2",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/2"]}]}}', // tp:gl:authorship-first:failed:page
  '{"hosts":[{"host":"gl","states":null}]}', // tp:gl:authorship-first:failed:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","none"],["https://gl/g/p/-/merge_requests/2","unknown"]],"truncated":false}', // tp:gl:authorship-first:failed:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"],["https://gl/g/p/-/merge_requests/2",true,"","none"],["https://gl/g/p/-/merge_requests/3",true,"","pending"],["https://gl/g/p/-/merge_requests/4",true,"","pending"],["https://gl/g/p/-/merge_requests/5",true,"","pending"],["https://gl/g/p/-/merge_requests/6",true,"","pending"],["https://gl/g/p/-/merge_requests/7",true,"","pending"],["https://gl/g/p/-/merge_requests/8",true,"","pending"],["https://gl/g/p/-/merge_requests/9",true,"","pending"],["https://gl/g/p/-/merge_requests/10",false,"","none"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":["https://gl/g/p/-/merge_requests/1"],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1","https://gl/g/p/-/merge_requests/3","https://gl/g/p/-/merge_requests/4","https://gl/g/p/-/merge_requests/5","https://gl/g/p/-/merge_requests/6","https://gl/g/p/-/merge_requests/7","https://gl/g/p/-/merge_requests/8","https://gl/g/p/-/merge_requests/9"]}]}}', // tp:gl:unreadable-review-page:page
  '{"hosts":[{"host":"gl","states":null}]}', // tp:gl:unreadable-review-page:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","none"],["https://gl/g/p/-/merge_requests/2","none"],["https://gl/g/p/-/merge_requests/3","unknown"],["https://gl/g/p/-/merge_requests/4","unknown"],["https://gl/g/p/-/merge_requests/5","unknown"],["https://gl/g/p/-/merge_requests/6","unknown"],["https://gl/g/p/-/merge_requests/7","unknown"],["https://gl/g/p/-/merge_requests/8","unknown"],["https://gl/g/p/-/merge_requests/9","unknown"],["https://gl/g/p/-/merge_requests/10","none"]],"truncated":false}', // tp:gl:unreadable-review-page:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"],["https://gl/g/p/-/merge_requests/2",true,"","none"],["https://gl/g/p/-/merge_requests/3",true,"","pending"],["https://gl/g/p/-/merge_requests/4",true,"","pending"],["https://gl/g/p/-/merge_requests/5",true,"","pending"],["https://gl/g/p/-/merge_requests/6",true,"","pending"],["https://gl/g/p/-/merge_requests/7",true,"","pending"],["https://gl/g/p/-/merge_requests/8",true,"","pending"],["https://gl/g/p/-/merge_requests/9",true,"","pending"],["https://gl/g/p/-/merge_requests/10",false,"","none"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":["https://gl/g/p/-/merge_requests/1"],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1","https://gl/g/p/-/merge_requests/3","https://gl/g/p/-/merge_requests/4","https://gl/g/p/-/merge_requests/5","https://gl/g/p/-/merge_requests/6","https://gl/g/p/-/merge_requests/7","https://gl/g/p/-/merge_requests/8","https://gl/g/p/-/merge_requests/9"]}]}}', // tp:gl:unreadable-review-page:failed:page
  '{"hosts":[{"host":"gl","states":null}]}', // tp:gl:unreadable-review-page:failed:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","none"],["https://gl/g/p/-/merge_requests/2","none"],["https://gl/g/p/-/merge_requests/3","unknown"],["https://gl/g/p/-/merge_requests/4","unknown"],["https://gl/g/p/-/merge_requests/5","unknown"],["https://gl/g/p/-/merge_requests/6","unknown"],["https://gl/g/p/-/merge_requests/7","unknown"],["https://gl/g/p/-/merge_requests/8","unknown"],["https://gl/g/p/-/merge_requests/9","unknown"],["https://gl/g/p/-/merge_requests/10","none"]],"truncated":false}', // tp:gl:unreadable-review-page:failed:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"],["https://gl/g/p/-/merge_requests/2",true,"","pending"],["https://gl/g/p/-/merge_requests/3",true,"","pending"],["https://gl/g/p/-/merge_requests/4",true,"","pending"],["https://gl/g/p/-/merge_requests/5",true,"","pending"],["https://gl/g/p/-/merge_requests/6",true,"","pending"],["https://gl/g/p/-/merge_requests/7",true,"","pending"],["https://gl/g/p/-/merge_requests/8",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":["https://gl/g/p/-/merge_requests/2","https://gl/g/p/-/merge_requests/4","https://gl/g/p/-/merge_requests/6","https://gl/g/p/-/merge_requests/8"],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1","https://gl/g/p/-/merge_requests/2","https://gl/g/p/-/merge_requests/3","https://gl/g/p/-/merge_requests/4","https://gl/g/p/-/merge_requests/5","https://gl/g/p/-/merge_requests/6","https://gl/g/p/-/merge_requests/7","https://gl/g/p/-/merge_requests/8"]}]}}', // tp:gl:unreadable-author:page
  '{"hosts":[{"host":"gl","states":{"https://gl/g/p/-/merge_requests/1":"reviewed"}}]}', // tp:gl:unreadable-author:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","reviewed"],["https://gl/g/p/-/merge_requests/2","none"],["https://gl/g/p/-/merge_requests/3","unknown"],["https://gl/g/p/-/merge_requests/4","none"],["https://gl/g/p/-/merge_requests/5","unknown"],["https://gl/g/p/-/merge_requests/6","none"],["https://gl/g/p/-/merge_requests/7","unknown"],["https://gl/g/p/-/merge_requests/8","none"]],"truncated":false}', // tp:gl:unreadable-author:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"],["https://gl/g/p/-/merge_requests/2",true,"","pending"],["https://gl/g/p/-/merge_requests/3",true,"","pending"],["https://gl/g/p/-/merge_requests/4",true,"","pending"],["https://gl/g/p/-/merge_requests/5",true,"","pending"],["https://gl/g/p/-/merge_requests/6",true,"","pending"],["https://gl/g/p/-/merge_requests/7",true,"","pending"],["https://gl/g/p/-/merge_requests/8",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":["https://gl/g/p/-/merge_requests/2","https://gl/g/p/-/merge_requests/4","https://gl/g/p/-/merge_requests/6","https://gl/g/p/-/merge_requests/8"],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1","https://gl/g/p/-/merge_requests/2","https://gl/g/p/-/merge_requests/3","https://gl/g/p/-/merge_requests/4","https://gl/g/p/-/merge_requests/5","https://gl/g/p/-/merge_requests/6","https://gl/g/p/-/merge_requests/7","https://gl/g/p/-/merge_requests/8"]}]}}', // tp:gl:unreadable-author:failed:page
  '{"hosts":[{"host":"gl","states":null}]}', // tp:gl:unreadable-author:failed:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","unknown"],["https://gl/g/p/-/merge_requests/2","none"],["https://gl/g/p/-/merge_requests/3","unknown"],["https://gl/g/p/-/merge_requests/4","none"],["https://gl/g/p/-/merge_requests/5","unknown"],["https://gl/g/p/-/merge_requests/6","none"],["https://gl/g/p/-/merge_requests/7","unknown"],["https://gl/g/p/-/merge_requests/8","none"]],"truncated":false}', // tp:gl:unreadable-author:failed:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"],["https://gl/g/p/-/merge_requests/2",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":["https://gl/g/p/-/merge_requests/2"],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1"]},{"host":"alias","urls":["https://gl/g/p/-/merge_requests/2"]}]}}', // tp:gl:one-host-failed:page
  '{"hosts":[{"host":"gl","states":null},{"host":"alias","states":{"https://gl/g/p/-/merge_requests/2":"reviewed"}}]}', // tp:gl:one-host-failed:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","unknown"],["https://gl/g/p/-/merge_requests/2","reviewed"]],"truncated":false}', // tp:gl:one-host-failed:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"],["https://gl/g/p/-/merge_requests/2",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":["https://gl/g/p/-/merge_requests/2"],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1"]},{"host":"alias","urls":["https://gl/g/p/-/merge_requests/2"]}]}}', // tp:gl:one-host-failed:failed:page
  '{"hosts":[{"host":"gl","states":null},{"host":"alias","states":null}]}', // tp:gl:one-host-failed:failed:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","unknown"],["https://gl/g/p/-/merge_requests/2","none"]],"truncated":false}', // tp:gl:one-host-failed:failed:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1"]},{"host":"alias","urls":[]}]}}', // tp:gl:alias-hosts-own-failed:page
  '{"hosts":[{"host":"gl","states":null},{"host":"alias","states":{"https://gl/g/p/-/merge_requests/1":"reviewed"}}]}', // tp:gl:alias-hosts-own-failed:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","unknown"]],"truncated":false}', // tp:gl:alias-hosts-own-failed:final
  '{"rows":[["https://gl/g/p/-/merge_requests/1",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[{"host":"gl","urls":["https://gl/g/p/-/merge_requests/1"]},{"host":"alias","urls":[]}]}}', // tp:gl:alias-hosts-own-failed:failed:page
  '{"hosts":[{"host":"gl","states":null},{"host":"alias","states":null}]}', // tp:gl:alias-hosts-own-failed:failed:facts
  '{"rows":[["https://gl/g/p/-/merge_requests/1","unknown"]],"truncated":false}', // tp:gl:alias-hosts-own-failed:failed:final
];

type Literal = { tag: string; json: string };

/** Every tagged literal in `text`, plus each tagged line the extraction cannot
 *  read (a formatter splitting a literal from its tag must fail, not shrink the
 *  table). */
function extract(text: string): { literals: Literal[]; unreadable: string[] } {
  const literals: Literal[] = [];
  const unreadable: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes(`//${" "}tp:`)) continue;
    const m = TP_LINE.exec(line);
    if (m === null) unreadable.push(line.trim());
    else literals.push({ tag: m[2], json: m[1] });
  }
  return { literals, unreadable };
}

/** What keeps the two sides from agreeing; empty when they agree. */
function crossCheck(rustTexts: readonly string[], tsText: string): string[] {
  const problems: string[] = [];
  const rust = rustTexts.map(extract);
  const ts = extract(tsText);
  for (const line of [...rust.flatMap((r) => r.unreadable), ...ts.unreadable]) {
    problems.push(`unreadable: ${line}`);
  }
  const rustLiterals = rust.flatMap((r) => r.literals);
  if (rustLiterals.length === 0) problems.push("no Rust literals");
  const byTag = (side: string, list: Literal[]) => {
    const map = new Map<string, string>();
    for (const { tag, json } of list) {
      if (map.has(tag)) problems.push(`${side} repeats ${tag}`);
      map.set(tag, json);
    }
    return map;
  };
  const r = byTag("Rust", rustLiterals);
  const t = byTag("TS", ts.literals);
  for (const [tag, json] of r) {
    if (!t.has(tag)) problems.push(`TS lacks ${tag}`);
    else if (t.get(tag) !== json) problems.push(`${tag} differs`);
  }
  for (const tag of t.keys()) {
    if (!r.has(tag)) problems.push(`Rust lacks ${tag}`);
  }
  return problems;
}

const read = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), "utf8");
const RUST_TEXTS = [
  read("../../src-tauri/src/github/my_work.rs"),
  read("../../src-tauri/src/forge/gitlab.rs"),
];
const SELF = read("./mywork-review-overlay.test.ts");

describe("the shared equivalence literals", () => {
  it("match the Rust suites byte for byte", () => {
    expect(crossCheck(RUST_TEXTS, SELF)).toEqual([]);
  });

  it("are the table this suite runs", () => {
    expect(extract(SELF).literals.map((l) => l.json)).toEqual([...TABLE]);
  });

  it("fail on a changed character, a dropped case or a split line", () => {
    const [gh, gl] = RUST_TEXTS;
    const first = extract(gh).literals[0];
    const changed = gh.replace(first.json, first.json.replace("true", "fals"));
    expect(crossCheck([changed, gl], SELF)).toEqual([`${first.tag} differs`]);

    const tag = first.tag.replace(/:page$/, "");
    const dropped = gh
      .split("\n")
      .filter((l) => !l.includes(`tp:${tag}:`))
      .join("\n");
    expect(crossCheck([dropped, gl], SELF)).toEqual(
      ["page", "facts", "final"].map((p) => `Rust lacks ${tag}:${p}`),
    );

    const split = gh.replace(`${first.json}"#,`, `${first.json}"#,\n`);
    expect(crossCheck([split, gl], SELF)).toContain(`Rust lacks ${first.tag}`);
    expect(
      crossCheck([split, gl], SELF).some((p) => p.startsWith("unreadable:")),
    ).toBe(true);
  });
});

type RowLiteral = [string, boolean, string, MyWorkReviewState];

const HOST: Record<ForgeProvider, string> = {
  github: "github.com",
  gitlab: "gl",
  bitbucket: "bitbucket.org",
};

let seq = 0;

function item(
  provider: ForgeProvider,
  url: string,
  isPullRequest: boolean,
  updatedAt: string,
  reviewState: MyWorkReviewState,
): MyWorkItem {
  seq += 1;
  return {
    number: seq,
    title: `row ${seq}`,
    isPullRequest,
    isDraft: false,
    repoFullName: "org/repo",
    repoOwner: "org",
    repoName: "repo",
    host: HOST[provider],
    url,
    updatedAt,
    provider,
    reviewState,
  };
}

const expand = (provider: ForgeProvider, rows: RowLiteral[]) =>
  rows.map(([url, isPr, at, state]) => item(provider, url, isPr, at, state));

const project = (page: MyWorkPage) => ({
  rows: page.items.map((i) => [i.url, i.reviewState]),
  truncated: page.truncated,
});

const literal = (tag: string) => {
  const json = SELF_TABLE.get(tag);
  if (json === undefined) throw new Error(`no literal ${tag}`);
  return JSON.parse(json);
};

const SELF_TABLE = new Map(
  extract(SELF).literals.map((l) => [l.tag, l.json] as const),
);
const CASES = [...SELF_TABLE.keys()]
  .filter((t) => t.endsWith(":page"))
  .map((t) => t.slice(0, -":page".length));

describe("applyMyWorkReviews over the equivalence table", () => {
  it("has cases on both providers", () => {
    expect(CASES.some((c) => c.startsWith("gh:"))).toBe(true);
    expect(CASES.some((c) => c.startsWith("gl:"))).toBe(true);
  });

  it.each(CASES)("%s", (name) => {
    const provider: ForgeProvider = name.startsWith("gh:")
      ? "github"
      : "gitlab";
    const p = literal(`${name}:page`);
    const f = literal(`${name}:facts`);
    const page: MyWorkPage = {
      items: expand(provider, p.rows),
      truncated: p.truncated,
      reviewSeed: p.seed,
    };
    const overlay: MyWorkOverlay =
      f.failed === true
        ? { kind: "failed" }
        : {
            kind: "landed",
            facts: {
              ...f,
              provider,
              ...(Array.isArray(f.rows)
                ? { rows: expand(provider, f.rows) }
                : {}),
            } as MyWorkReviews,
          };
    expect(project(applyMyWorkReviews(provider, page, overlay))).toEqual(
      literal(`${name}:final`),
    );
  });
});

describe("lateRowsMayMatch over the equivalence table", () => {
  it("admits every badge a GitHub case's late rows land with", () => {
    const admitted: string[] = [];
    for (const name of CASES.filter((c) => c.startsWith("gh:"))) {
      const p = literal(`${name}:page`);
      const page: MyWorkPage = {
        items: expand("github", p.rows),
        truncated: p.truncated,
        reviewSeed: p.seed,
      };
      const onPage = new Set(page.items.map((i) => i.url));
      const final: [string, MyWorkReviewState][] = literal(
        `${name}:final`,
      ).rows;
      for (const [url, state] of final) {
        if (onPage.has(url)) continue;
        if (state !== "requested" && state !== "reviewed") continue;
        expect(lateRowsMayMatch(page, state), `${name} ${url}`).toBe(true);
        admitted.push(state);
      }
    }
    expect(new Set(admitted)).toEqual(new Set(["requested", "reviewed"]));
  });
});

describe("pendingRowMayMatch", () => {
  it.each([
    ["github", { any: true, requested: false, reviewed: true }],
    ["gitlab", { any: true, requested: true, reviewed: true }],
    ["bitbucket", { any: true, requested: false, reviewed: false }],
  ] as const)("%s", (provider, expected) => {
    expect({
      any: pendingRowMayMatch(provider, "any"),
      requested: pendingRowMayMatch(provider, "requested"),
      reviewed: pendingRowMayMatch(provider, "reviewed"),
    }).toEqual(expected);
  });

  it("admits every badge a case's pending page rows land with", () => {
    const admitted: string[] = [];
    for (const name of CASES) {
      const provider: ForgeProvider = name.startsWith("gh:")
        ? "github"
        : "gitlab";
      const pending = new Set<string>(
        (literal(`${name}:page`).rows as RowLiteral[])
          .filter(([, , , state]) => state === "pending")
          .map(([url]) => url),
      );
      const final: [string, MyWorkReviewState][] = literal(
        `${name}:final`,
      ).rows;
      for (const [url, state] of final) {
        if (!pending.has(url)) continue;
        if (state !== "requested" && state !== "reviewed") continue;
        expect(pendingRowMayMatch(provider, state), `${name} ${url}`).toBe(
          true,
        );
        admitted.push(`${provider} ${state}`);
      }
    }
    expect(new Set(admitted)).toEqual(
      new Set(["github reviewed", "gitlab requested", "gitlab reviewed"]),
    );
  });
});

describe("lateRowsMayMatch by seed shape", () => {
  const pageWith = (seed: {
    requestedIncomplete?: boolean;
    requestedHiddenUrls?: readonly string[];
    cutUrls?: readonly string[];
  }): MyWorkPage => {
    const hidden = [...(seed.requestedHiddenUrls ?? [])];
    const cutUrls = [...(seed.cutUrls ?? [])];
    // required_page: a cut or an incomplete requested search truncates the
    // page first, and hidden urls are its only cause otherwise.
    const before = seed.requestedIncomplete === true || cutUrls.length > 0;
    return {
      items: [],
      truncated: before || hidden.length > 0,
      reviewSeed: {
        ...NO_SEED,
        ...seed,
        requestedHiddenUrls: hidden,
        requestedHiddenOnlyCause: !before && hidden.length > 0,
        cutUrls,
      },
    };
  };

  it.each([
    ["an empty seed", {}, { any: true, requested: false, reviewed: true }],
    [
      "hidden requested urls",
      { requestedHiddenUrls: [ghUrl(1)] },
      { any: true, requested: true, reviewed: true },
    ],
    [
      "hidden but every hidden url cut",
      { requestedHiddenUrls: [ghUrl(1)], cutUrls: [ghUrl(1)] },
      { any: true, requested: false, reviewed: true },
    ],
    [
      "hidden, one of them cut",
      { requestedHiddenUrls: [ghUrl(1), ghUrl(2)], cutUrls: [ghUrl(1)] },
      { any: true, requested: true, reviewed: true },
    ],
    [
      "an incomplete requested search",
      { requestedIncomplete: true },
      { any: true, requested: false, reviewed: false },
    ],
    [
      "both",
      { requestedIncomplete: true, requestedHiddenUrls: [ghUrl(1)] },
      { any: true, requested: true, reviewed: false },
    ],
  ] as const)("%s", (_, seed, expected) => {
    const page = pageWith(seed);
    expect({
      any: lateRowsMayMatch(page, "any"),
      requested: lateRowsMayMatch(page, "requested"),
      reviewed: lateRowsMayMatch(page, "reviewed"),
    }).toEqual(expected);
  });
});

const NO_SEED = {
  requestedIncomplete: false,
  requestedHiddenUrls: [],
  requestedHiddenOnlyCause: false,
  cutUrls: [],
  reviewerClearUrls: [],
  pendingHosts: [],
};

const ghUrl = (n: number) => `https://github.com/org/repo/pull/${n}`;
const glUrl = (n: number) => `https://gl/g/p/-/merge_requests/${n}`;
/** Canonical timestamps, newest first as `n` grows smaller. */
const at = (n: number) =>
  new Date(Date.UTC(2026, 0, 1) - n * 60_000).toISOString();

const ghFacts = (
  urls: string[],
  rows: MyWorkItem[],
  more: { incomplete?: boolean; limit?: number } = {},
): MyWorkReviews => ({
  provider: "github",
  urls,
  incomplete: more.incomplete ?? false,
  rows,
  limit: more.limit ?? 200,
});

const pendingGh = (n: number, updatedAt = at(n)) =>
  item("github", ghUrl(n), true, updatedAt, "pending");

describe("GitHub at the page cut", () => {
  const required = Array.from({ length: 200 }, (_, i) => pendingGh(i + 1));

  it("cuts the oldest row when a newer reviewed-by-only row joins", () => {
    const late = pendingGh(0);
    const page: MyWorkPage = { items: required, truncated: false };
    const out = applyMyWorkReviews("github", page, {
      kind: "landed",
      facts: ghFacts([late.url], [late]),
    });
    expect(out.items).toHaveLength(200);
    expect(out.items[0].url).toBe(late.url);
    expect(out.items[0].reviewState).toBe("reviewed");
    expect(out.items.some((i) => i.url === ghUrl(200))).toBe(false);
    expect(out.truncated).toBe(true);
  });

  it("never brings back a row the page cut dropped", () => {
    // Newer than every page row, so admitting it would change the final set.
    const cutRow = pendingGh(0);
    const page: MyWorkPage = {
      items: required,
      truncated: true,
      reviewSeed: { ...NO_SEED, cutUrls: [cutRow.url] },
    };
    const out = applyMyWorkReviews("github", page, {
      kind: "landed",
      facts: ghFacts([cutRow.url], [cutRow]),
    });
    expect(out.items.map((i) => i.url)).toEqual(required.map((i) => i.url));
    expect(out.truncated).toBe(true);
  });

  it("keeps the page row on a tie with a late row", () => {
    const tie = item("github", ghUrl(999), true, at(200), "pending");
    const page: MyWorkPage = { items: required, truncated: false };
    const out = applyMyWorkReviews("github", page, {
      kind: "landed",
      facts: ghFacts([tie.url], [tie]),
    });
    expect(out.items.at(-1)?.url).toBe(ghUrl(200));
    expect(out.items.some((i) => i.url === tie.url)).toBe(false);
    expect(out.truncated).toBe(true);
  });

  it("matches the reference when a requested PR is the one cut", () => {
    const involves = Array.from({ length: 200 }, (_, i) =>
      pendingGh(i + 1, ""),
    );
    const r = pendingGh(500, "");
    const page: MyWorkPage = {
      items: involves,
      truncated: true,
      reviewSeed: {
        ...NO_SEED,
        requestedHiddenUrls: [r.url],
        cutUrls: [r.url],
      },
    };
    const landed = applyMyWorkReviews("github", page, {
      kind: "landed",
      facts: ghFacts([r.url], [r]),
    });
    expect(landed.items.map((i) => i.url)).toEqual(involves.map((i) => i.url));
    expect(landed.items.every((i) => i.reviewState === "none")).toBe(true);
    expect(landed.truncated).toBe(true);
    const failed = applyMyWorkReviews("github", page, { kind: "failed" });
    expect(failed.items.every((i) => i.reviewState === "notRequested")).toBe(
      true,
    );
    expect(failed.truncated).toBe(true);
  });

  it.each([
    "yesterday",
    "2026-01-01T00:00:00Z",
    "2026-01-01T00:00:00+00:00",
    "",
  ])("sorts a late row stamped %j below a canonical page row", (stamp) => {
    const row = pendingGh(5);
    const late = item("github", ghUrl(100), true, stamp, "pending");
    const out = applyMyWorkReviews(
      "github",
      { items: [row], truncated: false },
      { kind: "landed", facts: ghFacts([], [late]) },
    );
    expect(out.items.map((i) => i.url)).toEqual([row.url, late.url]);
  });
});

/** The previous load's display, built the way the query layer builds it. */
const shownBy = (
  provider: ForgeProvider,
  page: MyWorkPage,
  overlay: Exclude<MyWorkOverlay, { kind: "held" }>,
): MyWorkOverlay => ({
  kind: "held",
  shown: shownMyWorkReviews(provider, page, overlay),
});

describe("a held overlay", () => {
  it("shows what the previous load displayed for rows still pending (GitHub)", () => {
    const a = pendingGh(1);
    const b = pendingGh(2);
    const c = pendingGh(3);
    const d = pendingGh(4);
    const late = pendingGh(5);
    const previous: MyWorkPage = {
      items: [{ ...a, reviewState: "requested" }, b, c],
      truncated: false,
    };
    const held = shownBy("github", previous, {
      kind: "landed",
      facts: ghFacts([b.url, late.url], [late]),
    });
    // The new page reads `a` pending and decides `c` itself.
    const out = applyMyWorkReviews(
      "github",
      {
        items: [a, b, { ...c, reviewState: "requested" }, d],
        truncated: false,
      },
      held,
    );
    expect(project(out)).toEqual({
      rows: [
        [a.url, "requested"],
        [b.url, "reviewed"],
        [c.url, "requested"],
        [d.url, "pending"],
        [late.url, "reviewed"],
      ],
      truncated: false,
    });
  });

  it("never lists a late row the previous load's cut dropped (GitHub)", () => {
    const rows = Array.from({ length: 200 }, (_, i) => pendingGh(i + 1));
    const dropped = pendingGh(500);
    const held = shownBy(
      "github",
      { items: rows, truncated: false },
      { kind: "landed", facts: ghFacts([dropped.url], [dropped]) },
    );
    const out = applyMyWorkReviews(
      "github",
      { items: rows.slice(0, 199), truncated: false },
      held,
    );
    expect(out.items).toHaveLength(199);
    expect(out.items.some((i) => i.url === dropped.url)).toBe(false);
    expect(out.truncated).toBe(true);
  });

  it("never lists a held late row the refreshed page cut (GitHub)", () => {
    const rows = [pendingGh(2), pendingGh(3), pendingGh(4)];
    // The newest row of all, so only the cut keeps it off the list.
    const late = pendingGh(1);
    const held = shownBy(
      "github",
      { items: rows, truncated: false },
      { kind: "landed", facts: ghFacts([late.url], [late]) },
    );
    const urls = (page: MyWorkPage) =>
      applyMyWorkReviews("github", page, held).items.map((i) => i.url);
    expect(urls({ items: rows, truncated: false })[0]).toBe(late.url);
    expect(
      urls({
        items: rows,
        truncated: false,
        reviewSeed: { ...NO_SEED, cutUrls: [late.url] },
      }),
    ).toEqual(rows.map((r) => r.url));
  });

  it("holds a failure's fallbacks over the rows that load listed (GitHub)", () => {
    const a = pendingGh(1);
    const b = pendingGh(2);
    const fresh = pendingGh(3);
    const held = shownBy(
      "github",
      { items: [a, { ...b, reviewState: "requested" }], truncated: false },
      { kind: "failed" },
    );
    const out = applyMyWorkReviews(
      "github",
      { items: [a, b, fresh], truncated: false },
      held,
    );
    expect(project(out)).toEqual({
      rows: [
        [a.url, "notRequested"],
        [b.url, "requested"],
        [fresh.url, "pending"],
      ],
      truncated: true,
    });
  });

  it("holds a row with no wire state as the unknown it showed (GitHub)", () => {
    const a = pendingGh(1);
    const { reviewState: _absent, ...stateless } = pendingGh(2);
    const previous: MyWorkPage = {
      items: [a, stateless as MyWorkItem],
      truncated: false,
    };
    const held = shownBy("github", previous, {
      kind: "landed",
      facts: ghFacts([a.url], []),
    });
    // The refresh lists it pending, so only the held state speaks for it.
    const out = applyMyWorkReviews(
      "github",
      {
        items: [a, { ...stateless, reviewState: "pending" }],
        truncated: false,
      },
      held,
    );
    expect(project(out)).toEqual({
      rows: [
        [a.url, "reviewed"],
        [stateless.url, "unknown"],
      ],
      truncated: false,
    });
  });

  const glPending = (n: number) =>
    item("gitlab", glUrl(n), true, at(n), "pending");
  const glPage = (
    rows: MyWorkItem[],
    clear: string[] = [],
    truncated = false,
  ): MyWorkPage => ({
    items: rows,
    truncated,
    reviewSeed: {
      ...NO_SEED,
      reviewerClearUrls: clear,
      pendingHosts: [{ host: "gl", urls: rows.map((r) => r.url) }],
    },
  });

  it("shows what the previous load displayed for rows still pending (GitLab)", () => {
    const [a, b, c] = [glPending(1), glPending(2), glPending(3)];
    const held = shownBy("gitlab", glPage([a, b], [], true), {
      kind: "landed",
      facts: {
        provider: "gitlab",
        hosts: [{ host: "gl", states: { [a.url]: "reviewed" } }],
      },
    });
    const out = applyMyWorkReviews("gitlab", glPage([a, b, c]), held);
    expect(project(out)).toEqual({
      rows: [
        [a.url, "reviewed"],
        [b.url, "unknown"],
        [c.url, "pending"],
      ],
      truncated: false,
    });
  });

  it("holds a failure's REST fallbacks (GitLab)", () => {
    const [a, b, c] = [glPending(1), glPending(2), glPending(3)];
    const held = shownBy("gitlab", glPage([a, b], [a.url]), { kind: "failed" });
    // The refreshed REST lists swapped which request is clear of you; the held
    // states are the previous load's, not recomputed from this page.
    const out = applyMyWorkReviews("gitlab", glPage([a, b, c], [b.url]), held);
    expect(project(out)).toEqual({
      rows: [
        [a.url, "none"],
        [b.url, "unknown"],
        [c.url, "pending"],
      ],
      truncated: false,
    });
  });
});

describe("facts and seeds the overlay can't read", () => {
  const row = pendingGh(1);
  const page: MyWorkPage = { items: [row], truncated: false };

  it.each([
    ["another provider's tag", { provider: "gitlab", hosts: [] }],
    ["urls not an array", { ...ghFacts([], []), urls: "x" }],
    ["rows not an array", { ...ghFacts([], []), rows: null }],
    ["a url that isn't a string", { ...ghFacts([], []), urls: [null] }],
    ["a negative limit", { ...ghFacts([], []), limit: -1 }],
    ["a fractional limit", { ...ghFacts([], []), limit: 1.5 }],
  ])("apply GitHub facts with %s as failed", (_name, facts) => {
    const out = applyMyWorkReviews("github", page, {
      kind: "landed",
      facts: facts as unknown as MyWorkReviews,
    });
    expect(project(out)).toEqual({
      rows: [[row.url, "notRequested"]],
      truncated: true,
    });
  });

  it.each([
    ["no host", { host: undefined }],
    ["a numeric title", { title: 7 }],
    ["another provider", { provider: "gitlab" }],
    ["a NaN number", { number: Number.NaN }],
    ["a negative fractional number", { number: -1.5 }],
    ["a fractional number", { number: 1.5 }],
    ["a negative number", { number: -1 }],
    ["a number past the safe range", { number: 2 ** 53 }],
    ["no review state", { reviewState: undefined }],
    ["a pull request state the command never sends", { reviewState: "none" }],
    ["an issue still pending", { isPullRequest: false }],
    ["only a url", null],
  ])("applies GitHub facts whose late row has %s as failed", (_name, patch) => {
    const base = pendingGh(9);
    const bad = patch === null ? { url: base.url } : { ...base, ...patch };
    const out = applyMyWorkReviews("github", page, {
      kind: "landed",
      facts: ghFacts([], [bad as MyWorkItem]),
    });
    expect(project(out)).toEqual({
      rows: [[row.url, "notRequested"]],
      truncated: true,
    });
  });

  it.each([0, Number.MAX_SAFE_INTEGER])(
    "admits a late row numbered %d",
    (number) => {
      const late = { ...pendingGh(9), number };
      const out = applyMyWorkReviews("github", page, {
        kind: "landed",
        facts: ghFacts([late.url], [late]),
      });
      expect(out.items.map((i) => [i.number, i.reviewState])).toEqual([
        [row.number, "none"],
        [number, "reviewed"],
      ]);
    },
  );

  it.each([
    ["no hidden list", {}],
    ["an empty hidden list", { requestedHiddenUrls: [] }],
    ["an unreadable hidden list", { requestedHiddenUrls: [1] }],
  ])("keeps truncation when the hidden cause has %s", (_name, seed) => {
    const out = applyMyWorkReviews(
      "github",
      {
        ...page,
        truncated: true,
        reviewSeed: {
          requestedHiddenOnlyCause: true,
          ...seed,
        } as unknown as MyWorkPage["reviewSeed"],
      },
      { kind: "landed", facts: ghFacts([], []) },
    );
    expect(out.truncated).toBe(true);
  });

  it("applies GitLab facts with no hosts as failed", () => {
    const a = item("gitlab", glUrl(1), true, at(1), "pending");
    const b = item("gitlab", glUrl(2), true, at(2), "pending");
    const glp: MyWorkPage = {
      items: [a, b],
      truncated: false,
      reviewSeed: {
        ...NO_SEED,
        reviewerClearUrls: [a.url],
        pendingHosts: [{ host: "gl", urls: [a.url, b.url] }],
      },
    };
    const out = applyMyWorkReviews("gitlab", glp, {
      kind: "landed",
      facts: { provider: "gitlab" } as unknown as MyWorkReviews,
    });
    expect(project(out)).toEqual({
      rows: [
        [a.url, "none"],
        [b.url, "unknown"],
      ],
      truncated: false,
    });
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["not an object", "seed"],
  ])("reads a %s seed as the empty seed", (_name, seed) => {
    const out = applyMyWorkReviews(
      "github",
      { ...page, reviewSeed: seed as MyWorkPage["reviewSeed"] },
      { kind: "landed", facts: ghFacts([row.url], []) },
    );
    expect(project(out)).toEqual({
      rows: [[row.url, "reviewed"]],
      truncated: false,
    });
  });
});

describe("overlays that change nothing", () => {
  const page: MyWorkPage = { items: [pendingGh(1)], truncated: false };

  it.each([{ kind: "none" }, { kind: "pending" }] as const)(
    "$kind returns the page itself",
    (overlay) => {
      expect(applyMyWorkReviews("github", page, overlay)).toBe(page);
    },
  );

  it("Bitbucket returns the page itself under any overlay", () => {
    expect(applyMyWorkReviews("bitbucket", page, { kind: "failed" })).toBe(
      page,
    );
  });
});
