# 3.7 isolated native verification

The delivered APK is a generic native build. The QA Agent and UI driver are separate test fixtures; neither is compiled into the application. No user server or paid model is used by these scripts.

## Reproduce on an isolated test device

1. Build the application using `python3 tools/bootstrap.py ../build-tools` and `python3 tools/build.py :app:assembleRelease :app:testReleaseUnitTest :todo-core:test --console=plain`.
2. Place the public WebDCC repository beside this project, under `../WebDCC`, and check out `495bc4279fc93c81b3568780d951e296c9faa442`. Install its dependencies with pnpm 12.18.0. Link this project's `node_modules` to `../WebDCC/node_modules` for the test server imports.
3. Prepare the isolated emulator with `python3 tools/bootstrap-emulator.py ../build-tools` and the separate instrumentation APK with `python3 qa/notification/build-driver.py`.
4. Run `python3 qa/notification/runner.py` and wait for `READY`. Keep this process alive; it owns the emulator, localhost fixture server and ADB namespace. Its generated data is under `../qa-runtime`, outside the project archive.
5. Before starting the checks, use `qa/notification/client.py` to call `adb('shell','settings','put','secure','show_ime_with_hard_keyboard','0')`. Only one client may submit actions at a time.
6. Run `python3 -u qa/remaining-checks.py` for the final recovery / notification checks. **This clears application data in the isolated emulator.** Use no personal device or production server with these scripts.

`qa/todo-acceptance.py delivery` contains the broader native Todo interaction scenario. Its separate historical upgrade scenario expects a 3.6.1 baseline APK and is not required by the remaining-checks script. The final verification records distinguish the previous candidate's upgrade/interaction evidence from the current APK's checks.

## Scope

The server uses actual upstream REST routes, command reconciliation, SQLite, sessions and WebSocket events with a deterministic test adapter. The adapter returns a controlled three-task plan and can delay completion until a local marker is released. This verifies the app's protocol and interaction behavior; it does not measure real model interpretation quality or speech recognition accuracy.

The Android notification listener records real system notifications from the installed APK. Process recovery uses both `am force-stop` followed by a user launch (saved Todo) and an ordinary process kill followed by Android service restart (background planning). Tapping the notification exercises the application's actual PendingIntent. Command counters verify that recovery does not resubmit the planning message.

The test harness explicitly locates editable fields and waits for app startup before navigating. It selects clickable task checkboxes, because Compose filter chips also expose non-clickable checkbox children. It verifies that the completion state committed before killing the process. On a slow software emulator, sending Back while the activity is still starting exits to the launcher; the earlier interrupted attempt was not evidence of an application crash.

Physical phones, OEM battery management, real paid-model quality, actual microphone recognition and long-conversation memory stress are outside this verification.
