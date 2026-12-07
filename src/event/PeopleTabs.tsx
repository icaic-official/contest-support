import { useId, useState } from "react";
import { KeyRound, Pencil, Trash2 } from "lucide-react";
import type { EntrantKind, EventConsole } from "@/backend/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  ReturningDialogContent as DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { rosterTextMax, teamsPerCommandMax } from "@/connected/roster";
import { UsernameForm } from "@/organiser/admin/AccountForms";
import { PersonAvatar } from "@/organiser/components/issueDisplay";
import { ConfirmDialog } from "@/organiser/admin/AccountAccess";
import { entrantInputs, personInputs, recoveryContest, voidedBy } from "./eventModel";
import { CommandError, LinesForm, Panel, fieldClass } from "./forms";
import type { EventConsoleState } from "./useEventConsole";

interface TabProps {
  data: EventConsole;
  state: EventConsoleState;
}

/**
 * The staff accounts of the event. Event admins and webmasters create people
 * from pasted lines, make event admins, change usernames, and issue passwords.
 * A new account has no password until the credential sheet issues one.
 */
export function PeopleTab({ data, state }: TabProps) {
  const locked = data.event.archived;
  const [renaming, setRenaming] = useState<EventConsole["people"][number]>();
  const [resetting, setResetting] = useState<EventConsole["people"][number]>();
  const admins = new Set(data.admins);
  return (
    <div className="space-y-5">
      {!renaming && <CommandError message={state.error} />}
      <Panel
        title="Add people"
        description="Staff and volunteers sign in with a username. Minsky shows each first password once."
      >
        <LinesForm
          label="People, one per line: name, username"
          help="Example: Sam Lee, sam-lee"
          submitLabel="Create people"
          disabled={locked}
          rules={{
            uniqueNames: false,
            takenNames: [],
            takenHandles: [
              ...data.people.map((person) => person.handle ?? ""),
              ...data.entrants.map((entrant) => entrant.handle ?? ""),
            ],
          }}
          onSubmit={async (lines) => {
            const receipt = await state.execute({
              type: "create_people",
              eventId: data.event.id,
              people: personInputs(lines),
            });
            if (!receipt) return state.failure.current === "unknown" ? "unknown" : "refused";
            void state.issue(receipt.accountIds ?? []);
            return "done";
          }}
        />
      </Panel>
      <Panel title="People">
        {data.people.length === 0 ? (
          <p className="text-sm text-muted-foreground">No staff accounts yet.</p>
        ) : (
          <ul className="divide-y">
            {data.people.map((person) => (
              <li key={person.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
                <PersonAvatar name={person.name} personId={person.id} />
                <div className="min-w-0 flex-1 basis-36 leading-tight">
                  <p className="truncate text-sm font-medium">{person.name}</p>
                  <p className="truncate font-mono text-xs text-muted-foreground">{person.handle ?? "No username"}</p>
                </div>
                <div className="ml-auto flex flex-wrap items-center gap-2">
                  {!person.ready && <Badge variant="secondary">Needs a password</Badge>}
                  <AdminSwitch
                    name={person.name}
                    checked={admins.has(person.id)}
                    disabled={locked}
                    onChange={(admin) =>
                      void state.execute({
                        type: "set_event_admin",
                        eventId: data.event.id,
                        accountId: person.id,
                        admin,
                      })
                    }
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="size-11"
                    disabled={locked}
                    aria-label={`Change username of ${person.name}`}
                    onClick={() => {
                      state.clearError();
                      setRenaming(person);
                    }}
                  >
                    <Pencil aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="h-11"
                    disabled={locked}
                    onClick={() => (person.ready ? setResetting(person) : void state.issue([person.id]))}
                  >
                    <KeyRound aria-hidden="true" />
                    {person.ready ? "Reset password" : "Issue password"}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <Dialog open={!!renaming} onOpenChange={(open) => !open && setRenaming(undefined)}>
        <DialogContent className="max-w-sm">
          <DialogHeader className="text-left">
            <DialogTitle>{renaming?.name}</DialogTitle>
            <DialogDescription>The password and open sessions stay.</DialogDescription>
          </DialogHeader>
          {renaming && (
            <UsernameForm
              key={renaming.handle}
              current={renaming.handle}
              disabled={locked}
              onSubmit={(handle) => {
                void state
                  .execute({ type: "set_handle", eventId: data.event.id, accountId: renaming.id, handle })
                  .then((receipt) => receipt && setRenaming(undefined));
              }}
            />
          )}
          <CommandError message={state.error} />
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        returnFocus
        open={!!resetting}
        onOpenChange={(open) => !open && setResetting(undefined)}
        title={`Reset the password of ${resetting?.name ?? "this person"}?`}
        description="The current password stops working, and every open session ends. The new password is shown once."
        confirmLabel="Reset password"
        onConfirm={() => {
          if (resetting) void state.issue([resetting.id]);
        }}
      />
    </div>
  );
}

function AdminSwitch({
  name,
  checked,
  disabled,
  onChange,
}: {
  name: string;
  checked: boolean;
  disabled: boolean;
  onChange: (admin: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex h-11 items-center gap-2">
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} />
      <Label htmlFor={id} className="text-xs">
        <span className="sr-only">{name}: </span>Event admin
      </Label>
    </div>
  );
}

/**
 * The teams and single contestants of the event. Each has one sign-in. Pasted
 * lines import many at once, and a rename changes the name in every contest.
 */
export function EntrantsTab({ data, state }: TabProps) {
  const locked = data.event.archived;
  const [kind, setKind] = useState<EntrantKind>("team");
  const [renaming, setRenaming] = useState<EventConsole["entrants"][number]>();
  const [resetting, setResetting] = useState<EventConsole["entrants"][number]>();
  const [adding, setAdding] = useState<EventConsole["entrants"][number]>();
  const [closingHandle, setClosingHandle] = useState<string | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteResult, setDeleteResult] = useState<{
    deleted: number;
    skipped: ReadonlyArray<{ readonly entrantId: string; readonly name: string }>;
  } | null>(null);
  const selected = data.entrants.filter((entrant) => picked.has(entrant.id));
  const chosen = selected.slice(0, teamsPerCommandMax);
  const assignedInChosen = chosen.filter((entrant) => data.entries.some((entry) => entry.entrantId === entrant.id)).length;
  const togglePicked = (entrantId: string, checked: boolean) => {
    setDeleteResult(null);
    setPicked((current) => {
      const next = new Set(current);
      if (checked) next.add(entrantId);
      else next.delete(entrantId);
      return next;
    });
  };
  const deleteSelected = () => {
    if (locked || chosen.length === 0) return;
    const ids = chosen.map((entrant) => entrant.id);
    const batch = new Set(ids);
    void state
      .execute({ type: "delete_entrants", eventId: data.event.id, entrantIds: ids })
      .then((receipt) => {
        if (!receipt) return;
        setPicked((current) => new Set([...current].filter((entrantId) => !batch.has(entrantId))));
        setDeleteResult({
          deleted: receipt.entrantIds?.length ?? 0,
          skipped: receipt.skippedEntrants ?? [],
        });
      });
  };
  const closing = adding ? closingContests(data, adding.id) : [];
  const closingTeams = data.entries.filter((entry) => closing.some((contest) => contest.id === entry.contestId)).length;
  const addSignIn = (entrant: EventConsole["entrants"][number], handle: string, closeReporting = false) => {
    void state
      .execute({ type: "add_entrant_sign_in", eventId: data.event.id, entrantId: entrant.id, handle, ...(closeReporting ? { closeReporting } : {}) })
      .then((receipt) => {
        if (!receipt) return;
        setAdding(undefined);
        void state.issue(receipt.accountIds ?? [], recoveryContest(data, entrant.id));
      });
  };
  const resetTarget = resetting ? recoveryContest(data, resetting.id) : null;
  const resetVoids = resetting?.accountId
    ? voidedBy(data, data.contests.find((contest) => contest.id === resetTarget), [resetting.accountId])
    : [];
  const id = useId();
  return (
    <div className="space-y-5">
      {!renaming && !adding && <CommandError message={state.error} />}
      <Panel
        title="Import entrants"
        description="A team shares one sign-in. A single contestant has their own."
      >
        <LinesForm
          label="Entrants, one per line: name, username"
          help="Example: Team Aurora, team-aurora"
          submitLabel="Import entrants"
          disabled={locked}
          rules={{
            uniqueNames: true,
            takenNames: data.entrants.map((entrant) => entrant.name),
            takenHandles: [
              ...data.people.map((person) => person.handle ?? ""),
              ...data.entrants.map((entrant) => entrant.handle ?? ""),
            ],
          }}
          onSubmit={async (lines) => {
            const receipt = await state.execute({
              type: "create_entrants",
              eventId: data.event.id,
              entrants: entrantInputs(lines, kind),
            });
            if (!receipt) return state.failure.current === "unknown" ? "unknown" : "refused";
            void state.issue(receipt.accountIds ?? []);
            return "done";
          }}
        >
          <fieldset className="space-y-1.5">
            <legend className="text-sm font-medium">Kind</legend>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  ["team", "Team"],
                  ["single", "Single contestant"],
                ] as const
              ).map(([value, label]) => (
                <label
                  key={value}
                  className="flex h-11 cursor-pointer items-center gap-2 rounded-full border px-4 text-sm font-medium has-[:checked]:border-primary has-[:checked]:bg-primary has-[:checked]:text-primary-foreground has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50"
                >
                  <input
                    type="radio"
                    name={`${id}-kind`}
                    value={value}
                    checked={kind === value}
                    onChange={() => setKind(value)}
                    className="sr-only"
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
        </LinesForm>
      </Panel>
      <Panel title="Entrants" count={data.entrants.length}>
        {deleteResult && (
          <Alert role="status" className="mb-3">
            <AlertDescription>
              Deleted {deleteResult.deleted} {deleteResult.deleted === 1 ? "entrant" : "entrants"}.
              {deleteResult.skipped.length > 0 &&
                ` Kept ${deleteResult.skipped.length} with issues or contest activity: ${deleteResult.skipped.map((entrant) => entrant.name).join(", ")}.`}
            </AlertDescription>
          </Alert>
        )}
        {data.entrants.length === 0 ? (
          <p className="text-sm text-muted-foreground">No entrants yet.</p>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                className="h-11"
                disabled={locked}
                onClick={() => {
                  setDeleteResult(null);
                  setPicked(new Set(data.entrants.slice(0, teamsPerCommandMax).map((entrant) => entrant.id)));
                }}
              >
                Select all
              </Button>
              {selected.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  className="h-11"
                  disabled={locked}
                  onClick={() => {
                    setDeleteResult(null);
                    setPicked(new Set());
                  }}
                >
                  Clear
                </Button>
              )}
              <Button
                type="button"
                variant="destructive"
                className="ml-auto h-11"
                disabled={locked || chosen.length === 0}
                onClick={() => {
                  state.clearError();
                  setDeleteResult(null);
                  setConfirmingDelete(true);
                }}
              >
                <Trash2 aria-hidden="true" />
                Delete selected{chosen.length > 0 ? ` (${chosen.length})` : ""}
              </Button>
            </div>
            {data.entrants.length > teamsPerCommandMax && (
              <p className="text-xs text-muted-foreground">
                One deletion takes up to {teamsPerCommandMax} entrants. Select all picks the first {teamsPerCommandMax}. Delete them, then select again.
                {selected.length > teamsPerCommandMax && ` ${selected.length - teamsPerCommandMax} selected entrants wait for the next deletion.`}
              </p>
            )}
            <ul aria-label="All entrants" className="divide-y">
              {data.entrants.map((entrant) => (
                <li key={entrant.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
                  <label className="flex min-h-11 min-w-0 flex-1 basis-36 cursor-pointer items-center gap-3">
                    <input
                      type="checkbox"
                      checked={picked.has(entrant.id)}
                      disabled={locked}
                      onChange={(event) => togglePicked(entrant.id, event.target.checked)}
                      className="size-4 shrink-0"
                    />
                    <div className="min-w-0 flex-1 leading-tight">
                      <p className="truncate text-sm font-medium">{entrant.name}</p>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {entrant.handle ?? "No sign-in"}
                      </p>
                    </div>
                  </label>
                  <div className="ml-auto flex flex-wrap items-center gap-2">
                    <Badge variant="outline">{entrant.kind === "team" ? "Team" : "Single"}</Badge>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      className="size-11"
                      disabled={locked}
                      aria-label={`Rename ${entrant.name}`}
                      onClick={() => {
                        state.clearError();
                        setRenaming(entrant);
                      }}
                    >
                      <Pencil aria-hidden="true" />
                    </Button>
                    {entrant.accountId ? (
                      <Button
                        type="button"
                        variant="outline"
                        className="h-11"
                        disabled={locked}
                        aria-label={`Reset password for ${entrant.name}`}
                        onClick={() => setResetting(entrant)}
                      >
                        <KeyRound aria-hidden="true" />
                        Password
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        className="h-11"
                        disabled={locked}
                        aria-label={`Add a sign-in for ${entrant.name}`}
                        onClick={() => {
                          state.clearError();
                          setAdding(entrant);
                        }}
                      >
                        <KeyRound aria-hidden="true" />
                        Add sign-in
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Panel>
      <Dialog open={!!renaming} onOpenChange={(open) => !open && setRenaming(undefined)}>
        <DialogContent className="max-w-sm">
          <DialogHeader className="text-left">
            <DialogTitle>Rename entrant</DialogTitle>
            <DialogDescription>The new name shows in every contest that seats this entrant.</DialogDescription>
          </DialogHeader>
          {renaming && (
            <RenameForm
              key={renaming.id}
              current={renaming.name}
              taken={data.entrants.filter((entrant) => entrant.id !== renaming.id).map((entrant) => entrant.name.toLowerCase())}
              disabled={locked}
              onSubmit={(name) =>
                void state
                  .execute({ type: "rename_entrant", eventId: data.event.id, entrantId: renaming.id, name })
                  .then((receipt) => receipt && setRenaming(undefined))
              }
            />
          )}
          <CommandError message={state.error} />
        </DialogContent>
      </Dialog>
      <Dialog open={!!adding} onOpenChange={(open) => !open && setAdding(undefined)}>
        <DialogContent className="max-w-sm">
          <DialogHeader className="text-left">
            <DialogTitle>Add a sign-in for {adding?.name}</DialogTitle>
            <DialogDescription>This entrant has no sign-in. Minsky shows the first password once.</DialogDescription>
          </DialogHeader>
          {adding && (
            <UsernameForm
              key={adding.id}
              current={null}
              disabled={locked}
              onSubmit={(handle) => {
                if (closingContests(data, adding.id).length > 0) setClosingHandle(handle);
                else addSignIn(adding, handle);
              }}
            />
          )}
          <CommandError message={state.error} />
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        returnFocus
        open={closingHandle !== null}
        onOpenChange={(open) => !open && setClosingHandle(null)}
        title={`Close reporting in ${closing.map((contest) => contest.name).join(", ")}?`}
        description={`Reporting closes for ${closingTeams} ${closingTeams === 1 ? "team" : "teams"} until this sign-in has its password. Minsky issues it next.`}
        confirmLabel="Add sign-in and close reporting"
        onConfirm={() => {
          if (adding && closingHandle !== null) addSignIn(adding, closingHandle, true);
          setClosingHandle(null);
        }}
      />
      <ConfirmDialog
        returnFocus
        open={confirmingDelete}
        onOpenChange={setConfirmingDelete}
        title={chosen.length === 1 && chosen[0] ? `Delete ${chosen[0].name}?` : `Delete ${chosen.length} entrants?`}
        description={`This deletes the selected ${chosen.length === 1 ? "entrant and its sign-in" : "entrants and their sign-ins"} permanently.${assignedInChosen > 0 ? ` ${assignedInChosen === 1 ? "One selected entrant is" : `${assignedInChosen} selected entrants are`} assigned to a contest and will be removed from it.` : ""} Entrants with issues stay.`}
        confirmLabel={chosen.length === 1 ? "Delete entrant" : `Delete ${chosen.length} entrants`}
        onConfirm={deleteSelected}
      />
      <ConfirmDialog
        returnFocus
        open={!!resetting}
        onOpenChange={(open) => !open && setResetting(undefined)}
        title={`Reset the password of ${resetting?.name ?? "this entrant"}?`}
        description={`The current password stops working for everyone who shares it, and every open session ends. The new password is shown once.${resetVoids.length > 0 ? ` These passwords stop working for: ${resetVoids.map((contest) => contest.name).join(", ")}.` : ""}`}
        confirmLabel="Reset password"
        onConfirm={() => {
          if (resetting?.accountId) void state.issue([resetting.accountId], resetTarget, resetVoids.length > 0);
        }}
      />
    </div>
  );
}

/** The running live contests of this entrant that a new sign-in closes. */
function closingContests(data: EventConsole, entrantId: string): EventConsole["contests"] {
  return data.contests.filter((contest) => contest.kind === "live" && contest.intake.open
    && data.entries.some((entry) => entry.contestId === contest.id && entry.entrantId === entrantId));
}

function RenameForm({
  current,
  taken,
  disabled,
  onSubmit,
}: {
  current: string;
  taken: readonly string[];
  disabled: boolean;
  onSubmit: (name: string) => void;
}) {
  const id = useId();
  const [name, setName] = useState(current);
  const trimmed = name.trim();
  const clash = taken.includes(trimmed.toLowerCase());
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (trimmed && !clash && trimmed !== current) onSubmit(trimmed);
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor={id}>Name</Label>
        <Input
          id={id}
          value={name}
          maxLength={rosterTextMax}
          autoComplete="off"
          disabled={disabled}
          onChange={(event) => setName(event.target.value)}
          className={fieldClass}
        />
        {clash && <p className="text-xs text-destructive">Another entrant has this name.</p>}
      </div>
      <Button type="submit" className="h-11 w-full" disabled={disabled || !trimmed || clash || trimmed === current}>
        Save name
      </Button>
    </form>
  );
}
