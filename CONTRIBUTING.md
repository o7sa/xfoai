# Contributing to XFO-AI

Thanks for helping make AI tools remember!

## Ground rules

- **Local-first, always.** No required cloud services, accounts, or API keys.
- **Graceful degradation.** If a native extension or model fails to load, XFO-AI must keep working with a fallback — never crash.
- **stdout is sacred.** The MCP server speaks JSON-RPC on stdout; all logging goes to stderr. Never use `console.log` in server code paths.
- **Prepared statements only** for SQL.

## Development

```bash
npm install
npm run build
npm run typecheck
npm test
```

Tests use the built-in hashing embedder (`XFO_AI_EMBEDDINGS=hash` semantics), so they run offline and never download a model. Please add tests for new behavior — store logic in `test/store.test.ts`, protocol/CLI behavior in `test/mcp-cli.test.ts`.

## Pull requests

- Keep changes focused and describe the user-visible effect.
- Run `npm run typecheck && npm test` before submitting.
- Update the README if you change tools, CLI flags, or configuration.

## License

XFO-AI is source-available under the XFO-AI Source-Available License
(see [LICENSE](LICENSE)). By submitting a contribution, you agree that
your contribution is provided under that license and you grant the
maintainer the right to use, modify, and relicense it as part of XFO-AI.
