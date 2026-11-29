import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** One thing an agent can do. `call` returns the text shown to the agent; a throw becomes a tool error. */
export interface McpTool {
  name: string;
  title: string;
  description: string;
  /** JSON Schema for the arguments object. */
  inputSchema: { type: 'object'; properties: Record<string, object>; required?: string[] };
  /** True when the tool changes nothing: clients may then run it without asking. */
  readOnly: boolean;
  call(args: Record<string, unknown>): Promise<string>;
}

export interface McpServerOptions {
  name: string;
  version: string;
  /** Told to the agent when it connects. */
  instructions: string;
  tools: McpTool[];
  /** Requests must carry `Authorization: Bearer <token>`. */
  token: string;
}

/** Newest first. Tools with text results look the same in all of them. */
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export const MCP_PATH = '/mcp';
const MAX_BODY_BYTES = 1024 * 1024;

type Id = string | number;
type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: Id | null; result: unknown }
  | { jsonrpc: '2.0'; id: Id | null; error: { code: number; message: string } };

const result = (id: Id, value: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result: value });
const failure = (id: Id | null, code: number, message: string): JsonRpcResponse => ({
  jsonrpc: '2.0',
  id,
  error: { code, message },
});

/**
 * A Model Context Protocol server over Streamable HTTP, for this machine only. It offers tools and
 * nothing else, so it needs no sessions or event streams: every request gets one JSON answer.
 *
 * Any local process, and any web page through the browser, can reach a port on 127.0.0.1. So a
 * request needs the token, must be addressed to this machine by name (a page that points its own
 * domain here is not), and must not come from a browser at all (they send Origin).
 */
export class McpServer {
  private http?: Server;

  constructor(private readonly options: McpServerOptions) {}

  /** Starts listening on 127.0.0.1; resolves with the port (useful when `port` is 0). */
  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const http = createServer((req, res) => {
        this.handle(req, res).catch((e: unknown) => {
          console.error('MCP:', e);
          if (!res.headersSent) send(res, 500, failure(null, -32603, 'Internal error'));
          else res.end();
        });
      });
      http.once('error', reject);
      http.listen(port, '127.0.0.1', () => {
        http.off('error', reject);
        this.http = http;
        resolve((http.address() as AddressInfo).port);
      });
    });
  }

  async close(): Promise<void> {
    const http = this.http;
    if (!http) return;
    this.http = undefined;
    await new Promise<void>((resolve) => {
      http.close(() => resolve());
      http.closeAllConnections();
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin !== undefined) return send(res, 403, 'Not available to web pages');
    if (!isLocalHost(req.headers.host)) return send(res, 403, 'Not addressed to this machine');
    if (!this.authorized(req.headers.authorization)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return send(res, 401, 'Missing or wrong token');
    }
    if (new URL(req.url ?? '/', 'http://localhost').pathname !== MCP_PATH) {
      return send(res, 404, 'Not found');
    }
    // GET would open an event stream and DELETE end a session; there is neither.
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return send(res, 405, 'Method not allowed');
    }

    let message: unknown;
    try {
      message = JSON.parse(await readBody(req));
    } catch (e) {
      const tooLarge = e instanceof RangeError;
      return send(
        res,
        tooLarge ? 413 : 400,
        failure(null, -32700, tooLarge ? e.message : 'Parse error'),
      );
    }

    // The 2025-03-26 protocol let clients send several messages at once.
    if (Array.isArray(message)) {
      const responses = (await Promise.all(message.map((m) => this.dispatch(m)))).filter(
        (r) => r !== undefined,
      );
      return responses.length ? send(res, 200, responses) : send(res, 202);
    }
    const response = await this.dispatch(message);
    return response ? send(res, 200, response) : send(res, 202);
  }

  private authorized(header: string | undefined): boolean {
    const given = /^Bearer (.+)$/i.exec(header ?? '')?.[1];
    if (!given) return false;
    const digest = (s: string) => createHash('sha256').update(s).digest();
    return timingSafeEqual(digest(given), digest(this.options.token));
  }

  /** Answers one JSON-RPC message; undefined when it wants no answer (a notification or a response). */
  private async dispatch(message: unknown): Promise<JsonRpcResponse | undefined> {
    if (typeof message !== 'object' || message === null) {
      return failure(null, -32600, 'Invalid request');
    }
    const { id, method, params } = message as { id?: unknown; method?: unknown; params?: unknown };
    if (typeof method !== 'string') {
      // A response to a request of ours; we send none.
      return id === undefined ? failure(null, -32600, 'Invalid request') : undefined;
    }
    if (typeof id !== 'string' && typeof id !== 'number') return undefined;
    const args = (typeof params === 'object' && params !== null ? params : {}) as Record<
      string,
      unknown
    >;

    switch (method) {
      case 'initialize': {
        const asked = args.protocolVersion;
        const { name, version, instructions } = this.options;
        return result(id, {
          protocolVersion: PROTOCOL_VERSIONS.find((v) => v === asked) ?? PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name, version },
          instructions,
        });
      }
      case 'ping':
        return result(id, {});
      case 'tools/list':
        return result(id, {
          tools: this.options.tools.map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            inputSchema: t.inputSchema,
            annotations: { title: t.title, readOnlyHint: t.readOnly, openWorldHint: false },
          })),
        });
      case 'tools/call': {
        const tool = this.options.tools.find((t) => t.name === args.name);
        if (!tool) return failure(id, -32602, `Unknown tool: ${String(args.name)}`);
        const given = args.arguments;
        const toolArgs = (typeof given === 'object' && given !== null ? given : {}) as Record<
          string,
          unknown
        >;
        try {
          return result(id, { content: [{ type: 'text', text: await tool.call(toolArgs) }] });
        } catch (e) {
          // The agent reads this and can try something else, so it is a result, not a protocol error.
          const text = e instanceof Error ? e.message : String(e);
          return result(id, { content: [{ type: 'text', text }], isError: true });
        }
      }
      default:
        return failure(id, -32601, `Method not found: ${method}`);
    }
  }
}

function isLocalHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.replace(/:\d+$/, '').toLowerCase();
  return name === '127.0.0.1' || name === 'localhost';
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new RangeError('Request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, body?: string | object): void {
  if (body === undefined) {
    res.writeHead(status).end();
  } else if (typeof body === 'string') {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(body);
  } else {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  }
}
