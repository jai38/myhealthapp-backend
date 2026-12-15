import { main } from './check.js';

main(process.argv.slice(2), process.env).then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`[load-check] failed: ${(err as Error).message}\n`);
    process.exit(1);
  },
);
