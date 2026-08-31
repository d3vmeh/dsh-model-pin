import { describe, it, expect } from 'vitest'
import {
  Config, PinRejectError, apply, createEnforcer, createSwitchWatch, name, resolveProviders, validateConfig,
} from '../src/index.js'

describe('scaffolding', () => {
  it('exports the plugin name', () => { expect(name).toBe('model-pin') })
})

describe('Config and resolveProviders', () => {
  it('schema defaults', () => {
    const c = new Config({ providers: { p: { allow: ['a'] } } })
    expect(c.providers.p.action).toBe('redirect')
    expect(c.providers.p.warnOnSwitch).toBe(true)
  })
  it('validateConfig rejects empty allow and stray fallback', () => {
    expect(() => validateConfig({ providers: { p: { allow: [] } } })).toThrow('non-empty allow')
    expect(() => validateConfig({ providers: { p: { allow: ['a'], fallback: 'x' } } })).toThrow('not in allow')
    expect(() => validateConfig({ providers: { p: { allow: ['a'], fallback: 'a' } } })).not.toThrow()
    expect(() => validateConfig({})).not.toThrow()
  })
  it('resolveProviders fills defaults', () => {
    const r = resolveProviders({ providers: { p: { allow: ['a', 'b'] } } })
    expect(r.p).toEqual({ allow: ['a', 'b'], fallback: 'a', action: 'redirect', warnOnSwitch: true })
    expect(resolveProviders({ providers: { p: { allow: ['a'], warnOnSwitch: false } } }).p.warnOnSwitch).toBe(false)
  })
})

const seed = (provider, model) => Object.freeze({ provider, model, reasoningEffort: 'low' })
const payload = (id = 'session-abc123', turn = 1) => ({ agent: { id }, turn, step: 1 })

describe('enforcement', () => {
  const setup = (over = {}) => {
    const logs = []
    const providers = resolveProviders({ providers: { llamacpp: { allow: ['good', 'also-good'], ...over } } })
    return { logs, listener: createEnforcer({ providers, log: (l) => logs.push(l) }) }
  }
  it('allowed model passes untouched', async () => {
    const { listener, logs } = setup()
    const out = await listener(payload(), () => Promise.resolve(seed('llamacpp', 'good')))
    expect(out.model).toBe('good')
    expect(out.reasoningEffort).toBe('low')
    expect(logs).toHaveLength(0)
  })
  it('disallowed model redirects to the fallback, keeping other fields', async () => {
    const { listener, logs } = setup()
    const out = await listener(payload(), () => Promise.resolve(seed('llamacpp', 'bad')))
    expect(out.model).toBe('good')
    expect(out.provider).toBe('llamacpp')
    expect(out.reasoningEffort).toBe('low')
    expect(logs[0]).toContain('redirecting bad -> good')
  })
  it('unconfigured provider is untouched', async () => {
    const { listener, logs } = setup()
    const out = await listener(payload(), () => Promise.resolve(seed('other', 'anything')))
    expect(out.model).toBe('anything')
    expect(logs).toHaveLength(0)
  })
  it('reject throws the documented message', async () => {
    const { listener } = setup({ action: 'reject' })
    await expect(listener(payload(), () => Promise.resolve(seed('llamacpp', 'bad'))))
      .rejects.toThrow('model "bad" is not in the allowed set for provider "llamacpp" (allowed: good, also-good)')
    await expect(listener(payload(), () => Promise.resolve(seed('llamacpp', 'bad'))))
      .rejects.toBeInstanceOf(PinRejectError)
  })
  it('redirect log printed once per session and model', async () => {
    const { listener, logs } = setup()
    await listener(payload('session-one'), () => Promise.resolve(seed('llamacpp', 'bad')))
    await listener(payload('session-one', 2), () => Promise.resolve(seed('llamacpp', 'bad')))
    await listener(payload('session-two'), () => Promise.resolve(seed('llamacpp', 'bad')))
    expect(logs).toHaveLength(2)
  })
  it('subagent child on a stale model gets the fallback', async () => {
    const { listener } = setup()
    const out = await listener({ agent: { id: 'deadbeef01' }, turn: 1, step: 1 }, () => Promise.resolve(seed('llamacpp', 'stale-model')))
    expect(out.model).toBe('good')
  })
  it('internal errors are contained and the resolved config returned', async () => {
    const logs = []
    const providers = new Proxy({}, { get: () => { throw new Error('hostile') } })
    const listener = createEnforcer({ providers, log: (l) => logs.push(l) })
    const out = await listener(payload(), () => Promise.resolve(seed('llamacpp', 'bad')))
    expect(out.model).toBe('bad')
    expect(logs[0]).toContain('internal error')
  })
})

describe('switch warning', () => {
  const drain = async (gen) => { const out = []; for await (const c of gen) out.push(c); return out }
  async function* chunks() { yield { type: 'text-delta', text: 'x' }; yield { type: 'finish', reason: { kind: 'stop' } } }
  const setup = (over = {}) => {
    const logs = []
    const providers = resolveProviders({ providers: { llamacpp: { allow: ['a'], ...over } } })
    return { logs, listener: createSwitchWatch({ providers, log: (l) => logs.push(l) }) }
  }
  it('first request silent, change warns, same model silent, alternation warns each time', async () => {
    const { listener, logs } = setup()
    await drain(listener({ provider: 'llamacpp', model: 'a' }, chunks))
    expect(logs).toHaveLength(0)
    await drain(listener({ provider: 'llamacpp', model: 'b' }, chunks))
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('model switch a -> b')
    await drain(listener({ provider: 'llamacpp', model: 'b' }, chunks))
    expect(logs).toHaveLength(1)
    await drain(listener({ provider: 'llamacpp', model: 'a' }, chunks))
    expect(logs).toHaveLength(2)
  })
  it('unconfigured provider and warnOnSwitch false stay silent', async () => {
    const { listener, logs } = setup({ warnOnSwitch: false })
    await drain(listener({ provider: 'llamacpp', model: 'a' }, chunks))
    await drain(listener({ provider: 'llamacpp', model: 'b' }, chunks))
    await drain(listener({ provider: 'other', model: 'c' }, chunks))
    await drain(listener({ provider: 'other', model: 'd' }, chunks))
    expect(logs).toHaveLength(0)
  })
  it('passes chunks through untouched and propagates throws', async () => {
    const { listener } = setup()
    const out = await drain(listener({ provider: 'llamacpp', model: 'a' }, chunks))
    expect(out).toHaveLength(2)
    expect(out[1].type).toBe('finish')
    async function* boom() { yield { type: 'text-delta' }; throw new Error('down') }
    await expect(drain(listener({ provider: 'llamacpp', model: 'a' }, boom))).rejects.toThrow('down')
  })
})

describe('apply', () => {
  function fakeCtx() {
    const listeners = {}
    const state = {}
    return {
      ctx: {
        on: (ev, fn) => { (listeners[ev] ??= []).push(fn); return () => {} },
        effect: (f) => f(),
        logger: { info: () => {}, exporter: (e) => { state.exporter = e } },
      },
      listeners, state,
    }
  }
  it('registers both listeners and a self-filtering exporter', () => {
    const f = fakeCtx()
    apply(f.ctx, { providers: { llamacpp: { allow: ['a'] } } })
    expect(Object.keys(f.listeners)).toEqual(expect.arrayContaining(['agent/request', 'llm/stream']))
    const printed = []
    const orig = console.log
    console.log = (l) => printed.push(l)
    try {
      f.state.exporter.export({ args: ['model-pin: hello'] })
      f.state.exporter.export({ args: ['other: no'] })
      f.state.exporter.export({ args: [7] })
    } finally { console.log = orig }
    expect(printed).toEqual(['model-pin: hello'])
  })
  it('raw empty config tolerated; invalid config throws at apply', () => {
    expect(() => apply(fakeCtx().ctx, undefined)).not.toThrow()
    expect(() => apply(fakeCtx().ctx, { providers: { p: { allow: [] } } })).toThrow('non-empty allow')
  })
})

describe('review polish', () => {
  const drain = async (gen) => { const out = []; for await (const c of gen) out.push(c); return out }
  it('a request that dies before any chunk does not poison switch tracking', async () => {
    const logs = []
    const providers = resolveProviders({ providers: { llamacpp: { allow: ['a'] } } })
    const listener = createSwitchWatch({ providers, log: (l) => logs.push(l) })
    async function* dead() { throw new Error('gate rejected') } // eslint-disable-line require-yield
    await expect(drain(listener({ provider: 'llamacpp', model: 'b' }, dead))).rejects.toThrow('gate rejected')
    async function* ok() { yield { type: 'finish', reason: { kind: 'stop' } } }
    await drain(listener({ provider: 'llamacpp', model: 'a' }, ok))
    expect(logs).toHaveLength(0)   // b never dispatched, so a is not a switch
  })
  it('a throwing logger does not unpin the redirect', async () => {
    const providers = resolveProviders({ providers: { llamacpp: { allow: ['good'] } } })
    const listener = createEnforcer({ providers, log: () => { throw new Error('log dead') } })
    const out = await listener({ agent: { id: 's' }, turn: 1 }, () => Promise.resolve(Object.freeze({ provider: 'llamacpp', model: 'bad' })))
    expect(out.model).toBe('good')
  })
})
