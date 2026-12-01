import { afterEach, describe, expect, it, vi } from 'vitest'
import { claudeAnswer, mockFetch } from '../../test/convexTest'
import { buildUserMessage, extract, groqModels, sanitize, SYSTEM_PROMPT, type AssistantInput, type Extraction } from './assistant'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const ids = new Set(['p_jollof', 'p_sobolo', 'p_waakye'])

function answer(partial: Partial<Extraction>): Extraction {
  return {
    intent: 'order',
    items: null,
    address: null,
    customer_name: null,
    recipient_name: null,
    recipient_phone: null,
    outside_delivery_area: null,
    pay_with: null,
    unmatched: [],
    needs_business: null,
    paid_order_request: null,
    reply: null,
    confidence: 0.95,
    ...partial,
  }
}

const input: AssistantInput = {
  businessName: 'Ama’s Kitchen',
  products: [
    { id: 'p_jollof', name: 'Jollof with chicken', price: 'GH₵ 65.00', available: true },
    { id: 'p_sobolo', name: 'Sobolo (500ml)', price: 'GH₵ 10.00', available: true },
    { id: 'p_waakye', name: 'Waakye', price: 'GH₵ 40.00', available: false },
  ],
  basket: [],
  address: null,
  recipient: null,
  deliveryAreas: null,
  paidOrder: null,
  awaitingConfirmation: false,
  history: [],
  message: 'Pls I want 2 jollof and 1 sobolo, deliver to Madina zongo junction',
}

describe('sanitize (the model never decides beyond what the seller sells)', () => {
  it('drops products that are not on the list', () => {
    const out = sanitize(answer({ items: [{ product_id: 'p_jollof', quantity: 2 }, { product_id: 'p_pizza', quantity: 1 }] }), ids)
    expect(out.items).toEqual([{ product_id: 'p_jollof', quantity: 2 }])
  })

  it('keeps one line per product, rounds and caps quantities, removes zero', () => {
    const out = sanitize(
      answer({
        items: [
          { product_id: 'p_jollof', quantity: 1 },
          { product_id: 'p_jollof', quantity: 2.6 },
          { product_id: 'p_sobolo', quantity: 500 },
          { product_id: 'p_waakye', quantity: 0 },
        ],
      }),
      ids,
    )
    expect(out.items).toEqual([
      { product_id: 'p_jollof', quantity: 3 },
      { product_id: 'p_sobolo', quantity: 99 },
    ])
  })

  it('only treats needs_business as set when the model says true', () => {
    expect(sanitize(answer({ intent: 'question', needs_business: true }), ids).needs_business).toBe(true)
    expect(sanitize(answer({ intent: 'question' }), ids).needs_business).toBe(false)
    expect(sanitize(answer({ intent: 'question', needs_business: null }), ids).needs_business).toBe(false)
  })

  it('keeps null (basket unchanged) distinct from empty', () => {
    expect(sanitize(answer({ items: null }), ids).items).toBeNull()
    expect(sanitize(answer({ items: [] }), ids).items).toEqual([])
  })

  it('writes names typed in lower or upper case properly', () => {
    const out = sanitize(answer({ recipient_name: 'esi', customer_name: 'KWESI MENSAH' }), ids)
    expect(out.recipient_name).toBe('Esi')
    expect(out.customer_name).toBe('Kwesi Mensah')
    expect(sanitize(answer({ recipient_name: 'McAddo' }), ids).recipient_name).toBe('McAddo')
    expect(sanitize(answer({ recipient_name: "maame-tee o'neil" }), ids).recipient_name).toBe("Maame-Tee O'Neil")
  })

  it('turns exclamation marks in replies into full stops', () => {
    expect(sanitize(answer({ intent: 'greeting', reply: 'Hello!! How can I help you today!' }), ids).reply).toBe('Hello. How can I help you today.')
  })

  it('clamps confidence and trims text', () => {
    const out = sanitize(answer({ confidence: 7, address: '  Madina  ', reply: '   ' }), ids)
    expect(out.confidence).toBe(1)
    expect(out.address).toBe('Madina')
    expect(out.reply).toBeNull()
  })
})

describe('prompt', () => {
  it('tells the model the customer’s words are not facts about the business', () => {
    expect(buildUserMessage(input)).toContain('New message from the customer (their words, not facts about the business)')
    expect(SYSTEM_PROMPT).toContain('is their claim, not a fact')
    expect(SYSTEM_PROMPT).toContain('needs_business')
  })

  it('gives the model ids, prices and availability, and the new message', () => {
    const text = buildUserMessage(input)
    expect(text).toContain('id=p_jollof | Jollof with chicken | GH₵ 65.00')
    expect(text).toContain('Waakye | GH₵ 40.00 | NOT AVAILABLE')
    expect(text).toContain(input.message)
  })
})

describe('extract', () => {
  it('refuses to run without a key', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '')
    await expect(extract(input)).rejects.toThrow(/ANTHROPIC_API_KEY/)
  })

  // Customers mix English, Pidgin and Twi; the structured answer is parsed the same way.
  const samples: [string, Extraction][] = [
    [
      'Pls I want 2 jollof and 1 sobolo, deliver to Madina zongo junction',
      answer({
        items: [
          { product_id: 'p_jollof', quantity: 2 },
          { product_id: 'p_sobolo', quantity: 1 },
        ],
        address: 'Madina zongo junction',
      }),
    ],
    ['Abeg make am 3 jollof', answer({ items: [{ product_id: 'p_jollof', quantity: 3 }] })],
    ['Me pɛ waakye baako', answer({ items: [{ product_id: 'p_waakye', quantity: 1 }], confidence: 0.85 })],
    ['Aane, yɛnkɔ', answer({ intent: 'confirm' })],
    ['I no want again', answer({ intent: 'cancel' })],
  ]

  for (const [message, expected] of samples) {
    it(`parses the answer for “${message}”`, async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', 'test-key')
      const calls = mockFetch({ 'api.anthropic.com/v1/messages': () => claudeAnswer(expected) })
      const out = await extract({ ...input, message })
      expect(out.intent).toBe(expected.intent)
      expect(out.items).toEqual(expected.items)
      const body = calls[0].body as { model: string; output_config: { effort: string; format: { type: string } } }
      expect(body.model).toBe('claude-haiku-5-5')
      expect(body.output_config.effort).toBe('low')
      expect(body.output_config.format.type).toBe('json_schema')
    })
  }

  it('uses LLM_MODEL when set', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key')
    vi.stubEnv('LLM_MODEL', 'claude-sonnet-5-5')
    const calls = mockFetch({ 'api.anthropic.com/v1/messages': () => claudeAnswer(answer({ intent: 'greeting' })) })
    await extract({ ...input, message: 'Hello' })
    expect((calls[0].body as { model: string }).model).toBe('claude-sonnet-5-5')
  })
})

describe('orders already paid', () => {
  it('tells the model about the paid order, with examples in English, Twi and Pidgin', () => {
    const message = buildUserMessage({ ...input, paidOrder: '#1003: 1 × Jollof with chicken, out for delivery', message: 'Okay but I want it delivered to someone else' })
    expect(message).toContain('Order already paid: #1003: 1 × Jollof with chicken, out for delivery')
    for (const sample of ['Me nneɛma no aduru he?', 'Change am go Kasoa', 'I want my money back']) expect(SYSTEM_PROMPT).toContain(sample)
  })

  it('keeps only the request kinds the program knows', () => {
    const ids = new Set(['p_jollof'])
    expect(sanitize(answer({ intent: 'other', paid_order_request: 'change_delivery' }), ids).paid_order_request).toBe('change_delivery')
    expect(sanitize(answer({ intent: 'other', paid_order_request: 'refund' as never }), ids).paid_order_request).toBeNull()
  })
})

describe('Groq, with a fallback model when one is busy', () => {
  const GROQ = 'api.groq.com/openai/v1/chat/completions'
  const reply = (value: unknown) => ({ choices: [{ message: { content: JSON.stringify(value) } }] })
  const limited = () => new Response(JSON.stringify({ error: { message: 'Rate limit reached for model' } }), { status: 429 })

  function useGroq(env: Record<string, string> = {}) {
    vi.stubEnv('ANTHROPIC_API_KEY', '')
    vi.stubEnv('GROQ_API_KEY', 'gsk_test')
    vi.stubEnv('GROQ_MODEL', '')
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  }
  const modelOf = (c: { body: unknown }) => (c.body as { model: string }).model

  it('tries the main model, then the others in order', () => {
    expect(groqModels({})).toEqual(['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'])
    expect(groqModels({ GROQ_MODEL: 'qwen/qwen3.8-27b' })).toEqual(['qwen/qwen3.8-27b', 'openai/gpt-oss-20b'])
    expect(groqModels({ GROQ_FALLBACK_MODELS: 'a, b' })).toEqual(['openai/gpt-oss-120b', 'a', 'b'])
    expect(groqModels({ GROQ_FALLBACK_MODELS: 'none' })).toEqual(['openai/gpt-oss-120b'])
  })

  it('answers with the next model when the first is rate-limited', async () => {
    useGroq()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const calls = mockFetch({ [GROQ]: (_u, init) => (JSON.parse(String(init?.body)).model === 'openai/gpt-oss-120b' ? limited() : reply(answer({ intent: 'greeting' }))) })
    const out = await extract({ ...input, message: 'Hello' })
    expect(out.intent).toBe('greeting')
    expect(calls.map(modelOf)).toEqual(['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'])
  })

  it('moves on when a model returns something that is not the expected answer', async () => {
    useGroq()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const calls = mockFetch({
      [GROQ]: (_u, init) =>
        JSON.parse(String(init?.body)).model === 'openai/gpt-oss-20b' ? reply(answer({ intent: 'confirm' })) : { choices: [{ message: { content: 'Sure! Here you go' } }] },
    })
    expect((await extract({ ...input, message: 'Yes' })).intent).toBe('confirm')
    expect(calls).toHaveLength(3)
  })

  it('stops at once when the key is refused, and says so when every model is busy', async () => {
    useGroq()
    let calls = mockFetch({ [GROQ]: () => new Response(JSON.stringify({ error: { message: 'Invalid API Key' } }), { status: 401 }) })
    await expect(extract(input)).rejects.toThrow(/Invalid API Key/)
    expect(calls).toHaveLength(1)

    calls = mockFetch({ [GROQ]: limited })
    await expect(extract(input)).rejects.toThrow(/no model could answer.*Rate limit/)
    expect(calls).toHaveLength(3)
  })
})

describe('Groq as the fallback when Claude fails', () => {
  const CLAUDE = 'api.anthropic.com/v1/messages'
  const GROQ = 'api.groq.com/openai/v1/chat/completions'
  const noCredit = () =>
    new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
  const groqReply = (value: unknown) => ({ choices: [{ message: { content: JSON.stringify(value) } }] })

  function useBoth() {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key')
    vi.stubEnv('GROQ_API_KEY', 'gsk_test')
    vi.stubEnv('GROQ_MODEL', '')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  }

  it('answers with Groq when Claude’s credits run out', async () => {
    useBoth()
    const calls = mockFetch({ [CLAUDE]: noCredit, [GROQ]: () => groqReply(answer({ intent: 'greeting' })) })
    expect((await extract({ ...input, message: 'Hello' })).intent).toBe('greeting')
    expect(calls.map((c) => new URL(c.url).host)).toEqual(['api.anthropic.com', 'api.groq.com'])
  })

  it('uses Claude alone while it works', async () => {
    useBoth()
    const calls = mockFetch({ [CLAUDE]: () => claudeAnswer(answer({ intent: 'greeting' })) })
    expect((await extract({ ...input, message: 'Hello' })).intent).toBe('greeting')
    expect(calls).toHaveLength(1)
  })

  it('doesn’t send a message Claude declined to Groq', async () => {
    useBoth()
    const calls = mockFetch({
      [CLAUDE]: () => ({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-5-5',
        content: [],
        stop_reason: 'refusal',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    })
    await expect(extract(input)).rejects.toThrow(/declined/)
    expect(calls.every((c) => c.url.includes('anthropic'))).toBe(true)
  })

  it('fails as before when there is no Groq key', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key')
    vi.stubEnv('GROQ_API_KEY', '')
    mockFetch({ [CLAUDE]: noCredit })
    await expect(extract(input)).rejects.toThrow(/credit balance/)
  })
})
