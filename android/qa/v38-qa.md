# 3.8 native acceptance

The production APK contains neither the controlled Agent nor the HTTP test server. Never point these scripts at user production or paid model endpoints.

Prepare the Android build environment with `python3 tools/bootstrap.py ../build-tools`, then `python3 tools/build.py :app:assembleRelease :app:testReleaseUnitTest :todo-core:test`.

The isolated server uses a sibling `../WebDCC` checkout pinned to `b70b67098437c42ee9a78687e585bae882a0fac9`; install its pnpm dependencies. Run `python3 tools/bootstrap-emulator.py ../build-tools 26` and `python3 qa/notification/build-driver.py`. Start `qa/notification/runner.py` in one long-lived shell with `WEBDCC_QA_STATE` set to an absolute external runtime directory. Copy the built test-only driver APK into that runtime's `driver/driver.apk` first. All client processes must use that same environment variable. Wait for `READY` and run only one client at a time.

`python3 qa/v38-acceptance.py upgrade` uses an unchanged separately rebuilt versionCode 11 APK from `../baseline-37/WebDCC-Mobile/app/build/outputs/apk/release/app-release.apk`. It checks an actual signed 11-to-12 upgrade with a synthetic 9 MiB legacy history cache, exact conversation order, binding, explicit light appearance and an unsent Todo draft. The cache fixture contains only a synthetic large text value; it does not prove arbitrary active-conversation memory behavior.

`python3 qa/v38-acceptance.py fresh protocols failure notifications recovery webdcc stopturn finish` exercises the release through native accessibility actions, actual HTTP requests, SQLite command counts and Android notifications. API endpoints are localhost 8927 (WebDCC) and 8928 (direct API fixture). All keys are synthetic. The direct fixture can delay completion through `fixture/direct/release` under the external runtime.

For Android 15, bootstrap image 35 and start a separate runner with `WEBDCC_QA_API=35` after stopping the API26 runner. Run `fresh permission35 finish` to check notification denial, system permission regrant, actual completion notification navigation and service shutdown. Creating the emulator's sparse data partition needs about 7.3 GiB free; `fallocate -d` can reclaim zero extents in extracted system images without changing bytes. Do not run both emulators alongside a release shrinker in a small-memory environment.

An observed System UI startup ANR in the unaccelerated emulator is resolved with the visible Wait action. Such startup/harness failures are retained in logs, never counted as successful application checks. Set the external runtime's `stop` file to stop its emulator and controlled servers.

Physical phones, real AI understanding, OEM battery behavior and six-hour Android service timeouts are outside this acceptance scope.
