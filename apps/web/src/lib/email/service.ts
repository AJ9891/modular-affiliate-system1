import { AutoresponderEmailProvider } from '@/lib/email/providers/autoresponder'
import { SesEmailProvider } from '@/lib/email/providers/ses'
import { ResendEmailTransport } from '@/lib/email/providers/resend'
import type { EmailProvider } from '@/lib/email/types'

type ProviderKey = 'autoresponder' | 'ses' | 'resend'

function resolveProviderKey(): ProviderKey {
  const configured = (process.env.EMAIL_PROVIDER || '').trim().toLowerCase()
  if (configured === 'ses' || configured === 'autoresponder' || configured === 'resend') {
    return configured
  }

  return 'autoresponder'
}

function createEmailProvider(): EmailProvider {
  const providerKey = resolveProviderKey()

  if (providerKey === 'resend') {
    return new AutoresponderEmailProvider(new ResendEmailTransport())
  }

  if (providerKey === 'ses') {
    return new AutoresponderEmailProvider(new SesEmailProvider())
  }

  return new AutoresponderEmailProvider()
}

export const emailProviderName = resolveProviderKey()
export const emailService = createEmailProvider()

export async function runEmailAutoresponderQueue(limit?: number) {
  if (emailService instanceof AutoresponderEmailProvider) {
    return emailService.runDueJobs(limit)
  }

  return {
    processed: 0,
    sent: 0,
    failed: 0,
  }
}
