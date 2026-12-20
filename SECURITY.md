# Security policy

## Reporting a vulnerability

Please do not open a public issue for security problems.

Report them privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Include the steps to reproduce, the affected version (shown in Settings > App & Updates) and your operating system.

You will get a first answer within a few days. Once a fix is released, the report is credited unless you ask otherwise.

## Supported versions

Only the latest release gets security fixes.

## Scope

Visual Workbench runs locally. Areas of particular interest:

- the local RPC server used by the MCP server (`127.0.0.1` only)
- preview webviews and how they load project URLs
- the SSH remote-project mirror
- the self-updater and how it verifies downloads

## Trust model

- **Projects run their own commands.** Opening a folder starts its dev server: the command from
  `.workbench.json`, or the detected `npm run dev`-style script. Only open folders you trust, the same
  as running `npm run dev` yourself. Turn off *Start dev server on open* in Settings to start it by
  hand.
- **The local RPC server** listens on `127.0.0.1` and requires the token in `~/.t3-workbench/rpc-token`.
  On an SSH server, the MCP tunnel uses that server's own token file, which only your server user can read.
