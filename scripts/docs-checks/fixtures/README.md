# Captured Mintlify CLI output

Captured on December 2, 2026 from `uselemma/lemma@bf6bf9190f8f87b3f01bd9d7da2d6f2e7b2f06ec`, `docs/`, with `mint@4.3.121`.

| File | Command | Exit code |
| --- | --- | --- |
| `validate.json` | `mint validate --format json` | 0 |
| `broken-links.txt` | `CI=1 mint broken-links --check-anchors --check-redirects` | 1 |
| `broken-links-clean.txt` | `mint broken-links --check-anchors --check-redirects --files "getting-started/**/*.mdx"` (raw terminal output, spinner escapes included) | 0 |

Neither command reports how many pages it checked, so the checks count the `.mdx` files under `docs/` themselves.
