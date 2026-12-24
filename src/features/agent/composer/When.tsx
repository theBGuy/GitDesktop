import { ClockIcon } from "@phosphor-icons/react";
import { type ReactNode, useId } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { PickedWhen } from "@/features/agent/store";
import { SCHEDULE_HOLD, WHEN_LABEL } from "@/features/agent/words/schedule";
import { weekdayName } from "@/features/agent/words/time";
import { PickMenu } from "./PickMenu";
import { firstWhen } from "./start-choices";

const OPTIONS = ["now", "once", "day", "weekday", "week"] as const;

/** Whether the session starts now, or a new one at each time. */
export function WhenPick({
  value,
  onPick,
}: {
  /** Undefined = now. */
  value: PickedWhen | undefined;
  onPick: (when: PickedWhen | undefined) => void;
}) {
  const every = value?.every ?? "now";
  return (
    <PickMenu
      name="When"
      text={WHEN_LABEL[every]}
      icon={ClockIcon}
      value={every}
      options={OPTIONS.map((one) => ({ value: one, label: WHEN_LABEL[one] }))}
      onPick={(next) =>
        onPick(
          next === "now"
            ? undefined
            : { ...firstWhen(Date.now()), ...value, every: next },
        )
      }
    />
  );
}

const WEEK = [1, 2, 3, 4, 5, 6, 7].map((day) => ({
  value: String(day),
  label: weekdayName(day),
}));

/** The day and the time of it. */
export function WhenFields({
  value,
  hold,
  onPick,
}: {
  value: PickedWhen;
  /** Why they name no time yet. */
  hold: string | null;
  onPick: (when: PickedWhen) => void;
}) {
  const holdId = useId();
  /** What an empty one, or one of a time that passed, says of itself. */
  const invalid = (field: string) =>
    field === "" || hold === SCHEDULE_HOLD.passed
      ? { "aria-invalid": true, "aria-describedby": holdId }
      : undefined;
  return (
    <div
      role="group"
      aria-label="When it starts"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 px-1.5"
    >
      {value.every === "once" ? (
        <Field name="Date">
          {(id) => (
            <Input
              id={id}
              type="date"
              max="9999-12-31"
              value={value.date}
              {...invalid(value.date)}
              className="h-7 w-auto"
              onChange={(e) => onPick({ ...value, date: e.target.value })}
            />
          )}
        </Field>
      ) : null}
      {value.every === "week" ? (
        <Field name="Day">
          {(id) => (
            <Select
              items={WEEK}
              value={String(value.day)}
              onValueChange={(day) => {
                if (day) onPick({ ...value, day: Number(day) });
              }}
            >
              <SelectTrigger id={id} size="sm" className="min-w-28">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {WEEK.map((day) => (
                  <SelectItem key={day.value} value={day.value}>
                    {day.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
      ) : null}
      <Field name="Time">
        {(id) => (
          <Input
            id={id}
            type="time"
            value={value.time}
            {...invalid(value.time)}
            className="h-7 w-auto"
            onChange={(e) => onPick({ ...value, time: e.target.value })}
          />
        )}
      </Field>
      {hold ? (
        <span id={holdId} className="sr-only">
          {hold}
        </span>
      ) : null}
    </div>
  );
}

function Field({
  name,
  children,
}: {
  name: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <span className="flex items-center gap-1.5">
      <Label htmlFor={id} className="text-muted-foreground">
        {name}
      </Label>
      {children(id)}
    </span>
  );
}
