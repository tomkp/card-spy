/** Which commands only read a card, so an agent can be kept from changing a real one. */

import { describeCommand } from './apdu';

/**
 * Instructions that read, in any class. VERIFY is here only for its form without data, which asks
 * how many tries are left. Anything not listed is treated as able to change the card, because a
 * mistake there (a wrong PIN, a write, a blocked application) can't be undone.
 */
const READS = new Set([
  0x20, // VERIFY, query only
  0x70, // MANAGE CHANNEL
  0x84, // GET CHALLENGE
  0xa0, // SEARCH BINARY
  0xa1,
  0xa2, // SEARCH RECORD
  0xa4, // SELECT
  0xb0, // READ BINARY
  0xb1,
  0xb2, // READ RECORD
  0xb3,
  0xc0, // GET RESPONSE
  0xca, // GET DATA
  0xcb,
]);

/**
 * Read instructions of the proprietary classes. GET PROCESSING OPTIONS starts a transaction and
 * moves a payment card's transaction counter, but nothing can be read from the card without it, and
 * the explorer sends it too.
 */
const PROPRIETARY_READS = new Set([
  0xa8, // GET PROCESSING OPTIONS
  0xf2, // GET STATUS (GlobalPlatform), STATUS (GSM)
]);

/** Reader pseudo-APDUs (CLA FF) that read: GET UID / GET ATS and READ BINARY. */
const PCSC_READS = new Set([0xca, 0xb0]);

/** DESFire native commands (CLA 90) that read. */
const DESFIRE_READS = new Set([
  0x45, // GET KEY SETTINGS
  0x51, // GET CARD UID
  0x5a, // SELECT APPLICATION
  0x60, // GET VERSION
  0x64, // GET KEY VERSION
  0x6a, // GET APPLICATION IDS
  0x6c, // GET VALUE
  0x6d, // GET DF NAMES
  0x6e, // FREE MEMORY
  0x6f, // GET FILE IDS
  0xaf, // ADDITIONAL FRAME
  0xbb, // READ RECORDS
  0xbd, // READ DATA
  0xf5, // GET FILE SETTINGS
]);

function reads(command: Uint8Array): boolean {
  const [cla, ins] = [command[0]!, command[1]!];
  if (cla === 0xff) return PCSC_READS.has(ins);
  if (cla === 0x90) return DESFIRE_READS.has(ins);
  // VERIFY with a PIN in it uses up a try when the PIN is wrong.
  if (ins === 0x20 || ins === 0x21) return ins === 0x20 && command.length === 4;
  if (READS.has(ins)) return true;
  return (cla & 0x80) !== 0 && PROPRIETARY_READS.has(ins);
}

/**
 * Why `command` must not go to a card that is to be left unchanged, or undefined when it only
 * reads. Errs towards refusing: an instruction it doesn't know is refused.
 */
export function readOnlyRefusal(command: Uint8Array): string | undefined {
  if (command.length < 4) return `A command APDU is at least 4 bytes, not ${command.length}`;
  if (reads(command)) return undefined;
  const { name } = describeCommand(command);
  return `${name} can change the card`;
}
