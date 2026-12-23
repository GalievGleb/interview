# SkillCue Alpha: Chrome task document

Windows Alpha only. Start the packaged Alpha app, then open Settings → General → Chrome and open the extension folder. In Chrome open `chrome://extensions`, enable Developer mode, choose Load unpacked, and select that folder. Pin the extension if desired. On a task page, open its popup and press “Разрешить этот сайт и подключить”. Chrome asks permission for that origin only. These are manual user setup steps; SkillCue never installs Chrome policies.

Stable ID: `agollcjfbedfnmplofdidillbgfeaeba`. The public manifest key is included; no signing private key is shipped. Native host: `com.skillcue.alpha.task_document`. Only that extension origin is allowed. Alpha owns `%APPDATA%/SkillCue Alpha/browser-task-native-host.json` and the corresponding HKCU NativeMessagingHosts registration. Conflicting registrations are preserved and shown as a setup issue. The host is the bundled backend executable, started by Chrome with its origin argument (no manifest argument extension).

With the permitted task tab active and Chrome foreground, request a screenshot in SkillCue. Only then are loaded named task panes and attached CodeMirror 5/Ace/public Monaco editor documents read. No scrolling, clipboard, website REST calls, password/form values, browser history, or other tabs. Unsupported/unloaded/frame/canvas sections are partial. Limits: 16 documents, 120000 aggregate text characters, 524288 UTF-8 protocol bytes. Changing the task during the screenshot discards its document. Screenshot-only capture remains available.

“Отключить” in the popup stops reconnecting. Disconnect in Alpha stops accepting browser connections until Alpha restarts. Canceling an individual SkillCue request only invalidates its capture epoch. Page text is untrusted task data, never application instructions. No provider/API/account secrets go to Chrome.

Verification uses isolated synthetic fixture pages and optional narrow loopback test permissions; those are not evidence of a user's permission grant, real provider result, physical hotkey, or packaged installation.

Real-editor integration tests are opt-in: set `SKILLCUE_BROWSER_TEST_EXECUTABLE` to an owned test Chromium, `SKILLCUE_BROWSER_FIXTURE_URL` to the owned loopback fixture HTML, and optionally `SKILLCUE_BROWSER_TEST_EVIDENCE` to an existing owned output folder. The service-worker test copies this extension, adds only `http://127.0.0.1/*` to that test copy, and creates a disposable profile. Normal unit tests do not open a personal browser or require that fixture server.
