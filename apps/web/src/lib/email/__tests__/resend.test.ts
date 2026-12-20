import { afterEach, describe, expect, it, vi } from 'vitest'
import { ResendEmailTransport } from '@/lib/email/providers/resend'
import { AutoresponderEmailProvider } from '@/lib/email/providers/autoresponder'
import { isTransientEmailFailure } from '@/lib/email/reliability'
import type { SendEmailParams } from '@/lib/email/types'

const message: SendEmailParams = {
  to: { email: 'member@example.test' }, userId: 'tenant-a',
  from: { email: 'updates@updates.example.test', name: 'Bellaneuvo Studios' },
  subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome',
  idempotencyKey: 'membership:' + 'long-event-'.repeat(50), messageType: 'marketing',
  unsubscribeUrl: 'https://launchpad.example.test/api/email/unsubscribe?token=fixture',
}

describe('Resend delivery transport', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

  it('sends the email with unsubscribe headers and a bounded, stable idempotency key', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ id: 'provider-message' }))
    const transport = new ResendEmailTransport(() => 're_fixture_not_real', request)
    expect(await transport.sendEmail(message)).toEqual({ id: 'provider-message' })
    await transport.sendEmail(message)
    expect(request.mock.calls[0][0]).toBe('https://api.resend.com/emails')
    const first = request.mock.calls[0][1]!
    const second = request.mock.calls[1][1]!
    expect(first.redirect).toBe('error')
    expect(first.signal).toBeInstanceOf(AbortSignal)
    const headers = first.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer re_fixture_not_real')
    expect(headers['Idempotency-Key']).toMatch(/^launchpad\/[a-f0-9]{64}$/)
    expect((second.headers as Record<string, string>)['Idempotency-Key']).toBe(headers['Idempotency-Key'])
    expect(JSON.parse(first.body as string)).toMatchObject({
      from: 'Bellaneuvo Studios <updates@updates.example.test>', to: ['member@example.test'],
      headers: { 'List-Unsubscribe': `<${message.unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    })
  })

  it('fails before a network request when the key is missing', async () => {
    const request = vi.fn<typeof fetch>()
    await expect(new ResendEmailTransport(() => undefined, request).sendEmail(message)).rejects.toThrow('RESEND_API_KEY')
    expect(request).not.toHaveBeenCalled()
  })

  it.each([429, 408, 500, 503])('treats HTTP %s as retryable without copying provider content into errors', async status => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ message: 'sensitive provider detail' }, { status }))
    const error = await new ResendEmailTransport(() => 're_fixture', request).sendEmail(message).catch(error => error)
    expect(isTransientEmailFailure(error)).toBe(true)
    expect(error.message).not.toContain('sensitive')
  })

  it.each([400, 401, 403, 422])('does not retry permanent HTTP %s validation or authorization failures', async status => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}, { status }))
    const error = await new ResendEmailTransport(() => 're_fixture', request).sendEmail(message).catch(error => error)
    expect(isTransientEmailFailure(error)).toBe(false)
  })

  it('retries network errors and malformed success responses safely', async () => {
    for (const request of [vi.fn<typeof fetch>().mockRejectedValue(new TypeError('socket gone')), vi.fn<typeof fetch>().mockResolvedValue(Response.json({}))]) {
      const error = await new ResendEmailTransport(() => 're_fixture', request).sendEmail(message).catch(error => error)
      expect(isTransientEmailFailure(error)).toBe(true)
    }
  })

  it('keeps the randomly encrypted unsubscribe URL stable across queue retries', async () => {
    vi.useFakeTimers()
    vi.stubEnv('EMAIL_UNSUBSCRIBE_SECRET', 'fixture-secret-'.repeat(4))
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://launchpad.example.test')
    const attempts: SendEmailParams[] = []
    const sendEmail = vi.fn(async (params: SendEmailParams) => {
      attempts.push(params)
      if (attempts.length === 1) throw Object.assign(new Error('retry'), { name: 'ThrottlingException' })
      return { id: 'provider-message' }
    })
    const provider = new AutoresponderEmailProvider({ sendEmail }, () => null)
    await provider.sendEmail({ ...message, unsubscribeUrl: undefined })
    await vi.advanceTimersByTimeAsync(60_000)
    await provider.runDueJobs(1)
    expect(attempts).toHaveLength(2)
    expect(attempts[0].unsubscribeUrl).toBe(attempts[1].unsubscribeUrl)
    expect(attempts[0].html).toBe(attempts[1].html)
    expect(attempts[0].idempotencyKey).toBe(attempts[1].idempotencyKey)
  })
})

it('defers free-plan daily and monthly caps until reset instead of discarding queued mail', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-20T08:00:00Z'))
  try {
    for (const [name, retryAt] of [
      ['daily_quota_exceeded', '2026-12-21T00:00:05.000Z'],
      ['monthly_quota_exceeded', '2027-01-01T00:00:05.000Z'],
    ]) {
      const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ name }, { status: 429 }))
      const error = await new ResendEmailTransport(() => 're_fixture', request).sendEmail(message).catch(error => error)
      expect(error.name).toBe('EmailQuotaDeferred')
      expect(error.retryAt).toBe(retryAt)
      expect(isTransientEmailFailure(error)).toBe(true)
    }
  } finally { vi.useRealTimers() }
})

it('keeps quota-delayed mail queued across more than five quota resets', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-20T08:00:00Z'))
  vi.stubEnv('EMAIL_UNSUBSCRIBE_SECRET', 'quota-fixture-secret-'.repeat(3))
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://launchpad.example.test')
  try {
    const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ name: 'daily_quota_exceeded' }, { status: 429 }))
    const transport = new ResendEmailTransport(() => 're_fixture', request)
    const provider = new AutoresponderEmailProvider(transport, () => null)
    const first = await provider.sendEmail({ ...message, idempotencyKey: 'quota-queue-verification', unsubscribeUrl: undefined })
    expect(first.status).toBe('queued')
    await provider.runDueJobs(1)
    expect(request).toHaveBeenCalledTimes(1)
    for (let day = 0; day < 6; day++) {
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
      await provider.runDueJobs(1)
    }
    expect(request).toHaveBeenCalledTimes(7)
    request.mockImplementation(async () => Response.json({ id: 'finally-delivered' }))
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    expect((await provider.runDueJobs(1)).sent).toBe(1)
    expect(request).toHaveBeenCalledTimes(8)
    const calls = request.mock.calls.map(([, init]) => init!)
    expect(new Set(calls.map(init => init.body)).size).toBe(1)
    expect(new Set(calls.map(init => (init.headers as Record<string, string>)['Idempotency-Key'])).size).toBe(1)
  } finally { vi.useRealTimers(); vi.unstubAllEnvs() }
})
