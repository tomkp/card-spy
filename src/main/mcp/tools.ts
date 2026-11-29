import { describeCommand, splitResponse } from '@shared/apdu';
import { parseAtr } from '@shared/atr';
import { sendWithResponses, type Transmit } from '@shared/exchange';
import { exploreCard } from '@shared/explorer/explore';
import { NodeFactory, shortHex, type ExplorerNode } from '@shared/explorer/model';
import { fromHex, toHex } from '@shared/hex';
import { parseNdefMessage, type NdefRecord } from '@shared/ndef';
import { readOnlyRefusal } from '@shared/read-only';
import { describeSw } from '@shared/sw';
import { looksLikeTlv } from '@shared/tlv';
import type {
  AgentScriptRequest,
  AgentScriptResult,
  CardInfo,
  ExchangeEntry,
  ReaderInfo,
  TraceEntry,
} from '@shared/types';
import { recordVirtualCard, sessionExchanges } from '@shared/virtual/recorder';
import type { DeviceManager } from '../devices';
import type { Workspace } from '../workspace';
import type { McpTool } from './server';
import scriptApi from '../../renderer/src/scripting/script-globals.d.ts?raw';

export interface ToolContext {
  devices: DeviceManager;
  workspace: Workspace;
  /** Runs a script where the user's own run, and resolves when it ends. Throws if it can't start. */
  runScript: (request: Omit<AgentScriptRequest, 'id'>) => Promise<AgentScriptResult>;
  /** Called after a tool changes the workspace's files, so the app can show them. */
  workspaceChanged: () => void;
  /** Whether commands that can change a card may go to a hardware reader. Asked on every call. */
  allowWrites: () => boolean;
}

export const INSTRUCTIONS = [
  'Card Spy is a smartcard and NFC workbench. These tools use the readers attached to the',
  "user's computer, and a virtual reader that takes simulated cards (list_virtual_cards).",
  'Every APDU you send appears in the trace on their screen, tagged "mcp".',
  'Start with list_readers. APDUs and other bytes are hex, with or without spaces.',
  'A card in a hardware reader is real: by default only commands that read are sent to it, and',
  'only the user can change that, in the MCP dialog of the app. Cards in the virtual reader take',
  'any command, so try things there first.',
  'GET PROCESSING OPTIONS counts as a read although it advances the transaction counter of a',
  'payment card by one each time; explore_card sends it once per payment application.',
  'Data read from a real card can be personal (a card number, a name): repeat it only as far',
  'as the task needs.',
].join(' ');

const READER_ARG = {
  reader: {
    type: 'string',
    description:
      'Reader id or name from list_readers. May be left out when only one reader holds a card.',
  },
};

const HEX_ARG = (what: string) => ({
  type: 'object' as const,
  properties: { hex: { type: 'string', description: what } },
  required: ['hex'],
});

/**
 * Why an agent may not send `command` to the card in `reader`, or undefined if it may: a real card
 * takes only commands that read, unless the user has allowed more.
 */
export function refusal(
  reader: ReaderInfo,
  command: Uint8Array,
  allowWrites: boolean,
): string | undefined {
  if (reader.kind !== 'pcsc' || allowWrites) return undefined;
  const why = readOnlyRefusal(command);
  return (
    why &&
    `Not sent: ${why}, and ${reader.name} holds a real card. ` +
      'Only the user can allow this, with "Allow commands that can change a card" in the MCP dialog of Card Spy. ' +
      'A virtual card takes any command.'
  );
}

export function createTools(ctx: ToolContext): McpTool[] {
  const { devices, workspace } = ctx;

  /** The reader meant by `args.reader`, with the card in it. */
  const cardIn = (args: Record<string, unknown>): ReaderInfo & { card: CardInfo } => {
    const wanted = optionalText(args, 'reader');
    const readers = devices.listReaders();
    let reader: ReaderInfo | undefined;
    if (wanted !== undefined) {
      reader = readers.find((r) => r.id === wanted || r.name === wanted);
      if (!reader) throw new Error(`No reader "${wanted}". ${readerList(readers)}`);
    } else {
      const withCard = readers.filter((r) => r.card);
      if (withCard.length > 1) {
        throw new Error(`Several readers hold a card; say which. ${readerList(readers)}`);
      }
      reader = withCard[0];
      if (!reader) throw new Error(`No reader holds a card. ${readerList(readers)}`);
    }
    if (!reader.card) throw new Error(`There is no card in ${reader.name}`);
    return reader as ReaderInfo & { card: CardInfo };
  };

  /** Sends to one card, as "mcp" in the trace, noting each exchange in `log`. */
  const transmitter = (reader: ReaderInfo & { card: CardInfo }, log?: string[]): Transmit => {
    return async (command) => {
      const sent = toHex(command);
      const { name, detail } = describeCommand(command);
      log?.push(`> ${sent}  ${detail ? `${name} ${detail}` : name}`);
      const response = await devices.transmit(reader.id, reader.card.session, sent, 'mcp');
      log?.push(`< ${response}`);
      return fromHex(response);
    };
  };

  return [
    {
      name: 'list_readers',
      title: 'List readers',
      description:
        'Lists the smartcard and NFC readers, with the ATR of the card in each. Also says whether hardware cards are read-only.',
      inputSchema: { type: 'object', properties: {} },
      readOnly: true,
      call: async () => {
        const lines = devices.listReaders().map(readerLine);
        lines.push(
          ctx.allowWrites()
            ? 'Cards in hardware readers take any command, including ones that change them.'
            : 'Cards in hardware readers are read-only: commands that can change a card are refused.',
        );
        return lines.join('\n');
      },
    },
    {
      name: 'transmit',
      title: 'Send an APDU',
      description:
        'Sends one command APDU to a card and returns the response with its status word explained and its data decoded as TLV where it parses. ' +
        'By default 61xx is followed with GET RESPONSE and 6Cxx resent with the right Le; each step is listed. ' +
        'On a hardware reader, commands that can change the card (VERIFY with a PIN, writes, GENERATE AC and others) are refused unless the user has allowed them.',
      inputSchema: {
        type: 'object',
        properties: {
          apdu: {
            type: 'string',
            description: 'Command APDU in hex, e.g. "00A4040007A0000000031010".',
          },
          ...READER_ARG,
          auto_response: {
            type: 'boolean',
            description: 'Follow 61xx and 6Cxx automatically. Default true.',
          },
        },
        required: ['apdu'],
      },
      readOnly: false,
      call: async (args) => {
        const command = fromHex(text(args, 'apdu'));
        const reader = cardIn(args);
        const why = refusal(reader, command, ctx.allowWrites());
        if (why) throw new Error(why);
        const log: string[] = [];
        const transmit = transmitter(reader, log);
        const response =
          optionalBoolean(args, 'auto_response') === false
            ? splitResponse(await transmit(command))
            : await sendWithResponses(transmit, command);
        const out = [
          ...log,
          `SW ${toHex([response.sw1, response.sw2])}: ${describeSw(response.sw).text}`,
        ];
        if (response.data.length) {
          out.push(`Data (${response.data.length} bytes): ${toHex(response.data)}`);
          if (looksLikeTlv(response.data)) {
            out.push('TLV:', outline(new NodeFactory().tlv(response.data), 1));
          }
        }
        return out.join('\n');
      },
    },
    {
      name: 'reset_card',
      title: 'Reset the card',
      description:
        'Resets the card (warm, or cold when asked) and returns the new ATR. The selected application and any verified PIN are lost.',
      inputSchema: {
        type: 'object',
        properties: {
          ...READER_ARG,
          cold: { type: 'boolean', description: 'Power the card off and on. Default false.' },
        },
      },
      readOnly: false,
      call: async (args) => {
        const reader = cardIn(args);
        const cold = optionalBoolean(args, 'cold') ?? false;
        const atr = await devices.resetCard(reader.id, reader.card.session, cold);
        return `ATR ${atr}: ${parseAtr(fromHex(atr)).summary}`;
      },
    },
    {
      name: 'explore_card',
      title: 'Explore the card',
      description:
        'Reads everything Card Spy understands from a card and returns it as an outline: the ATR, the UID of contactless cards, EMV payment applications with their records, NFC Type 2 tag memory and NDEF, and a scan for well-known applications (PIV, OpenPGP, FIDO and others). ' +
        "It sends many APDUs and writes nothing, but on a payment card it sends GET PROCESSING OPTIONS to each payment application, and each one advances the card's transaction counter (ATC) by one. That is harmless, but say so when the card is real. " +
        'Long values are shortened; use transmit to read one in full.',
      inputSchema: { type: 'object', properties: { ...READER_ARG } },
      // Not marked read-only, because of the counter: a client should ask before running it.
      readOnly: false,
      call: async (args) => {
        const reader = cardIn(args);
        const root = await exploreCard({
          transmit: transmitter(reader),
          atr: fromHex(reader.card.atr),
        });
        return outline([root]);
      },
    },
    {
      name: 'get_trace',
      title: 'Read the trace',
      description:
        'Returns the latest entries of the trace: every APDU exchanged (by the user, scripts, the explorer or you), card and reader events, and PC/SC errors. Oldest first. A PIN or key in a command you did not send is hidden.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: 'How many entries, 1 to 500. Default 50.' },
          after_id: {
            type: 'integer',
            description: 'Only entries with an id above this, to read what is new since a call.',
          },
        },
      },
      readOnly: true,
      call: async (args) => {
        const limit = Math.min(500, Math.max(1, optionalInteger(args, 'limit') ?? 50));
        const after = optionalInteger(args, 'after_id') ?? 0;
        const entries = devices.getTrace().filter((e) => e.id > after);
        const shown = entries.slice(-limit);
        if (!shown.length) return 'The trace is empty.';
        const lines = shown.map(traceLine);
        if (shown.length < entries.length) {
          lines.unshift(`(${entries.length - shown.length} earlier entries not shown)`);
        }
        return lines.join('\n');
      },
    },
    {
      name: 'list_virtual_cards',
      title: 'List virtual cards',
      description:
        'Lists the simulated cards that can go in the virtual reader: the built-in demo cards and those in the workspace.',
      inputSchema: { type: 'object', properties: {} },
      readOnly: true,
      call: async () => {
        const { cards } = await workspace.list();
        return cards
          .map(({ id, definition: d }) => {
            const kind =
              d.model.kind === 'apdu' ? `${d.model.rules.length} APDU rules` : 'memory tag';
            return `${id}  ${d.name} (${kind})${d.description ? `: ${d.description}` : ''}`;
          })
          .join('\n');
      },
    },
    {
      name: 'insert_virtual_card',
      title: 'Insert a virtual card',
      description:
        'Puts a simulated card in the virtual reader, replacing the one there. Give the id of a card from list_virtual_cards, or a whole definition: ' +
        '{"format":"card-spy/virtual-card","version":1,"name":"…","atr":"<hex>","model":{"kind":"apdu","rules":[{"command":"00A40400*","response":"9000"}],"fallback":"6D00"}}. ' +
        'In a rule\'s command "??" matches one byte and a trailing "*" the rest; rules may carry "state" and "next" to answer differently after a SELECT. ' +
        'The other model is {"kind":"memory","uid":"<hex>","pageSize":4,"memory":"<hex>"}, an NFC Type 2 tag.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Id from list_virtual_cards, e.g. "builtin:0".' },
          definition: {
            type: 'object',
            description: 'A virtual card definition, instead of an id.',
          },
        },
      },
      readOnly: false,
      call: async (args) => {
        let definition = args.definition;
        if (definition === undefined) {
          const id = text(args, 'id');
          const { cards } = await workspace.list();
          definition = cards.find((c) => c.id === id)?.definition;
          if (!definition) throw new Error(`No virtual card "${id}"; see list_virtual_cards`);
        }
        devices.insertVirtualCard(definition);
        const reader = devices.listReaders().find((r) => r.kind === 'virtual')!;
        return `Inserted. ${readerLine(reader)}`;
      },
    },
    {
      name: 'eject_virtual_card',
      title: 'Eject the virtual card',
      description: 'Takes the card out of the virtual reader.',
      inputSchema: { type: 'object', properties: {} },
      readOnly: false,
      call: async () => {
        devices.ejectVirtualCard();
        return 'The virtual reader is empty.';
      },
    },
    {
      name: 'script_api',
      title: 'Script API',
      description:
        'Returns the API that scripts for run_script are written against, as TypeScript declarations (card.send, card.select, tlv, emv, ndef, log and so on), and the names of the scripts in the workspace. Read it before writing a script.',
      inputSchema: { type: 'object', properties: {} },
      readOnly: true,
      call: async () => {
        const { scripts } = await workspace.list();
        const names = scripts.map((s) => s.name).join(', ') || 'none';
        return `${scriptApi}\n// Scripts in the workspace, which run_script runs by name: ${names}`;
      },
    },
    {
      name: 'run_script',
      title: 'Run a script',
      description:
        'Runs a TypeScript script against a card and returns what it logged and how it ended. Give the code, or the name of a script in the workspace. ' +
        'The script is a module with top-level await and the globals from script_api; it cannot import modules or reach files or Node. ' +
        'It runs in Card Spy, where the user sees its output and can stop it, and only one script runs at a time. ' +
        'Its APDUs appear in the trace tagged "mcp", and on a hardware reader those that can change the card are refused as in transmit: the send then throws in the script. ' +
        'Use it for anything with a loop or logic; for a single APDU, transmit is simpler.',
      inputSchema: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description:
              'The script, e.g. "const r = await card.select(\'A0000000031010\'); log(r.swHex, r.status);"',
          },
          name: { type: 'string', description: 'A workspace script instead, e.g. "read-emv.ts".' },
          ...READER_ARG,
          timeout_seconds: {
            type: 'integer',
            description: 'Stop the script after this long, 1 to 300. Default 30.',
          },
        },
      },
      readOnly: false,
      call: async (args) => {
        const name = optionalText(args, 'name');
        let code = optionalText(args, 'code');
        if ((name === undefined) === (code === undefined)) {
          throw new Error('Give either "code" or "name"');
        }
        if (name !== undefined) {
          const { scripts } = await workspace.list();
          code = scripts.find((s) => s.name === name)?.content;
          if (code === undefined) {
            const names = scripts.map((s) => s.name).join(', ') || 'none';
            throw new Error(`No script "${name}" in the workspace. There: ${names}`);
          }
        }
        const reader = cardIn(args);
        const seconds = Math.min(300, Math.max(1, optionalInteger(args, 'timeout_seconds') ?? 30));
        const result = await ctx.runScript({
          name: name ?? 'agent script',
          code: code!,
          reader,
          session: reader.card.session,
          timeoutMs: seconds * 1000,
        });

        const lines = result.output.map((o) => (o.level === 'error' ? `error: ${o.text}` : o.text));
        const time = `${Math.round(result.durationMs)} ms`;
        if (result.timedOut) lines.push(`Stopped: it was still running after ${seconds} s.`);
        else if (result.stopped) lines.push(`Stopped by the user after ${time}.`);
        else if (result.error) {
          lines.push(`Failed${result.line ? ` at line ${result.line}` : ''}: ${result.error}`);
        } else lines.push(`Done in ${time}.`);
        const text = lines.join('\n');
        if (result.error || result.stopped) throw new Error(text);
        return text;
      },
    },
    {
      name: 'record_virtual_card',
      title: 'Record a virtual card',
      description:
        'Saves a card as a virtual card that replays it: every command the card has answered since it went in the reader (from you, the user, scripts and the explorer; see get_trace) becomes a rule. ' +
        'So read what matters first, with explore_card or transmit. Returns the id to give insert_virtual_card. A card saved before under the same name is replaced.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'What to call the virtual card.' },
          ...READER_ARG,
        },
        required: ['name'],
      },
      readOnly: false,
      call: async (args) => {
        const name = text(args, 'name');
        const reader = cardIn(args);
        const exchanges = sessionExchanges(devices.getTrace(), reader.card.session);
        if (!exchanges.length) {
          throw new Error(
            `The card in ${reader.name} has answered nothing yet, so there is nothing to record. Read it first, with explore_card or transmit.`,
          );
        }
        const definition = recordVirtualCard({
          name,
          atr: reader.card.atr,
          interface: parseAtr(fromHex(reader.card.atr)).contactless ? 'contactless' : 'contact',
          exchanges,
          description: `Recorded from ${reader.name} on ${new Date().toLocaleString()}`,
        });
        const id = await workspace.saveCard(definition);
        ctx.workspaceChanged();
        const rules = definition.model.kind === 'apdu' ? definition.model.rules.length : 0;
        return `Saved "${name}" as ${id}: ${rules} rules from ${exchanges.length} exchanges.`;
      },
    },
    {
      name: 'decode_tlv',
      title: 'Decode BER-TLV',
      description:
        'Parses bytes as BER-TLV and names the tags from the EMV and ISO 7816 dictionaries, decoding values where it can. Needs no card.',
      inputSchema: HEX_ARG('The TLV bytes in hex.'),
      readOnly: true,
      call: async (args) => outline(new NodeFactory().tlv(fromHex(text(args, 'hex')))),
    },
    {
      name: 'decode_atr',
      title: 'Decode an ATR',
      description:
        'Explains an Answer To Reset byte by byte: convention, protocols, historical bytes, and the card type for contactless cards. Needs no card.',
      inputSchema: HEX_ARG('The ATR in hex.'),
      readOnly: true,
      call: async (args) => {
        const atr = parseAtr(fromHex(text(args, 'hex')));
        return [
          atr.summary,
          ...atr.fields.map(
            (f) =>
              `  ${f.name} ${toHex(atr.bytes.subarray(f.offset, f.offset + f.length))}: ${f.description}`,
          ),
          ...atr.errors.map((e) => `  Problem: ${e}`),
        ].join('\n');
      },
    },
    {
      name: 'decode_ndef',
      title: 'Decode an NDEF message',
      description:
        'Parses an NFC Forum NDEF message into its records (URI, text, MIME, smart poster). Needs no card.',
      inputSchema: HEX_ARG('The NDEF message in hex, without the Type 2 tag TLV wrapper.'),
      readOnly: true,
      call: async (args) => {
        const { records, error } = parseNdefMessage(fromHex(text(args, 'hex')));
        const lines = records.flatMap((r) => ndefLines(r, 0));
        if (error) lines.push(`Problem: ${error}`);
        return lines.join('\n') || 'No records.';
      },
    },
  ];
}

// ---- arguments

function text(args: Record<string, unknown>, key: string): string {
  const value = optionalText(args, key);
  if (value === undefined) throw new Error(`"${key}" is required`);
  return value;
}

function optionalText(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new Error(`"${key}" must be text`);
  return value.trim();
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new Error(`"${key}" must be true or false`);
  return value;
}

function optionalInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`"${key}" must be a whole number`);
  }
  return value;
}

// ---- text for the agent

function readerLine(reader: ReaderInfo): string {
  const head = `${reader.id}  "${reader.name}" (${reader.kind === 'pcsc' ? 'hardware' : 'virtual'})`;
  const card = reader.card;
  if (!card) return `${head}: no card`;
  const what = card.virtualName ? `${card.virtualName}, ` : '';
  return `${head}: ${what}ATR ${card.atr}, ${parseAtr(fromHex(card.atr)).summary}`;
}

function readerList(readers: ReaderInfo[]): string {
  return `Readers:\n${readers.map(readerLine).join('\n')}`;
}

/** An explorer tree as indented lines: "tag label: value". */
function outline(nodes: ExplorerNode[], depth = 0): string {
  return nodes
    .map((n) => {
      const label = n.tag ? `${n.tag} ${n.label}` : n.label;
      const line = `${'  '.repeat(depth)}${label}${n.value ? `: ${n.value}` : ''}`;
      return n.children?.length ? `${line}\n${outline(n.children, depth + 1)}` : line;
    })
    .join('\n');
}

function traceLine(entry: TraceEntry): string {
  if (entry.type === 'pcsc-error')
    return `#${entry.id} ${clock(entry.at)} PC/SC error: ${entry.message}`;
  if (entry.type === 'event') {
    const atr = entry.atr ? `, ATR ${entry.atr}` : '';
    return `#${entry.id} ${clock(entry.at)} ${entry.readerName}: ${entry.event}${atr}`;
  }
  const { name, detail } = describeCommand(fromHex(entry.command));
  const answer = entry.response ?? `failed: ${entry.error ?? 'no response'}`;
  return (
    `#${entry.id} ${clock(entry.startedAt)} ${entry.readerName} [${entry.source}] ` +
    `${detail ? `${name} ${detail}` : name}\n  > ${withoutSecret(entry)}\n  < ${answer}`
  );
}

/**
 * The command of a trace entry, without the PIN or key in one the agent didn't send itself. The
 * user may have typed a real PIN at the console, and what an agent reads leaves this computer.
 */
function withoutSecret(entry: ExchangeEntry): string {
  const command = fromHex(entry.command);
  if (entry.source === 'mcp' || command.length <= 5) return entry.command;
  const [cla, ins] = [command[0]!, command[1]!];
  const secret =
    cla === 0xff
      ? ins === 0x82 // LOAD KEY
      : ins === 0x20 || // VERIFY
        ins === 0x21 ||
        ins === 0x24 || // CHANGE REFERENCE DATA
        ins === 0x2c; // RESET RETRY COUNTER
  if (!secret) return entry.command;
  return `${toHex(command.subarray(0, 4))} (${command.length - 4} bytes hidden: a PIN or key not sent by you)`;
}

/** Time of day, UTC, to the millisecond. */
function clock(at: number): string {
  return new Date(at).toISOString().slice(11, 23);
}

function ndefLines(record: NdefRecord, depth: number): string[] {
  const d = record.decoded;
  const indent = '  '.repeat(depth);
  switch (d.kind) {
    case 'uri':
      return [`${indent}URI: ${d.uri}`];
    case 'text':
      return [`${indent}Text (${d.lang}): ${d.text}`];
    case 'mime':
      return [`${indent}${d.mime}: ${d.text ?? shortHex(record.payload)}`];
    case 'smart-poster':
      return [`${indent}Smart poster:`, ...d.records.flatMap((r) => ndefLines(r, depth + 1))];
    default:
      return [`${indent}${`${record.tnfName} ${record.type}`.trim()}: ${toHex(record.payload)}`];
  }
}
