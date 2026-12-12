import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { makeHarness, textResponse } from './harness.js'

it('keeps ownership and retries the staged T3 selection if the first selection write fails', async () => {
  const harness = await makeHarness([textResponse('recovered')])
  const { client, ctx } = harness
  try {
    await client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 't3-code-provider-test', version: '0.0.0' },
      clientCapabilities: {},
    })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })
    await client.setSessionConfigOption({ sessionId, configId: 'model', value: 'mock:alternate' })
    const create = ctx.agents.create.bind(ctx.agents)
    const spy = vi.spyOn(ctx.agents, 'create').mockImplementationOnce(async options => {
      const handle = await create(options)
      vi.spyOn(handle.agent.model, 'select').mockImplementationOnce(() => { throw new Error('selection write failed') })
      return handle
    })
    const prompt = () => client.prompt({ sessionId, prompt: [{ type: 'text', text: 'test' }] })
    await expect(prompt()).rejects.toMatchObject({ code: -32603 })
    expect(harness.adapter.requests).toHaveLength(0)
    await expect(prompt()).resolves.toEqual({ stopReason: 'end_turn' })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(harness.adapter.requests[0]?.model).toBe('alternate')
    await client.closeSession({ sessionId })
    expect(ctx.agents.get(SessionId(sessionId))).toBeUndefined()
  } finally {
    await harness.dispose()
  }
})
