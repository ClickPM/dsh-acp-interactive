import { describe, expect, it } from 'vitest'
import type { CreateElicitationRequest, CreateElicitationResponse } from '@agentclientprotocol/sdk'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { UserQuestionError, type AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import { acpQuestionAnswerer, type PlanCardUpdate, type QuestionAnswererOptions } from '../src/elicitation.js'

const agent = { id: 'agent' } as unknown as Agent

function request(questions: AskUserQuestionRequest['questions'], signal?: AbortSignal): AskUserQuestionRequest {
  return { agent, questions, ...signal === undefined ? {} : { signal } }
}

/** The user-questions service's terminal step when no composed answerer claims a request. */
function noAnswerer(): Promise<never> {
  return Promise.reject(new UserQuestionError('no user-questions answerer accepted the request', 'NO_PROVIDER'))
}

function answerer(options: {
  owns?: string
  enabled?: boolean
  collapsibleSingleChoiceOther?: boolean
  plan?: Pick<QuestionAnswererOptions, 'planCards' | 'notifyPlan'>
  create: (wire: CreateElicitationRequest) => Promise<CreateElicitationResponse>
}) {
  const answer = acpQuestionAnswerer(
    () => options.owns,
    () => options.enabled ?? true,
    options.create,
    options.collapsibleSingleChoiceOther === undefined && options.plan === undefined
      ? undefined
      : {
          ...options.collapsibleSingleChoiceOther === undefined
            ? {}
            : { collapsibleSingleChoiceOther: () => options.collapsibleSingleChoiceOther ?? false },
          ...options.plan,
        },
  )
  return (question: AskUserQuestionRequest) => answer(question, noAnswerer)
}

const PLAN = '# Rollout\n\n1. Ship it'

function planReview(callId?: string, detail: string | null = PLAN): AskUserQuestionRequest['questions'] {
  return [{
    id: 'review',
    header: 'Plan review',
    question: 'Approve this plan and leave plan mode?',
    ...detail === null ? {} : { detail },
    options: [{ label: 'Approve' }, { label: 'Keep planning' }],
    intent: {
      kind: 'plan-review',
      approve: 'Approve',
      ...callId === undefined ? {} : { callId: ToolCallId(callId) },
    },
  }]
}

function recordingPlan(enabled = true) {
  const events: Array<{ sessionId: string; update: PlanCardUpdate } | 'elicitation'> = []
  return {
    events,
    plan: {
      planCards: () => enabled,
      notifyPlan: (sessionId: string, update: PlanCardUpdate) => {
        events.push({ sessionId, update })
        return Promise.resolve()
      },
    },
  }
}

describe('ACP user-question elicitation', () => {
  it('projects free text, single choice, multi-select, details, and custom text', async () => {
    const seen: CreateElicitationRequest[] = []
    const questions: AskUserQuestionRequest['questions'] = [
      { id: 'note', question: 'Add a note?', detail: 'Explain the constraint.' },
      {
        id: 'route', header: 'Route', question: 'Which route?',
        options: [{ label: 'Fast' }, { label: 'Safe', description: 'Recompute.' }],
      },
      {
        id: 'targets', header: 'Targets', question: 'Which targets?', detail: 'Pick all that apply.',
        options: [{ label: 'Tests' }, { label: 'Docs' }], multiSelect: true,
      },
    ]
    const actual = await answerer({
      owns: 'session',
      create: (wire) => {
        seen.push(wire)
        return Promise.resolve({
          action: 'accept',
          content: { q0: 'Keep it local.', q1: 'Fast', q1_custom: 'Warm cache.', q2: ['Tests', 'Docs'] },
        })
      },
    })(request(questions))
    expect(actual).toEqual({ answers: [
      { id: 'note', selected: [], custom: 'Keep it local.' },
      { id: 'route', selected: ['Fast'], custom: 'Warm cache.' },
      { id: 'targets', selected: ['Tests', 'Docs'] },
    ] })
    expect(seen[0]).toEqual({
      mode: 'form',
      sessionId: 'session',
      message: 'Add a note?\n\nExplain the constraint.\n\n---\n\nRoute: Which route?\n\n- Fast\n- Safe: Recompute.\n\n---\n\nTargets: Which targets?\n\nPick all that apply.\n\n- Tests\n- Docs',
      requestedSchema: {
        type: 'object',
        properties: {
          q0: { type: 'string', title: 'Add a note?', description: 'Explain the constraint.', minLength: 1 },
          q1: {
            type: 'string', title: 'Route',
            oneOf: [{ const: 'Fast', title: 'Fast' }, { const: 'Safe', title: 'Safe' }],
          },
          q1_custom: {
            type: 'string', title: 'Route — Other',
            description: 'Optional free-text answer when the listed choices are insufficient.',
          },
          q2: {
            type: 'array', title: 'Targets', description: 'Pick all that apply.',
            items: { anyOf: [{ const: 'Tests', title: 'Tests' }, { const: 'Docs', title: 'Docs' }] },
            minItems: 1,
          },
          q2_custom: {
            type: 'string', title: 'Targets — Other',
            description: 'Optional free-text answer when the listed choices are insufficient.',
          },
        },
        required: ['q0'],
      },
    })
  })

  it('delegates unowned agents and unadvertised clients, and fails explicitly on dismissal and invalid answers', async () => {
    const question = request([{
      id: 'route', question: 'Which?', options: [{ label: 'Fast' }],
    }])
    // An agent this connection does not own, and a client that never advertised
    // form elicitation, both decline to claim the waterfall request rather than
    // rejecting it here: the service reports NO_PROVIDER from its terminal step
    // only after no composed answerer accepted, and no elicitation is sent.
    for (const scope of [{}, { owns: 'session', enabled: false }]) {
      let sent = false
      const delegated = answerer({
        ...scope,
        create: () => {
          sent = true
          return Promise.resolve({ action: 'cancel' })
        },
      })(question)
      await expect(delegated).rejects.toMatchObject({ code: 'NO_PROVIDER' })
      expect(sent).toBe(false)
    }
    for (const action of ['decline', 'cancel'] as const) {
      await expect(answerer({ owns: 'session', create: () => Promise.resolve({ action }) })(question))
        .rejects.toMatchObject({ code: 'ASK_CANCELLED' })
    }
    await expect(answerer({
      owns: 'session',
      create: () => Promise.resolve({ action: 'future-action' }),
    })(question)).rejects.toMatchObject({ code: 'INVALID_ANSWER' })
    const unknownOption = answerer({
      owns: 'session', create: () => Promise.resolve({ action: 'accept', content: { q0: 'Unknown' } }),
    })(question)
    await expect(unknownOption).rejects.toMatchObject({ code: 'INVALID_ANSWER' })
    await expect(unknownOption).rejects.toThrow(/unknown option/)
    const invalidText = answerer({
      owns: 'session', create: () => Promise.resolve({ action: 'accept', content: { q0: 'Fast', q0_custom: 1 as never } }),
    })(question)
    await expect(invalidText).rejects.toMatchObject({ code: 'INVALID_ANSWER' })
    await expect(invalidText).rejects.toThrow(/invalid text/)
    const unanswered = answerer({
      owns: 'session', create: () => Promise.resolve({ action: 'accept', content: {} }),
    })(question)
    await expect(unanswered).rejects.toMatchObject({ code: 'INVALID_ANSWER' })
    await expect(unanswered).rejects.toThrow(/did not answer/)
    await expect(answerer({
      owns: 'session', create: () => Promise.resolve({ action: 'accept' }),
    })(question)).rejects.toMatchObject({ code: 'INVALID_ANSWER' })
  })

  it('propagates creation failures and distinguishes pre-abort from in-flight cancellation', async () => {
    const questions = [{ id: 'note', question: 'Note?' }]
    await expect(answerer({
      owns: 'session', create: () => Promise.reject(new Error('client failed')),
    })(request(questions))).rejects.toThrow(/client failed/)
    const failedWithSignal = new AbortController()
    await expect(answerer({
      owns: 'session', create: () => Promise.reject(new Error('signalled client failed')),
    })(request(questions, failedWithSignal.signal))).rejects.toThrow(/signalled client failed/)
    await expect(answerer({
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- ACP clients may reject with arbitrary values.
      owns: 'session', create: () => Promise.reject('bare client failure'),
    })(request(questions, failedWithSignal.signal))).rejects.toThrow(/bare client failure/)

    const pre = new AbortController()
    pre.abort(new Error('already cancelled'))
    await expect(answerer({
      owns: 'session', create: () => new Promise(() => {}),
    })(request(questions, pre.signal))).rejects.toThrow(/already cancelled/)

    const during = new AbortController()
    const operation = Promise.withResolvers<CreateElicitationResponse>()
    const asking = answerer({ owns: 'session', create: () => operation.promise })(
      request(questions, during.signal),
    )
    during.abort()
    await expect(asking).rejects.toMatchObject({ code: 'ASK_ABORTED' })
    operation.resolve({ action: 'accept', content: { q0: 'late' } })
    await operation.promise
  })

  it('maps collapsible single-choice qN_other for T3 while keeping multi-select and non-T3 contracts', async () => {
    const seen: CreateElicitationRequest[] = []
    const questions: AskUserQuestionRequest['questions'] = [
      { id: 'note', question: 'Add a note?' },
      {
        id: 'route', header: 'Route', question: 'Which route?',
        options: [{ label: 'Fast' }, { label: 'Safe' }],
      },
      {
        id: 'targets', header: 'Targets', question: 'Which targets?',
        options: [{ label: 'Tests' }, { label: 'Docs' }], multiSelect: true,
      },
    ]

    const customAnswer = await answerer({
      owns: 'session',
      collapsibleSingleChoiceOther: true,
      create: (wire) => {
        seen.push(wire)
        return Promise.resolve({
          action: 'accept',
          content: {
            q0: 'Keep it local.',
            q1_other: 'Use a custom cache.',
            q2: ['Tests'],
            q2_custom: 'Also run lint.',
          },
        })
      },
    })(request(questions))

    expect(customAnswer).toEqual({
      answers: [
        { id: 'note', selected: [], custom: 'Keep it local.' },
        { id: 'route', selected: [], custom: 'Use a custom cache.' },
        { id: 'targets', selected: ['Tests'], custom: 'Also run lint.' },
      ],
    })
    expect(seen[0]).toMatchObject({
      mode: 'form',
      sessionId: 'session',
      requestedSchema: {
        type: 'object',
        properties: {
          q0: { type: 'string', title: 'Add a note?', minLength: 1 },
          q1: {
            type: 'string',
            title: 'Route',
            oneOf: [{ const: 'Fast', title: 'Fast' }, { const: 'Safe', title: 'Safe' }],
          },
          q1_other: {
            type: 'string',
            title: 'Route — Other',
            description: 'Optional free-text answer when the listed choices are insufficient.',
          },
          q2: {
            type: 'array',
            title: 'Targets',
            items: { anyOf: [{ const: 'Tests', title: 'Tests' }, { const: 'Docs', title: 'Docs' }] },
            minItems: 1,
          },
          q2_custom: {
            type: 'string',
            title: 'Targets — Other',
            description: 'Optional free-text answer when the listed choices are insufficient.',
          },
        },
        required: ['q0'],
      },
    })
    const first = seen[0]
    expect(first?.mode).toBe('form')
    if (first?.mode !== 'form') throw new Error('expected form elicitation')
    const schema = first.requestedSchema as { properties: Record<string, unknown> }
    expect(schema.properties).not.toHaveProperty('q1_custom')
    expect(schema.properties).not.toHaveProperty('q2_other')

    const optionAnswer = await answerer({
      owns: 'session',
      collapsibleSingleChoiceOther: true,
      create: () => Promise.resolve({ action: 'accept', content: { q0: 'Fast' } }),
    })(request([{ id: 'route', question: 'Which?', options: [{ label: 'Fast' }, { label: 'Safe' }] }]))
    expect(optionAnswer).toEqual({ answers: [{ id: 'route', selected: ['Fast'] }] })

    await expect(answerer({
      owns: 'session',
      collapsibleSingleChoiceOther: true,
      create: () => Promise.resolve({ action: 'accept', content: { q0_custom: 'wrong field' } }),
    })(request([{ id: 'route', question: 'Which?', options: [{ label: 'Fast' }] }])))
      .rejects.toMatchObject({ code: 'INVALID_ANSWER' })

    await expect(answerer({
      owns: 'session',
      collapsibleSingleChoiceOther: true,
      create: () => Promise.resolve({ action: 'accept', content: { q0_other: 42 as never } }),
    })(request([{ id: 'route', question: 'Which?', options: [{ label: 'Fast' }] }])))
      .rejects.toMatchObject({ code: 'INVALID_ANSWER' })

    let sentWithoutForm = false
    await expect(answerer({
      owns: 'session',
      enabled: false,
      collapsibleSingleChoiceOther: true,
      create: () => {
        sentWithoutForm = true
        return Promise.resolve({ action: 'cancel' })
      },
    })(request([{ id: 'route', question: 'Which?', options: [{ label: 'Fast' }] }])))
      .rejects.toMatchObject({ code: 'NO_PROVIDER' })
    expect(sentWithoutForm).toBe(false)
  })

  it('shows a plan-review plan as a card before the question and removes it after any outcome', async () => {
    const accepted = recordingPlan()
    const answer = await answerer({
      owns: 'session',
      plan: accepted.plan,
      create: () => {
        accepted.events.push('elicitation')
        return Promise.resolve({ action: 'accept', content: { q0: 'Approve' } })
      },
    })(request(planReview('call-1')))
    expect(answer).toEqual({ answers: [{ id: 'review', selected: ['Approve'] }] })
    expect(accepted.events).toEqual([
      {
        sessionId: 'session',
        update: {
          sessionUpdate: 'plan_update',
          plan: { type: 'markdown', planId: 'plan-review:call-1', content: PLAN },
        },
      },
      'elicitation',
      { sessionId: 'session', update: { sessionUpdate: 'plan_removed', planId: 'plan-review:call-1' } },
    ])

    // Dismissal and cancellation remove the card too, and a review without a
    // logged call id still gets a distinct card id per question.
    const dismissed = recordingPlan()
    const dismiss = answerer({ owns: 'session', plan: dismissed.plan, create: () => Promise.resolve({ action: 'cancel' }) })
    await expect(dismiss(request(planReview()))).rejects.toMatchObject({ code: 'ASK_CANCELLED' })
    await expect(dismiss(request(planReview()))).rejects.toMatchObject({ code: 'ASK_CANCELLED' })
    expect(dismissed.events.map(event => event === 'elicitation' ? event : event.update)).toEqual([
      { sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'plan-review-1', content: PLAN } },
      { sessionUpdate: 'plan_removed', planId: 'plan-review-1' },
      { sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'plan-review-2', content: PLAN } },
      { sessionUpdate: 'plan_removed', planId: 'plan-review-2' },
    ])

    const aborted = recordingPlan()
    const controller = new AbortController()
    const pending = Promise.withResolvers<CreateElicitationResponse>()
    const asking = answerer({ owns: 'session', plan: aborted.plan, create: () => pending.promise })(
      request(planReview('call-2'), controller.signal),
    )
    await Promise.resolve()
    controller.abort()
    await expect(asking).rejects.toMatchObject({ code: 'ASK_ABORTED' })
    expect(aborted.events.at(-1)).toEqual({
      sessionId: 'session',
      update: { sessionUpdate: 'plan_removed', planId: 'plan-review:call-2' },
    })
    pending.resolve({ action: 'cancel' })
  })

  it('sends no plan card without client support, a plan-review intent, or plan text', async () => {
    const create = () => Promise.resolve<CreateElicitationResponse>({ action: 'accept', content: { q0: 'Approve' } })
    const unsupported = recordingPlan(false)
    await answerer({ owns: 'session', plan: unsupported.plan, create })(request(planReview('call-1')))
    expect(unsupported.events).toEqual([])

    const blank = recordingPlan()
    await answerer({ owns: 'session', plan: blank.plan, create })(request(planReview('call-2', '  \n')))
    await answerer({ owns: 'session', plan: blank.plan, create })(request(planReview('call-3', null)))
    expect(blank.events).toEqual([])

    const ordinary = recordingPlan()
    await answerer({ owns: 'session', plan: ordinary.plan, create: () => Promise.resolve({ action: 'accept', content: { q0: 'Fast' } }) })(
      request([{ id: 'route', question: 'Which?', detail: PLAN, options: [{ label: 'Fast' }] }]),
    )
    expect(ordinary.events).toEqual([])

    // Capability without a delivery channel stays silent instead of failing the question.
    await expect(answerer({ owns: 'session', plan: { planCards: () => true }, create })(request(planReview('call-4'))))
      .resolves.toEqual({ answers: [{ id: 'review', selected: ['Approve'] }] })
  })
})
