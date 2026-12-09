import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { initialState, reduce, renderScreen, visibleEntries, withEntries, type Key, type PortEntry, type TuiState } from 'freeport-cli';

const entry = (port: number, extra: Partial<PortEntry> = {}): PortEntry => ({
  port,
  protocol: 'tcp',
  addresses: ['127.0.0.1'],
  pid: 1000 + port,
  ppid: 1,
  pgid: 1000 + port,
  name: 'node',
  command: `node server-${port}.js`,
  user: 'me',
  uid: 1000,
  startedAt: null,
  uptimeSeconds: 600,
  memoryMB: 120,
  cwd: `/home/me/app-${port}`,
  project: { name: `app-${port}`, root: `/home/me/app-${port}`, type: 'node' },
  git: null,
  gitBranch: port === 5173 ? 'feat/ui' : 'main',
  tag: null,
  system: false,
  systemReason: null,
  docker: null,
  supervisor: null,
  ...extra,
});

const ROWS = [
  entry(22, { name: 'sshd', system: true, systemReason: 'system service (sshd)', project: null }),
  entry(3000),
  entry(5173),
  entry(8080),
  entry(40000),
];

const press = (state: TuiState, ...keys: Array<string | Key>): TuiState => {
  let s = state;
  for (const k of keys) {
    const key: Key = typeof k === 'string' ? (k.length === 1 ? { name: k.toLowerCase(), sequence: k } : { name: k }) : k;
    s = reduce(s, key).state;
  }
  return s;
};

const plain = { enabled: false, bold: (s: string) => s, dim: (s: string) => s, red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s, blue: (s: string) => s, magenta: (s: string) => s, cyan: (s: string) => s, inverse: (s: string) => s };

describe('interactive picker: keys', () => {
  it('moves with arrows and j/k, clamped to the list', () => {
    const s = initialState(ROWS);
    assert.equal(press(s, 'down', 'down').cursor, 2);
    assert.equal(press(s, 'j', 'j', 'k').cursor, 1);
    assert.equal(press(s, 'up').cursor, 0);
    assert.equal(press(s, 'end').cursor, 4);
    assert.equal(press(s, 'G', 'g').cursor, 0);
  });

  it('toggles selection with space and moves down', () => {
    const s = press(initialState(ROWS), 'down', 'space');
    assert.deepEqual([...s.selected], ['tcp:3000:4000']);
    assert.equal(s.cursor, 2);
    assert.deepEqual([...press(s, 'up', 'space').selected], []);
  });

  it('a selects every dev port (TCP 3000–9999, not system), and again clears them', () => {
    const s = press(initialState(ROWS), 'a');
    assert.deepEqual([...s.selected].sort(), ['tcp:3000:4000', 'tcp:5173:6173', 'tcp:8080:9080']);
    assert.equal(press(s, 'a').selected.size, 0);
  });

  it('/ filters by port, project, branch or command; Esc clears', () => {
    let s = press(initialState(ROWS), { sequence: '/' }, 'f', 'e', 'a', 't');
    assert.equal(s.mode, 'filter');
    assert.deepEqual(visibleEntries(s).map((e) => e.port), [5173]);
    s = press(s, 'return');
    assert.equal(s.mode, 'browse');
    assert.equal(s.filter, 'feat');
    assert.deepEqual(visibleEntries(press(s, { sequence: '/' }, 'backspace', 'backspace', 'backspace', 'backspace', '8', '0', '8', '0')).map((e) => e.port), [8080]);
    assert.equal(press(s, 'escape').filter, '');
  });

  it('typed letters go into the filter, not to commands', () => {
    const s = press(initialState(ROWS), { sequence: '/' }, 'q', 'a');
    assert.equal(s.filter, 'qa');
    assert.equal(reduce(s, { name: 'q', sequence: 'q' }).effect, null);
  });

  it('d switches to dev ports only', () => {
    assert.deepEqual(visibleEntries(press(initialState(ROWS), 'd')).map((e) => e.port), [3000, 5173, 8080]);
  });

  it('Enter asks first, then y stops the chosen processes', () => {
    let s = press(initialState(ROWS), 'down', 'space', 'space');
    s = press(s, 'return');
    assert.equal(s.mode, 'confirm');
    assert.match(s.message?.text ?? '', /^Stop 3000 node, 5173 node\? y\/N$/);
    const { effect } = reduce(s, { name: 'y', sequence: 'y' });
    assert.deepEqual(effect?.type === 'kill' ? effect.entries.map((e) => e.port) : null, [3000, 5173]);
    assert.equal(press(s, 'n').mode, 'browse');
  });

  it('Enter without a selection stops the row under the cursor', () => {
    const s = press(initialState(ROWS), 'down', 'down', 'return');
    assert.deepEqual(s.pending.map((e) => e.port), [5173]);
  });

  it('protects system processes unless started with --force', () => {
    const s = press(initialState(ROWS), 'return');
    assert.equal(s.mode, 'browse');
    assert.match(s.message?.text ?? '', /22: system service \(sshd\); start freeport with --force/);
    assert.equal(press(initialState(ROWS, { allowSystem: true }), 'return').mode, 'confirm');
  });

  it('r refreshes, q and Ctrl+C quit, Esc quits when there is no filter', () => {
    const s = initialState(ROWS);
    assert.deepEqual(reduce(s, { name: 'r', sequence: 'r' }).effect, { type: 'refresh' });
    assert.deepEqual(reduce(s, { name: 'q', sequence: 'q' }).effect, { type: 'quit' });
    assert.deepEqual(reduce(s, { name: 'escape' }).effect, { type: 'quit' });
    assert.deepEqual(reduce({ ...s, mode: 'busy' }, { name: 'c', ctrl: true }).effect, { type: 'quit' });
    assert.equal(reduce({ ...s, mode: 'busy' }, { name: 'q', sequence: 'q' }).effect, null);
  });

  it('keeps the cursor on the same row after a refresh', () => {
    const s = press(initialState(ROWS), 'down', 'down', 'down');
    const next = withEntries(s, ROWS.filter((e) => e.port !== 3000));
    assert.equal(visibleEntries(next)[next.cursor]?.port, 8080);
  });
});

describe('interactive picker: screen', () => {
  it('draws title, header, rows, details and help to fit the terminal', () => {
    const s = press(initialState(ROWS), 'down', 'space');
    const lines = renderScreen(s, 100, 14, plain);
    assert.equal(lines.length, 14);
    assert.match(lines[0]!, /^freeport {2}5 ports · 1 selected$/);
    assert.match(lines[2]!, /PORT\s+PID\s+PROJECT\s+BRANCH\s+COMMAND\s+UPTIME\s+MEM/);
    assert.match(lines[4]!, /^ {2}\[✓\]\s+3000\s+4000\s+app-3000\s+main\s+node server-3000\.js\s+10m\s+120 MB$/);
    assert.match(lines[5]!, /^❯ \[ \]\s+5173/);
    assert.match(lines[3]!, /\[SYSTEM\] node server-22\.js/);
    assert.match(lines[11]!, /TCP 127\.0\.0\.1 · Vite|TCP 127\.0\.0\.1/);
    assert.match(lines[13]!, /↑↓ move/);
    for (const l of lines) assert.ok(l.length <= 100, `line too wide: ${l}`);
  });

  it('scrolls to keep the cursor visible in a short terminal, and adapts to narrow widths', () => {
    let s = initialState(ROWS);
    s = press(s, 'end');
    const lines = renderScreen(s, 50, 8, plain);
    assert.equal(lines.length, 8);
    assert.ok(lines.some((l) => l.startsWith('❯') && l.includes('40000')));
    for (const l of lines) assert.ok(l.length <= 50, `line too wide: ${l}`);
  });

  it('says when nothing matches', () => {
    const s = press(initialState(ROWS), { sequence: '/' }, 'z', 'z', 'z');
    assert.ok(renderScreen(s, 80, 10, plain).some((l) => l.includes('No ports match "zzz"')));
  });
});
