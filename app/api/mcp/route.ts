/**
 * HeliosGen MCP endpoint (Streamable HTTP transport, stateless, JSON responses).
 *
 * The Claude Desktop extension (mcp-extension/) forwards Claude's tool calls here.
 *
 * Auth: `Authorization: Bearer hg_live_…` — an MCP API key from Settings → MCP.
 * Keys work ONLY here. After the key is verified, a short-lived Supabase token
 * for its owner is made server-side, and the tools query as that user, so
 * row-level security applies. The token is never returned to the caller.
 * A key's scopes decide which tools it can list and call.
 */
import { NextRequest, NextResponse } from "next/server";
import { GUEST_MODE } from "@/lib/guestMode";
import { API_KEY_PREFIX, mintUserToken, userClient, verifyApiKey } from "@/lib/mcp/auth";
import { ToolError, toolsForScopes } from "@/lib/mcp/tools";

export const runtime = "nodejs";
export const maxDuration = 30;

const SERVER_INFO = { name: "heliosgen", title: "HeliosGen", version: "0.1.0" };
// Newest first; the client's requested version is used when we support it.
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS =
  "HeliosGen is a node-based image and video generation app. Workflows are graphs of nodes " +
  "(text prompts, reference images and videos, image and video generators) joined by connections. " +
  "Use list_workflows and get_workflow to read the user's workflows, list_node_types to understand " +
  "node inputs, outputs and settings, and list_models for the generation models and their options. " +
  "If this key may edit, create_workflow and edit_workflow change workflows: read the workflow first and pass " +
  "its version, and keep edits to what the user asked for. " +
  "To put a file in an Image or Video node, use edit_workflow's set_media with a URL from list_assets (the user's " +
  "uploads and generated results) or from upload_file (a file on the user's computer, when the extension offers it). " +
  "Only upload files the user asked for.";

type JsonRpcId = string | number | null;
interface JsonRpcRequest { jsonrpc: "2.0"; id?: JsonRpcId; method: string; params?: Record<string, unknown> }

const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: "2.0" as const, id, result });
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: "2.0" as const, id, error: { code, message } });

function unauthorized(message: string) {
  return NextResponse.json(
    rpcError(null, -32001, message),
    { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="heliosgen-mcp"' } },
  );
}

export async function POST(req: NextRequest) {
  if (GUEST_MODE) {
    return NextResponse.json(rpcError(null, -32000, "MCP isn't available in guest mode"), { status: 404 });
  }

  // ── Authenticate the key ────────────────────────────────────────────────
  const auth = req.headers.get("authorization") ?? "";
  const presented = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!presented.startsWith(API_KEY_PREFIX)) {
    return unauthorized("Unauthorized: an MCP API key (Settings → MCP) is required");
  }
  const key = await verifyApiKey(presented);
  if (!key) return unauthorized("Unauthorized: this API key is invalid, revoked or expired");

  // ── Parse JSON-RPC ──────────────────────────────────────────────────────
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(rpcError(null, -32700, "Parse error"), { status: 400 });
  }
  const messages = (Array.isArray(body) ? body : [body]) as JsonRpcRequest[];
  if (messages.length === 0 || messages.some((m) => !m || typeof m !== "object" || m.jsonrpc !== "2.0")) {
    return NextResponse.json(rpcError(null, -32600, "Invalid Request"), { status: 400 });
  }

  // Responses (to our requests) and notifications need no reply.
  const requests = messages.filter((m) => typeof m.method === "string" && m.id !== undefined && m.id !== null);
  if (requests.length === 0) return new NextResponse(null, { status: 202 });

  const tools = toolsForScopes(key.scopes);
  let ctx: { db: ReturnType<typeof userClient>; userId: string } | null = null;
  const context = () => {
    if (!ctx) ctx = { db: userClient(mintUserToken(key.userId, key.keyId)), userId: key.userId };
    return ctx;
  };

  const replies = [];
  for (const m of requests) {
    const id = m.id as JsonRpcId;
    try {
      switch (m.method) {
        case "initialize": {
          const requested = typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : "";
          replies.push(rpcResult(id, {
            protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
            instructions: INSTRUCTIONS,
          }));
          break;
        }
        case "ping":
          replies.push(rpcResult(id, {}));
          break;
        case "tools/list":
          replies.push(rpcResult(id, {
            tools: tools.map((t) => ({
              name: t.name,
              title: t.title,
              description: t.description,
              inputSchema: t.inputSchema,
              annotations: { title: t.title, readOnlyHint: t.readOnly, openWorldHint: false },
            })),
          }));
          break;
        case "tools/call": {
          const name = m.params?.name;
          const tool = tools.find((t) => t.name === name);
          if (!tool) {
            replies.push(rpcError(id, -32602, `Unknown tool: ${String(name)}`));
            break;
          }
          const args = (m.params?.arguments && typeof m.params.arguments === "object" ? m.params.arguments : {}) as Record<string, unknown>;
          try {
            const result = await tool.run(context(), args);
            replies.push(rpcResult(id, {
              content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
              structuredContent: result,
              isError: false,
            }));
          } catch (err) {
            // Tool failures go back to Claude as a result it can read and act on.
            const message = err instanceof ToolError ? err.message : "The tool failed on the server. Try again shortly.";
            if (!(err instanceof ToolError)) console.error(`[mcp] ${tool.name} failed:`, err);
            replies.push(rpcResult(id, { content: [{ type: "text", text: message }], isError: true }));
          }
          break;
        }
        default:
          replies.push(rpcError(id, -32601, `Method not found: ${m.method}`));
      }
    } catch (err) {
      console.error(`[mcp] ${m.method} failed:`, err);
      replies.push(rpcError(id, -32603, "Internal error"));
    }
  }

  return NextResponse.json(Array.isArray(body) ? replies : replies[0]);
}

// Stateless server: no server-initiated stream and no sessions to end.
function methodNotAllowed() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}
export const GET = methodNotAllowed;
export const DELETE = methodNotAllowed;
