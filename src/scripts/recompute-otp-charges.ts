/**
 * Recompute `otp_delivery_audits.charge_minor` for successful WhatsApp/SMS rows with the
 * current rate resolution (admin override → public MSG91 card → flat env default).
 * Rows sent before the per-country cards existed were charged the flat default, so the
 * admin OTP cost totals for those months are wrong until this runs.
 *
 * Dry-run by default: prints, per (means, country), the stored total vs the recomputed
 * total. Writes only with --apply. Idempotent (sets an absolute value per group).
 *
 * Usage (VM has no tsx; run the compiled file):
 *   node dist/scripts/recompute-otp-charges.js                       # dry run, all time
 *   node dist/scripts/recompute-otp-charges.js --from=2026-11-01     # dry run from a UTC date
 *   node dist/scripts/recompute-otp-charges.js --from=2026-11-01 --apply
 */
import 'dotenv/config'
import { prisma } from '../config/database'
import { redisClient } from '../config/redis'
import { resolveOtpCharge } from '../services/otp-delivery-audit.service'

function argValue(name: string): string | undefined {
  const prefix = `--${name}=`
  const hit = process.argv.find((a) => a.startsWith(prefix))
  return hit ? hit.slice(prefix.length) : undefined
}

async function main() {
  const apply = process.argv.includes('--apply')
  const fromArg = argValue('from')
  const from = fromArg ? new Date(`${fromArg}T00:00:00Z`) : undefined
  if (from && Number.isNaN(from.getTime())) throw new Error(`Bad --from: ${fromArg}`)

  const where = {
    status: 'success',
    means: { in: ['whatsapp', 'sms'] },
    ...(from ? { createdAt: { gte: from } } : {}),
  }
  const groups = await prisma.otpDeliveryAudit.groupBy({
    by: ['means', 'country'],
    where,
    _count: { _all: true },
    _sum: { chargeMinor: true },
  })

  let storedTotal = 0
  let newTotal = 0
  const lines: string[] = []
  for (const g of groups) {
    const { chargeMinor, currency } = await resolveOtpCharge(
      g.means as 'whatsapp' | 'sms',
      g.country,
    )
    const stored = g._sum.chargeMinor ?? 0
    const next = chargeMinor * g._count._all
    storedTotal += stored
    newTotal += next
    lines.push(
      `${g.means.padEnd(9)} ${(g.country ?? 'UNKNOWN').padEnd(8)} n=${String(g._count._all).padStart(7)}  stored=${stored}  new=${next}  (${chargeMinor}/msg ${currency})`,
    )
    if (apply) {
      await prisma.otpDeliveryAudit.updateMany({
        where: { ...where, means: g.means, country: g.country },
        data: { chargeMinor, chargeCurrency: currency },
      })
    }
  }
  lines.sort()
  console.log(lines.join('\n'))
  console.log(
    `\nTOTAL stored=${storedTotal} new=${newTotal} (minor units) ${apply ? 'APPLIED' : 'DRY RUN — pass --apply to write'}`,
  )
}

main()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
    redisClient.disconnect()
  })
