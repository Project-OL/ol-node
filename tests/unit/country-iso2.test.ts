import { describe, expect, it } from 'vitest'
import { countryToIso2 } from '../../src/utils/country-iso2'

describe('countryToIso2', () => {
  it('maps stored country names and codes to ISO alpha-2', () => {
    expect(countryToIso2('India')).toBe('IN')
    expect(countryToIso2(' nepal ')).toBe('NP')
    expect(countryToIso2('Bangladesh')).toBe('BD')
    expect(countryToIso2('United Arab Emirates')).toBe('AE')
    expect(countryToIso2('in')).toBe('IN')
  })
  it('returns null for unknown or empty', () => {
    expect(countryToIso2('Atlantis')).toBeNull()
    expect(countryToIso2('')).toBeNull()
    expect(countryToIso2(null)).toBeNull()
  })
})
