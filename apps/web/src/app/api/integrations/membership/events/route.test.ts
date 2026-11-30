import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  addSubscriber: vi.fn(),
  triggerAutomation: vi.fn(),
}))

vi.mock('@/lib/supabase-server', () => ({
  createServiceRoleClient: () => ({ from: mocks.from, rpc: mocks.rpc }),
}))

vi.mock('@/lib/email/service', () => ({
  emailService: {
    addSubscriber: mocks.addSubscriber,
    triggerAutomation: mocks.triggerAutomation,
  },
}))

import { POST } from '@/app/api/integrations/membership/events/route'

const integration = { id: 'integration-a', user_id: 'tenant-a', automation_id: 'automation-a' }
const token = 'mock-integration-token-with-more-than-thirty-two-characters'

function installDatabaseMocks(disposition = 'process', activated = true) {
  mocks.from.mockImplementation((table: string) => {
    const query: Record<string, any> = {
      select: vi.fn(() => query),
      eq: vi.fn(() => query),
      update: vi.fn(() => query),
      maybeSingle: vi.fn(async () => {
        if (table === 'membership_integrations') return { data: integration, error: null }
        if (table === 'email_automations') return { data: { id: integration.automation_id }, error: null }
        return { data: null, error: null }
      }),
      then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
        Promise.resolve({ data: null, error: null }).then(resolve, reject),
    }
    return query
  })
  mocks.rpc.mockImplementation(async (functionName: string) => {
    if (functionName === 'claim_membership_integration_event') {
      return {
        data: [{ event_id: 'database-event-a', disposition }],
        error: null,
      }
    }
    if (functionName === 'activate_membership_integration_enrollment') {
      return { data: activated, error: null }
    }
    throw new Error(`Unexpected RPC call: ${functionName}`)
  })
}

function request(body: unknown) {
  return new NextRequest('https://launchpad.example.test/api/integrations/membership/events', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

function enrollment(eventId = 'evt-paid', eventSequence = 1, membershipId = 'member-a') {
  return {
    type: 'membership.enrolled',
    eventId,
    eventSequence,
    membershipId,
    email: 'Member@Example.test',
    paymentStatus: 'paid',
  }
}

describe('membership event integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    installDatabaseMocks()
    mocks.addSubscriber.mockResolvedValue({ id: 'subscriber-a' })
    mocks.triggerAutomation.mockResolvedValue({ triggered: true })
  })

  it('rejects events not marked paid by the verified sender', async () => {
    const response = await POST(request({
      ...enrollment('evt-unpaid'),
      paymentStatus: 'unpaid',
    }))

    expect(response.status).toBe(400)
    expect(mocks.from).not.toHaveBeenCalled()
    expect(mocks.addSubscriber).not.toHaveBeenCalled()
  })

  it('requires an authoritative event sequence', async () => {
    const { eventSequence: _eventSequence, ...unorderedEvent } = enrollment()
    const response = await POST(request(unorderedEvent))

    expect(response.status).toBe(400)
    expect(mocks.from).not.toHaveBeenCalled()
  })

  it('uses the integration tenant and configured automation, not caller-supplied IDs', async () => {
    const response = await POST(request({
      ...enrollment(),
      userId: 'tenant-b',
      automationId: 'automation-b',
    }))

    expect(response.status).toBe(400)
    expect(mocks.addSubscriber).not.toHaveBeenCalled()
  })

  it('idempotently enrolls a paid member in the integration tenant automation', async () => {
    const response = await POST(request(enrollment()))

    expect(response.status).toBe(200)
    expect(mocks.addSubscriber).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'tenant-a',
      email: 'Member@Example.test',
      triggerAutomations: false,
    }))
    expect(mocks.rpc).toHaveBeenNthCalledWith(
      1,
      'claim_membership_integration_event',
      expect.objectContaining({
        p_integration_id: 'integration-a',
        p_event_sequence: 1,
        p_payload_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
    )
    expect(mocks.rpc).toHaveBeenNthCalledWith(
      2,
      'activate_membership_integration_enrollment',
      expect.objectContaining({
        p_external_event_id: 'evt-paid',
        p_event_sequence: 1,
      })
    )
    expect(mocks.triggerAutomation).toHaveBeenCalledWith(
      'automation-a',
      { email: 'member@example.test', name: undefined },
      expect.objectContaining({
        expectedUserId: 'tenant-a',
        expectedTrigger: 'purchase',
        idempotencyKeyPrefix: expect.stringContaining('member-a'),
        metadata: expect.objectContaining({
          integration_id: 'integration-a',
          membership_event_sequence: 1,
        }),
      })
    )
  })

  it('does not repeat email enrollment for a duplicate event replay', async () => {
    installDatabaseMocks('duplicate')
    const response = await POST(request(enrollment()))

    expect(response.status).toBe(200)
    expect(mocks.addSubscriber).not.toHaveBeenCalled()
    expect(mocks.triggerAutomation).not.toHaveBeenCalled()
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
  })

  it('rejects an event ID replayed with conflicting payload', async () => {
    installDatabaseMocks('conflict')
    const response = await POST(request(enrollment('evt-conflict')))

    expect(response.status).toBe(409)
    expect(mocks.addSubscriber).not.toHaveBeenCalled()
    expect(mocks.triggerAutomation).not.toHaveBeenCalled()
  })

  it('acknowledges an older enrollment event without reactivating a cancelled membership', async () => {
    installDatabaseMocks('stale')
    const response = await POST(request(enrollment('evt-old-enroll', 4)))

    expect(response.status).toBe(200)
    expect(mocks.addSubscriber).not.toHaveBeenCalled()
    expect(mocks.triggerAutomation).not.toHaveBeenCalled()
  })

  it('reports an in-flight concurrent delivery without repeating side effects', async () => {
    installDatabaseMocks('in_progress')
    const response = await POST(request(enrollment()))

    expect(response.status).toBe(202)
    expect(mocks.addSubscriber).not.toHaveBeenCalled()
    expect(mocks.triggerAutomation).not.toHaveBeenCalled()
  })

  it('does not repeat automation for a distinct event while the membership is already active', async () => {
    installDatabaseMocks('active')
    const response = await POST(request(enrollment('evt-renewal', 2)))

    expect(response.status).toBe(200)
    expect(mocks.addSubscriber).not.toHaveBeenCalled()
    expect(mocks.triggerAutomation).not.toHaveBeenCalled()
  })

  it('sends enrollment automation after a higher-sequence re-enrollment', async () => {
    const response = await POST(request(enrollment('evt-reenrolled', 3)))

    expect(response.status).toBe(200)
    expect(mocks.addSubscriber).toHaveBeenCalledOnce()
    expect(mocks.triggerAutomation).toHaveBeenCalledOnce()
    expect(mocks.rpc).toHaveBeenNthCalledWith(
      2,
      'activate_membership_integration_enrollment',
      expect.objectContaining({ p_event_sequence: 3 })
    )
  })

  it('recovers a failed enrollment with the same idempotency key', async () => {
    mocks.triggerAutomation
      .mockRejectedValueOnce(new Error('temporary automation failure'))
      .mockResolvedValueOnce({ triggered: true })
    const payload = enrollment('evt-recovery', 8)

    const failedResponse = await POST(request(payload))
    const retriedResponse = await POST(request(payload))

    expect(failedResponse.status).toBe(500)
    expect(retriedResponse.status).toBe(200)
    expect(mocks.triggerAutomation).toHaveBeenCalledTimes(2)
    expect(mocks.triggerAutomation.mock.calls[0][2].idempotencyKeyPrefix)
      .toBe(mocks.triggerAutomation.mock.calls[1][2].idempotencyKeyPrefix)
  })

  it('cancels without sending email and does not process a stale event', async () => {
    const response = await POST(request({
      type: 'membership.cancelled',
      eventId: 'evt-cancelled',
      eventSequence: 2,
      membershipId: 'member-a',
    }))

    expect(response.status).toBe(200)
    expect(mocks.addSubscriber).not.toHaveBeenCalled()
    expect(mocks.triggerAutomation).not.toHaveBeenCalled()
    expect(mocks.rpc).toHaveBeenCalledWith(
      'claim_membership_integration_event',
      expect.objectContaining({ p_event_type: 'membership.cancelled', p_event_sequence: 2 })
    )
  })
})
