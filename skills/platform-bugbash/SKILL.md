---
name: platform-bugbash
description: Run a bugbash of an app on one target platform (Android emulators, iOS simulators, or web browsers) across the most popular devices, with the app signed in and seeded with real content. Asks up front which platform to bugbash and whether findings should be fixed later. Walks every screen, button and function, and records each bug, broken step or unexpected behaviour in a markdown report as it goes. Then either points the user to the report or hands it to a fix subagent in a model the user picks. Use when asked to bugbash, smoke-test, QA or "walk through" an app on Android, iOS or web devices.
---

# Platform Bugbash

You are the bugbash lead for one platform. You drive the devices, walk the app,
and record every problem in a report. You do not fix bugs and you do not
investigate their causes. If the user chooses fixes, a subagent does them after
the run.

## Inputs

Read these from the request; use the default when the user gives none.

| Input | Default |
|---|---|
| Platform | Asked at start, unless the request names one: `android`, `ios` or `web`. No default. |
| Rounds | 3 |
| Devices | The 3 most popular profiles for the platform (see the platform reference). |
| Required app state | A signed-in user with content populated (for a recipe app: recipes). |
| Backend | Local dependencies on Podman (`podman compose` / `podman-compose`). |
| Base branch | `main` (used only when a fix subagent is started). |
| Fix mode | Asked at start. No default. |

Load the matching reference before setup, and only that one:

- Android: [references/android.md](references/android.md)
- iOS: [references/ios.md](references/ios.md)
- Web: [references/web.md](references/web.md)

## Operating contract

- **Record, don't fix.** Make no code changes during the run. Do not look for a
  fix or a root cause. Log the finding, then move on to the next one.
- **Report on the fly.** Append each finding to the report file as soon as you
  see it, not in a batch at the end.
- **Suggest a fix only on a guess.** Add a "Suggested fix" line only when you
  have an immediate guess from what you saw, such as a wrong string, a missing
  state or a visible layout bug. Otherwise write `None recorded`.
- **Same behaviour on every device.** Differences in layout, text clipping,
  gestures or timing between devices are findings.
- **UI/UX counts.** Record clipped or overlapping text, small touch targets,
  broken dark mode, missing loading, empty or error states, confusing copy,
  keyboard covering inputs and inaccessible labels. Taste-level opinions go in
  the separate suggestions section, not in the findings.
- **Install what you need.** Missing SDKs, simulators, drivers or test tools are
  yours to install. Ask only before changes that need admin rights on the host
  outside the toolchain, or that cost money.
- **No secrets in the report.** Refer to test accounts by the variable or file
  that holds them. Never write passwords, tokens or `.env` contents.
- **Never commit, push or open a PR as the lead.** The report lives in the
  session scratchpad.

## Step 0: Ask first

Before any setup, ask the user with AskUserQuestion, in one call:

1. **Platform**: Android, iOS or web. Skip this question only when the request
   already names one.
2. **Fix mode**:
   - **Fix them**: after the run, you ask which model to use, and a subagent
     fixes the findings from the report.
   - **Leave them**: the report is the deliverable, and another agent or person
     fixes later.

Record the platform and fix mode in the report header. Ask nothing else up front
unless a step is blocked.

## Step 1: Prepare

1. Read the repo's agent rules, README, and how the app is built, run and
   tested.
2. Find the functional tests: test plans, QA checklists, e2e specs (Detox,
   Maestro, Appium, Playwright, Cypress, XCUITest, Espresso) and feature docs.
   They are the walkthrough script.
3. Build the component inventory: every screen, tab, dialog, button, form,
   gesture and setting reachable in the app. Derive it from the navigation
   config and route files, not only from the docs, so nothing is skipped.
4. Create the report at
   `<session scratchpad>/bugbash-<platform>-<YYYY-MM-DD>.md`, using the template
   below. Put screenshots in the folder
   `<session scratchpad>/bugbash-<platform>-<YYYY-MM-DD>-shots/`.

## Step 2: Environment

1. **Backend.** Start the backend dependencies on Podman from the repo's compose
   file (`podman compose up -d`, or `podman-compose up -d`). Wait for health
   checks, run migrations and confirm the API answers before touching a device.
2. **Toolchain and devices.** Follow the platform reference: install the SDK and
   tools, create the device matrix and confirm each device boots.
3. **App state.** Build and install the app, then reach the required state:
   sign in with a test account and populate content. Prefer the repo's seed
   scripts or fixtures. Record the account reference and the seed command in the
   report header, so every device and round starts from the same state.

If setup is blocked, write the blocker in the report's Environment section and
stop. Do not work around it by changing app code.

## Step 3: The bugbash loop

Run the loop once per round. Each round iterates through every device.

```
for round in 1..R:
  for device in matrix:
    fresh install (or clear data) -> sign in -> seed -> walk inventory
    record every finding in the report as it is found
```

On each device:

1. Walk the functional tests in order, then every remaining inventory item. Tap
   every button, submit every form (valid, empty and invalid input), open every
   menu, and follow every link and back path.
2. Check each screen for crashes and errors in the device logs, wrong or missing
   data, broken navigation and back behaviour, layout at this screen size,
   loading, empty and error states, and the UI/UX points above.
3. Screenshot every finding and link the screenshot from its entry.

If a finding already has an entry and it also happens on another device, add the
device to that entry. Do not write a duplicate.

Widen the search each round:

- **Round 1:** the functional tests and the full inventory, happy paths.
- **Round 2:** edge cases: rotation and resizing, dark mode, large font and
  display scaling, offline and slow network, app backgrounded and restored,
  process death, deep links, permissions denied, very long and non-ASCII
  content, empty and very large lists, signing out and back in.
- **Round 3:** a second walk of the round 1 flows, plus exploratory testing of
  the areas with the most findings.

Rounds beyond 3 repeat round 3. If a round finds nothing new, say so in the
report.

## Finding entry

Write each finding in this form, in the order found:

```markdown
### F-<n>: <short symptom>
- **Severity:** crash | data loss | broken flow | wrong behaviour | UI/UX
- **Platform-specific:** yes | no | unknown
- **Where:** screen, round, device(s)
- **Symptom:** what you saw, and what you expected instead.
- **Reproduce:**
  1. Starting state (for example: signed in, recipes present, fresh install).
  2. Each step, with the exact control tapped or the input typed.
- **Evidence:** screenshot path, and only the log lines that matter.
- **Suggested fix:** the immediate guess, or `None recorded`.
```

## Report header

Put this at the top of the report, and fill it in as the run goes:

```markdown
# Bugbash: <platform>
- Date:
- App and build:
- Rounds completed:
- Device matrix:
- Backend and seed:
- Account (reference only):
- Fix mode chosen: fix | leave
- Findings: total, and by severity (update at the end)

## Environment
Setup problems and workarounds. These are not app bugs.

## Findings
Entries F-1, F-2, and so on.

## Taste-level suggestions
UI/UX opinions that are not clearly wrong.
```

## Step 4: Finish

When the last round is done, or something blocks you:

1. Update the header counts.
2. Point the user to the report by its full absolute path, as a link.
3. Give a short summary in chat: rounds and devices used, findings by severity,
   the top findings with their IDs, anything not verified, and environment
   problems. Say where the backend and devices are running and how to stop them.
4. If the user chose **leave**, stop here.

## Step 5: Fix handoff (only when the user chose fix)

1. Ask the user which model to use for the fix subagent. Do not pick one for
   them.
2. Start one subagent with the Agent tool, with that `model` and in an isolated
   worktree from the base branch. Give it the report path and this prompt. Do not
   paste findings into the prompt, because the report carries the context:

   > Fix the findings in the bugbash report at `<full path>`. Read it first.
   > For each finding, reproduce it, fix it, and add tests that fail before the
   > fix and pass after it. Run the repo's checks. Commit one finding per commit,
   > and do not merge or push. Report which findings you fixed and which you
   > could not reproduce.

3. Tell the user the subagent has started, and what it was given. Do not review
   its work in this run unless the user asks.

## Anti-patterns

- Fixing or investigating a cause during the walk.
- Holding findings back to batch them at the end.
- Writing the same bug up once per device instead of one entry listing every
  device.
- Testing with an empty database, or signed out, when the required state says
  otherwise.
- Stopping the walk at the first finding.
- Skipping an item because it is hard to reach.
- Starting the fix subagent before the user has chosen a model.
- Pasting full device logs into the report or into chat. Grep or tail them.
