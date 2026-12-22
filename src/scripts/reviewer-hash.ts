/**
 * Prints the value of REVIEWER_CODE_HASH for a 6-digit code read from stdin, so the code itself is never stored.
 * Needs the deployment's OTP_HMAC_SECRET in the environment (the hash is keyed with it). Only the hash goes to stdout.
 * Deliberately loads no app configuration and no .env file.
 */
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { KeyedHasher } from '../modules/phone-auth/keyed-hash.js';

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const secret = process.env.OTP_HMAC_SECRET ?? '';
if (secret.length < 32) fail('Set OTP_HMAC_SECRET (the deployment\'s value, at least 32 characters) in the environment first.');

// What is typed is not echoed.
const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
const terminal = process.stdin.isTTY === true;
const rl = readline.createInterface({ input: process.stdin, output: muted, terminal });
if (terminal) process.stderr.write('6-digit reviewer code (not shown): ');

let answered = false;
rl.once('line', (line) => {
  answered = true;
  rl.close();
  if (terminal) process.stderr.write('\n');
  const code = line.trim();
  if (!/^\d{6}$/.test(code)) fail('The code must be exactly 6 digits.');
  if (/^(\d)\1{5}$/.test(code) || '0123456789'.includes(code) || '9876543210'.includes(code)) fail('Choose a code that is not all one digit or a straight run.');
  process.stdout.write(`${new KeyedHasher(secret).hash('reviewer_code', code)}\n`);
});
rl.once('close', () => {
  if (!answered) fail('No code given.');
});
