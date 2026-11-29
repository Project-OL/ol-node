/**
 * Country name (as stored on profiles, e.g. "India", "Nepal") or code → ISO-3166 alpha-2
 * ("IN", "NP"). Built once from Intl.DisplayNames (no dependency). Unknown → null.
 */
let byName: Map<string, string> | null = null

function table(): Map<string, string> {
  if (byName) return byName
  byName = new Map()
  const names = new Intl.DisplayNames(['en'], { type: 'region' })
  const A = 'A'.charCodeAt(0)
  for (let i = 0; i < 26; i++) {
    for (let j = 0; j < 26; j++) {
      const code = String.fromCharCode(A + i, A + j)
      let name: string | undefined
      try {
        name = names.of(code)
      } catch {
        name = undefined
      }
      if (name && name !== code) byName.set(name.toLowerCase(), code)
    }
  }
  return byName
}

export function countryToIso2(value: string | null | undefined): string | null {
  const v = value?.trim()
  if (!v) return null
  if (/^[A-Za-z]{2}$/.test(v)) return v.toUpperCase()
  return table().get(v.toLowerCase()) ?? null
}
