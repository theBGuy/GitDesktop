// Fixtures for check-workflow-node-setup.mjs: a hit and a passing sibling per
// rule, the YAML shapes the reader must accept or refuse, the CLI contract,
// and the real tree. Stdlib only, so the installless guards job runs it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  inlinePrograms,
  parseWorkflow,
  readCorpus,
  runsNode,
  verdict,
} from "./check-workflow-node-setup.mjs";

const SCRIPT = fileURLToPath(
  new URL("./check-workflow-node-setup.mjs", import.meta.url),
);
const ROOT = resolve(dirname(SCRIPT), "..");
const WF = ".github/workflows/ci.yml";
const SITE = `${WF}#build`;
const ACTION = ".github/actions/tool/action.yml";
const HEAD = "    runs-on: ubuntu-latest\n    timeout-minutes: 10\n";

const CHECKOUT = "      - uses: actions/checkout@v7\n";
const SETUP =
  "      - name: Install Node\n        uses: actions/setup-node@v7.1.0\n        with:\n          node-version-file: .node-version\n";
const NODE = "      - run: node scripts/x.mjs\n";
const PASSING = workflow(CHECKOUT + SETUP + NODE);

function workflow(steps, { head = HEAD, prefix = "" } = {}) {
  return `${prefix}name: ci\non: push\njobs:\n  build:\n${head}    steps:\n${steps}`;
}

function action(steps) {
  return `name: tool\ndescription: >-\n  Folded\n  text.\nruns:\n  using: composite\n  steps:\n${steps}`;
}

function check(
  files,
  { nodeVersion = "24\n", exempt = new Map(), inlineExempt = new Map() } = {},
) {
  const map =
    typeof files === "string"
      ? new Map([[WF, files]])
      : new Map(Object.entries(files));
  return verdict(map, nodeVersion, exempt, inlineExempt);
}

function lineOf(source, needle) {
  const line = source.split("\n").findIndex((text) => text.includes(needle));
  assert.ok(line >= 0, `fixture lacks ${needle}`);
  return line + 1;
}

const shape = (result) =>
  result.findings.map(({ rule, file, line }) => [rule, file, line]);

function passes(result) {
  assert.deepEqual(result.failures, []);
  assert.equal(result.ok, true);
}

// Bounds for adversarial inputs, which a super-linear regex takes seconds on.
const LINEAR_BUDGET_MS = 250;
// The guards job runs every suite in parallel, so a 60k-line parse gets room.
const MANY_LINES_BUDGET_MS = 1000;

// Process CPU time, so a worker descheduled under a parallel run can't fail
// a budget its own work met.
function timed(run) {
  const start = process.cpuUsage();
  const result = run();
  const { user, system } = process.cpuUsage(start);
  return { result, elapsed: (user + system) / 1000 };
}

function tree(files) {
  const dir = mkdtempSync(join(tmpdir(), "gd-wf-node-setup-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

describe("setup-node rules", () => {
  test("a passing job: checkout, setup-node from .node-version, node", () => {
    const result = check(PASSING);
    passes(result);
    assert.deepEqual(result.nodeJobs, [SITE]);
    assert.equal(result.timedJobs, 1);
    assert.equal(result.setupSteps, 1);
  });

  test("setup-node-missing at the first node step", () => {
    const source = workflow(CHECKOUT + NODE);
    assert.deepEqual(shape(check(source)), [
      ["setup-node-missing", WF, lineOf(source, "- run: node")],
    ]);
    assert.match(
      check(source).failures[0],
      /^workflow-node-setup: FAIL \.github\/workflows\/ci\.yml:9: setup-node-missing: job build runs node at step 2 .* \(fix: add `uses: actions\/setup-node@<ref>` with `node-version-file: \.node-version` after checkout and before step 2\)$/,
    );
  });

  test("setup-node-after-node when setup-node comes after the node step", () => {
    const source = workflow(CHECKOUT + NODE + SETUP);
    assert.deepEqual(shape(check(source)), [
      ["setup-node-after-node", WF, lineOf(source, "- run: node")],
    ]);
  });

  test("setup-node-form: no ref, node-version, another file, no with, if:", () => {
    const forms = {
      "no ref": SETUP.replace("@v7.1.0", ""),
      "empty ref": SETUP.replace("@v7.1.0", "@"),
      "node-version": `${SETUP}          node-version: 24\n`,
      ".nvmrc": SETUP.replace(".node-version", ".nvmrc"),
      "no with": "      - uses: actions/setup-node@v7.1.0\n",
      "if:": SETUP.replace(
        "        uses:",
        "        if: github.event_name == 'push'\n        uses:",
      ),
    };
    for (const [label, setup] of Object.entries(forms)) {
      const source = workflow(CHECKOUT + setup + NODE);
      assert.deepEqual(
        shape(check(source)),
        [
          [
            "setup-node-form",
            WF,
            lineOf(
              source,
              setup.includes("- name:")
                ? "- name: Install Node"
                : "- uses: actions/setup-node",
            ),
          ],
          ["setup-node-missing", WF, lineOf(source, "- run: node")],
        ],
        label,
      );
    }
  });

  test("setup-node passes with any ref, ./.node-version and any letter case", () => {
    const passing = [
      SETUP.replace("v7.1.0", "v8.0.0"),
      SETUP.replace("v7.1.0", "0123456789abcdef0123456789abcdef01234567"),
      SETUP.replace(".node-version", "./.node-version"),
      SETUP.replace(
        "actions/setup-node@v7.1.0",
        "Actions/Setup-Node@v4",
      ).replace("node-version-file", "Node-Version-File"),
    ];
    for (const setup of passing)
      passes(check(workflow(CHECKOUT + setup + NODE)));
    passes(
      check(
        workflow(
          CHECKOUT.replace("actions/checkout", "Actions/Checkout") +
            SETUP +
            NODE,
        ),
      ),
    );
  });

  test("a setup-node run in the background is unreadable", () => {
    const background = (value) =>
      SETUP.replace(
        "        uses:",
        `        background: ${value}\n        uses:`,
      );
    for (const value of ["true", "${{ true }}", "'false'"]) {
      const source = workflow(CHECKOUT + background(value) + NODE);
      const result = check(source);
      assert.deepEqual(
        shape(result),
        [["unreadable", WF, lineOf(source, "- name: Install Node")]],
        value,
      );
      assert.match(
        result.failures[0],
        /step 2 sets Node up in the background \(fix: run setup-node in the foreground \(drop `background:`\)\)$/,
      );
    }
    passes(check(workflow(CHECKOUT + background("false") + NODE)));
    const caller = workflow(
      `${CHECKOUT}      - uses: ./.github/actions/tool\n        background: true\n${NODE}`,
    );
    assert.deepEqual(
      shape(
        check({
          [WF]: caller,
          [ACTION]: action(SETUP.replace(/^ {6}/gm, "    ")),
        }),
      ),
      [["unreadable", WF, lineOf(caller, "- uses: ./.github/actions/tool")]],
    );
  });

  test("a Node-Version key in another letter case is still node-version", () => {
    const source = workflow(
      `${CHECKOUT}${SETUP}          Node-Version: 24\n${NODE}`,
    );
    assert.deepEqual(
      shape(check(source)).map(([rule]) => rule),
      ["setup-node-form", "setup-node-missing"],
    );
  });

  test("setup-node-before-checkout, and a conditional checkout does not count", () => {
    const checkouts = [
      "",
      `${CHECKOUT}        if: github.event_name == 'push'\n`,
      `${CHECKOUT}        continue-on-error: true\n`,
    ];
    for (const checkout of checkouts) {
      const source = workflow(checkout + SETUP + NODE);
      assert.deepEqual(shape(check(source)), [
        [
          "setup-node-before-checkout",
          WF,
          lineOf(source, "- name: Install Node"),
        ],
        ["setup-node-missing", WF, lineOf(source, "- run: node")],
      ]);
    }
    passes(
      check(
        workflow(
          `${CHECKOUT}        continue-on-error: false\n${SETUP}${NODE}`,
        ),
      ),
    );
  });

  // The rust-tests gate's shape: a setup-node under continue-on-error counts
  // as setup, and an upload step (a `uses:` action) and an echo that names
  // setup-node run no node.
  test("the gate's continue-on-error setup-node counts as setup", () => {
    const source = workflow(`      - uses: actions/checkout@v7
        with:
          persist-credentials: false

      - name: Install Node
        id: node
        continue-on-error: true
        uses: actions/setup-node@v7.1.0
        with:
          node-version-file: .node-version

      - name: Decide whether the matrix must run
        id: decide
        if: steps.node.outcome == 'success'
        continue-on-error: true
        timeout-minutes: 8
        env:
          GH_TOKEN: \${{ github.token }}
          GH_REPO: \${{ github.repository }}
          EVENT: \${{ github.event_name }}
          ATTEMPT: \${{ github.run_attempt }}
        run: node scripts/check-rust-gate.mjs

      - name: Record the tested checkout's identity
        if: \${{ !cancelled() && steps.decide.outputs.identity != '' && (steps.decide.outcome != 'success' || steps.decide.outputs.run != 'false') }}
        continue-on-error: true
        timeout-minutes: 1
        uses: actions/upload-artifact@v7.0.2
        with:
          name: \${{ steps.decide.outputs.identity }}
          path: \${{ runner.temp }}/rust-gate-evidence/identity.txt
          if-no-files-found: error
          overwrite: true
          retention-days: 14

      - name: Report a gate that made no decision
        if: \${{ !cancelled() && (steps.decide.outcome != 'success' || steps.decide.outputs.run == '') }}
        env:
          NODE: \${{ steps.node.outcome }}
          DECIDE: \${{ steps.decide.outcome }}
        shell: bash
        run: |
          echo "::error::rust-tests gate made no decision (setup-node: $NODE, decide: $DECIDE); the test matrix runs (fail-open)."
`);
    const result = check(source);
    passes(result);
    assert.deepEqual(result.nodeJobs, [SITE]);
  });

  describe("a setup-node that may fail open", () => {
    const failOpen = (id = "        id: node\n") =>
      `      - name: Install Node\n${id}        continue-on-error: true\n        uses: actions/setup-node@v7.1.0\n        with:\n          node-version-file: .node-version\n`;
    const nodeStep = (fields) =>
      `      - name: Run\n${fields}        run: node scripts/x.mjs\n`;

    test("covers a node step gated on its success or non-gating itself", () => {
      for (const fields of [
        "        if: steps.node.outcome == 'success'\n",
        "        if: ${{ steps.node.outcome == 'success' }}\n",
        "        if: \"${{ steps.node.outcome == 'success' }}\"\n",
        "        if: github.event_name == 'push' && Steps.Node.Outcome=='success'\n",
        "        if: >-\n          github.event_name == 'push' &&\n          steps.node.outcome == 'success'\n",
        "        if: |\n          github.event_name == 'push' &&\n          steps.node.outcome == 'success'\n",
        "        if: |-\n          steps.node.outcome == 'success'\n",
        "        if: |-\n          ${{ steps.node.outcome == 'success' }}\n",
        "        if: >-\n          ${{ steps.node.outcome == 'success' }}\n",
        "        if: github.ref != 'a && (b' && steps.node.outcome == 'success'\n",
        "        continue-on-error: true\n",
      ]) {
        passes(check(workflow(CHECKOUT + failOpen() + nodeStep(fields))));
      }
      passes(
        check(
          workflow(
            CHECKOUT +
              failOpen("") +
              nodeStep("        continue-on-error: true\n"),
          ),
        ),
      );
    });

    test("leaves any other later node step setup-node-missing", () => {
      for (const [setup, fields] of [
        [failOpen(), ""],
        [failOpen(""), "        if: steps.node.outcome == 'success'\n"],
        [failOpen(), "        if: steps.other.outcome == 'success'\n"],
        [failOpen(), "        if: steps.node.outcome != 'success'\n"],
        [
          failOpen(),
          "        if: steps.node.outcome == 'success' || always()\n",
        ],
        [
          failOpen(),
          "        if: always() || steps.node.outcome == 'success'\n",
        ],
        [
          failOpen(),
          "        if: ${{ !(true && steps.node.outcome == 'success' && true) }}\n",
        ],
        [
          failOpen(),
          "        if: ${{ github.event_name == 'push' }} && steps.node.outcome == 'success'\n",
        ],
        [
          failOpen(),
          "        if: \" ${{ steps.node.outcome == 'success' }}\"\n",
        ],
        [
          failOpen(),
          "        if: '${{ steps.node.outcome == ''success'' }} '\n",
        ],
        // A clipped or kept block scalar ends in a line break, and a deeper
        // blank-looking line is content: each makes the `${{ }}` a template.
        [
          failOpen(),
          "        if: |\n          ${{ steps.node.outcome == 'success' }}\n",
        ],
        [
          failOpen(),
          "        if: >\n          ${{ steps.node.outcome == 'success' }}\n",
        ],
        [
          failOpen(),
          "        if: |+\n          ${{ steps.node.outcome == 'success' }}\n",
        ],
        [
          failOpen(),
          "        if: |-\n          ${{ steps.node.outcome == 'success' }}\n             \n",
        ],
        [failOpen(), "        continue-on-error: ${{ true }}\n"],
        [failOpen(), "        continue-on-error: false\n"],
      ]) {
        const source = workflow(CHECKOUT + setup + nodeStep(fields));
        const result = check(source);
        assert.deepEqual(
          shape(result),
          [["setup-node-missing", WF, lineOf(source, "- name: Run")]],
          fields || "unconditioned",
        );
        assert.match(
          result.failures[0],
          /may fail open, without depending on its success \(fix: gate it with `if: steps\.<setup-node id>\.outcome == 'success'`, or make it non-gating with `continue-on-error: true`\)$/,
        );
      }
    });

    const missingRun = (source, label) =>
      assert.deepEqual(
        shape(check(source)),
        [["setup-node-missing", WF, lineOf(source, "- name: Run")]],
        label,
      );

    test("a U+00A0 after `${{ }}` is content; blanks and TABs still trim", () => {
      const nbsp = String.fromCharCode(0xa0);
      for (const fields of [
        `        if: \${{ steps.node.outcome == 'success' }}${nbsp}\n`,
        `        if: \${{ steps.node.outcome == 'success' }}${nbsp} # why\n`,
        `        if: "\${{ steps.node.outcome == 'success' }}${nbsp}"\n`,
        `        if: ${nbsp}\${{ steps.node.outcome == 'success' }}\n`,
      ]) {
        missingRun(
          workflow(CHECKOUT + failOpen() + nodeStep(fields)),
          JSON.stringify(fields),
        );
      }
      for (const fields of [
        "        if: ${{ steps.node.outcome == 'success' }} \t \n",
        "        if: steps.node.outcome == 'success'\t# why\n",
        "        if: \" steps.node.outcome == 'success' \t\"\n",
        "        if: |-\n          steps.node.outcome == 'success' \t\n",
      ]) {
        passes(check(workflow(CHECKOUT + failOpen() + nodeStep(fields))));
      }
    });

    // The runner's expression lexer skips Char.IsWhiteSpace, U+00A0 included.
    test("a U+00A0 inside an expression is white space, so the conjunct gates", () => {
      const nbsp = String.fromCharCode(0xa0);
      for (const fields of [
        `        if: \${{ steps.node.outcome == 'success'${nbsp}}}\n`,
        `        if: \${{${nbsp}steps.node.outcome == 'success' }}\n`,
        `        if: steps.node.outcome == 'success'${nbsp}\n`,
        `        if: "steps.node.outcome == 'success'${nbsp}"\n`,
        `        if: steps.node.outcome${nbsp}==${nbsp}'success'\n`,
        `        if: steps.node.outcome == 'success'${nbsp}&& github.event_name == 'push'\n`,
      ]) {
        passes(check(workflow(CHECKOUT + failOpen() + nodeStep(fields))));
      }
    });

    test("an `||` or `&&` inside brackets stays inside its operand", () => {
      passes(
        check(
          workflow(
            CHECKOUT +
              failOpen() +
              nodeStep(
                "        if: steps.node.outcome == 'success' && vars[matrix.flag || 'RUN_NODE'] == 'true'\n",
              ),
          ),
        ),
      );
      for (const fields of [
        "        if: vars[env.FEATURE && steps.node.outcome == 'success' && 'SKIP_NODE'] != 'true'\n",
        "        if: steps.node.outcome == 'success' && vars[x || y\n",
        "        if: steps.node.outcome == 'success' && vars[x) || (y]\n",
        "        if: steps.node.outcome == 'success' && (x] || [y)\n",
      ]) {
        missingRun(workflow(CHECKOUT + failOpen() + nodeStep(fields)), fields);
      }
    });

    test("an `||` inside parentheses or quotes leaves the setup conjunct gating", () => {
      for (const fields of [
        "        if: steps.node.outcome == 'success' && (github.event_name == 'push' || github.event_name == 'pull_request')\n",
        "        if: ${{ (github.event_name == 'push' || github.event_name == 'pull_request') && steps.node.outcome == 'success' }}\n",
        "        if: steps.node.outcome == 'success' && github.ref != 'a || b'\n",
      ]) {
        passes(check(workflow(CHECKOUT + failOpen() + nodeStep(fields))));
      }
      for (const fields of [
        "        if: github.event_name == 'push' || github.event_name == 'pull_request'\n",
        "        if: steps.node.outcome == 'success' || github.event_name == 'push'\n",
        "        if: steps.node.outcome == 'success' && (x || y\n",
        "        if: steps.node.outcome == 'success' && x) || (y\n",
        "        if: steps.node.outcome == 'success' && x == 'a || b\n",
      ]) {
        missingRun(workflow(CHECKOUT + failOpen() + nodeStep(fields)), fields);
      }
    });

    test("a clipped or kept block `if:` the file ends on is a template", () => {
      const last = (header) =>
        workflow(
          `${CHECKOUT}${failOpen()}      - name: Run\n        run: node scripts/x.mjs\n        if: ${header}\n          \${{ steps.node.outcome == 'success' }}`,
        );
      for (const header of ["|", ">", "|+", ">+"]) {
        missingRun(last(header), header);
      }
      for (const header of ["|-", ">-"]) passes(check(last(header)));
    });

    test("a setup-node that fails closed covers every later step", () => {
      passes(
        check(
          workflow(
            `${CHECKOUT}${failOpen().replace("continue-on-error: true", "continue-on-error: false")}${NODE}`,
          ),
        ),
      );
      passes(check(workflow(CHECKOUT + failOpen() + SETUP + NODE)));
    });
  });

  describe("a node step under a status function", () => {
    const setup = SETUP.replace(
      "        uses:",
      "        id: node\n        uses:",
    );
    const nodeStep = (fields) =>
      `      - name: Run\n${fields}        run: node scripts/x.mjs\n`;

    test("runs after a failed setup-node, so it must depend on its success", () => {
      for (const [setupStep, condition] of [
        [setup, "always()"],
        [setup, "failure()"],
        [setup, "cancelled()"],
        [setup, "${{ !cancelled() }}"],
        [setup, "always() && github.event_name == 'push'"],
        [setup, "${{ !success() }}"],
        [setup, "success() == false"],
        [setup, "${{ !(success()) }}"],
        [setup, "success() || github.event_name == 'push'"],
        [setup, "success() || always()"],
        [setup, "${{ github.event_name == 'push' }} && always()"],
        [setup, "${{ !cancelled() && github.event_name == 'push' }}"],
        [SETUP, "always() && steps.node.outcome == 'success'"],
      ]) {
        const source = workflow(
          CHECKOUT + setupStep + nodeStep(`        if: ${condition}\n`),
        );
        const result = check(source);
        assert.deepEqual(
          shape(result),
          [["setup-node-missing", WF, lineOf(source, "- name: Run")]],
          condition,
        );
        assert.match(
          result.failures[0],
          /under a condition that can run it after a failed setup-node, without depending on its success \(fix: gate it with `if: steps\.<setup-node id>\.outcome == 'success'`, or make it non-gating with `continue-on-error: true`\)$/,
        );
      }
    });

    test("passes when gated on the setup's success, non-gating, or without a status function", () => {
      for (const fields of [
        "        if: always() && steps.node.outcome == 'success'\n",
        "        if: ${{ !cancelled() && steps.node.outcome == 'success' }}\n",
        "        if: always()\n        continue-on-error: true\n",
        "        if: success()\n",
        "        if: ${{ success() }}\n",
        "        if: success() && github.event_name == 'push'\n",
        "        if: ${{ success() && !cancelled() }}\n",
        "        if: github.event_name == 'push'\n",
        "        if: ${{ github.event_name == 'push' }} && steps.node.outcome == 'success'\n",
        "        if: \" ${{ github.event_name == 'push' }}\"\n",
      ]) {
        passes(check(workflow(CHECKOUT + setup + nodeStep(fields))));
      }
    });

    test("a bare success() beside a grouped or quoted `||` still requires success", () => {
      for (const fields of [
        "        if: success() && (github.event_name == 'push' || github.event_name == 'pull_request')\n",
        "        if: ${{ (github.event_name == 'push' || always()) && success() }}\n",
        "        if: success() && github.ref != 'a || b'\n",
      ]) {
        passes(check(workflow(CHECKOUT + setup + nodeStep(fields))));
      }
      for (const condition of [
        "(success() && github.event_name == 'push') || github.event_name == 'pull_request'",
        "success() && (always() || github.event_name == 'push'",
      ]) {
        const source = workflow(
          CHECKOUT + setup + nodeStep(`        if: ${condition}\n`),
        );
        assert.deepEqual(
          shape(check(source)),
          [["setup-node-missing", WF, lineOf(source, "- name: Run")]],
          condition,
        );
      }
    });

    test("a success() inside an index is no bare conjunct; an indexed `||` is no top-level one", () => {
      passes(
        check(
          workflow(
            CHECKOUT +
              setup +
              nodeStep(
                "        if: success() && vars[matrix.flag || 'RUN_NODE'] == 'true'\n",
              ),
          ),
        ),
      );
      const source = workflow(
        CHECKOUT +
          setup +
          nodeStep("        if: vars['A' && success() && 'B'] != 'x'\n"),
      );
      assert.deepEqual(shape(check(source)), [
        ["setup-node-missing", WF, lineOf(source, "- name: Run")],
      ]);
    });

    test("a clipped block success() is a template; a stripped one is an expression", () => {
      const source = workflow(
        CHECKOUT +
          setup +
          nodeStep("        if: |\n          ${{ success() }}\n"),
      );
      const result = check(source);
      assert.deepEqual(shape(result), [
        ["setup-node-missing", WF, lineOf(source, "- name: Run")],
      ]);
      assert.match(
        result.failures[0],
        /under a condition that can run it after a failed setup-node/,
      );
      passes(
        check(
          workflow(
            CHECKOUT +
              setup +
              nodeStep("        if: |-\n          ${{ success() }}\n"),
          ),
        ),
      );
    });
  });
});

describe("node run detection", () => {
  const hits = [
    'sh -c "node x"',
    "bash -c 'npm test'",
    "/usr/bin/node x",
    "node;echo",
    "node&&echo",
    "node>log",
    "x=$(node)",
    "node.exe x",
    "npm.cmd ci",
    "NPM ci",
    "tsx x.ts",
    "yarn build",
    "./node_modules/.bin/vite build",
    ".\\node_modules\\.bin\\vite build",
    "C:\\tools\\node.exe x",
    "nodejs x",
    "npx vite",
    "pnpm i",
    "corepack enable",
    "echo `node -v`",
    "(node x)",
    "./scripts/x.mjs",
    "scripts/x.cjs a",
    "x.js",
    "FOO=1 ./x.mjs",
    "if true; then ./x.mjs; fi",
    "node.ps1 x",
    "npm.bat ci",
    "pnpm.ps1 i",
    "pnpx vite",
    "ts-node x.ts",
    "vite-node x.ts",
    "babel-node x.js",
    "@npm.cmd ci",
    "@node x.mjs",
    "if node -v; then echo; fi",
    "if ./x.mjs; then echo; fi",
    "if true; then echo; elif ./x.mjs; then echo; fi",
    "while ./x.mjs; do sleep 1; done",
    "until ./x.mjs; do sleep 1; done",
    "! ./x.mjs",
    "X=1 ./a.mjs",
    "{ ./scripts/check.mjs; }",
    '{ node x; } >> "$GITHUB_STEP_SUMMARY"',
    "true && { FOO=1 ./x.mjs; }",
    'V="a b" ./x.mjs',
    "NODE_OPTIONS='--x' ./x.mjs",
    "MODE=${{ matrix.mode }} ./ci/check.mjs",
    "A=${{ a }} B=${{ b }} ./x.mjs",
    "node ${{ matrix.script }}",
    '"./x.mjs"',
    "'./x.mjs' --flag",
    'V=1 "./x.mjs"',
    'V=a"b"c ./x.mjs',
    'V="a\\"b" ./x.mjs',
    'NODE_OPTIONS+=" --enable-source-maps" ./scripts/check.mjs',
    "V+=x ./x.mjs",
  ];
  for (const command of hits) {
    test(`a run of ${command} needs setup-node`, () => {
      const source = workflow(
        `${CHECKOUT}      - run: |\n          ${command}\n`,
      );
      assert.deepEqual(shape(check(source)), [
        ["setup-node-missing", WF, lineOf(source, "- run: |")],
      ]);
    });
  }

  test("words that only contain a node-family name are not runs", () => {
    for (const text of [
      "echo setup-node",
      "cargo test",
      "echo $NODE_VERSION",
      "ls nodes",
      'echo "(setup-node: $NODE, decide: $DECIDE)"',
      "cat package.json",
      "vite build --outDir dist",
      "ls src/*.jsx",
      'echo "jsonc"',
      "echo V+=x",
      "echo nodejs.org",
      "cat yarn.lock",
      "rm -rf node_modules",
      "ls ts-node-dev",
      "echo $NODE",
      "echo ${NODE}",
      "x=$node",
    ]) {
      assert.equal(runsNode(text), false, text);
    }
  });

  // False positive by design: a node-family word counts anywhere it stands
  // alone, comments included; the remedy is setup-node or rewording.
  test("a node-family mention counts wherever it stands alone", () => {
    for (const text of [
      "# npm ci runs later",
      "# npm ci later\ncargo test",
      "# ./x.mjs",
      "echo see node docs",
      '"node: $NODE"',
      "$env:NODE",
      "file.node",
      "cat src/App.tsx",
      "cd C:\\tools\\node\\bin",
    ]) {
      assert.equal(runsNode(text), true, text);
    }
  });

  // Each closes a layer a boundary or comment rule once hid: a `#` line that
  // closes a pwsh string, a `}` boundary, and an expression glued to a word.
  test("a node word after a string-closing comment line, a brace or an expression is a run", () => {
    for (const text of [
      "Write-Output 'first\n# last'; node --version",
      "&{'console.log(42)' | node}",
      "node${{ ' --version' }}",
    ]) {
      assert.equal(runsNode(text), true, text);
    }
    const source = workflow(
      `${CHECKOUT}      - shell: pwsh\n        run: |\n          &{'console.log(42)' | node}\n`,
    );
    assert.deepEqual(shape(check(source)), [
      ["inline-interpreter", WF, lineOf(source, "- shell: pwsh")],
      ["setup-node-missing", WF, lineOf(source, "- shell: pwsh")],
    ]);
  });

  // No quantifier spans words, so dense command-like text stays linear.
  test("dense node-family text stays linear", () => {
    for (const [text, expected] of [
      ["node ".repeat(200000), true],
      ["a-node".repeat(100000), false],
      [`${"node_modules/.bin/".repeat(16000)}(`, true],
    ]) {
      const { result, elapsed } = timed(() => runsNode(text));
      assert.equal(result, expected, text.slice(0, 8));
      assert.ok(
        elapsed < LINEAR_BUDGET_MS,
        `${text.slice(0, 8)}: ${elapsed} ms`,
      );
    }
  });

  // Ordinary runs a command-position grammar missed: any script-extension
  // word counts, and so does a node-family word beside `{` or `=`.
  test("a script-extension word or a braced node command is a run", () => {
    for (const text of [
      "timeout 60 ./x.mjs",
      "nohup ./x.mjs",
      '"$GITHUB_WORKSPACE"/scripts/x.mjs',
      "$out = ./scripts/x.mjs",
      '"./a b.mjs"',
      'bash -c "./x.mjs"',
      "sh -c './x.mjs'",
      "./dist/bundle=dev.mjs",
      "{./x.mjs}",
      "X.MJS",
      "$result=(./check.mjs)",
      "V=$(./x.mjs)",
      "V=`c`b ./x.mjs",
      "V=a\\;b ./x.mjs",
      "2>log ./x.mjs",
      "Start-Job {npm ci}",
      "& {node --version}",
      "$v=node -v",
    ]) {
      assert.equal(runsNode(text), true, text);
    }
    const source = workflow(
      `${CHECKOUT}      - shell: pwsh\n        run: $result=(./check.mjs)\n`,
    );
    assert.deepEqual(shape(check(source)), [
      ["setup-node-missing", WF, lineOf(source, "- shell: pwsh")],
    ]);
  });

  // False positive by design: telling an argument from a command needs a
  // shell parser, so the remedy is setup-node before the step.
  test("a script-extension word counts wherever it appears", () => {
    for (const text of [
      "cp dist/app.js out/",
      'cp "$artifact" dist/app.js',
      'cp "$a" "dist/app.js"',
      'echo "done" > out/app.js',
      'echo "built app.js"',
      "echo 'packaged; dist/app.js'",
      "git diff -- '*.js'",
      "echo {a,b}.js",
      "echo wow! ./x.mjs",
      "echo to env ./x.mjs",
      "echo a+=b ./x.mjs",
      "asset=dist/app.js",
      "X=./a.mjs",
      "X+=./a.mjs",
      "assets=(dist/app.js)",
      "assets+=(dist/app.js)",
      "assets=( dist/app.js )",
      "declare -a a=(dist/app.js)",
      "local a=(dist/app.js)",
      "assets=(\n  dist/app.js\n)",
      "cat <<'EOF' > list.txt\ndist/app.js\nEOF",
      "make # see x.mjs",
    ]) {
      assert.equal(runsNode(text), true, text);
    }
    const source = workflow(
      `${CHECKOUT}      - run: cp "$artifact" dist/app.js\n`,
    );
    assert.deepEqual(shape(check(source)), [
      ["setup-node-missing", WF, lineOf(source, "- run: cp")],
    ]);
  });

  // The pattern has no quantifier, so dense extension-like text stays linear.
  test("a dense line of extension-like words stays linear", () => {
    for (const [text, expected] of [
      [".js.".repeat(50000), true],
      ["a.mjsx".repeat(33334), false],
    ]) {
      const { result, elapsed } = timed(() => runsNode(text));
      assert.equal(result, expected, text.slice(0, 8));
      assert.ok(
        elapsed < LINEAR_BUDGET_MS,
        `${text.slice(0, 8)}: ${elapsed} ms`,
      );
    }
  });

  // Lines are never joined at a trailing backslash, so a continued path
  // argument reads as a command (false positive by design), while a command
  // after a comment's or pwsh's trailing backslash is never hidden.
  test("a trailing backslash never joins lines", () => {
    for (const [text, expected] of [
      ['cp "$artifact" \\\n  dist/app.js', true],
      ["V=1 \\\n  ./x.mjs", true],
      ["echo ready # staged under C:\\\n./scripts/check.mjs", true],
      ["# note \\\necho hi", false],
    ]) {
      assert.equal(runsNode(text), expected, text);
    }
    const source = workflow(
      `${CHECKOUT}      - shell: pwsh\n        run: |\n          Set-Location .\\scripts\\\n          node --version\n`,
    );
    assert.deepEqual(shape(check(source)), [
      ["setup-node-missing", WF, lineOf(source, "- shell: pwsh")],
    ]);
  });

  test("a long backslash run stays linear", () => {
    const { result, elapsed } = timed(() =>
      runsNode(`${"\\".repeat(100000)}x\nmake build`),
    );
    assert.equal(result, false);
    assert.ok(elapsed < LINEAR_BUDGET_MS, `${elapsed} ms`);
  });

  // A substitution retried at every unclosed `${{` would re-scan the rest.
  test("many unclosed or closed expressions in a run stay linear", () => {
    for (const [text, expected] of [
      [`${"${{ a ".repeat(30000)}make build`, false],
      [`${"V=${{ a }} ".repeat(30000)}./x.mjs`, true],
    ]) {
      const { result, elapsed } = timed(() => runsNode(text));
      assert.equal(result, expected, text.slice(0, 12));
      assert.ok(
        elapsed < LINEAR_BUDGET_MS,
        `${text.slice(0, 12)}: ${elapsed} ms`,
      );
    }
  });

  // An unquoted here-document body runs `$(...)` and backticks on a `#` line,
  // so comment lines are read whole.
  test("a comment-led line holding a substitution is read", () => {
    for (const text of [
      "cat <<EOF\n# Build $(node --version)\nEOF",
      "cat <<EOF\n# Build `node --version`\nEOF",
      "# npm ci later\ncargo test",
    ]) {
      assert.equal(runsNode(text), true, text);
    }
  });

  test("a case pattern's `)` starts a node command", () => {
    assert.equal(runsNode("case x in x)node --version;; esac"), true);
  });

  test("a node command continued by a trailing backslash is a run", () => {
    assert.equal(runsNode("node\\\n  --version"), true);
    assert.equal(runsNode("node`\n  --version"), true);
  });

  // Out of reach by contract: the header names a command word the shell
  // assembles from other text, or one glued to an option.
  test("a command word the shell assembles is out of reach", () => {
    for (const text of [
      "n\\ode --version",
      'no""de --version',
      "/usr/local/bin/nod[e] --version",
      "n{o,}de --version",
      "env -Snode --version",
      "cmd /cnode --version",
    ]) {
      assert.equal(runsNode(text), false, text);
    }
  });

  // Declined: telling an argument from a command needs a shell parser, so the
  // visible false positive stays and the remedy is rewording the text.
  test("a node-family word in a quoted argument still counts as a run", () => {
    const source = workflow(
      `${CHECKOUT}      - run: echo "node is unavailable"\n`,
    );
    assert.deepEqual(shape(check(source)), [
      ["setup-node-missing", WF, lineOf(source, "- run: echo")],
    ]);
  });

  test("a folded run keeps a command after a blank or more-indented line on its own line", () => {
    for (const lines of [
      "          echo ready\n\n          ./scripts/task.mjs\n",
      "          echo ready\n\n          node x.mjs\n",
      "          echo ready\n            ./scripts/task.mjs\n",
    ]) {
      const source = workflow(`${CHECKOUT}      - run: >-\n${lines}`);
      assert.deepEqual(
        shape(check(source)),
        [["setup-node-missing", WF, lineOf(source, "- run: >-")]],
        lines,
      );
    }
  });

  // Out of reach by contract: a command an expression supplies is invisible,
  // like one behind a variable, so these read as no node run at all.
  test("a command supplied by an expression is out of reach", () => {
    for (const command of [
      "${{ matrix.cmd }}",
      "echo a && ${{ matrix.cmd }}",
      "echo a || ${{ matrix.cmd }}",
      "echo a; ${{ matrix.cmd }}",
      "echo a | ${{ matrix.cmd }}",
      "X=1 ${{ matrix.cmd }} --flag",
      '"${{ matrix.command }}" --version',
      "'${{ matrix.command }}' --version",
      'echo a && "${{ matrix.cmd }}"',
      "if ${{ matrix.tool }} --version; then echo; fi",
      "while ${{ matrix.probe }}; do sleep 1; done",
      "! ${{ matrix.cmd }}",
      "env FOO=1 ${{ matrix.cmd }}",
      "sudo ${{ matrix.cmd }}",
      "echo a; sudo env X=1 ${{ matrix.cmd }}",
      "{ ${{ matrix.tool }} --version; }",
      'echo "${{ matrix.cmd }}"',
      "X=${{ matrix.x }} ./run.sh",
      'echo "Deploying to env ${{ inputs.environment }}"',
      'echo "Building (${{ matrix.os }})"',
    ]) {
      const result = check(
        workflow(
          `${CHECKOUT}      - run: |\n          echo start\n          ${command}\n`,
        ),
      );
      passes(result);
      assert.deepEqual(result.nodeJobs, [], command);
    }
    const plain = check(
      workflow(`${CHECKOUT}      - run: \${{ matrix.cmd }}\n`),
    );
    passes(plain);
    assert.deepEqual(plain.nodeJobs, []);
    passes(
      check(
        workflow(
          `${CHECKOUT}${SETUP}      - run: node x.mjs \${{ matrix.arg }}\n`,
        ),
      ),
    );
  });

  test("a node shell makes the step a node run, at every level", () => {
    const step = "      - run: console.log(1)\n";
    const levels = [
      workflow(
        `${CHECKOUT}      - shell: node {0}\n        run: console.log(1)\n`,
      ),
      workflow(CHECKOUT + step, {
        head: `${HEAD}    defaults:\n      run:\n        shell: node {0}\n`,
      }),
      workflow(CHECKOUT + step, {
        prefix: "defaults:\n  run:\n    shell: node {0}\n",
      }),
    ];
    for (const source of levels) {
      assert.deepEqual(
        shape(check(source)).map(([rule]) => rule),
        ["interpreter-shell", "setup-node-missing"],
      );
    }
    assert.deepEqual(
      shape(
        check(
          workflow(CHECKOUT + step, {
            head: `${HEAD}    defaults:\n      run:\n        shell: bash\n`,
            prefix: "defaults:\n  run:\n    shell: node {0}\n",
          }),
        ),
      ),
      [],
    );
  });

  test("an unresolvable defaults shell is unreadable", () => {
    for (const shell of ["${{ matrix.shell }}", "\n      - bash"]) {
      const source = workflow(CHECKOUT + SETUP + NODE, {
        prefix: `defaults:\n  run:\n    shell: ${shell}\n`,
      });
      assert.deepEqual(shape(check(source)), [["unreadable", WF, 3]]);
    }
  });

  test("a node token inside braces in a block scalar is a run", () => {
    const source = workflow(`${CHECKOUT}      - run: |
          {
            echo 'body<<EOF'
            node scripts/extract.mjs "\${{ github.ref_name }}"
          } >> "$GITHUB_OUTPUT"
`);
    assert.deepEqual(
      shape(check(source)).map(([rule]) => rule),
      ["setup-node-missing"],
    );
  });

  test("a backslash-continued node command is a run", () => {
    const source = workflow(`${CHECKOUT}      - run: |
          printf '%s\\n' "$x" > out.txt
          node scripts/check.mjs \\
            out.txt "$TITLE"
`);
    assert.deepEqual(
      shape(check(source)).map(([rule]) => rule),
      ["setup-node-missing"],
    );
  });
});

describe("inline programs", () => {
  // One `run: |` step after checkout and setup-node, so only the inline arm
  // can fail it; each command line keeps its own leading blanks.
  const runStep = (command, name) =>
    `${name ? `      - name: ${name}\n        run: |\n` : "      - run: |\n"}${command
      .split("\n")
      .map((text) => `          ${text}`)
      .join("\n")}\n`;
  const inlineSource = (command) =>
    workflow(CHECKOUT + SETUP + runStep(command));
  const expectHit = (command, rule = "inline-interpreter") => {
    const source = inlineSource(command);
    assert.deepEqual(
      shape(check(source)),
      [[rule, WF, lineOf(source, "- run: |")]],
      command,
    );
  };
  const expectPass = (command) =>
    assert.deepEqual(check(inlineSource(command)).failures, [], command);

  test("inline: node with an eval flag", () => {
    for (const command of [
      'node -e "process.exit(1)"',
      'node --eval "x"',
      'node --eval="x"',
      'node -p "1"',
      'node --print "1"',
      'node -pe "1"',
      'node --input-type=module -e "x"',
      "node --input_type=module < in.txt",
      'FOO=1 node -e "x"',
      'x=$(node -e "x")',
      'echo "$(node -p 1)"',
      'gh api x | node -e "x"',
      'true && node -e "x"',
      'true; node -e "x"',
      'if node -e "x"; then echo; fi',
      '/usr/bin/node -e "x"',
      'node.exe -e "x"',
      'C:\\tools\\NODE.EXE -e "x"',
      'npx node -e "x"',
      'pnpm exec node -e "x"',
      'sudo node -e "x"',
      'docker run --rm img node -e "x"',
      'cmd /c node -e "x"',
      'node \\\n  -e "x"',
      'node `\n  -e "x"',
      'node ^\n  -e "x"',
      'node -r ./reg.js -e "x"',
      'node --require ./reg.js -e "x"',
      'node --no-warnings -e "x"',
      'node "-e" "x"',
      '"node" -e "x"',
      'node 2>/dev/null -e "x"',
      'node 2>&1 -e "x"',
      `bash -c 'node -e "x"'`,
    ]) {
      expectHit(command);
    }
    const source = workflow(
      CHECKOUT + SETUP + runStep('node -e "process.exit(1)"', "Probe"),
    );
    assert.deepEqual(check(source).failures, [
      `workflow-node-setup: FAIL ${WF}:${lineOf(source, "- name: Probe")}: inline-interpreter: job build step 3 hands \`node\` an inline program (\`-e\`) (fix: move the logic to \`scripts/check-<name>.mjs\` with fixtures in \`scripts/check-<name>.test.mjs\` and run that file from the step; if this is only a mention in a string or a comment, reword it; or add \`${WF}#build#Probe\` to INLINE_EXEMPT with a reason)`,
    ]);
  });

  test("inline: node's own options end at its script", () => {
    for (const command of [
      "node scripts/x.mjs -e foo",
      "node scripts/x.mjs --eval foo -p",
      "npm run x -- -e",
      "pnpm exec node scripts/x.mjs",
      "node --experimental-strip-types scripts/x.ts",
      "node -r ./reg.js scripts/x.mjs",
      'node --test "scripts/a.test.mjs" "scripts/b.test.mjs"',
      "node --test",
      "node --version",
      "node -v",
      "node --check scripts/x.mjs",
      "node -- -e",
      "node --experimental-strip-types -- scripts/x.ts -p 4",
      "grep -e foo file",
      `sed -e 's/a/b/' "$log"`,
      "set -e",
      "set -euo pipefail",
      "mkdir -p dist",
      "node --version\nmkdir -p dist",
      'echo "$SUM  $target" | sha256sum -c -',
      "node-gyp rebuild -p",
      "./install.sh -c config",
      "./tool.node -e x",
      "echo $NODE -e",
      "echo 'body<<__NOTES_EOF__'\nnode scripts/changelog-extract.mjs \"${{ github.ref_name }}\"",
    ]) {
      expectPass(command);
    }
  });

  // By design (the scan reads no shell grammar): a mention inside a string or
  // a comment counts, and an option before a script path lends it the path.
  test("inline: a quoted or commented mention, or an option before a script path, still counts", () => {
    for (const command of [
      'echo "use node -e here"',
      '# node -e "x"\necho hi',
      "node --experimental-strip-types scripts/x.ts -p 4",
      "python -u scripts/x.py -c cfg",
    ]) {
      expectHit(command);
    }
    assert.match(
      check(inlineSource('echo "use node -e here"')).failures[0],
      /reword it/,
    );
  });

  test("inline: text YAML does not hand to the shell is not read", () => {
    for (const steps of [
      '      # node -e "x"\n      - run: echo hi\n      - run: echo there\n',
      "      - run: echo hi # node -e 1\n",
      "      - name: node -e 1\n        run: echo hi\n",
      "      - run: echo hi\n        env:\n          X: node -e 1\n",
      "      - uses: some/action@v1\n        with:\n          run: node -e 1\n",
    ]) {
      assert.deepEqual(
        check(workflow(CHECKOUT + SETUP + steps)).failures,
        [],
        steps,
      );
    }
  });

  test("inline: every run scalar style reaches the scan", () => {
    const plain = workflow(`${CHECKOUT}${SETUP}      - run: node -e 1\n`);
    for (const source of [
      plain,
      workflow(`${CHECKOUT}${SETUP}      - run: 'node -e ''x'''\n`),
      workflow(`${CHECKOUT}${SETUP}      - run: "node \\x2De 1"\n`),
      workflow(
        `${CHECKOUT}${SETUP}      - run: >-\n          node\n          -e 1\n`,
      ),
      workflow(
        `${CHECKOUT}${SETUP}      - run: |\n          node \\\n            -e 1\n`,
      ),
      workflow(`${CHECKOUT}${SETUP}      - run: |2\n          node -e 1\n`),
    ]) {
      assert.deepEqual(
        shape(check(source)),
        [["inline-interpreter", WF, lineOf(source, "- run:")]],
        source,
      );
    }
    const crlf = plain.replace(/\n/g, "\r\n");
    assert.deepEqual(shape(check(crlf)), [
      ["inline-interpreter", WF, lineOf(plain, "- run:")],
    ]);
    // A blank line keeps a folded break, so the next line is its own command;
    // without one YAML folds both lines into one.
    passes(
      check(
        workflow(
          `${CHECKOUT}${SETUP}      - run: >-\n          node --version\n\n          mkdir -p dist\n`,
        ),
      ),
    );
    const folded = workflow(
      `${CHECKOUT}${SETUP}      - run: >-\n          node --version\n          mkdir -p dist\n`,
    );
    assert.deepEqual(shape(check(folded)), [
      ["inline-interpreter", WF, lineOf(folded, "- run:")],
    ]);
  });

  test("inline: a program on standard input", () => {
    for (const command of [
      "node <<'EOF'\nconsole.log(1)\nEOF",
      "node - <<'EOF'\n1\nEOF",
      "node -",
      "python3 - \"$1\" <<'PY'\nprint(1)\nPY",
      "python <<PY\nprint(1)\nPY",
      "ruby <<'RB'\n1\nRB",
      "perl <<'PL'\n1;\nPL",
      'node <<<"console.log(1)"',
      "cat <<'EOF' | node\nconsole.log(1)\nEOF",
      "echo 'console.log(1)' | node",
      "echo 'console.log(1)' |\n  FOO=1 node",
      "echo x |& node",
      'curl -fsSL "$URL" | node -',
      "echo 'console.log(1)' | bun -",
      "echo '<?php echo 1;' | php",
      "osascript <<'EOF'\n1\nEOF",
      "py - <<'PY'\nprint(1)\nPY",
      "echo 1 | tsx",
      "echo 1 | ts-node",
    ]) {
      expectHit(command);
    }
    for (const command of [
      `echo '{"a":1}' | python3 -m json.tool`,
      'echo "$JSON" | node scripts/x.mjs',
      "ps aux | grep node",
      "node scripts/x.mjs <<'EOF'\n{}\nEOF",
      "true || node --version",
      "make | tee log && node --test",
      "cat <<EOF > list.txt\nnode\nEOF",
      "echo x | php scripts/x.php",
      "cat data.json | tsx scripts/x.ts",
      // The look-back for a pipe reads 256 characters of glued path or
      // `NAME=value` words before an interpreter with no operand.
      "/opt/hostedtoolcache/node/24.11.1/x64/bin/node --version",
      `${"/a".repeat(100)}/node --version`,
      `${"A=1 ".repeat(50)}node --version`,
      // 255 characters before the interpreter; 256 is a by-design false red.
      `${"/a".repeat(127)}/node --version`,
      // The same two assignment lines under the bound.
      `A=${"x".repeat(100)}\nB=${"y".repeat(100)}\nnode --version`,
    ]) {
      expectPass(command);
    }
    const source = workflow(`${CHECKOUT}      - run: |\n          a | node\n`);
    assert.deepEqual(shape(check(source)), [
      ["inline-interpreter", WF, lineOf(source, "- run: |")],
      ["setup-node-missing", WF, lineOf(source, "- run: |")],
    ]);
  });

  test("inline: a terminator in a redirection ends the command", () => {
    for (const command of [
      "echo 'console.log(1)' | node 2>/dev/null; echo next",
      "echo 'console.log(1)' | node >out.txt; echo next",
      "echo 'console.log(1)' | node > out.txt; echo next",
      "echo 'print(1)' | python3 >out.txt; echo next",
      "echo x | node 2>&1; echo next",
      "echo x | node 2>&1 | tee log.txt",
      "(echo x | node >out.txt) && echo ok",
      "echo x | node >out.txt && echo ok",
      "echo 'console.log(1)' | node 2>/dev/null && echo next",
      // The `&` of a redirection operator ends nothing.
      'node >&2 -e "x"',
      'node &>log -e "x"',
      'node &>>log -e "x"',
      'node <&0 -e "x"',
      'node >&- -e "x"',
    ]) {
      expectHit(command);
    }
    for (const command of [
      "node scripts/x.mjs 2>&1 | tee log.txt",
      'node scripts/x.mjs >out.txt; echo -e "done"',
      "node scripts/x.mjs 2>/dev/null; python3 scripts/y.py",
    ]) {
      expectPass(command);
    }
  });

  test("inline: a line continuation after a pipe still feeds the interpreter", () => {
    for (const command of [
      "echo 'console.log(1)' | \\\n  node",
      "cat x.js | \\\nnode 2>/dev/null; echo next",
      "echo x | `\n  node",
      "echo x |`\n  node",
      "echo 'console.log(1)' |\n  node",
      "echo console.log(1) | ^\n  node",
      "echo console.log(1) |^\nnode",
    ]) {
      expectHit(command);
    }
    for (const command of [
      "echo x | \\\n  node scripts/x.mjs",
      "echo x | ^\n  node scripts/x.mjs",
      "echo done \\\n  node scripts/x.mjs",
      "echo done \\\n  node",
      "echo done `\n  node",
      "echo done ^\n  node",
    ]) {
      expectPass(command);
    }
  });

  test("inline: `--` with no script still reads standard input", () => {
    for (const command of [
      "echo 'console.log(1)' | node --",
      "echo 'console.log(1)' | node --;",
      "echo x | node -- -",
      "echo 'print(1)' | python3 --",
      // A terminator after a blank ends the command too.
      "echo 'console.log(1)' | node -- && echo ok",
      "echo 'console.log(1)' | node -- ; echo ok",
      "echo 'console.log(1)' | node -- | cat",
      "echo 'print(1)' | python3 -- ; echo ok",
    ]) {
      expectHit(command);
    }
    assert.match(
      check(inlineSource("echo x | node -- -")).failures[0],
      /feeds `node` its program from standard input \(`-`\)/,
    );
    for (const command of [
      "node -- scripts/x.mjs",
      "echo x | node -- scripts/x.mjs",
      "node --",
    ]) {
      expectPass(command);
    }
  });

  test("inline: a backtick glued to a word closes a substitution", () => {
    for (const command of [
      'V=`node --version`\necho -e "v=$V"',
      "echo `node --version` -e x",
      'echo "node is `node --version`" -e',
      "V=`python3 --version`; echo -c",
    ]) {
      expectPass(command);
    }
    for (const command of [
      "x=`echo 'console.log(1)' | node`",
      'x=`node -e "1"`',
      // Glued to the word, the line's last backtick continues nothing.
      "x=`echo 'console.log(1)' | node`\necho done",
    ]) {
      expectHit(command);
    }
    expectHit('pwsh -c "Write-Host `"a`"; exit 1"', "inline-shell-program");
  });

  // Outside an open substitution a backtick opens one, or is a PowerShell
  // escape, and stays part of its word.
  test("inline: a backtick outside a substitution ends nothing", () => {
    for (const command of [
      "cat a | node `pwd`/x.js",
      'cat a | node "`pwd`/x.js"',
      "echo x | node `git rev-parse --show-toplevel`/s.mjs",
      "echo x | python3 `which tool`",
      "echo x | node 2>`mktemp` x.js",
    ]) {
      expectPass(command);
    }
    expectHit("node `-e 'console.log(1)'");
    expectHit("pwsh -NoProfile `-c 'a; b'", "inline-shell-program");
  });

  test("inline: a process substitution is an operand", () => {
    for (const command of [
      "echo x | node <(cmd); echo n",
      "echo x | node >(cmd); echo n",
      "echo x | node <(cmd)",
      "node <(cmd) -e x",
    ]) {
      expectPass(command);
    }
  });

  // Skipped whole through its closing `)` on its own line, which ends no
  // command; a line that ends first ends the walk.
  test("inline: a process substitution as a redirection target or an option's value", () => {
    const lines =
      "\necho one two three four five six seven eight nine ten".repeat(4);
    for (const command of [
      "echo 'console.log(1)' | node > >(cat) x.js",
      "echo x | node 2> >(cat) x.js",
      "echo x | node 2>&1 > >(cat) x.js",
      "node > >(cat); echo -e x",
      'echo x | node 2> >(echo ")"; cat) x.js',
      "echo x | node 2> >(echo a\\); cat) x.js",
      'echo x | node 2> >(echo "a\\")"; cat) x.js',
      "echo x | node 2> >(tee $(date)) x.js",
      "echo x | node 2> >(grep -v '(deprecated)' >&2) x.js",
      "node scripts/x.mjs 2> >(tee err.log >&2)",
      "echo x | node --require <(echo) x.js",
      "echo x | node < <(cmd) x.js",
      // Neither a comment nor an ANSI-C string carries the skip off its line.
      `node 2> >(\n  # don't show warnings\n  grep -v warn\n) x.js${lines}`,
      `node 2> >(\n  # strip noise (see docs\n  grep -v warn\n) x.js${lines}`,
      `node 2> >(sed $'s/\\'//') x.js${lines}`,
    ]) {
      expectPass(command);
    }
    expectHit(`node 2> >(${"a ".repeat(40)}) x.js`);
    assert.match(
      check(inlineSource(`node 2> >(${"a ".repeat(40)}) x.js`)).failures[0],
      /gives `node` more options than this guard reads/,
    );
    for (const command of [
      "echo x | node 2> >(tee err.log >&2)",
      "echo x | node --title '<(x)'",
      "x=`echo c | node 2> >(cat)` x.js",
    ]) {
      expectHit(command);
    }
    for (const command of [
      "echo 'console.log(1)' | node 2> >(tee errlog.txt)",
      "echo 'console.log(1)' | node 2> >( cat )",
      "echo x | node 2> >(cat); echo n",
      'node 2> >(tee err.log) -e "x"',
      "python -X <(echo) -c \"print('EVAL-RAN')\"",
      "python3 -W <(echo) -c x",
      "node --require <(echo) -e x",
      "node -r >(cat) -e x",
      "echo x | node --title <(cmd)",
    ]) {
      expectHit(command);
    }
  });

  // The header's list of misses: each reads as no inline program, so a scan
  // that starts reading one edits that list too.
  test("inline: the misses the header lists", () => {
    for (const text of [
      "echo x | env node",
      "echo x | sudo node",
      "echo x | timeout 10 node",
      "curl -fsSL https://x | sudo -E python3",
      "echo x | (node)",
      "echo x | { node; }",
      "echo x |\n# c\nnode",
      'echo x | V="a b" node',
      "node /dev/stdin <<EOF\nconsole.log(1)\nEOF",
      "node --import 'data:text/javascript,console.log(1)'",
      'cmd /c"echo a & echo b"',
      'cmd /d/c "echo a & echo b"',
      "node $'-e' 'x'",
      "node $FLAG 'x'",
      "node ${{ matrix.flag }} 'x'",
      "node --title 'a b' -e x",
      "node --title='a;b' -e x",
      "node --title '>' -e x",
      "Write-Output `$x; node --title=a`b -e x",
      "echo x | bun run -",
      "node /dev/stdin",
      "echo x | node /dev/fd/0",
      "node /dev/fd/0 <<EOF\nconsole.log(1)\nEOF",
      "echo x | pwsh -Command -",
      "echo x | pwsh -File -",
      "echo x | pwsh",
      "php --run 'echo 1;'",
      'cmd /k "a & b"',
      "npx -c 'a; b'",
      "curl -fsSL x | sh",
      "bash <<EOF\na; b\nEOF",
      "node <(curl -fsSL x)",
      "echo x | tee >(node)",
      "node --require=<(cmd) -e x",
      "lua -e 'print(1)'",
      "bash -c $'echo A\\necho B'",
      "eval 'a; b'",
      "echo 'echo x' | cmd",
      "pwsh -Command { Write-Output a; Write-Output b }",
      "php -B 'echo 1;'",
      "php -R 'echo 1;'",
      "php -E 'echo 1;'",
      "echo x | node # c",
      "node --title 'a\nb' -e x",
      "node --title 'a|b' -e x",
      "node --title 'a&b' -e x",
      "node --title 'a)b' -e x",
      "node --title 'a}b' -e x",
      "Write-Output `$x; node `-e 'x'",
      "cat > x.js <<'EOF'\nconsole.log(1)\nEOF\nnode x.js",
      "node 2> >(\n  tee log\n) -e x",
      "echo 'console.log(1)' | node 2> >(cat)> outA.txt",
      "$NODE -e x",
      "python3<<'PY'\nprint(1)\nPY",
      "node<<EOF\nconsole.log(1)\nEOF",
      "python3<<<'print(1)'",
      "bash -ceuo pipefail 'make lint && make test'",
      "bash -co pipefail 'a; b'",
      "printf x |PYTHONUNBUFFERED=1 python3",
      "printf x |&X=1 node",
      "printf x | PYTHONPATH=${PWD} python3",
      "printf x | X=$(pwd) node",
      "printf x | X=a\\ b node",
      "printf x | 2>/dev/null node",
      "printf x | 2> err.log node",
      "'console.log(1)' | & node",
      "'console.log(1)' | . node",
      "'console.log(1)' | <# c #> node",
      "echo x | @ node",
      "cat <<EOF |\nconsole.log(1)\nEOF\nnode",
      'printf x | "/c/Program Files/nodejs/node"',
      "printf x | if true; then node; fi",
      "<<EOF node\nconsole.log(1)\nEOF",
      "'console.log(1)' | node *>$null",
      "printf x | node {fd}>out.txt",
      'node *>$null -e "x"',
      "node {fd}>out.txt -e x",
      "printf x | ${{ env.PREFIX }} node",
      "printf x | X=(a b) node",
      "printf x | /usr/bin/\\\nnode",
      "'console.log(1)' | `  \nnode",
      "printf x | /c/Program\\ Files/nodejs/node",
    ]) {
      assert.deepEqual(inlinePrograms(text), [], text);
    }
    // Values the step reads from YAML keys other than `run:`.
    passes(
      check(
        workflow(
          `${CHECKOUT}${SETUP}      - env:\n          X: node -e "x"\n        run: echo hi\n      - uses: acme/tool@v1\n        with:\n          script: node -e "x"\n`,
        ),
      ),
    );
    passes(
      check(
        workflow(`${CHECKOUT}${SETUP}      - run: \${{ matrix.cmd }}\n`, {
          head: `${HEAD}    strategy:\n      matrix:\n        cmd:\n          - node -e "x"\n`,
        }),
      ),
    );
    passes(
      check(
        "name: ci\non: push\njobs:\n  call:\n    uses: acme/repo/.github/workflows/x.yml@v1\n",
      ),
    );
  });

  // The header's list of false reds by design: each still fails, and its
  // finding tells the author how to waive it.
  test("inline: by-design false reds", () => {
    for (const [command, rule] of [
      ['echo "see node -e x"'],
      ["# node -e x"],
      ["cat in.json | node --no-warnings scripts/x.mjs"],
      ["Stop-Process -Name node -Force"],
      [
        "uv pip install --python python3.12 -r requirements.txt -c constraints.txt",
      ],
      ['case "$R" in\n  node|bun) npm test ;;\nesac'],
      ['if [[ "$x" =~ (node|python) ]]; then echo y; fi'],
      ["cat >> out.md <<'EOF'\n| Tool | Version |\n| node | 20 |\nEOF"],
      ["bundle exec ruby -Itest test/x.rb"],
      ["sh -c 'npm test' && echo 'done'", "inline-shell-program"],
      ["bash -c 'make' 2>&1 | tee 'build.log'", "inline-shell-program"],
      ['bash -c "make check 2>&1"', "inline-shell-program"],
      ['pwsh -c "& ./x.ps1"', "inline-shell-program"],
      [`bash -c "grep -E 'a|b' f"`, "inline-shell-program"],
      [`${"/a".repeat(140)}/node --version`],
      [`${"A=1 ".repeat(70)}node --version`],
      [`b${"/a".repeat(127)}/node --version`],
      // The look-back crosses line breaks: 256 characters over two lines.
      [`A=${"x".repeat(148)}\nB=${"y".repeat(148)}\nnode --version`],
      ["echo x | node 2> 'a;b' x.js"],
      ["echo x | node 2> >(\n  tee log\n) x.js"],
      ["echo 'it`s'; echo 'console.log(1)' | node `echo x.js`"],
      ["Write-Output `$x; echo 'console.log(1)' | node `echo x.js`"],
      ["printf 'y\\n' | node --run migrate"],
      ["echo y | node --run=migrate"],
      ["echo y | ./python/install.sh"],
      ["cat list.txt | ./node/bin/tool"],
      ["yes | ./php/artisan-wrapper"],
      [
        "git diff | /opt/hostedtoolcache/node/24.11.1/x64/bin/node scripts/check.mjs",
      ],
      ["node <<'JSON' scripts/x.mjs\n{}\nJSON"],
      ["node <<<'{}' scripts/x.mjs"],
      ["node 2<<EOF x.mjs\n{}\nEOF"],
      ["printf x | node <f.js"],
      ["printf x | node >>${GITHUB_OUTPUT} x.js"],
      ["printf x | node 2>$(mktemp) x.js"],
      ["printf x | node 2>a\\;b x.js"],
      ["printf x | X=1\nnode"],
      ["printf x | X=1\\\nnode"],
      ["printf x | X=1;Y=2 node"],
    ]) {
      expectHit(command, rule);
      assert.match(
        check(inlineSource(command)).failures[0],
        /INLINE_EXEMPT with a reason/,
        command,
      );
    }
    // Their neighbours that pass: no pipe, no interpreter-named directory, or
    // a directory named for an interpreter that reads no pipe.
    for (const command of [
      "node --run migrate",
      "./python/install.sh",
      "git diff | /usr/local/bin/node scripts/check.mjs",
      "echo y | ./cmd/tool",
    ]) {
      expectPass(command);
    }
  });

  test("inline: eval flags of the other interpreters", () => {
    for (const command of [
      // An interpreter word matches in any letter case.
      "PYTHON -c x",
      "Node.EXE -e x",
      'python -c "print(1)"',
      'python3 -c "x"',
      "python3.12 -c x",
      'python -Ic "x"',
      'python -c"print(1)"',
      'python -W ignore -c "x"',
      "python -X dev -c x",
      'py -c "print(1)"',
      'py -3 -c "x"',
      "perl -e 'x'",
      "perl -E 'x'",
      "perl -lne 'x'",
      "perl -0777ne 'x'",
      "perl -e'x'",
      "ruby -e 'x'",
      "ruby -ne 'x'",
      "ruby -rjson -e 'x'",
      'deno eval "x"',
      'bun -e "x"',
      'bun --eval "x"',
      'tsx -e "x"',
      'tsx --eval "x"',
      'ts-node -e "x"',
      'ts-node --eval "x"',
      "php -r 'echo 1;'",
      "php -d memory_limit=1G -r 'echo 1;'",
      "osascript -e 'display dialog 1'",
      "pwsh -EncodedCommand AAAA",
      "powershell -enc AAAA",
      "pwsh -e AAAA",
      "pwsh /e AAAA",
      // By design: an option's cluster holding the eval letter counts.
      "perl -MFile::Temp script.pl",
      "ruby -rbundler/setup script.rb",
    ]) {
      expectHit(command);
    }
    for (const command of [
      "python scripts/x.py -c cfg",
      "python -m pytest -c pytest.ini",
      "python -Wignore::DeprecationWarning scripts/x.py",
      "python --version",
      "python3 -V",
      "py scripts/x.py -c cfg",
      "py -m pytest -c pytest.ini",
      "./tool.py -c cfg",
      "perl -v",
      "perl script.pl -e x",
      "ruby -v",
      "ruby script.rb -e x",
      "ruby -E UTF-8 script.rb",
      "deno run scripts/x.ts",
      "deno --version",
      "bun run build -e x",
      "bun install",
      "tsx scripts/x.ts -e x",
      "ts-node scripts/x.ts -e x",
      "ts-node-dev -e x",
      "php scripts/x.php -r x",
      "php -v",
      "osascript scripts/x.scpt -e x",
      "osascript -l JavaScript scripts/x.js",
      'pwsh -NoProfile -ExecutionPolicy "Bypass" -File x.ps1',
    ]) {
      expectPass(command);
    }
  });

  test("inline: a multi-statement shell program", () => {
    for (const command of [
      'bash -c "cd /w && make"',
      "sh -c 'a; b'",
      'bash -lc "a | b"',
      'bash -euo pipefail -c "a; b"',
      'bash -c -o pipefail "a; b"',
      'docker run --rm img sh -c "cd /work && ./smoke.sh"',
      "bash -c '\n  set -e\n  make\n'",
      "bash -c $'a; b'",
      'zsh -c "a; b"',
      'cmd /c "cd x && build.bat"',
      'cmd.exe /d /s /c "a & b"',
      'pwsh -c "a; b"',
      'pwsh -Command "Get-X | Y"',
      'pwsh -NoProfile -co "a; b"',
      'powershell -Command "a; b"',
      'powershell.exe -NoProfile -ExecutionPolicy Bypass -COMMAND "a; b"',
      'pwsh /c "a; b"',
      'pwsh --command "a; b"',
      'pwsh -cwa "a; b"',
      'pwsh -c "\n  a\n  b\n"',
      'powershell -NoProfile "Write-Host a; exit 1"',
      'powershell "a | b"',
      // By design: the quote test reads to the line's last quote, `&` is also
      // PowerShell's call operator (use -File), and any quoted argument counts.
      'bash -c "make" && echo "done; next"',
      'pwsh -c "& ./x.ps1"',
      'pwsh -NoProfile scripts/x.ps1 "a | b"',
    ]) {
      expectHit(command, "inline-shell-program");
    }
    // A prefix of -Command takes the program, so the bare-argument rule does
    // not answer for it.
    assert.match(
      check(inlineSource('pwsh -NoProfile -co "a; b"')).failures[0],
      /hands `pwsh -co` a multi-statement program \(/,
    );
    // One run text can fail both rules.
    const both = inlineSource("node -e \"x\"\nbash -c 'a; b'");
    assert.deepEqual(shape(check(both)), [
      ["inline-interpreter", WF, lineOf(both, "- run: |")],
      ["inline-shell-program", WF, lineOf(both, "- run: |")],
    ]);
    for (const command of [
      "bash -c true",
      "sh -c ./x.sh",
      'bash -c "$CMD"',
      'sh -c "exec /entrypoint.sh"',
      'sudo sh -c "echo deb > /etc/apt/sources.list.d/x.list"',
      "bash .github/scripts/x.sh",
      "bash scripts/x.sh -c foo",
      "docker run --rm img bash /work/.github/scripts/appimage-smoke.sh",
      "bash --version",
      "bash -x scripts/x.sh -c foo",
      "zsh -c true",
      "zsh scripts/x.zsh -c foo",
      "cmd /c build.bat",
      'cmd /c "call build.bat"',
      "cmd /c node scripts/x.mjs",
      "for cmd in a b; do echo; done",
      'cmd="x; y"',
      'pwsh -c "Get-Date"',
      "pwsh -Command ./x.ps1",
      'powershell "Get-Date"',
      'pwsh "C:\\My Scripts\\x.ps1"',
      "pwsh -NoProfile -File scripts/x.ps1 -c foo",
      "pwsh scripts/x.ps1",
      "powershell -NoProfile -ExecutionPolicy Bypass -File ./scripts/cold-start.ps1",
      "pwsh --version",
    ]) {
      expectPass(command);
    }
  });

  test("inline: an interpreter shell", () => {
    const shellStep = (shell) =>
      `      - shell: ${shell}\n        run: echo hi\n`;
    for (const shell of [
      "python",
      "python3 {0}",
      "perl {0}",
      'bash -c "node {0}"',
      'pwsh -Command "node {0}"',
      'cmd /c "python {0}"',
      'bash -c "a; b {0}"',
      "msys2 {0}",
      "zsh {0}",
    ]) {
      const source = workflow(CHECKOUT + SETUP + shellStep(shell));
      assert.deepEqual(
        shape(check(source)),
        [["interpreter-shell", WF, lineOf(source, "- shell:")]],
        shell,
      );
    }
    const node = workflow(CHECKOUT + shellStep("node {0}"));
    assert.deepEqual(shape(check(node)), [
      ["interpreter-shell", WF, lineOf(node, "- shell:")],
      ["setup-node-missing", WF, lineOf(node, "- shell:")],
    ]);
    const twoSteps = "      - run: echo a\n      - run: echo b\n";
    const job = workflow(CHECKOUT + SETUP + twoSteps, {
      head: `${HEAD}    defaults:\n      run:\n        shell: python\n`,
    });
    assert.deepEqual(shape(check(job)), [
      ["interpreter-shell", WF, lineOf(job, "- run: echo a")],
      ["interpreter-shell", WF, lineOf(job, "- run: echo b")],
    ]);
    const top = workflow(CHECKOUT + SETUP + twoSteps, {
      prefix: "defaults:\n  run:\n    shell: python\n",
    });
    assert.deepEqual(
      shape(check(top)).map(([rule]) => rule),
      ["interpreter-shell", "interpreter-shell"],
    );
    const tool = action("    - shell: python\n      run: print(1)\n");
    assert.deepEqual(
      shape(
        check({
          [WF]: workflow(`${CHECKOUT}      - uses: ./.github/actions/tool\n`),
          [ACTION]: tool,
        }),
      ),
      [["interpreter-shell", ACTION, lineOf(tool, "- shell: python")]],
    );
    for (const shell of [
      "bash",
      "sh",
      "pwsh",
      "powershell",
      "cmd",
      "Bash",
      "bash -e {0}",
      "bash --noprofile --norc -eo pipefail {0}",
      "sh -e {0}",
      "/usr/bin/bash -l {0}",
      "pwsh -File {0}",
      "pwsh.exe -File {0}",
      "BASH.EXE {0}",
      "C:\\tools\\Git\\bin\\bash.exe -e {0}",
      `pwsh -command ". '{0}'"`,
      'cmd /D /E:ON /V:OFF /S /C "CALL "{0}""',
    ]) {
      passes(check(workflow(CHECKOUT + SETUP + shellStep(shell))));
    }
    passes(
      check(
        workflow(CHECKOUT + SETUP + shellStep("bash"), {
          head: `${HEAD}    defaults:\n      run:\n        shell: python\n`,
        }),
      ),
    );
  });

  test("inline: actions/github-script", () => {
    for (const uses of [
      "actions/github-script@v8\n        with:\n          script: |\n            core.info('x')\n",
      "Actions/GitHub-Script@v7\n",
      // The runner drops empty path segments, so these are the root action.
      "actions/github-script/@v8\n",
      "actions/github-script//@v8\n",
    ]) {
      const source = workflow(`${CHECKOUT}${SETUP}      - uses: ${uses}`);
      assert.deepEqual(shape(check(source)), [
        ["inline-github-script", WF, lineOf(source, uses.split("\n")[0])],
      ]);
    }
    for (const uses of [
      "actions/checkout@v7",
      "some/github-script-runner@v1",
      // A subpath of the repository is another action.
      "actions/github-script/tools/check@feature",
    ]) {
      passes(check(workflow(`${CHECKOUT}${SETUP}      - uses: ${uses}\n`)));
    }
  });

  test("inline: INLINE_EXEMPT waives one named step, with a reason", () => {
    const key = `${WF}#build#Probe`;
    const named = (name, command) =>
      `      - name: ${name}\n        run: ${command}\n`;
    const probe = workflow(CHECKOUT + SETUP + named("Probe", 'node -e "x"'));
    const line = lineOf(probe, "- name: Probe");
    // An entry waives its step; without one, the finding names that key.
    passes(check(probe, { inlineExempt: new Map([[key, "why"]]) }));
    assert.ok(
      check(probe).failures[0].endsWith(
        `or add \`${key}\` to INLINE_EXEMPT with a reason)`,
      ),
    );
    // An entry whose step no longer fails goes stale.
    assert.deepEqual(
      shape(
        check(
          workflow(CHECKOUT + SETUP + named("Probe", "node scripts/x.mjs")),
          {
            inlineExempt: new Map([[key, "why"]]),
          },
        ),
      ),
      [["inline-exempt-stale", WF, 1]],
    );
    // A blank reason is refused.
    assert.deepEqual(
      shape(check(probe, { inlineExempt: new Map([[key, "  "]]) })),
      [["inline-exempt-reason", WF, 1]],
    );
    // An entry waives only its own step: B still fails.
    const pair = workflow(
      CHECKOUT + SETUP + named("A", 'node -e "x"') + named("B", 'node -e "y"'),
    );
    assert.deepEqual(
      shape(check(pair, { inlineExempt: new Map([[`${WF}#build#A`, "why"]]) })),
      [["inline-interpreter", WF, lineOf(pair, "- name: B")]],
    );
    // An unnamed step: the entry is stale, and the hint asks for a name.
    const unnamed = workflow(`${CHECKOUT}${SETUP}      - run: node -e "x"\n`);
    const unnamedResult = check(unnamed, {
      inlineExempt: new Map([[key, "why"]]),
    });
    assert.deepEqual(shape(unnamedResult), [
      ["inline-exempt-stale", WF, 1],
      ["inline-interpreter", WF, lineOf(unnamed, "- run: node")],
    ]);
    assert.match(
      unnamedResult.failures[1],
      /give the step a unique literal `name:` first/,
    );
    // Two steps share the name: the entry waives no step and is stale.
    const twins = workflow(
      CHECKOUT +
        SETUP +
        named("Probe", 'node -e "x"') +
        named("Probe", "node scripts/x.mjs"),
    );
    assert.deepEqual(
      shape(check(twins, { inlineExempt: new Map([[key, "why"]]) })),
      [
        ["inline-exempt-stale", WF, 1],
        ["inline-interpreter", WF, lineOf(twins, "- name: Probe")],
      ],
    );
    // An expression name is no literal key: stale, and the hint asks for one.
    const expression = workflow(
      CHECKOUT + SETUP + named("${{ matrix.n }}", 'node -e "x"'),
    );
    const expressionResult = check(expression, {
      inlineExempt: new Map([[`${WF}#build#\${{ matrix.n }}`, "why"]]),
    });
    assert.deepEqual(
      shape(expressionResult).map(([rule]) => rule),
      ["inline-exempt-stale", "inline-interpreter"],
    );
    assert.match(expressionResult.failures[1], /unique literal `name:` first/);
    // A composite action's step keys on its action path and name.
    const tool = action(
      '    - name: Probe\n      shell: bash\n      run: python -c "x"\n',
    );
    const files = {
      [WF]: workflow(`${CHECKOUT}      - uses: ./.github/actions/tool\n`),
      [ACTION]: tool,
    };
    assert.deepEqual(shape(check(files)), [
      ["inline-interpreter", ACTION, lineOf(tool, "- name: Probe")],
    ]);
    passes(
      check(files, { inlineExempt: new Map([[`${ACTION}#Probe`, "why"]]) }),
    );
    // An EXEMPT entry waives no inline rule, and goes stale.
    assert.deepEqual(shape(check(probe, { exempt: new Map([[key, "why"]]) })), [
      ["exempt-stale", WF, 1],
      ["inline-interpreter", WF, line],
    ]);
    // The entry waives only inline rules: setup-node-missing still fails.
    const bare = workflow(CHECKOUT + named("Probe", 'node -e "x"'));
    assert.deepEqual(
      shape(check(bare, { inlineExempt: new Map([[key, "why"]]) })),
      [["setup-node-missing", WF, lineOf(bare, "- name: Probe")]],
    );
    // One entry waives both inline rules its step fails.
    const both = workflow(
      `${CHECKOUT}${SETUP}      - name: Probe\n        shell: python\n        run: node -e "x"\n`,
    );
    assert.deepEqual(
      shape(check(both)).map(([rule]) => rule),
      ["inline-interpreter", "interpreter-shell"],
    );
    passes(check(both, { inlineExempt: new Map([[key, "why"]]) }));
  });

  test("inline: INLINE_EXEMPT waives a shell-program or github-script step, and keys only a literal non-empty name", () => {
    const key = `${WF}#build#Probe`;
    const exempt = (site = key) => ({ inlineExempt: new Map([[site, "why"]]) });
    // The shell-program and github-script rules fail bare and pass once their
    // site is waived (the test above covers the other two).
    for (const [step, rule] of [
      [
        "      - name: Probe\n        run: bash -c 'a; b'\n",
        "inline-shell-program",
      ],
      [
        "      - name: Probe\n        uses: actions/github-script@v8\n",
        "inline-github-script",
      ],
    ]) {
      const source = workflow(CHECKOUT + SETUP + step);
      assert.deepEqual(shape(check(source)), [
        [rule, WF, lineOf(source, "- name: Probe")],
      ]);
      passes(check(source, exempt()));
    }
    // A null key waives no step that has no site.
    const nameless = workflow(
      `${CHECKOUT}${SETUP}      - run: node -e "x"\n      - name: Twin\n        run: node -e "y"\n      - name: Twin\n        run: node -e "z"\n`,
    );
    assert.deepEqual(
      shape(check(nameless, exempt(null))).map(([rule]) => rule),
      [
        "inline-interpreter",
        "inline-interpreter",
        "inline-interpreter",
        "inline-exempt-stale",
      ],
    );
    // A reason that is not a string gives none.
    const probe = workflow(
      `${CHECKOUT}${SETUP}      - name: Probe\n        run: node -e "x"\n`,
    );
    assert.deepEqual(
      shape(check(probe, { inlineExempt: new Map([[key, true]]) })),
      [["inline-exempt-reason", WF, 1]],
    );
    // A block-scalar or empty name gives no site: the finding keeps the
    // name-first hint and an entry spelled from that name waives nothing.
    for (const [name, site] of [
      [">-\n          Probe", key],
      ['""', `${WF}#build#`],
    ]) {
      const source = workflow(
        `${CHECKOUT}${SETUP}      - name: ${name}\n        run: node -e "x"\n`,
      );
      const result = check(source, exempt(site));
      assert.deepEqual(
        shape(result).map(([rule]) => rule),
        ["inline-exempt-stale", "inline-interpreter"],
        name,
      );
      assert.match(
        result.failures[0],
        /\(fix: remove the INLINE_EXEMPT entry\)$/,
      );
      assert.match(
        result.failures[1],
        /give the step a unique literal `name:` first/,
      );
    }
  });

  test("inline: a stale entry, an inherited shell and a line break say what to do", () => {
    const lint = `${WF}#build#Lint`;
    const exempt = { inlineExempt: new Map([[lint, "why"]]) };
    const named = (name, command) =>
      `      - name: ${name}\n        run: ${command}\n`;
    const stale = `workflow-node-setup: FAIL ${WF}:1: inline-exempt-stale: the inline exemption for ${lint} waives nothing (fix: remove the INLINE_EXEMPT entry)`;
    // An exempted name carried by two steps, whichever of them fails.
    const crowded = `workflow-node-setup: FAIL ${WF}:1: inline-exempt-stale: the inline exemption for ${lint} waives nothing, as more than one step in its job or action carries that name (fix: give each step that needs the waiver a unique literal \`name:\` and key an entry on it, or remove the entry)`;
    for (const [first, second, failing] of [
      ['python -c "x"', 'python -c "y"', 2],
      ['python -c "x"', "echo fixed", 1],
      ["echo fixed", 'python -c "y"', 1],
    ]) {
      const twins = check(
        workflow(
          CHECKOUT + SETUP + named("Lint", first) + named("Lint", second),
        ),
        exempt,
      );
      assert.equal(twins.failures[0], crowded, `${first} / ${second}`);
      assert.equal(twins.failures.length, 1 + failing);
    }
    // A step that is gone, and twins that fail nothing, keep the stale wording.
    for (const steps of [
      named("Other", 'python -c "x"'),
      named("Lint", "echo a") + named("Lint", "echo b"),
    ]) {
      assert.equal(
        check(workflow(CHECKOUT + SETUP + steps), exempt).failures[0],
        stale,
      );
    }
    // A shell inherited from defaults names whose key sets it.
    const jobPython = `${HEAD}    defaults:\n      run:\n        shell: python {0}\n`;
    const inherited = check(
      workflow(CHECKOUT + SETUP + named("One", "echo hi"), { head: jobPython }),
    );
    for (const [options, owner] of [
      [
        { prefix: "defaults:\n  run:\n    shell: python {0}\n" },
        "the workflow's",
      ],
      [
        {
          prefix: "defaults:\n  run:\n    shell: bash\n",
          head: jobPython,
        },
        "the job's",
      ],
    ]) {
      const failure = check(
        workflow(CHECKOUT + SETUP + named("One", "echo hi"), options),
      ).failures[0];
      assert.ok(
        failure.includes(
          `, inherited from ${owner} \`defaults.run.shell\`, which is not a plain shell`,
        ) &&
          failure.includes(
            `(fix: change ${owner} \`defaults.run.shell\` to a plain shell`,
          ),
        failure,
      );
    }
    const own = check(
      workflow(
        `${CHECKOUT}${SETUP}      - name: One\n        shell: python {0}\n        run: echo hi\n`,
      ),
    );
    const prefix = `workflow-node-setup: FAIL ${WF}:`;
    assert.ok(
      inherited.failures[0].endsWith(
        ": interpreter-shell: job build step 3 runs under `shell: python {0}`, inherited from the job's `defaults.run.shell`, which is not a plain shell (bash, sh, pwsh, powershell, cmd) (fix: change the job's `defaults.run.shell` to a plain shell (one edit for every step that inherits it) and run a script file from the step, or add `.github/workflows/ci.yml#build#One` to INLINE_EXEMPT with a reason)",
      ),
      inherited.failures[0],
    );
    assert.ok(inherited.failures[0].startsWith(prefix));
    assert.ok(
      own.failures[0].endsWith(
        ": interpreter-shell: job build step 3 runs under `shell: python {0}`, which is not a plain shell (bash, sh, pwsh, powershell, cmd) (fix: use a plain shell and run a script file from the step, or add `.github/workflows/ci.yml#build#One` to INLINE_EXEMPT with a reason)",
      ),
      own.failures[0],
    );
    // A name holding a line break gets no site, and every failure is one line.
    const broken = workflow(
      `${CHECKOUT}${SETUP}      - name: "Pro\\nbe"\n        run: python -c "x"\n`,
    );
    const alone = check(broken);
    assert.equal(alone.failures.length, 1);
    assert.match(
      alone.failures[0],
      /give the step a unique literal `name:` that prints on one line, with no control character or unpaired surrogate, first/,
    );
    // An entry keyed on that unique name waives nothing, and prints escaped.
    assert.equal(
      check(broken, {
        inlineExempt: new Map([[`${WF}#build#Pro\nbe`, "why"]]),
      }).failures[0],
      `workflow-node-setup: FAIL ${WF}:1: inline-exempt-stale: the inline exemption for ${WF}#build#ProU+000Abe waives nothing (fix: remove the INLINE_EXEMPT entry)`,
    );
    // A line break in the file path, or an unpaired surrogate in the job id
    // (reachable only through verdict()), is blamed on the file or the job,
    // not the name.
    const pathHint =
      "; or move the file or rename the job so that neither holds a line break, control character or unpaired surrogate, then add the step to INLINE_EXEMPT with a reason)";
    const path = ".github/workflows/c\ni.yml";
    const moved = check({
      [path]: workflow(`${CHECKOUT}${SETUP}${named("Probe", 'node -e "x"')}`),
    });
    assert.equal(moved.failures.length, 1);
    assert.match(
      moved.failures[0],
      /^workflow-node-setup: FAIL \.github\/workflows\/cU\+000Ai\.yml:/,
    );
    assert.ok(moved.failures[0].endsWith(pathHint), moved.failures[0]);
    const job = check(
      workflow(`${CHECKOUT}${SETUP}${named("Probe", 'node -e "x"')}`).replace(
        "  build:",
        `  b${String.fromCharCode(0xd800)}x:`,
      ),
    );
    assert.equal(job.failures.length, 1);
    assert.match(job.failures[0], /: job bU\+D800x step 3 hands `node`/);
    assert.ok(job.failures[0].endsWith(pathHint), job.failures[0]);
    // An unpaired surrogate (YAML text backslash-u-D800) gets no site and
    // prints as its code.
    const lone = workflow(
      `${CHECKOUT}${SETUP}${named(`"Probe${String.fromCharCode(92)}uD800"`, 'node -e "x"')}`,
    );
    const loneResult = check(lone, {
      inlineExempt: new Map([
        [`${WF}#build#Probe${String.fromCharCode(0xd800)}`, "why"],
      ]),
    });
    assert.deepEqual(
      shape(loneResult).map(([rule]) => rule),
      ["inline-exempt-stale", "inline-interpreter"],
    );
    assert.match(loneResult.failures[0], /#build#ProbeU\+D800 waives nothing/);
    assert.match(loneResult.failures[1], /no control character or unpaired/);
    // Other characters hostile() refuses print as their codes too.
    for (const code of [0x0d, 0x2028]) {
      const failure = check(broken, {
        inlineExempt: new Map([
          [`${WF}#build#A${String.fromCharCode(code)}B`, "why"],
        ]),
      }).failures[0];
      assert.equal(
        failure,
        `workflow-node-setup: FAIL ${WF}:1: inline-exempt-stale: the inline exemption for ${WF}#build#A${code === 0x0d ? "U+000D" : "U+2028"}B waives nothing (fix: remove the INLINE_EXEMPT entry)`,
      );
    }
    const keyed = check(broken, {
      inlineExempt: new Map([[`${WF}#build#Pro\nbe`, ""]]),
      exempt: new Map([[`${WF}\n#build`, "why"]]),
    });
    assert.deepEqual(
      shape(keyed).map(([rule]) => rule),
      [
        "inline-exempt-reason",
        "inline-exempt-stale",
        "inline-interpreter",
        "exempt-stale",
      ],
    );
    const breaks = new RegExp(
      `[${String.fromCharCode(0x0a, 0x0d, 0x85, 0x2028, 0x2029)}]`,
    );
    for (const failure of keyed.failures) {
      assert.ok(!breaks.test(failure), failure);
    }
    assert.match(keyed.failures[0], /#build#ProU\+000Abe gives no reason/);
    assert.match(keyed.failures[3], /ci\.ymlU\+000A#build waives nothing/);
  });

  test("inline: an expression is an opaque token", () => {
    expectHit('node -e "${{ steps.x.outputs.code }}"');
    for (const command of [
      "${{ matrix.cmd }}",
      "echo a && ${{ matrix.cmd }}",
      "echo x | node ${{ matrix.script }}",
      'bash -c "${{ matrix.cmd }}"',
      'node ${{ matrix.flag }} "code"',
      "pnpm test --shard=${{ matrix.shard }}/2",
    ]) {
      expectPass(command);
    }
  });

  test("inline: what the arm cannot read fails", () => {
    const options = (count) => `node ${"--x ".repeat(count)}scripts/x.mjs`;
    expectPass(options(31));
    expectHit(options(32));
    assert.match(
      check(inlineSource(options(32))).failures[0],
      /gives `node` more options than this guard reads/,
    );
    // A shell's options before its program count toward the same cap.
    const shellOptions = `bash -c${" -a".repeat(33)}`;
    expectHit(shellOptions);
    assert.match(
      check(inlineSource(shellOptions)).failures[0],
      /gives `bash` more options than this guard reads/,
    );
    const flow = workflow(`${CHECKOUT}${SETUP}      - run: [node, -e, "1"]\n`);
    assert.deepEqual(shape(check(flow)), [
      ["unreadable", WF, lineOf(flow, "- run:")],
    ]);
    const anchored = check(
      workflow(`${CHECKOUT}${SETUP}      - run: node -e "x"\n`, {
        prefix: "env: &shared\n  X: 1\n",
      }),
    );
    assert.equal(anchored.ok, false);
    assert.deepEqual(
      shape(anchored).map(([rule]) => rule),
      ["unreadable"],
    );
    const shell = workflow(
      `${CHECKOUT}${SETUP}      - shell: \${{ matrix.shell }}\n        run: node -e "x"\n`,
    );
    assert.deepEqual(shape(check(shell)), [
      ["unreadable", WF, lineOf(shell, "- shell:")],
    ]);
  });

  test("inline: dense text stays linear", () => {
    // Warm runs measured 0.6-5.8 ms at this size, so a cold run keeps 10x room.
    const N = 10000;
    for (const text of [
      // a walk per word reading every later option
      "node -a ".repeat(N),
      // a program test reading to the line's end per word
      'bash -c "x" '.repeat(N),
      // a bare-argument program test per word
      'pwsh "x" '.repeat(N),
      // a pipe test per word
      "x | node ".repeat(N),
      // a leftward pipe scan across one long glued path
      "/node".repeat(N),
      // an unclosed quote per word, read to the line's end
      'bash -c "x '.repeat(N),
      // a pipe test per word ended by a backtick
      "x=`node` ".repeat(N),
      // a pipe test per word ended by a redirection's terminator
      "| node 2>a; ".repeat(N),
      // a pipe test per word stepping over a line continuation
      "| \\\n node ".repeat(N),
      // a backtick parity read per word on one long line
      "` node -a ".repeat(N),
      // a walk per word reading a shell's options before its program
      `bash -c${" +bash -c".repeat(N)}`,
      // a walk per word reading an unclosed process substitution's body
      "node > >(cat ".repeat(N),
      // a pipe look-back per word, each stopped clean by a `;`, across
      // `NAME=value` words or a glued path
      "A=1 B=2 node; ".repeat(N),
      "/x/node; ".repeat(N),
      // one long option cluster per family, tested once for its letters
      `node -${"e".repeat(20 * N)}!`,
      `bash -${"c".repeat(20 * N)}!`,
    ]) {
      const { elapsed } = timed(() => inlinePrograms(text));
      assert.ok(
        elapsed < LINEAR_BUDGET_MS,
        `${text.slice(0, 12)}: ${elapsed} ms`,
      );
    }
    // Clean, so the scan walks every interpreter word instead of stopping.
    for (const text of ["A=1 B=2 node; ".repeat(N), "/x/node; ".repeat(N)]) {
      assert.deepEqual(inlinePrograms(text), [], text.slice(0, 12));
    }
  });
});

describe("hostile bytes", () => {
  const codes = [0x0d, 0x01, 0x7f, 0x85, 0x9b, 0x2028, 0x2029, 0xfeff];
  for (const code of codes) {
    test(`character ${code.toString(16)} is unreadable`, () => {
      const source = workflow(
        `${CHECKOUT}${SETUP}      - run: node x.mjs # a${String.fromCharCode(code)}b\n`,
      );
      assert.deepEqual(shape(check(source)), [
        ["unreadable", WF, lineOf(source, "node x.mjs")],
      ]);
    });
  }

  test("a leading byte-order mark and CRLF line ends pass", () => {
    passes(check(String.fromCharCode(0xfeff) + PASSING));
    passes(check(PASSING.replace(/\n/g, "\r\n")));
  });

  test("two leading byte-order marks are unreadable through the corpus too", () => {
    const bom = String.fromCharCode(0xfeff);
    assert.deepEqual(shape(check(bom + bom + PASSING)), [
      ["unreadable", WF, 1],
    ]);
    const dir = tree({
      [WF]: Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]),
        Buffer.from(PASSING),
      ]),
      ".node-version": "24\n",
    });
    try {
      const { files, nodeVersion } = readCorpus(dir);
      assert.deepEqual(shape(verdict(files, nodeVersion)), [
        ["unreadable", WF, 1],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("invalid UTF-8 inside a run comment is unreadable, never decoded", () => {
    const line = "      - run: node x.mjs # caf";
    const bytes = (bad) =>
      Buffer.concat([
        Buffer.from(workflow(CHECKOUT + SETUP + line)),
        Buffer.from(bad ? [0xff] : [0x65]),
        Buffer.from("\n"),
      ]);
    for (const bad of [false, true]) {
      const dir = tree({ [WF]: bytes(bad), ".node-version": "24\n" });
      try {
        const { files, nodeVersion } = readCorpus(dir);
        const result = verdict(files, nodeVersion);
        if (bad) assert.deepEqual(shape(result), [["unreadable", WF, 1]]);
        else passes(result);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

describe("YAML shapes the reader accepts", () => {
  test("indentless sequences", () => {
    passes(
      check(`name: ci
on: push
jobs:
  build:
    runs-on: x
    timeout-minutes: 10
    steps:
    - uses: actions/checkout@v7
    - uses: actions/setup-node@v7.1.0
      with:
        node-version-file: .node-version
    - run: node x.mjs
`),
    );
  });

  test("one document between --- and ...; a second document is unreadable", () => {
    passes(check(`---\n${PASSING}...\n`));
    const source = `${PASSING}---\nname: other\n`;
    assert.deepEqual(shape(check(source)), [
      ["unreadable", WF, lineOf(source, "---")],
    ]);
  });

  test("multi-line plain and quoted scalars", () => {
    passes(
      check(
        workflow(`${CHECKOUT}${SETUP}      - name: "Run the
          script"
        if: github.event_name == 'push' &&
          github.ref == 'refs/heads/master'
        run: node x.mjs
`),
      ),
    );
  });

  test("block scalar indentation indicators", () => {
    for (const header of ["|2", "|-2", ">2", "|2+", ">-"]) {
      passes(
        check(
          workflow(
            `${CHECKOUT}${SETUP}      - run: ${header}\n            node x.mjs\n`,
          ),
        ),
      );
    }
  });

  test("block scalars keep YAML's chomping", () => {
    const valueOf = (source) =>
      parseWorkflow(source, "f.yml").entries.get("k").value;
    for (const style of ["|", ">"]) {
      for (const [chomp, beforeKey, atEnd, unterminated, empty] of [
        ["-", "x", "x", "x", ""],
        ["", "x\n", "x\n", "x\n", ""],
        ["+", "x\n\n\n", "x\n", "x\n", "\n"],
      ]) {
        const h = style + chomp;
        assert.equal(valueOf(`k: ${h}\n  x\n\n\nz: 1\n`), beforeKey, h);
        assert.equal(valueOf(`k: ${h}\n  x\n`), atEnd, `${h} at the end`);
        assert.equal(
          valueOf(`k: ${h}\n  x`),
          unterminated,
          `${h} unterminated`,
        );
        assert.equal(valueOf(`k: ${h}\n\nz: 1\n`), empty, `${h} empty`);
      }
    }
    assert.equal(valueOf("k: >\n  a\n  b\n"), "a b\n");
  });

  test("a U+00A0 is content in plain, quoted, key and flow text; blanks and TABs trim", () => {
    const nbsp = String.fromCharCode(0xa0);
    const parsed = (source) => parseWorkflow(source, "f.yml").entries;
    const valueOf = (source) => parsed(source).get("k").value;
    assert.equal(valueOf(`k: a${nbsp} \t\n`), `a${nbsp}`);
    assert.equal(valueOf(`k: a${nbsp} # c\n`), `a${nbsp}`);
    assert.equal(valueOf(`k: ${nbsp}a\n`), `${nbsp}a`);
    assert.equal(valueOf(`k: "a${nbsp} \n  ${nbsp}b"\n`), `a${nbsp} ${nbsp}b`);
    assert.deepEqual([...parsed(`k${nbsp}: 1\n`).keys()], [`k${nbsp}`]);
    assert.throws(
      () => parseWorkflow(`k: [a]${nbsp}\n`, "f.yml"),
      /content after a flow collection/,
    );
    assert.equal(valueOf("k: a \t\n"), "a");
    assert.equal(valueOf('k: "a \t\n  \t b"\n'), "a b");
    assert.equal(valueOf("k: [a] \t\n"), "[a]");
    assert.deepEqual([...parsed("k \t: 1\n").keys()], ["k"]);
  });

  // Expected values are yaml@2.9.1's: a fold trims only literal blanks.
  test("an escaped blank before a quoted line fold is content", () => {
    const valueOf = (source) =>
      parseWorkflow(source, "f.yml").entries.get("k").value;
    for (const [source, want] of [
      ['k: "a\\x20\n  b"\n', "a  b"],
      ['k: "a\\t\n  b"\n', "a\t b"],
      ['k: "a\\ \n  b"\n', "a  b"],
      ['k: "a\\t  \n  b"\n', "a\t b"],
      ['k: "a\\x20 \t\n  b"\n', "a  b"],
      ['k: "a\\u0020\n\n  b"\n', "a \nb"],
      ['k: "a \n  b"\n', "a b"],
      ['k: "a\t\n  b"\n', "a b"],
      ['k: "a\\x20\\\n  b"\n', "a b"],
    ]) {
      assert.equal(valueOf(source), want, source);
    }
    const source = workflow(
      `${CHECKOUT}      - run: "MODE=x\\x5C\\x20\n          ./x.mjs"\n`,
    );
    assert.deepEqual(shape(check(source)), [
      ["setup-node-missing", WF, lineOf(source, "- run:")],
    ]);
  });

  test("balanced flow values, quoted brackets and multi-line flow are opaque text", () => {
    passes(
      check(
        workflow(
          `${CHECKOUT}${SETUP}      - env: {A: 1, B: "x]}", C: 'it''s [a'}\n        run: node x.mjs\n`,
          {
            head: `${HEAD}    needs: [a, [b, c]] # trailing comment\n    if: contains(fromJSON('["a", "b"]'), github.ref)\n    strategy:\n      matrix:\n        shard: [1,\n          2]\n`,
          },
        ),
      ),
    );
  });

  test("a ' #' inside a quoted flow value is text, outside one a comment", () => {
    passes(
      check(
        workflow(
          `${CHECKOUT}${SETUP}      - env: {LABEL: "release #42"} # cut here\n        run: node x.mjs\n`,
          { head: `${HEAD}    needs: ['a #b', "c #d"]\n` },
        ),
      ),
    );
    const source = workflow(CHECKOUT + SETUP + NODE, {
      head: `${HEAD}    needs: [a #b]\n`,
    });
    assert.deepEqual(shape(check(source)), [
      ["unreadable", WF, lineOf(source, "needs: [a #b]")],
    ]);
  });

  test("a comment inside a multi-line flow collection ends only its line", () => {
    for (const needs of [
      "[build, # first\n      test]",
      "[build,\n      # why\n      test]",
    ]) {
      passes(
        check(
          workflow(CHECKOUT + SETUP + NODE, {
            head: `${HEAD}    needs: ${needs}\n`,
          }),
        ),
      );
    }
    const source = workflow(CHECKOUT + SETUP + NODE, {
      head: `${HEAD}    needs: [build, # first\n      test\n`,
    });
    assert.deepEqual(shape(check(source)), [
      ["unreadable", WF, lineOf(source, "needs: [build")],
    ]);
  });

  test("* and & mid-value are text", () => {
    const result = check(
      workflow(`${CHECKOUT}      - run: rm -rf *dist a&b\n`),
    );
    passes(result);
    assert.deepEqual(result.nodeJobs, []);
  });

  test("content after a dash keeps its real column", () => {
    passes(
      check(
        workflow(`      -   uses: actions/checkout@v7
      -   uses: actions/setup-node@v7.1.0
          with:
            node-version-file: .node-version
      -   run: node x.mjs
`),
      ),
    );
  });

  test("TABs inside block content past its indent", () => {
    passes(
      check(
        workflow(
          `${CHECKOUT}${SETUP}      - run: |\n          cat <<-EOF\n          \t\techo a\n          \tEOF\n`,
        ),
      ),
    );
  });

  test("anchors and aliases inside run text are text", () => {
    passes(
      check(
        workflow(
          `${CHECKOUT}      - run: |\n          echo &a *b\n          x <<: y\n`,
        ),
      ),
    );
  });

  test("a plain value's ' #' starts a comment even after a quote", () => {
    const result = check(
      workflow(`${CHECKOUT}      - run: echo 'a #b; node x'\n`),
    );
    passes(result);
    assert.deepEqual(result.nodeJobs, []);
  });

  test("matrix, aggregator, continue-on-error install and node-free jobs", () => {
    const source = `name: ci
on: push
jobs:
  matrix:
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2]
    runs-on: \${{ matrix.platform }}
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v7
      - name: Install pnpm
        uses: pnpm/action-setup@v6.1.1
      - name: Install Node
        uses: actions/setup-node@v7.1.0
        with:
          node-version-file: .node-version
          cache: pnpm
      - run: pnpm test --shard=\${{ matrix.shard }}/2
  build:
    needs: [checks, vitest]
    if: always()
    runs-on: ubuntu-26.04
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
          sparse-checkout: scripts
      - name: Install Node
        uses: actions/setup-node@v7.1.0
        with:
          node-version-file: .node-version
      - name: Require every frontend job to succeed
        env:
          NEEDS_JSON: \${{ toJSON(needs) }}
        run: node scripts/check-needs-success.mjs
  advisory:
    runs-on: ubuntu-26.04
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v7
      - name: Install pnpm
        continue-on-error: true
        uses: pnpm/action-setup@v6.1.1
      - name: Install Node
        continue-on-error: true
        uses: actions/setup-node@v7.1.0
        with:
          node-version-file: .node-version
          cache: pnpm
      - name: Install dependencies
        continue-on-error: true
        run: pnpm install --frozen-lockfile
  bump:
    if: \${{ !github.event.release.prerelease }}
    runs-on: ubuntu-26.04
    timeout-minutes: 5
    steps:
      - run: |
          curl -fsSL -o /tmp/x.dmg "$URL"
`;
    const result = check(source);
    passes(result);
    assert.deepEqual(result.nodeJobs, [
      `${WF}#advisory`,
      `${WF}#build`,
      `${WF}#matrix`,
    ]);
    assert.equal(result.timedJobs, 4);
  });
});

describe("job-timeout", () => {
  test("missing, out-of-range, quoted, float, expression or step-level bounds fail", () => {
    const heads = [
      "    runs-on: x\n",
      "    runs-on: x\n    timeout-minutes: 0\n",
      "    runs-on: x\n    timeout-minutes: 361\n",
      '    runs-on: x\n    timeout-minutes: "10"\n',
      "    runs-on: x\n    timeout-minutes: 10.5\n",
      "    runs-on: x\n    timeout-minutes: 010\n",
      "    runs-on: x\n    timeout-minutes: ${{ matrix.t }}\n",
      "    runs-on: x\n    Timeout-Minutes: 10\n",
    ];
    for (const head of heads) {
      assert.deepEqual(
        shape(check(workflow(CHECKOUT + SETUP + NODE, { head }))),
        [["job-timeout", WF, 4]],
        head,
      );
    }
    const stepOnly = workflow(
      `${CHECKOUT}${SETUP}      - run: node x.mjs\n        timeout-minutes: 10\n`,
      { head: "    runs-on: x\n" },
    );
    assert.deepEqual(shape(check(stepOnly)), [["job-timeout", WF, 4]]);
    assert.match(
      check(stepOnly).failures[0],
      /\(fix: add a job-level `timeout-minutes: <minutes>` beside runs-on, bounded from measured durations\)$/,
    );
  });

  test("1, 10 and 360 are bounds", () => {
    for (const minutes of ["1", "10", "360"]) {
      const result = check(
        workflow(CHECKOUT + SETUP + NODE, {
          head: `    runs-on: x\n    timeout-minutes: ${minutes}\n`,
        }),
      );
      passes(result);
      assert.equal(result.timedJobs, 1);
    }
  });

  test("a reusable-workflow caller job needs no bound and no steps", () => {
    const result = check(
      `${PASSING}  call:\n    uses: ./.github/workflows/reuse.yml\n`,
    );
    passes(result);
    assert.equal(result.timedJobs, 1);
  });

  test("a job with both uses and steps, or neither, is unreadable", () => {
    const both = workflow(CHECKOUT, {
      head: `${HEAD}    uses: ./.github/workflows/reuse.yml\n`,
    });
    assert.deepEqual(shape(check(both)), [["unreadable", WF, 4]]);
    const neither = `name: ci\non: push\njobs:\n  build:\n${HEAD}`;
    const result = check(neither);
    assert.deepEqual(shape(result), [["unreadable", WF, 4]]);
    assert.match(result.failures[0], /job build has no steps/);
  });
});

describe("composite and container jobs", () => {
  const nodeAction = action("    - shell: bash\n      run: node tool.mjs\n");
  const setupAction = action(
    "    - uses: actions/setup-node@v7.1.0\n      with:\n        node-version-file: .node-version\n    - shell: bash\n      run: node tool.mjs\n",
  );
  const call = "      - uses: ./.github/actions/tool\n";

  test("composite-node at an action that runs node without its own setup", () => {
    const files = {
      [WF]: workflow(CHECKOUT + SETUP + call),
      [ACTION]: nodeAction,
    };
    assert.deepEqual(shape(check(files)), [
      ["composite-node", ACTION, lineOf(nodeAction, "- shell: bash")],
    ]);
    passes(
      check(files, {
        exempt: new Map([[ACTION, "runs on the caller's Node"]]),
      }),
    );
  });

  test("the caller of such an action still needs its own setup-node", () => {
    const source = workflow(CHECKOUT + call);
    const result = check(
      { [WF]: source, [ACTION]: nodeAction },
      { exempt: new Map([[ACTION, "runs on the caller's Node"]]) },
    );
    assert.deepEqual(shape(result), [
      ["setup-node-missing", WF, lineOf(source, "./.github/actions/tool")],
    ]);
  });

  test("an action that sets Node up counts as setup for later steps", () => {
    const files = {
      [WF]: workflow(CHECKOUT + call + NODE),
      [ACTION]: setupAction,
    };
    passes(check(files));
    const conditional = workflow(
      `${CHECKOUT}${call}        if: always()\n${NODE}`,
    );
    assert.deepEqual(
      shape(check({ [WF]: conditional, [ACTION]: setupAction })).map(
        ([rule]) => rule,
      ),
      ["setup-node-missing"],
    );
  });

  test("a JavaScript or Docker local action is skipped", () => {
    for (const runs of [
      "  using: node20\n  main: index.js\n",
      "  using: docker\n  image: Dockerfile\n",
    ]) {
      const result = check({
        [WF]: workflow(CHECKOUT + call),
        [ACTION]: `name: tool\nruns:\n${runs}`,
      });
      passes(result);
      assert.deepEqual(result.nodeJobs, []);
    }
  });

  test("a local action outside the corpus or spelled with backslashes is unreadable", () => {
    for (const target of [
      "./.github/actions/missing",
      "./tools/action",
      ".\\.github\\actions\\tool",
    ]) {
      const source = workflow(`${CHECKOUT}      - uses: ${target}\n`);
      assert.deepEqual(shape(check(source)), [
        ["unreadable", WF, lineOf(source, target)],
      ]);
    }
  });

  test("container-node, waived only by an exemption", () => {
    const head = `${HEAD}    container: node:24\n`;
    const source = workflow(CHECKOUT + NODE, { head });
    assert.deepEqual(shape(check(source)), [
      ["container-node", WF, lineOf(source, "- run: node")],
    ]);
    passes(check(source, { exempt: new Map([[SITE, "the image pins Node"]]) }));
    passes(check(workflow(CHECKOUT + SETUP + NODE, { head })));
    const unbounded = workflow(CHECKOUT + NODE, {
      head: "    runs-on: x\n    container: node:24\n",
    });
    assert.deepEqual(
      shape(
        check(unbounded, { exempt: new Map([[SITE, "the image pins Node"]]) }),
      ),
      [["job-timeout", WF, 4]],
    );
  });

  test("an exemption never waives a setup-node mistake", () => {
    const source = workflow(CHECKOUT + SETUP.replace("@v7.1.0", "") + NODE, {
      head: `${HEAD}    container: node:24\n`,
    });
    assert.deepEqual(
      shape(
        check(source, { exempt: new Map([[SITE, "the image pins Node"]]) }),
      ).map(([rule]) => rule),
      ["setup-node-form"],
    );
  });

  test("exempt-stale and exempt-reason", () => {
    assert.deepEqual(
      shape(check(PASSING, { exempt: new Map([[SITE, "why"]]) })),
      [["exempt-stale", WF, 1]],
    );
    const source = workflow(CHECKOUT + NODE, {
      head: `${HEAD}    container: node:24\n`,
    });
    assert.deepEqual(
      shape(check(source, { exempt: new Map([[SITE, "  "]]) })),
      [["exempt-reason", WF, 1]],
    );
  });

  test("an exemption keeps a later node step that runs past a fail-open setup", () => {
    const failOpen =
      "      - id: node\n        continue-on-error: true\n        uses: actions/setup-node@v7.1.0\n        with:\n          node-version-file: .node-version\n";
    const source = workflow(
      `${CHECKOUT}${NODE}${failOpen}      - name: Later\n        run: node later.mjs\n`,
      { head: `${HEAD}    container: node:24\n` },
    );
    const exempt = new Map([[SITE, "the image pins Node"]]);
    assert.deepEqual(shape(check(source, { exempt })), [
      ["setup-node-missing", WF, lineOf(source, "- name: Later")],
    ]);
    assert.deepEqual(
      shape(check(source)).map(([rule]) => rule),
      ["container-node", "setup-node-missing"],
    );
  });
});

describe("corpus and unreadable input", () => {
  test("node-version-file: missing, two lines or not a version", () => {
    for (const nodeVersion of [
      new Error("ENOENT"),
      "24\n25\n",
      "lts/*\n",
      "",
    ]) {
      assert.deepEqual(shape(check(PASSING, { nodeVersion })), [
        ["node-version-file", ".node-version", 1],
      ]);
    }
    for (const nodeVersion of ["24", "v24.1.0\n", "24.18.1\r\n"]) {
      passes(check(PASSING, { nodeVersion }));
    }
  });

  test("empty-corpus when no workflow file exists", () => {
    const result = check({
      [ACTION]: action("    - shell: bash\n      run: echo hi\n"),
    });
    assert.deepEqual(shape(result), [["empty-corpus", ".github/workflows", 1]]);
  });

  test("structures outside the subset are unreadable at their line", () => {
    const cases = {
      "duplicate key": [
        PASSING.replace(HEAD, `${HEAD}    runs-on: y\n`),
        "runs-on: y",
      ],
      anchor: [
        workflow(`      - uses: &co actions/checkout@v7\n${SETUP}${NODE}`),
        "&co",
      ],
      alias: [workflow(`${CHECKOUT}${SETUP}      - run: *cmd\n`), "*cmd"],
      "anchor and alias in a flow mapping": [
        workflow(
          `${CHECKOUT}${SETUP}      - env: {A: &value hello, B: *value}\n        run: echo hi\n`,
        ),
        "&value",
      ],
      "alias as a flow step's run": [
        workflow(`${CHECKOUT}${SETUP}      - {run: *n}\n`),
        "*n",
      ],
      "alias in a flow sequence": [
        workflow(CHECKOUT + SETUP + NODE, {
          head: `${HEAD}    needs: [main,\n      *other]\n`,
        }),
        "needs: [",
      ],
      "tag in a flow mapping": [
        workflow(
          `${CHECKOUT}${SETUP}      - env: {a: !!str x}\n        run: echo hi\n`,
        ),
        "!!str",
      ],
      "tag in a flow sequence": [
        workflow(CHECKOUT + SETUP + NODE, {
          head: `${HEAD}    needs: [!tag x]\n`,
        }),
        "needs: [",
      ],
      "merge key": [PASSING.replace(HEAD, `${HEAD}    <<: x\n`), "<<: x"],
      tag: [
        workflow(`${CHECKOUT}${SETUP}      - run: !!str node x\n`),
        "!!str",
      ],
      "flow steps": [
        workflow("", { head: `${HEAD}    steps: [{ run: node x }]\n` }).replace(
          "    steps:\n",
          "",
        ),
        "steps: [",
      ],
      "flow with": [
        workflow(
          `${CHECKOUT}      - uses: actions/setup-node@v7.1.0\n        with: { node-version-file: .node-version }\n${NODE}`,
        ),
        "with: {",
      ],
      "TAB indentation": [
        PASSING.replace("    timeout-minutes", "\ttimeout-minutes"),
        "timeout-minutes",
      ],
      "': ' in a plain value": [
        workflow(`${CHECKOUT}      - run: echo a: b\n`),
        "echo a: b",
      ],
      directive: [`%YAML 1.2\n---\n${PASSING}`, "%YAML"],
      "unterminated quote": [
        workflow(`${CHECKOUT}      - run: "node x\n`),
        'run: "node',
      ],
      "uses and run": [
        workflow("      - uses: actions/checkout@v7\n        run: node x\n"),
        "- uses",
      ],
      "sequence jobs": ["name: ci\non: push\njobs:\n  - build\n", "jobs:"],
      "unterminated flow sequence": [
        workflow(CHECKOUT + SETUP + NODE, {
          head: `${HEAD}    needs: [main\n`,
        }),
        "needs: [main",
      ],
      "unterminated flow mapping": [
        workflow(
          `${CHECKOUT}${SETUP}      - env: {a: 1\n        run: node x.mjs\n`,
        ),
        "env: {a",
      ],
      "unterminated quote in a flow value": [
        workflow(CHECKOUT + SETUP + NODE, {
          head: `${HEAD}    needs: ['main]\n`,
        }),
        "needs: [",
      ],
      "mismatched flow brackets": [
        workflow(CHECKOUT + SETUP + NODE, { head: `${HEAD}    needs: [a}\n` }),
        "needs: [",
      ],
      "content after a flow collection": [
        workflow(CHECKOUT + SETUP + NODE, {
          head: `${HEAD}    needs: [a] b\n`,
        }),
        "needs: [",
      ],
    };
    for (const [label, [source, needle]] of Object.entries(cases)) {
      const result = check(source);
      assert.deepEqual(
        shape(result),
        [["unreadable", WF, lineOf(source, needle)]],
        label,
      );
      if (label.startsWith("flow"))
        assert.match(result.failures[0], /flow-style/);
      else assert.doesNotMatch(result.failures[0], /flow-style/, label);
    }
  });

  test("`&`, `*` and `!` inside a flow value's quotes or plain words stay readable", () => {
    passes(
      check(
        workflow(
          `${CHECKOUT}${SETUP}      - env: {A: "&v", B: a&b, C: x*y, D: '*q', E: [ "*", '&' ]}\n        run: node x.mjs\n`,
        ),
      ),
    );
    passes(
      check(
        workflow(
          `${CHECKOUT}${SETUP}      - env: {A: "!x", B: a!b}\n        run: node x.mjs\n`,
        ),
      ),
    );
  });

  test("a read error or a non-workflow path is unreadable", () => {
    assert.deepEqual(shape(check({ [WF]: new Error("EACCES") })), [
      ["unreadable", WF, 1],
    ]);
    assert.deepEqual(
      shape(check({ [WF]: PASSING, ".github/other.yml": PASSING })),
      [["unreadable", ".github/other.yml", 1]],
    );
  });

  test("parseWorkflow throws on unsupported input and returns a node tree", () => {
    assert.throws(() => parseWorkflow("a: &x 1\n", "f.yml"), /anchors/);
    assert.throws(() => parseWorkflow(42, "f.yml"), /not text/);
    const doc = parseWorkflow(PASSING, WF);
    assert.equal(doc.kind, "map");
    assert.equal(doc.entries.get("jobs").entries.get("build").kind, "map");
  });

  test("readCorpus decodes, keeps a byte-order mark for the parser to strip, and finds actions", () => {
    const dir = tree({
      [WF]: Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(
          workflow(
            `${CHECKOUT}${SETUP}      - uses: ./.github/actions/tool\n`,
          ).replace(/\n/g, "\r\n"),
        ),
      ]),
      [ACTION]: action("    - shell: bash\n      run: echo hi\n"),
      ".github/actions/tool/README.md": "not an action\n",
      ".node-version": "24\n",
    });
    try {
      const corpus = readCorpus(dir);
      assert.deepEqual([...corpus.files.keys()], [ACTION, WF]);
      passes(verdict(corpus.files, corpus.nodeVersion));
      const failing = readCorpus(dir, (path) => {
        if (path.endsWith("ci.yml"))
          throw new Error("EACCES: permission denied");
        return readFileSync(path);
      });
      assert.deepEqual(shape(verdict(failing.files, failing.nodeVersion)), [
        ["unreadable", WF, 1],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // YAML breaks a line at a lone CR, so `true\` CR then `node --version` is
  // two commands; normalizing CRLF first would glue them into one word.
  test("a carriage return outside a CRLF line ending is unreadable", () => {
    const cr = String.fromCharCode(13);
    const source = `on: push\njobs:\n  demo:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - run: "true\\${cr}${cr}\n          node --version"\n`;
    assert.deepEqual(shape(check(source)), [["unreadable", WF, 7]]);
    const dir = tree({ [WF]: source, ".node-version": "24\n" });
    try {
      const corpus = readCorpus(dir);
      assert.deepEqual(shape(verdict(corpus.files, corpus.nodeVersion)), [
        ["unreadable", WF, 7],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // YAML takes a spaces-and-TAB line as content that sets a block scalar's
  // indent, so the less-indented `# last'` line below stays in the run.
  test("a TAB-holding first line sets a block scalar's indent", () => {
    const tab = String.fromCharCode(9);
    const source = workflow(
      `${CHECKOUT}      - run: |\n${" ".repeat(10)}${tab}\n            echo 'first\n          # last'; node --version\n`,
    );
    assert.deepEqual(shape(check(source)), [
      ["setup-node-missing", WF, lineOf(source, "- run: |")],
    ]);
  });

  // A key regex whose blank run two quantifiers share would stall the guards job.
  test("a long blank run in a plain scalar stays linear", () => {
    const source = `a${" ".repeat(100000)}b`;
    const { result, elapsed } = timed(() => parseWorkflow(source, "f.yml"));
    assert.equal(result.kind, "scalar");
    assert.equal(result.value, source);
    assert.ok(elapsed < LINEAR_BUDGET_MS, `${elapsed} ms`);
  });

  // Re-trimming the whole value at each line break would stall the guards job.
  test("a long blank run before a quoted line break stays linear", () => {
    const blanks = " ".repeat(100000);
    const { result, elapsed } = timed(() =>
      parseWorkflow(`k: "a${blanks}b\n  c"\n`, "f.yml"),
    );
    assert.equal(result.entries.get("k").value, `a${blanks}b c`);
    assert.ok(elapsed < LINEAR_BUDGET_MS, `${elapsed} ms`);
  });

  // A blank trim retried at every blank of a run it can't strip would stall it.
  test("a long blank run before a closing U+00A0 stays linear", () => {
    const nbsp = String.fromCharCode(0xa0);
    const blanks = " ".repeat(100000);
    const { result, elapsed } = timed(() =>
      parseWorkflow(`k${blanks}${nbsp}: a${blanks}${nbsp}\n`, "f.yml"),
    );
    assert.equal(
      result.entries.get(`k${blanks}${nbsp}`).value,
      `a${blanks}${nbsp}`,
    );
    assert.ok(elapsed < LINEAR_BUDGET_MS, `${elapsed} ms`);
  });

  // Re-scanning the value per continuation line would stall the guards job.
  test("a quoted value over many lines stays linear", () => {
    const { result, elapsed } = timed(() =>
      parseWorkflow(`k: "a\n${"  b\n".repeat(60000)}  c"\n`, "f.yml"),
    );
    assert.equal(result.entries.get("k").value, `a${" b".repeat(60000)} c`);
    assert.ok(elapsed < MANY_LINES_BUDGET_MS, `${elapsed} ms`);
  });

  // A trailing-slash trim retried at every slash would stall the guards job.
  test("a long slash run in a local action path stays linear", () => {
    const source = workflow(
      `${CHECKOUT}      - uses: ./.github/actions/x${"/".repeat(100000)}y\n`,
    );
    const { result, elapsed } = timed(() => check(source));
    assert.deepEqual(shape(result), [
      ["unreadable", WF, lineOf(source, "- uses: ./.github/actions/x")],
    ]);
    assert.ok(elapsed < LINEAR_BUDGET_MS, `${elapsed} ms`);
  });

  test("readCorpus throws when the workflows directory is missing", () => {
    const dir = tree({ ".node-version": "24\n" });
    try {
      assert.throws(() => readCorpus(dir), /ENOENT/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI", () => {
  // An allowlisted environment, so nothing of the caller's (a CI GITHUB_OUTPUT
  // among it) reaches the child.
  const childEnv = (root) => {
    const env = { GD_WORKFLOW_NODE_ROOT: root };
    for (const key of [
      "PATH",
      "SystemRoot",
      "WINDIR",
      "TEMP",
      "TMP",
      "HOME",
      "USERPROFILE",
    ]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    return env;
  };
  const run = (root, script = SCRIPT) =>
    spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: childEnv(root),
    });

  // The link targets a copy inside the temp tree, so removing the tree can
  // never reach the repository's scripts.
  test("the script runs when reached through a linked directory", () => {
    const dir = tree({
      [WF]: workflow(CHECKOUT + NODE),
      ".node-version": "24\n",
      [`real/${basename(SCRIPT)}`]: readFileSync(SCRIPT),
    });
    try {
      const link = join(dir, "linked");
      symlinkSync(join(dir, "real"), link, "junction");
      const result = run(dir, join(link, basename(SCRIPT)));
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /setup-node-missing/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a passing tree exits 0 with the OK line", () => {
    const dir = tree({ [WF]: PASSING, ".node-version": "24\n" });
    try {
      const result = run(dir);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.stdout,
        "workflow-node-setup: OK 1 jobs run node, each after setup-node from .node-version; 1 jobs carry timeout-minutes; 1 run steps read for inline interpreter programs (1 files)\n",
      );
      assert.equal(result.stderr, "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failing tree exits 1 with FAIL lines on stderr", () => {
    const dir = tree({
      [WF]: workflow(CHECKOUT + NODE),
      ".node-version": "24\n",
    });
    try {
      const result = run(dir);
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        /^workflow-node-setup: FAIL \.github\/workflows\/ci\.yml:9: setup-node-missing: /,
      );
      assert.equal(result.stdout, "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an inline program exits 1 with its FAIL line on stderr", () => {
    const dir = tree({
      [WF]: workflow(`${CHECKOUT}${SETUP}      - run: node -e "x"\n`),
      ".node-version": "24\n",
    });
    try {
      const result = run(dir);
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        /^workflow-node-setup: FAIL \.github\/workflows\/ci\.yml:\d+: inline-interpreter: /,
      );
      assert.equal(result.stdout, "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing root exits 1", () => {
    const dir = tree({});
    rmSync(dir, { recursive: true, force: true });
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /^workflow-node-setup: FAIL \.github\/workflows:1: unreadable: /,
    );
  });
});

// Removes the setup-node step from frontend.yml's `build` job only: the search
// stops at the next line indented two spaces or less, so a later job's setup
// is never the one removed, and a build without one fails here.
function withoutBuildSetup(text) {
  const start = text.indexOf("\n  build:\n");
  assert.ok(start >= 0, "frontend.yml has no build job");
  const next = text.slice(start + 1).search(/\n {0,2}[^\s#]/);
  const end = next < 0 ? text.length : start + next + 2;
  const block = text.slice(start, end);
  const setup =
    /\n {6}- (?:[^\n]*\n(?: {8}(?!uses:)[^\n]*\n)* {8})?uses: actions\/setup-node@[^\n]*\n(?: {8,}[^\n]*\n)*/;
  assert.match(block, setup, "build has no setup-node step");
  return text.slice(0, start) + block.replace(setup, "\n") + text.slice(end);
}

describe("real tree", () => {
  const SITES = [
    "appimage-check.yml#appimage",
    "changelog.yml#fragment",
    "frontend.yml#build",
    "frontend.yml#checks",
    "frontend.yml#vitest",
    "quality.yml#advisory",
    "quality.yml#guards",
    "release.yml#notes",
    "release.yml#release",
    "rust-tests.yml#gate",
    "site.yml#build",
  ].map((site) => `.github/workflows/${site}`);

  test("real tree: every job is bounded and every node job sets Node up", () => {
    const { files, nodeVersion } = readCorpus(ROOT);
    const result = verdict(files, nodeVersion);
    assert.deepEqual(result.failures, []);
    assert.ok(result.files >= 1);
    assert.equal(result.files, files.size);
    assert.ok(result.runSteps >= 1);
    for (const site of SITES) assert.ok(result.nodeJobs.includes(site), site);
  });

  test("real tree: an inline program injected into quality.yml fails at its step", () => {
    const { files, nodeVersion } = readCorpus(ROOT);
    const file = ".github/workflows/quality.yml";
    const before = files.get(file);
    const after = before.replace(
      "run: node scripts/check-og-cards.mjs",
      'run: node -e "process.exit(0)"',
    );
    assert.notEqual(after, before);
    files.set(file, after);
    assert.deepEqual(shape(verdict(files, nodeVersion)), [
      ["inline-interpreter", file, lineOf(after, "- name: OG card references")],
    ]);
  });

  test("real tree: frontend build without its setup-node fails", () => {
    const { files, nodeVersion } = readCorpus(ROOT);
    const file = ".github/workflows/frontend.yml";
    const before = files.get(file);
    const after = withoutBuildSetup(before);
    assert.notEqual(after, before);
    files.set(file, after);
    const steps = parseWorkflow(after, file)
      .entries.get("jobs")
      .entries.get("build")
      .entries.get("steps");
    const first = steps.items.findIndex((step) => {
      const run = step.entries?.get("run");
      return run?.kind === "scalar" && runsNode(run.value);
    });
    assert.ok(first >= 0, "build runs no node step");
    assert.deepEqual(shape(verdict(files, nodeVersion)), [
      ["setup-node-missing", file, steps.lines[first]],
    ]);
  });

  test("real tree: release notes without its bound fails at the job key", () => {
    const { files, nodeVersion } = readCorpus(ROOT);
    const file = ".github/workflows/release.yml";
    const before = files.get(file);
    const start = before.indexOf("\n  notes:\n");
    const end = before.indexOf("\n  release:\n");
    assert.ok(start >= 0 && end > start);
    const after =
      before.slice(0, start) +
      before.slice(start, end).replace(/\n {4}timeout-minutes:[^\n]*\n/, "\n") +
      before.slice(end);
    assert.notEqual(after, before);
    files.set(file, after);
    assert.deepEqual(shape(verdict(files, nodeVersion)), [
      ["job-timeout", file, lineOf(after, "  notes:")],
    ]);
  });
});
