---
"@inngest/ai": patch
---

Make `defaultParameters` precedence consistent across adapters: call-time values now win over model-level defaults in the OpenAI, OpenAI Responses, Anthropic, DeepSeek, and Azure OpenAI adapters (matching Gemini), with defaults only filling in fields the call did not set.
