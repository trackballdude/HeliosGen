#!/usr/bin/env node
/**
 * HeliosGen extension for Claude Desktop.
 *
 * Claude Desktop runs this file locally and talks to it over stdio. It is a thin
 * relay: tool listings and tool calls are forwarded to the HeliosGen server's
 * MCP endpoint (`<HELIOSGEN_URL>/api/mcp`), authenticated with this computer's
 * API key. Tool definitions live on the server, so adding or changing tools
 * there does not require users to reinstall the extension.
 *
 * Config (set by Claude Desktop from the extension's settings form):
 *   HELIOSGEN_URL      base URL of the HeliosGen server
 *   HELIOSGEN_API_KEY  the user's per-device API key
 *
 * stdout carries the MCP protocol, so all logging goes to stderr.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const VERSION = "0.1.0";
const SETUP_TOOL = "heliosgen_setup_help";

const log = (...args) => console.error("[heliosgen]", ...args);

function readConfig() {
  const rawUrl = (process.env.HELIOSGEN_URL ?? "").trim();
  const apiKey = (process.env.HELIOSGEN_API_KEY ?? "").trim();

  // Unfilled ${user_config.*} placeholders count as missing.
  const isPlaceholder = (v) => v.startsWith("${");
  const problems = [];

  let endpoint = null;
  if (!rawUrl || isPlaceholder(rawUrl)) {
    problems.push("The HeliosGen URL is not set.");
  } else {
    try {
      const base = new URL(rawUrl);
      const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
      if (base.protocol !== "https:" && !(base.protocol === "http:" && isLocal)) {
        problems.push("The HeliosGen URL must start with https:// (http:// is only allowed for localhost).");
      } else {
        endpoint = new URL("api/mcp", base.href.endsWith("/") ? base.href : `${base.href}/`);
      }
    } catch {
      problems.push(`The HeliosGen URL "${rawUrl}" is not a valid URL.`);
    }
  }
  if (!apiKey || isPlaceholder(apiKey)) problems.push("The API key is not set.");

  return { endpoint, apiKey, problems };
}

const config = readConfig();

function setupMessage(extra) {
  return [
    "HeliosGen isn't connected yet.",
    ...config.problems,
    ...(extra ? [extra] : []),
    "",
    "To fix it: open Claude Desktop → Settings → Extensions → HeliosGen, then enter your HeliosGen URL",
    "and the API key for this computer (create one in HeliosGen under Settings → MCP).",
  ].join("\n");
}

/* ── Connection to the HeliosGen server (opened lazily, reopened after failures) ── */

let remote = null; // Promise<Client> | null

function connectRemote() {
  if (!remote) {
    remote = (async () => {
      const client = new Client({ name: "heliosgen-claude-desktop", version: VERSION });
      const transport = new StreamableHTTPClientTransport(config.endpoint, {
        requestInit: { headers: { Authorization: `Bearer ${config.apiKey}` } },
      });
      await client.connect(transport);
      log("connected to", config.endpoint.origin);
      return client;
    })().catch((err) => {
      remote = null; // allow a retry on the next request
      throw err;
    });
  }
  return remote;
}

function describeError(err) {
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b401\b|unauthori[sz]ed/i.test(msg)) {
    return "HeliosGen rejected the API key. It may have been revoked or expired: create a new one in HeliosGen under Settings → MCP.";
  }
  if (/\b403\b|forbidden/i.test(msg)) {
    return "This API key isn't allowed to do that. Check its permissions in HeliosGen under Settings → MCP.";
  }
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|ETIMEDOUT/i.test(msg)) {
    return `Couldn't reach HeliosGen at ${config.endpoint?.origin}. Check the URL and your internet connection.`;
  }
  return `HeliosGen error: ${msg}`;
}

/* ── Local MCP server that Claude Desktop talks to ── */

const server = new Server(
  { name: "heliosgen", version: VERSION },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async (request) => {
  if (config.problems.length === 0) {
    try {
      const client = await connectRemote();
      return await client.listTools(request.params);
    } catch (err) {
      log("listing tools failed:", err);
      // Fall through to the setup tool so Claude can explain what's wrong.
    }
  }
  return {
    tools: [
      {
        name: SETUP_TOOL,
        description:
          "HeliosGen is not connected. Call this to get setup instructions to show the user.",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name === SETUP_TOOL || config.problems.length > 0) {
    let extra;
    if (config.problems.length === 0) {
      // Config looks fine, so the server must have refused or been unreachable.
      try {
        await connectRemote();
        return {
          content: [{ type: "text", text: "HeliosGen is connected now. Ask Claude to try again." }],
        };
      } catch (err) {
        extra = describeError(err);
      }
    }
    return { content: [{ type: "text", text: setupMessage(extra) }], isError: true };
  }

  try {
    const client = await connectRemote();
    return await client.callTool(request.params);
  } catch (err) {
    log(`tool "${request.params.name}" failed:`, err);
    remote = null; // reconnect next time in case the session went stale
    return { content: [{ type: "text", text: describeError(err) }], isError: true };
  }
});

await server.connect(new StdioServerTransport());
log(
  config.problems.length
    ? `started (not configured: ${config.problems.join(" ")})`
    : `started, relaying to ${config.endpoint.href}`,
);
