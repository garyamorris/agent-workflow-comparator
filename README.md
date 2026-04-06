# Agent Workflow Comparator

A small, neutral app for comparing how **OpenAI**, **Gemini**, and **Claude** behave in the same multi-agent workflow.

It profiles:
- latency
- token usage
- parsed vs raw output
- the shape of the communication trace between agents
- handoff count and traceability heuristics

## What it compares
The app runs the same prompt across all three providers and asks each one to simulate a 3-agent workflow:
- Coordinator
- Researcher
- Critic

The output is normalized into a shared transcript so you can compare communication style, not just final answers.

## Modes
- **Live**: uses your API keys and calls the real provider APIs
- **Demo**: deterministic mock comparison when keys are missing
- **Auto**: live if keys exist, otherwise demo

## Environment variables
Set these for live comparisons:

```bash
OPENAI_API_KEY=...
OPENAI_MODEL=gpt-4.1-mini

GEMINI_API_KEY=...
GEMINI_MODEL=gemini-2.5-flash

ANTHROPIC_API_KEY=...
ANTHROPIC_MODEL=claude-sonnet-4-6
```

## Run

```bash
npm start
```

Then open:

```text
http://localhost:3000
```

## Notes
- The app intentionally keeps the prompt constant across providers.
- The comparison focuses on visible workflow artifacts: handoffs, transcript shape, latency, and token usage.
- If a provider returns non-JSON, the app falls back to raw output and still profiles the run.
