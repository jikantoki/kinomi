// ワークスペースから検証コマンドを検出する（ローカル決定的判定、LLM不要）。
import fs from 'node:fs';
import path from 'node:path';

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}
function exists(file) {
  try { return fs.existsSync(file); } catch { return false; }
}

function packageManager(root) {
  if (exists(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (exists(path.join(root, 'yarn.lock'))) return 'yarn';
  if (exists(path.join(root, 'bun.lockb')) || exists(path.join(root, 'bun.lock'))) return 'bun';
  return 'npm';
}

function scriptCommand(pm, name) {
  if (name === 'test') return pm === 'bun' ? 'bun run test' : `${pm} test`;
  return pm === 'yarn' ? `yarn ${name}` : `${pm} run ${name}`;
}

const SCRIPT_KINDS = [
  ['test', 'test'],
  ['typecheck', 'typecheck'],
  ['lint', 'lint'],
  ['build', 'build'],
  ['check', 'typecheck'],
];

function detectNode(root, out) {
  const raw = readText(path.join(root, 'package.json'));
  if (!raw) return;
  let pkg;
  try { pkg = JSON.parse(raw); } catch { return; }
  const scripts = pkg.scripts || {};
  const pm = packageManager(root);
  for (const [name, kind] of SCRIPT_KINDS) {
    const body = scripts[name];
    if (!body) continue;
    // npm init の既定プレースホルダは検証にならないので除く
    if (/no test specified/i.test(body)) continue;
    out.push({ command: scriptCommand(pm, name), kind, source: `package.json scripts.${name}` });
  }
}

function detectCargo(root, out) {
  if (!exists(path.join(root, 'Cargo.toml'))) return;
  out.push(
    { command: 'cargo test', kind: 'test', source: 'Cargo.toml' },
    { command: 'cargo check', kind: 'typecheck', source: 'Cargo.toml' },
    { command: 'cargo clippy', kind: 'lint', source: 'Cargo.toml' },
    { command: 'cargo build', kind: 'build', source: 'Cargo.toml' },
  );
}

function detectGo(root, out) {
  if (!exists(path.join(root, 'go.mod'))) return;
  out.push(
    { command: 'go test ./...', kind: 'test', source: 'go.mod' },
    { command: 'go vet ./...', kind: 'lint', source: 'go.mod' },
    { command: 'go build ./...', kind: 'build', source: 'go.mod' },
  );
}

function hasPytestFiles(root) {
  const candidates = ['pytest.ini', 'pyproject.toml', 'setup.cfg', 'tox.ini', 'conftest.py'];
  for (const name of candidates) {
    const text = readText(path.join(root, name));
    if (text && /pytest|\[tool\.pytest/i.test(text)) return name;
    if (name === 'conftest.py' && text !== null) return name;
  }
  for (const dir of ['tests', 'test', '.']) {
    try {
      const entries = fs.readdirSync(path.join(root, dir));
      if (entries.some((e) => /^test_.*\.py$/.test(e) || /_test\.py$/.test(e))) return dir;
    } catch { /* 無いディレクトリは無視 */ }
  }
  return null;
}

function detectPython(root, out) {
  const source = hasPytestFiles(root);
  if (source) out.push({ command: 'python -m pytest', kind: 'test', source: `pytest (${source})` });
}

function detectMakefile(root, out) {
  const text = readText(path.join(root, 'Makefile')) ?? readText(path.join(root, 'makefile'));
  if (!text) return;
  const targets = new Set();
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Za-z0-9_.-]+)\s*:(?!=)/);
    if (m) targets.add(m[1]);
  }
  for (const [name, kind] of SCRIPT_KINDS) {
    if (targets.has(name)) out.push({ command: `make ${name}`, kind, source: 'Makefile' });
  }
}

// 戻り値: [{ command, kind: 'test'|'build'|'lint'|'typecheck', source }]
// testを先頭に、重複コマンドは除く。
export function detectVerifyCommands(workspace) {
  const root = path.resolve(typeof workspace === 'string' ? workspace : workspace?.workspace || workspace?.cwd || '.');
  const found = [];
  detectNode(root, found);
  detectCargo(root, found);
  detectGo(root, found);
  detectPython(root, found);
  detectMakefile(root, found);

  const seen = new Set();
  const unique = found.filter((c) => {
    if (seen.has(c.command)) return false;
    seen.add(c.command);
    return true;
  });
  const order = { test: 0, typecheck: 1, lint: 2, build: 3 };
  return unique.sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9));
}
