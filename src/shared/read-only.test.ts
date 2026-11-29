import { describe, expect, it } from 'vitest';
import { fromHex } from './hex';
import { readOnlyRefusal } from './read-only';

const refusal = (hex: string) => readOnlyRefusal(fromHex(hex));

describe('readOnlyRefusal', () => {
  it.each([
    ['SELECT', '00A404000E325041592E5359532E444446303100'],
    ['READ RECORD', '00B2010C00'],
    ['READ BINARY', '00B0000000'],
    ['GET DATA', '80CA9F1700'],
    ['GET RESPONSE', '00C0000010'],
    ['GET CHALLENGE', '0084000008'],
    ['GET PROCESSING OPTIONS', '80A8000002830000'],
    ['GlobalPlatform GET STATUS', '80F28000024F0000'],
    ['SELECT under secure messaging', '0CA4040007A0000002471001'],
    ['VERIFY asking for the tries left', '00200080'],
    ['GET UID from the reader', 'FFCA000000'],
    ['READ BINARY of a tag page', 'FFB0000410'],
    ['DESFire GET VERSION', '9060000000'],
  ])('lets %s through', (_name, hex) => {
    expect(refusal(hex)).toBeUndefined();
  });

  it.each([
    ['VERIFY with a PIN', '0020008008241234FFFFFFFFFF', 'VERIFY'],
    ['VERIFY with an empty Le', '0020008000', 'VERIFY'],
    ['UPDATE BINARY', '00D6000002CAFE', 'UPDATE BINARY'],
    ['GENERATE AC', '80AE80000400000000', 'GENERATE AC'],
    ['PUT DATA', '00DA9F1701AA', 'PUT DATA'],
    ['CHANGE REFERENCE DATA', '002400800831323334FFFFFFFF', 'CHANGE REFERENCE DATA'],
    ['GET PROCESSING OPTIONS in the interindustry class', '00A8000002830000', 'INS A8'],
    ['a tag write through the reader', 'FFD6000404DEADBEEF', 'UPDATE BINARY'],
    ['DIRECT TRANSMIT to the reader', 'FF00000002D442', 'DIRECT TRANSMIT'],
    ['DESFire FORMAT PICC', '90FC000000', 'FORMAT PICC'],
    ['an instruction it does not know', '0077000000', 'INS 77'],
  ])('refuses %s', (_name, hex, named) => {
    expect(refusal(hex)).toBe(`${named} can change the card`);
  });

  it('refuses what is too short to be a command', () => {
    expect(refusal('00A4')).toMatch(/at least 4 bytes/);
  });
});
