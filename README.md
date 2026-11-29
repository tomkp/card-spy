<p align="center"><img src="build/icon.svg" alt="" width="128" height="128"></p>

# Card Spy

A smartcard and NFC IDE for the desktop. **[Download](https://tomkp.github.io/card-spy/#download)** for macOS, Windows or Linux, or see the [website](https://tomkp.github.io/card-spy/).

<picture>
  <source srcset="site/screenshots/explorer-dark.webp" media="(prefers-color-scheme: dark)">
  <img src="site/screenshots/explorer-light.webp" alt="Card Spy exploring a payment card: applications and records in a tree, a record decoded in the inspector, and the trace of every APDU.">
</picture>

- **APDU workbench**: send APDUs from a console, and see every exchange in a trace with the command named, the status word explained and the response decoded as TLV.
- **Card explorer**: one click reads what Card Spy understands from a card: the ATR byte by byte, EMV payment applications (PSE/PPSE, FCI, GET PROCESSING OPTIONS, every AFL record, GET DATA, the transaction log), NFC Forum Type 2 tag memory and NDEF, and well-known applications such as PIV, OpenPGP and FIDO.
- **Scripts**: TypeScript with completions for the card API, run against the selected reader. You can step APDU by APDU, with the current line highlighted.
- **Virtual cards**: simulated cards in a virtual reader, so you can work without hardware. Record any session with a real card and replay it later.
- **AI agents**: a built-in [MCP server](#use-it-from-an-ai-agent) lets an agent such as Claude Code send APDUs, explore cards and run scripts on your readers, with real cards kept read-only.
- **NFC**: contactless readers (ACR122U, ACR1252U and others) work through PC/SC. Contactless smart cards take ordinary APDUs, and memory tags (NTAG, MIFARE Ultralight) take the reader's `FF` pseudo-APDUs.

## Run it from source

```bash
npm install
npm run dev        # development, with hot reload
npm run build      # production build into out/
npm start          # run the production build
npm run checks     # typecheck, format check, tests
```

PC/SC readers are found through [`smartcard`](https://github.com/tomkp/smartcard). On Linux, install `pcscd` and `libpcsclite-dev` first.

Scripts and virtual cards live in a workspace folder, by default `~/Documents/Card Spy`. Override it with `CARDSPY_WORKSPACE=/some/path`. The folder holds:

```
scripts/*.ts      your scripts (the examples are copied here on first run)
cards/*.json      virtual cards you've recorded or written
```

## Use it from an AI agent

Card Spy has a [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server, so an agent such as Claude Code can use your readers. Everything it sends shows in the trace beside your own commands, tagged `mcp`. It is in Card Spy 3.1 and later.

<picture>
  <source srcset="site/screenshots/mcp-dark.webp" media="(prefers-color-scheme: dark)">
  <img src="site/screenshots/mcp-light.webp" alt="A card explored by hand, then commands from an agent in the same trace, tagged mcp, with one of them decoded in the inspector.">
</picture>

Things to ask it:

- What's on this card?
- Which applications does it have, and how do their records differ?
- Write a script that reads every record and lists the tags it finds, and run it.
- Why did my last SELECT come back 6A82?
- Record this card, so I can carry on without the reader.
- Make a virtual card that answers like a PIV card, and test my script against it.

### Set it up

1. **Turn it on.** Click **MCP** in the status bar and tick *Let agents on this computer connect*. It is off until you do.
2. **Tell your agent.** The dialog shows a command that adds Card Spy to Claude Code; copy it and run it in a terminal. It looks like this, with your own token:

   ```bash
   claude mcp add --transport http card-spy http://127.0.0.1:7816/mcp --header "Authorization: Bearer <token>"
   ```

   Any other client that speaks MCP over HTTP needs the same URL and `Authorization` header.
3. **Ask.** Start a new session, put a card in a reader or insert a virtual one, and ask what's on it.

Card Spy has to be running for the agent to reach it.

<picture>
  <source srcset="site/screenshots/mcp-dialog-dark.webp" media="(prefers-color-scheme: dark)">
  <img src="site/screenshots/mcp-dialog-light.webp" width="520" alt="The MCP dialog: a tick box to let agents connect, another to allow commands that can change a real card, and the command that adds Card Spy to Claude Code.">
</picture>

### What an agent can do

| Tool | What it does |
| --- | --- |
| `list_readers` | Lists the readers, with the ATR of the card in each |
| `transmit` | Sends one APDU and returns the response, its status word explained and its data decoded as TLV |
| `reset_card` | Resets the card, warm or cold |
| `explore_card` | Reads everything Card Spy understands from a card, as the Explore button does |
| `get_trace` | Reads the trace: your commands, scripts, the explorer and its own |
| `script_api`, `run_script` | Gives the script API, and runs a script from code or by its name in the workspace |
| `list_virtual_cards`, `insert_virtual_card`, `eject_virtual_card` | Works the virtual reader, with a card from the workspace or one the agent writes |
| `record_virtual_card` | Saves what a card has answered as a virtual card |
| `decode_tlv`, `decode_atr`, `decode_ndef` | Decode bytes without a card |

### What keeps it safe

- **Real cards are read-only.** A command that could change a card in a hardware reader (VERIFY with a PIN, a write, GENERATE AC, anything Card Spy doesn't know) isn't sent unless you tick *Allow commands that can change a card* in the dialog, which lasts until Card Spy is closed. Virtual cards take any command.
- **GET PROCESSING OPTIONS is let through**, as little can be read from a payment card without it. It advances the card's transaction counter by one, and exploring a card sends it once per payment application, just as the Explore button does.
- **Only on your computer.** The server listens on `127.0.0.1:7816`, a request needs the token from the dialog, and web pages are turned away.
- **Scripts run in the app like your own.** An agent's script shows its output in the Output panel, **Stop** ends it, and its commands are held to the same read-only rule. A script can make network requests.
- **What an agent reads leaves your computer.** A card number or a name it reads goes to the company that runs its model. A PIN or key in a command you sent yourself is hidden from an agent that reads the trace.

Whether it is on, the token and the port are in `mcp.json` in the app's data folder (`~/Library/Application Support/Card Spy` on macOS); change `port` there if 7816 is taken.

## Updates

An installed copy keeps itself up to date. It looks on GitHub for a new release shortly after it starts and every six hours after that, downloads one in the background, and installs it when you quit. The status bar says when a version is ready, and clicking it restarts into it straight away. **Check for Updates…** is in the Card Spy menu on macOS and the Help menu elsewhere.

A `.deb` install can't replace itself, so there the status bar links to the download instead. A copy run from source doesn't check at all.

## Releases and the website

Releases are built by GitHub Actions when a version tag is pushed; [RELEASING.md](RELEASING.md) has the steps and the one-time signing setup. The website is `site/`, published by the Pages workflow. Its screenshots come from `npm run build && npm run screenshots`, which uses only the demo virtual cards. Quit Card Spy first: one scene turns the MCP server on, on its usual port. The app icon is `build/icon.svg`; run `npm run icons` after changing it.

## Layout

```
src/shared/        pure TypeScript, no Node or DOM: runs in main, renderer and the script worker
  hex, apdu, sw, tlv, dol, atr, ndef, aids, tags/emv   decoders and dictionaries
  commands, exchange, emv-flow                         building and sending common commands
  explorer/                                            card exploration, producing a tree
  virtual/                                             virtual card format, simulator, recorder, demo cards
src/main/          Electron main: readers (PC/SC + virtual), trace, workspace files, updates, IPC
src/preload/       the `window.cardspy` bridge (sandboxed, context-isolated)
src/renderer/      React UI, Monaco editor, script runner (a web worker per run)
examples/          example scripts, type-checked against the script API
```

Every APDU goes through the main process one at a time per reader, and is recorded in the trace with its source (`console`, `explorer` or `script`). 61xx/6Cxx handling happens above the transport, so GET RESPONSE shows up in the trace as an exchange of its own.

Each command is for one card, not just a reader. When the card is removed, or reconnected after a PC/SC service outage, commands still queued for it fail, and a script or exploration using it stops, instead of carrying on with whatever card is in the reader now.

## Scripts

Scripts are TypeScript modules with top-level `await`, run in a sandboxed worker. The globals are declared in [`script-globals.d.ts`](src/renderer/src/scripting/script-globals.d.ts), which is also what the editor uses for completions:

```ts
const fci = (await card.select('A0000000031010')).expectOk();
log(fci.tlv()); // printed as a tree, with tag names

const gpo = await card.send({ cla: 0x80, ins: 0xa8, p1: 0, p2: 0,
  data: tlv.encode('83', emv.buildDol(fci.find('9F38')?.value ?? new Uint8Array())), le: 0 });
for (const { sfi, first, last } of emv.parseGpo(gpo.data).afl) { /* card.readRecord(sfi, n) … */ }
```

| Key | Action |
| --- | --- |
| ⌘↩ / Ctrl+Enter | Run the script |
| F10 | Step: pause before each APDU |
| F5 | Run, or continue when paused |
| Shift+F5 | Stop |
| ⌘S | Save |
| ⌘E | Explore the card |
| ⌘K | Focus the APDU console |

## Virtual cards

A virtual card is JSON. An `apdu` card is an ordered list of rules. `??` matches any byte, and a trailing `*` matches the rest. `state` and `next` let the same command answer differently depending on which application is selected:

```json
{
  "format": "card-spy/virtual-card",
  "version": 1,
  "name": "My card",
  "atr": "3B6800000073C84012009000",
  "model": {
    "kind": "apdu",
    "rules": [
      { "command": "00A4040007A000000003101000", "response": "6F…9000", "next": "visa" },
      { "command": "00B2010C00", "state": "visa", "response": "70…9000" },
      { "command": "80A80000*", "state": "visa", "response": "77…9000" }
    ],
    "fallback": "6D00"
  }
}
```

A `memory` card simulates a Type 2 tag behind a contactless reader, built from a memory image (`uid`, `pageSize`, `memory`).

**Save as virtual card** in the trace records the current card's session in this format. Commands whose data comes from the terminal (GET PROCESSING OPTIONS, GENERATE AC, authentication) are recorded as patterns, so a replay still answers them when the amounts or random numbers change.
