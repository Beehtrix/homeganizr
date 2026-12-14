# Homeganizr — product specification

Status: Members can create or join a household, sign in, choose a new password from an emailed link, manage rooms and members, and use Now, Upcoming, All tasks and the task editor, pausing and deleting included. A member's agent can use the household with a personal access token ([[#Agent access]]). See [[#Screens in v1]] for the remaining scope.

Homeganizr is a web app for running a house. Version 1 covers household tasks and their scheduling. The purpose is to get things done; the app never judges.

## Principles

1. **No blame.** Misses and discards are stored in the database and shown nowhere. No statistics, streaks, miss counts or guilt copy. A task that is past its date is shown plainly, without alarm styling.
2. **Assignment is optional.** A task may be given to a person, a room, both or neither.
3. **Scheduling flexibility comes first.** The schedule rules below are the heart of v1 and must be exact.
4. **Deletion is final in the app** (owner's decision, 2026-12-08). When a member deletes a task or room, removes a member, or withdraws an invite, the database keeps the row with the time and who did it. The app and agents treat the row as absent, including in lists, counts and filters. There is no restore action. [[#Tokens|Agent token revocation]] also keeps the row and ends access. The member's own token list has the status described there. Housekeeping records such as sessions, throttles, rate-limit counters and expired confirmation or password links can be cleared from the database. See [[tenancy#Rooms]] and [[tenancy#Members and invites]].

## Vocabulary

| Term | Meaning |
|---|---|
| Task | The definition: a title, notes, a schedule, an optional [[#Time of day\|time of day]], a miss policy, an optional person and room. |
| Occurrence | One instance of a task that is to be done on or by a given date. A one-off task has one occurrence; a repeating task has a series. |
| Household | The group of people sharing the app. A deployment can hold many households; each sees only its own data. |
| Member | A person with their own login in the household. |
| Room | A named place in the house ("Kitchen", "Garage"). |

## Schedules

Dates are whole days in the household's time zone. A task can also carry an optional [[#Time of day|time of day]]; it says when in the day and orders the list, and changes nothing in the rules below, which all work on the day.

### One-off

Happens once. It has either:

- a **scheduled day** ("do this on 14 March"), or
- a **deadline** ("do this by 14 March"), or
- no date at all (to be done whenever).

### Repeats after completion

Example: change the AC filter every month.

- The rule is an interval: every N days, weeks, months or years.
- The next occurrence is due one interval after the day the previous one was **actually completed**, whether that was late or early.
- If the occurrence is discarded instead of completed, the next one is due one interval after the day it was discarded.
- The task has a **first due date**, which sets the very first occurrence. When creating it, a member can choose that date directly or give an earlier [[#Starting from the last time it was done|last-done date]] to count the interval from.

### Repeats on the calendar

Example: bulk trash, the first Wednesday of the month, every three months.

- The next occurrence is fixed by the calendar. Completing, missing or discarding an occurrence never moves it.
- Every calendar rule has a **counted-from date**. It anchors the cycle: for "every 3 months" it decides which months, for "every 2 weeks" which weeks. The first occurrence is the first date matching the rule that is on or after both the counted-from date and the day the task is created.
- Supported rules:
  - every N days, weeks, months or years, counted from a start date;
  - chosen weekdays, every N weeks ("Monday and Thursday, every week");
  - a day of the month, every N months ("the 15th, every 2 months"); if the month is shorter, the last day of the month is used;
  - an Nth weekday of the month, every N months ("first Wednesday, every 3 months"; "last Friday, every month").

### Ending a series

A repeating task runs until it is paused or deleted. It can optionally have an end date. Pausing and deleting are done from the task editor ([[#All tasks]]).

## Completing and discarding

- Any open occurrence can be completed or discarded by hand, whatever its miss policy.
- Neither action asks for confirmation. The row stays in place for 6 seconds with an **Undo** control, then leaves the list.
- Discarding leaves no visible trace once the undo period is over.
- There is no "done today" list. A completion is visible during the undo period and afterwards only in the task's own [[#Done before]] list in the editor.
- Future dates of a calendar task are projections. Only the nearest occurrence of a task can be completed early or discarded; later ones cannot be acted on.

## Pausing

- Only repeating tasks can be paused.
- Pausing closes the task's open occurrence silently (recorded as discarded by the member who paused) and removes the task from Now and Upcoming.
- Resuming after the task's end date produces no occurrence. It stays in All tasks, in a "Paused" section ([[#Pausing and resuming]]).
- A paused task is never brought up to date at the end of a day: nothing of it can expire or be replaced, since nothing of it is open.
- Resuming a calendar task continues on its calendar: the next occurrence is the first rule date on or after the day it is resumed.
- Resuming a repeats-after-completion task makes it due on the day it is resumed.

## Miss policy

Each task has one of two policies. The policy is independent of the schedule type.

| Policy | Behaviour when the date passes without completion |
|---|---|
| Auto-discard | The occurrence disappears on its own at the end of its day. |
| Stays until handled | The occurrence stays on the list until a member completes it or discards it by hand. |

Defaults: calendar tasks default to auto-discard; all other tasks default to stays until handled. The member can change the default on any task.

### Edge cases (decided)

- **Calendar task, stays until handled, next occurrence arrives while the previous is still open:** the task appears once. The older occurrence is closed silently and the new one takes its place.
- **Repeats after completion with auto-discard:** the next occurrence is due one interval after the missed date.
- **Completing early:** allowed for any occurrence. For a calendar task it closes the upcoming occurrence and the one after stays on its calendar date.

### Scheduling details (decided)

- **One open occurrence.** A task has at most one open occurrence. An active repeating task always has exactly one, which may be dated in the future. Later calendar dates are projections and are not stored.
- **Counted-from date in the past.** A calendar task's first occurrence is the first rule date on or after both its counted-from date and the day the task was created. A past date selects the cycle; it creates nothing from before the task existed.
- **No dates in the past when creating.** The first due date of a repeats-after-completion task, and the scheduled day or deadline of a one-off task, must be today or later. A calendar task's counted-from date may be in the past, since it only selects the cycle.
- **End dates** are inclusive. An end date before the counted-from or first due date is refused.
- **Weeks** run Monday to Sunday. For "every N weeks", the week containing the counted-from date is the first week.
- **Month cycles** count from the month of the counted-from date. A rule date in that month but before the counted-from date does not count.
- **No drift.** "Every N months" and "every N years" are always computed from the counted-from date, never from the previous occurrence. The 31st stays the 31st where the month has one; 29 February gives the 28th in other years.
- **Nth weekday.** The choices are first, second, third, fourth and last. There is no "fifth".
- **Repeats after completion with auto-discard, missed several times:** each next date is counted from the previous missed date.
- **Completing very early** a repeats-after-completion task counts from the completion day like any other completion, so the next date can be earlier than the one just completed.
- **After a long absence** (the app was not running), each task is brought up to date in one step, following its miss policy: an auto-discard occurrence whose day has passed is closed, and a stays-until-handled occurrence stays on the list however long the absence. Missed occurrences in between are recorded only for the last 366 days.
- **Stays until handled, calendar task, past its end date:** the last occurrence stays open until handled.
- **Editing a task's schedule** while an occurrence is open closes that occurrence silently, recorded as superseded, and starts the new schedule as if the task had just been created. One exception follows: changing only the interval or end date of a repeats-after-completion task.
- **Changing a task's miss policy** applies at once to the occurrence on the list: switching to auto-discard makes an occurrence whose day has passed disappear.
- Editing anything else leaves the occurrence alone.
- **Creating a task that can never occur** is refused: a calendar rule with no date between today and its end date, or an end date already in the past.
- **A new task cannot be created paused.**
- **Editing dates.** A schedule change follows the same date rules as creating a task. An unchanged schedule is never checked again, so a task whose first due date has passed can still be renamed or have its miss policy changed.
- **Changing only the interval or end date of a repeats-after-completion task** (owner's decision, 2026-12-05). The first due date is not checked again, so this is allowed even when that date has passed. The occurrence on the list is kept as it is, not superseded; the new interval counts from the next completion or discard. If nothing is on the list because the series had ended, and the new end date is today or later, the task comes back due on the day of the edit. The new end date itself follows the usual rules: not in the past. An end date that is left unchanged is not checked again, even if it has passed; changing only the interval of an ended series leaves it ended. An occurrence kept on the list that falls after the new end date stays until handled or expires on its own day, and nothing follows it. Under auto-discard, an occurrence whose day has already passed expires as it was scheduled; the new interval applies after that. A paused task stays paused.
- **Editing with nothing open.** A schedule change starts the new schedule even when the task had nothing on the list: a finished one-off given a new date comes back, and a series past its end date given a later end date restarts.
- **Editing a paused task.** Its schedule can be changed; it stays paused. Pausing and resuming are their own actions, not part of an edit.
- **Reordering the chosen weekdays** is not a schedule change.
- **Acting too late.** Completing or discarding an occurrence that has meanwhile expired or been replaced is refused, and the screen refreshes to show the current state. The request says which occurrence the member saw, so a replacement they never saw is not completed in its place. (As built: every occurrence has its own identity and the request names it, which says more than its date would.)
- **Previewing a paused task.** The editor of a paused task previews the dates it would have if it were resumed today. The task stays paused.
- **Resuming a calendar task before its counted-from date** gives the first rule date on or after both the resume day and the counted-from date.
- **Dates recorded for a state change:** done and discarded carry the day of the action; expired carries the occurrence's own date; superseded carries the date of the occurrence that replaced it, or the day of the edit.
- **"Every N"** accepts 1 to 999.

## Occurrence states

| State | Set by | Visible in the UI |
|---|---|---|
| Open | Creation | Yes |
| Done | A member | Yes, briefly, as confirmation and in the task's own history of completions |
| Discarded | A member | No, beyond the 6 seconds of Undo in the window where it was done |
| Expired | Auto-discard | No |
| Superseded | A newer occurrence replacing an open one, or an edit of the task's schedule | No |

All states are kept in the database with their timestamp and the member who acted. Only open and done are ever displayed. One thing is not kept: the next occurrence of a repeating task that an undo takes back ([[#Tasks that repeat after completion]]); it was open for a few seconds and was never anybody's to do, so it is removed and appears in no state.

```mermaid
stateDiagram-v2
    [*] --> Open: created
    Open --> Done: a member completes it
    Open --> Discarded: a member discards it, or pauses the task
    Open --> Expired: auto-discard, at the end of its day
    Open --> Superseded: a newer occurrence replaces it, or the schedule is edited
    Done --> Open: undo, within 6 seconds
    Discarded --> Open: undo, within 6 seconds
    Done --> [*]
    Discarded --> [*]
    Expired --> [*]
    Superseded --> [*]
```

The 6 seconds are what the member sees. The server allows a little longer, for a slow connection: see [[#Completing, discarding and undoing]].

## One-off tasks on Now

The first tasks that exist in the app are one-off tasks ([[#One-off]]): a member creates one in the task editor, sees it on Now, and completes or discards it there ([[#Completing and discarding]]). What follows is how that is built. The points marked "orchestrator's decision" were decided on 2026-12-06 while the owner was away and are open to the owner's correction; the others follow from the rules above.

### Where a task shows on Now

| The one-off task has | Before its date | On its date | After its date |
|---|---|---|---|
| A scheduled day | Not on Now; it is on [[#Upcoming]] once its day is within five weeks | Today | Still open, with "Since" and its date |
| A deadline | Any time, with "By" and its date | Today | Still open, with "Since" and its date |
| No date | Any time, with "Whenever" | | |

```mermaid
flowchart LR
    Created[Task created] --> Kind{Its date}
    Kind -- no date --> Any[Any time]
    Kind -- deadline ahead --> Any
    Kind -- scheduled day ahead --> Later[Not on Now yet]
    Kind -- today --> Today[Today]
    Any -- deadline day arrives --> Today
    Later -- its day arrives --> Today
    Today -- the day passes --> Open[Still open]
```

- "Today" is today in the household's time zone, decided by the server. The date at the top of Now is the household's day, not the device's.
- **A scheduled day in the future** (orchestrator's decision). The task is saved and is not on Now until its day. After saving, the editor goes to Now and one plain line there says so: "Saved. It will show on Now on" and the date. One exception: an editor opened from [[#Upcoming]] returns to Upcoming, where such a task shows.
- **Order inside a section** (orchestrator's decision). Today: in the order the tasks were created, oldest first. Still open: the earliest date first. Any time: tasks with a deadline first, the nearest deadline first, then tasks with no date, oldest first. Within one day, a [[#Time of day|time of day]] comes before all of this: see [[#The order of a day]].
- **Empty sections** (from the mockup). Today always shows, with a plain line when nothing is planned. Still open and Any time are hidden while they hold nothing.
- **The line under a title** (orchestrator's decision, from the mockup's wording). Today: "One-off". Still open: "Since" and the date, then "one-off". Any time: "By" and the date, or "Whenever", then "one-off". A date outside the current year shows its year. No count of days, no word such as "late" or "overdue" ([[#Principles]], principle 1).
- **The filters** (who, room) narrow the three sections: see [[#Filters]].
- **A new day** (orchestrator's decision). An open Now screen refreshes when the household's day turns, even on a quiet night when no task changes. It also reads again when the window comes back to the front and after any reconnection. See [[#When a day ends]].

### The editor, for a one-off task

- It asks for a title, optional notes, the date (on a day, by a deadline, no date), and optionally a person and a room. A new task starts as "on a day", today, with nobody and no room.
- **Title** (orchestrator's decision): 1 to 120 characters once the spaces around it are removed, with at least one visible character, and no invisible or control characters, by the same rule as a room's name ([[#Rooms]]), every kind of space stored as one ordinary space included. Two tasks may have the same title.
- **Notes** (orchestrator's decision): optional, up to 2000 characters, line breaks kept. Invisible and control characters other than line breaks are refused, and notes that hold only invisible characters are refused, not taken as empty.
- **The kinds offered.** The choice of kind shows only the kinds that are built. All three are: one-off, [[#Tasks that repeat after completion]] and [[#Tasks that repeat on the calendar, and auto-discard]]. The miss policy is chosen under "If the day passes", described in that last section; a one-off task starts on stays until handled, its default ([[#Miss policy]]).
- **In plain words.** The editor restates the schedule ("Once, on Saturday 12 December 2026.") with the sentence the server writes, as the mockup does.
- **Person** offers "Nobody" and each member of the household; **room** offers "No room" and the household's rooms in the household's order. Both start empty and both can be emptied again.
- **Editing.** The title of a task on Now opens the editor on it. Changing its title, notes, person or room leaves it where it is on Now. Changing its date is a schedule change and follows [[#Scheduling details (decided)]]: the new date must be today or later, the entry on the list is replaced silently, and a date left unchanged is never checked again, so a task from an earlier day can still be renamed.
- **Two people editing the same task** (orchestrator's decision): the last save wins. What is being typed in an open editor is never replaced by a change made elsewhere.
- The editor shows the task's [[#Done before|completion history]]. Deleting is in the editor's last panel ([[#Deleting]]). A one-off task cannot be paused ([[#Pausing]]).
- After saving or cancelling, the editor returns to the screen it was opened from (with the one exception of a task saved for a later day, above). While a save is on its way the form cannot be changed.
- A person or a room removed by someone else while the editor is open falls back, visibly, to "Nobody" or "No room".
- **Plain notes, at the field concerned.** An empty title, or "on a day" or "by a deadline" with no day chosen, gets a note when the form is submitted, without anything being sent. A date in the past, a person or a room that has just been removed, and the limits below get the server's note. A task that no longer exists shows "This task isn't here any more." with a way back to Now, which keeps the [[#Filters|filter]] the editor was opened with.

Current text validation gaps: the shared room-name and title validator can trim some control characters from the edges before checking them. The editor can omit a note consisting entirely of invalid whitespace before the server sees it.

### Completing, discarding and undoing

- The row of a completed or discarded task stays in place for 6 seconds with **Undo**, in the window where it was done. On every other open screen of the household it simply leaves the list, and comes back if the action is undone (orchestrator's decision: nothing is said elsewhere about what was discarded, and a completion is confirmed to the person who made it).
- The action is saved at once, not after the 6 seconds: reloading, or leaving the screen, during those seconds keeps it, and the chance to undo is gone.
- **Undo is refused once it is too late.** The server accepts an undo up to 10 seconds after the action (orchestrator's decision: the 6 seconds shown, plus room for a slow connection). After that the answer is a refusal and the screen shows the current state. Any member, or their agent, can undo within that time. Two rarer refusals, both orchestrator's decisions after the first reviews: an undo is refused when the task's date was changed in between (only the task's latest entry can come back), and when bringing the task back would take the household past its limit ([[#Limits]]).
- **Acting on something that changed meanwhile** (completed or discarded elsewhere a moment before, or its date edited): the action is refused and the screen is read again, as [[#Scheduling details (decided)]] says under "Acting too late". Nothing is said about who did what.
- **When the server cannot answer** (it is busy, or the connection failed), a plain note says so in the server's words and the list is read again; the task is shown as the server has it.

```mermaid
sequenceDiagram
    actor A as Member, window A
    participant S as Server
    actor B as Another open window
    A->>S: complete (or discard)
    S-->>A: saved
    S-->>B: the list changed
    Note over A: row stays 6 seconds with Undo
    Note over B: row leaves at once
    opt Undo pressed in time
        A->>S: undo
        S-->>A: open again
        S-->>B: the list changed
        Note over B: row is back
    end
```

### Limits

- **How many.** A household can have up to 1000 tasks with something still to do (orchestrator's decision: a ceiling nobody should meet, so the list cannot be flooded). One more is refused with a plain note.
- **How fast.** A member can make about 60 changes to tasks a minute, as for rooms, counting each task created or edited and each completion, discard and undo; beyond that a change is refused for a moment with a plain note.

### Live, and agents

- Changes by another member appear on Now without a reload, including a room renamed or removed from its tasks. See [[#Live updates]].
- Now, task edits and occurrence actions have generated MCP tools. A member's agent calls them with a token ([[#Agent access]]).

## Tasks that repeat after completion

The second kind of task in the app: [[#Repeats after completion]]. A member creates "Change the AC filter, every month", completes it, and the next one is set one month from that day. The scheduling rules are above ([[#Schedules]], [[#Scheduling details (decided)]]); what follows is how the screens carry them. Everything said for one-off tasks ([[#One-off tasks on Now]]) holds here unless this section says otherwise. The points marked "orchestrator's decision" were decided on 2026-12-06 while the owner was away and are open to the owner's correction.

```mermaid
flowchart LR
    Created[Task created, first due date] --> Wait[Not on Now yet]
    Created -- first due today --> Today[Today]
    Wait -- its day arrives --> Today
    Today -- the day passes --> Open[Still open]
    Today -- completed or discarded --> Next[Next one set: that day plus the interval]
    Open -- completed or discarded --> Next
    Next -- Undo, in time --> Back[Back where it was, the next one taken away]
    Next --> Wait
    Next -- it would fall after the end date --> Ended[Nothing follows]
```

### In the editor

- **The kind of task.** The "When" panel opens with a choice of cards, as on the mockup: "One-off", "Repeats after completion" and, since [[#Tasks that repeat on the calendar, and auto-discard]], "Repeats on the calendar". A new task still starts as one-off.
- **The rule.** "Every" N, a unit (days, weeks, months, years), "after it's done"; N is 1 to 999. A **first due** date, which starts as today and must be today or later. Choosing this kind for a new task starts it at every 1 month.
- **Ends on a date.** A switch, off at first; when on, a date. The rules for end dates are in [[#Scheduling details (decided)]]: inclusive, not before the first due date, not in the past.
- **If the day passes.** A task of this kind starts on stays until handled, its default ([[#Miss policy]]); the member can choose auto-discard ([[#If the day passes]]).
- **In plain words.** The sentence and its note come from the server, as for a one-off task. Under the dates, one line says what they assume: "If each one is done on its day. Done early or late, the rest move with it." When an end date leaves fewer than three dates, that line is replaced by "Then it ends.", as on the mockup.
- **The dates shown for a task that already exists** (orchestrator's decision) are the ones saving would give, not the ones a new task would get: a task whose first due date has passed is never told its date is in the past unless that date was changed ([[#Scheduling details (decided)]], "Editing dates"). This holds for one-off tasks too. For a task that is on Now, the list starts with the date it has there.
- **Changing the kind** of an existing task, in either direction, is a schedule change like any other. Changing only the interval or the end date keeps what is on the list, as the owner decided ([[#Scheduling details (decided)]]).
- Pausing and deleting are in the editor's last panel ([[#All tasks]]).

### Starting from the last time it was done

When creating a task that repeats after completion, **First due** starts as today. Switch to **Last done** to count the interval from an earlier day in the household's time zone. For example, a task repeated every week and last done three days ago is first due in four days.

The editor previews the calculated date. The same calendar arithmetic applies as after an ordinary completion, including shortening a month or year to its last day when needed. The first due date must be today or later and on or before the end date, if one is set. The editor gives a note at the field if the date or interval needs adjusting. A last-done date of today or later gets its note as soon as it is picked.

The earlier date is used once to calculate the first due date. The task starts with that first occurrence, and [[#Done before|its history]] starts with completions recorded in the app. Editing an existing task uses its first due date and follows [[#Scheduling details (decided)]]. A calendar task continues to use its own counted-from date to select its cycle.

### On Now

- A task of this kind is on Now from its date: **Today** on the day, **Still open** afterwards, and nowhere before; until then it is on [[#Upcoming]]. It is never under Any time.
- **The line under a title** (from the mockup). Today: "Every month after it's done", "Every 2 weeks after it's done". Still open: "Since" and the date, then the same words. Nothing counts the days.
- **A first due date in the future** behaves like a one-off task saved for a later day: the editor goes to Now and the line "Saved. It will show on Now on" and the date says so.

### Acting on a repeating task

- Completing or discarding sets the next one at once: one interval after that day ([[#Repeats after completion]]). Done very early, the next one can be earlier than the one just completed.
- **The row says when the next one is** (orchestrator's decision). During the 6 seconds of Undo, the row of a repeating task adds "Next one on" and the date, after a completion and after a discard alike. It is what makes the repetition visible at the moment of acting; the next one is then listed on [[#Upcoming]] when it falls within five weeks. When nothing follows, because the next date would fall after the end date, the row says nothing more.
- **Undo takes the next one back too.** Undoing, in the same time as for any task ([[#Completing, discarding and undoing]]), puts the task back as it was and removes the next one, which leaves no trace: it was never anybody's to do (orchestrator's decision: it is removed, not kept under a hidden state). An undo is refused, with the usual "too late" answer, when the next one is no longer there to take back: completed, discarded, or replaced by an edit of the schedule. An edit of only the interval or the end date keeps the next one, so an undo still works after it.
- **How many.** A repeating task that has not ended always has something to do, today or later, so it always counts towards the household's 1000 ([[#Limits]]). Completing, discarding and undoing never change that count while the series runs, so none of them is refused for it. The one exception is undoing the action that ended a series: it brings a task back, and is refused at the limit like any other undo.
- **Live updates and tools.** Now follows changes as it does for one-off tasks. The generated action tools return the next date when there is one. A member's agent uses them with a token ([[#Agent access]]).

## Tasks that repeat on the calendar, and auto-discard

The third kind of task: [[#Repeats on the calendar]]. A member creates "Bulk trash, first Wednesday every 3 months"; it shows on Now on that Wednesday, and if nobody does it, it is gone the next morning and the following date is unchanged. With this kind comes the choice of [[#Miss policy]] for every task. The rules are above ([[#Schedules]], [[#Miss policy]], [[#Scheduling details (decided)]]); what follows is how the screens carry them. Everything said for the two earlier kinds holds here unless this section says otherwise. The points marked "orchestrator's decision" were decided on 2026-12-07 and are open to the owner's correction.

### In the editor

- **The rule.** A choice of four, in a list whose labels are short enough to show whole on a phone ("Regular interval", "Chosen weekdays", "A day of the month", "Weekday of the month"): every so many days, weeks, months or years; chosen weekdays, every N weeks; a day of the month, every N months; an Nth weekday of the month, every N months. N is 1 to 999. Choosing this kind for a new task starts it at every 1 week (orchestrator's decision). Chosen weekdays start with none chosen and the day of the month at 1.
- **Counted from** a date, which starts as today and may be in the past: it only selects the cycle ([[#Scheduling details (decided)]]). A line under it says so, as on the mockup, and adds that a new schedule never starts before today.
- **Ends on a date**, as for the other repeating kind.
- **In plain words.** The sentence, its note ("Fixed to the calendar: doing it early or late never moves the next one.") and the next three dates come from the server. Two more lines exist because a calendar rule cannot be understood without them: while no weekday is chosen, "Pick at least one weekday." and "Pick a weekday to see the dates."; and when the rule has no date before its end, the server's own note for a new task, or "No dates left before it ends." for an existing task whose series has run out. See [[#Next dates in the editor]] for how the dates are displayed and refreshed.
- **Saved for a later day.** A calendar task whose first date is after today behaves like the others: the editor goes to Now and says "Saved. It will show on Now on" and the date.

### If the day passes

- The editor shows the choice between **Auto-discard** and **Stays until handled** for every kind of task (owner's decision, 2026-12-07), with one exception: a one-off task with no date, which has no day that could pass. Such a task always stays until handled: that is what is saved for it, whatever was chosen before its date was removed, and whoever asks, a member or an agent. Given a date later, it takes the policy chosen then.
- A new task follows its kind's default ([[#Miss policy]]) until the member touches the choice; after that it stays as chosen, even if the kind is changed. An existing task shows what it was saved with, and changing its kind never changes its policy silently. Tasks that existed before this choice did keep staying until handled.
- The plain-words box says which applies, as on the mockup: "If the day passes: Drops off" or "Stays".
- Switching a task to auto-discard when its day has already passed takes it off the list at once, as [[#Scheduling details (decided)]] says. Nothing warns about it (owner's decision, 2026-12-07): a warning would have to speak of the miss.

### On Now

- A calendar task is on Now from its date: **Today** on the day, **Still open** afterwards if it stays until handled, and nowhere before. It is never under Any time.
- **The line under a title** (from the mockup). "Every 2 weeks", "Monday and Thursday, every week", "The 2nd, every 6 months", "First Wednesday, every 3 months". Still open: "Since" and the date, then the same words.
- Completing or discarding it, on its day or before, shows "Next one on" and the date during the 6 seconds of Undo, and Undo takes the next one back, exactly as in [[#Tasks that repeat after completion]]. The next date is the calendar's: doing it early or late never moves it.

### When a day ends

```mermaid
sequenceDiagram
    participant C as The household's midnight
    participant S as Server
    actor N as An open Now screen
    C->>S: the day has turned
    C->>N: the household's date changes
    N->>S: ask for Now again
    alt auto-discard, not done
        S->>S: close it (expired), set the next one if the task repeats
    else stays until handled, calendar, next date arrived
        S->>S: close the older one (superseded), open the new one
    else stays until handled, otherwise
        S->>S: nothing: it stays
    end
    opt Any task changed
        S-->>N: the list changed
    end
    S-->>N: the household's day and current lists
```

- The day is the household's day ([[#Schedules]]): midnight in the household's time zone, whatever the daylight-saving change that night.
- The server's background job brings a household up to date within about a minute of its midnight (owner's decision, 2026-12-07). Task changes also reach open Now screens through [[#Live updates]]. An open Now screen asks for a fresh list at the change of day, even if there is no live message. Whenever Now is read, the server brings the household up to date first. If that is still going on when Now is asked for, the answer is a plain "The list is being brought up to date. Try again in a moment.", and the screen tries twice more by itself, keeping the list it already had in view, then offers "Try again". See [[scheduling#Rolling occurrences forward]] for how the background job scales.
- If a refresh arrives just before the server's day changes, Now keeps the previous day visible and makes up to four follow-up reads. When the new list arrives, keyboard focus stays on the same control if it moves with its row. The browser's refresh timing is described in [[frontend#Frontend data]].
- What follows an auto-discarded occurrence is the rule's: the next calendar date for a calendar task, one interval after the missed date for a task that repeats after completion, nothing for a one-off task.
- **Nothing shows it** ([[#Principles]], principle 1). No message, no mark, no count, on any screen or to an agent. The row leaves as it would if someone had discarded it elsewhere.
- **Acting at midnight.** Completing or discarding a row that has just expired or been replaced is refused and the screen is read again ("Acting too late", [[#Scheduling details (decided)]]).
- **Undo across midnight** (orchestrator's decision, from what the scheduling rules give). An undo pressed in time is accepted even if midnight fell in between; the task comes back and is then treated like any other task of the new day: under auto-discard it is gone, with today's occurrence in its place if the rule has one. An undo is refused, with the usual "too late" answer, when the next occurrence it would take back has itself been overtaken by the new day.
- **There is no way to move the clock** to try this (owner's decision, 2026-12-07): no setting shifts the server's time. The behaviour around midnight and daylight-saving changes is proved by tests that hand the time to the code.

## Done before

An existing task's editor shows its three most recent completions, newest first, for every kind of task, including paused tasks. Each row gives the day the member actually completed it in the household's time zone and who did it. A completion by someone who has since been removed names a former member. If there are no recorded completions, the panel says so plainly. Undoing a completion removes it from the panel. The panel follows changes while the editor is open and preserves what the member has typed.

## Next dates in the editor

The editor puts a short, localized weekday tag beside each date. It highlights today in the household's time zone and marks it in words. The sentence includes the [[#Time of day|time of day]] when set, written in the member's [[#Time format|time format]].

The first preview appears as soon as the editor has enough information. While a member changes a valid schedule, the editor waits briefly for them to finish and keeps the previous preview visible until the new answer arrives. A schedule the server refuses stays explained in the same way until the next answer arrives. While the rule is incomplete, the box stays in place and says what is still needed; it shows no dates. The server calculates the dates using the same scheduling rules it applies when saving.

## Time of day

A task can have a time of day: "Take the bins out, Thursday at 8:00 PM". It is optional, and a task without one shows no time anywhere. The owner's decisions of 2026-12-07 are marked; the other points are the orchestrator's, of the same day, and open to the owner's correction.

- **Every task is due at a moment** (owner's decision). With a time, that moment is the time on its day, in the household's time zone. Without one, it is the very end of its day: "even a timeless task is a 23:59:59". That end of day is never displayed.
- **The time is an indication, and it orders the list. Nothing else** (owner's decision). Everything the app does by itself looks at the day alone: auto-discard still happens at the end of the day ([[#Miss policy]], [[#When a day ends]]), a task is on Now for its whole day, and the next date of a repeating task is worked out from days. A time never makes anything happen.
- **Nothing changes when the time passes** ([[#Principles]], principle 1). The row looks the same before and after its time: no colour, mark, count or word. It keeps its place in the order and stays on Now for the rest of its day, and beyond if it stays until handled.
- **No reminders.** A time notifies nobody ([[#Out of scope for v1]]).
- **Which tasks.** Any task that has a day: a one-off on a day, a one-off with a deadline ("by Friday at 5:00 PM"), and both repeating kinds. A one-off task with no date has no day, so it has no time: the editor does not offer one and the server refuses one.
- **The time belongs to the task**, so every occurrence of a repeating task has it. A task that repeats after completion keeps its time whenever it was done: "every week at 8:00 AM", completed on a Tuesday evening, is due the next Tuesday at 8:00 AM.
- **To the minute.** Any minute of the day, from midnight to 23:59.

### The order of a day

Wherever tasks of one day are listed, they are in the order of their due moments: tasks with a time first, the earliest first, then tasks without a time, in the order they already had (the oldest first). Two tasks at the same time keep that same older-first order.

- **Now, Today:** that order.
- **Now, Still open:** the earliest date first ([[#Where a task shows on Now]]), then that order within a date.
- **Now, Any time:** tasks with a deadline by date, then that order within a date; tasks with no date after them, as before.
- **[[#Upcoming]]** groups by date and follows that order inside each date.

```mermaid
flowchart LR
    T[A task on a given day] --> Q{Has a time?}
    Q -- yes --> M[Due at that time]
    Q -- no --> E[Due at the end of the day]
    M --> O[Ordered by due moment, earliest first]
    E --> O
    O --> S[Same moment: order by the typed time]
    S --> C[Same typed time: the older task first]
```

- **Daylight-saving changes.** The time shown is always the time that was typed. For the order, a time that does not exist on a day (the clocks jump over it) counts as the moment the clocks jump to, and a time that happens twice (the clocks go back) counts as its first pass. Two tasks that land on the same moment this way are ordered by the time typed. Since only the order depends on the moment, this can never discard, hide or delay a task.

### In the editor

- In the "When" panel, a switch, **At a set time**, off for a new task; when on, a time field. It is there for every kind of task, and absent for a one-off task with no date.
- The switch on with no time chosen gets a plain note at the field when the form is submitted, without anything being sent.
- The time field is the browser's own, so while a time is being picked it is shown the way the device writes times. Everywhere it is read afterwards, the row and the plain-words sentence, it follows the member's [[#Time format|time format]].
- **Changing only the time is not a schedule change** ([[#Scheduling details (decided)]]). The task stays on the list as it is and only moves in the order. A time earlier than now is accepted, today included: a time is never "in the past" for the app.
- Removing the date of a one-off task removes its time.
- **In plain words.** The sentence carries the time when there is one: "Once, on Saturday 12 December 2026, at 8:00 AM."

### On a row

- The time shows on the row of a task that has one, in the member's time format, and reads the same all day. A row without a time has nothing in its place. It stays on the row during the 6 seconds of Undo, after a completion and after a discard alike.
- "Next one on" and "Saved. It will show on Now on" still give a date only.

### Time format

- **A member's own choice** (owner's decision, 2026-12-07): how a time is written is personal, like the language, while the time zone belongs to the household. Each member chooses **12-hour** ("8:00 PM") or **24-hour** ("20:00") on the House screen, under the language.
- Until a member chooses, the format follows their language: 12-hour in English, 24-hour in French and Spanish. Once chosen it stays, whatever the language.
- It is saved with the account and follows the member to every device, live, as the language does ([[#Live updates]]). Text written by the server, the plain-words sentence included, uses it too.

### Agents

The generated task tools use hours and minutes on a 24-hour clock in the household's time zone. A member's agent can read, set and remove that field ([[#Agent access]]). The member's format controls how the time is written for people.

## Upcoming

The screen that shows what is coming: every task with a day after today, grouped by date, with the nearest occurrence of each task open to being completed or discarded early ([[#Completing and discarding]]). The owner's decisions of 2026-12-07 are marked; the other points are the orchestrator's, of the same day, and open to the owner's correction.

### What it shows

- **Five weeks, rolling** (owner's decision). Upcoming always covers the 35 days that start tomorrow, in the household's time zone, and nothing further. There is no key to see more; All tasks will give every task's next date.
- **Nothing from today or the past** ([[#Screens in v1]]). A task that is on Now under Today or Still open is not repeated here; only its later dates are, if it repeats on the calendar.
- **Which dates of which task:**

| The task | On Upcoming |
|---|---|
| One-off, on a day after today | On that day. |
| One-off, with a deadline after today | On its deadline day, marked "Deadline". It is also on Now under Any time ([[#Where a task shows on Now]]). |
| One-off with no date | Never. |
| Repeats after completion | Once, on its next date, when that date is after today. Later dates depend on when it gets done, so none is shown. |
| Repeats on the calendar | On every date its rule gives inside the five weeks, up to its end date. |

- **Days with nothing planned are not listed.** When the five weeks hold nothing, the screen says so plainly: "Nothing coming up".
- **Inside a date**, rows follow [[#The order of a day]].
- **A row** is the row of Now: the [[#On a row|time]] when the task has one, in the member's [[#Time format|time format]], the title, which opens the editor, the schedule in the same words as on Now ("Every 2 weeks", "Every month after it's done", "One-off"), and the person and room. A one-off task shown on its deadline day reads "Deadline", then "one-off". No row says "Since" or "By": the date is the heading it sits under.
- **Date headings.** Each date has a heading: "Tomorrow" for the first day, the weekday for the others, with the date under it and, except for tomorrow, how far it is ("this week", "next week", "in two weeks", up to "in five weeks"; weeks run Monday to Sunday). On a phone the heading of the date being read stays at the top of the list.
- **Jumping to a date, on computer** (from the mockup). Beside the list a small calendar shows the weeks the screen covers, Monday to Sunday. Days with something planned are raised keys; pressing one moves the list, and the keyboard, to that date. Today is lit and opens Now. The calendar is not shown on a phone.
- **The filters** (who, room) narrow the list: see [[#Filters]].

### Acting early

- **Only the nearest occurrence** (owner's decision, confirming [[#Completing and discarding]]). A task has one open occurrence ([[#Scheduling details (decided)]], "One open occurrence"). The row that is that occurrence has the checkbox and Discard, exactly as on Now. Every later date of a calendar task is a projection: a plain row with no controls.
- **A task that is on Now cannot be acted on from Upcoming.** Its nearest occurrence is the one on Now, today's or one still open from before; its Upcoming rows are all projections. One exception is not an exception: a deadline task is on Now under Any time and on Upcoming on its deadline day, and both rows are the same occurrence, so both can be acted on.
- **Completing or discarding** works as on Now ([[#Completing, discarding and undoing]]): no confirmation, the row stays 6 seconds with Undo, and for a repeating task it adds "Next one on" and the date.
- **What follows.** For a calendar task, the following date stays on its calendar: its row was already on the screen as a projection, and it becomes the one that can be acted on. For a task that repeats after completion, the next one is one interval after today, and it shows on its date if that is inside the five weeks. A one-off task simply leaves.
- **Undo** takes the next one back, as everywhere ([[#Tasks that repeat after completion]]): the task returns to its date and the following row is a projection again.

```mermaid
flowchart LR
    R[A row on Upcoming] --> Q{Is it the task's open occurrence?}
    Q -- no, a later calendar date --> P[Plain row, no controls]
    Q -- yes --> A[Checkbox and Discard]
    A -- completed or discarded --> U[Row stays 6 seconds with Undo]
    U --> K{Kind of task}
    K -- calendar --> C[The following date, already listed, can now be acted on]
    K -- repeats after completion --> N[Next one listed one interval after today, if within five weeks]
    K -- one-off --> G[Nothing follows]
```

### Staying current

- **Live.** A task created, edited, completed, discarded or brought back by anyone in the household, or by their agent, shows on every open Upcoming screen without a reload ([[#Live updates]]), as do a renamed or removed room and a member who leaves. In other windows a completed or discarded row simply leaves.
- **A new day.** Upcoming is read again when the window comes back to the front and after any reconnection, like Now ([[#Where a task shows on Now]], "A new day"); it does not turn over by itself at midnight while it stays in front. Whenever it is read, the household is brought up to date first ([[#When a day ends]]), with the same plain answer and the same retries if that is still going on.
- **Acting too late** is refused and the screen is read again, as on Now.
- **The editor.** A task opened from Upcoming returns to Upcoming after saving or cancelling, including when it was saved for a later day, since Upcoming is where such a task shows. Opened from anywhere else, a task saved for a later day still goes to Now with "Saved. It will show on Now on" and the date.
- **Agents.** What is on Upcoming is available through MCP ([[#Agent access]]): the same five weeks, the same rows, and which of them can be acted on. An agent completes or discards from it with the operations it already has. Nothing missed, discarded, expired or replaced is in it.

## All tasks

The screen that shows the tasks themselves, not their dates: every task of the household that has something to do, with its schedule in words and when it is next, and the paused ones apart. Pausing, resuming and deleting are done in the task editor, which every row opens. The owner's decisions of 2026-12-08 are marked; the other points are the orchestrator's, of the same day, and open to the owner's correction.

### What it shows

- **Two sections.** **Running** holds every task that has something to do, today, later or whenever. **Paused** holds the paused ones, under the line "Nothing new until resumed"; it is hidden while it holds nothing.
- **Finished tasks are not listed** (owner's decision). A one-off task that is no longer on any list, and a repeating task past its end date, have nothing to do and simply are not here. Nothing says why a task left, so a discarded or expired one-off leaves no trace here either ([[#Principles]], principle 1).
- **A row** has the title, which opens the editor, the schedule in the same words as on Now ("Every 2 weeks", "Every month after it's done", "One-off"), when it is next, the person and room, and an "Edit" key that opens the editor too.
- **Next** says one thing:

| The task | Next |
|---|---|
| Is on Now for today | "Today" |
| Is on Now from an earlier day | "On the list now" |
| Has its next date tomorrow | "Tomorrow" |
| Has its next date later | The date, with its weekday; with its year when it is not this year |
| One-off with a deadline ahead | "By" and the date |
| One-off with no date | "Any time" |
| Paused | A "Paused" tag, and nothing else |

- "On the list now" gives no date and counts nothing: it says where the task is, not since when ([[#Principles]], principle 1). A paused row says nothing about when or by whom it was paused.
- **The time of day** follows the next date on the row of a task that has one, in the member's [[#Time format|time format]]. A paused row shows none.
- **Find.** A field searches by name: a row stays when its title contains what was typed, ignoring case and accents. It applies to both sections. When nothing matches, the screen says "No tasks match" with a "Show every task" key that empties the field and the [[#Filters|filters]].
- **Sort**, for Running: **Next date** (the default) or **A to Z**. By next date: the tasks on Now for today first, then those on the list from earlier days, the earliest first, then the later dates in order, then deadlines with them at their date, and the tasks with no date last; inside one date, [[#The order of a day]]. A to Z is by title in the member's language, ignoring case and accents. Paused is always A to Z.
- **Find and Sort are in the address**, like every choice of view: they are still there after a visit to the editor, a reload or the back key, and are not saved with the account.
- **Nothing yet.** With no task at all, the screen says "No tasks yet" and offers to add one.
- **The filters** (who, room) narrow the list: see [[#Filters]].

### Pausing and resuming

The rules are in [[#Pausing]]; this is how the editor carries them.

- The editor of an existing task ends with a panel, **Pause or delete**. Its "Paused" switch is there for a repeating task only.
- **The switch acts at once**: it is its own action, not part of saving ([[#Scheduling details (decided)]], "Editing a paused task"). Whatever else is being typed in the form stays as it is, unsaved. It asks for no confirmation: switching it off again is the way back.
- **Pausing** takes the task off Now and Upcoming on every open screen and moves it under Paused. What was on the list is closed silently ([[#Pausing]]); no Undo row is shown anywhere, and nothing says it happened. The hint under the switch says what it does: "While it is paused, it is off Now and Upcoming and nothing new turns up. Turn the switch off to pick it up again."
- **While paused** nothing happens to the task by itself: no date arrives, nothing expires. It can still be edited, and stays paused. It does not count towards the household's 1000 tasks with something to do ([[#Limits]]); a household can hold up to 1000 paused tasks, a ceiling nobody should meet.
- **Resuming** gives the task its next date as [[#Pausing]] says, and it is back under Running, and on Now or Upcoming when its date is there. A task paused and resumed on the same day gets that day again when its rule gives it. A task that repeats after completion is due on the day it is resumed even when its first due date had not come yet.
- **Resuming a task that has ended.** When the end date has passed, or the rule has no date left before it, the task is not resumed: it stays paused, and a plain note says "It has ended. Give it a later end date to pick it up again." (This is what "stays in All tasks, in a Paused section" means in [[#Pausing]].)
- **Resuming at the limit.** Resuming brings back a task with something to do, so it is refused, with the usual note, when the household is at its 1000 ([[#Limits]]).
- **An undo after a pause.** An action taken just before the pause cannot be undone once the task is paused: the answer is the usual "too late".
- Pausing a task that someone else has just paused, or resuming one just resumed, is simply accepted.
- **A finished task cannot be paused.** A repeating task with nothing left to do (past its end date) is not listed; pausing it would put it back under Paused, so it is refused with the same plain note as a resume that comes too late.

```mermaid
stateDiagram-v2
    [*] --> Running: created
    Running --> Paused: pause (what was on the list is closed silently)
    Paused --> Running: resume (calendar: next rule date from today, after completion: due today)
    Paused --> Paused: resume after it has ended (refused, plain note)
    Running --> Finished: nothing left to do
    Finished --> Finished: pause (refused, plain note)
    Finished --> Running: edited with a new date or a later end date
    Running --> [*]: deleted
    Paused --> [*]: deleted
    Finished --> [*]: deleted
```

### Deleting

- **Any task, by any member**, from the same panel of the editor: "Delete task". It asks for confirmation in a dialog that names the task, says that it leaves every list for good and cannot be undone, and, for a repeating task that is not paused, suggests pausing for a break. "Keep it" closes the dialog.
- **Deleting takes the task off every list at once**, on every open screen: Now, Upcoming and All tasks. Whatever was on the list is closed silently, as for a pause. The editor then returns to the screen it was opened from.
- **It cannot be brought back** in the app, and there is no Undo. An editor open on it elsewhere says "This task isn't here any more." when it next reads or saves.
- **What is kept** (owner's decision). The task and its history stay in the database, marked as deleted, and are shown nowhere and to no agent. Nothing in the app reads them again.
- An undo of an action taken just before the delete is refused as "too late".

### Staying current

- **Live.** A task created, edited, paused, resumed, deleted, completed or discarded by anyone in the household shows on every open All tasks screen without a reload ([[#Live updates]]), as do a renamed or removed room and a member who leaves. What is typed in the Find field and the chosen sort stay.
- **The editor.** A task opened from All tasks returns to All tasks after saving, cancelling or deleting, as one opened from Upcoming returns to Upcoming ([[#Staying current]]).
- **A new day.** All tasks is read again when the window comes back to the front and after any reconnection, and the household is brought up to date first, as for Now and Upcoming ([[#Upcoming]], "Staying current"), with the same plain answer and retries.
- **How fast.** Pausing, resuming and deleting count among a member's changes to tasks ([[#Limits]]).
- **Agents.** The list, pausing, resuming and deleting have generated MCP tools ([[#Agent access]]); the list holds nothing finished, deleted, missed or discarded. Deleting has its tool too (owner's decision, 2026-12-08): the task is kept in the database, so an agent may do it; its description says that the task leaves every list and that the app cannot bring it back.

## People and rooms

- Each member signs in with their own account. All members see all tasks in the household.
- A task may be assigned to one member and to one room. Both are optional.
- Members can filter tasks by "mine", by member, by "nobody's" (unassigned) and by room: see [[#Filters]].
- Any member can create, edit, complete and discard any task, and manage rooms.
- The member who created the household is its **owner**. Only the owner can change household settings (the time zone and agent access: [[#The household]]) and add or remove members. There is one owner in v1 and ownership cannot be transferred.
- Each member has a colour marker, unique within the household.
- Removing a room leaves its tasks without a room. Removing a member leaves their tasks unassigned. Both ask for confirmation.

### Filters

A member narrows what they see to their own tasks, another member's, nobody's, or a room. The filters are on Now, Upcoming and All tasks, and behave the same on each. They only choose what is shown: nothing about a task changes, and every member still sees every task by choosing **Everyone**.

- **Who.** Everyone (the start), Mine, one key for each other member in the order House lists them, then Nobody's: the tasks given to no one. Always shown, also when there is no task yet.
- **Room.** Any room (the start), then one key for each room in the household's order ([[#Rooms]]). Not shown while the household has no room. There is no key for "no room" (owner's decision, 2026-12-08).
- **Together.** A choice of who and a choice of room combine: a task is shown when it matches both. On All tasks they also combine with Find and with the sort, and narrow the Paused section like the running one; a section left with nothing is not shown.
- **No scoreboard.** No key carries a count, and nothing near the filters says how much a member has to do, has done or has left ([[#Principles]]).
- **Nobody's is ordinary.** A task given to no one, or to no room, is not something to fix, and no wording says otherwise.
- **In the address** (orchestrator's decision, open to the owner's correction): `who=me`, `who=none` or `who=` a member, and `room=` a room; nothing for Everyone and Any room. Reloading keeps the filter. Each choice is a step that back undoes. A link shared with another member shows them the same filter, and `who=me` is always the member reading it.
- **It follows the member** (owner's decision, 2026-12-08). The links between Now, Upcoming and All tasks carry the filter, so "Mine" stays "Mine" from one screen to the next, and the editor's way back returns to the filtered screen it was opened from; the editor's ways out that lead to Now keep the filter too. All tasks' Find and sort stay its own. Nothing is kept on the device: opening the app starts with Everyone and Any room, and so does reaching a list through the menu from House or from the editor (orchestrator's decision).
- **A member or a room that is gone.** A filter on a member who was removed or a room that was deleted, in an old link or while the screen is open, goes back to Everyone or Any room without a note or an error (orchestrator's decision); the tasks themselves are then nobody's or without a room, as [[#People and rooms]] says.
- **Nothing matches.** When the filter hides everything a screen had, the screen says so in its own words ("Nothing here today" on Now, "Nothing coming up here" on Upcoming, "No tasks match" on All tasks), with a key that shows everything again. On All tasks that key also empties Find and keeps the sort. A screen that had nothing anyway keeps its usual words, filter or not (orchestrator's decision): the filter is not what emptied it. On Now, Today alone says "Nothing here today" when the filter hid its rows and the other sections still show some.
- **A row being undone stays.** On Now and Upcoming a row just completed or discarded keeps its place until its undo ends, whatever the filter.
- **Upcoming's calendar.** A day with nothing matching is not listed, and its day on the small calendar is not a key.
- **Live.** A task changed by someone else leaves or joins the filtered list without a reload ([[#Live updates]]); the keys follow members who join or leave and rooms that are added, renamed, moved or removed.

```mermaid
flowchart TD
    A[Address read: who and room] --> B{Member and room lists loaded?}
    B -- not yet --> W[Keep the filter as asked]
    B -- yes --> C{Member or room still there?}
    C -- yes --> D[Show the tasks matching both]
    C -- no --> E[Back to Everyone or Any room, address cleaned]
    E --> D
    D --> F{Anything to show?}
    F -- no --> G[Filtered empty state with a key to show everything]
```

### Rooms

Rooms are managed on the House screen (see [[#Screens in v1]]), by any member (owner's decisions, 2026-12-06, unless marked otherwise).

- **Name.** 1 to 40 characters once the spaces around it are removed, with at least one visible character. Nothing invisible can make two rooms differ: characters that cannot be seen or that show as a blank (control characters, invisible formatting marks, line breaks, blank fillers) are refused; the few invisible marks that real names need, the joiners inside emoji families or Persian words, are kept when they stand between two visible characters (or right after an emoji's own selector), one at a time, but never make a name count as a different one; and every kind of space is stored as one ordinary space, so "Living  room" with two spaces, or with a non-breaking space, is "Living room". Emoji are fine. Letters of different alphabets that happen to look alike (a Latin K and a Cyrillic К) are different letters and are not unified (orchestrator's decision: out of scope for v1). "Ignoring case" covers accents and other alphabets: "Écurie" and "écurie" are the same name. The field does not cut a long name while it is typed: a name over 40 characters gets a plain note when it is submitted. Two rooms of one household cannot have the same name, ignoring case: "kitchen" is refused while "Kitchen" exists, with a plain note under the field. The same rules apply to a rename.
- **Order.** A new room goes last. A member can move a room by dragging it, or with the keyboard from the same handle (orchestrator's decision: nothing in the app is reachable by pointer only). The order belongs to the household: everyone sees the same one, and it is the order the room filter and the task editor will offer.
- **Removing** asks for confirmation, naming the room. Its tasks keep going, without a room; nothing else about them changes. Removing cannot be undone, but a room is only a name: adding it again is the way back, and the tasks it had are not put back in it.
- **How fast.** A member can make about 60 changes to the rooms a minute (orchestrator's decision, from the security review); beyond that a change is refused for a moment with a plain note. Nobody arranging rooms by hand should meet it: moving a room with a held key counts as one change.
- **How many.** A household can have up to 100 rooms (orchestrator's decision: a ceiling nobody should meet, so the list cannot be flooded).
- **Live.** Room changes appear on every open House screen without a reload. See [[#Live updates]].
- **Agents.** The room operations have generated MCP tools. A member's agent uses them with a token ([[#Agent access]]).

```mermaid
flowchart LR
    Add[Add a room] --> List[Listed last]
    List -- rename --> List
    List -- drag or keyboard --> Moved[New place, for the whole household]
    Moved --> List
    List -- remove --> Confirm{Confirm?}
    Confirm -- keep it --> List
    Confirm -- remove --> Gone[Room gone, its tasks keep going without a room]
```

### Members and invites

Members are managed on the House screen (see [[#Screens in v1]]), in its Members panel. Every point here was decided on 2026-12-06 while the owner was away, by the orchestrators, and is **open to the owner's correction**; those marked "main orchestrator" were given to this slice, the others were decided while building it.

- **Who sees what** (main orchestrator). Every member sees the list of members: a colour marker and a name each, oldest first, with "You" on their own row and "Owner" on the owner's row ([[#The household]]). Only the household's owner sees the rest: the invites still waiting, the form to add a member, and the key to remove one. The owner cannot remove themselves. Emails of members are shown to nobody; the owner sees the address of an invite that is still waiting, since they typed it. It is shown in the form the app keeps ([[#One address, however it is encoded]]).
- **Adding a member.** The owner gives a name (the same rule as the name on the create-household screen: 1 to 80 characters, at least one visible), an email, and their own password ([[#Devices]], "The password, asked again"). The app sends an invite to that address and the person shows in the owner's list as "Invited", with the address and the day the link stops working. Nobody chooses a colour: the new member gets the first free one when they join (main orchestrator).
- **The invite email** (main orchestrator) is written in the owner's current language, since the app does not know the new person's yet. It says who is asking by the owner's own email address, which was confirmed when the household was created (there is one owner and ownership cannot move), and carries one link. It holds no text the sender chose, neither the owner's name nor the name given for the new person, so an invite cannot be used to send someone a message of the sender's making (decided after the security review). No copy of the link is shown in the app: the link only ever travels by email.
- **Joining.** The link opens a screen that asks for a password ([[#Joining and signing in]], "Passwords") and nothing else; the screen follows the device's saved language choice or the browser default. That becomes the new member's language. Setting the password creates the member, signs them in and opens Now. It also confirms the address, since the link was sent there: no second message is sent (main orchestrator). If that browser is already signed in to an account, nothing is changed and the screen offers to open that account so the person can sign out; the link stays usable, as for [[#Joining and signing in|confirming a household]].
- **The link** (main orchestrator) works once and lasts 7 days. A link that is unknown, used, withdrawn, replaced or too old gets one plain screen, the same for all of these: it can't be used, ask the person who invited you to send it again.
- **Sending again and withdrawing** (main orchestrator). On a waiting invite the owner has two keys. "Send again" requests a fresh link that lasts 7 days. The previous link stays usable until its existing expiry or until the mail server accepts the email with the replacement link, whichever comes first. A failed or suppressed send leaves the previous link and its expiry as they were (owner's decision). "Withdraw" removes the invite at once, without a confirmation; its link stops working. An invite whose link has run out stays in the owner's list, marked plainly ("The link has run out."), until it is sent again or withdrawn. In the current build, an allowed resend replaces the token before queuing mail. A failed delivery can leave the earlier link invalid. See [[tenancy#Members and invites]].
- **An email that already has an account** (main orchestrator). An email belongs to one member across the whole deployment, and nobody belongs to two households ([[#Out of scope for v1]]). The owner sees exactly what they see for any other invite: the person is listed as "Invited", and nothing ever says the address has an account. No member is created. That address receives a short message instead of a link: the owner, named by their email address, invited them, this email already has a Homeganizr account, an account belongs to one household, so there is nothing to do and nothing has changed. This holds for every such address, an address of the owner's own household included. If the address gets an account of its own after the invite was sent, the link can't be used any more.
- **Inviting the same address twice** in one household is refused with a plain note, "Already invited", pointing at "Send again"; that is the owner's own list, so it reveals nothing.
- **How many.** A household holds up to five people, members and waiting invites together, because each has one of the five colour markers ([[design-brief#Chosen direction: arcade]]). One more is refused with a plain note. Raising it needs more markers and is the owner's to decide.
- **How often mail is sent** (main orchestrator: sending is limited; the limits for a day and for the deployment are the orchestrator's decision of 2026-12-13, for the owner to confirm). Four limits apply, and each has a plain note at the form, or under the list for "Send again". No note gives a number, names anyone, or says anything about the address.
  - *A short wait.* A household can write to one mailbox once a minute and send 20 invite messages an hour. Beyond that the owner gets the plain wait note: "Too many invites sent just now. Wait a little and try again."
  - *A day.* A household can send 30 invite messages in a day, which starts at its first message. A household of five never needs that many. Beyond it: "No more invites can be sent from this household today. Try again tomorrow."
  - *The whole deployment.* All households together can send 100 invite messages in an hour, which starts at the first of them, so an instance that anyone can reach never sends invite mail without bound. When that hour is used up, nobody's invite is sent until it is over: "Invite emails are paused for a little while. Try again in an hour." The note is the same for every household and says nothing about who sent what. With the default numbers one household alone cannot use the hour up. Many households together can; the pause then ends with the hour, at most 60 minutes later. On an instance where anyone can create a household, a set of households that mean to can bring the pause back each hour; what that takes, and what the operator does about it, is in [[tenancy#Members and invites]], "Fairness".
  - *One mailbox.* One mailbox receives at most one invite message a minute from the whole deployment: if another household has just written to it, the message is not sent and nothing tells the owner, so that nobody learns what others do; "Send again" a minute later sends it, and a link already sent keeps working meanwhile.
  - For the two limits on one mailbox, spellings that differ only by a tag after a plus sign (`kim+home@…`, `kim+work@…`) count as one mailbox. That is for counting mail only: the invite keeps the full address, tag included, and "Already invited" and sign-in still compare the full address ([[#One address, however it is encoded]]).
  - A refused invite is not stored and a refused "Send again" changes nothing: the earlier link keeps working. Tries at opening a link are limited like tries at confirming a household.
- **Removing a member** (main orchestrator) asks for confirmation, naming them. It cannot be undone. Their sign-in stops working and their remembered devices are forgotten ([[#Devices]]). Open windows with a live connection go straight to sign-in. A window still connecting returns to sign-in when it rechecks the session ([[#Live updates]]). Their tasks keep going, assigned to nobody. Nothing they did is shown differently, and nothing about past work is listed ([[#Principles]], principle 1). Their email is free again: they can be invited again, as a new member.
- **Live.** A member who joins or is removed appears on, or leaves, every open House screen and the task editor's person choice without a reload; the owner's list of waiting invites follows too.
- **Agents.** The member list has a generated MCP tool. Invitations, removals and household signup stay in the app because they control who can sign in or send mail outside the household. A member's agent can read the member list with a token ([[#Agent access]]).
- **Not in this slice:** changing a member's name or colour. Forgotten passwords are in [[#Forgotten password]]. The owner marker and the household's settings are in [[#The household]].

```mermaid
stateDiagram-v2
    [*] --> Waiting: the owner adds a name and an email
    Waiting --> Waiting: send again (fresh link, 7 more days)
    Waiting --> RunOut: 7 days pass
    RunOut --> Waiting: send again
    Waiting --> Joined: the person opens the link and sets a password
    Waiting --> [*]: withdrawn
    RunOut --> [*]: withdrawn
    Joined --> [*]: a member of the household
```

How this is built is in [[tenancy#Members and invites]].

### The household

What belongs to the household as a whole is in one panel on House, "Household", after "Members". Owner's decisions of 2026-12-11 are marked; the other points are the orchestrator's, of the same day, and open to the owner's correction.

- **Who the owner is.** In the member list the owner's row carries an "Owner" tag, seen by every member. On the owner's own row it comes after "You". Nothing else on the row changes. There is no key to hand ownership over ([[#People and rooms]]).
- **One panel for the household's settings** (owner's decision). "Household" holds, in this order: the time zone, then what agents may do ([[#The household's limits]]). The owner has the controls. Every other member reads the same facts in words, with one line, "Only the owner of the household changes this.", and no control, nothing dimmed and nothing switched off.
- **The time zone is shown to everyone** as one line naming the city only ("Time zone: Paris"), as on the create-household screen ([[#Joining and signing in]]).
- **The owner can change the time zone** (owner's decision). A "Change" key opens the picker of the create-household screen. Saving asks once, in a dialog: "Change the time zone to Tokyo? Dates and times stay as they are written. From now on the day begins and ends on Tokyo time." with "Change time zone" and "Keep Paris". Choosing the zone the household already has changes nothing and asks nothing. The server refuses a zone it does not know, and refuses anyone but the owner, whatever they sent.
- **Dates and times stay as written.** A task due on 12 December at 8:00 PM is due on 12 December at 8:00 PM in the new zone. Nothing is converted, on any task, occurrence or end date.
- **Today is worked out again at once**, in the new zone ([[#Where a task shows on Now]]).
  - *The new zone is already on a later day.* The days in between end at that moment, exactly as a day ends at midnight ([[#When a day ends]]). Nothing warns about it, for the reason given under [[#If the day passes]].
  - *The new zone is still on the day before.* Today is that earlier day again. Nothing that left a list comes back, and what was done stays done on the day it was done. A task dated for the day that had begun shows where a task of tomorrow shows. That day begins once more at the new zone's midnight, and nothing ends twice.
- **How often.** There is no limit on changing it beyond the ordinary request limits.
- **Live.** The new zone reaches every open House screen, and every open Now, Upcoming and All tasks screen reads its list again ([[#Live updates]]).
- **Agents.** Changing the time zone stays in the app, like the household's limits ([[#What an agent can do]]). The task tools work in the new zone from the next call. The member list an agent reads says who the owner is.
- **Not in this slice:** a name for the household and handing ownership over.

### Joining and signing in

- Members sign in with an email and a password.
- The first person creates the household and becomes its first member.
- **Creating a household** (owner's decisions, 2026-12-05). The screen asks for the person's name (1 to 80 characters, with at least one visible character), an email and a password, nothing else. The length is judged once the spaces around the name are removed, and a name that is too long is not cut: the screen says so in a note at the name field, as it does at the email field for an address that is too long. The household's time zone is taken from the browser and shown as one line the person can change; the line names the city only ("Paris"), the picker lists full zone names. The picker normally uses current names ("Kyiv", "Kolkata"). If the server does not recognise a browser-derived current name, the picker also offers the name the browser reported so the person can choose it and submit again. The language already chosen on the device becomes the member's language; on this screen it is shown as a line under the time zone, "Language: English", with the same "Change" key. On a phone the arcade stage is reduced to the logo so the whole form fits on one screen. A household has no name of its own. The first member gets a colour marker automatically.
- **Creating is not joining** (owner's decision, 2026-12-05). Nobody creates an account in order to join a household: joining is by invite link only. The create-household screen says so clearly, before the form, so that someone who came to join sees they are on the wrong screen and what to do: ask someone in the household to add them. What happens when an invite is sent to an email that already has an account is in [[#Members and invites]].
- **Who may create one.** Anyone who reaches the app can create a household, unless the operator has closed it with a setting. When it is closed, the sign-in screen does not offer it and the server refuses it. Creation is limited per network address, and per block of addresses for IPv6, so it cannot be flooded.
- **An email belongs to one member** across the whole deployment. The app gives the same check-your-inbox answer whether the address is free or already belongs to a member. If it already belongs to a member, the email points them to sign-in.
- **One address, however it is encoded.** See [[#One address, however it is encoded]]: the same address typed on another keyboard or sent by another browser is the same member.
- **Confirming the email.** After sending the form, the person opens the link from their inbox and enters the password they chose on the create-household screen. The link lasts 24 hours and can complete creation once. The web app and backend require a signed-in member for household access. The new household and its first session are created only when the link and password are accepted. If the browser is already signed in, the confirmation screen explains this and offers "Open signed-in account". If the form opens and the server detects a session on submit, the screen offers the same action. The current session and link stay usable. The person can open the account, sign out and reopen the same link to confirm their email.
- **Sending a new link.** The check-your-inbox screen and the unusable-link screen for signed-out visitors both offer "Send a new link". The person goes through the create-household form again. If the server refuses a submitted link as unusable and the browser finds a signed-in account, the recovery screen offers "Open signed-in account" and waits for the person to choose it. A cooldown limits how often the app sends mail to an address. Confirmation is always required. Every deployment needs a [[deployment#Mail server|mail server]].
- **Passwords** are at least 10 characters (counted as characters, at most 256), with no other rule: spaces are allowed, and no capitals, digits or symbols are required. The screen states the rule before the person types.
- **Staying signed in.** There is no "stay signed in" choice. A member stays signed in on a device for 30 days after its last use; a use pushes the end back, recorded at most about once an hour. However often the device is used, being signed in ends 90 days after the sign-in itself: the member then types their password again, on a device that is still remembered and so is held up by nothing ([[#Devices]]). The window remembers where they were, as for any session that ends on its own ([[#Live updates]]). "Sign out" ends it at once, on that device only; "Sign out everywhere else" ends it on every other device ([[#Devices]], "Signing out everywhere else").
- **Wrong email or password** shows one plain note, the same whether the email exists or not: "That email and password don't go together. Check them and try again."
- **Too many wrong tries** (owner chose "slow down, never lock"; details set by the orchestrator after the security review, 2026-12-05). Wrong tries are counted for one email from one network address together, so a stranger guessing at someone's email does not hold that person up on their own connection. After 5 wrong tries in a row, further tries are refused for 1 minute; once that pause is over, each further wrong try starts the next pause, doubled: 2, 4, 8, then 15 minutes at most. A right password, or an hour without a wrong try, starts the count again. Separately, 20 wrong tries from one network address, whatever the emails, pause that address, and 50 wrong tries for one email in an hour from anywhere pause that email. The note is plain: "Too many tries. Wait a little and try again." It goes on with the way round the wait: "Or get a link by email to choose a new password: it signs you in without waiting.", where the middle part is a link to [[#Forgotten password]], carrying over the email already typed. This shows with every wait note on the sign-in screen, whatever the email and whatever caused the wait, so it says nothing about whether the email belongs to a member. The same wait note is the answer in three rarer cases: 200 wrong tries in an hour from one IPv6 network block pause that block; when the counters themselves are full and no room can be made for a new one, which a flood alone does not cause ([[tenancy#What is evicted at the ceiling]]), a sign-in from a network or for an email not seen in the last hour is told how long to wait for the next clean-up, up to an hour; and when too many sign-ins arrive at once, the extra ones are told to wait. An account is never locked for good. What remains, stated plainly: someone who keeps sending wrong passwords for one email from many network addresses can keep that email from signing in on a device the account was never used on, for as long as they keep going. Devices already signed in keep working. A device the member has signed in on before is remembered and none of these pauses holds it up ([[#Devices]]). On a device that is new, the note's link by email still gets the member in ([[#Forgotten password]], "The sign-in pause"), unless the stranger is on the very network address the member uses and also spends that address's tries at choosing a password: the member then waits for the hour to end, uses another connection, or uses a device they have signed in on before.
- **Remembered devices.** A device that has signed in is remembered for 90 days after its last use, signed in or not, and can always try the member's password. The rules, and the list a member sees, are in [[#Devices]].
- **Invites.** The owner adds a member by name and email. The app sends a single-use invite to that address. The new member sets their password through the link. Redeeming it confirms the address it was sent to. The rules are in [[#Members and invites]].
- **Forgotten passwords.** The sign-in screen offers "Forgot your password?". The app sends a single-use link to the member's email, and the link opens a screen to choose a new password. The rules are in [[#Forgotten password]].

How the confirmation request becomes a signed-in household is in [[tenancy#Household email confirmation]].

### One address, however it is encoded

The same email address can reach the app as different text: an accent typed as one character or as a letter plus a mark, letters typed full-width on an East Asian keyboard, capitals, or a domain with accents that one browser sends as written and another sends in its `xn--` form. Orchestrator's decisions, 2026-12-13, taken for the owner.

- **These are one address.** The app keeps one form of every address and turns whatever is typed into that form before it does anything else. Creating a household, signing in, adding a member, "Already invited", asking for a new password, remembered devices, the waits for wrong tries and the limits on mail all see the same address, whichever way it was typed. The form the app keeps is the one the owner sees on a waiting invite and the one mail is sent to. How the form is built is in [[tenancy#The stored form of an email]].
- **These stay different addresses**, because only the mail provider knows whether they reach the same mailbox, and guessing wrong would hand one person's account to another:
  - *Dots* (`kim.lee@…` and `kimlee@…`). Some providers ignore them, most do not.
  - *Plus tags* (`kim+home@…`). They share the [[#Members and invites|limits on mail]] of one mailbox and nothing else.
  - *Look-alike letters* from different alphabets, such as a Cyrillic "а" for a Latin "a". They are different letters, and different mailboxes.
  - *Other shapes of a letter*, such as the ligature `ﬁ` for `fi`. Only full-width and half-width letters are brought back to ordinary ones.
  - *Letters that only capitals make alike*, such as the two Greek small sigmas `σ` and `ς`, the Turkish dotless `ı` and `i`, or `ß` and `ss`. Capitals and small letters are otherwise one address.
- **Invisible characters are refused.** An address that carries a character nobody can see (a zero-width space, a soft hyphen and the like) is answered as an address that is not valid, on every screen that takes one. The app does not remove such characters and carry on: an address is never changed into a different one without the person seeing it.
- **Nothing new is revealed.** The form is worked out from the typed text alone, before the app looks anything up, so no answer and no delay depends on whether the address belongs to a member.

### Forgotten password

A member who no longer knows their password gets back in by email. Orchestrator's decisions, 2026-12-12, unless marked otherwise; the link follows [[#Joining and signing in|email confirmation]] and [[#Members and invites|invites]].

- **Asking.** The sign-in screen has one line under the form, "Forgot your password?". It opens a screen with one field, the email, and one key, "Send the link". An email already typed on the sign-in screen is carried over. The wording never blames: it happens.
- **One answer, whatever the email** (owner's rule). After sending, the screen says: "If that email has an account, a link to choose a new password is on its way. It works for 1 hour." It says the same, and takes the same time, whether the email belongs to a member or not. An address written in a way no email can be is refused before that, as on every form. The screen offers "Back to sign in" and "Send it again". A browser that is already signed in is taken to Now instead of this screen.
- **Who gets mail.** Only a member's address. Nothing is sent to an address that has no account, to a person who was removed from their household, or to an address with an invite still waiting (they have no password yet: the invite link is their way in).
- **The email** is written in the member's own saved language. It says that a new password was asked for this address, carries one link, says how long the link works, and says that if they did not ask, there is nothing to do: the password stays as it is. It holds no text anyone typed.
- **The link** works once and lasts 1 hour. It is shorter than a [[#Joining and signing in|confirmation link]] (24 hours) or an [[#Members and invites|invite]] (7 days) because it opens an account that already holds a household's data, and because the member is waiting for it. An email belongs to one member across the deployment, so a link always means exactly one member.
- **Choosing the new password.** The link opens a screen that asks for the new password and nothing else, with the same rule as everywhere ([[#Joining and signing in]], "Passwords"), stated before the person types. Saving it signs the member in on that device and opens Now. The old password stops working.
- **Any other link stops working.** If the member had asked several times, saving a new password with one link ends the others.
- **Every other device is signed out.** Saving the new password ends every session of that member; open windows elsewhere go to sign-in ([[#Live updates]]). Only the device that used the link is signed in. Every remembered device is forgotten too, and the device that used the link is remembered afresh ([[#Devices]]): whoever knew the old password keeps nothing.
- **Agent tokens stay** (owner's recommendation). They are separate credentials, not derived from the password. The member sees and revokes them on the House screen ([[#Agent access]]).
- **A link that can't be used.** Unknown, used, replaced or too old: one plain screen, the same for all, "This link can't be used any more.", one line saying that a link works once and for 1 hour, and a key to ask for a new one. As for an invite, the app learns that a link can't be used only when the new password is sent, so the form shows first. 
- **A browser that is already signed in** never gets the form, whatever the link: the screen says so and offers "Open signed-in account", as for confirming a household. Nothing changes, and the link stays usable after signing out.
- **Asking again.** A newer link replaces the earlier ones only once the mail server has accepted the new message (owner's rule, as for invites). If that mail fails, the earlier link keeps working until its own hour is over.
- **How often.** One address gets at most one such email a minute and 5 an hour; past that nothing is sent and the screen answers as always, so nothing is learnt about the address. One network address can ask 5 times an hour, and one IPv6 network block 50 times; past that the answer is the plain wait note, "Too many tries. Wait a little and try again.", whatever the email. Tries at saving a new password with a link are limited like tries at confirming a household.
- **The sign-in pause** ([[#Joining and signing in]], "Too many wrong tries") is left alone. Asking for a link and using one neither count as sign-in tries nor clear any count: the counts run out on their own. A member who uses a link is signed in by it, so a pause on their email does not hold them up. This also softens the limit stated there: someone whose email is kept paused by a stranger can still get in on a new device by asking for a link. The wait note on the sign-in screen says so and links here.
- **Agents.** None of this is a tool: it stays in the app, like sign-in ([[#What an agent can do]]).
- **What remains, stated plainly.** The new-password screen does not say whose account the link is for: the app learns nothing from a link until the password is sent. Someone could mail a person a link to an account of their own; that person would set a password and land in a household that is not theirs. They gain nothing of the person's, and the screen after it is plainly someone else's household. Accepted after the security review.
- **Not in this slice:** changing a password while signed in, changing the email, and a message telling the member that their password was changed.

```mermaid
flowchart TD
    SignIn[Sign in] -- Forgot your password? --> Ask[Enter the email]
    SignIn -- the link in the wait note --> Ask
    Ask --> Same[The same answer, whatever the email]
    Same -. only if a member has that email .-> Mail[Email with a link, good for 1 hour]
    Mail --> New[Choose a new password]
    New -- saved --> Now[Signed in on this device, on Now]
    New -- link used, replaced or too old --> Gone[This link can't be used any more]
    Gone -- ask for a new one --> Ask
    Now -.-> Others[Every other device is signed out]
```

How this is built is in [[tenancy#Password reset]].

### Devices

A device that has signed in is remembered, so that a stranger who keeps guessing at a member's email cannot keep that member out of a device they already use. The member sees these devices on House and can remove one. Orchestrator's decisions, 2026-12-13, taken while the owner was away and **open to the owner's correction**.

- **What is remembered.** Every way of getting signed in (signing in, confirming a new household, joining by invite, choosing a new password from a link) remembers the browser it happened in, for that member. A browser shared by several people of a household remembers each of them separately, up to five; a sixth takes the place of the one remembered longest ago.
- **What being remembered gives.** One thing: a remembered device can always try the member's password. None of the waits for wrong tries applies to it ([[#Joining and signing in]], "Too many wrong tries"): not the one for the email, not the ones for the network address or its block, and not the wait when too many sign-ins arrive at once. So whatever anyone does with a member's email from elsewhere, the member still signs in on a device they have used before.
- **It never replaces the password.** A remembered device is asked for the email and the password like any other. Being remembered signs nobody in.
- **Its own wrong tries are counted on the device itself**, the same way as for a new device: after 5 wrong tries in a row it waits 1 minute, then 2, 4, 8, and 15 minutes at most; a right password, or an hour without a wrong try, starts the count again. The wait note is the usual one, with the same link to [[#Forgotten password]]. So a remembered device is not a way to guess without limit either.
- **How long.** 90 days after the device was last used. Each use while signed in pushes that back, as for [[#Joining and signing in|staying signed in]], and so does each sign-in. A device left alone for 90 days is forgotten on its own and leaves the list; signing in there again works as on a new device.
- **Signing out keeps the device remembered.** "Sign out" ends being signed in, on that device only; the device stays in the list as not signed in, and can sign in again without being held up. This is the case the list exists for.
- **What forgets a device.** The member removing it from the list; the member signing out everywhere else, which forgets every device but the one it is pressed on; 90 days without use; choosing a new password from an emailed link, which forgets all of them and remembers only the device that used the link ([[#Forgotten password]]); the member being removed from the household; and a member's eleventh device, which takes the place of the one used longest ago.
- **How many.** A member has at most 10 devices. Signing in on an eleventh is never refused: the device used longest ago is forgotten and, if it was still signed in, signed out.
- **One device, signed in once.** Signing in again on a remembered device replaces the earlier sign-in of that device, so a device is one line in the list.
- **So a member is signed in at most 10 times.** Being signed in always belongs to a device, a device is signed in once, and there are at most 10 devices. There is no second limit beside this one (orchestrator's decision, 2026-12-13).
- **Signed in for 90 days at most.** Being signed in on a device ends 90 days after that sign-in, however recently the device was used ([[#Joining and signing in]], "Staying signed in"). The device stays in the list as not signed in, and signing in there again is held up by nothing.

**The list** is a panel on House, "Devices", the last one, after "Agents". Each member sees only their own devices; nobody sees another member's, the owner included.

- **One list** for both questions, "where am I signed in" and "which devices are remembered": every device that is signed in is remembered, so they are the same devices.
- **A line shows** the browser and the system in words ("Firefox on Mac"; "A browser" when the app cannot tell), "This device" on the one being used, whether it is signed in ("Signed in" or "Not signed in"), and the day it was last used ("Last used 12 December", in the member's language). Nothing else: no network address, no place, no exact model.
- **Order.** This device first, then the others, the most recently used first.
- **Removing.** Every line but this device's has a "Remove" key. It asks once, naming the device: "Remove Firefox on Mac? It is signed out now and no longer remembered. Signing in there again works as on a new device.", with "Remove device" and "Keep it". The dialog also gives the day the device was last used, and the key's spoken name carries it, so two devices that read the same can be told apart. The device is signed out at once: its open windows go to sign-in ([[#Live updates]]). This device has no such key: "Sign out" is the way to leave it.
- **Under the list**, one line: "A device you don't use for 90 days leaves this list on its own."
- **No blame, and no trace of anyone's tries.** Nothing in the panel, and nothing the app sends for it, says or depends on how often a password was mistyped, by the member or by anyone else, or whether a device or the email is waiting ([[#Principles]]). A device that is waiting looks like any other.
- **Live.** The list follows the member's other windows: a new sign-in appears, a removed device leaves.
- **How often.** Removing devices and signing out everywhere else are limited like other changes a member makes, far above what a hand does.
- **Kept or deleted.** A device the member removes is kept in the database, marked, like everything a member deletes; so is one forgotten by a new password or by the member's removal. What made it remembered is erased from it at once, so a kept line can never be used again. A device that ran out after 90 days, or gave its place to an eleventh, is housekeeping and is deleted.
- **Agents.** Neither the list nor removing is a tool: they stay in the app, like sign-in ([[#What an agent can do]]).
- **A device already signed in when this arrived** shows in the list as "A browser" and is remembered from its next sign-in. Until then a member can briefly have more than 10 lines; the next sign-in brings it back to 10.

**Signing out everywhere else** is one key under the list, for the member who thinks a device of theirs is in the wrong hands, or who simply wants to start clean. Orchestrator's decisions, 2026-12-13, taken while the owner was away and **open to the owner's correction**.

- **The key** reads "Sign out everywhere else". It is a quiet key under the line about the 90 days, and is always there, even when this device is the only line.
- **It asks once:** "Sign out everywhere else? Every other device is signed out now and no longer remembered. Signing in there again works as on a new device. This device stays signed in.", with "Sign out everywhere else" and "Keep them". As for removing a device, "Keep them" has the focus when the dialog opens, and a refusal shows as a plain note in the dialog.
- **Every other device is signed out at once.** Their open windows go to sign-in ([[#Live updates]]).
- **Every other device is forgotten too**, exactly as if the member had removed each one: it leaves the list, and signing in there again meets the ordinary rules of a new device ([[#Joining and signing in]], "Too many wrong tries"). A member who presses this means "nobody but me, here"; a device that stayed remembered would keep its way round the waits.
- **This device stays signed in**, so the member is not thrown out of the screen they are on. What the browser keeps for it is replaced at the same moment, for being signed in and for being remembered: a copy of either taken earlier, from this browser too, stops working. The other windows of this browser stay signed in.
- **It does not buy more time.** This device's 90 days still count from when the member last typed their password on it.
- **Afterwards** the list holds this device only, and one quiet line under it says "Signed out everywhere else."
- **The password is not asked for**, and stays as it is. A member who thinks someone knows their password uses [[#Forgotten password]] instead, which signs out and forgets every device as well.
- **Agent tokens stay**, as they do for a new password ([[#Forgotten password]]): they are separate, and are listed and revoked in the panel just above ([[#Agent access]]). Nobody can have made one, or invited anyone, with a copied sign-in alone: both ask for the password ("The password, asked again", below).
- **Agents.** It is not a tool ([[#What an agent can do]]).

```mermaid
stateDiagram-v2
    [*] --> SignedIn: signs in, confirms, joins or chooses a new password
    SignedIn --> Remembered: signs out, or being signed in runs out (30 days unused, or 90 days after the sign-in)
    Remembered --> SignedIn: signs in again, held up by nobody else's tries
    SignedIn --> [*]: removed from the list, signed out from another device with "everywhere else", new password elsewhere, member removed, an eleventh device
    Remembered --> [*]: the same, or 90 days without use
```

**The password, asked again.** Being signed in ends: after 30 days unused, after 90 days in any case, or when the member signs out everywhere else. Two actions create a way into the household that outlasts all of that, so each asks for the member's own password, every time (orchestrator's decision after the security review, 2026-12-13, **open to the owner's correction**):

- **Creating an agent token** ([[#Tokens]]): a token works for up to a year.
- **Inviting a member** ([[#Members and invites]]), which only the owner does: the invited person becomes a member for good.

Without this, someone holding a copy of a member's sign-in could make themselves a token, or the owner's copy an invite, and stay after the sign-in itself had ended.

- **On screen** each of the two forms has one more field, "Your password", the last before the form's key, with one line under it: "Asked again because this opens a new way into your household." Nothing else in the app asks for it: sending an invite again, withdrawing one, revoking a token and removing a device or a member take access away, or renew what the owner already granted, and stay as they are.
- **A wrong password** shows the plain note at that field, "That password isn't right. Check it and try again.", and nothing is created or sent. The password field is emptied and has the focus; what was typed in the other fields stays. Left empty, the field says "Type your password to go on." and nothing is sent.
- **Wrong tries are counted on the device**, exactly like its wrong tries at sign-in and together with them ([[#Devices]], "Its own wrong tries"): after 5 in a row the form answers with the usual wait note for 1 minute, then 2, 4, 8, and 15 minutes at most. So a copied sign-in is not a way to guess the password without limit either. A right password here, like a right one at sign-in, starts the count again.
- **It stays signed in.** A wrong password or a wait never signs the member out.

What remains, stated plainly:

- Someone who holds a member's signed-in browser, or a copy of what it keeps, can press "Sign out everywhere else" themselves, as they can already remove each device: the member is then signed out and their devices are new again. The member gets back in with their password, or with a link by email if they are made to wait, and a new password from that link ends the other person's access ([[#Forgotten password]]). Left alone, that access ends on its own 90 days after the sign-in it was copied from, at the latest.
- A browser that keeps nothing (a private window, cookies cleared on closing) is a new device every time. It gets the ordinary waits, and the link by email.
- Someone who gets hold of what a browser keeps for a remembered device, which takes access to that device, gains the tries described above and nothing else: about a dozen in the first hour, then four an hour, or about seven an hour at most for someone who stops for an hour between rounds to start the count again. They can also tell, by trying, whether an email they guess is the one that device belongs to. Choosing a new password from an emailed link ends it.
- A device is recognised by what the browser keeps, not by the machine: two browsers on one computer are two devices.

How this is built is in [[tenancy#Remembered devices]].

## Live updates

What a member sees stays current without reloading: a change made by someone else in the household, or by the same member on another device, appears on its own (owner's decisions, 2026-12-06).

- **Every later feature arrives live.** Rooms, members, invites and all three kinds of task already send updates.
- **Members follow.** A member who joins or is removed appears on, or leaves, every open House screen and the task editor's person choice; the owner's waiting invites follow too ([[#Members and invites]]).
- **Rooms follow.** A room added, renamed, moved or removed by anyone in the household appears on every open House screen ([[#Rooms]]). Something being typed there, a new name for instance, is not lost when the list changes.
- **Tasks follow.** All three kinds of task update the open Now, Upcoming and All tasks lists, a pause, a resume and a delete included. An open editor refreshes its server data while keeping what the member typed.
- **The household follows.** A change of the household's time zone reaches every open House screen, and the open lists are read again ([[#The household]]).
- **Preferences follow.** A member's language and time format changes reach their other signed-in windows.
- **Devices follow.** A member's list of devices follows in their other windows, and a device they remove is signed out at once, as is every other device when they sign out everywhere else ([[#Devices]]).
- **A session that ends, ends everywhere it is open.** Signing out sends every open window on that session to sign-in. An expired session, whether unused for 30 days or 90 days old, is detected by the next session check or request. The usual check interval is one minute. Signing out still ends that device's session only; "Sign out everywhere else" ends every other device's. Signing in again in one tab of a browser leaves its other signed-in tabs of the same member where they are. The window where the member pressed "Sign out" starts afresh: the next sign-in there opens Now. Any other window whose session ended (signed out from another window, or run out) remembers where the member was, and signing in again there brings them back to it (orchestrator's decision, 2026-12-06, the same as for any session that ends on its own).
- **New version.** When the server has been updated while a window stayed open, a small note says "A new version is ready." with a "Refresh" key. The app never refreshes on its own, so nothing being typed is lost. The note stays until the member refreshes.
- **The connection is never mentioned.** If it drops (a phone asleep, a network blip, a restart), the app reconnects on its own and brings everything up to date; nothing on screen says it was gone.
- **Only one's own household.** Nothing about another household is ever sent. No-blame applies to what is sent as to what is shown: nothing about missed, discarded, expired or superseded occurrences.
- **An open window should stay signed in** (owner's decision, 2026-12-06). Requests and reconnects count as activity, including the fresh read an open Now screen makes when the day turns ([[#When a day ends]]). A window that only receives the connection's timed checks can still reach the 30-day expiry. No activity pushes back the 90 days after the sign-in: that end is meant to come ([[#Joining and signing in]], "Staying signed in"). See [[live-updates#Session checks]].

How this is built, with the messages sent and a diagram of the path of a change, is in [[live-updates#Real-time events]].

## Screens in v1

| Screen | Purpose |
|---|---|
| Sign in | Member login. |
| Create and confirm a household | Request a confirmation email and finish household creation with the link and the chosen password. |
| Now | The home screen, in three sections: **Today**; **Still open** (from earlier days); **Any time** (one-off tasks with no date, and one-off tasks with a deadline that has not arrived yet, shown with their "by" date). A deadline task moves to Today on its deadline day. Built for all three kinds of task ([[#One-off tasks on Now]], [[#Tasks that repeat after completion]], [[#Tasks that repeat on the calendar, and auto-discard]]). |
| Upcoming | What is coming in the five weeks from tomorrow, grouped by date, each date in [[#The order of a day\|the order of a day]]. Nothing from today or the past. A deadline task also appears here on its deadline date. A repeats-after-completion task appears only once its next date is known. The nearest occurrence of a task can be completed or discarded early. Built, with its [[#Filters\|filters]] ([[#Upcoming]]). |
| All tasks | Lists the tasks that have something to do, with the schedule in words and the next date, or "On the list now" for one still open from an earlier day. It searches by name, sorts by next date or name, and groups paused tasks in their own section. Built, with its [[#Filters\|filters]] ([[#All tasks]]). |
| Task editor | Create and edit a task: title, notes, schedule, optional [[#Time of day\|time of day]], miss policy, person, room. Restates the schedule in a plain sentence and [[#Next dates in the editor\|previews the next three dates]]. Built for all three kinds of task ([[#The editor, for a one-off task]], [[#Tasks that repeat after completion]], [[#Tasks that repeat on the calendar, and auto-discard]]), with [[#Done before\|completion history]], pause and delete ([[#All tasks]]). |
| House | Manage the list of rooms (see [[#Rooms]]) and the household's members, with the owner marked. "Household" holds the household's time zone and its limits for agents, changed by the owner and read by everyone ([[#The household]]). Each member also chooses their own language and [[#Time format\|time format]] here. "Agents" holds the member's own tokens ([[#Agent access]]). The last section, "Devices", lists where the member is signed in and the devices remembered for them ([[#Devices]]). The sections come in that order: rooms, members, household, language, time format, agents, devices. All seven are built; members and invites follow [[#Members and invites]]. |
| Join a household | Opened from an invite email: set a password and become a member ([[#Members and invites]]). |
| Forgot your password | Opened from sign-in: ask for a link by email, then choose a new password from the link ([[#Forgotten password]]). |
| Crash recovery | When the app fails to render, it apologizes in the current language and offers to reload this page or go back to Now. The person chooses when to try either action. See [[frontend#Crash recovery]]. |

Phone and computer layouts carry equal weight.

## Languages

The chosen language applies to screens, the schedule sentence, dates and error messages. A first visit uses the browser's language preferences. A choice already saved on that device applies until sign-in, when the member's saved language takes over. How a time of day is written is a separate choice, the member's [[#Time format|time format]], which starts from the language.

English is the source language. French and Spanish are offered from the first version.

The language is chosen on the House screen, and on the create-household screen for someone starting a household. Sign-in follows the device preference and has no language control (owner's decision, 2026-12-05). Each language is named in itself: English, Français, Español. Before sign-in the choice is remembered by the browser. A signed-in member's choice is saved with their account and follows them to every device.

Translated text keeps the product's voice: plain, friendly, informal (French "tu", Spanish "tú"), in Spanish that is understood in every country, and never blaming.

## Agent access

A member can let an agent (an AI assistant or a script) use the household through MCP, as themselves. The tool catalogue is generated from the app's API contract; how a call travels is in [[mcp#Member access]]. Owner's decisions of 2026-12-08 unless marked otherwise.

### Tokens

- **Creating one asks for the member's password** ([[#Devices]], "The password, asked again"): a token outlasts being signed in, so a copied sign-in alone must not be enough to make one.
- **A token belongs to one member.** A member creates a personal access token on House, gives it to their agent, and the agent then acts as that member in their household: what it does is attributed to the member and appears live in every open window, exactly as if the member had done it in the app ([[#Live updates]]). A token never reaches another household.
- **Shown once.** The app shows the token once, right after creating it, with a "Copy" key and the address to give the agent. Only its hash is stored: nobody, the member included, can read it again. A lost token is revoked and replaced.
- **A name.** Each token has a name chosen by the member ("Kitchen assistant"), 1 to 60 characters, cleaned like a room name. Two tokens may share a name.
- **Several, with a cap.** A member can have up to 10 active tokens, one per agent. Revoked and expired tokens do not count. An eleventh is refused with a plain line. So that kept tokens do not pile up, a member can create at most 50 in any 30 days; past that the app asks to try again later (orchestrator's decision).
- **It expires.** The member chooses 30 days, 90 days or 1 year when creating it; 90 days is the default and one year the most (orchestrator's choice of the three). The life cannot be extended: a new token is created instead.
- **Read-only, or read and write.** The member chooses when creating it. Read-only removes every tool that changes something. The form starts on read-only (orchestrator's decision: the narrower choice is the one offered first).
- **Narrower, tool by tool.** Under that choice the member can leave individual tools out of the token. A token holds the tools it was given at creation and never gains one: a tool added to the app later is not on an existing token (orchestrator's decision). A token is not edited afterwards: to change it, the member revokes it and creates another.
- **Revoking.** Each active token has a "Revoke" key, with a confirmation dialog that names it. It stops working at once and cannot be brought back.
- **What the list shows.** The member's own tokens only: name, read-only or read and write, how many tools, "Good until" a date, and "Last used" a date or "Not used yet". A revoked or expired token stays in the list for 30 days with a plain state ("Revoked", "Expired"), then leaves it (orchestrator's decision). The rows stay in the database, marked, like everything a member deletes. Nobody sees another member's tokens, the owner included.
- **A member who is removed** loses their tokens with their sign-in.
- The token list follows live to the member's other windows.

### The household's limits

- **Only the owner changes them**; every member sees them on House, in the "Household" panel ([[#The household]]). The owner has one switch for agent access as a whole and one switch per tool. A new household starts with agent access on and every tool allowed (orchestrator's decision: nothing can use it until a member creates a token). A tool added to the app later arrives allowed.
- **A token works within both limits**: a tool is available to an agent only when agent access is on, the household allows the tool, and the token has it. A member narrows, never widens.
- **Switching off acts at once** on every existing token. Switching back on gives the tools back to the tokens that had them; nothing is issued again.
- When agent access is off, members can still see and revoke their tokens, and creating one is still possible; the screen says plainly that agents cannot use the household right now.
- A tool the household has switched off is shown as unavailable when creating a token and cannot be chosen.
- The switches follow live on every open House screen.

### What an agent can do

- **Read:** Now, Upcoming, the list of tasks and one task, rooms, members, the member's own profile, and the schedule preview.
- **Change:** create and edit tasks; pause, resume and delete them; complete, discard and undo occurrences; add, rename, reorder and remove rooms; the member's own language and time format.
- **Deleting a task is offered to agents** (owner's decision, replacing "deleting stays in the app"): a task delete keeps the task in the database ([[#Deleting]]). It is a tool that changes something, so a read-only token never has it, the owner can switch it off and a member can leave it out. An agent gets no confirmation dialog, so the tool's description says plainly that the task leaves every list and that the app offers no way to bring it back.
- **Staying in the app:** sign-in, creating a household, members and invites, the member's devices, tokens themselves, the household's time zone and the household's limits. A token is honoured on the agent endpoint only, never on the app's API, so these are out of an agent's reach and not merely out of its tool list.
- The public health tool needs no token and stays reachable whatever the household's switch says.
- An agent sees only the tools it may use. Calling another is refused with a plain reason.
- The same limits apply as in the app ([[#Limits]]): an agent's changes count with its member's.
- The [[#Principles|no-blame rule]] applies to every result: nothing missed, discarded, expired or superseded, and no count derived from them.

### When a token does not work

- An expired, revoked or unknown token is refused the same way, without saying which. The app, not the agent endpoint, tells the member that a token has expired, in plain words and without blame.
- Wrong tokens are limited per network address, like wrong sign-in tries; past the limit a wrong token is asked to wait. A token that works is never held back by someone else's wrong tries (orchestrator's decision, from the security review).
- If the household's limits or the token's tools cannot be read, the tool is hidden and refused.

### On House

- The household's limits are in the "Household" panel ([[#The household]]): switches for the owner, the same list read-only for the others.
- A panel, "Agents", after "Time format". It holds the member's tokens and "New token", and says where the household's limits are.
- The switches and the token's tools are grouped: Reading, Tasks, Rooms, You. Each tool has a plain name in the member's language ("Complete a task"), not its technical name. One exception: a window left open across an update can meet a tool it has no name for, and shows its technical name until it is refreshed (orchestrator's decision).
- Not built here: OAuth for hosted agent clients (the planned cloud version).

An eligible operation ships its MCP tool with its HTTP operation. The contract marks operations reserved for the app.

## Out of scope for v1

- Reminders and notifications of any kind.
- Shopping list and other household helpers (planned later).
- Hosting. The app runs locally during development and is built so that cloud or home hosting both remain possible.
- Belonging to more than one household. The system itself holds many households (see [[tenancy#Households and tenancy]]), but a member belongs to exactly one.
- Colour variants. The design is built on CSS variables so they can be added later.
- Dormant households. Planned for later: when a household has not been used for a set length of time, scheduling stops for it and its undone tasks are cleared. The length of time and what "cleared" records are not decided.
