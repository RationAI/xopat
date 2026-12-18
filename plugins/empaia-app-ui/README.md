# EMPAIA App UI

The user-facing half of the EMPAIA Workbench v3 integration. All backend work
lives in [`modules/empaia-workbench`](../../modules/empaia-workbench/README.md);
this plugin is the user interface. For the manual test matrix — which tutorial app
exercises what, and what to look for on screen — see [`TESTING.md`](TESTING.md).

> **Separate AigoPath variant.** AigoPath ships its own plugin with the same id
> `empaia-app-ui` (its repo's `plugins/empaia-app-ui`). It talks to its own
> backend through `modules/aigopath-workbench`, without the Workbench client
> API, and has its own UI. It is not meant to replace this one; both are
> maintained for their own deployment.

One surface: **Tools → Analyses** (`AppBar.Tools` → a `UI.DockableWindow`,
`jobs-window.mjs`). It floats over the slide or docks as a MainLayout tab,
because everything done here — drawing regions, watching a run, comparing
results, choosing what goes into the report — is done *while* looking at the
slide. The canvas right-click opens it too, and a pulsing app-bar badge counts
what is running.

There used to be a second surface, a fullscreen **Plugins → EMPAIA Analysis**
menu for setting runs up. It covered the slide the user was drawing on and
duplicated what the window showed, so its content became the window's
**New analysis** tab (`sections/run-setup.mjs`).

---

## What the window does

Above the tabs: the session / error banners and one context line — which slide
(local id, else "Slide N") and which app the window describes; in a grid the
window is otherwise a wall of UUIDs with no anchor. Three tabs below, the last
one remembered across reloads (`TabsMenu` `focusCacheKey`). Tabs are hidden,
never detached, so their reactive content keeps updating while another is in
front.

### New analysis tab

| Section | Content |
|---|---|
| Slides | Only when the examination has more than one: a compact list (local id, else "Slide N", with stain / tissue / block; the UUID is the tooltip). Click opens it in the focused viewer. |
| Step | The app's modes as segmented tabs (`Standalone`, `Postprocessing`, …) — which one is active decides everything below, so it is never behind a dropdown. Names the earlier analysis a postprocessing step is built on, or what it is waiting for, and why a step cannot be driven from here (mixed single/multi inputs, nested collections, duplicate input types, no supported region type). The report is never a step — it has its own tab (only an app whose sole mode is `report` keeps it here). |
| Analysis inputs | Only when the app needs more than the slide and a region: one control per parameter, class, pixel map, list or further region (`sections/input-form.mjs`, state in `app-inputs.mjs`). Missing values are listed quietly ("Still needed: …") and marked only after Run is pressed. A pixel map with one candidate is pre-filled; maps sharing a name show their time. A further region is drawn with the app's shape and the user's own tool comes back afterwards. An app with no region input runs from here. |
| Regions of interest | Start drawing, list what has been drawn, select what to analyse, run, staged batch. A region larger than `areaWarningMp` (module, default 25 MP) is not run straight from the quick tool. |

All sections are built once and follow the mode themselves; re-creating them on a
mode or plan change is what made the old panel flash on every save.

### Analyses tab

| Part | Content |
|---|---|
| Toolbar | **One row**: search · status select · step select · what is on the slide. Search is free text over job id, app name, the *translated* status and every error / validation message, matched over the polled list (no requests). The status select (`All / Running / Completed / Failed / Not started`) and the step select carry counts in their options; the step select appears only when the slide holds runs of more than one step. Both count from one pass (`jobCounts`), so they always add up. |
| Visibility | An eye per analysis; in the toolbar a `shown/total` badge and three icon buttons — newest only, show everything the filters match, hide all. Right-click (or alt-click) a row's eye shows only that one. |
| Report line | For an app with a report: "Report: 1 of 2 results chosen", linking to the Report tab. The report job itself is **not** a row: it is never run and stays in ASSEMBLY until the examination closes, so as a row it read as a stuck, empty run. |
| Row | **One line**: eye, short id, relative time, runtime (or live percent), a warning icon carrying the failure text as its tooltip, the status badge, and — when the app has a report — a checkbox column: tick a finished analysis to put its results into the report (saved immediately; a result already under the same name is replaced). A run in the report has a green left edge. Grouped by `Today / Yesterday / Earlier`, newest first. |
| Detail | Expand one analysis for everything else, laid out as **one meta row** — what it produced (as chips) on the left, run / stop / delete on the right — preceded by the progress bar and full messages when there are any, and followed only by sections that have content: the primitives table, and the channel / colour-map / inversion controls for its pixel maps. One analysis at a time. |
| Navigate | The annotations chip is a button while that analysis is **shown**: it frames its output in the viewport — the annotation itself when there is one, the union bounding box when there are several. Hidden analyses render it as a plain chip, since there would be nothing on screen to go to. |
| Status | Validation-aware everywhere (badge, filter, search, "newest", running badge): a completed run whose output validation failed is a failure, one still validating is running. |
| Finished runs | A toast per run that ends while the tab watches it, coloured by its status, with **Open** (expands it here) and **Show regions** (frames the regions it used). |
| Pixel maps | Channels and legends use the class *names*; the selected channel survives a refresh; class maps offer **All channels**. |

Past 200 matching rows the list stops rendering and says so — the search box is
the right tool at that point, not scrolling.

### Report tab

Only for an app that declares a `report` mode (`sections/report.mjs`). One line
per *selected* slot — which analysis fills it (locate / remove); selecting is
the checkbox column on the Analyses tab. Below them **Your entries**, one field
per *typed* slot (text gets a 5-row area with a 200-character counter, the
workbench's string bound) with **Save report**. Fields are built once and
pre-filled from the saved primitives; polls and saves never re-render them. A
save re-reads the report job first, so saving twice replaces the binding instead
of failing with "Key already has a value". The workbench finalizes the report
when the examination closes.

---

## Regions of interest are ordinary annotations

The plugin owns no geometry. "Draw region" does exactly three things through the
annotation module's existing API:

```js
presets.selectPreset(roiPresetId, true);   // the class: colour + name
annotations.setActiveFactory(roiFactory);  // the shape; the user's tool is restored afterwards
annotations.setMode(annotations.Modes.CUSTOM);
```

The shape is the factory the app's EAD asks for
(`rectangle → rect`, `polygon → polygon`, `circle → ellipse`); the preset is coloured from
the EAD's rendering hints. Everything the annotation module already provides
therefore works on ROIs for free: undo/redo, the annotation board, the canvas
context menu, measurements, presets, layers, and the fixed-area mode.

Capture is a broadcast `annotation-create` handler filtered on the ROI preset —
so it works in every viewport of a multi-viewport grid, and the viewer always
comes from the event, never from `window.VIEWER`.

An annotation the user drew *before* deciding to analyse it is not lost to that
filter: **Use as region of interest** hands it to `wb.markAsRoi()`, which is one
`changeAnnotationPreset` per object — so the IO guards run, the change is
undoable, and the workbench sink re-posts the record with `is_roi`. Shapes the
EAD does not declare are refused there rather than converted: a polygon cannot
become a `rectangle` input, and letting it through produces a job the backend
rejects at input validation with nothing on screen to say why.

### The steps, and which one you are on

An EMPAIA app can declare three: `preprocessing` (the platform runs it when the
examination opens), `standalone` (draw a region, run), and `postprocessing` (the
second half of the preprocessing flow — it consumes what preprocessing produced).
The New analysis tab offers them in that order of usefulness, lands on the first one that can
actually be *started*, and **always states which one is active**, even when there
is only one. Hiding the selector for a single-mode app is what left TA12
(preprocessing + postprocessing, nothing standalone) looking like a broken panel:
a "Draw region" button that silently did nothing and no indication why.

A step that cannot be started says so instead of failing later — the banner and
every run button read the same `runBlockers`, so they cannot disagree.

**Postprocessing needs to know which earlier result it is built on, and the answer
is the one you are looking at.** The App-UI flow diagram reads *display
preprocessing results → user interacts → run postprocessing*, so showing a
preprocessing analysis in the Analyses window **is** choosing it as the input. The
the New analysis tab names what it resolved to and links to the window when there is more than
one candidate.

That is why the analyses list is **not** filtered by mode. One list per slide,
every step, with a mode badge per row and a step select beside the status select.
Filtering it to the step you were about to run hid the results that step consumes,
dropped every row on a switch, and stranded the visibility set on ids that no
longer existed.

### Results that have somewhere to go

- **Per-region values** (one number per rectangle you drew) → the per-region table.
- **Shapes and classes** → the slide, and named in the output chips with a count.
  They are never asked for as *values*: a collection of points has no `value`, and
  querying it produced one wasted request per output and a column of blank cells.
- **Per-annotation values** (one confidence per detected nucleus) → onto the
  annotation, so the board row and the selection pill read
  `tumor · confidence 0.93`. The class leads, because it is what the annotation
  *is*; the number follows, because it is what one run said about it.
- **A very large result** is counted, not fetched. The chip says how many and
  offers to load them, which beats a multi-megabyte response nobody asked for —
  and beats the timeout it used to become, which read as "produced nothing".

### Two questions, not one

`sections/region-eligibility.mjs` judges every selected annotation on two
independent axes, and keeping them apart is load-bearing:

- **analysable** — can it be named as a job input now? Needs a server id, a shape
  the EAD declares, and the ROI preset. **Whether an earlier analysis locked it is
  irrelevant**: the lock is delete/update-scoped (see the module README), so a
  region one run consumed can be handed to the next.
- **convertible** — can it be *made* a region of interest? Conversion is a preset
  change, i.e. an update, so every edit-blocking condition applies: locked, job
  output, or read-only all refuse here.

Collapsing the two is what made selecting a previously-analysed rectangle offer
nothing and explain nothing. Job output needs no special case — it is never
`is_roi`, so it can only reach the second question, where it is refused.

### Drawing a region is not running an app

Two questions, and collapsing them is a mistake this integration has made in both
directions. `sections/region-eligibility.mjs` holds one function each:

- **`drawRefusal({ready})`** — can a region exist? The session, and nothing else.
  With no client and no slide id the annotation could not be stored; every other
  condition is somebody else's question.
- **`runRefusal({blockers, roiTypes, roiMode, singleOnly})`** — can *this app* be
  started on one? The `runBlockers()` sentences, the same ones the step banner
  and the run button use.

Nothing app-specific is written into a region. `postAnnotations({is_roi: true})`
never consults the EAD, the ROI preset id is a constant, and the module's only
`pre-create` guard tests geometry. A region is a scope-owned annotation with a
flag — it is stored, it has an id, and whether the current analysis will accept it
is decided later by `describeRegion` and by the run button.

So the right-click entry ("Create job ROI") is **always** live, the New analysis tab's region section
always renders, and `roiTypeForDrawing` (`modules/empaia-workbench/inputs.ts`) is
total — the mode's declared shape, else another mode's, else a rectangle. For
**TA09** (a slide *collection*, regions nested two deep) that means regions can be
drawn and stored normally; the section states the limit — *"Regions are stored, but
this analysis cannot take them as input."* — and the refusal to run stays on the
banner and the run button, where it belongs.

The failure this replaced is worth remembering: `drawRefusal` briefly consulted
`runBlockers()`, so TA09's first blocker — *"This app analyses several slides in
one run"* — was quoted on the region section, the right-click entry and the
quick-mode toast. A sentence about **slides**, on three region-shaped surfaces.
Only the quick-ROI mode still asks `runRefusal`, because it is not a drawing tool:
it submits a job on release.

Related: when an app declares no usable region input, a selected region's verdict
is `roi.noRoiInput`, not `roi.wrongShape` — "this shape is not accepted" is untrue
when no shape would be.

### No selected region is ever silently ignored

The rule the menu, the New analysis tab and the toasts all obey. `refusalGroups` collapses the
ineligible ones by reason and `plugin.describeRefusals` turns that into one
sentence, so the three surfaces cannot word the same refusal differently.

Concretely: the menu carries a dimmed "N selected regions cannot be used" row whose
click explains them — **in both modes**, since that explanation used to sit in the
`else` of `if (multi)` and so never fired for exactly the apps that collect several
regions. Counts are honest about the total ("Add 2 of 3 regions to the run"), tab
rows carry the reason as visible text rather than a hover title, disabled buttons
carry a `title`, and a locked-but-usable row says so outright: *"Used by analysis
abc12345 — can no longer be edited, but can still be analysed again."*

`jobs.selectRoiFirst` is reserved for a genuinely empty selection. With regions
selected but none usable, the toast says what is wrong with them instead — telling
someone looking at three highlighted regions to "select at least one region first"
is what sent this surface back for rework.

### The selection *is* the region set

There is no tick-box list on this tab. What the analysis acts on is what is
selected on the **canvas**, read through the annotation layer's `selectedIds()` and
mirrored into `state.selection` from the engine's `annotation-selection-changed`
(filtered to the viewer this window describes).

That is not a cosmetic change. A window-only selection was invisible to a user
working on the slide, so selecting two regions, right-clicking and asking to
analyse them answered *"Select at least one stored region of interest first."* —
that set was empty and nothing said so.

The right-click reads `ctx.selection`, which the **core** registry resolves once
in `CanvasContextMenu.collect()` before any provider runs — by asking the
`CanvasSelectionResolver`s subsystems registered (annotations registers one per
viewer), never by knowing about annotations itself. Resolving it per provider
cannot work: providers are asked in priority order and `plugins/annotations`
(priority 20, above this plugin's 15) calls `setActiveObject` while the menu is
being built without updating the selection snapshot, so a later provider reading
the live selection sees a different answer depending on who ran first.

### Staged runs, for apps that collect several regions

An app whose EAD declares `"type": "collection"` for its regions
(`getRoiMode() === "multiple"`) does not analyse one shape per job. The New analysis tab
gains a **Staged run** section: regions accumulate into a collection bound to a
job sitting in `ASSEMBLY`, and running it is a separate, explicit act.

- Drawing a region while such an app is active stages it automatically once the
  workbench hands back an id — that gesture is not ambiguous, and making the user
  then find and tick it is the friction this surface exists to remove. Existing
  annotations are staged from the selection instead.
- The draft is a **real job**, so it is also an ordinary row in the analyses
  window, badged `staging`. Its Run and Delete buttons route through the batch
  (`runBatch` / `discardBatch`) rather than the raw job actions.
- Staging is **append-only** — the backend has no route that removes a collection
  item — and the section says so once instead of offering a per-row remove that
  has to explain itself.
- Running locks every staged region **permanently**. That is a standing property
  of the action, so it is a warning line above the button rather than a confirm
  dialog: a modal on every run is trained away within a week.

### Per-region results

An app that computes one value per region declares it as a collection whose items
reference `io.<input>.items`. The expanded analysis therefore leads with a
**per-region table** — one row per region it was given, one column per per-item
output, clicking a row frames that region — and the flat value table below it
carries only the run-level scalars. Before this, the per-item values arrived as
nameless rows in that flat table and the app's entire result was unreadable. The
zip lives in the module (`outputs.ts`); this plugin only labels the rows the way
it labels regions everywhere else.

Result annotations produced by a job are imported through the same annotation
module (via the `empaia` convertor, presets merged), coloured per class value.
They are not listed on this tab — the annotation board is where annotations
belong.

### One analysis at a time

The eye on an analysis decides whether **everything that run produced** is on the
slide — its annotations, its pixel maps and its primitives, all keyed by the same
job id (`empaiaJobId` on an annotation, `creator_id` on a map or a value). By
default only the **newest completed** analysis is shown. Results are otherwise
cumulative and cannot be deleted (they belong to the job's scope), so a few runs
make the slide unreadable.

Show another run to compare two side by side; **Hide all** clears the slide of
analysis output. The user's own annotations and regions of interest are never
touched. The choice is not remembered across a reload — output presence is a
projection of server records, re-derived from the job list, which is also why a
failed or still-running analysis never takes the current result off screen. Once
the user makes a choice on a slide, the default stops re-deriving there for the
rest of the session.

The plugin owns none of this: `empaia-workbench` holds the visible set (per
slide), and the window renders it and asks the module to change it. There is no
second copy to fall out of step with the canvas.

### Deleting a job's output

Refused, with a message naming **Tools → Analyses** as the place to change what is
shown. The annotations module already refuses it — job output is imported `readOnly` —
but its message has to serve every read-only source, so this plugin registers a guard
*above* the module's (priority 1100) purely to give the user a next move. Same
refusal, better sentence. The canvas right-click on a job-produced annotation
offers the window directly.

### Deleting a ROI a job depends on

A `pre-delete` guard is registered against the annotations module's own
`annotation` resource. Deleting a region that a non-terminal job holds as an
input is refused with a translated message, because the backend would otherwise
keep the job pointing at a record that no longer exists. No bespoke event
protocol — this is what the IO guard registry is for.

---

## Permissions

Two capabilities, gated with `this.can(...)`:

| id | Gates |
|---|---|
| `empaia-app-ui.roi.create` | Capturing and storing a drawn region. |
| `empaia-app-ui.job.run` | Submitting an analysis. |

Ids are namespaced under the plugin id because the registry drops anything that
is not, and `XOpatUser.can()` answers `true` for ids it never saw — an
unnamespaced id is a gate no role config can ever close.

Client-side gating only — the workbench backend is the authority
(`src/USER_ROLES.md`).

---

## Configuration (`ENV.plugins["empaia-app-ui"]`)

```jsonc
{
  "resultPollMs": 3000
}
```

Everything else — origins, backend URL, tile format, job polling — is configured
on the module.

---

## Requirements

- `modules/empaia-workbench` (declared in `modules`), which must be `permaLoad`ed
  so the postMessage bridge is listening before the workbench sends anything.
- `modules/annotations` for ROI drawing and result rendering.
- The viewer must be embedded by an EMPAIA Workbench client. Standalone, the
  window shows a "not running inside a workbench" notice and nothing else.

The plugin deliberately does **not** `requires` any auth module: the workbench
module declares an auth *context* and whichever broker owns it supplies the
mechanism (AGENTS.md §7).

## Annotation engine

Written against the WebGL annotation engine through the workbench
(`workbench.getAnnotations()`, `annotationView(id)`, `annotationViewsOfPreset(...)`).
Regions are kept as plain views keyed by the engine's id (unique on the page).
The quick-ROI tool (`quick-roi-mode.mjs`) is the engine's built-in drawing tool of
the app's ROI shape registered under its own id with `registerTool`; a region drawn
with it is recognised by `annotation-drawn`'s `tool`. Context-menu targets are the
ids the engine's selection resolver hands every provider. The deprecated fabric
engine is not supported.
