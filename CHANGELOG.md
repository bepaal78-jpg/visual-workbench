# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.108] - 2026-12-27

### Fixed
- Links in the embedded T3 Code chat open in the browser again.

## [0.1.107] - 2026-12-27

### Added
- The setup card for the phone build tools can be minimized while it installs. It opens again by itself if something goes wrong.
- Split view: every extra view can be its own device with its own storage and login, to test apps that work across several devices or accounts.

### Fixed
- The update card and the setup card no longer cover each other.
- Whiteboard: the purple glow and the “AI” badges on everything the AI drew no longer stay forever. The glow ends after a moment, the badge only shows on hover or on the selected card.

## [0.1.106] - 2026-12-25

### Added
- One click installs everything needed to build phone apps on Windows: Java, Android SDK/NDK and, depending on the project, Rust, Node.js, Flutter and Git. Offered on the first start, in *To phone* and in the settings; no admin rights, nothing on the system is changed, every download has a pinned checksum.
- Tauri 2 apps can be built and loaded onto the phone.

### Changed
- Much less memory: the second copy of the chat page that was kept ready for its settings is now loaded when the pointer reaches the settings button and freed again after three minutes.
- Android builds use their own Gradle process, which ends after 10 idle minutes instead of 3 hours.
- The performance data in `workbench_get_state` names what each process shows and counts only its own memory.

### Fixed
- Windows: stopping a dev server could end programs that have nothing to do with it, in the worst case Windows itself (blue screen when the Workbench ran as administrator), because Windows reuses process numbers. Start times are now compared.
- “JAVA_HOME is not set” when building: the Workbench says which tools are missing and installs them.
- Builds of server projects failed when the project contains a public certificate list (`.pem`): it is now copied to the PC. Files with private keys still never are.
- A failed build shows the reason (Gradle's “What went wrong”) instead of only “Build failed with an exception”.

## [0.1.105] - 2026-12-25

### Added
- Every UI file the AI changes is shown right away in the desktop and phone preview, while the AI keeps working on other files; the AI pointer goes to the element that actually changed.
- Agents can click, type, scroll and place markers by `target` (CSS selector or visible text; on a real phone resource id or text) instead of guessing coordinates.
- A preview the AI needs is shown by itself when it is hidden or the whiteboard is open.

### Fixed
- "Workbench not reachable" although it was running: long waits for the dev server are now split into short calls, and a dropped connection is retried.
- A dev server that keeps crashing, or whose packages are missing, no longer stays on "Starting…": packages are installed, and the reason is shown.
- With the phone view hidden, the AI worked in an invisible 110 px wide page and its clicks had no effect. Clicks also land correctly on phone pages that are shown zoomed out.
- Pages without their own background showed black text on black; they now get the same white (or dark) canvas as in Chrome.
- `workbench_wait_for_reload` no longer reports the previous reload right after an edit and waits until the page shows the change.
- Phone (adb): starting an app no longer changes the auto-rotate setting; umlauts, accents, quotes and `%s` arrive correctly when typing; pairing, connection, install and start errors are explained in plain words.
- Workbench shortcuts keep working after clicking into a preview; the marker list has enough room; dialogs keep the keyboard focus; user texts such as whiteboard cards are no longer translated.
- Detached windows open on a connected monitor when their old one is gone. The embedded T3 view compares the whole origin instead of a prefix.

## [0.1.104] - 2026-12-21

### Fixed
- "Build app & load onto my phone" now recognises Android apps that use their own build recipe: a package.json script such as `build:apk` or a script like `android/build-apk.sh`. For a server project, that script runs on the server at low priority, because such scripts expect the server's SDK and paths. The new APK is then fetched and installed. The app id is also read from `AndroidManifest.xml`.
- After a build, only the APKs that build actually wrote are used (compared by file, so clock differences between server and PC don't matter), and intermediate files such as `unaligned.apk` are skipped.
- If a project has no build recipe but already contains an APK, that APK is installed instead of showing an error.
- The Windows setup can be built with the official NSIS for Windows.

## [0.1.103] - 2026-12-21

### Added
- "Build app & load onto my phone" in the phone menu: one click builds the Android app (Flutter or Gradle) on this PC, waits until your phone is connected (USB or wireless debugging), then installs and starts it. For projects on a server, the build runs in the local copy of the project, so the server does no build work. "No rebuild" installs the newest existing APK, fetched from the server if needed.
- Agents can trigger the same thing with the MCP tool `workbench_install_on_phone` instead of running adb on the server.

## [0.1.102] - 2026-12-21

### Fixed
- In-app updates work again. The app now also checks the latest GitHub release, so the update button shows up for every new release, with or without your own server.

### Changed
- `npm run release` can attach the update package to the GitHub release (`--github`), ship the current version (`--no-bump`), keep a copy (`--out`) and skip SSH servers (`--no-servers`). The public manifest carries no host name.

## [0.1.101] - 2026-12-21

### Fixed
- Previews no longer stay grey when the page process dies or hangs. The Workbench reloads the page, then rebuilds the preview from scratch. If that keeps failing, the panel shows the reason and a "Rebuild preview" button.
- If the local HTTPS proxy for the registered preview address cannot start (port taken or blocked), previews fall back to plain localhost instead of failing to load.
- Crashed or hung previews are written to the log and reported to the agent (`workbench_get_errors`).

## [0.1.100] - 2026-12-21

### Security
- All open CodeQL findings fixed.
  - Log, URL, diagram, device and translation parsing now run in linear time, so crafted input can no longer stall the app.
  - SVG drawings on the whiteboard drop script blocks, rename other unsafe elements and neutralise event handlers and script links.
  - Whiteboard labels strip tags without regexes and decode entities once (no double unescaping).
  - Values injected into the embedded chat page are fully escaped.
  - The MCP/RPC server no longer returns raw error details.

### Fixed
- Windows: SSH arguments containing backslashes are quoted correctly.
- Whiteboard tables keep backslashes in cells.
- The build clears old compiled files first, so removed modules are not packaged.

## [0.1.99] - 2026-12-21

### Changed
- Markings stay on the page they belong to. Leaving the page hides them right away, and an unsaved draft of the old page is dropped. They only come back on the same page, never on a look-alike one.
  - A marking tied to an element shows only after the current page confirmed that element (same text), not on a similar view with an element at the same spot.
  - Pages on other sites carry their origin: "/" on one site is not "/" on another.
  - Hash routes such as `#!/page` or `#page=2` count as separate pages.
- CI runs on Ubuntu and Windows, with least-privilege permissions and GitHub Actions pinned to commit SHAs.
- `npm start` downloads the Electron binary on first run when `npm install` skipped its install script.
- An explicit `--user-data-dir` is always honoured and never touches the real desktop shortcuts.

### Added
- `CHANGELOG.md`, `.gitattributes`, `CODEOWNERS`, Dependabot and CodeQL configuration.

### Security
- The local MCP/RPC server now requires an access token. The Workbench keeps it in `~/.t3-workbench/rpc-token` (readable only by you), and each SSH server keeps its own. Other users on a shared server can no longer reach your Workbench through the MCP tunnel. `WORKBENCH_RPC_TOKEN` still works as an override.
- The version preview server no longer follows symlinks or junctions out of the version folder.
- Annotation fields sent over MCP have length limits.

### Fixed
- Windows: chat tools installed in a folder with spaces start correctly.
- Loading an older version from a server no longer wipes the cached copy when the download fails or is cut off.
- Profile sync keeps unsent changes when writing to the server fails.
- Server mirror (poll mode) no longer deletes local files that are excluded from mirroring.
- Project groups of an offline server are kept.
- Changing the MCP port moves the server tunnels to the new port and rolls the setting back if the port is taken.
- Manual reload on frameworks that restart the dev server no longer stays stuck on "reloading".
- Wi-Fi phone pairing no longer saves a USB-connected phone under the Wi-Fi address.
- The preview no longer redirects away from another app on a port the previous project used.
- AI clicks with negative pixel coordinates land where intended.
- A damaged settings or project file no longer crashes project opening or produces `DNaN` marker ids.
- Out-of-range XML entities in Android screen dumps no longer crash the inspector.
- First start on Windows no longer stalls while the app icon is updated.
- Window screenshots no longer leave temp files behind on failure.
- Tests run reliably on Windows.

### Licensing
- `THIRD_PARTY_NOTICES.md` lists the bundled scrcpy server (Apache-2.0, full text in `licenses/`), Electron, node-pty, Koffi and rcedit; the Windows build ships these notices.

## [0.1.98] - 2026-12-20

### Added
- Built-in guide: opens on first start and explains every area of the app. Open it again from the **?** button or *Open guide* in the command palette. English and German.
- [`docs/GUIDE.md`](docs/GUIDE.md): the full guide, linked from the README.

## [0.1.97] - 2026-12-20

### Fixed
- Server projects whose folder no longer exists on the server are dropped from the project list and no longer reopen on start.
- Plain shell terminal: pasted text is no longer sent with an automatic Enter.
- The "HMR active" badge only shows for frameworks with hot module reload; other projects show "Auto-Reload".
- No `npm install` for a `package.json` without dependencies.
- Translation and plural fixes.

## [0.1.96] - 2026-12-20

### Fixed
- Terminal chats: custom commands keep their own session, a missing project folder shows an error instead of falling back to the home folder, and finished terminals release their console.
- Cursor Agent shows the Windows install command on Windows.
- The chat location popover is no longer cut off in narrow windows.
- Servers: stricter port and host validation (including IPv6), in-app confirmation before removing a server.
- Projects: safer project names, Windows reserved names rejected, all projects listed.
- Deleting a marker removes the links to it, and marker boxes stay inside the page.
- Static HTML projects start on the built-in live server instead of downloading Vite.
- Error messages show the plain, translated text.

## [0.1.95] - 2026-12-20

### Added
- Server management: store SSH servers and environments in the settings. Remote projects that are too big to mirror ask for a subfolder instead of failing.
- Settings search filters single rows across all pages; URL, port and device preset fields are validated before saving.

### Security
- Whiteboard: stricter SVG and image sanitizing, size and coordinate limits, escaped table cells.
- Local RPC server rejects cross-site browser requests and validates all input more strictly.

### Fixed
- No crash on over-long Windows paths or unusual `package.json` scripts. Opening two projects quickly in a row no longer mixes them up.
- Hotkey labels in tooltips follow your own shortcuts.

## [0.1.94] - 2026-12-20

First public release.

### Added
- Any coding agent in the chat column: built-in chat, terminal agents, a plain shell or your own command.
- Live desktop and phone previews side by side, with device frames.
- Visual markers sent to the agent with screenshots.
- Shared whiteboard for you and the agent.
- Built-in MCP server, so agents can see and drive the previews.
- Remote projects over SSH, mirrored on your PC.

[Unreleased]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.108...HEAD
[0.1.108]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.107...v0.1.108
[0.1.107]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.106...v0.1.107
[0.1.106]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.105...v0.1.106
[0.1.105]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.104...v0.1.105
[0.1.104]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.103...v0.1.104
[0.1.103]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.102...v0.1.103
[0.1.102]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.101...v0.1.102
[0.1.101]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.100...v0.1.101
[0.1.100]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.99...v0.1.100
[0.1.99]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.98...v0.1.99
[0.1.98]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.97...v0.1.98
[0.1.97]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.96...v0.1.97
[0.1.96]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.95...v0.1.96
[0.1.95]: https://github.com/bepaal78-jpg/visual-workbench/compare/v0.1.94...v0.1.95
[0.1.94]: https://github.com/bepaal78-jpg/visual-workbench/releases/tag/v0.1.94
