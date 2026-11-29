import { describe, expect, it } from 'vitest'
import { epaySign, verifyEpaySign, withJsonObjectStringsParsed } from '../../src/lib/epay/epay-sign'

const KEY = 'test-key-not-real'

describe('Epay signature over JSON-string fields (crypto pay-in response)', () => {
  const nested = {
    merchantOrderNo: 'CT261129AAAA',
    status: '1',
    amount: '100.00',
    fields: { address: 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE', chainName: 'USDT-TRC20', singleMin: '0' },
  }
  // Epay sends `fields` as a JSON string but signs it as the nested object.
  const sign = epaySign(nested, KEY)
  const asSent = { ...nested, fields: JSON.stringify(nested.fields), sign }

  it('verifies when Epay signed the parsed object but sent a JSON string', () => {
    expect(verifyEpaySign(asSent, KEY)).toBe(true)
  })

  it('still rejects a tampered body or a wrong key', () => {
    const tampered = {
      ...asSent,
      fields: JSON.stringify({ ...nested.fields, address: 'TXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX' }),
    }
    expect(verifyEpaySign(tampered, KEY)).toBe(false)
    expect(verifyEpaySign(asSent, 'other-key')).toBe(false)
  })

  it('plain (non-JSON) strings are left alone', () => {
    expect(withJsonObjectStringsParsed({ a: 'x', b: '{not json' })).toBeNull()
    expect(withJsonObjectStringsParsed({ a: '{"b":"1"}' })).toEqual({ a: { b: '1' } })
  })
})
