import type { VirtualCardDefinition } from './virtual/definition';

/** Who sent an APDU. Shown in the trace so you can tell your own commands from automated ones. */
export type ExchangeSource = 'console' | 'explorer' | 'script' | 'mcp' | 'system';

export type ReaderKind = 'pcsc' | 'virtual';

export interface CardInfo {
  atr: string;
  /** PC/SC protocol constant (T=0 / T=1); absent for virtual cards. */
  protocol?: number;
  /** Name of the virtual card definition, for virtual readers. */
  virtualName?: string;
  insertedAt: number;
  /**
   * Identifies this card's time in the reader. A card removed and inserted again, or held through
   * a PC/SC service outage, comes back with a new one, and commands for the old one then fail.
   */
  session: number;
}

export interface ReaderInfo {
  id: string;
  name: string;
  kind: ReaderKind;
  card?: CardInfo;
}

export interface ExchangeEntry {
  type: 'exchange';
  id: number;
  readerId: string;
  readerName: string;
  /** The `CardInfo.session` of the card it was sent to. */
  session: number;
  source: ExchangeSource;
  /** Hex, no separators. */
  command: string;
  response?: string;
  error?: string;
  startedAt: number;
  durationMs: number;
}

export type CardEventKind =
  'reader-attached' | 'reader-detached' | 'card-inserted' | 'card-removed' | 'card-reset';

export interface CardEventEntry {
  type: 'event';
  id: number;
  readerId: string;
  readerName: string;
  event: CardEventKind;
  atr?: string;
  at: number;
}

/**
 * An error from PC/SC that isn't the answer to a command: the service stopping, a card that
 * couldn't be connected, PC/SC support failing to load.
 */
export interface PcscErrorEntry {
  type: 'pcsc-error';
  id: number;
  message: string;
  at: number;
}

export type TraceEntry = ExchangeEntry | CardEventEntry | PcscErrorEntry;

/** How long a PC/SC error has to stop before the trace records it again. */
export const PCSC_ERROR_REPEAT_MS = 10_000;

export interface ScriptFile {
  name: string;
  /** Whole file contents; included in listings because scripts are small. */
  content: string;
}

export interface VirtualCardFile {
  /** File name in the workspace cards folder, or `builtin:<id>` for bundled cards. */
  id: string;
  builtin: boolean;
  definition: VirtualCardDefinition;
}

export interface WorkspaceListing {
  root: string;
  scripts: ScriptFile[];
  cards: VirtualCardFile[];
}

/** The MCP server, which lets an AI agent use the readers. */
export interface McpStatus {
  /** Whether the user has turned it on. */
  enabled: boolean;
  /** Whether commands that can change a card may go to a hardware reader. */
  allowWrites: boolean;
  /** False while enabled when it couldn't start; `error` then says why. */
  running: boolean;
  url: string;
  /** Sent by the agent as `Authorization: Bearer <token>`. */
  token: string;
  error?: string;
}

export const MCP_DEFAULT_PORT = 7816;

/** Where the app is with keeping itself up to date. */
export type UpdateStatus =
  | { state: 'idle' }
  /** The user asked for a check and it hasn't answered yet. */
  | { state: 'checking' }
  /** The user asked for a check and this version is the newest. */
  | { state: 'current'; version: string }
  | { state: 'downloading'; version: string; percent: number }
  /** Downloaded: it is installed when the app quits, or now if the user restarts. */
  | { state: 'ready'; version: string }
  /** A new version this install can't fetch for itself; `url` is where to get it. */
  | { state: 'available'; version: string; url: string }
  /** A check the user asked for didn't work. */
  | { state: 'failed'; message: string };

/** A script an agent asked for. It runs in the window, like the user's own, where it can be seen. */
export interface AgentScriptRequest {
  id: number;
  /** Shown while it runs: a workspace script's name, or a stand-in for code the agent sent. */
  name: string;
  code: string;
  reader: ReaderInfo;
  /** The `CardInfo.session` of the card to run against. */
  session: number;
  /** The run is stopped when it takes longer. */
  timeoutMs: number;
}

export interface AgentScriptResult {
  /** What the script logged, in order. */
  output: Array<{ text: string; level: 'info' | 'error' }>;
  error?: string;
  /** Line of the script the error came from. */
  line?: number;
  durationMs: number;
  /** The user stopped it. */
  stopped?: boolean;
  timedOut?: boolean;
}

/** Everything the renderer can ask of the main process. Exposed as `window.cardspy` by the preload. */
export interface CardSpyApi {
  listReaders(): Promise<ReaderInfo[]>;
  onReadersChanged(listener: (readers: ReaderInfo[]) => void): () => void;

  /**
   * Sends one APDU (hex) to the card in `session` and resolves with the raw response (hex), status
   * word included. Fails if that card is no longer in the reader.
   */
  transmit(
    readerId: string,
    session: number,
    command: string,
    source: ExchangeSource,
  ): Promise<string>;
  /** Warm reset (or cold when `cold`) of the card in `session`; resolves with the new ATR. */
  resetCard(readerId: string, session: number, cold?: boolean): Promise<string>;

  getTrace(): Promise<TraceEntry[]>;
  clearTrace(): Promise<void>;
  onTrace(listener: (entry: TraceEntry) => void): () => void;

  insertVirtualCard(definition: VirtualCardDefinition): Promise<void>;
  ejectVirtualCard(): Promise<void>;

  listWorkspace(): Promise<WorkspaceListing>;
  saveScript(name: string, content: string): Promise<void>;
  deleteScript(name: string): Promise<void>;
  renameScript(from: string, to: string): Promise<void>;
  saveVirtualCard(definition: VirtualCardDefinition): Promise<string>;
  deleteVirtualCard(id: string): Promise<void>;
  revealWorkspace(): Promise<void>;
  /** Something other than this window changed the workspace's files: an agent saved a card. */
  onWorkspaceChanged(listener: () => void): () => void;

  getMcpStatus(): Promise<McpStatus>;
  configureMcp(change: { enabled?: boolean; allowWrites?: boolean }): Promise<McpStatus>;
  onMcpChanged(listener: (status: McpStatus) => void): () => void;
  getUpdateStatus(): Promise<UpdateStatus>;
  onUpdateChanged(listener: (status: UpdateStatus) => void): () => void;
  /** Restarts into a downloaded update. */
  installUpdate(): Promise<void>;
  /** An agent wants a script run; answer with `scriptFinished` and the request's id. */
  onRunScript(listener: (request: AgentScriptRequest) => void): () => void;
  scriptFinished(id: number, result: AgentScriptResult): Promise<void>;
}

export const VIRTUAL_READER_ID = 'virtual:0';

/** The error for work on a card that has gone, whether the main process or the renderer ends it. */
export function cardRemoved(readerName: string): Error {
  return new Error(`The card in ${readerName} was removed`);
}
