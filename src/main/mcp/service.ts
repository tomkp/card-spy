import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { MCP_DEFAULT_PORT, type McpStatus } from '@shared/types';
import { MCP_PATH, McpServer } from './server';
import { fromHex } from '@shared/hex';
import { createTools, INSTRUCTIONS, refusal, type ToolContext } from './tools';

interface Settings {
  enabled: boolean;
  /** Kept between runs, so an agent set up once keeps working. */
  token: string;
  port: number;
}

export interface McpServiceOptions extends Omit<ToolContext, 'allowWrites'> {
  /** Where the settings are kept, as JSON. */
  file: string;
  version: string;
}

/** The MCP server as the user controls it: off until they turn it on, and remembered between runs. */
export class McpService extends EventEmitter<{ changed: [McpStatus] }> {
  private settings: Settings = {
    enabled: false,
    token: '',
    port: MCP_DEFAULT_PORT,
  };
  /**
   * Whether commands that can change a card may go to a hardware reader. Not kept between runs:
   * left on and forgotten, it would leave real cards open to any agent from then on.
   */
  private allowWrites = false;
  private server?: McpServer;
  private port?: number;
  private error?: string;
  /** Changes are applied one at a time. */
  private work: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: McpServiceOptions) {
    super();
  }

  /** Loads the settings and starts the server if it was left on. */
  start(): Promise<McpStatus> {
    return this.enqueue(async () => {
      try {
        const saved = JSON.parse(await readFile(this.options.file, 'utf8')) as Partial<Settings>;
        if (typeof saved.enabled === 'boolean') this.settings.enabled = saved.enabled;
        if (typeof saved.token === 'string') this.settings.token = saved.token;
        if (Number.isInteger(saved.port)) this.settings.port = saved.port!;
      } catch {
        // No settings yet, or unreadable ones: the defaults keep the server off.
      }
      if (!this.settings.token) {
        this.settings.token = randomBytes(24).toString('base64url');
        await this.save();
      }
      await this.apply();
    });
  }

  status(): McpStatus {
    const { enabled, token } = this.settings;
    const port = this.port ?? this.settings.port;
    return {
      enabled,
      allowWrites: this.allowWrites,
      running: this.server !== undefined,
      url: `http://127.0.0.1:${port}${MCP_PATH}`,
      token,
      ...(this.error ? { error: this.error } : {}),
    };
  }

  configure(change: { enabled?: boolean; allowWrites?: boolean }): Promise<McpStatus> {
    return this.enqueue(async () => {
      if (typeof change.enabled === 'boolean') this.settings.enabled = change.enabled;
      if (typeof change.allowWrites === 'boolean') this.allowWrites = change.allowWrites;
      await this.save();
      await this.apply();
    });
  }

  /**
   * Throws if an agent may not send `command` (hex) to the card in a reader. For what an agent
   * sends without calling a tool: the APDUs of a script it runs.
   */
  guard(readerId: string, command: string): void {
    const reader = this.options.devices.listReaders().find((r) => r.id === readerId);
    const why = reader && refusal(reader, fromHex(command), this.allowWrites);
    if (why) throw new Error(why);
  }

  stop(): Promise<McpStatus> {
    return this.enqueue(() => this.close());
  }

  private enqueue(task: () => Promise<void>): Promise<McpStatus> {
    const run = this.work.then(task).then(() => {
      const status = this.status();
      this.emit('changed', status);
      return status;
    });
    this.work = run.catch(() => undefined);
    return run;
  }

  /** Makes the server match the settings. */
  private async apply(): Promise<void> {
    this.error = undefined;
    if (!this.settings.enabled) return this.close();
    if (this.server) return;
    const server = new McpServer({
      name: 'card-spy',
      version: this.options.version,
      instructions: INSTRUCTIONS,
      token: this.settings.token,
      tools: createTools({
        devices: this.options.devices,
        workspace: this.options.workspace,
        workspaceChanged: this.options.workspaceChanged,
        runScript: this.options.runScript,
        allowWrites: () => this.allowWrites,
      }),
    });
    try {
      this.port = await server.listen(this.settings.port);
      this.server = server;
    } catch (e) {
      const inUse = (e as NodeJS.ErrnoException).code === 'EADDRINUSE';
      this.error = inUse
        ? `Port ${this.settings.port} is in use by another program`
        : (e as Error).message;
    }
  }

  private async close(): Promise<void> {
    await this.server?.close();
    this.server = undefined;
    this.port = undefined;
  }

  private async save(): Promise<void> {
    // The token lets a program use the readers: keep it to this user.
    await writeFile(this.options.file, JSON.stringify(this.settings, null, 2) + '\n', {
      mode: 0o600,
    });
  }
}
