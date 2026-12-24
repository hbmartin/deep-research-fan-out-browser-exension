# Deep Research Fan-Out

A local-first WXT extension that launches the same query in the deep-research modes of ChatGPT, Claude, Gemini, and Grok, monitors each provider, and saves normalized Markdown artifacts.

## Browser targets

- Chrome 145+, Manifest V3, packaged for a private Chrome Web Store listing.
- Firefox 142+, Manifest V2, packaged for a public AMO listing.

Both targets provide the address-bar keyword `dr`, side panel/sidebar dashboard, parallel tab groups, research-mode safety checks, completion notifications, Markdown capture, history, re-run, and settings import/export.

On Chromium, Options can connect a report destination through the File System Access API. The directory handle stays in local IndexedDB. The background worker uses the folder only when permission is already granted. Firefox uses Downloads, as does Chromium if the folder is unavailable or rejects the write before the report is saved. A failed folder write can leave an empty file in the connected folder while the full report goes to Downloads. Downloads are organized as `<downloadRoot>/<48-character-query-slug>-<first-8-run-id>/`, while a connected directory receives the same run folder directly. Existing files are preserved with numbered copies.

Grok captures the complete Sources sidebar into a search index and globally deduplicated source catalog. Source titles and URLs are always included; snippets and outbound links are enabled by default and can be disabled in Options. If Grok reports more results than the extension can capture, the available sources are still saved with an explicit warning and degraded status.

Use **Copy current** or **Download current** in the side panel to export Markdown with available references. For a report already open in a provider tab, use **Copy current response** or **Download current Markdown** from the page’s context menu. These actions can export from an open conversation after an extension reload.

ChatGPT shows its research report in an embedded frame, and the browser may leave these actions out of the menu when you right-click the report itself. Use the side panel buttons, or right-click the conversation outside the report. If a conversation holds several research reports, the latest one is exported, unless a newer answer follows it.

If a source list, citation or report panel does not load, the text that was captured is still saved. The file then names what is missing under **Source capture warning**, and the run marks that report as degraded.

## Research and file status

A run finishes when every provider has a stored outcome. **Copy** works as soon as a report is available. The panel tracks files separately. **Retry report** processes retained text for just that provider. A retry accepted before the first completion delays the summary. A later retry keeps the original completion time. **Re-run query** starts a separate run.

New reports and their automatic save requests share one IndexedDB transaction. Upgrading from database version 3 preserves history, pending captures and the selected folder. Linking an existing report never queues a download. **Save again** requests a separate copy explicitly.

If a save fails before anything is written, the extension tries again on its one-minute checks and reports a failure after three attempts. Each attempt starts with the connected folder, then uses Downloads. If local storage fails just before the file is closed, the next attempt starts with the folder again. A save queued by an older version can try the folder once more if its last download fails to start. If both destinations keep failing, each folder attempt can leave an empty file. A started download gets its own checks. If three spaced checks find no matching download, the extension asks you to check the file.

After a restart, the extension resumes queued work and checks each started download against its unique browser URL. An unresolved folder save goes to Downloads only if the original folder is still connected, the file is empty, and the browser never started closing the file. If the outcome is unclear, check the destination shown in history. **I found it** records your confirmation, **Save another copy** starts a new attempt, and **Dismiss** leaves an unverified entry without another warning.

## Debugging capture and save failures

Open **Local diagnostics** below the run history. Match the eight-character run ID to the provider and attempt ID. **Refresh** loads queue counts, pending file ages and recent events, newest first. **Copy diagnostics** copies the snapshot as JSON for inspection. **Clear log** removes the events and leaves queued work and reports intact.

For a launch problem, choose a provider and select **Test provider setup**. The check opens a fresh tab, selects research mode when available, and verifies a built-in sample in the composer. If the provider restores a draft, select **Use a synced draft when present** to verify its text without replacing it. Every check stops before Send. Use the check ID to find its trace, or select **Open test tab** to inspect the provider. Launch traces show the adapter version, matched selectors, draft insertion outcomes and the stage that blocked submission.

The browser briefly activates each provider tab during setup so its editor and Send control can load. Research runs in parallel after submission. A page that is still loading after eight seconds is set up only if it already responds to the extension. Otherwise it waits for a later attempt. After 45 seconds, the extension stops setup actions in that tab and gives the next provider its turn. ChatGPT can keep its turn for up to 10 more seconds while the extension puts back the model it changed.

If a chat is already open and no Send was recorded for the run, the extension asks you to start a fresh run. After a recorded Send, the extension keeps watching until it can match the full query to activity in the chat. It never sends the query again. **Copy current** and **Download current** can export the visible response from the run’s tab during the same browser session.

If two Gemini reports share a title and the extension cannot identify the open report, the run needs attention after its automatic retries. Use **Open** and select the intended report in Gemini. Capture resumes if the extension can verify the report.

A research run replaces any text that the provider restored in the composer. Only **Test provider setup** leaves an existing draft in place.

ChatGPT can hide Deep research at higher reasoning levels. The extension then switches the model picker to Instant. A setup check switches your model back afterwards, as does a run that still cannot find Deep research. If that fails, the result tells you to choose your model again.

For ChatGPT conversations launched by the extension, the Start button in the Deep Research plan is clicked automatically once the plan appears.

When Grok’s DeepSearch control is unavailable, the extension checks for Expert mode and adds a request for live search and source links to the Grok draft. The launch trace identifies the Expert path.

| Events | What to check |
| --- | --- |
| `capture.claim` followed by `capture.retry` or `capture.pause` | Check the attempt number and error class. A paused report can be retried from history. |
| `capture.cancel` or `capture.stale` | Look for the replacement claim and its commit. Superseded work cannot commit a report. |
| `save.queued` or `save.start` | Compare the pending age and destination with the browser download manager. A started download can still be in progress. |
| `save.retry` | The extension will try again on a later check. Compare the attempt number with the limit of three, and look at the event just before it for the cause. |
| `save.receipt_failed` | Check for a later `save.saved` or `save.uncertain` for the same attempt before requesting a copy. |
| `save.fallback`, `save.folder_failed` or `save.download_interrupted` | Check folder permissions, disk space and browser download history. |
| `notification.failure` or `panel.failure` | Reopen the panel to check the stored outcome. If local storage is unavailable, inspect the extension background console for the sanitized error class. |

The browser stores up to 200 local events. No logs are sent automatically. Events exclude report content, prompts, clipboard data, URLs, paths, raw error messages and stack traces. Review the timestamps and provider names before sharing a snapshot.

## Development

Requirements: Node.js 22 and pnpm 11.

```sh
pnpm install --frozen-lockfile
pnpm dev
pnpm dev:firefox
pnpm check
pnpm zip
```

Load `.output/chrome-mv3` as an unpacked Chrome extension. WXT launches a temporary Firefox profile for `pnpm dev:firefox`; production Firefox packages must be signed by AMO.

Run `pnpm exec playwright install chromium firefox` and `pnpm test:browser` to verify the Chromium ZIP and draft insertion in Firefox. The Chromium tests use a temporary browser profile and local HTTPS fixtures for provider launch, missing controls, draft insertion, and report capture. They do not use provider accounts. Set `CHROMIUM_EXECUTABLE` or `FIREFOX_EXECUTABLE` to use another browser build.

## Architecture

- `entrypoints/` contains the background coordinator, provider content script, cross-browser side panel, options page, and Chrome clipboard document.
- `src/` contains provider adapters, the guarded state machine, IndexedDB repository, platform adapter, typed messages, capture queue, citation reconciliation, and artifact generation.
- `tests/` contains state, settings, artifact, and citation tests plus the initial redacted 12-case provider corpus.

Run metadata and report captures remain in the extension’s IndexedDB. Small settings use browser sync storage. A chosen directory handle is stored separately in local IndexedDB and is not synced or included in settings exports. The background context is the only run/capture database writer, and the persisted capture queue can recover after Chrome suspends its service worker.

## Provider adapter maintenance

Provider sites change without notice. Update only the relevant selector chains and bump that adapter’s version in `src/adapters.ts`. A mode-confirmation selector must prove the research control is selected (`aria-pressed`, selected data state, or a dedicated selected chip). Never replace it with a loose text match: failure to prove research mode must degrade to manual operation, not submit a normal chat.

Before release, test each adapter using a research-entitled account in both browsers and replace the synthetic corpus cases with redacted real outputs. Verify login walls, quota notices, ChatGPT clarification, Gemini plan approval on and off, completion debounce, copy output, DOM fallback, and citation placement.

Before exposing chosen-folder saving in a release with a lower minimum Chrome version, complete the persisted-handle service-worker gate in [docs/chosen-folder-smoke-test.md](./docs/chosen-folder-smoke-test.md). The UI remains feature-detected, so unsupported browsers show Downloads as the active destination.

## Packaging

`pnpm zip` creates both store packages. Keep one shared extension version. Submit the Chrome archive privately and the Firefox XPI publicly through AMO using the Gecko ID in `wxt.config.ts`. Store credentials and signing secrets outside the repository.

See [PRIVACY.md](./PRIVACY.md) for data handling and [STORE_LISTING.md](./STORE_LISTING.md) for permission justifications and the manual release checklist.
