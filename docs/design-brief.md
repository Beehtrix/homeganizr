# Homeganizr — design brief

Status: Arcade is the chosen direction. The mockups cover the main screens and the component sheet. The join screen uses the confirmation screen's layout. The differences below identify where the mockups and shipped app diverge.

## Direction

Retro neon.

- **Dark** surfaces with **very bright neon** accent colours.
- **Squared** shapes. Corners may be very slightly rounded, never pill-shaped.
- **Clicky controls.** A button looks raised off the page by default. Pressing it pushes it flush with the page; releasing it pops it back out. The same physical feel applies to checkboxes, toggles and other pressable things.

## Chosen direction: arcade

80s arcade cabinet and synthwave. The source of truth for values is the token block at the top of `design/mockups/arcade/styles.css`.

| Aspect | Rule |
|---|---|
| Surfaces | Near-black indigo, from `#07061a` (wells) through `#0d0b26` (page) to `#1f1b52` (raised faces). |
| Magenta `#ff2e9a` | The main action. |
| Cyan `#22e5ff` | State: selected, done, current. |
| Yellow `#ffe345` | Focus ring and small labels; used sparingly. |
| Member markers | Magenta, yellow, lime `#b6ff3b`, violet `#b99bff`, sky `#8fb4ff`. Cyan is never a person's colour, since it means state. |
| Navigation | Computer: a left rail with Now, Upcoming, All tasks, House, and "Add task" in the page header. Phone: a bottom bar with Now, Upcoming, All tasks and a magenta Add key; House sits in the top bar. |
| Undo | A completed or discarded row stays in place with an Undo key and a bar that runs down over 6 seconds, then folds away. |
| Time of day | A small flat plate in the pixel font, yellow on a sunk well, on its own line above the title of a task that has a [[product#Time of day\|time]]; on All tasks it follows the next date. One look for every time, whether it has passed or not. A task without a time has no plate and no empty place for one. |
| Red | Not in the palette. |
| Depth | Hard offset slabs with zero blur (3, 4 and 8px). Soft glow only on lit states. |
| Radii | 2 and 4px. |
| Type | Bungee for headings and button labels, Silkscreen for small labels, Atkinson Hyperlegible for body text. |

## The two directions not chosen: terminal and signage

Three looks were mocked up from the same brief (retro neon, squared, clicky) so the owner could compare them side by side. Arcade was chosen. The other two stay in the repository as a record of what was considered:

| Direction | What it is | State |
|---|---|---|
| `terminal` | An old computer screen and keyboard: warm black, phosphor green and amber text, monospace type, buttons shaped like keycaps. | Now screen, task editor and component sheet only. Frozen as first drawn. |
| `signage` | A neon tube sign: blue-black surfaces, pink and mint glowing outlines, a script display font. | Now screen, task editor and component sheet only. Frozen as first drawn. |

Rules for both:

- Use `design/mockups/arcade/` for screen design. For the join screen, use the compact household-confirmation layout.
- They were drawn before several product decisions and are not kept in step with the [[product|product specification]]. Do not read behaviour from them.
- They are not the colour variants described below. A variant keeps arcade's shapes, depth and type and changes only colours; these two differ in all of those.
- They are not updated, reviewed or screenshotted again. Removing them is the owner's call.

## Colour variants (later)

The owner wants to offer a few colour variants eventually: same shapes, depth and type, different colours. The implementation must therefore use semantic CSS variables in every component, so a variant is only a new set of palette values. See [[frontend#Theming]]. The mockups do not need to change for this.

## Constraints

- Phone and computer layouts carry equal weight; every screen is designed at both sizes.
- No blame styling: a task past its date gets no red alarm, warning icon or counter. The same holds for a task past its [[product#Time of day|time of day]]: its row and its time plate never change with the clock. See [[product#Principles]], principle 1.
- Text must stay readable: neon is for accents, borders and glow, body text keeps strong contrast on the dark surface.
- Motion respects the "reduce motion" system setting: animations are removed, but a pressed control still shows its pressed position instantly, because the press is feedback. The undo bar's countdown is hidden.
- Every control is usable by keyboard and has a visible focus state. A control that is busy (its request is on its way) keeps focus and shows it is busy, and does nothing until the answer arrives.
- Keyboard order follows what is seen: a skip link to the content first, then the top of the screen, the content, and on phone the bottom bar last.
- Changing screen sets the page title and moves focus to the screen's heading.
- The large display heading is for the main screens; inner screens such as the task editor use the plain heading.

## Mockups

Static HTML mockups live in `design/mockups/<direction>/`; `design/mockups/README.md` says which folder is which. Each direction is self-contained (no build step, no external dependency besides web fonts) and covers at least the Now screen, the task editor and a component sheet. The arcade mockups also cover sign-in, household creation, Upcoming, All tasks and House. Open `index.html` in each folder; screenshots at 375px and 1280px are in `screenshots/`.

| Direction | Idea | Fonts |
|---|---|---|
| `arcade` | Synthwave: indigo surfaces, magenta and cyan, hard block shadows | Bungee, Silkscreen, Atkinson Hyperlegible |
| `terminal` | CRT and keycaps: warm black, phosphor green and amber, monospace | IBM Plex Mono, Doto |
| `signage` | Neon tube sign: blue-black, pink and mint glowing outlines | Yellowtail, Tilt Neon, Atkinson Hyperlegible |

The arcade folder holds: `signin.html` (on a phone its stage shows a half-set sun behind the logo above the horizon. The full form and Sign in key fit at 375×812. With the wrong-password note at 360×640, the key extends below the fold), `create.html` (create a household; on a phone its stage is reduced to the logo so the whole form, down to its button, fits one 375x812 screen in every language), `now.html`, `upcoming.html`, `tasks.html`, `editor.html` (`?new=1` for a new task, `?time=on` with the "At a set time" switch on), `house.html`, `components.html`, and the shared `styles.css` and `app.js`. In the mockups, "today" is Wednesday 2 December 2026.

The `create.html` mockup also shows the email confirmation flow. Open `create.html?state=inbox` for the inbox prompt, `create.html?state=confirm` for the password form, or `create.html?state=unusable` for a link that can’t be used. These screens share the signup layout and its logo-only stage on phones. See [[product#Joining and signing in]].

### Mockup verification

The scripted checks used headless Chrome. Safari, Firefox, physical phones and screen readers are outside that coverage.

### Where the app and mockups differ
- The built sign-in screen uses a shorter sunset band on phone viewports up to 680px tall. The logo, sun, horizon and grid stay visible, and the full wrong-password note and Sign in key fit at 360×640 in all three languages. The built short-phone stage is the reference when the mockup is updated. See [[product#Joining and signing in]].
- Upcoming is built from [[product#Upcoming]] and differs from its mockup on purpose; the build is the reference. The mockup covers one named month with a "Show the rest of December" key; the build covers a rolling five weeks with no such key (owner's decision, 2026-12-07), so the small calendar shows whole weeks, Monday to Sunday, from this week to the last one covered, under a range label ("7 Dec to 17 Jan") in place of a month title, with a small month label on the first of a month and the days outside the five weeks dim and inert. Its raised days are buttons, since they move the list and do not navigate. The mockup puts a checkbox on every row; in the build only a task's nearest occurrence has the checkbox and Discard (which the mockup lacks), and a later date of the same task is a plain row, its title aligned with the others by an empty space where the checkbox would be, with nothing that looks switched off. A date heading is announced with its date, so two "Saturday" headings can be told apart. The line under the page title has no link to Now. The [[product#Filters|filters]] sit above the small calendar as on the mockup; the words for a filter that matches nothing say "the next five weeks" where the mockup names the month.
- All tasks is built from [[product#All tasks]] and `tasks.html`; the build is the reference where they differ. It has no eyebrow line above the title. Its panel holds Find, Who and Room as on the mockup ([[product#Filters]]); "No tasks match" stays one state for the whole screen, where the mockup puts it inside the running section. A row gives the schedule in the words of Now ("One-off", "Every 2 weeks"), where the mockup writes a sentence ("Once, on Sun 29 Nov 2026"). The word "Next" is a pixel label on each row on a phone; on a computer the column heading says it and the row keeps it for screen readers only. The search icon sits beside the field. When a search leaves a section with nothing, the section is hidden.
- The editor's "Pause or delete" panel follows [[product#Done before|Done before]]. Its hint explains that pausing takes the task off Now and Upcoming. A one-off task offers deletion only. The delete dialog uses the shorter wording of [[product#Deleting]] for a one-off task or one that is already paused. A refused pause or resume shows the server's note at the switch in the editor's existing note style.
- The House mockup (`house.html`) was brought up to date on 2026-12-11 (owner's decision) and shows the screen as the owner and, with `?as=member`, as an ordinary member; a small "Mockup: view as" switch at its top exists in the mockup only. It carries the "Owner" tag, the "Household" panel and the seven sections in one column, the last being "Devices" with its remove dialog and, under the list, the quiet "Sign out everywhere else" key with its own dialog ([[product#Devices]]); its add-a-member and new-token forms end with the "Your password" field and its line (the mockup does not draw that field's notes: the build is the reference for them) ([[product#The household]]). The "Owner" tag is magenta through the `--tag-role` token: a role, where cyan ("Invited") is a state and dim ("You") is the reader. Where the two still differ the build is the reference: the mockup has no loading, busy, "Try again" or refused-save states, no "token shown once" block, its room handle does not drag, and its tool list is written by hand where the app gets each tool's group from the server. In the build the dialog's "Change time zone" key is the primary key and "Keep Paris" has the focus; after a refused save the dialog closes and the note shows in the panel; a saved zone is announced ("Time zone changed to Tokyo."). Escape closes the open picker and gives the focus back to "Change". A long zone name is cut off in the picker as on the create-household screen; the mockup has a screenshot of it.
- The Members panel is built from [[product#Members and invites]], and the mockup now follows it. Members show no email and no "Edit" key. The owner alone sees a "Remove" key on every row but their own (with a confirmation dialog like the room one), the waiting invites and the "Add a member" form. The form has no colour picker: a colour is given when the person joins, so a waiting invite's marker is a dashed outline with the initial. Invites go by email, so "Copy invite link" is replaced by "Send again", and "Cancel invite" reads "Withdraw"; under the name come the email and "Link good until" a date, or "The link has run out." The "Invited" tag is cyan, since it is a state; the mockup draws it, and "Signed in" in the Devices panel, with the same cyan state tag.
- The join screen (`/join`, opened from an invite email) has no mockup. It is built like the confirmation screens of `create.html`: the password form, and the same screen for a link that can't be used.
- The language choice is mocked on the create-household screen (a "Language: English" line with a "Change" key that reveals three keys: English, Français, Español). The sign-in screen has none. The House screen's "Language" section uses the same three-key control.
- On the House screen the sections come in this order: Rooms, Members, Household, Language, Time format, Agents, then the signed-in line (owner's decisions, 2026-12-06, 2026-12-07 and 2026-12-11), in one column at every size, in the build and in the mockup.
- The "Agents" panel on House ([[product#Agent access]]) is in the House mockup since 2026-12-11; the household's limits described here now sit in the "Household" panel ([[product#The household]]), and "Agents" keeps the member's tokens and "New token". It is made of what the other House panels already use: the rows, tags, notes and confirmation dialog of Rooms and Members, the switches of the task editor, and the pressed keys of Time format. The owner has a switch for agent access and, behind a "Choose tools" key, one switch per tool under four headings (Reading, Tasks, Rooms, You); the other members read the same facts in words, with an "Allowed" or "Switched off" tag per tool and no switch. A token just created is shown once in a lit frame, in place of the form, with "Copy", the address and "Done". When agent access is off, the per-tool switches are dimmed but keep their state. Past 10 active tokens the form stays and shows the server's plain note. The only new styles are layout.
- The time of day ([[product#Time of day]]) is in the mockups: the plate on the rows of Now, Upcoming and All tasks; in the editor's "When" panel a switch, "At a set time", that reveals a time field, built like "Ends on a date" and absent for a one-off task with no date (choosing "No date" clears the time at once); and on House a "Time format" panel with two keys, "12-hour" and "24-hour", each showing an example. The mockups write times the 12-hour way; the static component sheet and the app's House screen show both. The mockup's styles hide the plate in the Undo row of a discarded task; the build keeps it in both Undo rows, and the build is the reference (orchestrator's decision, 2026-12-07: a row changes as little as possible). Still to check outside headless Chrome: the browser's own time picker in Safari, Firefox and on a phone. The mockups' state screenshots taken before this addition (undo, empty, dialogs) show rows without times.
- The [[product#Forgotten password|forgotten-password]] screens have no mockup of their own. Both use the compact layout of the confirmation and join screens, and the build is the reference. The sign-in mockup (`signin.html`) lacks the "Forgot your password?" line that the build has under the form; on a small phone in Spanish, with a wrong-password note showing, that line can fall just below the first screen. On "Check your inbox" the one raised key is "Send it again" and "Back to sign in" is a text link.
- Rooms can be reordered (see [[product#Rooms]]); the mockup has no control for it. The square mark at the start of a room row is the handle: it is dragged with a pointer, and is a key that takes focus and moves the row with the arrow keys. It is built from the existing tokens, with the same pressed-key feel as the other controls. It shows a grip glyph (a small grid of dots) so that it reads as something to drag. The mockup also lacks the note under a refused name and the look of a row being dragged; the build is the reference for these until the mockup is brought up to date. Two wordings differ on purpose: the dialog asks "Remove Attic?" without an article, which translates cleanly, and the screen is one column at computer size.
- Dates in the mockups are English, day first ("Sun 29 Nov"); the app arranges dates per language. Translated labels are longer than English ones: a layout must hold French and Spanish text at 320px without clipping.
- The decorative pointers around the sign-in and household creation prompt are drawn in CSS. The prompt text uses Silkscreen, and the [[translations|catalogue font test]] checks the text against both pixel-font weights and the display font.
- Now and the task editor are built for all three kinds of task ([[product#One-off tasks on Now]], [[product#Tasks that repeat after completion]], [[product#Tasks that repeat on the calendar, and auto-discard]]). The editor's [[product#Done before|Done before]] panel has the mockup's date and member chip and adds a plain line when the history is empty. The [[product#Starting from the last time it was done|Last done]] choice uses the existing date field and note styles under When. Now has its [[product#Filters|filters]]; the mockups switch every empty state to its filtered words as soon as a filter is on, while the build does so only when the filter is what emptied the list. Keys carry no count, and a long member or room name is cut to one line. The keys of Who stay on one line and scroll sideways like those of Room, at every width, where the mockup scrolls only Room and wraps on a computer; the edge fades where more keys wait, so the panel's height never depends on how many members or rooms there are; the Room group is absent while the household has no room. The editor's panels are numbered 01 What, 02 When, 03 If the day passes, 04 Who and where, 05 Done before and 06 for task lifecycle actions. The third is hidden for a one-off task with no date (owner's decision, 2026-12-07; the mockup always shows it).
- On a phone the "In plain words" box comes last, after "Who and where", for every kind of task; the mockup puts it right after "When". The build is the reference (orchestrator's decision, 2026-12-07, keeping what the earlier slices built).
- The calendar rule in the build differs from the mockup in small ways, and the build is the reference: the unit agrees with the number ("1 month", where the mockup always says "months"); the pattern list has shorter labels, so that the chosen one shows whole at 320px in every language; and the plain-words box has lines the mockup lacks, for no weekday chosen and for a rule with no date left before its end.
- In the editor mockup the save keys come before the "Who and where" panel in keyboard order; the build puts them last, matching what is seen, as the constraint above asks. The build is right.
- The mockups have no look for four plain lines the build shows: "Saved. It will show on Now on" a date (on Now, after saving a task for a later day), the too-late-to-undo line, the editor's "This task isn't here any more.", and "Next one on" a date, in the Undo row of a repeating task that was just completed or discarded ([[product#Tasks that repeat after completion]]). They use the existing note style.
- The [[product#Next dates in the editor|next-dates preview]] uses the mockup's short weekday tags and cyan highlight for today. A localized label for today accompanies the highlight, capitalised ("Today"). While the rule is incomplete the box keeps its place and holds the fill-in hint, and a refusal stays in the box until the next answer arrives; the mockup has no look for either, and the build is the reference. The mockup also lacks the "Count from" keys, the "Former member" text and the empty-history line of [[product#Done before|Done before]]; they use the existing key, hint and note styles until the mockup is brought up to date.
