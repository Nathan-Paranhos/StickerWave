import assert from 'node:assert/strict';
import test from 'node:test';
import {
  e164ToPairingDigits,
  e164ToWhatsAppWebChatId,
  validateRecipientPhone,
} from '../../src/utils/phone.js';

test('validateRecipientPhone normalizes BR and international numbers', () => {
  const br = validateRecipientPhone('(11) 99988-7766', 'BR');
  assert.equal(br.valid, true);
  assert.equal(br.e164, '+5511999887766');
  assert.equal(e164ToPairingDigits(br.e164!), '5511999887766');
  assert.equal(e164ToWhatsAppWebChatId(br.e164!), '5511999887766@c.us');

  const us = validateRecipientPhone('+1 (202) 555-0108');
  assert.equal(us.valid, true);
  assert.equal(us.e164, '+12025550108');
  assert.equal(e164ToPairingDigits(us.e164!), '12025550108');

  const invalid = validateRecipientPhone('abc-123');
  assert.equal(invalid.valid, false);
  assert.equal(invalid.e164, null);
});
