import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromHex } from '@shared/hex';
import type { AgentScriptRequest, AgentScriptResult, ExchangeEntry } from '@shared/types';
import { DeviceManager, type Smartcard } from '../devices';
import { Workspace } from '../workspace';
import { McpService } from './service';

vi.stubEnv('CARDSPY_PCSC', 'on');

const ATR = '3B8F8001804F0CA000000306030001000000006A';

/** Stands in for smartcard's Devices, to put a card in a hardware reader. */
class FakeDevices extends EventEmitter {
  start(): void {}
  stop(): void {}
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A running MCP service on a free port, with a hardware reader "R" holding a card. */
async function setup() {
  const pcsc = new FakeDevices();
  const smartcard = {
    Devices: class {
      constructor() {
        return pcsc;
      }
    },
    SCARD_SHARE_SHARED: 2,
    SCARD_PROTOCOL_T0: 1,
    SCARD_PROTOCOL_T1: 2,
    SCARD_RESET_CARD: 1,
    SCARD_UNPOWER_CARD: 2,
  } as unknown as Smartcard;
  const devices = new DeviceManager(async () => smartcard);
  await devices.start();
  const sent: string[] = [];
  pcsc.emit('reader-attached', { name: 'R' });
  pcsc.emit('card-inserted', {
    reader: { name: 'R' },
    card: {
      atr: Buffer.from(fromHex(ATR)),
      protocol: 2,
      transmit: async (command: Buffer) => {
        sent.push(command.toString('hex').toUpperCase());
        return Buffer.from([0x90, 0x00]);
      },
    },
  });

  const dir = await mkdtemp(join(tmpdir(), 'card-spy-mcp-'));
  cleanups.push(() => rm(dir, { recursive: true }));
  const workspace = new Workspace(join(dir, 'workspace'));
  await workspace.init();
  const file = join(dir, 'mcp.json');
  const workspaceChanged = vi.fn();
  const runScript = vi.fn(
    async (_request: Omit<AgentScriptRequest, 'id'>): Promise<AgentScriptResult> => ({
      output: [{ text: 'hello', level: 'info' }],
      durationMs: 12.4,
    }),
  );
  const service = new McpService({
    devices,
    workspace,
    workspaceChanged,
    runScript,
    file,
    version: '1.2.3',
  });
  cleanups.push(() => service.stop());
  await service.start();
  // Port 0 takes a free one; the default could belong to a running Card Spy.
  const saved = JSON.parse(await readFile(file, 'utf8'));
  await service.stop();
  await writeFile(file, JSON.stringify({ ...saved, enabled: true, port: 0 }));
  const status = await service.start();

  let nextId = 1;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(status.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${status.token}`,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const rpc = async (method: string, params?: unknown) => {
    const response = await post({ jsonrpc: '2.0', id: nextId++, method, params });
    return (await response.json()) as { result?: any; error?: { code: number; message: string } };
  };
  /** Calls a tool and returns its text, and whether it was an error. */
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { result } = await rpc('tools/call', { name, arguments: args });
    return { text: result.content[0].text as string, isError: result.isError === true };
  };
  return { devices, service, status, file, sent, post, rpc, call, workspaceChanged, runScript };
}

describe('MCP server', () => {
  it('stays off until it is turned on, and keeps its token between runs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'card-spy-mcp-'));
    cleanups.push(() => rm(dir, { recursive: true }));
    const options = {
      devices: new DeviceManager(),
      workspace: new Workspace(dir),
      workspaceChanged: () => {},
      runScript: async () => ({ output: [], durationMs: 0 }),
      file: join(dir, 'mcp.json'),
      version: '1.2.3',
    };
    const first = await new McpService(options).start();
    expect(first).toMatchObject({ enabled: false, running: false, allowWrites: false });
    expect(first.token.length).toBeGreaterThanOrEqual(32);
    if (process.platform !== 'win32') {
      expect((await stat(options.file)).mode & 0o777).toBe(0o600);
    }
    const second = await new McpService(options).start();
    expect(second.token).toBe(first.token);
  });

  it('answers initialize with the version asked for, or its newest', async () => {
    const { rpc } = await setup();
    const known = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    expect(known.result).toMatchObject({
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'card-spy', version: '1.2.3' },
    });
    const unknown = await rpc('initialize', { protocolVersion: '1999-01-01' });
    expect(unknown.result.protocolVersion).toBe('2025-11-25');
  });

  it('accepts notifications, and names methods it lacks', async () => {
    const { post, rpc } = await setup();
    const notified = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notified.status).toBe(202);
    expect((await rpc('ping')).result).toEqual({});
    expect((await rpc('resources/list')).error?.code).toBe(-32601);
    expect((await rpc('tools/call', { name: 'nope' })).error?.code).toBe(-32602);
  });

  it('turns away requests without the token, from a web page, or for another host', async () => {
    const { post, status } = await setup();
    const body = { jsonrpc: '2.0', id: 1, method: 'ping' };
    expect((await post(body, { Authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await post(body, { Authorization: '' })).status).toBe(401);
    expect((await post(body, { Origin: 'https://example.com' })).status).toBe(403);
    // fetch sets Host itself, so this one goes by hand: a page whose domain points here.
    const rebound = await new Promise<number>((resolve, reject) => {
      const { port } = new URL(status.url);
      const req = request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST' }, (res) =>
        resolve(res.statusCode ?? 0),
      );
      req.setHeader('Host', 'evil.example');
      req.setHeader('Authorization', `Bearer ${status.token}`);
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
    expect(rebound).toBe(403);
    const get = await fetch(status.url, { headers: { Authorization: `Bearer ${status.token}` } });
    expect(get.status).toBe(405);
    expect((await post(body)).status).toBe(200);
  });

  it('lists its tools with schemas', async () => {
    const { rpc } = await setup();
    const { tools } = (await rpc('tools/list')).result;
    expect(tools.map((t: { name: string }) => t.name)).toEqual([
      'list_readers',
      'transmit',
      'reset_card',
      'explore_card',
      'get_trace',
      'list_virtual_cards',
      'insert_virtual_card',
      'eject_virtual_card',
      'script_api',
      'run_script',
      'record_virtual_card',
      'decode_tlv',
      'decode_atr',
      'decode_ndef',
    ]);
    for (const tool of tools) expect(tool.inputSchema.type).toBe('object');
    // Exploring moves a payment card's transaction counter, so a client should ask first.
    const hints = Object.fromEntries(
      tools.map((t: { name: string; annotations: { readOnlyHint: boolean } }) => [
        t.name,
        t.annotations.readOnlyHint,
      ]),
    );
    expect(hints).toMatchObject({ explore_card: false, list_readers: true, get_trace: true });
  });

  it('works a virtual card: insert, send, explore, read the trace', async () => {
    const { call, devices } = await setup();
    expect((await call('list_virtual_cards')).text).toContain('builtin:0  Demo Visa');
    const inserted = await call('insert_virtual_card', { id: 'builtin:0' });
    expect(inserted.text).toContain('Demo Visa');

    const select = await call('transmit', {
      reader: 'Virtual Reader',
      apdu: '00 A4 04 00 0E 31 50 41 59 2E 53 59 53 2E 44 44 46 30 31 00',
    });
    expect(select.isError).toBe(false);
    expect(select.text).toContain('SELECT by DF name 1PAY.SYS.DDF01');
    expect(select.text).toContain('SW 9000');
    expect(select.text).toContain('84 Dedicated File (DF) Name: 1PAY.SYS.DDF01');

    const explored = await call('explore_card', { reader: 'virtual:0' });
    expect(explored.text).toContain('Payment (EMV)');
    expect(explored.text).toContain('5A Application Primary Account Number (PAN)');

    const exchanges = devices.getTrace().filter((e): e is ExchangeEntry => e.type === 'exchange');
    expect(exchanges.length).toBeGreaterThan(5);
    expect(exchanges.every((e) => e.source === 'mcp')).toBe(true);

    const trace = await call('get_trace', { limit: 2 });
    expect(trace.text).toContain('earlier entries not shown');
    expect(trace.text).toContain('[mcp]');

    expect((await call('eject_virtual_card')).text).toBe('The virtual reader is empty.');
  });

  it('takes a virtual card written by the agent, and lets it be written to', async () => {
    const { call } = await setup();
    const inserted = await call('insert_virtual_card', {
      definition: {
        format: 'card-spy/virtual-card',
        version: 1,
        name: 'Made up',
        atr: '3B00',
        model: { kind: 'apdu', rules: [{ command: '00D6*', response: '9000' }] },
      },
    });
    expect(inserted.text).toContain('Made up');
    const write = await call('transmit', { reader: 'virtual:0', apdu: '00D6000002CAFE' });
    expect(write).toMatchObject({ isError: false });
    expect(write.text).toContain('SW 9000');
    expect((await call('insert_virtual_card', { definition: { name: 'x' } })).isError).toBe(true);
  });

  it('records a card as a virtual card that answers the same', async () => {
    const { call, workspaceChanged } = await setup();
    await call('insert_virtual_card', { id: 'builtin:1' });
    const empty = await call('record_virtual_card', { name: 'Copy', reader: 'virtual:0' });
    expect(empty.isError).toBe(true);
    expect(empty.text).toContain('has answered nothing yet');
    expect(workspaceChanged).not.toHaveBeenCalled();

    const original = (await call('explore_card', { reader: 'virtual:0' })).text;
    const saved = await call('record_virtual_card', { name: 'Copy', reader: 'virtual:0' });
    expect(saved.text).toMatch(/^Saved "Copy" as Copy\.json: \d+ rules from \d+ exchanges\.$/);
    expect(workspaceChanged).toHaveBeenCalledOnce();
    expect((await call('list_virtual_cards')).text).toContain('Copy.json  Copy');

    await call('insert_virtual_card', { id: 'Copy.json' });
    expect((await call('explore_card', { reader: 'virtual:0' })).text).toBe(original);
  });

  it('describes the script API, and names the workspace scripts', async () => {
    const { call } = await setup();
    const api = (await call('script_api')).text;
    expect(api).toContain('declare const card: {');
    expect(api).toContain('run_script runs by name: aid-scan.ts, hello.ts, read-emv.ts');
  });

  it('runs a script against a card, from code or by name', async () => {
    const { call, runScript, devices } = await setup();
    const ran = await call('run_script', { code: "log('hello')", timeout_seconds: 5 });
    expect(ran).toEqual({ text: 'hello\nDone in 12 ms.', isError: false });
    const r = devices.listReaders().find((reader) => reader.name === 'R')!;
    expect(runScript).toHaveBeenLastCalledWith({
      name: 'agent script',
      code: "log('hello')",
      reader: r,
      session: r.card!.session,
      timeoutMs: 5000,
    });

    await call('run_script', { name: 'hello.ts', timeout_seconds: 9999 });
    expect(runScript.mock.lastCall![0]).toMatchObject({ name: 'hello.ts', timeoutMs: 300_000 });
    expect(runScript.mock.lastCall![0].code).toContain('card.');

    const missing = await call('run_script', { name: 'nope.ts' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('No script "nope.ts" in the workspace. There: aid-scan.ts');
    for (const args of [{}, { code: 'x', name: 'hello.ts' }]) {
      expect((await call('run_script', args)).text).toBe('Give either "code" or "name"');
    }
    expect(runScript).toHaveBeenCalledTimes(2);
  });

  it('reports a script that failed, timed out or was stopped as an error, with its output', async () => {
    const { call, runScript } = await setup();
    const output = [
      { text: 'one', level: 'info' as const },
      { text: 'two', level: 'error' as const },
    ];
    runScript.mockResolvedValueOnce({ output, error: 'Boom', line: 3, durationMs: 5 });
    expect(await call('run_script', { code: 'x' })).toEqual({
      text: 'one\nerror: two\nFailed at line 3: Boom',
      isError: true,
    });
    runScript.mockResolvedValueOnce({ output: [], stopped: true, timedOut: true, durationMs: 5 });
    expect((await call('run_script', { code: 'x', timeout_seconds: 2 })).text).toBe(
      'Stopped: it was still running after 2 s.',
    );
    runScript.mockResolvedValueOnce({ output: [], stopped: true, durationMs: 40 });
    expect(await call('run_script', { code: 'x' })).toEqual({
      text: 'Stopped by the user after 40 ms.',
      isError: true,
    });
    runScript.mockRejectedValueOnce(new Error('Card Spy has no window open'));
    expect((await call('run_script', { code: 'x' })).isError).toBe(true);
  });

  it("holds a script's commands to the same limits as transmit", async () => {
    const { service } = await setup();
    const verify = '0020008008241234FFFFFFFFFF';
    expect(() => service.guard('pcsc:R', '00B2010C00')).not.toThrow();
    expect(() => service.guard('pcsc:R', verify)).toThrow(/^Not sent: VERIFY can change the card/);
    expect(() => service.guard('virtual:0', verify)).not.toThrow();
    await service.configure({ allowWrites: true });
    expect(() => service.guard('pcsc:R', verify)).not.toThrow();
  });

  it('sends only reads to a real card', async () => {
    const { call, sent } = await setup();
    const read = await call('transmit', { reader: 'R', apdu: '00B2010C00' });
    expect(read.isError).toBe(false);
    const verify = await call('transmit', { reader: 'R', apdu: '0020008008241234FFFFFFFFFF' });
    expect(verify.isError).toBe(true);
    expect(verify.text).toMatch(/^Not sent: VERIFY can change the card, and R holds a real card/);
    expect(sent).toEqual(['00B2010C00']);
    expect((await call('list_readers')).text).toContain('read-only');
  });

  it('sends anything to a real card once the user allows it, without a restart', async () => {
    const { call, sent, service } = await setup();
    await service.configure({ allowWrites: true });
    const verify = await call('transmit', { reader: 'R', apdu: '0020008008241234FFFFFFFFFF' });
    expect(verify.isError).toBe(false);
    expect(sent).toEqual(['0020008008241234FFFFFFFFFF']);
    await service.configure({ allowWrites: false });
    expect((await call('transmit', { reader: 'R', apdu: '00D6000002CAFE' })).isError).toBe(true);
  });

  it('forgets that writes were allowed when the app starts again', async () => {
    const { service, file, devices } = await setup();
    await service.configure({ allowWrites: true });
    expect(await readFile(file, 'utf8')).not.toContain('allowWrites');
    await service.stop();
    const again = new McpService({
      devices,
      workspace: new Workspace(join(file, '..', 'workspace')),
      workspaceChanged: () => {},
      runScript: async () => ({ output: [], durationMs: 0 }),
      file,
      version: '1.2.3',
    });
    cleanups.push(() => again.stop());
    expect(await again.start()).toMatchObject({ enabled: true, running: true, allowWrites: false });
  });

  it('hides a PIN the user sent from an agent reading the trace', async () => {
    const { call, devices, service } = await setup();
    const session = devices.listReaders().find((r) => r.name === 'R')!.card!.session;
    const pin = '0020008008241234FFFFFFFFFF';
    await devices.transmit('pcsc:R', session, pin, 'console');
    await devices.transmit('pcsc:R', session, '00B2010C00', 'console');
    const trace = (await call('get_trace')).text;
    expect(trace).not.toContain('241234');
    expect(trace).toContain('> 00200080 (9 bytes hidden: a PIN or key not sent by you)');
    expect(trace).toContain('> 00B2010C00');

    // Its own it may see: it knows it already.
    await service.configure({ allowWrites: true });
    await call('transmit', { reader: 'R', apdu: pin });
    expect((await call('get_trace', { limit: 1 })).text).toContain(`> ${pin}`);
  });

  it('picks the only reader with a card, and asks which when there are two', async () => {
    const { call } = await setup();
    expect((await call('transmit', { apdu: '00B2010C00' })).isError).toBe(false);
    await call('insert_virtual_card', { id: 'builtin:1' });
    const unsure = await call('transmit', { apdu: '00B2010C00' });
    expect(unsure.isError).toBe(true);
    expect(unsure.text).toContain('Several readers hold a card');
    expect((await call('transmit', { reader: 'nope', apdu: '00B2010C00' })).text).toContain(
      'No reader "nope"',
    );
    expect((await call('transmit', { reader: 'R', apdu: 'zz' })).isError).toBe(true);
  });

  it('decodes without a card', async () => {
    const { call } = await setup();
    expect((await call('decode_tlv', { hex: '6F0A8408A000000003101001' })).text).toContain(
      '84 Dedicated File (DF) Name',
    );
    expect((await call('decode_atr', { hex: ATR })).text).toContain('TS 3B: Direct convention');
    const ndef = await call('decode_ndef', { hex: 'D1010B5504676974687562' + '2E636F6D' });
    expect(ndef.text).toBe('URI: https://github.com');
  });

  it('stops listening when turned off', async () => {
    const { service, status, post } = await setup();
    const off = await service.configure({ enabled: false });
    expect(off).toMatchObject({ enabled: false, running: false });
    await expect(post({ jsonrpc: '2.0', id: 1, method: 'ping' })).rejects.toThrow();
    expect(status.running).toBe(true);
  });

  it('says so when its port is taken', async () => {
    const { status, file, devices } = await setup();
    const port = Number(new URL(status.url).port);
    const dir = await mkdtemp(join(tmpdir(), 'card-spy-mcp-'));
    cleanups.push(() => rm(dir, { recursive: true }));
    const other = join(dir, 'mcp.json');
    await writeFile(other, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), port }));
    const second = new McpService({
      devices,
      workspace: new Workspace(dir),
      workspaceChanged: () => {},
      runScript: async () => ({ output: [], durationMs: 0 }),
      file: other,
      version: '1.2.3',
    });
    expect(await second.start()).toMatchObject({
      enabled: true,
      running: false,
      error: `Port ${port} is in use by another program`,
    });
  });
});
