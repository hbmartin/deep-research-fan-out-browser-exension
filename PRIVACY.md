# Privacy Policy

Deep Research Fan-Out processes research queries and reports locally in the user’s browser.

## Data handled

The extension handles queries entered by the user, per-provider instruction suffixes, provider-page research reports, citation URLs and titles, run status, timestamps, and extension preferences. It does not collect provider passwords, authentication cookies, payment information, or analytics.

## Storage and transmission

Settings are stored through the browser’s sync-storage feature. Run history and captured reports are stored locally in extension-scoped IndexedDB until the extension or its local data is removed. Pending file saves reference a report version. To verify a write after a restart, the extension stores the expected relative path and, for browser downloads, a temporary blob URL and the browser download ID when available. It removes the queue entry when the attempt is resolved or marked for review. If the user selects a report directory, its directory handle, display name, and configuration time are stored only in local IndexedDB. The handle is never synced or included in settings exports.

Queries are sent only by entering them into the user’s authenticated sessions at ChatGPT, Claude, Gemini, and Grok. The extension has no backend and transmits no information to its developer. Gemini citation wrapper URLs on `vertexaisearch.cloud.google.com` are followed to determine their canonical source URL; no report text is included in those requests.

## Local diagnostics

The extension keeps the latest 200 processing events in local IndexedDB. Events include timestamps, provider names, shortened run, check and attempt IDs, processing stages, duration, destination type and error categories. Launch events also include adapter versions, selector definitions from the extension and draft verification outcomes. The diagnostic view shows the extension and database versions, browser engine, queue counts and pending save ages. Diagnostics exclude queries, report text, clipboard contents, page markup, file paths, URLs and raw exception messages. No diagnostics are sent automatically. You can inspect, copy or clear the log in the side panel. A provider setup check stages a built-in sample in a new tab and stops before submission.

## Clipboard and report files

The extension temporarily reads provider-generated report text from the clipboard. When enabled, it restores the prior clipboard value only if the clipboard still contains the provider-copied report, so newer user clipboard activity is never overwritten. On supported Chromium browsers, the user can explicitly select a local directory for Markdown artifacts. The extension creates new files there and leaves existing entries in place. If closing a report file fails, the extension checks the size of the file it opened. After a restart, it checks the size of the recorded file only if its original folder selection still matches and the write stopped before the browser could start closing the file. It leaves any empty file in the folder. If that directory is unavailable, permission is not already granted, or the directory rejects a write before the report is saved, artifacts go to the browser download manager. The extension checks matching browser download records to verify completion. If a report may already have been saved and the outcome is uncertain, it asks you to check the file before creating another copy. Firefox uses the download manager.

## Permissions

Host access is limited to the four named provider sites, ChatGPT’s dedicated Deep Research plan frame, and Gemini’s citation redirect host. The extension does not request access to all websites. See `STORE_LISTING.md` for a permission-by-permission explanation.
