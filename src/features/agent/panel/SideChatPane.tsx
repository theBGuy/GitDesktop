import { ChatCircleIcon, TrashIcon } from "@phosphor-icons/react";
import {
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { landFocus } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { attachedHold } from "@/features/agent/composer/attachments";
import { useCapabilities } from "@/features/agent/composer/capabilities";
import { MessageBox } from "@/features/agent/composer/MessageBox";
import {
  type ReferenceKind,
  useComposerMentions,
} from "@/features/agent/composer/mention-source";
import { PickMenu } from "@/features/agent/composer/PickMenu";
import { patchBox, sayHold, warns } from "@/features/agent/composer/pending";
import { UnsentRows } from "@/features/agent/composer/UnsentRows";
import { useBoxHold } from "@/features/agent/composer/use-box-hold";
import { useSlash } from "@/features/agent/composer/use-slash";
import type { SessionSummary } from "@/features/agent/contract";
import { sideHold } from "@/features/agent/conversation/rewind";
import {
  endReason,
  heldFor,
  useAgentStore,
  useDraft,
} from "@/features/agent/store";
import { discard } from "@/features/agent/store/actions";
import { hasContent, sideDraftKey } from "@/features/agent/store/drafts";
import { editUnsent } from "@/features/agent/store/index";
import {
  NEW_SIDE_CHAT,
  type SidePick,
  sideChatsOf,
  useSideChats,
} from "@/features/agent/store/side";
import { AGENT_LABEL, sessionLabel } from "@/features/agent/words/copy";
import { busyText, rowStatus } from "@/features/agent/words/status";
import { endHoldText } from "@/features/agent/words/timeline";
import { focusIsLost } from "@/lib/focus-lost";
import { useToastClearance } from "@/lib/use-toast-clearance";
import { AsideChat, BOX } from "./AsideChat";
import {
  ASK_LABEL,
  ASKING_HOLD,
  askWritten,
  endSideAsk,
  useSideRequest,
} from "./ask-side";

const MENU = "[data-side-menu] button";

/** The side chat to show. A picked one can have no row yet, and one that can't be opened
 *  either is gone. */
function useShown(parentId: string, chats: SessionSummary[]): SidePick {
  const picked = useSideChats((s) => s.picked[parentId]);
  const isGone = useAgentStore(
    (s) =>
      picked !== undefined &&
      picked !== NEW_SIDE_CHAT &&
      !(picked in s.summaries) &&
      picked in s.openErrors,
  );
  return (isGone ? undefined : picked) ?? chats[0]?.id ?? NEW_SIDE_CHAT;
}

/** The questions asked beside a session, one at a time, and the box for a new one. */
export function SideChatPane({ parentId }: { parentId: string }) {
  const chats = useAgentStore(
    useShallow((s) => sideChatsOf(s.summaries, parentId)),
  );
  const shown = useShown(parentId, chats);
  const paneRef = useRef<HTMLDivElement>(null);
  /** The box left with the focus in it, and the next one hasn't shown yet. */
  const owesBox = useRef(false);
  /** The chat that is being discarded from here. */
  const leaving = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (leaving.current === null || leaving.current === shown) return;
    leaving.current = null;
    const pane = paneRef.current;
    if (!pane) return;
    if (!focusIsLost() && !pane.contains(document.activeElement)) return;
    landFocus(pane.querySelector(MENU) ?? pane.querySelector(BOX));
  }, [shown]);

  const chat = chats.find(({ id }) => id === shown);
  return (
    <div
      ref={paneRef}
      data-agent-pane=""
      className="flex min-h-0 flex-1 flex-col text-xs"
    >
      {chats.length > 0 ? (
        <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1">
          <div data-side-menu="" className="flex min-w-0 flex-1">
            <ChatMenu parentId={parentId} chats={chats} shown={shown} />
          </div>
          {chat ? (
            <DiscardChat
              id={chat.id}
              onDiscard={async () => {
                leaving.current = chat.id;
                if (!(await discard(chat.id, { waits: true })))
                  leaving.current = null;
              }}
            />
          ) : null}
        </div>
      ) : null}
      {shown === NEW_SIDE_CHAT ? (
        <NewQuestion parentId={parentId} owesBox={owesBox} />
      ) : (
        <AsideChat
          key={shown}
          id={shown}
          parentId={parentId}
          prefix="Side chat: "
          owesBox={owesBox}
        />
      )}
    </div>
  );
}

function ChatMenu({
  parentId,
  chats,
  shown,
}: {
  parentId: string;
  chats: SessionSummary[];
  shown: SidePick;
}) {
  const busy = useAgentStore((s) => s.busy);
  const current = chats.find(({ id }) => id === shown);
  return (
    <PickMenu
      name="Side chat"
      isWide
      icon={ChatCircleIcon}
      text={current ? sessionLabel(current) : NEW_LABEL}
      value={shown}
      options={[
        ...chats.map((one) => ({
          value: one.id,
          label: sessionLabel(one),
          detail: [
            rowStatus(one, { busy: busy[one.id] }).note,
            one.unread && "Unread",
          ]
            .filter(Boolean)
            .join(" · "),
        })),
        { value: NEW_SIDE_CHAT, label: NEW_LABEL },
      ]}
      onPick={(next) =>
        useSideChats.setState(({ picked }) => ({
          picked: { ...picked, [parentId]: next },
        }))
      }
    />
  );
}
const NEW_LABEL = "New side chat";

function DiscardChat({ id, onDiscard }: { id: string; onDiscard: () => void }) {
  const busy = useAgentStore((s) => s.busy[id] ?? null);
  const reason = useAgentStore((s) => endReason(s, id));
  const other = useAgentStore((s) => heldFor(s, id, endReason(s, id)));
  return (
    <DisabledReasonButton
      size="icon-sm"
      variant="ghost"
      aria-label="Discard side chat"
      title="Discard side chat"
      disabled={(busy ?? reason) !== null}
      reason={busy ? busyText(busy) : reason && endHoldText(reason, other).long}
      onClick={onDiscard}
    >
      <TrashIcon />
    </DisabledReasonButton>
  );
}

/** A side chat that isn't asked yet. It is made together with its question. */
function NewQuestion({
  parentId,
  owesBox,
}: {
  parentId: string;
  owesBox: RefObject<boolean>;
}) {
  const key = sideDraftKey(parentId);
  const summary = useAgentStore((s) => s.summaries[parentId]);
  const record = useAgentStore((s) => s.open[parentId]?.record);
  const { agent = "unknown", isolation = "host" } = record ?? summary ?? {};
  const access = record?.access === "research" ? "research" : "plan";
  const repoPath = summary?.repoPath ?? record?.repoPath ?? "";
  const folder = record?.workspace.path || repoPath;
  const draft = useDraft(key);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const [only, setOnly] = useState<ReferenceKind | null>(null);
  const mentions = useComposerMentions({ repoPath, folder, only });
  const slash = useSlash(repoPath, agent, draft.text, null);
  const capabilities = useCapabilities(
    record ? { agent, isolation, access } : null,
  ).data;
  const beside = useAgentStore((s) => sideHold(s, parentId));
  const isAsking = useSideChats(({ asking }) => parentId in asking);
  const boxHold = useBoxHold(key);
  const isEmpty = !hasContent(draft);
  const hold =
    (isAsking ? ASKING_HOLD : null) ??
    beside ??
    boxHold ??
    slash.hold ??
    attachedHold(draft.attachments, capabilities, agent);
  useToastClearance(dockRef, true);

  const asked = useSideRequest((s) => s.asked);
  useLayoutEffect(() => {
    if (asked?.kind !== "box" || asked.parentId !== parentId) return;
    landFocus(inputRef.current);
    endSideAsk();
  }, [asked, parentId]);

  const cardRef = useCallback(
    (node: HTMLDivElement) => () => {
      if (node.contains(document.activeElement)) owesBox.current = true;
    },
    [owesBox],
  );

  function ask() {
    if (hold !== null) {
      sayHold(key, hold);
      return;
    }
    if (isEmpty) {
      inputRef.current?.focus();
      return;
    }
    if (warns(key, draft.text, [slash.unread])) return;
    const written = slash.written(draft.text);
    patchBox(key, { notice: null, held: null, warned: null });
    if (written === "clear") {
      useAgentStore.getState().setDraft(key, { text: "" });
      return;
    }
    // The button may be what was pressed, and the answer is read from the box.
    inputRef.current?.focus();
    void askWritten(parentId, written);
  }

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-4 py-3.5">
        <h2 className="text-[13px] leading-4.5 font-bold">Ask on the side</h2>
        <p className="max-w-120 text-pretty text-muted-foreground">
          {`${AGENT_LABEL[agent]} answers here with what this session has said so far. It reads the same folder and changes no file. The session goes on.`}
        </p>
      </div>
      <div
        ref={dockRef}
        data-agent-dock=""
        className="relative min-h-0 overflow-x-hidden overflow-y-auto border-t"
      >
        <div
          ref={cardRef}
          className="@container/composer mx-auto flex w-full max-w-223 flex-col gap-2 px-4 pt-2.5 pb-3"
        >
          <UnsentRows
            draftKey={key}
            inputRef={inputRef}
            sendHold={() => hold}
            onEdit={(id) => {
              if (isAsking) {
                sayHold(key, ASKING_HOLD);
                return;
              }
              editUnsent(key, id);
              inputRef.current?.focus();
            }}
          />
          <MessageBox
            draftKey={key}
            repoPath={repoPath}
            mentions={mentions}
            slash={slash}
            agent={agent}
            capabilities={capabilities}
            placeholder={`${ASK_LABEL}…`}
            aside
            label={ASK_LABEL}
            frozen={isAsking}
            hold={hold}
            entries={[]}
            recall={null}
            onRecall={() => undefined}
            keys={{ submit: ask, escape: () => false }}
            inputRef={inputRef}
            controlsKey="ask"
            onOnly={setOnly}
            left={null}
            right={
              <DisabledReasonButton
                size="sm"
                variant={isEmpty ? "outline" : "default"}
                disabled={hold !== null}
                reason={hold}
                onClick={(e) => {
                  if (e.detail < 2) ask();
                }}
              >
                {isAsking ? "Asking…" : "Ask"}
              </DisabledReasonButton>
            }
          />
        </div>
      </div>
    </>
  );
}
