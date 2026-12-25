import { describe, it, expect, vi } from 'vitest'
import {
  Config, PinRejectError, apply, createEnforcer, createPinner, createSwitchWatch, name, resolveProviders, validateConfig,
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
  it('disallowed model redirects to the fallback, dropping the effort the fallback may not support', async () => {
    const { listener, logs } = setup()
    const out = await listener(payload(), () => Promise.resolve(Object.freeze({ ...seed('llamacpp', 'bad'), maxTokens: 512 })))
    expect(out.model).toBe('good')
    expect(out.provider).toBe('llamacpp')
    expect(out.maxTokens).toBe(512)
    expect('reasoningEffort' in out).toBe(false)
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
    const state = { disposers: [] }
    return {
      ctx: {
        on: (ev, fn) => { (listeners[ev] ??= []).push(fn); return () => {} },
        effect: (f) => { state.disposers.push(f()) },
        logger: { info: () => {}, exporter: (e) => { state.exporter = e } },
      },
      listeners, state,
    }
  }
  it('registers both listeners and an exporter', () => {
    const f = fakeCtx()
    apply(f.ctx, { providers: { llamacpp: { allow: ['a'] } } })
    expect(Object.keys(f.listeners)).toEqual(expect.arrayContaining(['agent/request', 'llm/stream']))
  })
  it('prints only its own log lines, on stderr and never on stdout', () => {
    const f = fakeCtx(); apply(f.ctx, { providers: { llamacpp: { allow: ['a'] } } })
    const exporter = f.state.exporter
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((_line, done) => { done?.(); return true })
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      exporter.export({ args: ['model-pin: hello'] })
      exporter.export({ args: ['other-plugin: hello'] })
      exporter.export({ args: [new Error('not a string')] })
      expect(err.mock.calls.map(([line]) => line)).toEqual(['model-pin: hello\n'])
      expect(out).not.toHaveBeenCalled()
      expect(log).not.toHaveBeenCalled()
    } finally { err.mockRestore(); out.mockRestore(); log.mockRestore(); for (const d of f.state.disposers.splice(0)) d?.() }
  })

  it('survives a closed stderr pipe, and listens for its error only while a line of its own is on its way', async () => {
    await new Promise((resolve) => setImmediate(resolve))   // lines of earlier tests have settled
    const before = process.stderr.listenerCount('error')
    const f = fakeCtx(); apply(f.ctx, { providers: { llamacpp: { allow: ['a'] } } })
    const exporter = f.state.exporter
    const callbacks = []
    const finish = (error) => callbacks.shift()(error)
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((_line, done) => { callbacks.push(done); return true })
    try {
      exporter.export({ args: ['model-pin: hello'] })
      exporter.export({ args: ['model-pin: hello'] })
      expect(process.stderr.listenerCount('error')).toBe(before + 1)
      finish(new Error('write EPIPE'))
      // Node emits the error one tick after it has called back, so the listener has to outlive the callback.
      await new Promise((resolve) => process.nextTick(resolve))
      expect(process.stderr.listenerCount('error')).toBe(before + 1)
      expect(() => process.stderr.emit('error', new Error('write EPIPE'))).not.toThrow()
      // The second line is still on its way, so the listener stays after the first one is done.
      await new Promise((resolve) => setImmediate(resolve))
      expect(process.stderr.listenerCount('error')).toBe(before + 1)
      const last = callbacks.shift()
      last(new Error('write EPIPE')); last(new Error('write EPIPE'))   // a wrapper around stderr may call back twice
      await new Promise((resolve) => setImmediate(resolve))
      // dsh's own stderr writes fail as they do without the plugin.
      expect(process.stderr.listenerCount('error')).toBe(before)
      exporter.export({ args: ['model-pin: hello'] })   // and the next line of the plugin is covered again
      expect(process.stderr.listenerCount('error')).toBe(before + 1)
      callbacks.shift()(null)
      await new Promise((resolve) => setImmediate(resolve))
      expect(process.stderr.listenerCount('error')).toBe(before)
      err.mockImplementation(() => { throw new Error('closed') })
      expect(() => exporter.export({ args: ['model-pin: hello'] })).not.toThrow()
      expect(process.stderr.listenerCount('error')).toBe(before)
    } finally { err.mockRestore(); for (const d of f.state.disposers.splice(0)) d?.() }
  })
  it('still listens one tick after the write of a single line has called back, which is when Node reports the error', async () => {
    await new Promise((resolve) => setImmediate(resolve))
    const before = process.stderr.listenerCount('error')
    const f = fakeCtx(); apply(f.ctx, { providers: { llamacpp: { allow: ['a'] } } })
    const exporter = f.state.exporter
    let done
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((_line, callback) => { done = callback; return true })
    try {
      exporter.export({ args: ['model-pin: hello'] })
      done(new Error('write EPIPE'))
      await new Promise((resolve) => process.nextTick(resolve))
      expect(process.stderr.listenerCount('error')).toBe(before + 1)
      await new Promise((resolve) => setImmediate(resolve))
      expect(process.stderr.listenerCount('error')).toBe(before)
    } finally { err.mockRestore(); for (const d of f.state.disposers.splice(0)) d?.() }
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

// dsh 0.2.x: the route is fixed from agent.model.current() before agent/request
// runs, and agent/request may no longer change it.
function fakeAgent(provider, model, reasoningEffort) {
  let sel = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
  const selects = []
  return {
    id: 'session-abc123',
    session: { id: 'session-abc123' },
    selects,
    model: { current: () => ({ ...sel }), select: (s) => { selects.push(s); sel = { ...s } } },
  }
}

describe('0.2.x pinning through agent.model.select()', () => {
  const setup = (over = {}) => {
    const logs = []
    const providers = resolveProviders({ providers: { llamacpp: { allow: ['good', 'also-good'], ...over } } })
    return { logs, pin: createPinner({ providers, log: (l) => logs.push(l) }) }
  }
  it('selects the fallback for a disallowed model, without the old effort', () => {
    const { pin, logs } = setup()
    const agent = fakeAgent('llamacpp', 'bad', 'xhigh')
    pin(agent)
    expect(agent.selects).toEqual([{ provider: 'llamacpp', model: 'good' }])
    expect(logs[0]).toContain('redirecting bad -> good')
  })
  it('leaves allowed models, other providers, reject mode and 0.1.x agents alone', () => {
    const { pin, logs } = setup()
    const allowed = fakeAgent('llamacpp', 'also-good')
    const other = fakeAgent('other', 'anything')
    pin(allowed); pin(other); pin({ id: 'old' }); pin(undefined)
    expect(allowed.selects).toHaveLength(0)
    expect(other.selects).toHaveLength(0)
    const r = setup({ action: 'reject' })
    const bad = fakeAgent('llamacpp', 'bad')
    r.pin(bad)
    expect(bad.selects).toHaveLength(0)
    expect(logs).toHaveLength(0)
  })
  it('a throwing select is contained and logged', () => {
    const { pin, logs } = setup()
    const agent = fakeAgent('llamacpp', 'bad')
    agent.model.select = () => { throw new Error('closed') }
    expect(() => pin(agent)).not.toThrow()
    expect(logs[0]).toContain('internal error')
  })
  it('enforcer leaves the route alone on 0.2.x in redirect mode and re-pins for the next step', async () => {
    const logs = []
    const providers = resolveProviders({ providers: { llamacpp: { allow: ['good'] } } })
    const listener = createEnforcer({ providers, log: (l) => logs.push(l), pin: createPinner({ providers, log: (l) => logs.push(l) }) })
    const agent = fakeAgent('llamacpp', 'bad')
    const out = await listener({ agent, turn: 1, step: 1 }, () => Promise.resolve(seed('llamacpp', 'bad')))
    expect(out.model).toBe('bad')
    expect(agent.selects[0].model).toBe('good')
    expect(logs.join('\n')).toContain('already fixed')
  })
  it('enforcer keeps replacing the config for 0.1.x agents even with a pinner passed', async () => {
    const providers = resolveProviders({ providers: { llamacpp: { allow: ['good'] } } })
    const listener = createEnforcer({ providers, log: () => {}, pin: createPinner({ providers, log: () => {} }) })
    const out = await listener({ agent: { id: 'session-old' }, turn: 1 }, () => Promise.resolve(seed('llamacpp', 'bad')))
    expect(out.model).toBe('good')
  })
  it('enforcer still rejects on 0.2.x', async () => {
    const providers = resolveProviders({ providers: { llamacpp: { allow: ['good'], action: 'reject' } } })
    const listener = createEnforcer({ providers, log: () => {} })
    await expect(listener({ agent: fakeAgent('llamacpp', 'bad'), turn: 1 }, () => Promise.resolve(seed('llamacpp', 'bad'))))
      .rejects.toBeInstanceOf(PinRejectError)
  })
})

describe('apply on 0.2.x', () => {
  function fakeCtx() {
    const listeners = {}
    return {
      ctx: {
        on: (ev, fn) => { (listeners[ev] ??= []).push(fn); return () => {} },
        effect: (f) => f(),
        logger: { info: () => {}, exporter: () => {} },
      },
      fire: (ev, ...args) => listeners[ev]?.forEach((fn) => fn(...args)),
      listeners,
    }
  }
  const config = { providers: { llamacpp: { allow: ['good'] } } }
  it('pins on agent/created and agent/inbox/claimed synchronously', () => {
    const f = fakeCtx()
    apply(f.ctx, config)
    const a = fakeAgent('llamacpp', 'bad')
    f.fire('agent/created', { agent: a })
    expect(a.selects).toHaveLength(1)
    const b = fakeAgent('llamacpp', 'bad')
    f.fire('agent/inbox/claimed', { agent: b, message: {}, turn: 1 })
    expect(b.selects).toHaveLength(1)
  })
  it('an agent/created payload without a session is still pinned and does not throw', () => {
    const f = fakeCtx()
    apply(f.ctx, config)
    const a = fakeAgent('llamacpp', 'bad')
    delete a.session
    expect(() => f.fire('agent/created', { agent: a })).not.toThrow()
    expect(a.selects).toHaveLength(1)
  })
  it('a later model/selection event re-pins after the append finishes', async () => {
    const f = fakeCtx()
    apply(f.ctx, config)
    const a = fakeAgent('llamacpp', 'good')
    f.fire('agent/created', { agent: a })
    a.model.select({ provider: 'llamacpp', model: 'bad' })   // the picker, mid-turn
    a.selects.length = 0
    f.fire('session/event', a.session, { type: 'model/selection', data: {} })
    expect(a.selects).toHaveLength(0)                        // never inside the append
    await Promise.resolve()
    expect(a.selects).toEqual([{ provider: 'llamacpp', model: 'good' }])
    f.fire('session/event', a.session, { type: 'user/message', data: {} })
    f.fire('session/event', { id: 'unknown' }, { type: 'model/selection', data: {} })
    await Promise.resolve()
    expect(a.selects).toHaveLength(1)
  })
})
