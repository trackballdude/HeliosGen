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
 *   argv[2..]          optional extra folders uploads may come from
 *
 * One tool runs here instead of on the server: upload_file, which reads a media
 * file from this computer and uploads it to the user's HeliosGen account. It
 * only reads images and videos (checked by content), and only from folders the
 * session was given (MCP roots), Desktop, Downloads and Movies/Videos in the
 * home folder, or extra folders set in the extension's settings. Hidden folders
 * are never read.
 *
 * stdout carries the MCP protocol, so all logging goes to stderr.
 */
import { constants as fsc } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const VERSION = "0.2.0";
const SETUP_TOOL = "heliosgen_setup_help";
const UPLOAD_TOOL = "upload_file";
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // the editor's limit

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

/* ── Uploading files from this computer ── */

// Extra folders from the extension's settings (arrives as arguments; unset placeholders are skipped).
const EXTRA_FOLDERS = process.argv.slice(2).filter((a) => a && !a.startsWith("${"));

// Where files to upload usually are: saved downloads and chat attachments, and video folders.
// Pictures and Documents are left out on purpose (personal photos, scans); add them as extra
// folders if wanted. Includes OneDrive's copies of these folders on Windows.
const MEDIA_FOLDER_NAMES = ["Desktop", "Downloads", "Movies", "Videos"];
function defaultFolders() {
  const home = os.homedir();
  const bases = [home, path.join(home, "OneDrive")];
  return bases.flatMap((b) => MEDIA_FOLDER_NAMES.map((n) => path.join(b, n)));
}

async function rootFolders() {
  // Folders the client says this session may use (MCP roots), when it supports them.
  if (!server.getClientCapabilities()?.roots) return [];
  try {
    const { roots } = await server.listRoots();
    return roots.filter((r) => r.uri.startsWith("file://")).map((r) => fileURLToPath(r.uri));
  } catch (err) {
    log("listing roots failed:", err);
    return [];
  }
}

async function allowedFolders() {
  const out = [];
  for (const dir of [...(await rootFolders()), ...EXTRA_FOLDERS, ...defaultFolders()]) {
    try {
      const real = await fs.realpath(dir);
      if ((await fs.stat(real)).isDirectory() && !out.includes(real)) out.push(real);
    } catch { /* missing folder: skip */ }
  }
  return out;
}

/** True when `file` is inside `dir` and no folder on the way is hidden. */
function isInside(file, dir) {
  const rel = path.relative(dir, file);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return !rel.split(path.sep).some((part) => part.startsWith("."));
}

function sniffMedia(buf) {
  const at = (i, bytes) => bytes.every((b, j) => buf[i + j] === b);
  const ascii = (i, str) => at(i, [...str].map((c) => c.charCodeAt(0)));
  if (buf.length < 12) return null;
  if (at(0, [0xff, 0xd8, 0xff])) return { kind: "image", mimeType: "image/jpeg" };
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: "image", mimeType: "image/png" };
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return { kind: "image", mimeType: "image/gif" };
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return { kind: "image", mimeType: "image/webp" };
  if (at(0, [0x1a, 0x45, 0xdf, 0xa3])) return { kind: "video", mimeType: "video/webm" };
  if (ascii(4, "ftyp")) {
    const brand = String.fromCharCode(...buf.subarray(8, 12));
    if (/^(avif|avis)$/.test(brand)) return { kind: "image", mimeType: "image/avif" };
    if (/^(heic|heix|mif1|msf1)$/.test(brand)) return { kind: "image", mimeType: "image/heic" };
    if (brand === "qt  ") return { kind: "video", mimeType: "video/quicktime" };
    return { kind: "video", mimeType: "video/mp4" };
  }
  return null;
}

/** Files named `name` (any letter case) in the allowed folders, a few levels deep. */
async function findByName(name, folders) {
  const want = name.toLowerCase();
  const found = [];
  let visited = 0;
  for (const root of folders) {
    const queue = [{ dir: root, depth: 0 }];
    while (queue.length && visited < 50_000 && found.length < 20) {
      const { dir, depth } = queue.shift();
      let entries;
      try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        visited++;
        if (e.name.startsWith(".") || e.name === "node_modules") continue;
        const full = path.join(dir, e.name);
        if (e.isFile() && e.name.toLowerCase() === want) found.push(full);
        else if (e.isDirectory() && depth < 4) queue.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return [...new Set(found)];
}

class UploadError extends Error {}

async function resolveFile(args, folders) {
  const where = folders.length
    ? `Allowed locations on this computer:\n${folders.map((f) => `  ${f}`).join("\n")}`
    : "No folders are available to upload from.";
  const raw = typeof args.path === "string" && args.path.trim() ? args.path.trim()
    : typeof args.name === "string" && args.name.trim() ? args.name.trim() : "";
  if (!raw) throw new UploadError('Give "path" (full path of the file) or "name" (its file name).');

  const expanded = raw.startsWith("~") ? path.join(os.homedir(), raw.slice(1)) : raw;
  let candidates;
  if (path.isAbsolute(expanded)) candidates = [expanded];
  else if (expanded.includes("/") || expanded.includes("\\")) candidates = folders.map((f) => path.join(f, expanded));
  else candidates = await findByName(expanded, folders);

  const ok = [];
  for (const c of candidates) {
    try {
      const real = await fs.realpath(c);
      await fs.access(real, fsc.R_OK);
      if ((await fs.stat(real)).isFile() && folders.some((f) => isInside(real, f)) && !ok.includes(real)) ok.push(real);
    } catch { /* not there or not readable */ }
  }
  if (ok.length === 0) {
    throw new UploadError(`Couldn't find "${raw}" in the folders HeliosGen may upload from (hidden folders are skipped).\n${where}\n` +
      "Ask the user where the file is, or to move it into one of these folders. Folders elsewhere can be added under " +
      "Claude Desktop → Settings → Extensions → HeliosGen → Extra folders.");
  }
  if (ok.length > 1) {
    throw new UploadError(`Found ${ok.length} files called "${raw}". Ask the user which one, then call upload_file with its full path:\n` +
      ok.slice(0, 10).map((f) => `  ${f}`).join("\n"));
  }
  return ok[0];
}

async function uploadFile(args) {
  const folders = await allowedFolders();
  const file = await resolveFile(args, folders);

  const stat = await fs.stat(file);
  if (stat.size === 0) throw new UploadError(`${file} is empty.`);
  if (stat.size > MAX_UPLOAD_BYTES) throw new UploadError(`${path.basename(file)} is ${(stat.size / 1048576).toFixed(0)} MB; the limit is 100 MB.`);

  const fh = await fs.open(file, "r");
  const head = Buffer.alloc(64);
  try { await fh.read(head, 0, 64, 0); } finally { await fh.close(); }
  const media = sniffMedia(head);
  if (!media) throw new UploadError(`${path.basename(file)} isn't an image or video file. Only images and videos can be uploaded.`);

  const body = await fs.readFile(file);
  const res = await fetch(new URL("upload", `${config.endpoint.href}/`), {
    method: "POST",
    headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": media.mimeType },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} ${json.error ?? res.statusText}`);
  return { ...json, file, name: path.basename(file) };
}

const UPLOAD_TOOL_DEF = {
  name: UPLOAD_TOOL,
  title: "Upload a file",
  description:
    "Upload an image or video from this computer to the user's HeliosGen files. Give \"path\" (full path) or just " +
    "\"name\" (the file name, e.g. of a file the user attached to the chat): it's looked up in the folders this " +
    "session was given, Desktop, Downloads, Movies/Videos and any extra folders set in the extension's settings. " +
    "Only images and videos, up to 100 MB. Returns a URL; put it in an Image or Video node with edit_workflow's " +
    "set_media. Files attached to the chat can only be uploaded if they're saved on this computer.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Full path of the file" },
      name: { type: "string", description: "File name to look for, if the path isn't known" },
    },
    additionalProperties: false,
  },
  annotations: { title: "Upload a file", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

/* ── Local MCP server that Claude Desktop talks to ── */

const server = new Server(
  { name: "heliosgen", version: VERSION },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async (request) => {
  if (config.problems.length === 0) {
    try {
      const client = await connectRemote();
      const listed = await client.listTools(request.params);
      // Uploading needs a key that may edit; offer it only then.
      if (listed.tools.some((t) => t.name === "edit_workflow")) listed.tools.push(UPLOAD_TOOL_DEF);
      return listed;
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

  if (request.params.name === UPLOAD_TOOL) {
    try {
      const out = await uploadFile(request.params.arguments ?? {});
      log(`uploaded ${out.file} -> ${out.url}`);
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ ...out, next: "Put it in a node with edit_workflow: {\"op\":\"set_media\",\"node\":…,\"url\":…}" }, null, 2),
        }],
        structuredContent: out,
      };
    } catch (err) {
      if (!(err instanceof UploadError)) log("upload failed:", err);
      return { content: [{ type: "text", text: err instanceof UploadError ? err.message : describeError(err) }], isError: true };
    }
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
