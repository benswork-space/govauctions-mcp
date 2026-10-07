#!/usr/bin/env node
/**
 * GovAuctions MCP server — a thin, dependency-free wrapper over the Data API.
 *
 * Speaks the Model Context Protocol over stdio (newline-delimited JSON-RPC 2.0)
 * so any MCP client (Claude Desktop, etc.) can call the same endpoints as the
 * REST API. It is intentionally a "second front door": every tool just forwards
 * to https://govauctions.app/api/v1 with your key. No SDK, no build step.
 *
 * PREFER THE HOSTED SERVER. Most clients should use the remote MCP endpoint
 * instead of this file — nothing to install, nothing to keep updated:
 *
 *   claude mcp add --transport http govauctions https://govauctions.app/api/mcp \
 *     --header "Authorization: Bearer gak_YOUR_KEY"
 *
 * This stdio shim remains for clients that cannot add a remote MCP URL. Note one
 * intentional difference: the hosted server answers get_sold_comps without a key
 * (coverage + a qualitative band), whereas this shim forwards to the REST API and
 * therefore needs a key for every tool.
 *
 * Config (env):
 *   GOVAUCTIONS_API_KEY   required — your key from /developers/keys
 *   GOVAUCTIONS_API_BASE  optional — defaults to https://govauctions.app/api/v1
 *
 * Claude Desktop config:
 *   { "mcpServers": { "govauctions": {
 *       "command": "node", "args": ["/path/to/govauctions-mcp.mjs"],
 *       "env": { "GOVAUCTIONS_API_KEY": "gak_..." } } } }
 */

const API_BASE = process.env.GOVAUCTIONS_API_BASE || "https://govauctions.app/api/v1";
const API_KEY = process.env.GOVAUCTIONS_API_KEY || "";
const PROTOCOL_VERSION = "2024-11-05";

const TOOLS = [
  {
    name: "search_listings",
    description:
      "Search live GSA federal-surplus auction listings (facts only — no images). Filter by state, category, keyword, and price. (Raw listings cover sanctioned federal sources; sold-price comps span the full market.)",
    inputSchema: {
      type: "object",
      properties: {
        country: { type: "string", enum: ["US"], default: "US" },
        state: { type: "string", description: "2-letter state code" },
        category: { type: "string" },
        source: { type: "string", enum: ["gsa"], default: "gsa", description: "Sanctioned sources only (currently gsa)" },
        q: { type: "string", description: "Title keyword" },
        priceMin: { type: "number" },
        priceMax: { type: "number" },
        limit: { type: "integer", maximum: 100, default: 25 },
        offset: { type: "integer", default: 0 },
      },
    },
    endpoint: (a) => `/listings?${qs(a)}`,
  },
  {
    name: "get_listing",
    description: "Get one live GSA listing by its id (facts only).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
    endpoint: (a) => `/listings/${encodeURIComponent(a.id)}`,
  },
  {
    name: "get_sold_comps",
    description:
      "Sold-price range (25th/median/75th percentile of final prices) for a described item, computed across the full government-surplus market in the US, UK, CA or AU. Available on all plans; draws down the plan's monthly valuation allowance.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "Item description, e.g. '2015 Ford F-150'" },
        category: { type: "string" },
        country: { type: "string", enum: ["US", "UK", "CA", "AU"], default: "US" },
      },
      required: ["q"],
    },
    endpoint: (a) => `/comps?${qs(a)}`,
  },
  {
    name: "get_flip_score",
    description:
      "Flip Score resale signal for a live GSA listing (valued against the full-market comp archive): estimated value, effective bid, and discount. Available on all plans (call volume varies by tier).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
    endpoint: (a) => `/flip-score?id=${encodeURIComponent(a.id)}`,
  },
];

function qs(args) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(args || {})) {
    if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  }
  return p.toString();
}

async function callApi(path) {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${API_KEY}`, Accept: "application/json" },
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { ok: res.ok, status: res.status, body };
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function result(id, res) {
  send({ jsonrpc: "2.0", id, result: res });
}

function error(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handle(msg) {
  const { id, method, params } = msg;

  // Notifications have no id and expect no response.
  if (id === undefined || id === null) return;

  switch (method) {
    case "initialize":
      return result(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: {
          name: "govauctions",
          title: "govauctions.app",
          version: "1.0.3",
          icons: [
            { src: "https://govauctions.app/icon.svg", mimeType: "image/svg+xml", sizes: ["any"] },
            { src: "https://govauctions.app/icons/icon-512.png", mimeType: "image/png", sizes: ["512x512"] },
          ],
          websiteUrl: "https://govauctions.app",
        },
      });

    case "ping":
      return result(id, {});

    case "tools/list":
      return result(id, {
        tools: TOOLS.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      });

    case "tools/call": {
      if (!API_KEY) {
        return result(id, {
          content: [{ type: "text", text: "GOVAUCTIONS_API_KEY is not set." }],
          isError: true,
        });
      }
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return error(id, -32602, `Unknown tool: ${params?.name}`);
      try {
        const { ok, status, body } = await callApi(tool.endpoint(params.arguments || {}));
        return result(id, {
          content: [{ type: "text", text: JSON.stringify(body, null, 2) }],
          isError: !ok,
          ...(ok ? {} : { _meta: { status } }),
        });
      } catch (e) {
        return result(id, {
          content: [{ type: "text", text: `Request failed: ${e.message}` }],
          isError: true,
        });
      }
    }

    default:
      return error(id, -32601, `Method not found: ${method}`);
  }
}

// ── stdio loop: newline-delimited JSON-RPC ───────────────────────
let buffer = "";
let inFlight = 0;
let stdinEnded = false;
function maybeExit() {
  // Exit only once stdin is closed AND every in-flight async handler has
  // replied. Otherwise a tool call's response is lost when the client (or a
  // pipe) closes stdin before the upstream fetch resolves.
  if (stdinEnded && inFlight === 0) process.exit(0);
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue; // ignore malformed lines
    }
    inFlight++;
    handle(msg)
      .catch((e) => {
        if (msg && msg.id != null) error(msg.id, -32603, String(e?.message || e));
      })
      .finally(() => {
        inFlight--;
        maybeExit();
      });
  }
});
process.stdin.on("end", () => {
  stdinEnded = true;
  maybeExit();
});
