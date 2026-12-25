# Visual Workbench Guide

A tour of everything the Workbench can do, one area at a time. The same guide is built into the app: click the **?** button in the top bar, or open the command palette (`Ctrl+K`) and choose *Open guide*. It also opens by itself the first time you start the app.

<p align="center">
  <img src="images/hero-21x9.webp" alt="Agent chat, desktop preview and phone preview side by side" width="100%">
</p>

## Contents

1. [The layout](#1-the-layout)
2. [Open a project](#2-open-a-project)
3. [The chat column](#3-the-chat-column)
4. [Desktop preview](#4-desktop-preview)
5. [Phone preview](#5-phone-preview)
6. [Markers: point at what to fix](#6-markers-point-at-what-to-fix)
7. [The bottom bar](#7-the-bottom-bar)
8. [Versions](#8-versions)
9. [Whiteboard](#9-whiteboard)
10. [Projects on a server](#10-projects-on-a-server)
11. [Put it on a real phone](#11-put-it-on-a-real-phone)
12. [Let your agent see and act (MCP)](#12-let-your-agent-see-and-act-mcp)
13. [Keyboard shortcuts and the command palette](#13-keyboard-shortcuts-and-the-command-palette)
14. [Settings](#14-settings)
15. [Troubleshooting](#15-troubleshooting)

---

## 1. The layout

The window has four areas:

| Area | What it is |
| --- | --- |
| **Top bar** | Project switcher, dev-server start/stop/reload, page tabs (*Workbench* / *Whiteboard*), window options, guide (**?**) and settings |
| **Chat column** (left) | Your coding agent: a chat app, a CLI agent, a shell or your own command |
| **Previews** (center/right) | The live desktop preview and the live phone preview |
| **Bottom bar** | Comments & queue, dev-server logs, AI steps, quick settings (`Ctrl+J` toggles it) |

On wide screens (21:9) all three columns sit side by side. On 16:9 the previews share space; choose the arrangement under *Settings → Layout & behavior*. Every panel can be hidden with its eye button or moved into its own window with **Detach window** (and brought back from the same menu).

## 2. Open a project

Click the project name in the top bar to open the **project switcher**:

- **Add project**: pick any folder on this computer.
- **Create new project**: starts a fresh folder from a template (static HTML, Vite + React or empty).
- **Project on a server**: browse a folder on an SSH server (see [Projects on a server](#10-projects-on-a-server)).
- **All projects**: everything you opened before, searchable. Pinned entries belong to the chat that is open.

When a project opens, the Workbench detects its framework (Vite, Next.js, Electron, Tauri, Flutter web, Expo, static HTML and more), picks a free port and offers to start the dev server. Press **Start dev server** (play button) in the top bar; the previews load on their own once it is up. If a project contains several apps, a target picker appears next to the project name.

For full control, put a `.workbench.json` in the project folder with your own dev command, working folder or URLs. The same fields are in *Settings → Project & dev server*.

## 3. The chat column

On first start you pick what runs in the chat column:

- **T3 Code**: a chat app for several AI agents, embedded in the column.
- **Terminal agents**: Claude Code, Codex, Antigravity, Gemini CLI, OpenCode, Aider, Cursor Agent and Copilot CLI. The chooser shows which ones are installed; missing ones show their install command.
- **Terminal**: a plain shell in the project folder.
- **Custom command**: any other tool, started by its command in the project folder.

Switch at any time with the tool chip at the top of the column. Sessions keep running in the background while you switch, so you can come back to them. For server projects, the location chip lets you choose whether the tool runs **locally** or **on the server** next to the files.

## 4. Desktop preview

The desktop preview shows the running app at full size:

- **Back** and **Reload** buttons, plus `Ctrl+Shift+R` to reload both previews.
- **Zoom**: *Fit*, 50 %, 75 % or 100 %.
- **Screen format**: 16:9 or 21:9 viewport.
- **Native / Web** (Electron and Tauri projects): *Native* embeds the real app window 1:1, *Web* shows only the renderer in the browser view. *Open as own window* releases the native app.
- If the project serves several pages or ports, a picker lets you switch between them.
- `Ctrl+Shift+D` toggles a dark/light preview.

## 5. Phone preview

The phone preview runs the same app in a device frame:

- **Device presets** for phones, tablets and foldables, plus your own presets.
- **View** menu: dark-mode preview, **safe area & notch**, a **virtual keyboard**, and **link route with desktop** (both previews follow the same page).
- Portrait or landscape under *Settings → Preview & devices*.
- **Real Android phone over USB (ADB)**: pick it under *USB / ADB* in the device list. Its screen is mirrored, and Back / Home / Recent apps buttons appear. Android Studio is not needed.

## 6. Markers: point at what to fix

<p align="center">
  <img src="images/markers.webp" alt="Markers on the desktop and phone previews" width="80%">
</p>

1. Press **M** (or the crosshair button) to start marking.
2. Drag a box around what looks wrong, on either preview. Desktop markers are numbered **[D1], [D2] …**, phone markers **[M1], [M2] …**.
3. Type a short comment for each box. Markers can be linked, for example *"[D4] linked to [D2]"* means "make D4 look like D2".
4. Press **Ctrl+Enter** to send all open markers to the chat. The agent gets a cropped screenshot of every box plus full screenshots of both previews.
5. The agent fixes the code, waits for the hot reload, checks both previews and marks each marker as done. Markers the AI adds itself are numbered **[AI-1] …**.

`Esc` stops marking. Open and finished markers are listed in the bottom bar under **Comments & queue**.

## 7. The bottom bar

`Ctrl+J` opens and closes it. Tabs:

- **Comments & queue**: every marker with its comment and crop, split into open and done. Clear finished ones in one click.
- **Dev server & hot reload**: the live log of the dev server, the port it really uses, crash hints, and a badge showing whether the framework hot-reloads (*HMR active*) or reloads the page (*Auto-reload*).
- **AI steps**: what the agent did in the previews (screenshots, clicks, reloads), step by step.
- **Settings**: the most-used switches without opening the full settings.

## 8. Versions

The **version switcher** (on the desktop preview) lists other versions of the open project: sibling folders such as `acme`, `acme-2.0` or `acme-website-new`, built output folders and its other HTML pages. They open without stopping the live dev server:

- Open a version to see it in the preview, or compare it **side by side** with the live version.
- **Rename** a version, or **Set as live** to make it the current project with its own dev server.
- **Back to live** returns to the current project.

The agent can do the same with `workbench_list_versions`, `workbench_show_version` and `workbench_diff_versions`.

## 9. Whiteboard

<p align="center">
  <img src="images/whiteboard.webp" alt="A flowchart and sticky note on the whiteboard" width="80%">
</p>

Switch to the **Whiteboard** tab in the top bar. Each project has its own board with:

- Markdown notes, shapes, frames and arrows
- Mermaid flowcharts and tables
- Images, videos and link cards
- Pen drawing

The agent can draw here too: plans, diagrams and wireframes appear live, and a dot on the tab tells you the AI added something new. There is a shared board for ideas and a separate *AI* board where the agent keeps a clean log of its steps.

## 10. Projects on a server

Your code can live on an SSH server while the previews run on your computer.

1. Add the server under *Settings → Servers*: name, host, user, port and optionally a key file. **Test** checks the connection.
2. In the project switcher choose **Project on a server** and browse to the project folder.
3. The Workbench keeps a **live mirror** of that folder on your computer: changes the agent makes on the server show up in the previews right away.

Very large folders (for example a whole workspace with many repositories) are refused; the Workbench then asks you to pick the project folder inside it. If a server folder no longer exists, the project is removed from the list instead of opening empty.

## 11. Put it on a real phone

The **Load onto real phone** button (on the phone preview) puts the project on a real **Android** phone:

- **Pair by QR code** over Wi-Fi (Android 11 or newer, wireless debugging on). Paired phones reconnect by themselves next time. USB works too.
- **Live preview in the phone's browser**: the phone opens your dev server through the ADB connection, with hot reload.
- **Build app & load onto my phone**: builds the Android app (Tauri 2, Flutter or Gradle) on this PC, waits until the phone is connected and installs and starts it. Server projects build in their local copy, so the server does no build work. Projects with their own build script (a package.json script like `build:apk`, or `build-apk.sh`) run that script where the project lives, on the server at low priority for server projects. **No rebuild** installs the newest existing APK instead. Agents can do the same with `workbench_install_on_phone`.

**Build tools.** Building needs Java, the Android SDK and, depending on the project, the NDK, Rust, Node.js or Flutter. On Windows the Workbench installs what is missing with one click (**Install everything**, offered on the first start, in this panel and under *Settings → Preview & devices*). Tools that are already on the PC are used as they are; the rest goes into `%LOCALAPPDATA%\VWB` without admin rights, and deleting that folder removes it again. Tauri apps may ask once to switch on Windows' developer mode.

If the Android build needs something special, add an `android` block to `.workbench.json`: `env` sets variables and `prepare` runs commands before a Tauri build.

```json
{ "android": { "env": { "MY_FLAVOR": "dev" }, "prepare": ["node scripts/fetch-models.mjs"] } }
```

iPhones cannot be connected this way: Apple allows no such access from Windows or Linux. For iPhone layouts use the iPhone presets in the phone preview (sizes, safe area, notch / Dynamic Island, keyboard).

## 12. Let your agent see and act (MCP)

The Workbench ships an MCP server with 22 tools. It is registered in the built-in chat automatically; any other MCP client can use it while the app is running:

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

Then ask things like *"look at the phone preview and fix whatever overflows"* or *"work through my markers"*.

| Tool | What it does |
| --- | --- |
| `workbench_get_state` | Open project, dev-server status, preview URLs |
| `workbench_capture_desktop` / `_mobile` | Screenshot of a preview |
| `workbench_inspect_desktop` / `_mobile` | DOM or UI tree of a preview |
| `workbench_interact_desktop` / `_mobile` | Click, type, scroll, navigate |
| `workbench_get_annotations` | Your markers with crops and comments |
| `workbench_update_annotation_status` | Mark a marker as done |
| `workbench_wait_for_reload` | Wait for hot reload, then capture |
| `workbench_get_errors` | Console and dev-server errors |
| `workbench_ensure_dev` | Start or reuse the project's dev server |
| `workbench_list_versions` / `_show_version` / `_diff_versions` | Compare project versions |
| `workbench_whiteboard_*` | Read and draw on the whiteboard |

## 13. Keyboard shortcuts and the command palette

| Keys | Action |
| --- | --- |
| `M` | Marking on / off |
| `Esc` | Stop marking |
| `Ctrl+Enter` | Send markers to the chat |
| `Ctrl+1` / `Ctrl+2` / `Ctrl+3` | Focus chat / desktop preview / phone preview |
| `Ctrl+J` | Open / close the bottom bar |
| `Ctrl+Shift+R` | Reload previews |
| `Ctrl+Shift+D` | Dark / light preview |
| `Ctrl+K` | Command palette |
| `Ctrl+,` | Settings |
| `?` | Keyboard shortcuts |

On macOS, `Ctrl` is `Cmd`. Every shortcut can be changed under *Settings → Keyboard shortcuts*: click a shortcut, press the new keys, and conflicts are shown right away.

The **command palette** (`Ctrl+K`) finds projects and actions by name, including this guide.

## 14. Settings

Open with the gear button or `Ctrl+,`. Search with `/` or `Ctrl+F`; matching rows are filtered as you type.

- **Layout & behavior**: language (English / German), 16:9 or 21:9 layout, where the phone preview sits, whether the project follows the open chat.
- **Preview & devices**: phone mode (simulator or real device), orientation, presets, dark mode.
- **Keyboard shortcuts**: every shortcut, with live key capture.
- **Project & dev server**: dev command, working folder and URLs for the open project.
- **Servers**: SSH servers for remote projects.
- **Chat & updates**: chat integration, profile sync between your devices, and app updates.

## 15. Troubleshooting

- **The preview stays empty**: check the *Dev server & hot reload* tab. The log shows why the server did not start and which port it really uses.
- **"Path too long for Windows"**: move the project to a shorter folder path (max. 247 characters).
- **A server project shows an error**: test the server under *Settings → Servers*. If the folder was deleted on the server, the project disappears from the list.
- **Windows SmartScreen warning**: the build is not code-signed yet. Choose *More info*, then *Run anyway*.

The Workbench runs locally and sends no telemetry. Screenshots go only to the chat you send them to.
