import { createHash, randomUUID } from 'node:crypto'
import type { EmailProvider, SendEmailParams } from '@/lib/email/types'

/** Delivery only. The autoresponder retains all queue and consent decisions. */
export class ResendEmailTransport implements Pick<EmailProvider, 'sendEmail'> {
  constructor(
    private readonly apiKey: () => string | undefined = () => process.env.RESEND_API_KEY,
    private readonly request: typeof fetch = fetch
  ) {}

  async sendEmail(params: SendEmailParams): Promise<{ id: string }> {
    const key = this.apiKey()?.trim()
    if (!key?.startsWith('re_')) throw new Error('RESEND_API_KEY is not configured')
    const name = params.from.name.replace(/[<>\r\n"]/g, '').trim()
    const idempotencyKey = params.idempotencyKey
      ? `launchpad/${createHash('sha256').update(params.idempotencyKey).digest('hex')}`
      : `launchpad/${randomUUID()}`
    let response: Response
    try {
      response = await this.request('https://api.resend.com/emails', {
        method: 'POST', redirect: 'error', cache: 'no-store',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          from: name ? `${name} <${params.from.email}>` : params.from.email,
          to: [params.to.email], subject: params.subject, html: params.html,
          ...(params.text ? { text: params.text } : {}),
          ...(params.unsubscribeUrl ? { headers: {
            'List-Unsubscribe': `<${params.unsubscribeUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          } } : {}),
        }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      const error = new Error('Email provider network request failed')
      error.name = 'NetworkingError'
      throw error
    }
    // Do not include provider bodies or request headers in queue errors: they may
    // contain credentials, recipient details, or message content.
    if (!response.ok) {
      const rejection: unknown = await response.json().catch(() => null)
      const quota = rejection && typeof rejection === 'object' && 'name' in rejection ? rejection.name : null
      if (response.status === 429 && (quota === 'daily_quota_exceeded' || quota === 'monthly_quota_exceeded')) {
        const reset = new Date()
        if (quota === 'daily_quota_exceeded') reset.setUTCHours(24, 0, 5, 0)
        else { reset.setUTCMonth(reset.getUTCMonth() + 1, 1); reset.setUTCHours(0, 0, 5, 0) }
        const error = Object.assign(new Error('Email sending paused until the free-plan quota resets'), { retryAt: reset.toISOString() })
        error.name = 'EmailQuotaDeferred'
        throw error
      }
      const error = new Error(`Email provider returned HTTP ${response.status}`)
      error.name = response.status === 429 ? 'TooManyRequestsException'
        : response.status === 408 || response.status >= 500 ? 'ServiceUnavailableException'
        : 'EmailProviderRejected'
      throw error
    }
    const data: unknown = await response.json().catch(() => null)
    if (!data || typeof data !== 'object' || !('id' in data) || typeof data.id !== 'string' || !data.id) {
      const error = new Error('Email provider returned an invalid acknowledgement')
      error.name = 'ServiceUnavailableException'
      throw error
    }
    return { id: data.id }
  }
}
