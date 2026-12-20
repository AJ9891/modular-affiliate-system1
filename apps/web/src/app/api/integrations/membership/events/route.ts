import { createHash } from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { emailService } from '@/lib/email/service'
import { createServiceRoleClient } from '@/lib/supabase-server'

const eventSequence = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)

const enrolledEventSchema = z.object({
  type: z.literal('membership.enrolled'),
  eventId: z.string().min(1).max(255),
  eventSequence,
  membershipId: z.string().min(1).max(255),
  email: z.string().email().max(320),
  name: z.string().max(100).optional(),
  paymentStatus: z.literal('paid'),
}).strict()

const cancelledEventSchema = z.object({
  type: z.literal('membership.cancelled'),
  eventId: z.string().min(1).max(255),
  eventSequence,
  membershipId: z.string().min(1).max(255),
}).strict()

const membershipEventSchema = z.discriminatedUnion('type', [
  enrolledEventSchema,
  cancelledEventSchema,
])

function getBearerToken(request: NextRequest): string | null {
  const value = request.headers.get('authorization')
  if (!value?.startsWith('Bearer ')) return null
  const token = value.slice('Bearer '.length).trim()
  return token.length >= 32 ? token : null
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export async function POST(request: NextRequest) {
  const token = getBearerToken(request)
  if (!token) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const parsed = membershipEventSchema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid membership event' }, { status: 400 })
  }

  const event = parsed.data
  const admin = createServiceRoleClient()
  const { data: integration, error: integrationError } = await admin
    .from('membership_integrations')
    .select('id,user_id,automation_id')
    .eq('api_key_hash', hashToken(token))
    .eq('active', true)
    .maybeSingle()

  if (integrationError) {
    console.error('Membership integration lookup failed:', integrationError)
    return NextResponse.json({ error: 'Integration unavailable' }, { status: 503 })
  }
  if (!integration) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { data: claims, error: claimError } = await admin.rpc(
    'claim_membership_integration_event',
    {
      p_integration_id: integration.id,
      p_external_event_id: event.eventId,
      p_external_membership_id: event.membershipId,
      p_event_type: event.type,
      p_email: event.type === 'membership.enrolled' ? event.email.toLowerCase() : null,
      p_event_sequence: event.eventSequence,
      p_payload_hash: createHash('sha256').update(JSON.stringify(event)).digest('hex'),
    }
  )

  if (claimError) {
    console.error('Unable to claim membership event:', claimError)
    return NextResponse.json({ error: 'Unable to process membership event' }, { status: 503 })
  }

  const claim = Array.isArray(claims) ? claims[0] : null
  if (!claim) {
    console.error('Membership event claim returned no result')
    return NextResponse.json({ error: 'Unable to process membership event' }, { status: 503 })
  }
  if (claim.disposition === 'conflict') {
    return NextResponse.json({ error: 'Conflicting membership event' }, { status: 409 })
  }
  if (claim.disposition === 'duplicate' || claim.disposition === 'stale') {
    return NextResponse.json({ received: true, duplicate: true }, { status: 200 })
  }
  if (claim.disposition === 'active') {
    return NextResponse.json({ received: true, duplicate: true }, { status: 200 })
  }
  if (claim.disposition === 'in_progress') {
    return NextResponse.json({ received: true, processing: true }, { status: 202 })
  }
  if (claim.disposition !== 'process') {
    console.error('Membership event claim returned an unknown disposition:', claim.disposition)
    return NextResponse.json({ error: 'Unable to process membership event' }, { status: 503 })
  }

  try {
    if (event.type === 'membership.enrolled') {
      const { data: automation, error: automationError } = await admin
        .from('email_automations')
        .select('id')
        .eq('id', integration.automation_id)
        .eq('user_id', integration.user_id)
        .eq('trigger', 'purchase')
        .eq('active', true)
        .maybeSingle()

      if (automationError) throw automationError
      if (!automation) throw new Error('Configured tenant purchase automation is unavailable')

      const { data: activated, error: activationError } = await admin.rpc(
        'activate_membership_integration_enrollment',
        {
          p_integration_id: integration.id,
          p_external_membership_id: event.membershipId,
          p_external_event_id: event.eventId,
          p_event_sequence: event.eventSequence,
        }
      )
      if (activationError) throw activationError
      if (activated !== true) {
        const { error: staleError } = await admin
          .from('membership_integration_events')
          .update({ status: 'processed', processed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
          .eq('id', claim.event_id)
          .eq('status', 'processing')
        if (staleError) throw staleError
        return NextResponse.json({ received: true, stale: true }, { status: 200 })
      }

      await emailService.addSubscriber({
        userId: integration.user_id,
        email: event.email,
        name: event.name,
        listName: 'Membership',
        tags: ['bellaneuvo-membership'],
        triggerAutomations: false,
      })

      const result = await emailService.triggerAutomation(
        integration.automation_id,
        { email: event.email.toLowerCase(), name: event.name },
        {
          expectedUserId: integration.user_id,
          expectedTrigger: 'purchase',
          idempotencyKeyPrefix: `membership:${integration.id}:${event.membershipId}:${event.eventId}`,
          metadata: {
            integration_id: integration.id,
            membership_id: event.membershipId,
            membership_event_id: event.eventId,
            membership_event_sequence: event.eventSequence,
          },
        }
      )

      if (result.triggered !== true) {
        throw new Error('Configured membership automation did not trigger')
      }
    }

    const now = new Date().toISOString()
    const { error: completeError } = await admin
      .from('membership_integration_events')
      .update({ status: 'processed', processed_at: now, updated_at: now })
      .eq('id', claim.event_id)
      .eq('status', 'processing')
    if (completeError) throw completeError

    return NextResponse.json({ received: true, duplicate: false }, { status: 200 })
  } catch (error) {
    const { error: recordError } = await admin
      .from('membership_integration_events')
      .update({ status: 'failed', updated_at: new Date().toISOString() })
      .eq('id', claim.event_id)
      .eq('status', 'processing')
    if (recordError) console.error('Unable to record membership event failure:', recordError)
    console.error('Membership integration event failed:', error)
    return NextResponse.json({ error: 'Membership event processing failed' }, { status: 500 })
  }
}
