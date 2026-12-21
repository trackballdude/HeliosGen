# HeliosGen extension for Claude Desktop

A Claude Desktop extension (`.mcpb`) that lets Claude use HeliosGen. Users download it from
**Settings → MCP** in HeliosGen, double-click it, and enter their HeliosGen URL and the API key for
that computer.

## How it works

Claude Desktop runs `server/index.js` locally and talks to it over stdio. The extension is a thin
relay: it forwards tool listings and tool calls to the HeliosGen server's MCP endpoint at
`<HELIOSGEN_URL>/api/mcp`, sending `Authorization: Bearer <API key>`. Tools are defined on the
server, so adding or changing them doesn't require users to reinstall the extension.

If the extension isn't configured, or the server rejects the key or can't be reached, it exposes a
single `heliosgen_setup_help` tool so Claude can tell the user what to fix.

The URL must use `https://`; plain `http://` is accepted only for `localhost`.

## Development

This folder is a standalone package, separate from the Next.js app.

```sh
cd mcp-extension
pnpm install --ignore-workspace
pnpm validate          # check manifest.json
pnpm pack              # build ../public/downloads/heliosgen.mcpb
```

`pnpm pack` stages a clean copy with only the runtime dependencies (installed with npm, so the
bundle has a flat `node_modules` with no symlinks) and packs it with
[`mcpb`](https://github.com/modelcontextprotocol/mcpb). Once the file exists in `public/downloads/`,
the Download button in Settings → MCP replaces "Coming soon". The built file is git-ignored.

To try it locally without Claude Desktop:

```sh
HELIOSGEN_URL=http://localhost:3000 HELIOSGEN_API_KEY=... pnpm start
```

## Not built yet

- The server side: `/api/mcp`, the `api_keys` table, and key creation in Settings → MCP.
- The browser "connect" flow that would create the key automatically instead of pasting it.
- Signing the bundle (`mcpb sign`), so Claude Desktop doesn't show it as unsigned.
