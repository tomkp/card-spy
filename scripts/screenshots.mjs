// Takes the website's screenshots (site/screenshots) from the built app, using only the demo virtual
// cards: hardware readers are switched off and the workspace is a fresh temporary folder, so nothing
// from a real card can appear. Run `npm run build` first. Images are resized and encoded as WebP by
// the app's own Chromium, so no image tools are needed.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';

const root = new URL('..', import.meta.url).pathname;
const outDir = join(root, 'site/screenshots');
const MAX_WIDTH = 2000;

// The MCP scene shows the server's address, so it has to be on its usual port, and the token in
// the picture is this made-up one rather than anybody's.
const MCP_PORT = 7816;
const MCP_TOKEN = 'the-token-Card-Spy-made-for-you';

/** Calls one of the app's MCP tools, as an agent would. */
async function agent(name, args = {}) {
  const response = await fetch(`http://127.0.0.1:${MCP_PORT}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MCP_TOKEN}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const { result } = await response.json();
  if (!result || result.isError) throw new Error(`${name}: ${result?.content[0].text ?? response.status}`);
}

const portInUse = await new Promise((resolve) => {
  const socket = connect(MCP_PORT, '127.0.0.1');
  socket.once('connect', () => resolve(true)).once('error', () => resolve(false));
  socket.once('close', () => socket.destroy());
});
if (portInUse) {
  throw new Error(`Port ${MCP_PORT} is in use: quit Card Spy (or what else has it) and run this again.`);
}

async function scenes(theme) {
  const workspace = mkdtempSync(join(tmpdir(), 'card-spy-shots-'));
  const userData = mkdtempSync(join(tmpdir(), 'card-spy-shots-data-'));
  writeFileSync(
    join(userData, 'mcp.json'),
    JSON.stringify({ enabled: true, token: MCP_TOKEN, port: MCP_PORT }),
  );
  const app = await electron.launch({
    executablePath: electronPath,
    // A fresh settings folder too, so the pictures don't depend on this machine's (MCP on or off).
    args: [root, `--user-data-dir=${userData}`],
    cwd: root,
    env: { ...process.env, CARDSPY_WORKSPACE: workspace, CARDSPY_PCSC: 'off' },
  });
  const win = await app.firstWindow();
  await win.emulateMedia({ colorScheme: theme });
  await win.waitForSelector('.titlebar');
  await win.waitForTimeout(500);

  // The whole window, or just the element `only` matches.
  const shot = async (name, only) => {
    await win.mouse.move(5, 5); // no hover effects in the picture
    await win.waitForTimeout(400);
    const png = await (only ? win.locator(only) : win).screenshot();
    const webp = await win.evaluate(
      async ({ data, maxWidth }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${data}`;
        await img.decode();
        const scale = Math.min(1, maxWidth / img.naturalWidth);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.naturalWidth * scale);
        canvas.height = Math.round(img.naturalHeight * scale);
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/webp', 0.9).split(',')[1];
      },
      { data: png.toString('base64'), maxWidth: MAX_WIDTH },
    );
    const file = join(outDir, `${name}-${theme}.webp`);
    writeFileSync(file, Buffer.from(webp, 'base64'));
    console.log('wrote', file.replace(root, ''));
  };

  // 1. Explorer: the demo Visa, with a record's TLV decoded in the inspector.
  await win.click('.panel.side .list-item:has-text("Demo Visa Debit")');
  await win.click('button:has-text("Explore card")');
  await win.waitForSelector('.tree-row:has-text("Transaction log")');
  await win.click('.tree-row:has-text("SFI 2 · record 1") .twisty');
  await win.click('.tree-row:has-text("SFI 2 · record 1")');
  await shot('explorer');

  // 2. Console: a SELECT, its GET RESPONSE selected and decoded.
  await win.fill('#console-input', 'select A0000000031010');
  await win.press('#console-input', 'Enter');
  await win.waitForSelector('.console-result');
  await shot('console');

  // 3. Script: read-emv.ts paused part-way through in step mode.
  await win.click('.panel.side .list-item:has-text("read-emv.ts")');
  await win.waitForSelector('.monaco-editor');
  await win.waitForTimeout(1500);
  await win.click('.titlebar button:has-text("Step")');
  for (let i = 0; i < 9; i++) {
    await win.waitForSelector('.pause-banner');
    await win.click('.pause-banner button:has-text("Step")');
    await win.waitForTimeout(150);
  }
  await win.waitForSelector('.pause-banner');
  await shot('script');
  await win.click('.pause-banner button:has-text("Stop")');

  // 4. NFC: the demo NTAG215 and its NDEF records.
  await win.click('.panel.side .list-item:has-text("Demo NTAG215")');
  await win.click('.tab:has-text("Explorer")');
  await win.click('button:has-text("Explore card")');
  await win.waitForSelector('.tree-row:has-text("NDEF message")');
  await win.click('.tree-row:has-text("NDEF message")');
  await win.click('.seg-btn:has-text("Trace")');
  await shot('nfc');

  // 5. An agent at work: the demo Visa explored by hand, then commands and a script from an agent
  //    over MCP, one of them selected. Then the dialog that turns the server on.
  await win.click('.panel.side .list-item:has-text("Demo Visa Debit")');
  await win.click('button:has-text("Explore card")');
  await win.waitForSelector('.tree-row:has-text("Transaction log")');
  await agent('transmit', { apdu: '00A4040007A000000003101000' });
  await agent('transmit', { apdu: '80CA9F3600' });
  await agent('run_script', {
    code: "for (const tag of ['9F13', '9F17']) log(emv.tagName(tag), (await card.getData(tag)).hex);",
  });
  await win.click('.seg-btn:has-text("Trace")');
  await win.click('.trace-row:has-text("9F17") >> nth=-1');
  await shot('mcp');
  await win.click('.statusbar-link:has-text("MCP")');
  await win.waitForSelector('.mcp-command');
  await shot('mcp-dialog', '.mcp-dialog');
  await win.keyboard.press('Escape');

  await app.close();
  rmSync(workspace, { recursive: true, force: true });
  rmSync(userData, { recursive: true, force: true });
}

for (const theme of ['dark', 'light']) await scenes(theme);
