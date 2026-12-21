<h1 align="center">Visual Workbench</h1>

<p align="center">
  <strong>See what your AI coding agent builds, on desktop and phone at once, and point at what to fix.</strong>
</p>

<p align="center">
  <a href="https://github.com/bepaal78-jpg/visual-workbench/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/bepaal78-jpg/visual-workbench/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <a href="https://github.com/bepaal78-jpg/visual-workbench/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/bepaal78-jpg/visual-workbench"></a>
  <img alt="MCP server" src="https://img.shields.io/badge/MCP-22%20tools-8b5cf6">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-lightgrey">
</p>

<p align="center">
  <img src="docs/images/hero-21x9.webp" alt="Visual Workbench: agent chat, live desktop preview and live phone preview side by side" width="100%">
</p>

Visual Workbench is a desktop app for visual coding with AI agents. It puts your agent chat, a live desktop preview and a live phone preview of your project side by side. You draw a box on what looks wrong, write a short comment, and send it to the chat as cropped screenshots. The agent fixes it, waits for the hot reload, checks both previews and marks your note as done.

New here? Read the **[guide](docs/GUIDE.md)**: every feature explained, area by area. The same guide opens inside the app on first start and any time from the **?** button.

It works with any web stack the dev-server manager can detect (Vite, Next.js, Electron, Tauri, Flutter web, Expo, static HTML and more). It ships with a built-in [MCP](https://modelcontextprotocol.io) server, so the agent can look at the previews, click through them and draw on a shared whiteboard.

<table>
  <tr>
    <td width="50%"><img src="docs/images/markers.webp" alt="Markers drawn on the desktop and phone previews"></td>
    <td width="50%"><img src="docs/images/agent-done.webp" alt="The agent fixed both markers and the queue shows all done"></td>
  </tr>
  <tr>
    <td><b>Mark it.</b> Draw <code>[D1]</code> on desktop or <code>[M1]</code> on the phone, add a comment and send everything to the chat in one click.</td>
    <td><b>The agent fixes it.</b> It gets the crops and full screenshots, edits the code, checks both previews and resolves the markers.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/preview-chat.webp" alt="Chat next to a large live phone preview"></td>
    <td width="50%"><img src="docs/images/whiteboard.webp" alt="The agent drew a flow diagram and a sticky note on the whiteboard"></td>
  </tr>
  <tr>
    <td><b>Desktop and phone, live.</b> Device presets for phones, tablets and foldables, or mirror a real Android phone over <code>adb</code>. No Android Studio needed.</td>
    <td><b>Think on a whiteboard.</b> Notes, shapes, flowcharts, images and videos. The agent can draw diagrams there too.</td>
  </tr>
</table>

## Features

- **Any coding agent in the chat column.** On first start you pick what runs on the left: a built-in chat UI, a terminal coding-agent CLI, a plain shell or your own command. It runs in the project folder (on the server for remote projects), and you can switch at any time while sessions keep running.
- **Side-by-side previews** for desktop and phone, in 16:9 or 21:9, with zoom, rotation, safe areas, dark mode and detachable windows.
- **Visual markers** on both previews, sent to the agent as crops plus full screenshots, with a queue that tracks what is open and what is done.
- **Dev-server manager** that detects your framework, picks a free port, follows port changes and shows crash hints.
- **Version switcher** to compare project versions and pages side by side.
- **Project whiteboard** with Markdown notes, frames, Mermaid flowcharts, arrows, images, videos and link cards.
- **MCP server with 22 tools** for screenshots, DOM inspection, clicks and typing, hot-reload waits, live errors and whiteboard drawing.
- **Settings and hotkeys** with search, live key capture and conflict detection.
- **English and German UI.** English is the default; switch in Settings.

## Download

**Windows (x64):** download `Visual-Workbench-Setup-<version>.exe` from the [latest release](https://github.com/bepaal78-jpg/visual-workbench/releases/latest) and run it. It installs for your user only, so you don't need admin rights. It adds Start menu and desktop shortcuts, and you can remove it under *Apps* in Windows Settings. The build isn't code-signed yet, so Windows SmartScreen may ask once: choose *More info*, then *Run anyway*. Prefer no installer? Unzip `Visual-Workbench-<version>-win-x64.zip` and run `Visual Workbench.exe`.

The app updates itself: it checks the latest GitHub release (and, if you connected SSH servers, `~/.t3-workbench/releases/` on them) and shows an update button in the top bar once a newer version is downloaded. A click restarts into the new version; if it fails to start twice, the previous one runs again.

On Linux and macOS, run it from source (below).

## Run from source

You need **Node.js 20 or newer** (22 recommended).

```bash
git clone https://github.com/bepaal78-jpg/visual-workbench.git
cd visual-workbench
npm install
npm run build
npm start
```

Open a project folder, start its dev server from the top bar, and the previews load on their own.

## Use it with your agent

The Workbench registers its MCP server in the built-in chat automatically. Any other MCP client can use it too, as long as the Workbench app is running. Add this to the client's MCP config:

```json
{
  "mcpServers": {
    "workbench": {
      "command": "node",
      "args": ["/path/to/visual-workbench/packages/mcp-server/dist/workbench-mcp.mjs"]
    }
  }
}
```

Then ask things like *"look at the phone preview and fix whatever overflows"* or *"work through my markers"*. The main tools:

| Tool | What it does |
| --- | --- |
| `workbench_get_state` | Open project, dev-server status, preview URLs |
| `workbench_capture_desktop` / `_mobile` | Screenshot of a preview |
| `workbench_inspect_desktop` / `_mobile` | DOM or UI tree of a preview |
| `workbench_interact_desktop` / `_mobile` | Click, type, scroll, navigate |
| `workbench_get_annotations` | The user's markers with crops and comments |
| `workbench_update_annotation_status` | Mark a marker as done |
| `workbench_wait_for_reload` | Wait for hot reload, then capture |
| `workbench_get_errors` | Console and dev-server errors |
| `workbench_ensure_dev` | Start or reuse the project's dev server |
| `workbench_list_versions` / `_show_version` / `_diff_versions` | Compare project versions |
| `workbench_whiteboard_*` | Read and draw on the whiteboard (diagrams, notes, tables) |

## Development

```bash
npm run dev         # renderer with hot reload + Electron
npm run build
npm run typecheck
npm test
```

Shipping an update: `npm run release -- --no-bump --github` builds the small update package (`workbench-<version>.tar.gz` + `latest.json`) and attaches it to the GitHub release `v<version>`. Without `--no-servers` it is also uploaded to your SSH servers.

| Package | Description |
| --- | --- |
| [`packages/core`](packages/core) | Shared types, device presets, hotkeys, whiteboard engine, i18n, RPC contracts |
| [`packages/adapters`](packages/adapters) | Framework detection and the async dev-server manager |
| [`packages/mobile-bridge`](packages/mobile-bridge) | Device simulator profiles and ADB client |
| [`packages/mcp-server`](packages/mcp-server) | The MCP server for AI agents |
| [`apps/desktop`](apps/desktop) | Electron app, preload bridge and React UI |

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) to get started. Please report security problems privately as described in [SECURITY.md](SECURITY.md).

## Privacy

The Workbench runs locally. It sends no telemetry, crash dumps stay on your machine, and screenshots go only to the chat you send them to.

## License

[MIT](LICENSE). Third-party attributions are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
