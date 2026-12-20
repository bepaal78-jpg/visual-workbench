# Publishing and discoverability

This file explains how the repository goes public and how people find it. Nothing here costs money.

## 1. Before the switch

- [x] README with a hero image, a screenshot grid, quick start and agent setup
- [x] LICENSE (MIT), THIRD_PARTY_NOTICES, CONTRIBUTING, SECURITY, CODE_OF_CONDUCT
- [x] Issue forms (bug, feature), PR template, CI workflow
- [x] `package.json` description, keywords, repository, homepage
- [x] No secrets, private hosts or personal paths in the current tree
- [x] English UI by default (German stays available in Settings)
- [ ] Old history has been scanned and is replaced by one clean commit (see step 2)

## 2. The switch: `scripts/publish-repo.sh --yes`

The script:

1. Makes a full mirror backup of the old history in `~/visual-workbench-backups/`.
2. Creates one fresh commit with the current tree. This keeps old commits, which may contain test data or old config, out of the public repo.
3. Replaces `master` on GitHub, removes the old branch and old tags, and tags the current version.
4. Sets the description and 20 topics, turns on Discussions, makes the repo public, and turns on private vulnerability reporting, Dependabot alerts and secret scanning with push protection.

One step has no API: **Settings > General > Social preview**: upload `docs/images/social-preview.png` (1280x640). Link previews on X, Discord, Reddit and Slack use this image.

## 3. How GitHub search and Google find the repo

- **Repository name, description and topics** count most in GitHub search. Topics also put the repo on topic pages such as [github.com/topics/mcp-server](https://github.com/topics/mcp-server). The script sets 20 topics, which is the maximum.
- **README text.** Google indexes the README. The first paragraph says what the tool does in plain words, with the terms people search for: *AI coding agent*, *live preview*, *phone preview*, *MCP server*, *Vite*.
- **Images with alt text.** They show up in image search and make the repo page easier to understand at a glance.
- **Releases.** A tagged GitHub Release with a Windows download appears in search results and in the sidebar. People star tools they can try in one click.
- **Activity.** Recent commits, answered issues and releases rank higher and look alive to visitors.

## 4. Where to post it (free)

Lists (open a pull request that adds one line):

- [punkpeye/awesome-mcp-servers](https://github.com/punkpeye/awesome-mcp-servers), under developer tools
- [wong2/awesome-mcp-servers](https://github.com/wong2/awesome-mcp-servers)
- [sindresorhus/awesome-electron](https://github.com/sindresorhus/awesome-electron), under apps
- MCP directories: [mcp.so](https://mcp.so), [glama.ai/mcp/servers](https://glama.ai/mcp/servers), [smithery.ai](https://smithery.ai), [pulsemcp.com](https://www.pulsemcp.com/servers)

Communities (one post each, with the 21:9 image or a short screen recording):

- Reddit: r/webdev, r/SideProject, r/opensource and the subreddits of the agent tools you use
- Hacker News: "Show HN: Visual Workbench – mark UI bugs on desktop and phone, your AI agent fixes them"
- X / Bluesky: post the video with #buildinpublic and #mcp
- Discord servers of MCP and AI-coding communities, in their channels for community projects
- dev.to or Hashnode: a short article, "How I review AI-written UI on desktop and phone at once"

A 20 to 30 second video does better than screenshots: draw a marker, send it, the agent fixes it, both previews update.

## 5. After launch

- Answer issues within a day or two in the first weeks.
- Label a few small issues `good first issue`.
- Publish a release for every visible improvement, with a GIF in the notes.
- Pin a Discussion "Show what you built" so users post their own screenshots.
