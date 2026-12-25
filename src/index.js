import z from '@deepseek-ai/schemastery'

export const name = 'model-pin'
export const inject = []

export const Config = z.object({
  providers: z.dict(z.object({
    allow: z.array(z.string()).required(),
    fallback: z.string(),
    action: z.union(['redirect', 'reject']).default('redirect'),
    warnOnSwitch: z.boolean().default(true),
  })).default({}),
})

export function validateConfig(config) {
  for (const [provider, c] of Object.entries(config.providers ?? {})) {
    if (!Array.isArray(c.allow) || c.allow.length === 0) {
      throw new Error(`model-pin: provider "${provider}" needs a non-empty allow list`)
    }
    if (c.fallback !== undefined && !c.allow.includes(c.fallback)) {
      throw new Error(`model-pin: provider "${provider}" fallback "${c.fallback}" is not in allow`)
    }
  }
}

/** Fill per-provider defaults: fallback = first allowed, action redirect, warnOnSwitch on. */
export function resolveProviders(config) {
  const out = {}
  for (const [provider, c] of Object.entries(config.providers ?? {})) {
    out[provider] = {
      allow: [...c.allow],
      fallback: c.fallback ?? c.allow[0],
      action: c.action ?? 'redirect',
      warnOnSwitch: c.warnOnSwitch !== false,
    }
  }
  return out
}

/** The deliberate refusal thrown in reject mode; everything else is contained. */
export class PinRejectError extends Error {}

const shortId = (id) => (id === undefined ? 'unknown' : String(id).replace(/^session-/, '').slice(0, 8))

/** Remember a key once, capped so long-lived processes do not grow without bound. */
function onceSet() {
  const seen = new Set()
  return (key) => {
    if (seen.has(key)) return false
    if (seen.size >= 1000) seen.delete(seen.values().next().value)
    seen.add(key)
    return true
  }
}

const safeLog = (log, line) => { try { log(line) } catch { /* logging must not unpin the request */ } }

/**
 * dsh 0.2.x fixes each step's route from agent.model.current() before
 * agent/request runs, so redirects go through agent.model.select(). A no-op
 * for allowed models, unconfigured providers, reject mode, and 0.1.x agents
 * (which have no agent.model).
 */
export function createPinner({ providers, log }) {
  const first = onceSet()
  return (agent) => {
    try {
      const sel = agent?.model?.current?.()
      const cfg = sel && providers[sel.provider]
      if (!cfg || cfg.action === 'reject' || cfg.allow.includes(sel.model)) return
      // The old effort is dropped: the fallback may not support it, and dsh
      // would then fail every step on this saved selection.
      agent.model.select({ provider: sel.provider, model: cfg.fallback })
      if (first(`${agent.id}:${sel.provider}:${sel.model}`)) {
        safeLog(log, `model-pin: ${sel.provider} session=${shortId(agent.id)} redirecting ${sel.model} -> ${cfg.fallback} (not in allow)`)
      }
    } catch (error) {
      safeLog(log, `model-pin: internal error ${error?.stack ?? error}`)
    }
  }
}

/**
 * agent/request waterfall listener. Resolves the config the machine would use,
 * then pins it: allowed models pass untouched, others are refused (reject) or
 * redirected to the fallback with the adapter's default effort. On 0.1.x the redirect replaces the config (the
 * seed is deep-frozen, so it is a fresh object). On 0.2.x dsh throws if this
 * listener changes the route, so a disallowed model reaching here means the
 * early pin missed: the request goes through as fixed and later steps are
 * moved to the fallback.
 */
export function createEnforcer({ providers, log, pin }) {
  const first = onceSet()
  return async (payload, next) => {
    const resolved = await next()
    try {
      const cfg = providers[resolved.provider]
      if (cfg === undefined || cfg.allow.includes(resolved.model)) return resolved
      if (cfg.action === 'reject') {
        throw new PinRejectError(
          `model-pin: model "${resolved.model}" is not in the allowed set for provider "${resolved.provider}" (allowed: ${cfg.allow.join(', ')})`)
      }
      const key = `${payload.agent?.id}:${resolved.provider}:${resolved.model}`
      if (typeof payload.agent?.model?.select === 'function') {
        pin?.(payload.agent)
        if (first(key)) {
          safeLog(log, `model-pin: ${resolved.provider} session=${shortId(payload.agent.id)} turn ${payload.turn} ${resolved.model} was already fixed for this step; later steps use ${cfg.fallback}`)
        }
        return resolved
      }
      if (first(key)) {
        safeLog(log, `model-pin: ${resolved.provider} session=${shortId(payload.agent?.id)} turn ${payload.turn} redirecting ${resolved.model} -> ${cfg.fallback} (not in allow)`)
      }
      const { reasoningEffort: _dropped, ...rest } = resolved   // see createPinner
      return { ...rest, model: cfg.fallback }
    } catch (error) {
      if (error instanceof PinRejectError) throw error
      safeLog(log, `model-pin: internal error ${error?.stack ?? error}`)
      return resolved
    }
  }
}

/**
 * llm/stream passthrough. Observation only (options are frozen): remembers the
 * last model per configured provider and warns on every change of value, since
 * a --models-max 1 llama.cpp router reloads on each one.
 */
export function createSwitchWatch({ providers, log }) {
  const last = new Map()
  return async function* (options, next) {
    let watch = false
    try {
      const cfg = providers[options.provider]
      if (cfg?.warnOnSwitch) {
        watch = true
        const prev = last.get(options.provider)
        if (prev !== undefined && prev !== options.model) {
          log(`model-pin: ${options.provider} model switch ${prev} -> ${options.model} (a --models-max 1 router reloads now; the previous model's prompt cache is lost)`)
        }
      }
    } catch (error) {
      try { log(`model-pin: internal error ${error?.stack ?? error}`) } catch { /* observation must not interfere */ }
    }
    // Record the model only once the backend actually produced a chunk, so a
    // request killed before dispatch (gate rejection, NO_ADAPTER) does not
    // poison later comparisons.
    let first = true
    for await (const chunk of next()) {
      if (first && watch) { first = false; last.set(options.provider, options.model) }
      yield chunk
    }
  }
}

// stdout carries dsh's answer in headless mode and its protocol with --json, ACP and the SDK, so lines go to stderr.
// A write to a closed stderr pipe (a tee that died) comes back as an 'error' event, which ends dsh when nobody listens.
// Listen only while a line of ours is on its way, so dsh's own writes behave as they do without this plugin.
const swallow = () => {}
let writing = 0
const written = () => { if (--writing === 0) process.stderr.off('error', swallow) }
function print(line) {
  if (writing++ === 0) process.stderr.on('error', swallow)
  // Node reports a failed write to the callback first and emits the error on the next tick, before any setImmediate.
  let once = () => { once = () => {}; setImmediate(written) }
  try { process.stderr.write(`${line}\n`, () => once()) } catch { once = () => {}; written() }
}

export function apply(ctx, config = {}) {
  validateConfig(config)
  const providers = resolveProviders(config)
  ctx.logger.exporter({
    export: (m) => {
      const line = m.args?.[0]
      if (typeof line === 'string' && line.startsWith('model-pin:')) print(line)
    },
  })
  const log = (line) => ctx.logger.info(line)
  const pin = createPinner({ providers, log })
  // 0.2.x: pin when an agent appears (new or resumed) and when a step
  // claims input, which runs synchronously just before the step reads its route.
  // A model/selection recorded later (the picker mid-turn) is re-pinned once the
  // append finishes, since dsh refuses an append from inside session/event.
  const agents = new WeakMap()
  ctx.effect(() => ctx.on('agent/created', ({ agent }) => {
    if (agent?.session) agents.set(agent.session, agent)
    pin(agent)
  }), 'model-pin: pin on create')
  ctx.effect(() => ctx.on('agent/inbox/claimed', ({ agent }) => { pin(agent) }), 'model-pin: pin on claim')
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    if (event?.type !== 'model/selection') return
    const agent = agents.get(session)
    if (agent) queueMicrotask(() => pin(agent))
  }), 'model-pin: pin on selection')
  ctx.effect(() => ctx.on('agent/request', createEnforcer({ providers, log, pin })), 'model-pin: enforcement')
  ctx.effect(() => ctx.on('llm/stream', createSwitchWatch({ providers, log })), 'model-pin: switch watch')
}
