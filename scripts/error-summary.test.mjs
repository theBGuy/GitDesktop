// Pins which line of a failed push, fetch, or pull the one-line error summary
// leads with. git's transfer report opens with a `To <remote>` / `From <remote>`
// header (sideband `remote:` lines can precede it) and lists every ref it moved,
// so the summarizer skips the header and the non-`!` per-ref lines as noise and
// lands on git's reason. Matched and unmatched shapes: see the docs on
// PUSH_TRANSFER_HEADER, TRANSFER_REF_LINE, and TRANSFER_DELETED_LINE in
// src/lib/error-summary.ts.
//
// `src/lib/error-summary.ts` carries an `@/` value import, which Node's type
// stripping cannot resolve, so the shared src hooks go in first. The import is
// dynamic only because a static one links before any module body runs, i.e.
// before the hooks exist. It is deliberately NOT wrapped in a skip guard: the
// graph reaches no bare packages (`git/api` is a type-only import, and
// `tauri/invoke` -> `transport/index` imports nothing), so this suite runs in the
// no-install `guards` job too and any import failure there is a real breakage.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { installSrcHooks } from "./lib/src-import-hooks.mjs";

const hooks = installSrcHooks();
after(() => hooks.deregister());

const {
  BRANCH_PUSHED_DISCLOSURE,
  composedErrorPresentation,
  isIdentityUnknown,
  isTransportError,
  otherChangesSaved,
  presentError,
  reviewMayHavePosted,
  RUST_TRANSPORT_PHRASES,
} = await import("@/lib/error-summary");

const REMOTE = "https://gitlab.com/x/y.git";
const REJECTED = " ! [rejected]        main -> main (non-fast-forward)";
/** git's column padding collapses to single spaces in the summary. */
const REJECTED_SUMMARY = "! [rejected] main -> main (non-fast-forward)";
const FAILED = `error: failed to push some refs to '${REMOTE}'`;
const HINTS = [
  "hint: Updates were rejected because the tip of your current branch is behind",
  "hint: its remote counterpart. If you want to integrate the remote changes,",
  "hint: use 'git pull' before pushing again.",
];

/** The Rust layer serializes a failed git call with `message` = the trimmed
 *  stderr, which is why `stderr` repeats it here. */
const gitError = (text) => ({
  kind: "git",
  message: text.trim(),
  code: 1,
  stderr: text.trim(),
});

/** The measured non-fast-forward push report, joined with `eol`. */
const nonFastForward = (eol) =>
  [`To ${REMOTE}`, REJECTED, FAILED, ...HINTS].join(eol);

test("a rejected push leads with the ! [rejected] line, not the To header", () => {
  const p = presentError(gitError(nonFastForward("\n")));
  assert.equal(p.summary, REJECTED_SUMMARY);
  assert.equal(p.label, "Git error");
  assert.ok(
    p.fullText.startsWith(`To ${REMOTE}\n`),
    "fullText keeps the header",
  );
  assert.ok(
    p.fullText.includes(REJECTED.trim()),
    "fullText keeps git's column padding",
  );
  assert.doesNotMatch(p.summary, /\s{2}/, "summary collapses whitespace runs");
  assert.equal(p.long, true);
});

test("header followed only by error: lands on the prefix-stripped error line", () => {
  const p = presentError(gitError(`To ${REMOTE}\n${FAILED}`));
  assert.equal(p.summary, `failed to push some refs to '${REMOTE}'`);
});

test("CRLF joints summarize the same as LF", () => {
  const p = presentError(gitError(nonFastForward("\r\n")));
  assert.equal(p.summary, REJECTED_SUMMARY);
});

test("scp-style and ssh remotes are skipped as the header too", () => {
  for (const remote of [
    "github.com:user/repo.git",
    "git@github.com:user/repo.git",
    "ssh://git@example.com:2222/user/repo.git",
    "git+ssh://git@example.com/user/repo.git",
    "http://example.com/user/repo.git",
  ]) {
    const p = presentError(gitError(`To ${remote}\n${REJECTED}\n${FAILED}`));
    assert.equal(p.summary, REJECTED_SUMMARY, remote);
  }
});

test("prose that opens with To keeps line one as the summary", () => {
  for (const first of [
    "To enable long paths, run git config --global core.longpaths true.",
    "To continue, resolve the conflicts.",
  ]) {
    const p = presentError(
      gitError(`${first}\nerror: something else went wrong`),
    );
    assert.equal(p.summary, first);
    const plain = presentError(new Error(`${first}\nsecond line`));
    assert.equal(plain.summary, first);
  }
});

test("a lone word:token line is skipped too (accepted residual)", () => {
  const p = presentError(gitError(`To origin:main\n${FAILED}`));
  assert.equal(p.summary, `failed to push some refs to '${REMOTE}'`);
});

test("a Windows drive-letter or file:// header is skipped like a remote", () => {
  for (const remote of [
    "C:/temp/bare.git",
    "C:\\temp\\bare.git",
    "file:///C:/temp/bare.git",
  ]) {
    const p = presentError(gitError(`To ${remote}\n${REJECTED}\n${FAILED}`));
    assert.equal(p.summary, REJECTED_SUMMARY, remote);
  }
});

test("a local-path header is not matched and keeps line one", () => {
  const header = "To /home/u/bare.git";
  const p = presentError(gitError(`${header}\n${REJECTED}\n${FAILED}`));
  assert.equal(p.summary, header);
});

test("a header-only message still summarizes as that line, never blank", () => {
  assert.equal(presentError(gitError(`To ${REMOTE}`)).summary, `To ${REMOTE}`);
  assert.equal(
    presentError(gitError(`To ${REMOTE}\nhint: nothing else`)).summary,
    `To ${REMOTE}`,
  );
});

test("a plain Error carrying push output skips the header as well", () => {
  const p = presentError(new Error(nonFastForward("\n")));
  assert.equal(p.label, null);
  assert.equal(p.summary, REJECTED_SUMMARY);
});

test("app prose in message still leads when the push output rides stderr", () => {
  const p = presentError({
    kind: "git",
    message: "Couldn't push main.",
    code: 1,
    stderr: nonFastForward("\n"),
  });
  assert.equal(p.summary, "Couldn't push main.");
  assert.ok(p.fullText.includes(`To ${REMOTE}`));
});

test("mapped families still outrank the fall-through", () => {
  const staleInfo = [
    `To ${REMOTE}`,
    " ! [rejected]        main -> main (stale info)",
    FAILED,
  ].join("\n");
  assert.match(
    presentError(gitError(staleInfo)).summary,
    /^Force push blocked — the remote moved since your last fetch\./,
  );

  // GitHub pads every `remote:` line with trailing spaces.
  const pushProtection = [
    "remote: error: GH013: Repository rule violations found for refs/heads/main.        ",
    "remote: ",
    "remote: - GITHUB PUSH PROTECTION        ",
    "remote:     Resolve the following violations before pushing again        ",
    "remote: ",
    "remote:     - Push cannot contain secrets        ",
    "remote: ",
    "To https://github.com/x/y.git",
    " ! [remote rejected] main -> main (push declined due to repository rule violations)",
    "error: failed to push some refs to 'https://github.com/x/y.git'",
  ].join("\n");
  assert.match(
    presentError(gitError(pushProtection)).summary,
    /^GitHub blocked this push because it detected a likely secret/,
  );
});

test("a rollback verdict on line one stays the summary", () => {
  const verdict = "The cherry-pick was rolled back — main is unchanged.";
  const message = [
    verdict,
    "Pick 1a2b3c4 failed, usually a conflict; nothing from this batch was kept.",
    "error: could not apply 1a2b3c4... fix the parser",
    "hint: Resolve all conflicts manually, mark them as resolved with",
  ].join("\n");
  assert.equal(presentError(gitError(message)).summary, verdict);
});

test("a rollback that saved edits says where they are in the summary", () => {
  const verdict =
    "The cherry-pick was rolled back — main is unchanged. Changes that weren't committed are in Stashes.";
  const text = [
    verdict,
    "Pick 1a2b3c4 failed, usually a conflict; nothing from this batch was kept.",
    // A subject another summary would answer for.
    "error: could not apply 1a2b3c4... fix: Filename too long",
    "hint: Resolve all conflicts manually, mark them as resolved with",
    "CONFLICT (content): Merge conflict in a.txt",
  ].join("\n");
  for (const error of [{ kind: "command", message: text }, gitError(text)]) {
    const p = presentError(error);
    assert.equal(p.summary, verdict, error.kind);
    assert.ok(p.fullText.includes("CONFLICT (content)"), error.kind);
  }
});

// Transfer-report shapes measured on git 2.51.1.windows.1 with piped stderr, the
// Rust runner's own context. Remote paths shortened; the column padding is git's.
const LOCAL_ORIGIN = "C:/temp/w/origin";
const NEW_TAG = " * [new tag]         v2 -> v2";
const FF_TABLE = "   22952d8..c5bdbe9  main       -> origin/main";
const DIVERGED_HINTS = [
  "hint: Diverging branches can't be fast-forwarded, you need to either:",
  "hint:",
  "hint: \tgit merge --ff-only",
  "hint:",
  "hint: or:",
  "hint:",
  "hint: \tgit rebase",
  "hint:",
  'hint: Disable this message with "git config set advice.diverging false"',
];
const NOT_FF = "fatal: Not possible to fast-forward, aborting.";
const TAG_CLOBBER =
  " ! [rejected]        v1         -> v1  (would clobber existing tag)";

/** A push carrying a rejected branch and a new tag (`push.followTags`): the tag's
 *  success line comes first in git's report. */
const multiRefPush = (eol) =>
  [
    `To ${LOCAL_ORIGIN}.git`,
    NEW_TAG,
    REJECTED,
    `error: failed to push some refs to '${LOCAL_ORIGIN}.git'`,
    ...HINTS,
  ].join(eol);

/** `pull --ff-only` on a diverged branch: the fetch half's report, then git's
 *  refusal. */
const ffOnlyPull = (eol) =>
  [`From ${LOCAL_ORIGIN}`, FF_TABLE, ...DIVERGED_HINTS, NOT_FF].join(eol);

/** A merge-mode pull conflict as `full_failure_text` folds it: stderr (the fetch
 *  report) first, stdout (the merge verdict) below. */
const pullConflictFold = (eol) =>
  [
    `From ${LOCAL_ORIGIN}`,
    "   c4ff0f4..22952d8  main       -> origin/main",
    "Auto-merging a.txt",
    "CONFLICT (content): Merge conflict in a.txt",
    "Automatic merge failed; fix conflicts and then commit the result.",
  ].join(eol);

/** `fetch --tags` refusing to move an existing tag. */
const tagClobber = (eol) => [`From ${LOCAL_ORIGIN}`, TAG_CLOBBER].join(eol);

/** A push deleting one ref and rejecting another: the deletion prints first, with
 *  no arrow. */
const DELETED = " - [deleted]         doomed";
const deletionPush = (eol) =>
  [
    `To ${LOCAL_ORIGIN}.git`,
    DELETED,
    REJECTED,
    `error: failed to push some refs to '${LOCAL_ORIGIN}.git'`,
  ].join(eol);

/** A fetch naming a branch (bare `branch` summary word) beside a tag refusal and
 *  a forced update. */
const FETCH_BRANCH = " * branch            main       -> FETCH_HEAD";
const FORCED =
  " + c5bdbe9...1d0d257 main       -> origin/main  (forced update)";
const mixedFetch = (eol, lines) => [`From ${LOCAL_ORIGIN}`, ...lines].join(eol);

/** Fetching a `refs/remotes/*` ref names it with a two-word summary. */
const REMOTE_TRACKING = " * remote-tracking branch mirror/main -> FETCH_HEAD";

/** The Rust serialization verbatim: `message` is the trimmed stderr, `stderr`
 *  the raw blob with git's trailing newline. */
const rawGitError = (text) => ({
  kind: "git",
  message: text.trim(),
  code: 1,
  stderr: `${text}\n`,
});

for (const [name, eol] of [
  ["LF", "\n"],
  ["CRLF", "\r\n"],
]) {
  test(`a multi-ref push leads with the rejection, not the new tag's line (${name})`, () => {
    for (const make of [gitError, rawGitError]) {
      const p = presentError(make(multiRefPush(eol)));
      assert.equal(p.summary, REJECTED_SUMMARY);
      assert.ok(
        p.fullText.includes(NEW_TAG.trim()),
        "fullText keeps the tag line",
      );
    }
  });

  test(`a refused ff-only pull leads with git's reason (${name})`, () => {
    for (const make of [gitError, rawGitError]) {
      const p = presentError(make(ffOnlyPull(eol)));
      assert.equal(p.summary, "Not possible to fast-forward, aborting.");
      assert.ok(
        p.fullText.startsWith(`From ${LOCAL_ORIGIN}`),
        "fullText keeps the fetch report",
      );
      assert.ok(p.fullText.includes(FF_TABLE), "fullText keeps the table line");
    }
  });

  test(`a merge-mode pull conflict still reads as a paused merge (${name})`, () => {
    const p = presentError(gitError(pullConflictFold(eol)));
    assert.equal(
      p.summary,
      "Merge paused — resolve the conflicts, then commit.",
    );
  });

  test(`a tag-clobber refusal keeps its ! line as the summary (${name})`, () => {
    const p = presentError(gitError(tagClobber(eol)));
    assert.equal(
      p.summary,
      "! [rejected] v1 -> v1 (would clobber existing tag)",
    );
  });

  test(`a push deletion above a rejection is skipped (${name})`, () => {
    for (const make of [gitError, rawGitError]) {
      const p = presentError(make(deletionPush(eol)));
      assert.equal(p.summary, REJECTED_SUMMARY);
      assert.ok(p.fullText.includes(DELETED.trim()), "fullText keeps it");
    }
  });

  test(`a fetch's branch and forced-update lines are noise, its ! line is not (${name})`, () => {
    const measured = mixedFetch(eol, [FETCH_BRANCH, TAG_CLOBBER, FORCED]);
    assert.equal(
      presentError(gitError(measured)).summary,
      "! [rejected] v1 -> v1 (would clobber existing tag)",
    );
    // Without the ! line the report is all noise, so the header summarizes: both
    // remaining per-ref lines were skipped.
    const noiseOnly = mixedFetch(eol, [FETCH_BRANCH, FORCED]);
    assert.equal(
      presentError(gitError(noiseOnly)).summary,
      `From ${LOCAL_ORIGIN}`,
    );
  });

  test(`a fetched remote-tracking ref's line is noise above a rejection (${name})`, () => {
    // Measured: the two-word summary column is followed by a single space.
    const measured = mixedFetch(eol, [REMOTE_TRACKING, TAG_CLOBBER]);
    assert.equal(
      presentError(gitError(measured)).summary,
      "! [rejected] v1 -> v1 (would clobber existing tag)",
    );
    assert.equal(
      presentError(gitError(mixedFetch(eol, [REMOTE_TRACKING]))).summary,
      `From ${LOCAL_ORIGIN}`,
    );
  });
}

test("app prose in message still leads when the pull report rides stderr", () => {
  const p = presentError({
    kind: "git",
    message: "Couldn't pull main.",
    code: 128,
    stderr: ffOnlyPull("\n"),
  });
  assert.equal(p.summary, "Couldn't pull main.");
  assert.ok(
    p.fullText.includes(NOT_FF),
    "fullText appends the distinct stderr",
  );
});

test("the documented success flags (+ - * = t, and space) with known summaries are noise; ! is not", () => {
  for (const line of [
    FF_TABLE,
    " + 22952d8...c5bdbe9 main       -> origin/main  (forced update)",
    " - [deleted]         (none)     -> origin/gone",
    NEW_TAG,
    " * [new branch]      feat       -> origin/feat",
    " = [up to date]      main       -> main",
    " t [tag update]      v1         -> v1",
    " * branch            main       -> FETCH_HEAD",
    " * tag               v1         -> FETCH_HEAD",
    " * remote-tracking branch mirror/main -> FETCH_HEAD",
    // A push deletion prints no arrow, only the remote refname.
    " - [deleted]         feat",
  ]) {
    const p = presentError(
      gitError(`From ${LOCAL_ORIGIN}\n${line}\n${NOT_FF}`),
    );
    assert.equal(p.summary, "Not possible to fast-forward, aborting.", line);
  }
  for (const line of [
    REJECTED,
    " ! [remote rejected] main -> main (pre-receive hook declined)",
  ]) {
    const p = presentError(gitError(`To ${REMOTE}\n${line}\n${FAILED}`));
    assert.equal(p.summary, line.trim().replace(/\s+/g, " "), line);
  }
});

test("prose shaped near a per-ref line stays meaningful", () => {
  for (const line of [
    // The flag column without the arrow.
    " - make sure the remote still exists",
    // The deletion status followed by more than one refname-shaped token.
    " - [deleted]         feat and the rest",
    // An arrow mid-prose, without the flag column.
    "Renamed main -> trunk on the remote.",
    // A flag column whose summary is no `[…]` status, hex range, or bare
    // `branch`/`tag` word.
    "   Fix the parser -> faster builds",
    " * note: main -> trunk",
    " * branches main -> trunk",
  ]) {
    const p = presentError(
      gitError(`From ${LOCAL_ORIGIN}\n${line}\n${NOT_FF}`),
    );
    assert.equal(p.summary, line.trim().replace(/\s+/g, " "), line);
  }
});

test("a From header needs a remote token, like the To header", () => {
  for (const first of [
    "From /home/u/origin",
    "From here on, retry the fetch.",
  ]) {
    const p = presentError(gitError(`${first}\n${NOT_FF}`));
    assert.equal(p.summary, first);
  }
  for (const remote of [
    "https://github.com/x/y.git",
    "git@github.com:x/y.git",
    "file:///C:/temp/origin",
    "C:\\temp\\origin",
  ]) {
    const p = presentError(gitError(`From ${remote}\n${NOT_FF}`));
    assert.equal(p.summary, "Not possible to fast-forward, aborting.", remote);
  }
});

test("an all-noise report still summarizes its first non-empty line", () => {
  // Header plus table: the header is the first non-empty line.
  const headed = [`From ${LOCAL_ORIGIN}`, FF_TABLE, NEW_TAG].join("\n");
  assert.equal(presentError(gitError(headed)).summary, `From ${LOCAL_ORIGIN}`);
  // Table alone, indent intact (a plain Error is never trimmed upstream).
  const tableOnly = ["", FF_TABLE, NEW_TAG].join("\n");
  assert.equal(
    presentError(new Error(tableOnly)).summary,
    "22952d8..c5bdbe9 main -> origin/main",
  );
});

// `git ls-remote` refusals measured on git 2.51.1.windows.1, 2026-09-24: an SSH
// remote with no usable key, a missing local path, and an unresolvable SSH host
// (the ssh client's lines end in CRLF, git's own in LF), all ending on git's
// shared `fatal:` tail; and an https remote naming a missing project.
const SSH_KEY_REFUSED_SUMMARY =
  "The remote refused the SSH connection because no key it accepts was offered. Add or load an SSH key with access to this remote, then try again.";
const UNREADABLE_TAIL =
  "fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n";
const sshNoAccess = (host) =>
  `git@${host}: Permission denied (publickey).\r\n${UNREADABLE_TAIL}`;
const MISSING_PATH_LINE =
  "'C:/definitely-not-a-repo-x7q9z' does not appear to be a git repository";
const UNRESOLVED_HOST_LINE =
  "ssh: Could not resolve hostname definitely-not-a-host-x7q9z.invalid: Name or service not known";

test("an SSH remote with no usable key gets the calm key-refusal line", () => {
  for (const host of ["gitlab.com", "github.com"]) {
    for (const make of [gitError, rawGitError]) {
      const p = presentError(make(sshNoAccess(host)));
      assert.equal(p.summary, SSH_KEY_REFUSED_SUMMARY, host);
      assert.ok(
        p.fullText.includes(`git@${host}: Permission denied (publickey).`),
        "fullText keeps the ssh line",
      );
    }
  }
});

test("an https missing-project refusal keeps its remote: line", () => {
  const gitlabLine =
    "remote: The project you were looking for could not be found or you don't have permission to view it.";
  const githubLine = "remote: Repository not found.";
  for (const [first, url] of [
    [gitlabLine, "https://gitlab.com/x/y.git/"],
    [githubLine, "https://github.com/x/y.git/"],
  ]) {
    const text = `${first}\nfatal: repository '${url}' not found\n`;
    for (const make of [gitError, rawGitError]) {
      assert.equal(presentError(make(text)).summary, first, url);
    }
  }
});

test("first-contact failures on git's shared tail keep their own first line", () => {
  for (const [text, summary] of [
    [`fatal: ${MISSING_PATH_LINE}\n${UNREADABLE_TAIL}`, MISSING_PATH_LINE],
    [`${UNRESOLVED_HOST_LINE}\r\n${UNREADABLE_TAIL}`, UNRESOLVED_HOST_LINE],
  ]) {
    for (const make of [gitError, rawGitError]) {
      assert.equal(presentError(make(text)).summary, summary);
    }
  }
});

test("constructed method lists: publickey among several maps, keyless lists fall through", () => {
  const withKey = "git@example.com: Permission denied (publickey,password).";
  assert.equal(
    presentError(gitError(withKey)).summary,
    SSH_KEY_REFUSED_SUMMARY,
  );
  for (const keyless of [
    "git@example.com: Permission denied (password).",
    "git@example.com: Permission denied (keyboard-interactive).",
  ]) {
    assert.equal(presentError(gitError(keyless)).summary, keyless);
  }
});

test("a composed presentation headlines the title over one error's own text", () => {
  const error = gitError(sshNoAccess("gitlab.com"));
  const own = presentError(error);
  const p = composedErrorPresentation("Created issue #12, but it failed.", [
    error,
  ]);
  assert.equal(p.summary, "Created issue #12, but it failed.");
  assert.equal(p.label, own.label);
  assert.equal(p.fullText, own.fullText);
  assert.equal(p.long, own.long);
});

test("a composed presentation sections several errors under their headings", () => {
  const first = gitError("fatal: first failure");
  const second = new Error("second failure\nwith detail");
  const p = composedErrorPresentation(
    "Created issue #12, but two steps failed.",
    [first, second],
    ["Adding to project", "Setting labels"],
  );
  assert.deepEqual(p, {
    label: null,
    summary: "Created issue #12, but two steps failed.",
    fullText:
      "Adding to project\nfatal: first failure\n\nSetting labels\nsecond failure\nwith detail",
    long: true,
  });
  // Without headings the sections join bare.
  assert.equal(
    composedErrorPresentation("t", [first, second]).fullText,
    "fatal: first failure\n\nsecond failure\nwith detail",
  );
});

test("a composed presentation carries the toast's View link into Details", () => {
  const link = {
    url: "https://github.com/o/r/issues/12",
    label: "View on GitHub",
  };
  const one = gitError("fatal: first failure");
  const single = composedErrorPresentation(
    "Created issue #12, but it failed.",
    [one],
    undefined,
    link,
  );
  assert.deepEqual(single.link, link);
  // The link rides along; the single-error headline contract is unchanged.
  assert.equal(single.summary, "Created issue #12, but it failed.");
  assert.equal(single.fullText, presentError(one).fullText);
  const several = composedErrorPresentation(
    "Created issue #12, but two steps failed.",
    [one, new Error("second failure")],
    ["Adding to project", "Setting labels"],
    link,
  );
  assert.deepEqual(several.link, link);
  assert.equal(several.long, true);
});

test("a composed presentation without a link has no link key, and presentError never sets one", () => {
  const error = gitError("fatal: first failure");
  assert.equal("link" in composedErrorPresentation("t", [error]), false);
  assert.equal(
    "link" in composedErrorPresentation("t", [error, new Error("second")]),
    false,
  );
  assert.equal("link" in presentError(error), false);
});

test("a lone error with a heading becomes one headed section and routes through Details", () => {
  // Short on purpose: bare, this presents as `long: false` (Copy, no heading).
  const error = "Field is read-only";
  assert.equal(presentError(error).long, false);
  const p = composedErrorPresentation(
    "1 of 5 cards failed to move — Field is read-only",
    [error],
    ["Zebra card"],
  );
  assert.deepEqual(p, {
    label: null,
    summary: "1 of 5 cards failed to move — Field is read-only",
    fullText: "Zebra card\nField is read-only",
    long: true,
  });
  // Same section format as one entry of the multi branch.
  const multi = composedErrorPresentation(
    "t",
    [error, "other"],
    ["Zebra card", "Alpha card"],
  );
  assert.ok(multi.fullText.startsWith(`${p.fullText}\n\n`));
  // An AppError keeps its own kind label under the heading.
  const git = gitError("fatal: first failure");
  const headed = composedErrorPresentation("t", [git], ["Adding to project"]);
  assert.equal(headed.label, "Git error");
  assert.equal(headed.fullText, "Adding to project\nfatal: first failure");
  assert.equal(headed.long, true);
});

test("a lone error without a heading is exactly its own presentation under the title", () => {
  for (const error of [
    "Field is read-only",
    gitError("fatal: first failure"),
    gitError(sshNoAccess("gitlab.com")),
    new Error("second failure\nwith detail"),
  ]) {
    const expected = { ...presentError(error), summary: "t" };
    assert.deepEqual(composedErrorPresentation("t", [error]), expected);
    assert.deepEqual(composedErrorPresentation("t", [error], []), expected);
    // An empty heading reads as none, as it does in the multi branch.
    assert.deepEqual(composedErrorPresentation("t", [error], [""]), expected);
  }
});

test("per-item sections keep the order their headings were given in", () => {
  const p = composedErrorPresentation(
    "3 of 5 cards failed to move — Field is read-only",
    ["Field is read-only", "Resource not accessible", "Field is read-only"],
    ["Zebra card", "Alpha card", "Middle card"],
  );
  assert.equal(
    p.fullText,
    "Zebra card\nField is read-only\n\nAlpha card\nResource not accessible\n\nMiddle card\nField is read-only",
  );
  assert.equal(p.summary, "3 of 5 cards failed to move — Field is read-only");
});

test("ssh's key refusal after other text on its line falls through", () => {
  const line = "warning: git@gitlab.com: Permission denied (publickey).";
  const p = presentError(gitError(line));
  assert.notEqual(p.summary, SSH_KEY_REFUSED_SUMMARY);
  assert.equal(p.summary, line);
});

// ── Network classification for the forge and transport kinds ──

const HOST_BY_KIND = {
  gh: "GitHub",
  glab: "GitLab",
  bitbucket: "Bitbucket",
  jira: "Jira",
};
const reach = (host) =>
  `Couldn't reach ${host} — check your network connection.`;
const appError = (kind, message) => ({ kind, message });

/** The curated transport phrases every network kind reads. */
const TRANSPORT_PHRASES = [
  "dial tcp",
  "no such host",
  "connection refused",
  "connection reset",
  "context deadline exceeded",
  "TLS handshake timeout",
  "i/o timeout",
  "error connecting to",
  "Could not resolve host",
  "network is unreachable",
  "forcibly closed by the remote host",
  "proxyconnect tcp",
];
/** GitLab's OFFLINE_STATUS phrases from forge/session.rs. */
const GLAB_OUTAGE_PHRASES = [
  "Bad Gateway",
  "Service Unavailable",
  "Gateway Timeout",
  "Proxy Authentication Required",
];
/** gh also recognizes outage answers carrying only a numeric status. */
const GH_ONLY_PHRASES = [
  "HTTP 500",
  "HTTP 502",
  "HTTP 503",
  "HTTP 504",
  "status code: 503",
];

test("the Rust transport phrases are pinned (cross-language canary)", () => {
  // forge/http.rs and forge/jira.rs put these literals in a transport failure;
  // rewording either side without the other silently drops the friendly copy.
  assert.deepEqual(
    [...RUST_TRANSPORT_PHRASES],
    ["connection failed", "request timed out"],
  );
  for (const kind of ["bitbucket", "jira"]) {
    for (const phrase of RUST_TRANSPORT_PHRASES) {
      const message = `request to https://example.com/rest/x: ${phrase}`;
      const p = presentError(appError(kind, message));
      assert.equal(p.summary, reach(HOST_BY_KIND[kind]), `${kind}: ${phrase}`);
    }
  }
});

test("every transport phrase classifies for every network kind that reads it", () => {
  for (const [kind, host] of Object.entries(HOST_BY_KIND)) {
    const phrases = [
      ...TRANSPORT_PHRASES,
      ...RUST_TRANSPORT_PHRASES,
      ...(kind === "gh" || kind === "glab" ? GLAB_OUTAGE_PHRASES : []),
      ...(kind === "gh" ? GH_ONLY_PHRASES : []),
    ];
    for (const phrase of phrases) {
      const message = `request failed: ${phrase} (https://example.com/)`;
      const p = presentError(appError(kind, message));
      assert.equal(p.summary, reach(host), `${kind}: ${phrase}`);
      assert.equal(p.fullText, message, "fullText keeps the raw text");
      assert.equal(p.long, true, "the raw text stays reachable via Details");
    }
  }
});

test("realistic transport lines classify", () => {
  // gh lines measured behind a failing proxy (forge/session.rs
  // GH_NETWORK_ERRORS); the rest are Go's and git's resolver wording.
  for (const [kind, message] of [
    [
      "gh",
      'Get "https://api.github.com/": dial tcp: lookup api.github.com: no such host',
    ],
    [
      "gh",
      'Get "https://api.github.com/": dial tcp 140.82.112.6:443: connect: connection refused',
    ],
    ["gh", 'Get "https://api.github.com/": net/http: TLS handshake timeout'],
    [
      "gh",
      'Get "https://api.github.com/": proxyconnect tcp: dial tcp 10.0.0.1:8080: i/o timeout',
    ],
    ["gh", 'Get "https://api.github.com/": context deadline exceeded'],
    [
      "gh",
      'Get "https://api.github.com/": read tcp 127.0.0.1:50615->127.0.0.1:9902: wsarecv: An existing connection was forcibly closed by the remote host.',
    ],
    ["gh", 'Get "https://api.github.com/": Bad Gateway'],
    ["gh", 'Get "https://api.github.com/": Proxy Authentication Required'],
    ["gh", "HTTP 503: Service Unavailable (http://api.github.localhost/)"],
    ["gh", "HTTP 500: Server Error (http://api.github.localhost/)"],
    ["gh", 'non-200 OK status code: 503 Service Unavailable body: "{}"'],
    [
      "gh",
      "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com",
    ],
    [
      "glab",
      'Get "https://gitlab.com/api/v4/user": dial tcp: lookup gitlab.com: no such host',
    ],
    ["glab", "fatal: unable to access: Could not resolve host: gitlab.com"],
  ]) {
    assert.equal(
      presentError(appError(kind, message)).summary,
      reach(HOST_BY_KIND[kind]),
      message,
    );
  }
});

test("names, paths and bare numbers never classify (measured misfires)", () => {
  for (const [kind, message] of [
    [
      "gh",
      "GraphQL: Could not resolve to a Repository with the name 'acme/network-tools'",
    ],
    ["gh", "No commits between main and feature/tls-upgrade"],
    ["gh", "HTTP 422: Validation Failed ... (maximum is 500 characters)"],
    [
      "io",
      "failed to read C:/Users/x/repos/network-lib/.git/config (os error 3)",
    ],
    ["bitbucket", "repository acme/dns-lookup not found"],
  ]) {
    assert.equal(
      presentError(appError(kind, message)).summary,
      message,
      `${kind}: ${message}`,
    );
  }
});

test("io errors are never rewritten as a network failure, even with transport wording", () => {
  const message = "io error: connection refused (os error 111)";
  const p = presentError(appError("io", message));
  // Only the Rust lead goes; the OS text keeps its own words and case.
  assert.equal(p.summary, "connection refused (os error 111)");
  assert.equal(p.fullText, message);
});

test("GitLab outage phrases map for glab; Bitbucket and Jira keep their raw line", () => {
  for (const kind of ["glab", "bitbucket", "jira"]) {
    for (const word of GLAB_OUTAGE_PHRASES) {
      const message = `request failed: ${word}`;
      assert.equal(
        presentError(appError(kind, message)).summary,
        kind === "glab" ? reach("GitLab") : message,
        `${kind}: ${word}`,
      );
    }
  }
});

test("gh-only numeric outage statuses leave other kinds' raw line", () => {
  for (const kind of ["glab", "bitbucket", "jira"]) {
    for (const word of GH_ONLY_PHRASES) {
      const message = `request failed: ${word}`;
      assert.equal(
        presentError(appError(kind, message)).summary,
        message,
        `${kind}: ${word}`,
      );
    }
  }
});

test("glab's padded ERROR banner gives way to Unauthenticated (banner negative control)", () => {
  const message =
    "          \n   ERROR  \n          \n  Unauthenticated.        ";
  const p = presentError(appError("glab", message));
  assert.equal(p.summary, "Unauthenticated.");
  assert.equal(p.fullText, message);
});

test("glab's padded ERROR banner with Bad Gateway maps to GitLab (outage negative control)", () => {
  const message = "          \n   ERROR  \n          \n  Bad Gateway        ";
  assert.equal(
    presentError(appError("glab", message)).summary,
    reach("GitLab"),
  );
});

test("glab's wrapped Members-list Bad Gateway classifies (whitespace-collapse revert detector)", () => {
  const message = [
    "   ERROR  ",
    "          ",
    '  Get "https://gitlab.com/api/v4/projects/theBGuy%2Fgitdesktop-gitlab-demo/members/all?per_page=100&page=1": Bad        ',
    "  Gateway.        ",
  ].join("\n");
  const p = presentError(appError("glab", message));
  assert.equal(p.summary, reach("GitLab"));
  assert.equal(p.fullText, message);
});

test("glab's wrapped connection refused classifies (transport-collapse revert detector)", () => {
  // The bare refusal must classify without an intact dial tcp masking the wrap.
  for (const prefix of ["dial tcp 192.0.2.1:443: ", ""]) {
    const message = [
      "   ERROR  ",
      "          ",
      `  Get "https://example.com/api/v4/user": ${prefix}connection        `,
      "  refused.        ",
    ].join("\n");
    const p = presentError(appError("glab", message));
    assert.equal(p.summary, reach("GitLab"), message);
    assert.equal(p.fullText, message);
  }
});

test("glab's short single-line Bad Gateway still classifies", () => {
  const message = 'Get "https://gitlab.com/api/v4/user": Bad Gateway';
  assert.equal(
    presentError(appError("glab", message)).summary,
    reach("GitLab"),
  );
});

test("glab's padded ERROR banner alone keeps the first non-empty fallback", () => {
  const message = "          \n   ERROR  \n          ";
  assert.equal(presentError(appError("glab", message)).summary, "ERROR");
});

test("gh skips a padded ERROR line and keeps the real message", () => {
  const message =
    "          \n   ERROR  \n          \n  Example failure.        ";
  assert.equal(
    presentError(appError("gh", message)).summary,
    "Example failure.",
  );
});

test("Bitbucket keeps Bad Gateway as its raw summary", () => {
  assert.equal(
    presentError(appError("bitbucket", "Bad Gateway")).summary,
    "Bad Gateway",
  );
});

test("bare transport words and phrases inside identifiers never classify", () => {
  for (const message of [
    "network error",
    "connection closed",
    "lookup failed",
    "timeout",
    "unexpected EOF",
    "connections refused by policy",
    "reconnection refused",
    "the dial tcpip adapter is disabled",
    "repository acme/proxyconnect not found",
    "port 5030 rejected the token",
    "request id 1503-a rejected",
    "thereof",
  ]) {
    for (const kind of ["gh", "bitbucket"]) {
      assert.equal(
        presentError(appError(kind, message)).summary,
        message,
        `${kind}: ${message}`,
      );
    }
  }
});

const RATE_LIMITED =
  "GitHub's API rate limit has been reached. Try again once it lifts.";
const GITLAB_RATE_LIMITED =
  "GitLab's API rate limit has been reached. Try again once it lifts.";

test("an answered 401/403 or a rate limit outranks transport phrases", () => {
  // Each carries a phrase that classifies on its own, so the precedence is
  // what keeps the raw line, or the rate-limit sentence.
  for (const [message, summary = message] of [
    [
      "HTTP 401: token revoked; connection refused on retry (https://api.github.com/)",
    ],
    [
      "HTTP 403: Resource protected by organization SAML enforcement; connection reset",
    ],
    ["HTTP 401: Bad credentials from proxy after HTTP 503"],
    [
      "HTTP 403: API rate limit exceeded; context deadline exceeded",
      RATE_LIMITED,
    ],
    ["HTTP 429: too many requests, connection refused", RATE_LIMITED],
    ["API rate limit exceeded; connection failed", RATE_LIMITED],
  ]) {
    const p = presentError(appError("gh", message));
    assert.notEqual(p.summary, reach("GitHub"), message);
    assert.equal(p.summary, summary);
  }
});

test("a rate limit reads as one sentence naming the provider and a held bucket", () => {
  const held = (bucket) =>
    `GitHub's ${bucket} API rate limit has been reached, so GitDesktop didn't send this request. Try again once the limit lifts.`;
  for (const [kind, message, summary] of [
    [
      "gh",
      held("REST"),
      "GitHub's REST API rate limit has been reached. Try again once it lifts.",
    ],
    [
      "gh",
      held("GraphQL"),
      "GitHub's GraphQL API rate limit has been reached. Try again once it lifts.",
    ],
    [
      "gh",
      held("search"),
      "GitHub's search API rate limit has been reached. Try again once it lifts.",
    ],
    [
      "gh",
      "gh: API rate limit exceeded for user ID 12345 (HTTP 403)",
      RATE_LIMITED,
    ],
    [
      "glab",
      "429 Too Many Requests",
      "GitLab's API rate limit has been reached. Try again once it lifts.",
    ],
    [
      "bitbucket",
      "Bitbucket rate limit reached (429). Wait a moment and try again.",
      "Bitbucket's API rate limit has been reached. Try again once it lifts.",
    ],
  ]) {
    const p = presentError(appError(kind, message));
    assert.equal(p.summary, summary, message);
    assert.equal(p.label, presentError(appError(kind, "x")).label);
    // The raw text stays reachable through Details.
    assert.equal(p.fullText, message);
    assert.equal(p.long, true);
  }
  // A 404 is no rate limit and keeps its own line.
  const notFound = "HTTP 404: Not Found (https://api.github.com/repos/o/r)";
  assert.equal(presentError(appError("gh", notFound)).summary, notFound);
});

/** Rate-limit causes an app-written wrapper can carry: runner.rs's held text,
 *  gh's raw stderr, and each other forge's own limit wording. */
const LIMIT_CAUSES = {
  held: "GitHub's REST API rate limit has been reached, so GitDesktop didn't send this request. Try again once the limit lifts.",
  ghRaw:
    "HTTP 403: API rate limit exceeded for user ID 12345 (https://api.github.com/)",
  glab: "429 Too Many Requests: retry later",
  bitbucket: "Bitbucket rate limit reached (429). Wait a moment and try again.",
  jira: "Jira rate limit reached (429). Wait a moment and try again.",
};

/** Each Rust format string that puts app prose around a forge error, as
 *  [producer, kind, wrap(cause)]. */
const LIMIT_WRAPPERS = [
  [
    "github/pr.rs gh_publish_create_error",
    "gh",
    (e) =>
      `${e}\nThe GitHub repository acme/app may have been created before publishing failed. Check your repositories on GitHub before retrying.`,
  ],
  [
    "github/pr.rs gh_publish_url_error",
    "gh",
    (e) =>
      `The GitHub repository acme/app was created and pushed, but its URL could not be read back.\n${e}`,
  ],
  [
    "github/pr.rs merged head-branch cleanup",
    "gh",
    (e) => `Merged #12, but couldn't clean up the remote head branch.\n${e}`,
  ],
  [
    "github/pr.rs PR labels/assignees",
    "gh",
    (e) =>
      `The pull request was created (https://github.com/acme/app/pull/7), but applying its labels/assignees failed: ${e}. Add them from the PR.`,
  ],
  [
    "github/project.rs timed-out create",
    "gh",
    (e) =>
      `GitHub didn't answer in time, so the item may still have been created. Check for it before trying again.\n${e}`,
  ],
  [
    "github/project_views.rs view copy",
    "gh",
    (e) =>
      `The view "Board" was created, but its fields could not be copied.\n${e}`,
  ],
  [
    "github/release.rs updater manifest",
    "gh",
    (e) =>
      `${e}\n\nThe patched latest.json was saved to C:/x/latest.json — upload it to the release by hand.`,
  ],
  [
    "forge/bitbucket.rs PR create",
    "bitbucket",
    (e) => `The branch was pushed, but creating the pull request failed: ${e}`,
  ],
  [
    "forge/bitbucket.rs request-changes comment",
    "bitbucket",
    (e) => `Changes were requested, but posting the comment failed: ${e}`,
  ],
  [
    "forge/bitbucket.rs review summary",
    "bitbucket",
    (e) =>
      `The review summary couldn't be posted, so the review was not submitted: ${e}`,
  ],
  [
    "forge/bitbucket.rs merge_unconfirmed",
    "bitbucket",
    (e) =>
      `Bitbucket accepted the merge, but GitDesktop couldn't confirm completion.\n${e}`,
  ],
  [
    "forge/bitbucket.rs created_hint",
    "bitbucket",
    (e) =>
      `The repository WAS created at https://bitbucket.org/ws/repo, but adding the 'origin' remote failed: ${e}`,
  ],
  [
    "forge/bitbucket.rs created, push failed",
    "bitbucket",
    (e) =>
      `The repository WAS created at https://bitbucket.org/ws/repo and origin points at it — retry the push.\n${e}`,
  ],
  [
    "forge/gitlab.rs request-changes comment",
    "glab",
    (e) => `Changes were requested, but posting the comment failed: ${e}`,
  ],
];

/** Master's summary for a message with no special family: its first
 *  meaningful line, tool prefix stripped, whitespace collapsed. */
const firstLine = (message) =>
  message
    .split("\n")
    .find((l) => l.trim() !== "")
    .replace(/^(?:error|fatal|gh):\s*/i, "")
    .trim()
    .replace(/\s+/g, " ");

test("an app headline around a rate-limit cause stays the summary", () => {
  for (const [producer, kind, wrap] of LIMIT_WRAPPERS) {
    for (const [name, cause] of Object.entries(LIMIT_CAUSES)) {
      const message = wrap(cause);
      const p = presentError(appError(kind, message));
      const at = `${producer} with ${name}`;
      assert.equal(p.summary, firstLine(message), at);
      assert.ok(!p.summary.includes("Try again once it lifts"), at);
      assert.equal(p.fullText, message, at);
    }
  }
});

test("a bare rate-limit error from every forge still reads as one sentence", () => {
  const sentence = (provider, bucket = "") =>
    `${provider}'s ${bucket}API rate limit has been reached. Try again once it lifts.`;
  for (const [kind, message, summary] of [
    ["gh", LIMIT_CAUSES.held, sentence("GitHub", "REST ")],
    ["gh", LIMIT_CAUSES.ghRaw, sentence("GitHub")],
    [
      "gh",
      "gh: API rate limit exceeded for user ID 1 (HTTP 403)",
      sentence("GitHub"),
    ],
    [
      "gh",
      "GraphQL: API rate limit exceeded for user ID 1.",
      sentence("GitHub"),
    ],
    [
      "gh",
      "HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (https://api.github.com/)",
      sentence("GitHub"),
    ],
    [
      "gh",
      "HTTP 403: You have triggered an abuse detection mechanism. (https://ghe.example.com/api/v3/x)",
      sentence("GitHub"),
    ],
    [
      "gh",
      "HTTP 429: Slow down (https://api.github.com/repos/o/r)",
      sentence("GitHub"),
    ],
    ["gh", "gh: Too Many Requests (HTTP 429)", sentence("GitHub")],
    ["glab", LIMIT_CAUSES.glab, sentence("GitLab")],
    [
      "glab",
      "GET https://gitlab.com/api/v4/user: 429 rate limit exceeded",
      sentence("GitLab"),
    ],
    ["bitbucket", LIMIT_CAUSES.bitbucket, sentence("Bitbucket")],
    ["jira", LIMIT_CAUSES.jira, sentence("Jira")],
  ]) {
    assert.equal(
      presentError(appError(kind, message)).summary,
      summary,
      message,
    );
  }
});

test("a message Rust already wrote as Couldn't reach keeps its own words", () => {
  const message =
    "Couldn't reach github.com to check the GitHub sign-in: dial tcp: lookup github.com: no such host";
  const p = presentError(appError("gh", message));
  assert.equal(p.summary, message);
});

test("non-network kinds and git's own transport lines are untouched", () => {
  for (const [kind, message, summary = message] of [
    ["command", "connection failed"],
    ["keyring", "connection failed"],
    ["invalidArgument", "connection failed"],
    // The Rust Timeout variant's own message, which names no host; only its
    // display lead is capitalized.
    [
      "timeout",
      "git operation timed out after 120s",
      "Git operation timed out after 120s",
    ],
  ]) {
    assert.equal(presentError(appError(kind, message)).summary, summary, kind);
  }
  // git-kind stderr keeps its first line (see the first-contact test above).
  const p = presentError(
    gitError("fatal: unable to access 'x': Could not resolve host: connection"),
  );
  assert.ok(!p.summary.startsWith("Couldn't reach"), p.summary);
});

test("status-like numbers in URLs and Jira keys don't suppress the rewrite", () => {
  for (const [kind, message] of [
    [
      "bitbucket",
      "Bitbucket request to https://api.bitbucket.org/2.0/repositories/acme/app/pullrequests/403/diff: connection failed",
    ],
    [
      "jira",
      "Jira request to https://acme.atlassian.net/rest/api/3/issue/ABC-401: request timed out",
    ],
    ["jira", "Couldn't load ABC-401: connection failed"],
    [
      "gh",
      'Get "https://api.github.com/repos/acme/app/pulls/429": dial tcp: lookup api.github.com: no such host',
    ],
  ]) {
    assert.equal(
      presentError(appError(kind, message)).summary,
      reach(HOST_BY_KIND[kind]),
      message,
    );
  }
});

test("status-like digits in a dotted host or its port don't suppress the rewrite", () => {
  // SYNTHETIC: invented hostnames whose labels and ports spell status codes.
  for (const [kind, message] of [
    ["glab", "lookup gitlab-429.acme.com: no such host"],
    ["glab", "dial tcp: lookup gitlab-401.acme.com:8443: no such host"],
    ["gh", "dial tcp ghe.acme.com:403: connect: connection refused"],
    ["bitbucket", "request to bb-403.acme.com: connection failed"],
  ]) {
    const p = presentError(appError(kind, message));
    assert.equal(p.summary, reach(HOST_BY_KIND[kind]), message);
    assert.equal(p.long, true, "the raw text stays reachable via Details");
  }
});

test("a real status beside a masked host still suppresses the rewrite", () => {
  for (const [message, summary = message] of [
    ["401 unauthorized"],
    ["gitlab.acme.com: 401 unauthorized; no such host on retry"],
    [
      "gitlab.acme.com:8443: 429 too many requests; connection refused",
      GITLAB_RATE_LIMITED,
    ],
  ]) {
    const p = presentError(appError("glab", message));
    assert.equal(p.summary, summary, message);
  }
});

test("lookup undotted 429, dial undotted 401 and IPv6 401 hosts allow the rewrite", () => {
  // SYNTHETIC: Go transport slots identify hosts without a known probe host.
  for (const message of [
    "lookup gitlab-429: no such host",
    "dial tcp proxy-401:8080: connect: connection refused",
    "dial tcp [2001:db8::401]:443: connect: connection refused",
    "connect to [2001:db8::401]: connection refused",
  ]) {
    assert.equal(
      presentError(appError("glab", message)).summary,
      reach("GitLab"),
      message,
    );
  }
});

test("connecting and whitespace-separated transport hosts allow both network consumers", () => {
  for (const [kind, message] of [
    ["gh", "error connecting to ghe-401: connection refused"],
    ["glab", "lookup\n    gitlab-429.internal: no such host"],
    ["glab", "lookup\n    gitlab-429: no such host"],
    ["glab", "lookup    gitlab-429: no such host"],
    ["glab", "dial\n  tcp\n    proxy-401:443: connection refused"],
    ["glab", "dial tcp    proxy-401:443: connection refused"],
  ]) {
    const error = appError(kind, message);
    assert.equal(
      presentError(error).summary,
      reach(HOST_BY_KIND[kind]),
      message,
    );
    assert.equal(isTransportError(error), true, message);
  }
});

test("transport host positions cannot supply the masked hint scan's evidence", () => {
  for (const message of [
    "error connecting to proxyconnect",
    "lookup\n    proxyconnect",
    "dial\n  tcp\n    proxyconnect",
  ]) {
    assert.equal(
      isTransportError(appError("command", message)),
      false,
      message,
    );
  }
});

test("real 401 and 429 beside masked undotted and IPv6 hosts still suppress the rewrite", () => {
  for (const message of [
    "lookup gitlab-429: no such host; HTTP 401 unauthorized",
    "dial tcp proxy-401:8080: connect: connection refused; HTTP 429",
    "dial tcp [2001:db8::401]:443: connect: connection refused; HTTP 401",
  ]) {
    assert.equal(
      presentError(appError("glab", message)).summary,
      message,
      message,
    );
  }
});

test("glab Client.Timeout fixture keeps its raw summary", () => {
  const message =
    "net/http: request canceled (Client.Timeout exceeded while awaiting headers)";
  assert.equal(presentError(appError("glab", message)).summary, message);
});

test("transport hint gate recognizes gh DNS/502/proxy, Rust prefix and both Rust suffixes", () => {
  for (const [kind, message] of [
    ["gh", "lookup api.github.com: no such host"],
    ["gh", "HTTP 502: Bad Gateway"],
    ["gh", "proxyconnect tcp: connection refused"],
    ["gh", "Couldn't reach GitHub: HTTP 401 from proxy"],
    ["bitbucket", "Bitbucket request 401: request timed out"],
    ["jira", "Jira request 403: connection failed"],
  ]) {
    assert.equal(isTransportError(appError(kind, message)), true, message);
  }
});

for (const [name, kind, message] of [
  ["bare EOF suffix", "gh", 'Get "https://api.github.com/user": EOF'],
  ["unexpected EOF", "gh", 'Get "https://api.github.com/user": unexpected EOF'],
  [
    "Client.Timeout",
    "gh",
    'Get "https://api.github.com/user": net/http: request canceled (Client.Timeout exceeded while awaiting headers)',
  ],
  ["proxyconnect", "gh", 'Get "https://api.github.com/user": proxyconnect'],
  [
    "bad gateway",
    "bitbucket",
    'Post "https://github.com/login/oauth/token": Bad Gateway',
  ],
  [
    "service unavailable",
    "bitbucket",
    'Post "https://github.com/login/oauth/token": Service Unavailable',
  ],
  [
    "gateway timeout",
    "bitbucket",
    'Post "https://github.com/login/oauth/token": Gateway Timeout',
  ],
  [
    "proxy authentication required",
    "bitbucket",
    'Post "https://github.com/login/oauth/token": Proxy Authentication Required',
  ],
]) {
  test(`transport hint gate recognizes ${name}`, () => {
    assert.equal(isTransportError(appError(kind, message)), true, message);
  });
}

test("transport hint gate leaves EOF prose eligible for scope hints", () => {
  for (const message of [
    "EOF",
    "The parser expected an EOF marker",
    'Get "https://api.github.com/user": EOF while parsing a response',
  ]) {
    assert.equal(isTransportError(appError("gh", message)), false, message);
  }
});

for (const [name, message] of [
  [
    "403 with a proxyconnect URL path",
    "HTTP 403: Resource not accessible by integration (https://github.com/o/proxyconnect)",
  ],
  [
    "403 with a client.timeout.acme.com host",
    "HTTP 403: Resource not accessible by integration on client.timeout.acme.com",
  ],
]) {
  test(`transport hint gate keeps ${name} eligible for scope hints`, () => {
    assert.equal(isTransportError(appError("gh", message)), false, message);
  });
}

test("transport hint gate preserves a real Client.Timeout diagnostic beside a masked URL", () => {
  const message =
    'Get "https://client.timeout.acme.com/repos/o/proxyconnect": net/http: request canceled (Client.Timeout exceeded while awaiting headers)';
  assert.equal(isTransportError(appError("gh", message)), true);
});

test("transport hint gate keeps a gh 403 permissions error eligible for scope hints", () => {
  assert.equal(
    isTransportError(
      appError("gh", "HTTP 403: Resource not accessible by integration"),
    ),
    false,
  );
});

test("empty messages fall through to a non-blank summary", () => {
  assert.equal(
    presentError({ kind: "git", message: "", code: 1, stderr: "" }).summary,
    "Git error",
  );
  assert.equal(presentError(new Error("")).summary, "Unexpected error");
});

// The display-register pass over the Rust `#[error]` leads (src-tauri/src/error.rs).

/** The reset refusal's message as git/ops.rs builds it. */
const RESET_REFUSAL =
  "invalid argument: resetting would overwrite an untracked path (notes.txt) — move or remove it first";

test("the reset refusal summarizes without its Rust lead, sentence-cased", () => {
  const p = presentError(appError("invalidArgument", RESET_REFUSAL));
  assert.equal(
    p.summary,
    "Resetting would overwrite an untracked path (notes.txt) — move or remove it first",
  );
  assert.equal(p.label, "Invalid input");
  assert.equal(p.fullText, RESET_REFUSAL, "Details keeps the raw text");
});

test("app-written invalid-argument prose is capitalized after the lead goes", () => {
  for (const [message, summary] of [
    ["invalid argument: invalid branch name", "Invalid branch name"],
    ["invalid argument: a title is required", "A title is required"],
    [
      "invalid argument: couldn't parse the remote URL",
      "Couldn't parse the remote URL",
    ],
    ["invalid argument: no remote named upstream", "No remote named upstream"],
    // Noun-led producer prose (measured producer spellings).
    [
      "invalid argument: remote does not exist: origin",
      "Remote does not exist: origin",
    ],
    [
      "invalid argument: repository names must start with a letter or digit",
      "Repository names must start with a letter or digit",
    ],
    [
      "invalid argument: due date must be YYYY-MM-DD, got 2026-13-01",
      "Due date must be YYYY-MM-DD, got 2026-13-01",
    ],
    [
      "invalid argument: binary file — resolve this conflict by hand",
      "Binary file — resolve this conflict by hand",
    ],
    ["invalid argument: file is too large", "File is too large"],
    [
      "invalid argument: worktree path must not contain '..'",
      "Worktree path must not contain '..'",
    ],
    [
      "invalid argument: terminal command not found: wt",
      "Terminal command not found: wt",
    ],
  ]) {
    assert.equal(
      presentError(appError("invalidArgument", message)).summary,
      summary,
    );
  }
});

test("an interpolated name leading the detail keeps its case (must-not-match)", () => {
  for (const [message, summary] of [
    [
      "invalid argument: main has no upstream branch to reset to.",
      "main has no upstream branch to reset to.",
    ],
    [
      "invalid argument: main's upstream moved since this was measured",
      "main's upstream moved since this was measured",
    ],
    [
      "invalid argument: deadbee is listed more than once in the rewrite plan",
      "deadbee is listed more than once in the rewrite plan",
    ],
    [
      "invalid argument: file_path does not exist: x",
      "file_path does not exist: x",
    ],
    [
      "invalid argument: write:discussion scope missing",
      "write:discussion scope missing",
    ],
  ]) {
    assert.equal(
      presentError(appError("invalidArgument", message)).summary,
      summary,
    );
  }
});

test("sibling kinds' Rust leads read in the summary's register", () => {
  for (const [kind, message, summary] of [
    [
      "keyring",
      "keychain error: Platform secure storage failure: locked",
      "Platform secure storage failure: locked",
    ],
    [
      "io",
      "io error: The system cannot find the path specified. (os error 3)",
      "The system cannot find the path specified. (os error 3)",
    ],
    [
      "notARepo",
      "not a git repository: C:\\work\\gone",
      "Not a Git repository: C:\\work\\gone",
    ],
    ["gitNotFound", "git executable not found", "Git executable not found"],
  ]) {
    const p = presentError(appError(kind, message));
    assert.equal(p.summary, summary, kind);
    assert.equal(p.fullText, message, `${kind} Details keeps the raw text`);
  }
});

test("a lead outside its kind, mid-message, or respelled is left alone (must-not-match)", () => {
  for (const [kind, message] of [
    // Keyed by kind: another kind quoting the lead is that kind's own text.
    ["command", "invalid argument: resetting would overwrite x"],
    ["gh", "keychain error: Platform secure storage failure"],
    // Start-anchored: app prose quoting a lead mid-line.
    ["invalidArgument", "couldn't read invalid argument: x"],
    // Case-sensitive: only Rust's exact spelling is a lead.
    ["invalidArgument", "Invalid argument: resetting would overwrite x"],
    ["notARepo", "Not a git repository: C:\\x"],
  ]) {
    assert.equal(presentError(appError(kind, message)).summary, message, kind);
  }
  // A plain Error is never an AppError kind.
  assert.equal(
    presentError(new Error("invalid argument: resetting would overwrite x"))
      .summary,
    "invalid argument: resetting would overwrite x",
  );
});

test("inline surfaces' measured invalid-argument refusals read as sentences", () => {
  // forge/jira.rs (create issue) and forge/bitbucket.rs + forge/jira.rs (account
  // setup) raise these as InvalidArgument.
  for (const [message, summary] of [
    ["invalid argument: a summary is required", "A summary is required"],
    [
      "invalid argument: an email and API token are both required",
      "An email and API token are both required",
    ],
  ]) {
    assert.equal(
      presentError(appError("invalidArgument", message)).summary,
      summary,
    );
  }
});

test("a partial-post review failure with a transport tail keeps its disclosure", () => {
  // forge/bitbucket.rs review_submit: the "do NOT resubmit" warning decides the
  // retry, so only the error in parentheses gives way to the network line.
  const message =
    "The review was posted, but the approve step failed: the 3 review comment(s) were already posted successfully — do NOT resubmit them; only re-run the approve action on Bitbucket. (Bitbucket request failed: error sending request: connection failed)";
  const p = presentError(appError("bitbucket", message));
  assert.equal(
    p.summary,
    `The review was posted, but the approve step failed: the 3 review comment(s) were already posted successfully — do NOT resubmit them; only re-run the approve action on Bitbucket. ${reach("Bitbucket")}`,
  );
  assert.equal(p.long, true);
  assert.equal(p.fullText, message);
});

// Each compound review wrap's Rust text (forge/bitbucket.rs, forge/gitlab.rs)
// over a timed-out or plain cause: every wrap past the first post may have posted.
const BB_CAUSE =
  "Bitbucket request failed: error sending request for url (https://api.bitbucket.org/2.0/x): request timed out";
const GL_CAUSE = "GitLab CLI timed out after 150s.";
const LANDED_BB =
  "the 3 review comment(s) were already posted successfully — do NOT resubmit them; ";
const LANDED_GL =
  "the 3 review note(s) were already posted successfully — do NOT resubmit them; ";
// publish_step_error's sentence for a timed-out publish (forge/gitlab.rs).
const GL_PUBLISH_TIMED_OUT = `GitLab didn't answer in time while publishing the review's draft notes, so the review may or may not have been submitted. Check the merge request on GitLab before retrying. (${GL_CAUSE})`;
const POSTED_ROWS = [
  ["bitbucket", "Changes were requested, but posting the comment failed: Bitbucket API error (500): boom"],
  ["bitbucket", "Posted 2 of 5 review comments before the failure; the review was not submitted. Check the pull request on Bitbucket before retrying. (Bitbucket API error (500): boom)"],
  ["bitbucket", `The review was posted, but the approve step failed: ${LANDED_BB}only re-run the approve action on Bitbucket. (Bitbucket API error (500): boom)`],
  ["bitbucket", `Changes were requested, but Bitbucket didn't answer in time on the comment, so it may or may not have been posted. Check the pull request on Bitbucket before posting it again. (${BB_CAUSE})`],
  ["bitbucket", `Bitbucket didn't answer in time on the review summary, so it may or may not have been posted. No review comment and no verdict was sent. Check the pull request on Bitbucket before retrying. (${BB_CAUSE})`],
  ["bitbucket", `Posted 2 of 5 review comments, then Bitbucket didn't answer in time on the next one, so it may or may not have been posted. Nothing after it was sent. Check the pull request on Bitbucket before retrying. (${BB_CAUSE})`],
  ["bitbucket", "Bitbucket didn't answer in time on the request changes step, so it may or may not have gone through: check the pull request on Bitbucket before running the request changes action again."],
  ["glab", "Changes were requested, but posting the comment failed: GitLab API error (500): boom"],
  ["glab", "Saved 2 of 5 review comments as drafts before the failure; the review was not submitted. Check the merge request on GitLab before retrying. (GitLab API error (500): boom)"],
  ["glab", "The review's draft notes couldn't be published, so the review was not submitted. Check the merge request on GitLab before retrying. (GitLab API error (500): boom)"],
  ["glab", GL_PUBLISH_TIMED_OUT],
  ["glab", `The review was posted, but the approve step failed: ${LANDED_GL}only re-run the approve action on GitLab. (GitLab API error (500): boom)`],
  ["glab", `The review was posted, but GitLab didn't answer in time on the approve step, so it may or may not have gone through: ${LANDED_GL}check the merge request on GitLab before running the approve action again. (${GL_CAUSE})`],
  ["glab", "Changes were requested, but GitLab didn't answer in time on the comment, so it may or may not have been posted. Check the merge request on GitLab before posting it again."],
];
const NOTHING_POSTED_ROWS = [
  ["bitbucket", "The review summary couldn't be posted, so the review was not submitted: Bitbucket API error (500): boom"],
  ["glab", "The review summary couldn't be saved as a draft, so the review was not submitted: GitLab API error (500): boom"],
];

test("a review failure may have posted unless it failed before the first post", () => {
  for (const [kind, message] of POSTED_ROWS)
    assert.equal(reviewMayHavePosted(appError(kind, message)), true, message);
  for (const [kind, message] of NOTHING_POSTED_ROWS)
    assert.equal(reviewMayHavePosted(appError(kind, message)), false, message);
  // A landed hedge (kind timeout) may have posted; a bare timeout, a plain
  // refusal, a row's text under another kind and a non-AppError never did.
  const hedge =
    "Bitbucket didn't answer in time, so your change may still have gone through. Check before trying again.";
  assert.equal(reviewMayHavePosted(appError("timeout", `${hedge}\n${BB_CAUSE}`)), true);
  assert.equal(reviewMayHavePosted(appError("timeout", "git operation timed out after 30s")), false);
  assert.equal(reviewMayHavePosted(appError("gh", "HTTP 422: Validation Failed")), false);
  assert.equal(reviewMayHavePosted(appError("gh", POSTED_ROWS[0][1])), false);
  assert.equal(reviewMayHavePosted(new Error(POSTED_ROWS[0][1])), false);
  assert.equal(reviewMayHavePosted(undefined), false);
});

test("GitLab's timed-out publish keeps its own sentence, the CLI line in parentheses", () => {
  const p = presentError(appError("glab", GL_PUBLISH_TIMED_OUT));
  assert.equal(p.summary, GL_PUBLISH_TIMED_OUT);
  assert.ok(!p.summary.includes("Couldn't reach"), p.summary);
  assert.equal(reviewMayHavePosted(appError("glab", GL_PUBLISH_TIMED_OUT)), true);
  // With no CLI line to read back the sentence ends at "retrying.", which only a
  // lead ending `(?: \(|$)` still matches.
  const bare = GL_PUBLISH_TIMED_OUT.slice(0, -` (${GL_CAUSE})`.length);
  assert.ok(bare.endsWith("before retrying."), bare);
  assert.equal(presentError(appError("glab", bare)).summary, bare);
  assert.equal(reviewMayHavePosted(appError("glab", bare)), true);
});

test("a failed summary step may have posted when its own error is an unread reply", () => {
  const lead = "The review summary couldn't be posted, so the review was not submitted: ";
  // created_reply_unreadable's sentence for bb_post_json's "review summary" noun.
  const unread =
    "Bitbucket accepted the request but its reply couldn't be read, so the review summary may already exist. Check before creating it again.";
  assert.equal(reviewMayHavePosted(appError("bitbucket", `${lead}${unread}`)), true);
  assert.equal(
    reviewMayHavePosted(appError("bitbucket", `${lead}Bitbucket API error (403): forbidden`)),
    false,
  );
  // Another host's sentence under this kind is not this forge's unread reply.
  const gitlab = unread.replace("Bitbucket", "GitLab");
  assert.equal(reviewMayHavePosted(appError("bitbucket", `${lead}${gitlab}`)), false);
});

test("GitLab's failed summary draft may have saved when its POST timed out", () => {
  const lead =
    "The review summary couldn't be saved as a draft, so the review was not submitted: ";
  // run_glab_ex's bare timeout, unhedged: the draft may have been saved.
  assert.equal(
    reviewMayHavePosted(appError("glab", `${lead}git operation timed out after 150s`)),
    true,
  );
  assert.equal(
    reviewMayHavePosted(appError("glab", `${lead}GitLab API error (403): forbidden`)),
    false,
  );
  // Only GitLab's row: a Bitbucket summary that timed out before it was sent (a
  // connect timeout) embeds its transport line, never a bare timeout, and posted
  // nothing; a sent one takes its own timed-out row.
  const bbLead = "The review summary couldn't be posted, so the review was not submitted: ";
  for (const e of [BB_CAUSE, "git operation timed out after 30s"])
    assert.equal(reviewMayHavePosted(appError("bitbucket", `${bbLead}${e}`)), false, e);
});

test("a lead with nothing after it falls back to the kind label", () => {
  assert.equal(
    presentError(appError("invalidArgument", "invalid argument: ")).summary,
    "Invalid input",
  );
});

test("a composed presentation of a raw refusal stays raw in Details, under its heading", () => {
  // A lone error with a heading always composes into one headed section.
  const p = composedErrorPresentation(
    "Couldn't move Launch checklist",
    [appError("invalidArgument", RESET_REFUSAL)],
    ["Launch checklist"],
  );
  assert.equal(p.label, "Invalid input");
  assert.equal(p.summary, "Couldn't move Launch checklist");
  assert.equal(p.fullText, `Launch checklist\n${RESET_REFUSAL}`);
  assert.equal(p.long, true);
  // Without a heading, the own presentation keeps only its title swapped in.
  const bare = composedErrorPresentation("Reset failed", [
    appError("invalidArgument", RESET_REFUSAL),
  ]);
  assert.equal(bare.summary, "Reset failed");
  assert.equal(bare.fullText, RESET_REFUSAL);
});

test("a plain-string error summarizes to its first line and keeps the raw text", () => {
  const raw =
    "Provider returned 401: invalid API key for this model endpoint, check the key\n  at request (client.js:1)\n  at retry (client.js:2)";
  const p = presentError(raw);
  assert.equal(p.label, null);
  assert.equal(
    p.summary,
    "Provider returned 401: invalid API key for this model endpoint, check the key",
  );
  assert.equal(p.fullText, raw);
  assert.equal(p.long, true);
});

test("a busy error's summary names what holds the repository", () => {
  // The pinned wire shape (busy_serializes_to_the_pinned_wire_shape, error.rs).
  const sentence =
    "A worktree removal is still running — try again when it finishes.";
  const p = presentError({
    kind: "busy",
    message: sentence,
    holder: "a worktree removal",
  });
  assert.equal(p.label, "Operation in progress");
  assert.equal(p.summary, sentence);
  assert.equal(p.long, false);
});

/** `created_repo_response`'s disclosure (forge/bitbucket.rs), verbatim with
 *  `{url}` filled in, over a transport cause in http.rs's message shape. */
const BB_CREATED_HEADLINE =
  "The repository WAS created at https://bitbucket.org/ws/repo — add it as a remote and push manually, or delete it there and retry.";
const BB_TRANSPORT_LINE =
  "could not read Bitbucket response: error decoding response body: connection failed";
const BB_CREATED_DISCLOSURE = `${BB_CREATED_HEADLINE}\n${BB_TRANSPORT_LINE}`;

test("a Bitbucket app sentence on line one outranks a transport phrase below it", () => {
  const p = presentError(appError("bitbucket", BB_CREATED_DISCLOSURE));
  assert.equal(p.summary, BB_CREATED_HEADLINE);
  assert.equal(p.fullText, BB_CREATED_DISCLOSURE);
  assert.equal(p.long, true);
});

test("isTransportError reads a Bitbucket disclosure by its headline", () => {
  assert.equal(
    isTransportError(appError("bitbucket", BB_CREATED_DISCLOSURE)),
    false,
  );
  assert.equal(
    isTransportError(appError("bitbucket", BB_TRANSPORT_LINE)),
    true,
  );
});

test("a bare Bitbucket transport failure still reads as unreachable", () => {
  assert.equal(
    presentError(appError("bitbucket", BB_TRANSPORT_LINE)).summary,
    reach("Bitbucket"),
  );
});

/** `attached_run_failure`'s New pull request line (github/pr.rs), over gh's
 *  stderr with a transport phrase. */
const PR_PUSHED_HEADLINE =
  "The branch was pushed, but the pull request wasn't created because image-1.png didn't upload. Try again.";
const GH_UPLOAD_TRANSPORT =
  'failed to upload image-1.png: Post "https://uploads.github.com/": dial tcp 140.82.112.6:443: i/o timeout';

test("New pull request's branch-pushed headline outranks gh's transport tail", () => {
  assert.ok(PR_PUSHED_HEADLINE.startsWith(BRANCH_PUSHED_DISCLOSURE));
  const message = `${PR_PUSHED_HEADLINE}\n${GH_UPLOAD_TRANSPORT}`;
  const p = presentError(appError("gh", message));
  assert.equal(p.summary, PR_PUSHED_HEADLINE);
  assert.equal(p.fullText, message);
  // The rule is gh's alone: the same headline under another forge kind is not claimed.
  assert.equal(
    presentError(appError("glab", message)).summary,
    reach("GitLab"),
  );
  // Bitbucket's create wrapper says the branch was pushed in its own words, which
  // the constant does not claim.
  assert.ok(
    !"The branch was pushed, but creating the pull request failed: x".startsWith(
      BRANCH_PUSHED_DISCLOSURE,
    ),
  );
});

/** `gh_publish_push_error` (github/pr.rs) line one, with `{name}` filled in;
 *  the original error's Display follows it on the next line. */
const GH_CREATED_HEADLINE =
  "The GitHub repository alice/demo WAS created and origin points at it — retry the push.";
const NO_HOST =
  "fatal: unable to access 'https://github.com/alice/demo.git/': Could not resolve host: github.com";
const NO_USERNAME =
  "fatal: could not read Username for 'https://github.com': terminal prompts disabled";
const CREDENTIAL_SUMMARY =
  "No credentials are stored for this remote, and GitDesktop never lets Git prompt for them. Add them to your Git credential helper, then try again.";
/** A rejection reason the push-rejection family maps, so it would otherwise
 *  win the summary. */
const STALE_REJECTION = [
  "To https://github.com/alice/demo.git",
  " ! [rejected]        main -> main (stale info)",
  "error: failed to push some refs to 'https://github.com/alice/demo.git'",
].join("\n");
const PUBLISH_PUSH_TAILS = {
  "an unresolvable host": NO_HOST,
  "no stored credentials": NO_USERNAME,
  "a rejected push": STALE_REJECTION,
  // error.rs busy_message and the Timeout Display.
  "a busy repository": "Fetch is still running — try again when it finishes.",
  "a timeout": "git operation timed out after 600s",
};

test("a publish whose push failed after the create headlines the created repository", () => {
  for (const [name, tail] of Object.entries(PUBLISH_PUSH_TAILS)) {
    const message = `${GH_CREATED_HEADLINE}\n${tail}`;
    const p = presentError(appError("gh", message));
    assert.equal(p.summary, GH_CREATED_HEADLINE, name);
    // The original error stays reachable through Details.
    assert.equal(p.fullText, message, name);
    assert.ok(p.fullText.includes(tail), name);
    assert.equal(p.long, true, name);
  }
});

// A plain retry fails again on a secret, so the advice to remove it leads; the
// created sentence stays in Details. Only GitHub prints this block, so the
// GitLab and Bitbucket publishes can't carry it.
test("push protection outranks the created headline", () => {
  const block = [
    "remote: error: GH013: Repository rule violations found for refs/heads/main.        ",
    "remote: ",
    "remote: - GITHUB PUSH PROTECTION        ",
    "remote:     Resolve the following violations before pushing again        ",
    "remote: ",
    "remote:     - Push cannot contain secrets        ",
    "remote: ",
    "To https://github.com/alice/demo.git",
    " ! [remote rejected] main -> main (push declined due to repository rule violations)",
    "error: failed to push some refs to 'https://github.com/alice/demo.git'",
  ].join("\n");
  const message = `${GH_CREATED_HEADLINE}\n${block}`;
  const p = presentError(appError("gh", message));
  assert.match(
    p.summary,
    /^GitHub blocked this push because it detected a likely secret/,
  );
  assert.ok(p.fullText.includes(GH_CREATED_HEADLINE));
  assert.equal(p.long, true);
});

test("the GitLab and Bitbucket created-repository headlines, and every provider's refusal headline, lead the same way", () => {
  for (const [kind, headline] of [
    [
      "glab",
      "Publishing didn't finish, but the project WAS created at alice/demo on GitLab — add it as a remote and push manually, or delete it there and retry.",
    ],
    [
      "bitbucket",
      "The repository WAS created at https://bitbucket.org/ws/repo and origin points at it — retry the push.",
    ],
  ]) {
    const p = presentError(appError(kind, `${headline}\n${NO_USERNAME}`));
    assert.equal(p.summary, headline, kind);
  }
  const refusal = `"feat/x" is marked Keep local, so GitDesktop won't push or publish it. Turn off Keep local in the branch menu to push it.`;
  for (const [kind, lead] of [
    [
      "glab",
      "Publishing didn't finish, but the project WAS created at me/demo on GitLab and added as the origin remote.",
    ],
    [
      "gh",
      "Publishing didn't finish, but the GitHub repository alice/demo WAS created and origin points at it.",
    ],
    [
      "bitbucket",
      "Publishing didn't finish, but the repository WAS created at https://bitbucket.org/acme/demo and origin points at it.",
    ],
  ]) {
    const p = presentError(appError(kind, `${lead}\n${refusal}`));
    assert.equal(p.summary, lead, kind);
  }
});

test("a gh network or credential failure without the created headline keeps its summary", () => {
  assert.equal(presentError(appError("gh", NO_HOST)).summary, reach("GitHub"));
  assert.equal(
    presentError(appError("gh", NO_USERNAME)).summary,
    CREDENTIAL_SUMMARY,
  );
  // The marker counts on line one only, and only for the publishing kinds.
  assert.equal(
    presentError(appError("gh", `${NO_USERNAME}\n${GH_CREATED_HEADLINE}`))
      .summary,
    CREDENTIAL_SUMMARY,
  );
  assert.equal(
    presentError(gitError(`${GH_CREATED_HEADLINE}\n${NO_USERNAME}`)).summary,
    CREDENTIAL_SUMMARY,
  );
});

// Measured: `gh pr checkout --worktree` onto a branch another worktree holds.
const WORKTREE_IN_USE = [
  "Preparing worktree (checking out 'tw-resolve-head')",
  "fatal: 'tw-resolve-head' is already used by worktree at 'C:/wt/other'",
].join("\n");

test("git's Preparing worktree progress line never headlines the failure", () => {
  for (const err of [
    appError("gh", WORKTREE_IN_USE),
    gitError(WORKTREE_IN_USE),
    gitError(WORKTREE_IN_USE.replaceAll("\n", "\r\n")),
  ]) {
    const p = presentError(err);
    assert.equal(
      p.summary,
      "'tw-resolve-head' is already used by worktree at 'C:/wt/other'",
    );
    // Details keep the whole report, progress line included.
    assert.match(p.fullText, /^Preparing worktree \(checking out/);
    assert.match(p.fullText, /already used by worktree/);
    assert.equal(p.long, true);
  }
});

test("a git status report headlines its closing line", () => {
  const CLEAN = "nothing to commit, working tree clean";
  const UNTRACKED =
    'nothing added to commit but untracked files present (use "git add" to track)';
  const UNSTAGED =
    'no changes added to commit (use "git add" and/or "git commit -a")';
  // Measured on git 2.51.1: `git revert` of a change already undone, and `git commit`
  // with nothing staged.
  for (const [name, closing, ...above] of [
    ["clean", CLEAN, "On branch main", ""],
    ["detached at", CLEAN, "HEAD detached at 1a2b3c4"],
    ["detached from", CLEAN, "HEAD detached from refs/heads/main"],
    [
      "ahead",
      CLEAN,
      "On branch main",
      "Your branch is ahead of 'origin/main' by 1 commit.",
      '  (use "git push" to publish your local commits)',
      "",
    ],
    [
      "aheadBehind off",
      CLEAN,
      "On branch main",
      "Your branch and 'origin/main' refer to different commits.",
      '  (use "git status --ahead-behind" for details)',
      "",
    ],
    [
      "untracked files",
      UNTRACKED,
      "On branch main",
      "",
      "Untracked files:",
      '  (use "git add <file>..." to include in what will be committed)',
      "\tnothing to commit.txt",
      "",
    ],
    [
      "unstaged changes",
      UNSTAGED,
      "On branch main",
      "",
      "Changes not staged for commit:",
      '  (use "git add <file>..." to update what will be committed)',
      "\tmodified:   z",
      "",
    ],
    [
      "hints off",
      "no changes added to commit",
      "On branch main",
      "Changes not staged for commit:",
      "\tmodified:   z",
      "",
    ],
  ])
    for (const eol of ["\n", "\r\n"]) {
      const p = presentError(gitError([...above, closing].join(eol)));
      assert.equal(p.summary, closing, name);
      assert.ok(p.fullText.startsWith(above[0]), name);
    }
});

test("a git status report without its closing line, or below other text, changes nothing", () => {
  const STAGED =
    "On branch main\n\nChanges to be committed:\n\tnew file:   q\n";
  const CLEAN = "On branch main\nnothing to commit, working tree clean";
  for (const [message, summary] of [
    ["On branch main", "On branch main"],
    ["HEAD detached at 1a2b3c4", "HEAD detached at 1a2b3c4"],
    [STAGED, "On branch main"],
    [`hint: a hint\n${STAGED}`, "On branch main"],
    // A hook's own words lead, above the report git or the hook prints.
    [`lint failed: z.ts\n${CLEAN}`, "lint failed: z.ts"],
    [`hook says no\n${STAGED}`, "hook says no"],
    // The same words opening a longer sentence are the reason.
    [
      "On branch main the hook refused this commit.\nnothing to commit",
      "On branch main the hook refused this commit.",
    ],
  ])
    assert.equal(presentError(gitError(message)).summary, summary, message);
});

test("a one-line failure and a lone progress line keep their headline", () => {
  assert.equal(
    presentError(gitError("fatal: not a git repository")).summary,
    "not a git repository",
  );
  assert.equal(
    presentError(appError("gh", "pull request not found")).summary,
    "pull request not found",
  );
  // gh_pr_checkout_worktree's rewrite of gh's non-empty-folder refusal.
  const notEmpty = presentError(
    appError(
      "gh",
      "C:/wt/pr-7 isn't empty — pick a new or empty folder.\n\n--worktree path must be empty: C:\\wt\\pr-7",
    ),
  );
  assert.equal(
    notEmpty.summary,
    "C:/wt/pr-7 isn't empty — pick a new or empty folder.",
  );
  assert.match(notEmpty.fullText, /--worktree path must be empty/);
  // With nothing else to say, the progress line is still better than a blank.
  assert.equal(
    presentError(gitError("Preparing worktree (new branch 'x')")).summary,
    "Preparing worktree (new branch 'x')",
  );
});

// The push refusals Rust types: each wire payload, exactly as serialized, takes
// the kind label "Push blocked" (shown in Details) with its message as the summary.
test("the Keep local, mirror, local-upstream and agent-session push refusals label as Push blocked", () => {
  const payloads = [
    `{"kind":"branchKeptLocal","message":"\\"feat/x\\" is marked Keep local, so GitDesktop won't push or publish it. Turn off Keep local in the branch menu to push it.","branch":"feat/x"}`,
    `{"kind":"pushRemoteIsMirror","message":"\\"origin\\" is a mirror remote, so GitDesktop won't push to it. Push from a terminal instead.","remote":"origin"}`,
    '{"kind":"pushUpstreamIsLocal","message":"Push blocked — feat tracks a local branch (main), not a remote.","branch":"feat","upstream":"main"}',
    `{"kind":"branchIsAgentSession","message":"\\"gd/session/x\\" is in gd/session/, which is reserved for agent sessions, so GitDesktop won't push or publish it.","branch":"gd/session/x"}`,
    `{"kind":"pushDestinationIsAgentSession","message":"\\"topic\\" would push to origin/gd/session/x, which is in gd/session/ — reserved for agent sessions, so GitDesktop won't push to it.","branch":"topic","remote":"origin","dest":"gd/session/x"}`,
    `{"kind":"pushRemoteUnusable","message":"\\"feat\\" is set to push to \\"nope\\" (branch.feat.pushRemote), which GitDesktop can't use as a push remote, so nothing was pushed. Set branch.feat.pushRemote to the name of one of this repository's remotes, or unset it.","branch":"feat","key":"branch.feat.pushRemote","value":"nope"}`,
    `{"kind":"pushRemoteUnusable","message":"remote.pushDefault is set but empty, so \\"feat\\" has no push destination and nothing was pushed. Unset remote.pushDefault, or set it to the name of one of this repository's remotes.","branch":"feat","key":"remote.pushDefault","value":""}`,
    `{"kind":"pushDestinationExists","message":"fork already has a branch named feat, and it points at a different commit, so feat wasn't pushed.","branch":"feat","remote":"fork","dest":"feat"}`,
    '{"kind":"pushHeadMoved","message":"HEAD is no longer on feat, so nothing was pushed.","expected":"feat"}',
    '{"kind":"pushHeadMoved","message":"HEAD is no longer detached, so nothing was pushed.","expected":"HEAD"}',
    '{"kind":"pushTipMoved","message":"feat changed after you confirmed, so nothing was pushed. Review it and push again.","branch":"feat"}',
    `{"kind":"pushForceMultiRef","message":"push.default is \\"matching\\" in this repository, so a force push could also rewrite other matching branches. Nothing was pushed. Force-push feat from a terminal, naming the branch.","branch":"feat","remote":"origin","cause":"matching"}`,
    '{"kind":"pushForceMultiRef","message":"origin has push refspecs of its own, so a force push could rewrite other branches too. Nothing was pushed. Force-push feat from a terminal, naming the branch.","branch":"feat","remote":"origin","cause":"refspecs"}',
  ];
  for (const wire of payloads) {
    const e = JSON.parse(wire);
    const p = presentError(e);
    assert.equal(p.label, "Push blocked", e.kind);
    assert.equal(p.summary, e.message, e.kind);
  }
});

/** github/pr.rs (`edit_body_dropped_text`): an edit whose description upload
 *  failed after the title and base were saved; gh's transport stderr follows it. */
const BODY_DROPPED =
  "The description wasn't saved because image-1.png didn't upload. Your other changes were saved. Save again to retry.";
const DIAL_TAIL =
  'Post "https://uploads.github.com/": dial tcp 140.82.112.6:443: i/o timeout';

test("an edit that saved its other changes headlines that, over a network tail", () => {
  for (const kind of ["gh"]) {
    const message = `${BODY_DROPPED}\n${DIAL_TAIL}`;
    const p = presentError(appError(kind, message));
    assert.equal(p.summary, BODY_DROPPED, kind);
    assert.equal(p.fullText, message, kind);
    assert.equal(p.long, true, kind);
    assert.equal(otherChangesSaved(appError(kind, message)), true, kind);
  }
});

test("only line one of a gh error carries the saved-changes marker", () => {
  const later = `${DIAL_TAIL}\n${BODY_DROPPED}`;
  assert.equal(presentError(appError("gh", later)).summary, reach("GitHub"));
  assert.equal(otherChangesSaved(appError("gh", later)), false);
  assert.equal(otherChangesSaved(appError("git", BODY_DROPPED)), false);
  assert.equal(otherChangesSaved(new Error(BODY_DROPPED)), false);
  assert.equal(otherChangesSaved(BODY_DROPPED), false);
});

test("a gh line one carrying the marker without the producer's lead is no saved disclosure", () => {
  const midLine =
    "HTTP 422: Validation failed. Your other changes were saved. Save again to retry.";
  assert.equal(otherChangesSaved(appError("gh", midLine)), false);
  assert.equal(
    otherChangesSaved(appError("gh", `${midLine}\n${DIAL_TAIL}`)),
    false,
  );
  const leadOnly =
    "The description wasn't saved because image-1.png didn't upload.";
  assert.equal(otherChangesSaved(appError("gh", leadOnly)), false);
});

test("a GitLab edit that saved nothing keeps the network rewrite", () => {
  const message = `Nothing was saved. GitLab didn't accept image-1.png.\n${DIAL_TAIL}`;
  assert.equal(
    presentError(appError("glab", message)).summary,
    reach("GitLab"),
  );
  assert.equal(otherChangesSaved(appError("glab", message)), false);
  // No GitLab route emits the saved-changes marker, so line one carrying it
  // is not headlined either.
  const marked = `${BODY_DROPPED}\n${DIAL_TAIL}`;
  assert.equal(presentError(appError("glab", marked)).summary, reach("GitLab"));
  assert.equal(otherChangesSaved(appError("glab", marked)), false);
});

for (const verb of ["created", "posted"]) {
  const headline = `Nothing was ${verb} because image-1.png didn't upload. Try again.`;
  const message = `${headline}\n${DIAL_TAIL}`;

  test(`a gh "Nothing was ${verb} because" line one outranks the network rewrite`, () => {
    // The tail alone is a transport failure the summary rewrites.
    assert.equal(
      presentError(appError("gh", `gh: upload failed\n${DIAL_TAIL}`)).summary,
      reach("GitHub"),
    );
    const p = presentError(appError("gh", message));
    assert.equal(p.summary, headline);
    assert.equal(p.long, true);
    assert.equal(p.fullText, message);
    assert.ok(p.fullText.includes(DIAL_TAIL));
  });

  test(`the "Nothing was ${verb} because" rule reads line one alone`, () => {
    const message = `gh: upload failed\n${headline}\n${DIAL_TAIL}`;
    assert.equal(
      presentError(appError("gh", message)).summary,
      reach("GitHub"),
    );
  });

  test(`the "Nothing was ${verb} because" rule reads the gh kind alone`, () => {
    // git is no network kind: its summary is line one by the plain fall-through.
    assert.equal(presentError(appError("git", message)).summary, headline);
    assert.equal(
      presentError(appError("glab", message)).summary,
      reach("GitLab"),
    );
  });
}

// The merge state guard's read-failure refusals (github/pr.rs, forge/gitlab.rs,
// forge/bitbucket.rs) lead with a sentence the summary must keep, a transport cause
// included: read from the Rust consts, so a one-sided copy change fails here.
const { readFileSync: readMergeGuardSource } = await import("node:fs");
const MERGE_GUARD_SOURCES = {
  gh: new URL("../src-tauri/src/github/pr.rs", import.meta.url),
  glab: new URL("../src-tauri/src/forge/gitlab.rs", import.meta.url),
  bitbucket: new URL("../src-tauri/src/forge/bitbucket.rs", import.meta.url),
};

/** One single-line Rust string const; fails closed, naming why it can't be read. */
function mergeGuardConst(kind, name) {
  const source = readMergeGuardSource(MERGE_GUARD_SOURCES[kind], "utf8");
  const head = `const ${name}: &str =`;
  const at = source.indexOf(head);
  assert.ok(at >= 0, `${name}: missing const in the ${kind} source`);
  const literal = new RegExp(`const ${name}: &str =\\s*"([^"\\\\]*)";`).exec(
    source,
  );
  if (!literal) {
    const rest = source.slice(at + head.length, source.indexOf(";", at));
    assert.fail(
      rest.includes("\\")
        ? `${name}: the literal holds a \\ (a continuation or escape)`
        : `${name}: not one plain string literal`,
    );
  }
  return literal[1];
}

const MERGE_GUARD_CASES = [
  {
    kind: "gh",
    name: "GH_UNREACHABLE_LEAD",
    causes: [
      "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com",
      'Get "https://api.github.com/": dial tcp 140.82.112.6:443: connect: connection refused',
      'Get "https://api.github.com/repos/o/r/pulls/401": dial tcp 140.82.112.6:443: connect: connection refused',
    ],
  },
  {
    kind: "gh",
    name: "GH_UNCONFIRMED_LEAD",
    causes: [
      "gh: Not Found (HTTP 404)",
      "HTTP 401: Bad credentials (https://api.github.com/repos/o/r/pulls/7)",
    ],
  },
  {
    kind: "glab",
    name: "GL_UNREACHABLE_LEAD",
    causes: [
      'Get "https://gitlab.com/api/v4/projects/1/merge_requests/1": dial tcp 140.82.112.6:443: i/o timeout',
    ],
  },
  {
    kind: "glab",
    name: "GL_UNCONFIRMED_LEAD",
    causes: ["glab: 404 Not Found (HTTP 404)"],
  },
  {
    kind: "bitbucket",
    name: "BB_UNREACHABLE_LEAD",
    causes: [
      "Bitbucket request failed: error sending request for url (https://api.bitbucket.org/2.0/repositories/w/r/pullrequests/1?fields=state): connection failed",
      "Bitbucket request failed: error sending request for url (https://api.bitbucket.org/2.0/repositories/w/r/pullrequests/1?fields=state): request timed out",
    ],
  },
  {
    kind: "bitbucket",
    name: "BB_UNCONFIRMED_LEAD",
    causes: [
      "HTTP 404",
      "Bitbucket rejected the request (401) — your API token may be expired or revoked. Reconnect it in Settings → Accounts.",
    ],
  },
];

for (const { kind, name, causes } of MERGE_GUARD_CASES) {
  for (const cause of causes) {
    test(`a merge state guard ${name} refusal keeps its sentence as the summary: ${cause.split("\n")[0]}`, () => {
      const lead = mergeGuardConst(kind, name);
      assert.ok(lead.startsWith("Couldn't "), lead);
      const message = `${lead}\n${cause}`;
      const p = presentError(appError(kind, message));
      assert.equal(p.summary, lead);
      assert.equal(p.fullText, message);
    });
  }
}

// No shared history. The payloads are the wire strings error.rs pins, verbatim:
// this suite pins the TS side of the boundary, and Rust's wire tests the other.
const noShared = await import("@/lib/error-summary");
const wire = (s) => JSON.parse(s);
const UNRELATED_ORIGIN = wire(
  String.raw`{"kind":"unrelatedHistories","message":"main and origin/main share no history\nfatal: refusing to merge unrelated histories","branch":"main","other":"origin/main","remote":"origin","shallow":false,"stderr":"fatal: refusing to merge unrelated histories"}`,
);
const UNRELATED_SHALLOW_LOCAL = wire(
  String.raw`{"kind":"unrelatedHistories","message":"feature and alien share no history\nfatal: refusing to merge unrelated histories","branch":"feature","other":"alien","remote":null,"shallow":true,"stderr":"fatal: refusing to merge unrelated histories"}`,
);
const REPLAY_12 = wire(
  String.raw`{"kind":"pullRebaseWouldReplay","message":"Pulling with rebase would replay 12 local commits onto origin/main, which shares no history with main.","branch":"main","upstream":"origin/main","remoteUrl":"https://github.com/acme/app.git","branchTip":"1111111111111111111111111111111111111111","newTip":"3333333333333333333333333333333333333333","count":12,"shallow":false}`,
);
const JOIN =
  "To join two histories on purpose, merge in a terminal with --allow-unrelated-histories.";
const ORIGIN_HINT = `Wrong repository? Use Repository → Change remote URL… ${JOIN}`;
const SHALLOW =
  "This is a shallow clone, which can hide shared history. Run git fetch --unshallow in a terminal, then try again.";
const GIT_LINE = "fatal: refusing to merge unrelated histories";

test("a no-shared-history refusal names both sides with the origin next step", () => {
  const p = noShared.presentError(UNRELATED_ORIGIN);
  assert.equal(p.summary, "main and origin/main share no history");
  assert.equal(p.label, "No shared history");
  assert.equal(p.long, true);
  assert.equal(p.hint, ORIGIN_HINT);
  assert.equal(p.fullText, `${ORIGIN_HINT}\n\n${GIT_LINE}`);
});

test("another remote's next step names it and points at git remote -v", () => {
  const p = noShared.presentError({ ...UNRELATED_ORIGIN, remote: "team/eu" });
  assert.equal(
    p.hint,
    `Wrong repository? Check team/eu's URL with git remote -v. ${JOIN}`,
  );
  assert.ok(p.fullText.endsWith(GIT_LINE));
});

test("a local branch, or a payload with no remote key, gets the join alone", () => {
  assert.equal(
    noShared.presentError({ ...UNRELATED_ORIGIN, remote: null }).hint,
    JOIN,
  );
  const { remote: _dropped, ...noRemoteKey } = UNRELATED_ORIGIN;
  assert.equal(noShared.presentError(noRemoteKey).hint, JOIN);
});

test("a shallow clone's next step wins whatever remote holds", () => {
  const local = noShared.presentError(UNRELATED_SHALLOW_LOCAL);
  assert.equal(local.summary, "feature and alien share no history");
  assert.equal(local.hint, SHALLOW);
  assert.ok(local.fullText.endsWith(GIT_LINE));
  for (const remote of ["origin", "team/eu"]) {
    assert.equal(
      noShared.presentError({ ...UNRELATED_SHALLOW_LOCAL, remote }).hint,
      SHALLOW,
    );
  }
});

test("a no-shared-history payload without names falls back to its message", () => {
  const p = noShared.presentError({ ...UNRELATED_ORIGIN, branch: 7 });
  assert.equal(p.summary, "main and origin/main share no history");
  assert.equal(p.hint, ORIGIN_HINT);
});

test("the replay refusal presents Rust's sentence under Pull blocked", () => {
  const p = noShared.presentError(REPLAY_12);
  assert.equal(p.summary, REPLAY_12.message);
  assert.equal(p.fullText, REPLAY_12.message);
  assert.equal(p.label, "Pull blocked");
  assert.equal(p.long, false);
  assert.equal(p.hint, undefined);
});

test("isPullWouldReplay accepts the pinned payloads", () => {
  const one = wire(
    String.raw`{"kind":"pullRebaseWouldReplay","message":"Pulling with rebase would replay 1 local commit onto origin/main, which shares no history with main.","branch":"main","upstream":"origin/main","remoteUrl":"https://github.com/acme/app.git","branchTip":"1111111111111111111111111111111111111111","newTip":"3333333333333333333333333333333333333333","count":1,"shallow":false}`,
  );
  const noUrl = wire(
    String.raw`{"kind":"pullRebaseWouldReplay","message":"Pulling with rebase would replay 12 local commits onto origin/main, which shares no history with main.","branch":"main","upstream":"origin/main","remoteUrl":null,"branchTip":"1111111111111111111111111111111111111111","newTip":"3333333333333333333333333333333333333333","count":12,"shallow":true}`,
  );
  assert.equal(noShared.isPullWouldReplay(one), true);
  assert.equal(noShared.isPullWouldReplay(REPLAY_12), true);
  assert.equal(noShared.isPullWouldReplay(noUrl), true);
});

test("isPullWouldReplay rejects what the confirm can't act on", () => {
  const { newTip: _gone, ...noNewTip } = REPLAY_12;
  const { shallow: _unread, ...noShallow } = REPLAY_12;
  for (const bad of [
    { ...REPLAY_12, kind: "pullRebaseWouldDrop" },
    { ...REPLAY_12, count: 0 },
    { ...REPLAY_12, count: "12" },
    { ...REPLAY_12, count: 1.5 },
    { ...REPLAY_12, remoteUrl: 3 },
    { ...REPLAY_12, shallow: "false" },
    noNewTip,
    noShallow,
    null,
  ]) {
    assert.equal(noShared.isPullWouldReplay(bad), false);
  }
});

test("the replay label has one spelling per count", () => {
  assert.equal(noShared.replayCommitsLabel(1), "Replay 1 commit");
  assert.equal(noShared.replayCommitsLabel(12), "Replay 12 commits");
});

test("the shallow constant is the sentence the shallow hint shows", () => {
  assert.equal(noShared.SHALLOW_HISTORY_HINT, SHALLOW);
  assert.equal(
    noShared.presentError(UNRELATED_SHALLOW_LOCAL).hint,
    noShared.SHALLOW_HISTORY_HINT,
  );
});

test("OpenSSH's post-quantum notice never hides the refusal after it", () => {
  // OpenSSH 10.2's own lines against a server with no post-quantum exchange.
  const notice = [
    "Warning: Permanently added 'ssh.dev.azure.com' (RSA) to the list of known hosts.",
    "** WARNING: connection is not using a post-quantum key exchange algorithm.",
    '** This session may be vulnerable to "store now, decrypt later" attacks.',
    "** The server may need to be upgraded. See https://openssh.com/pq.html",
  ];
  const denied = (methods) =>
    `git@ssh.dev.azure.com: Permission denied (${methods}).`;
  for (const [refusal, summary] of [
    // The measured refusal names `publickey`, which has a sentence of its own.
    [
      denied("password,publickey"),
      "The remote refused the SSH connection because no key it accepts was offered. Add or load an SSH key with access to this remote, then try again.",
    ],
    [denied("password"), denied("password")],
    ["ERROR: Repository not found.", "Repository not found."],
  ])
    for (const eol of ["\n", "\r\n"]) {
      const text = [...notice, refusal, ""].join(eol);
      const p = presentError(gitError(text));
      assert.equal(p.summary, summary);
      assert.ok(p.fullText.includes(notice[1]), "Details keeps the notice");
    }
});

test("a clone's filter progress never hides the download that failed", () => {
  // git 2.51 with git-lfs: the meter's CR joins git-lfs's first line to it.
  const reason =
    "Error downloading object: model.bin (4cbbd9b): Smudge error: Error downloading model.bin";
  const tail = [
    "",
    "error: external filter 'git-lfs filter-process' failed",
    "fatal: model.bin: smudge filter lfs failed",
  ];
  for (const progress of [
    ["Filtering content: 100% (1/1)\rDownloading model.bin (200 KB)"],
    ["Downloading a (1).bin (1.2 GB)", "Downloading b (12 B)"],
    [
      "Filtering content:  50% (1/2)\rFiltering content: 100% (2/2), 1.20 MiB | 3.00 MiB/s\rFiltering content: 100% (2/2), 200 bytes | 1024 bytes/s, done.",
    ],
  ]) {
    const text = ["Cloning into 'out'...", ...progress, reason, ...tail];
    const p = presentError(gitError(text.join("\n")));
    assert.equal(p.summary, reason);
    assert.ok(p.fullText.includes(progress[0]), "Details keeps the progress");
  }
  // Without the whole shape, the line is the reason.
  for (const line of [
    "Downloading model.bin failed: disk full",
    "Downloading model.bin (200 KB) failed",
    "Downloading model.bin",
    "Downloading model.bin (4cbbd9b)",
    "Not Downloading model.bin (200 KB)",
    "Filtering content: 100% (1/1) stopped",
    "Filtering content failed",
  ])
    assert.equal(presentError(gitError(`${line}\nfatal: later`)).summary, line);
  // A segment that isn't progress keeps the whole line.
  assert.equal(
    presentError(
      gitError("Filtering content: 50% (1/2)\rdisk full\nfatal: later"),
    ).summary,
    "Filtering content: 50% (1/2) disk full",
  );
});

test("a failed clone gives git's reason, not the line naming its target", () => {
  const url = "https://github.com/owner/nope.git/";
  for (const [lines, summary] of [
    [
      [
        "Cloning into 'nope'...",
        "remote: Repository not found.",
        `fatal: repository '${url}' not found`,
      ],
      "remote: Repository not found.",
    ],
    [
      [
        "Cloning into 'nope2'...",
        "fatal: 'C:/no/such/place' does not appear to be a git repository",
        "fatal: Could not read from remote repository.",
      ],
      "'C:/no/such/place' does not appear to be a git repository",
    ],
    [
      ["Cloning into bare repository '/tmp/it's here'...", "fatal: no space"],
      "no space",
    ],
    [
      [
        "Cloning into 'out1'...",
        "Submodule 'lib' (file://C:/src/sub) registered for path 'lib'",
        "Cloning into 'C:/work/out1/lib'...",
        "fatal: 'C:/src/sub' does not appear to be a git repository",
        "Failed to clone 'lib'. Retry scheduled",
        "Failed to clone 'lib' a second time, aborting",
      ],
      "'C:/src/sub' does not appear to be a git repository",
    ],
    [
      [
        "Cloning into 'out2'...",
        "done.",
        "error: unable to read sha1 file of a (c1b0730e)",
        "fatal: unable to checkout working tree",
        "warning: Clone succeeded, but checkout failed.",
      ],
      "unable to read sha1 file of a (c1b0730e)",
    ],
    [
      [
        "Cloning into 'nope'...",
        "Warning: Permanently added 'github.com' (ED25519) to the list of known hosts.",
        "ERROR: Repository not found.",
        "fatal: Could not read from remote repository.",
      ],
      "Repository not found.",
    ],
    // Another program's `** ` line can be the reason, even one that extends or
    // quotes the notice.
    [
      ["** The server is closed for maintenance.", "fatal: later"],
      "** The server is closed for maintenance.",
    ],
    [
      [
        "** WARNING: connection is not using a post-quantum key exchange algorithm. Refused.",
        "fatal: later",
      ],
      "** WARNING: connection is not using a post-quantum key exchange algorithm. Refused.",
    ],
    [
      [
        "proxy: ** The server may need to be upgraded. See https://openssh.com/pq.html",
        "fatal: later",
      ],
      "proxy: ** The server may need to be upgraded. See https://openssh.com/pq.html",
    ],
    // One line is all there is to say.
    [["done."], "done."],
    [
      ["fatal: could not create work tree dir 'x'"],
      "could not create work tree dir 'x'",
    ],
    [["Cloning into 'nope'..."], "Cloning into 'nope'..."],
    // Prose that mentions the announcement is the reason itself.
    [
      ["fatal: stopped while Cloning into 'nope'...", "fatal: later"],
      "stopped while Cloning into 'nope'...",
    ],
    [
      ["Cloning into 'nope'... failed: disk full", "fatal: later"],
      "Cloning into 'nope'... failed: disk full",
    ],
    [
      [
        "Submodule 'lib' (C:/sub) registered for path 'lib' is missing",
        "fatal: later",
      ],
      "Submodule 'lib' (C:/sub) registered for path 'lib' is missing",
    ],
    [["Nothing was done.", "fatal: later"], "Nothing was done."],
    [
      [
        "Warning: Permanently added 'h' to the list of known hosts. Host key changed",
        "fatal: later",
      ],
      "Warning: Permanently added 'h' to the list of known hosts. Host key changed",
    ],
  ])
    for (const eol of ["\n", "\r\n"]) {
      const text = lines.join(eol);
      const p = presentError(gitError(text));
      assert.equal(p.summary, summary);
      assert.equal(p.fullText, text, "Details keeps every line");
    }
});

// ------------------------------------------------- a commit with no author

/** Measured with nothing configured, git 2.51.1 (a merge says Committer). */
const NO_IDENTITY = `Author identity unknown

*** Please tell me who you are.

Run

  git config --global user.email "you@example.com"
  git config --global user.name "Your Name"

to set your account's default identity.
Omit --global to set the identity only in this repository.

fatal: unable to auto-detect email address (got 'me@host.(none)')`;
const IDENTITY_SUMMARY = "Git doesn't have your name and email yet";

test("a commit git can't name an author for leads to Settings", () => {
  for (const text of [
    NO_IDENTITY,
    NO_IDENTITY.replace("Author", "Committer"),
    NO_IDENTITY.replaceAll("\n", "\r\n"),
    // The "tell me" line decides, whatever git's fatal line adds.
    NO_IDENTITY.replace(
      /fatal: .*$/,
      "fatal: empty ident name (for <me@host>) not allowed",
    ),
  ]) {
    const error = gitError(text);
    assert.equal(isIdentityUnknown(error), true, text);
    assert.deepEqual(presentError(error), {
      label: "Git error",
      summary: IDENTITY_SUMMARY,
      hint: "Add them in Settings.",
      fix: "git-identity",
      fullText: text,
      long: true,
    });
  }
  const fromStderr = {
    kind: "git",
    message: "commit failed",
    stderr: NO_IDENTITY,
  };
  assert.equal(presentError(fromStderr).summary, IDENTITY_SUMMARY);
});

/** What Details lists below git's text when the name it was given is no good. */
const NAME_PLACES = `Settings changes user.name in your global Git config. Git can take a name from these instead:
  GIT_AUTHOR_NAME and GIT_COMMITTER_NAME, set as environment variables
  author.name and committer.name, in any Git config file
  user.name, in this repository's own Git config or an included file
  the author of the commit you're amending, cherry-picking or rebasing, which Git keeps
To see what your config files hold, run this in the repository:
  git config --show-origin --get-regexp "^(user|author|committer)\\.name"`;

test("a name git can't use gets its own words, and the places it can come from", () => {
  for (const text of [
    "fatal: empty ident name (for <me@host>) not allowed",
    "fatal: name consists only of disallowed characters: ,",
  ]) {
    assert.equal(isIdentityUnknown(gitError(text)), true, text);
    assert.deepEqual(presentError(gitError(text)), {
      label: "Git error",
      summary: "Git can't use your name",
      hint: "It's blank or has only punctuation that Git leaves out. Change it in Settings. If that doesn't help, Details lists where else it can come from.",
      fix: "git-identity",
      fullText: `${text}\n\n${NAME_PLACES}`,
      long: true,
    });
  }
  // The list comes last, below a stderr that holds the refusal alone.
  const refusal = "fatal: name consists only of disallowed characters: ,";
  assert.equal(
    presentError({ kind: "git", message: "commit failed", stderr: refusal })
      .fullText,
    `commit failed\n\n${refusal}\n\n${NAME_PLACES}`,
  );
});

test("only git's own whole lines count as a missing author", () => {
  for (const text of [
    "error: pathspec '*** Please tell me who you are.' did not match any file(s)",
    "*** Please tell me who you are. Now.",
    "remote: *** Please tell me who you are.",
    "error: could not apply 1234567... fatal: empty ident name",
    "fatal: unable to auto-detect email address (got 'me@host.(none)')",
  ]) {
    assert.equal(isIdentityUnknown(gitError(text)), false, text);
    assert.equal(presentError(gitError(text)).fix, undefined, text);
  }
  for (const other of [
    { kind: "command", message: NO_IDENTITY },
    { kind: "gh", message: NO_IDENTITY },
    new Error(NO_IDENTITY),
    NO_IDENTITY,
    null,
  ])
    assert.equal(isIdentityUnknown(other), false);
});

test("a first line that says where the work stands outranks the missing author", () => {
  const stashed =
    "The cherry-pick was rolled back — main is unchanged. Changes that weren't committed are in Stashes.";
  for (const verdict of [
    stashed,
    "The cherry-pick failed and its automatic rollback also failed.",
    "The cherry-pick failed; the rollback restored main.",
    "The rewrite failed and its automatic rollback also failed.",
    "The rebase was interrupted and left in progress — continue or abort it from the banner.",
    "The rebase timed out and was left in progress — continue or abort it from the banner.",
    "abc1234 is already applied, but skipping it failed. Changes that weren't committed are in Stashes.",
  ]) {
    const p = presentError(gitError(`${verdict}\n${NO_IDENTITY}`));
    assert.equal(p.summary, verdict);
    assert.equal(p.fix, undefined, verdict);
  }
  // Below the first line the same words are somebody's text, not a verdict.
  assert.equal(
    presentError(gitError(`${NO_IDENTITY}\nthe deploy is left in progress`))
      .summary,
    IDENTITY_SUMMARY,
  );
  const clean = presentError(
    gitError(
      `The cherry-pick was rolled back — main is unchanged.\n${NO_IDENTITY}`,
    ),
  );
  assert.equal(clean.summary, IDENTITY_SUMMARY);
});

test("a refused abort leads with its one line and keeps the lists for Details", () => {
  const lead =
    "Git can't abort yet. Unstage README.md and 1 other file, move build/ and 1 other somewhere else, then abort again.";
  const lists = [
    "Unstage (the files on disk stay as they are):\n  README.md\n  package.json",
    "Move somewhere else:\n  build/\n  notes.txt",
  ].join("\n\n");
  const gits =
    "error: Entry 'README.md' not uptodate. Cannot merge.\nfatal: Could not reset index file to revision 'HEAD'.";
  const text = `${lead}\n\n${lists}\n\n${gits}`;
  const p = presentError({ ...gitError(text), code: 128 });
  assert.equal(p.summary, lead);
  assert.equal(p.long, true);
  assert.ok(p.fullText.includes(`${lists}\n\n${gits}`), p.fullText);
});

test("one composed error keeps where to fix it, several don't", () => {
  const error = gitError(NO_IDENTITY);
  assert.equal(composedErrorPresentation("T", [error]).fix, "git-identity");
  assert.equal(
    composedErrorPresentation("T", [error, error]).fix,
    undefined,
  );
});
