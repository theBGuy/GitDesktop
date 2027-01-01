import "./fixtures/agent/composer-mocks";
import { readFileSync } from "node:fs";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { act, createEvent, fireEvent, screen } from "@testing-library/react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_LIMITS,
  MAX_ATTACHMENT_BYTES,
} from "@/features/agent/composer/attachments";
import { draftIdOf } from "@/features/agent/store";
import { claimFileDrop, setFilesOver } from "@/features/agent/store/drop";
import { readTextFile } from "@/lib/git/api";
import {
  answer,
  box,
  button,
  draftOf,
  drawComposer,
  flush,
  notice,
  press,
  refuse,
  resetComposer,
  sent,
  setDraft,
  show,
  writes,
} from "./fixtures/agent/composer-harness";
import {
  able,
  approval,
  running,
  session,
  turn,
} from "./fixtures/agent/composer-sessions";
import { attachment } from "./fixtures/agent/sessions";
import { callsOf } from "./fixtures/agent/store-harness";
import { unmockedCommands } from "./setup";

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

function file(name: string, type = "image/png", size?: number) {
  const made = new File(["abc"], name, { type });
  if (size !== undefined) Object.defineProperty(made, "size", { value: size });
  made.arrayBuffer = async () => new Uint8Array([97, 98, 99]).buffer;
  return made;
}
/** Pastes files, with text beside them or not; true = the browser pastes too. */
async function paste(files: File[], withText = false) {
  const event = createEvent.paste(box(), {
    clipboardData: {
      files,
      types: withText ? ["text/plain", "Files"] : ["Files"],
    },
  });
  await act(async () => {
    fireEvent(box(), event);
    await flush();
  });
  return !event.defaultPrevented;
}
const added = () => sent("addAttachment");

describe("attaching files", () => {
  it("adds a pasted file, and waits for it", async () => {
    const { user } = await drawComposer([session("a")]);
    await user.type(box(), "See this");
    expect(await paste([file("shot.png")])).toBe(false);
    expect(added()).toEqual([
      [draftIdOf("a"), "shot.png", { bytes: new Uint8Array([97, 98, 99]) }],
    ]);
    expect(screen.getByText("attaching…")).toBeVisible();
    await user.keyboard("{Enter}");
    expect(writes()).toEqual([]);
    expect(notice()).toBe("Wait until the files are attached.");
    await answer("addAttachment", attachment("shot"));
    expect(draftOf("a").attachments).toEqual([attachment("shot")]);
    expect(button("Send")).not.toHaveAttribute("aria-disabled");
  });

  it("lets text paste as text when a program puts a picture beside it", async () => {
    await drawComposer([session("a")]);
    expect(await paste([file("table.png")], true)).toBe(true);
    expect(added()).toEqual([]);
  });

  it("adds the files picked in the dialog, by their path", async () => {
    vi.mocked(openDialog).mockResolvedValue([
      "C:\\shots\\one.png",
      "/home/sam/two.log",
    ] as never);
    const { user } = await drawComposer([session("a")]);
    await press(user, "Attach files");
    await answer("addAttachment", attachment("one"));
    await answer("addAttachment", attachment("two"));
    expect(added().map(([, name, source]) => [name, source])).toEqual([
      ["one.png", { path: "C:\\shots\\one.png" }],
      ["two.log", { path: "/home/sam/two.log" }],
    ]);
    expect(draftOf("a").attachments).toHaveLength(2);
  });

  it("adds the files dropped on the window to the session shown then", async () => {
    await drawComposer([session("a"), session("b")]);
    act(() => setFilesOver({ x: 1, y: 1 }));
    expect(box().parentElement).toHaveAttribute("data-drop-over");
    act(() => setFilesOver(null));
    expect(box().parentElement).not.toHaveAttribute("data-drop-over");
    const claim = claimFileDrop({ x: 1, y: 1 });
    await show(session("b"));
    await act(async () => {
      expect(claim?.(["C:/shots/one.png", "C:/two.log"])).toBe(true);
      await flush();
    });
    await answer("addAttachment", attachment("one"));
    await answer("addAttachment", attachment("two"));
    expect(added()).toEqual([
      [draftIdOf("a"), "one.png", { path: "C:/shots/one.png" }],
      [draftIdOf("a"), "two.log", { path: "C:/two.log" }],
    ]);
    expect(draftOf("a").attachments).toHaveLength(2);
    expect(draftOf("b")).toBeUndefined();
  });

  it("adds nothing when the dialog is left", async () => {
    vi.mocked(openDialog).mockResolvedValue(null);
    const { user } = await drawComposer([session("a")]);
    await press(user, "Attach files");
    expect(added()).toEqual([]);
  });

  it("keeps a file with the session it was added in", async () => {
    await drawComposer([session("a"), session("b")]);
    await paste([file("shot.png")]);
    await show(session("b"));
    expect(screen.queryByText("attaching…")).toBeNull();
    await answer("addAttachment", attachment("shot"));
    expect(draftOf("a").attachments).toHaveLength(1);
    expect(draftOf("b")).toBeUndefined();
  });

  it("still waits for it after a visit to another session", async () => {
    await drawComposer([session("a"), session("b")]);
    await paste([file("shot.png")]);
    await show(session("b"));
    await show(session("a"));
    setDraft("a", { text: "See this" });
    expect(button("Send")).toHaveAccessibleDescription(
      "Wait until the files are attached.",
    );
    await answer("addAttachment", attachment("shot"));
  });

  it("refuses a file one byte too large, and takes one that just fits", async () => {
    await drawComposer([session("a")]);
    await paste([
      file("fits.png", "image/png", MAX_ATTACHMENT_BYTES),
      file("big.png", "image/png", MAX_ATTACHMENT_BYTES + 1),
    ]);
    expect(added().map(([, name]) => name)).toEqual(["fits.png"]);
    expect(notice()).toBe("big.png is larger than 50 MB.");
    await answer("addAttachment", attachment("fits"));
  });

  it.each([
    [
      { images: false, files: true },
      ["notes.txt"],
      "Claude can't read images here.",
    ],
    [
      { images: true, files: false },
      ["shot.png"],
      "Claude can't read files here.",
    ],
  ])("with %j it adds %j only", async (attachments, names, said) => {
    await drawComposer([session("a", { capabilities: able({ attachments }) })]);
    await paste([file("shot.png"), file("notes.txt", "text/plain")]);
    expect(added().map(([, name]) => name)).toEqual(names);
    expect(notice()).toBe(said);
    await answer("addAttachment", attachment("one"));
  });

  describe("to opencode, which takes less", () => {
    const TEXT = "opencode takes text files up to 256 KB.";
    const PICTURE =
      "opencode takes pictures up to 3.75 MB (PNG, JPEG, GIF or WebP).";
    const KB = 1024;
    const open = () =>
      drawComposer([
        session("a", {
          record: { agent: "opencode" },
          turns: [turn("t1", { agent: "opencode" })],
        }),
      ]);

    it("knows the engine's limits", () => {
      const rust = readFileSync(
        "src-tauri/src/live/opencode/server.rs",
        "utf8",
      );
      const limits = AGENT_LIMITS.opencode;
      const bytesOf = (name: string) => {
        const [, product = ""] =
          new RegExp(`const ${name}: u64 = ([0-9_ *]+);`).exec(rust) ?? [];
        return product
          .split("*")
          .map((part) => Number(part.replaceAll("_", "")))
          .reduce((a, b) => a * b);
      };
      expect(limits?.imageBytes).toBe(bytesOf("IMAGE_BYTES"));
      expect(limits?.textBytes).toBe(bytesOf("TEXT_BYTES"));
      const kinds = rust.split("fn image_type(")[1].split("\n}\n")[0];
      const mimes = [...kinds.matchAll(/"(image[/][a-z+]+)"/g)].map(
        ([, mime]) => mime,
      );
      expect(mimes).toHaveLength(4);
      for (const mime of mimes) expect(mime).toMatch(limits?.images ?? /^$/);
      expect(3.75 * KB * KB).toBe(limits?.imageBytes);
      expect(256 * KB).toBe(limits?.textBytes);
    });

    it.each<[string, File, string | null]>([
      ["a text that fits", file("a.log", "text/plain", 256 * KB), null],
      ["a longer one", file("a.log", "text/plain", 256 * KB + 1), TEXT],
      ["a picture that fits", file("a.png", "image/png", 3_932_160), null],
      ["a larger one", file("a.png", "image/png", 3_932_161), PICTURE],
      ["another kind of picture", file("a.bmp", "image/bmp", 9), PICTURE],
      ["a PDF", file("a.pdf", "application/pdf", 9), TEXT],
      [
        "a file that is no text",
        Object.assign(file("a.bin", "", 3), {
          arrayBuffer: async () => new Uint8Array([97, 0, 98]).buffer,
        }),
        TEXT,
      ],
    ])("refuses at once what it can't take: %s", async (_, one, why) => {
      await open();
      await paste([one]);
      expect(added()).toHaveLength(why === null ? 1 : 0);
      expect(notice()).toBe(
        why === null ? "" : `${one.name} can't go along: ${why}`,
      );
      if (why === null) await answer("addAttachment", attachment("one"));
      expect(screen.queryByText("attaching…")).toBeNull();
    });

    it.each([
      ["a zip", () => Promise.reject(new Error("no UTF-8")), false],
      ["a text with a NUL", async () => `a${String.fromCharCode(0)}b`, false],
      ["a script without an ending", async () => "#!/bin/sh", true],
    ])("looks into a file picked by its path: %s", async (_, read, fits) => {
      vi.mocked(readTextFile).mockImplementation(read);
      vi.mocked(openDialog).mockResolvedValue(["C:/w/picked"]);
      const { user } = await open();
      await press(user, "Attach files");
      expect(readTextFile).toHaveBeenCalledWith("C:/w/picked");
      await answer("addAttachment", {
        ...attachment("one"),
        name: "picked",
        mime: "application/octet-stream",
        bytes: 100 * KB,
      });
      expect(draftOf("a")?.attachments ?? []).toHaveLength(fits ? 1 : 0);
      expect(notice()).toBe(fits ? "" : `picked can't go along: ${TEXT}`);
    });

    it("says it of a file picked by its path once its size is known", async () => {
      vi.mocked(readTextFile).mockResolvedValue("a line");
      vi.mocked(openDialog).mockResolvedValue(["C:/big.log", "C:/ok.log"]);
      const { user } = await open();
      await press(user, "Attach files");
      const log = { mime: "text/plain", bytes: 300 * KB };
      await answer("addAttachment", {
        ...attachment("big"),
        ...log,
        name: "big.log",
      });
      await answer("addAttachment", { ...attachment("ok"), ...log, bytes: 9 });
      expect(draftOf("a").attachments.map(({ id }) => id)).toEqual(["ok"]);
      expect(notice()).toBe(`big.log can't go along: ${TEXT}`);
    });

    it("holds a message with a file that was put there for another agent", async () => {
      await open();
      setDraft("a", {
        attachments: [
          {
            ...attachment("big"),
            name: "big.log",
            mime: "text/plain",
            bytes: 300 * KB,
          },
        ],
      });
      expect(button("Send")).toHaveAccessibleDescription(
        `big.log can't go along: ${TEXT}`,
      );
    });
  });

  it("takes files where the agent runs one turn at a time", async () => {
    await drawComposer([
      session("a", {
        capabilities: able({
          live: false,
          attachments: { images: true, files: true },
        }),
      }),
    ]);
    expect(button("Attach files")).not.toHaveAttribute("aria-disabled");
    await paste([file("shot.png")]);
    expect(added().map(([, name]) => name)).toEqual(["shot.png"]);
    expect(notice()).toBe("");
    await answer("addAttachment", attachment("shot"));
  });

  it("refuses there what the agent can't take, in the agent's own words", async () => {
    const why = "This agent opens no pictures here. Other files work.";
    await drawComposer([
      session("a", {
        capabilities: able({
          live: false,
          attachments: { images: false, files: true },
          notes: [{ feature: "attachments.images", text: why }],
        }),
      }),
    ]);
    expect(button("Attach files")).not.toHaveAttribute("aria-disabled");
    await paste([file("notes.txt", "text/plain"), file("shot.png")]);
    expect(added().map(([, name]) => name)).toEqual(["notes.txt"]);
    expect(notice()).toBe(why);
    await answer("addAttachment", attachment("notes"));
  });

  it("lets go of one that hangs, and goes on with the next", async () => {
    const { user } = await drawComposer([session("a")]);
    await paste([file("hangs.png"), file("next.png")]);
    expect(added().map(([, name]) => name)).toEqual(["hangs.png"]);
    await press(user, "Remove hangs.png");
    await act(flush);
    expect(added().map(([, name]) => name)).toEqual(["hangs.png", "next.png"]);
    await answer("addAttachment", attachment("next"));
    // It arrives after all.
    await act(async () => {
      await callsOf("addAttachment")[0].resolve(attachment("hangs"));
      await flush();
    });
    expect(draftOf("a").attachments).toEqual([attachment("next")]);
    await press(user, "Send");
    expect(writes()).toEqual(["sendToSession"]);
  });

  it("stops waiting for a file that couldn't be added", async () => {
    await drawComposer([session("a")]);
    setDraft("a", { text: "See this" });
    await paste([file("shot.png")]);
    await refuse("addAttachment");
    expect(draftOf("a").attachments).toEqual([]);
    expect(button("Send")).not.toHaveAttribute("aria-disabled");
  });
});

describe("a file the agent can't read", () => {
  const IMAGE = { ...attachment("shot"), mime: "image/png" };
  const FILES_ONLY = able({ attachments: { images: false, files: true } });

  it("holds the message until it is taken off", async () => {
    const { user } = await drawComposer([
      session("a", { capabilities: FILES_ONLY }),
    ]);
    setDraft("a", { text: "See this", attachments: [IMAGE] });
    expect(button("Send")).toHaveAccessibleDescription(
      "Claude can't read images here.",
    );
    await user.type(box(), "{Enter}");
    expect(writes()).toEqual([]);
    await press(user, `Remove ${IMAGE.name}`);
    await press(user, "Send");
    expect(writes()).toEqual(["sendToSession"]);
  });

  it("holds no answer, which takes only the text", async () => {
    const { user } = await drawComposer([
      session("a", {
        phase: "waiting",
        turns: [running("t1")],
        requests: [approval()],
        capabilities: FILES_ONLY,
      }),
    ]);
    setDraft("a", { attachments: [IMAGE] });
    await user.type(box(), "No{Enter}");
    expect(writes()).toEqual(["replyToRequest"]);
  });
});
