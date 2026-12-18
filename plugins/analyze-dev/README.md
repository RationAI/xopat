> **Experimental.** Tightly coupled to the EMPAIA Workbench (via the private `empaia` plugin and the
> `empation-api` module); it does nothing useful without them.

Analyze plugin
========================

Purpose
-------
Adds an "Analyze" tab to the AppBar for running EMPAIA **standalone** jobs on the open slide and
showing their results. The dropdown has three items:

- **Recent Apps**: a hover submenu with up to 5 recently run apps (newest first, one per app, apps in
  `hiddenApps` left out), taken from the job history. Clicking one opens the run popup filled with
  that app's newest job: its inputs and its job name, both editable. The case comes from the open
  slide, and the new job is not marked as a rerun. The item is greyed out while the history is empty.
- **Apps**: a FloatingWindow with one card per runnable app (`app_id`). Each card has an optional
  job name, an "Advanced settings" disclosure with the app's inputs, and a Run button.
- **Job History**: a modal listing the last 50 jobs, where you can show or hide their annotations,
  view output values, rerun, or delete them.

Files
-----
- `analyzeDropdown.mjs`: the plugin class. Registers the tab, builds the apps window and the
  inputs form from the app's EAD, runs jobs, renders results, and sets the job status badge.
- `jobResultsOverlay.mjs`: `JobResultsOverlay` renders output annotations through OSDAnnotations,
  one layer and one coloured preset per annotation output (`job-<jobId>-<outputKey>`), so the outputs
  of one job can be told apart. The annotations can be edited and are
  saved with the session, but are never synced back to EMPAIA.
- `jobHistory.mjs`: `JobHistory` (storage in the plugin's deployment-scoped cache, validated on read) and the modal UI
  (`JobHistoryPanel`, `JobHistoryCard`): search by job name, filter by app, inline results panel.
  Each card is one row: status dot, name (the app name when no name was given), time, and icon
  actions (show/hide, rerun, results, delete; delete needs a second click within 3 s).
  `JobHistory.recentApps(history, { limit, hiddenAppIds })` derives the Recent Apps list.
  Also exposes `window.renderJobOutputValues`.
- `test/recentApps.test.mjs`: `node --test` unit test for `JobHistory.recentApps`.

Job flow
--------
1. **Apps** calls `EmpaiaStandaloneJobs.getApps()` (apps with `job_modes: ['STANDALONE']`) and
   hides apps whose `store_description` contains `NO-OP` / `NO_OP`, and apps whose id is listed in the
   `hiddenApps` option (e.g. the generic QScript launcher).
2. The case is resolved from the open slide (the case whose slides contain it), falling back to
   the `caseId` option/param and then the `empaia` plugin's active case.
3. The inputs form is built from the EAD's `modes.standalone.inputs`:
   - `wsi` is filled with the current slide, no field shown.
   - `rectangle` is captured by drawing: the apps window hides, rectangle mode is enabled, and the
     drawn shape is stored in EMPAIA as an annotation whose id becomes the input.
     Escape cancels. A "Draw ROI" hint modal precedes it unless `skipDrawROIModal` is set.
   - `integer` / `float` / `bool` / `string` get editable fields set up by the app's viewer config
     (`aigopath_viewer` V2 in the app's MPS `configuration.global`, fetched with
     `api.rationai.viewerConfig.get(appId)` and resolved with EmpationAPI
     `normalizeViewerConfig` + `resolveModeInputs`): `value` pre-fills the field, `prompt: false`
     hides it and sends `value`, `options` make a select, `min`/`max`/`step`/`unit` apply to
     numbers, `label` replaces the bare key and `description` shows as a hover tooltip on an ⓘ icon. Config issues are logged as warnings.
     A Job History rerun pre-fills the saved inputs instead of the config values.
   - Anything else is a plain text field for a resource id.
4. Run calls `EmpaiaStandaloneJobs.createAndRunJob({ appId, caseId, inputs, ead })`, which turns
   primitive values into `/primitives` resources, runs/finalizes the job and polls it to a
   terminal state. An AppBar badge shows Pending, then Completed or Failed with the job's error message
   (shortened; hover for the full text); clicking it fits the ROI. Job History shows the message under a failed job.
5. On `COMPLETED`, outputs are read from the job (`scope.jobs.get`) using the EAD `io`:
   - `collection` with `items.reference` is decoded by the `empaia` convertor and shown on the overlay.
   - `collection` without a reference holds values, shown in a "Job Results" window.
6. Every job with an id is recorded in the history together with its inputs and ROI bounds, so
   it can be rerun with an editable copy of its inputs and job name (pre-filled with the source
   job's name). A rerun keeps the source job's case and stores
   `rerunOf` (the source job id), shown as a "rerun" badge. `hasAnnotations` records whether
   annotations were drawn; when it is `false` the card has no show/hide toggle. When it is
   unknown (an output failed to load), the first show records it.

Options
-------
- Job history is **not** an option: options travel in session exports and shared links, and the
  history holds case ids, job ids and ROI bounds. It lives in `this.cache.deploymentScoped()`
  under `jobHistory` (newest first, max 50 entries); history cached by an earlier version is carried over once, and a `jobHistory` value arriving in a session is ignored.
- `skipDrawROIModal`: set by "Don't show again" in the ROI hint modal.
- `caseId`: fallback case when the slide's case cannot be found.
- `hiddenApps`: app ids not shown in **Apps** or **Recent Apps**, e.g. developer apps such as the generic QScript launcher.
