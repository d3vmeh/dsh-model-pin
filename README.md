# dsh-model-pin

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin for machines that cannot afford model roulette: keep every model request inside an allowed set per provider, redirect the rest to a fallback (or refuse them), and get a warning whenever a request would make a llama.cpp router reload models.

## The problem it fixes

dsh lets every chat pick its own model, and background helpers can request yet another one. On a machine that can only keep one local model loaded, each stray request either fails or evicts the loaded model: minutes of reloading, prompt cache gone (discussion #3199). Worse, subagents inherit the model their parent session was CREATED with, not the one it currently uses, so they quietly land on stale or wrong routes (#455, #1581).

dsh-model-pin enforces an allow-list at the point where dsh decides which model a step uses. Every request from every session is checked against the list at step boundaries: subagents, retries, and, once the pinned route is logged, session-title and compaction calls too. The one exception is a call that has a model of its own in dsh's settings: a separate model for compaction summaries or chat titles, or the auxiliary model on dsh 0.4. Those calls use that model. The plugin does not redirect or reject them. It prints the switch warning for them if that model is on a provider you listed.

Works with dsh 0.1 and with dsh 0.2 and later. The two hook in differently:

- dsh 0.1.x: the pin replaces the model in the `agent/request` waterfall, whose documentation calls that "the sanctioned switch path". Persisted session data is never rewritten.
- dsh 0.2.x fixes each step's model before `agent/request` runs and refuses changes there. The pin moves a disallowed choice to the fallback with `agent.model.select()` when an agent starts or resumes, right before a step takes new input, and after any later model change. The session records this as an ordinary model change, the same kind of entry the picker writes.

## Install

```
dsh plugin --profile web add dsh-model-pin
```

In the desktop app, install `dsh-model-pin` from the Plugins page instead.

Then in `~/.dsh/profiles/web/cordis.patch.yml` (`profiles/desktop` for the desktop app). A new file ends with a line that is only `[]`. Replace that line, because dsh won't start if there is anything after it.

```yaml
- id: model-pin
  config:
    providers:
      llamacpp:
        allow: [qwen3.8-q4-long, qwen3.8-fast]   # a one-entry list = single-model mode
        fallback: qwen3.8-q4-long                # default: the first allowed entry
        action: redirect                          # redirect (default) | reject
        warnOnSwitch: true
```

Unconfigured providers are never touched. Restart dsh after saving the file.

## What it looks like

The plugin prints these lines in the terminal where dsh runs (on stderr):

```
model-pin: llamacpp session=059a680f turn 3 redirecting qwen3.8 -> qwen3.8-q4-long (not in allow)
model-pin: llamacpp model switch qwen3.8-q4-long -> qwen3.8-fast (a --models-max 1 router reloads now; the previous model's prompt cache is lost)
```

The desktop app has no terminal. There you can see these lines with `/logs` if you also install [dsh-logbook](https://github.com/d3vmeh/dsh-logbook).

With `action: reject`, a disallowed request fails the turn with a clear message instead (`model-pin: model "x" is not in the allowed set for provider "llamacpp" (allowed: ...)`), and dsh's retry never loops on it.

## What you should know

- The web model picker does not know about the pin: it may keep displaying the model you clicked while every request actually runs on the fallback. The redirect line in the terminal (or /logs, if dsh-logbook is installed) shows what actually ran.
- On dsh 0.1.x the pin has the last word over the picker because it registers at profile load, before any agent exists (first-registered waterfall listeners are outermost in cordis). Another root plugin loaded before this one could still override it.
- On dsh 0.2.x, a model change in the middle of a turn (for example a picker click while the agent works) is moved back to the fallback before the next step, so the disallowed model never runs. If the early pin ever misses and a step starts on a disallowed model, dsh does not let plugins change it at that point: that one request runs on it, the terminal says so (`... was already fixed for this step; later steps use <fallback>`), and the next step is back on the fallback.
- A redirected request uses the fallback model's default reasoning effort. The effort you picked for the other model may not exist on the fallback, and dsh would refuse it.
- The switch warning is observation only; it cannot block a reload. Pair it with a one-entry allow-list if you want reloads gone, and give compaction and chat titles no model of their own.
- Cross-provider redirection is out of scope for v1: requests for a provider you did not configure pass through, including a subagent stuck on a deleted provider.
- dsh 0.2 added `allowedModels` for subagents (dsh-tool-subagent). It only limits which models a parent may pick for its subagents and is off by default. dsh-model-pin covers the main agent, the picker and saved defaults too, and the two can run together.
- Related work: [dsh-model-switch](https://github.com/NOirBRight/dsh-model-switch) is the opposite personality: a polished per-role model router with web UI panels, deliberately without global enforcement. dsh-model-pin is config-first, headless-friendly, and about restriction, not routing.

## License

MIT
