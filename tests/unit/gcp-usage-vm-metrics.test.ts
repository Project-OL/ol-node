import { describe, it, expect } from 'vitest'
import { parseMemUsedPctFromMeminfo } from '../../src/services/gcp-usage-monitor.service'

describe('parseMemUsedPctFromMeminfo', () => {
  it('uses MemAvailable (page cache counts as available), not MemFree', () => {
    const meminfo = [
      'MemTotal:        8000000 kB',
      'MemFree:          400000 kB',
      'MemAvailable:    5000000 kB',
      'Buffers:          100000 kB',
      'Cached:          4200000 kB',
    ].join('\n')
    // MemFree would say 95% used; real pressure is (8000000 - 5000000) / 8000000 = 37.5%
    expect(parseMemUsedPctFromMeminfo(meminfo)).toBeCloseTo(37.5, 5)
  })

  it('returns null when MemAvailable is missing', () => {
    expect(parseMemUsedPctFromMeminfo('MemTotal: 8000000 kB\nMemFree: 1 kB')).toBeNull()
  })
})
