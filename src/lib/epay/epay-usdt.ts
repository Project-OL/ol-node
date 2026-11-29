import { env } from '../../config/env'
import { AppError } from '../../middlewares/errorHandler'

/**
 * USDT networks and address checks for Epay crypto pay-in / payout.
 * Epay names: pay-in `chainName` and payout `receiverInfo.chainType` are both "USDT-<NET>"
 * (opendocs `definitions/quick.html`, `payment/createTransaction.html`).
 * Epay has no address-validation API, and a send to a wrong address or network cannot be
 * undone, so the format is checked here before an address can be bound.
 */

export type UsdtNetwork = 'TRC20' | 'ERC20' | 'BEP20'

const KNOWN: readonly UsdtNetwork[] = ['TRC20', 'ERC20', 'BEP20']

/** Networks offered right now (env `EPAY_USDT_NETWORKS`, default TRC20,ERC20). */
export function enabledUsdtNetworks(): UsdtNetwork[] {
  return env.EPAY_USDT_NETWORKS.filter((n): n is UsdtNetwork =>
    (KNOWN as readonly string[]).includes(n),
  )
}

export function isUsdtEnabled(): boolean {
  return env.EPAY_USDT_ENABLED
}

export function assertUsdtNetwork(network: string): UsdtNetwork {
  const n = network.trim().toUpperCase()
  if (!(enabledUsdtNetworks() as string[]).includes(n)) {
    throw new AppError(
      400,
      `USDT network ${network} is not supported`,
      'USDT_NETWORK_UNSUPPORTED',
      {
        supported: enabledUsdtNetworks(),
      },
    )
  }
  return n as UsdtNetwork
}

export function epayChainName(network: UsdtNetwork): string {
  return `USDT-${network}`
}

const TRON_BASE58 = /^T[1-9A-HJ-NP-Za-km-z]{33}$/
const EVM_HEX = /^0x[0-9a-fA-F]{40}$/

/**
 * Format check per network: TRC20 = Tron base58 ("T…", 34 chars); ERC20 / BEP20 = EVM hex
 * ("0x" + 40 hex). Checksums are not verified (no keccak in node:crypto); the bind form shows
 * the address back for the user to confirm.
 */
export function validateUsdtAddress(network: UsdtNetwork, address: string): string {
  const a = address.trim()
  const ok = network === 'TRC20' ? TRON_BASE58.test(a) : EVM_HEX.test(a)
  if (!ok) {
    throw new AppError(
      400,
      network === 'TRC20'
        ? 'Not a valid TRC20 (Tron) address: it starts with T and has 34 characters'
        : `Not a valid ${network} address: it starts with 0x and has 42 characters`,
      'INVALID_USDT_ADDRESS',
    )
  }
  return a
}
