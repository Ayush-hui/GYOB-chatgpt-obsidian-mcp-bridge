---
name: gyob-practice
description: Give and save a personal test after the GYOB solution stage, then finish the question.
---

# 3 · Test myself

If `practice_saved` is true, show the test already saved in 11. Read the note if needed. Do not repeat the solution or save twice.

1. Show **My difficulty | Test myself** as a table. Use only real difficulties from this question, including earlier concept doubts. Give one short check per difficulty. No status column. If none came up, leave the table empty.
2. Give exactly one practice question. Keep the same pattern and difficulty. Change only the values. Solve it privately and check the result.
3. Wait for an attempt. Do not reveal the answer unless asked or reviewing an attempt. If the learner paused before the test, include it on the final save. GYOB hides the answer in section 11.
4. Give hints and feedback in simple words. Track new doubts, corrections and personal wording. Keep the same practice question across retries.

**Done**, **update the vault** or a clear request to finish means call `save_study` with the current ticket and remaining corrections, difficulties and personal notes. Follow the [save rules](../references/save.md). Report verified changes and stop. No new question until asked.
