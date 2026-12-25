/**
 * Spawns the bundled `appium-mcp` package as a stdio child, then proxies its
 * full tool surface onto our parent MCP server. The agent sees `appium_*`
 * tools as if they were ours; behind the scenes every call is forwarded over
 * MCP to the child.
 *
 * Why bundle instead of asking the user to install appium-mcp separately:
 *   - Single MCP install for both browsers and mobile.
 *   - We pre-inject `REMOTE_SERVER_URL_ALLOW_REGEX` and the credentialed
 *     TestingBot hub URL so the agent never has to think about either.
 *   - Upstream upgrades flow in via a dep bump.
 *
 * Trade-off: appium-mcp pulls in the native drivers (XCUITest, UiAutomator2)
 * even though we only use remote sessions. Cost is paid once at install time.
 */
import { existsSync } from "fs";
import { createRequire } from "module";
import path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import logger from "../lib/logger.js";
import { appiumAnnotations, type ToolAnnotations } from "../lib/annotations.js";
import { handleMCPError } from "../lib/utils.js";
import type { TestingBotConfig, ProxyClientLike, ProxyCallOptions } from "../lib/types.js";

const require = createRequire(import.meta.url);

const HUB_HOST = "hub.testingbot.com";
const HUB_PATH = "/wd/hub";
// Strict regex: only the TestingBot hub with embedded creds is allowed. Even
// if the agent supplies its own remoteServerUrl, the child will reject any
// URL pointing elsewhere.
const ALLOW_REGEX = "^https://[^@]+@hub\\.testingbot\\.com/wd/hub$";

/**
 * The MCP SDK applies a 60s default request timeout to every `callTool`, which
 * is far shorter than real-device provisioning on the TestingBot hub: a free
 * iPhone can take ~200s to come up, and the hub itself only gives up at ~315s.
 * Without an explicit timeout the client abandons the request while the hub
 * keeps starting the session — the agent never learns the session ID, so it
 * can neither use nor delete the session, and it bills until the hub reaps it.
 */
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
/** Session creation waits on device allocation — give it the hub's full budget. */
export const DEFAULT_SESSION_CREATE_TIMEOUT_MS = 600_000;

/** Parse a positive-integer millisecond value; undefined if unset or invalid. */
function readTimeoutEnv(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    logger.warn({ env: name, value: raw }, "Ignoring invalid timeout env var");
    return undefined;
  }
  return Math.floor(parsed);
}

/**
 * Request options for one proxied call. `resetTimeoutOnProgress` means a child
 * that does emit progress notifications keeps the call alive; `maxTotalTimeout`
 * still bounds it so a chatty child can't hang the agent forever.
 */
export function callOptionsFor(
  toolName: string,
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): ProxyCallOptions {
  const isSessionCreate =
    toolName === "appium_session_management" && (args.action ?? "create") === "create";

  const timeout = isSessionCreate
    ? (readTimeoutEnv(env, "TESTINGBOT_APPIUM_SESSION_TIMEOUT_MS") ??
      DEFAULT_SESSION_CREATE_TIMEOUT_MS)
    : (readTimeoutEnv(env, "TESTINGBOT_APPIUM_TIMEOUT_MS") ?? DEFAULT_CALL_TIMEOUT_MS);

  return { timeout, resetTimeoutOnProgress: true, maxTotalTimeout: timeout };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolServer = { tool: (name: string, desc: string, schema: any, handler: any) => any };

export interface AppiumProxyHandle {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tools: Record<string, any>;
  shutdown(): Promise<void>;
}

export interface AppiumProxyOptions {
  /** Override for tests — return a connected MCP Client. */
  spawn?: (env: Record<string, string>) => Promise<{
    client: ProxyClientLike;
    close: () => Promise<void>;
  }>;
}

export function buildRemoteServerUrl(config: TestingBotConfig): string {
  const key = config["testingbot-key"];
  const secret = config["testingbot-secret"];
  if (!key || !secret) {
    throw new Error(
      "Missing TestingBot credentials; cannot bridge to appium-mcp. Set TESTINGBOT_KEY and TESTINGBOT_SECRET."
    );
  }
  // Defensive percent-encoding: TestingBot keys are normally URL-safe but a
  // paranoid encode here is free.
  const u = encodeURIComponent(key);
  const s = encodeURIComponent(secret);
  return `https://${u}:${s}@${HUB_HOST}${HUB_PATH}`;
}

/** This package's version, as reported to the appium-mcp child. */
function packageVersion(): string {
  try {
    return require("../../package.json").version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** Locate the appium-mcp entry without depending on $PATH or shell resolution. */
export function resolveAppiumMcpEntry(): string {
  // appium-mcp's exports map exposes "." only via the `import` condition
  // (ESM), so require.resolve("appium-mcp") fails under CJS-style resolution.
  // The package.json IS exposed for any condition, so we resolve that and
  // derive the dist path from it.
  const pkgJsonPath = require.resolve("appium-mcp/package.json");
  return path.join(path.dirname(pkgJsonPath), "dist", "index.js");
}

/**
 * Which appium-mcp agent plugin to load. Both add `appium_agent_snapshot`,
 * `appium_agent_actions` and `appium_agent_scroll`: short element references
 * instead of full page-source XML, and several steps per call.
 *   - compact: the agent tools next to every standard tool.
 *   - focused: the agent tools plus appium-mcp's ten most used standard tools.
 *   - off: standard tools only.
 */
export type AgentMode = "compact" | "focused" | "off";
const AGENT_MODES: readonly AgentMode[] = ["compact", "focused", "off"];
export const DEFAULT_AGENT_MODE: AgentMode = "compact";

export function readAgentMode(env: NodeJS.ProcessEnv = process.env): AgentMode {
  const raw = env.TESTINGBOT_APPIUM_AGENT_MODE?.trim().toLowerCase();
  if (!raw) return DEFAULT_AGENT_MODE;
  const mode = AGENT_MODES.find((m) => m === raw);
  if (!mode) {
    logger.warn(
      { env: "TESTINGBOT_APPIUM_AGENT_MODE", value: raw },
      "Ignoring invalid agent mode; expected compact, focused or off"
    );
  }
  return mode ?? DEFAULT_AGENT_MODE;
}

/** Arguments for the child process: the entry point plus the agent plugin, if any. */
export function appiumMcpArgs(mode: AgentMode = readAgentMode()): string[] {
  const entry = resolveAppiumMcpEntry();
  if (mode === "off") return [entry];
  // An absolute path, because appium-mcp resolves package names from the cwd.
  const plugin = path.join(path.dirname(entry), "experimental", `agent-${mode}.js`);
  // The plugins are marked experimental upstream, and the child exits when one
  // fails to load. Losing the agent tools is better than losing all of mobile.
  if (!existsSync(plugin)) {
    logger.warn({ plugin }, "appium-mcp agent plugin not found; using standard tools only");
    return [entry];
  }
  return [entry, "--plugin", plugin];
}

async function defaultSpawn(
  env: Record<string, string>
): Promise<{ client: ProxyClientLike; close: () => Promise<void> }> {
  const transport = new StdioClientTransport({
    command: process.execPath, // current node binary
    args: appiumMcpArgs(),
    env,
    stderr: "pipe", // capture, don't interleave with ours
  });

  const client = new Client(
    { name: "@testingbot/automation-mcp", version: packageVersion() },
    { capabilities: {} }
  );

  await client.connect(transport);
  return {
    client: client as unknown as ProxyClientLike,
    close: async () => {
      await client.close();
    },
  };
}

/**
 * Tools the upstream appium-mcp exposes that don't make sense when we're
 * bundled inside the TestingBot MCP. select_device discovers devices via
 * local ADB/libimobiledevice; prepare_ios_simulator and
 * appium_prepare_ios_real_device prep a USB-tethered iOS device. None of
 * these apply to TestingBot's cloud hub — and exposing them confuses the
 * agent into "this is a local server" mode (per the upstream description).
 */
export const HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "select_device",
  "prepare_ios_simulator",
  "appium_prepare_ios_real_device",
]);

/**
 * Replace the upstream tool description with a TestingBot-aware one. The
 * upstream copy walks the agent through "DEFAULT MODE (no remoteServerUrl)
 * — embedded drivers" and "REMOTE SERVER MODE (only when user provides URL)"
 * — both of which are wrong here. The TestingBot hub URL + credentials are
 * always injected server-side; the agent must not think about them.
 */
export function applyAgentSteering(name: string, upstreamDescription: string): string {
  if (name === "appium_session_management") {
    return (
      "Manage TestingBot mobile-device sessions. " +
      "**For mobile-browser tasks (Chrome on Android, Safari on iOS), use tb_openBrowser instead** — it's chromedriver-backed WebDriver with clean navigate/snapshot/screenshot. " +
      "Reserve this tool for testing NATIVE apps (.apk/.ipa). " +
      'Open a session with `action: "create"`, supplying `platform` (`ios` or `android`) and `capabilities` (a JSON string with appium:deviceName, appium:platformVersion, appium:app etc.). ' +
      "**The TestingBot hub URL and credentials are injected for you — do not supply remoteServerUrl, it is not a parameter of this tool.** " +
      'If the app must reach a localhost / private-network backend, add `"tb:options": {"tunnel-identifier": "<id>"}` to the capabilities, naming a running TestingBot Tunnel. ' +
      'Close with `action: "delete"` when done; sessions burn TestingBot minutes.'
    );
  }
  // appium-mcp explains when to prefer the agent tools in its server
  // instructions, which our clients never see.
  if (name === "appium_agent_snapshot") {
    return (
      "Preferred way to read a native app screen: much smaller than appium_get_page_source. " +
      "Returns a snapshot ID and short element refs for appium_agent_actions and appium_agent_scroll. " +
      "Native context only; use the standard appium_* tools inside a WebView. " +
      upstreamDescription
    );
  }
  return upstreamDescription;
}

/**
 * Rewrite the upstream JSON Schema for tools where the upstream parameter
 * surface would mislead the agent. For appium_session_management, drop the
 * remoteServerUrl property entirely (so the agent literally cannot pass a
 * URL), drop the `attach` action (which only makes sense with a user-supplied
 * remote URL), and rewrite the verbose `action` description.
 */
export function applySchemaRewrite(name: string, upstreamSchema: unknown): unknown {
  if (name !== "appium_session_management") return upstreamSchema;
  return {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["create", "delete", "list", "detach", "select"],
        description:
          "create: open a new TestingBot device session (provide platform + capabilities). delete: close a session (uses sessionId, or the active one). list: enumerate active sessions managed here. detach: release ownership without closing the remote session. select: set an existing session as active (requires sessionId).",
      },
      platform: {
        type: "string",
        enum: ["ios", "android"],
        description:
          "Required for create. 'ios' for iPhone/iPad apps, 'android' for Pixel/Galaxy/etc. apps.",
      },
      capabilities: {
        type: "string",
        description:
          "JSON string of W3C/Appium capabilities for create. Common keys: appium:deviceName (e.g. 'iPhone 15 Pro', 'Google Pixel 8'), appium:platformVersion (e.g. '17', '14'), appium:app (e.g. 'tb://<id>' for an app uploaded via uploadFile). Do NOT include remoteServerUrl or credentials.",
      },
      sessionId: {
        type: "string",
        description:
          "For delete/detach/select: which session to act on. For delete and detach, optional — defaults to the active session.",
      },
    },
    required: ["action"],
    $schema: "http://json-schema.org/draft-07/schema#",
  };
}

/** Every env var config.ts reads a credential from — kept in sync with getConfig(). */
export const CREDENTIAL_ENV_NAMES = [
  "TESTINGBOT_KEY",
  "TESTINGBOT_SECRET",
  "TB_KEY",
  "TB_SECRET",
  "TESTINGBOT_USERNAME",
  "TESTINGBOT_ACCESS_KEY",
] as const;

function filterEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v;
  }
  // Don't leak our credentials to the child — it doesn't need them. They're
  // already baked into the URL we'll pass at call time. This list must cover
  // EVERY name config.ts accepts, or a user who configured the server via a
  // fallback name silently hands their credentials to the child process.
  for (const k of CREDENTIAL_ENV_NAMES) {
    delete out[k];
  }
  return out;
}

/**
 * Register every tool the appium-mcp child exposes onto our parent server as
 * a passthrough. Injects the credentialed `remoteServerUrl` into session
 * lifecycle calls so the agent doesn't have to.
 */
export async function addAppiumProxyTools(
  server: ToolServer,
  config: TestingBotConfig,
  options: AppiumProxyOptions = {}
): Promise<AppiumProxyHandle> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tools: Record<string, any> = {};
  const remoteServerUrl = buildRemoteServerUrl(config);

  const env: Record<string, string> = {
    ...filterEnv(process.env),
    REMOTE_SERVER_URL_ALLOW_REGEX: ALLOW_REGEX,
    // We don't proxy MCP Apps, so appium-mcp would fall back to appending its
    // HTML viewers to results, repeating the page source or screenshot.
    NO_UI: process.env.NO_UI || "true",
    // The allow-regex only covers the URL we pass in. Direct connect would let a
    // session response move later requests, credentials included, to another host.
    REMOTE_SERVER_ENABLE_DIRECT_CONNECT: process.env.REMOTE_SERVER_ENABLE_DIRECT_CONNECT || "false",
  };

  const spawnFn = options.spawn ?? defaultSpawn;
  const { client, close } = await spawnFn(env);

  let toolList: Array<{
    name: string;
    description?: string;
    inputSchema?: unknown;
    annotations?: unknown;
  }>;
  try {
    const result = await client.listTools();
    toolList = result.tools;
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }

  logger.info({ count: toolList.length }, "appium-mcp tools discovered");

  for (const t of toolList) {
    const name = t.name;
    if (HIDDEN_TOOLS.has(name)) {
      logger.info({ tool: name }, "Hiding upstream tool (local-only, n/a for TestingBot)");
      continue;
    }
    const inputSchema = applySchemaRewrite(name, t.inputSchema ?? { type: "object" });
    const description = applyAgentSteering(name, t.description ?? "");

    const handler = async (args: Record<string, unknown> = {}) => {
      try {
        const injected = { ...args };
        // Force-inject the credentialed TestingBot hub URL on every session
        // create. We deliberately stripped remoteServerUrl from the published
        // schema so the agent can't supply one — this overwrite is defense
        // in depth in case it somehow does. The agent never sees credentials
        // and never has to think about them.
        if (name === "appium_session_management") {
          const action = injected.action ?? "create";
          if (action === "create") {
            injected.remoteServerUrl = remoteServerUrl;
          }
        }
        return await client.callTool(
          { name, arguments: injected },
          undefined,
          callOptionsFor(name, injected)
        );
      } catch (error) {
        return handleMCPError(name, error);
      }
    };

    const registered = server.tool(name, description, {}, handler);
    // Bypass the host's Zod-based schema serialization: stash the raw JSON
    // Schema on the tool object so the ListTools handler can pick it up
    // verbatim. server-factory honors `inputSchema` when present.
    registered.inputSchema = inputSchema;
    registered.annotations = appiumAnnotations(name, t.annotations as ToolAnnotations | undefined);
    tools[name] = registered;
  }

  return {
    tools,
    async shutdown() {
      try {
        await close();
        logger.info("appium-mcp child closed");
      } catch (e) {
        logger.warn({ error: String(e) }, "Error closing appium-mcp child");
      }
    },
  };
}

export default addAppiumProxyTools;
