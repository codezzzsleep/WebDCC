# Rich content dependencies

- Android CommonMark0.24.0 and its GFM tables, strikethrough and task-list extensions: BSD2-Clause, https://github.com/commonmark/commonmark-java . Maven versions are fixed in Gradle.
- JLaTeXMath-Android0.2.0: https://github.com/noties/jlatexmath-android/tree/cc2a83dcf695028b5588f91a90734d94eb5bd02b . GPL2-or-later with the upstream independent-module linking exception; font licenses differ. Full LICENSE, COPYING, font notices and unchanged v0.2.0 source archive are retained in `third-party/jlatexmath-android-0.2.0/`. This application uses the published dependency without modifying the library. Runtime assets retain license text.
- FluidMarkdown1.0.11 (Apache2): pinned source and changes in `../harmony/vendor/PROVENANCE.md`, complete vendored module in `../harmony/vendor/fluid-markdown/`. Native formula-ffi/MicroTeX: MIT, copyright2020NanoMichael; bundled bounds-check library and fonts retain their own notices. Native adapter and cache/thread/theme changes are identified in source.
- Mermaid12.4.0 (MIT), esbuild0.25.12 (MIT), and bundled Mermaid transitive dependencies: exact lockfile in `diagram-renderer/package-lock.json`; emitted legal comments in both `diagram/diagram.js.LEGAL.txt` assets. No CDN or remote rendering service is required at runtime.

Application interface remains Compose/ArkUI. Native formula rendering uses JLaTeXMath on Android and MicroTeX on HarmonyOS. Dedicated diagram previews use the system web renderer to preserve Mermaid behavior; no entire website is embedded.
