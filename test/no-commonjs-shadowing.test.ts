// The build compiles to CommonJS, where a local named `exports`, `module` or `require` hides the module's own.
// A local `exports` in the dev seed made its compiled code read a constant from the wrong object, and every dev
// reseed failed while the TypeScript sources (tests, tsx) worked. This keeps those names out of local bindings.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('no local binding hides a CommonJS name', () => {
  it('src declares no variable, function or parameter named exports, module or require', () => {
    const bad = /\b(?:const|let|var|function)\s+(?:exports|module|require)\b|[(,]\s*(?:exports|module|require)\s*[?:,)=]/;
    const hits = files(path.resolve('src')).flatMap((f) =>
      fs
        .readFileSync(f, 'utf8')
        .split('\n')
        .map((line, i) => ({ f, i: i + 1, line }))
        .filter(({ line }) => !line.trim().startsWith('//') && !line.trim().startsWith('*') && bad.test(line)),
    );
    expect(hits.map((h) => `${path.relative('.', h.f)}:${h.i}`)).toEqual([]);
  });
});
