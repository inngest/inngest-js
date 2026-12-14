---
"@inngest/ci": patch
---

Use separate streaming `TextDecoder` instances for stdout and stderr when decoding command output chunks so multi-byte UTF-8 sequences split across chunks are not corrupted
