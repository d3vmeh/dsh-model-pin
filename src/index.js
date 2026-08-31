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

/**
 * agent/request waterfall listener. Resolves the config the machine would use,
 * then pins it: allowed models pass untouched, others are redirected to the
 * fallback (logged once per session and model) or refused. The seed from
 * next() is deep-frozen by dsh, so replacements are fresh objects.
 */
export function createEnforcer({ providers, log }) {
  const logged = new Set()
  return async (payload, next) => {
    const resolved = await next()
    try {
      const cfg = providers[resolved.provider]
      if (cfg === undefined || cfg.allow.includes(resolved.model)) return resolved
      if (cfg.action === 'reject') {
        throw new PinRejectError(
          `model-pin: model "${resolved.model}" is not in the allowed set for provider "${resolved.provider}" (allowed: ${cfg.allow.join(', ')})`)
      }
      const replacement = { ...resolved, model: cfg.fallback }
      const key = `${payload.agent?.id}:${resolved.provider}:${resolved.model}`
      if (!logged.has(key)) {
        if (logged.size >= 1000) logged.delete(logged.values().next().value)
        logged.add(key)
        try {
          log(`model-pin: ${resolved.provider} session=${shortId(payload.agent?.id)} turn ${payload.turn} redirecting ${resolved.model} -> ${cfg.fallback} (not in allow)`)
        } catch { /* logging must not unpin the request */ }
      }
      return replacement
    } catch (error) {
      if (error instanceof PinRejectError) throw error
      try { log(`model-pin: internal error ${error?.stack ?? error}`) } catch { /* never break a turn */ }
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

export function apply(ctx, config = {}) {
  validateConfig(config)
  const providers = resolveProviders(config)
  ctx.logger.exporter({
    export: (m) => {
      const line = m.args?.[0]
      if (typeof line === 'string' && line.startsWith('model-pin:')) console.log(line)
    },
  })
  const log = (line) => ctx.logger.info(line)
  ctx.effect(() => ctx.on('agent/request', createEnforcer({ providers, log })), 'model-pin: enforcement')
  ctx.effect(() => ctx.on('llm/stream', createSwitchWatch({ providers, log })), 'model-pin: switch watch')
}
