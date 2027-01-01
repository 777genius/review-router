# Local qualification evidence for the GitLab runtime source change

The candidate source is Action commit `c77c6fd376247112be5cb5b610b9fea29dc0517a`. Its only mismatch against the previous Codex qualification's source hashes is `src/codex-oauth/gitlab-account-gateway-runtime.ts`: the SHA-256 changes from `e6e35116125798e24bea55a17a1e78ba4eefa9090823b2245e48c66d1c405eb0` to `d6a2217154781a6a8d80d1072dbb989718d367583af3b901aeb38afc41927f0a`.

On an isolated Linux amd64 worker, the native candidate checks were run against the candidate source:

- The OCR build used Go 1.26.10 with `--test-managed`; its generated manifest matched the committed OCR manifest, and the binary digest check passed.
- The official Codex 0.147.0 Linux archive and binary matched the qualification manifest's SHA-256 values. The tested qualified binary was owned by root and had mode 0555.
- All four native candidate integration suites passed: 23 tests total. They used Node 24.22.3 and synthetic loopback fixtures in a container with external networking disabled.
- The GitLab dispatch runtime regression suite was also included in the focused 34-test unit run for the source change.

The local receipt is `/srv/workers/rr-native-qual-c77-3uUhUaN8/qualification-report.txt` on `workers-fsn1-01` (SHA-256 `e6c8c78cd27254d0f1229a98e4405ece50d51cae0c98c629171ae6ab1c0b51c3`). Detailed logs are in the same scratch directory. These are local test results, not a CI result or a live GitLab E2E. The source archive omitted the unused bundled Action Codex archive, and `npm ci` rebuilt `dist` in scratch before these source-level tests. No live model was invoked. This record does not change release verification requirements.
