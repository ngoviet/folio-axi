// Loaded with `--import` into a CLI under test: reports each explicit `process.exit` on stderr, so
// a test can require that the process ended by letting its event loop drain.
const exit = process.exit.bind(process);
process.exit = /** @type {typeof process.exit} */ (
  (code) => {
    process.stderr.write("[explicit process.exit]\n");
    return exit(code);
  }
);
