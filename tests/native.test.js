const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {EventEmitter} = require('node:events');
const file = path.join(__dirname, '..', 'native.js');
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  class NativePath { constructor(path) { this.path = path; } }
  const queueSet = (queue, id, stream) => [...new Map(queue).set(id, stream)];
  const queueDelete = (queue, id) => {
    const next = new Map(queue);
    next.delete(id);
    return [...next];
  };
  const makeSession = (id, pathname) => ({sessionId: id, path: new NativePath(pathname),
    client: {getItemSFTP: async (path, filename) => ({filename, isDirectory: false, attrs: {size: 3}, path})},
    clone() { return {...this}; }});
  const local = makeSession('local-session', '/Users/test');
  local.clone = function cloneLocal() {
    const copy = makeSession('local-session', this.path.path);
    copy.clone = cloneLocal;
    return copy; // Actual nc.clone constructs a new local filesystem client.
  };
  const remote = makeSession('remote-a', '/upload');
  let remoteEntries = null;
  remote.readDir = async () => remoteEntries || [];
  let lastTransferArgs = null;
  let dialogButtons = [];
  const state = {transferStreams: [], terminal: {all: {
    a: {id: 'a', isActive: false}, b: {id: 'b', isActive: true}},
    tabs: [{id: 'tab-a', tabType: 'terminalTab', terminalId: 'a'}]}};
  const observers = new Set();
  const setTransferStreams = streams => {
    state.transferStreams = streams;
    for (const fn of observers) fn();
  };
  const actions = [];
  const store = {getState: () => state, subscribe(fn) { observers.add(fn); return () => observers.delete(fn); },
    dispatch(action) { actions.push(action);
      if (action.type === 'ACTIVATE_TERMINAL') state.terminal.all[action.payload].isActive = true;
      if (action.type === 'ACTIVATE_TAB') state.terminal.activeTabId = action.payload;
      if (action.type === 'CLOSE_TERMINAL') delete state.terminal.all[action.payload];
    }};
  let stream, uploads = 0;
  const pane = {sftpSessionLeft: local, sftpSessionRight: remote,
    state: {hostLeft: 'localhost', hostRight: {label: 'server-a', address: '192.0.2.1', password: 'SECRET'}},
    // Termius 10.4.1 shape: the 9.38.1 handleTransferFromLocalTo* names are gone.
    handleTransferFromSystemToLeft() {}, handleTransferFromSystemToRight() {},
    async handleTransfer({source, destination, items, skipConflictResolver}) {
      lastTransferArgs = {source, destination, items, skipConflictResolver};
      uploads++;
      stream = new EventEmitter();
      Object.assign(stream, {source: source.clone(), destination: destination.clone(), data: {files: [{source: {path: items[0].filename, origin: items[0]}}]},
        filesCount: 1, filesTransferred: 0, deferredFiles: []});
      if (pane.beforeTransfer) pane.beforeTransfer(stream, state, observers, setTransferStreams);
      setTransferStreams(queueSet(state.transferStreams, 'native-1', stream));
    }};
  const root = {__reactContainer$test: {memoizedProps: {store}, child: {stateNode: pane}}};
  const context = vm.createContext({window: {__kc: {}}, document: {
    getElementById: id => id === 'root' ? root : null,
    querySelectorAll: sel => sel === 'button' ? dialogButtons : [],
  },
    Node: class {}, Map, console, setTimeout, clearTimeout, setInterval, clearInterval});
  if (fs.existsSync(file)) vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  return {bridge: context.window.__kc, state, pane, actions, observers, stream: () => stream,
    setTransferStreams, queueSet, queueDelete, uploads: () => uploads,
    setRemoteEntries: entries => { remoteEntries = entries; },
    setDialogButtons: btns => { dialogButtons = btns; },
    lastTransferArgs: () => lastTransferArgs};
}
const request = {token: 'job-1', session: 'remote-a', local_path: '/Users/test/a.txt',
  local_directory: '/Users/test', filename: 'a.txt', remote_directory: '/upload', size: 3};

test('native upload tracks the exact queue ID and only explicit end means completed', async () => {
  const f = fixture();
  assert.equal(typeof f.bridge.startUpload, 'function');
  await f.bridge.startUpload(request); await flush();
  f.stream().emit('progress', {percentage: 100, transferred: 3, length: 3, filesTransferred: 1});
  assert.equal(f.bridge.transferStatus('job-1').status, 'running');
  f.setTransferStreams(f.queueDelete(f.state.transferStreams, 'native-1'));
  assert.equal(f.bridge.transferStatus('job-1').status, 'running');
  f.stream().filesTransferred = 1;
  f.stream().emit('end');
  const result = f.bridge.transferStatus('job-1');
  assert.equal(result.status, 'completed');
  assert.equal(result.native_task_id, 'native-1');
  assert.ok(!JSON.stringify(result).includes('SECRET'));
  assert.equal(f.observers.size, 0);
});

test('close and errors are not upload success, even at 100 percent', async () => {
  for (const event of ['close', 'error', 'skip']) {
    const f = fixture();
    assert.equal(typeof f.bridge.startUpload, 'function');
    await f.bridge.startUpload(request); await flush();
    f.stream().emit('progress', {percentage: 100});
    f.stream().emit(event, [{error: 'disk full'}]);
    assert.notEqual(f.bridge.transferStatus('job-1').status, 'completed');
    assert.ok(['cancelled', 'failed', 'incomplete'].includes(f.bridge.transferStatus('job-1').status));
  }
});

test('upload validates target directory and refuses duplicate active jobs', async () => {
  const f = fixture();
  assert.equal(typeof f.bridge.startUpload, 'function');
  await assert.rejects(() => f.bridge.startUpload({...request, remote_directory: '/wrong'}), /directory/);
  assert.equal(f.uploads(), 0);
  await f.bridge.startUpload(request); await flush();
  await assert.rejects(() => f.bridge.startUpload({...request, token: 'job-2'}), /already/);
  assert.equal(f.uploads(), 1);
});

test('malformed native transfer queue is rejected before upload', async () => {
  const f = fixture();
  f.setTransferStreams([['malformed-entry']]);
  await assert.rejects(() => f.bridge.startUpload(request));
  assert.equal(f.uploads(), 0);
});

test('session activation uses local action and selects the containing tab', () => {
  const f = fixture();
  assert.equal(typeof f.bridge.activateSession, 'function');
  f.bridge.activateSession('a');
  assert.equal(f.state.terminal.activeTabId, 'tab-a');
  assert.equal(f.state.terminal.all.a.isActive, true);
  assert.ok(f.actions.every(a => a.meta.scope === 'local'));
});

test('unknown close target has no side effect', () => {
  const f = fixture();
  assert.equal(typeof f.bridge.closeSession, 'function');
  assert.throws(() => f.bridge.closeSession('missing'), /session/);
  assert.equal(f.actions.length, 0);
  f.bridge.closeSession('a');
  assert.equal(f.state.terminal.all.a, undefined);
});

test('successful end with skipped or untransferred files stays incomplete', async () => {
  const f = fixture();
  await f.bridge.startUpload(request); await flush();
  f.stream().filesTransferred = 0;
  f.stream().emit('end');
  assert.equal(f.bridge.transferStatus('job-1').status, 'incomplete');
});

test('upload captures destination before the human changes the pane', async () => {
  const f = fixture();
  await f.bridge.startUpload(request); await flush();
  f.pane.sftpSessionRight.path.path = '/other';
  assert.equal(f.stream().destination.path.path, '/upload');
});

test('simultaneous human transfer with identical paths is not attributed to this request', async () => {
  const f = fixture();
  f.pane.beforeTransfer = (stream, state, observers, setTransferStreams) => {
    const other = new EventEmitter();
    // Native pane transfers can share the same clients AND all visible metadata.
    Object.assign(other, stream, {source: {...stream.source}});
    setTransferStreams([...new Map(state.transferStreams).set('unrelated', other)]);
  };
  await f.bridge.startUpload(request); await flush();
  assert.equal(f.bridge.transferStatus('job-1').native_task_id, 'native-1');
});

test('native Retry retains the task ID, updates completion and blocks another upload', async () => {
  const f = fixture();
  await f.bridge.startUpload(request); await flush();
  f.stream().emit('error', [{error: 'temporary failure'}]);
  assert.equal(f.bridge.transferStatus('job-1').status, 'failed');
  await assert.rejects(() => f.bridge.startUpload({...request, token: 'job-2'}), /already/);
  f.stream().filesTransferred = 1;
  f.stream().emit('end');
  assert.equal(f.bridge.transferStatus('job-1').status, 'completed');
  assert.equal(f.bridge.transferStatus('job-1').native_task_id, 'native-1');
  assert.ok(f.bridge.transferStatus('job-1').prior_errors.includes('temporary failure'));
});

// ---- SFTP view: panes, open_sftp, directory changes ---------------------------

// The 10.4.1 tree: the app root (navigation + live Host instances), the two-panel view
// (mounted once the SFTP screen has been opened) and one container per pane.
// Values built inside the vm context have that context's prototypes.
const plain = v => JSON.parse(JSON.stringify(v));

function sftpFixture({mounted = true, left = 'localhost', right, rightConnected = true, path = '/sftp'} = {}) {
  class Host { constructor(o) { Object.assign(this, o); } }
  class NativePath { constructor(p) { this.path = p; } }
  const hosts = {
    a: {local_id: 1, id: 11, label: 'server-a', address: '192.0.2.1'},
    b: {local_id: 2, id: 12, label: 'server-b', address: '192.0.2.2'},
  };
  const live = Object.fromEntries(Object.entries(hosts).map(([k, h]) => [k, new Host(h)]));
  const state = {navigation: {localPath: path}, terminal: {all: {}}, transferStreams: [],
    entities: {hosts: Object.values(hosts).map(h => ({...h, password: 'SECRET'}))}};
  const store = {getState: () => state, dispatch() {}, subscribe() { return () => {}; }};
  const session = (id, p) => ({sessionId: id, path: new NativePath(p), clone() { return {...this}; },
    async changeDirectory(to) { if (to.startsWith('/missing')) throw new Error('No such file'); this.path = new NativePath(to); }});
  const log = [];
  // As in Termius: a view nobody has touched has no hostRight key at all.
  const pane = {state: {hostLeft: left && left !== 'localhost' ? live[left] : left,
      ...(right === undefined ? {} : {hostRight: live[right]})},
    sftpSessionLeft: undefined, sftpSessionRight: undefined,
    async handleTransfer() { log.push('transfer'); },
    handleConnectLeft(h) { log.push(['connectLeft', h && h.label || h]); this.state = {...this.state, hostLeft: h}; },
    handleConnectRight(h) { log.push(['connectRight', h && h.label || h]); this.state = {...this.state, hostRight: h}; }};
  pane.handleSessionUpdateLeft = s => { pane.sftpSessionLeft = s; };
  pane.handleSessionUpdateRight = s => { pane.sftpSessionRight = s; };
  const container = side => {
    const c = {props: {sftpContainerId: 'sftp-container-' + side.toLowerCase(),
        onSessionUpdate: pane['handleSessionUpdate' + side]},
      state: {}, session: null, changed: [],
      ensureSession() {}, getSftpContainerChangedFiles() { return c.changed; },
      handleHostSelected(h) { log.push(['hostSelected' + side, h.label]); pane['handleConnect' + side](h); },
      handleReconnect() { log.push('reconnect' + side); },
      handleCloseError() { log.push('closeError' + side); c.state = {...c.state, error: undefined}; },
      async handleChangeDirectory(to) {
        try { await c.session.changeDirectory(to); c.props.onSessionUpdate(c.session); }
        catch (e) { setTimeout(() => { c.state = {...c.state, error: e.message}; }, 5); }
      }};
    return c;
  };
  const cs = {Left: container('Left'), Right: container('Right')};
  const connect = (side, host) => {
    const s = host === 'localhost' ? session('local-session', '/Users/test') : session('remote-' + side, '/home');
    cs[side].session = s;
    cs[side].state = {connectedHostName: host === 'localhost' ? 'Local' : host.label, isLocal: host === 'localhost'};
    pane['handleSessionUpdate' + side](s);
  };
  if (left) connect('Left', left === 'localhost' ? left : live[left]);
  if (right && rightConnected) connect('Right', live[right]);
  let isMounted = mounted;
  const app = {props: {existingHosts: Object.values(live)}, sftpTab: {id: '/sftp'}, openSftpTab() {},
    openTab(p) { log.push(['openTab', p]); state.navigation.localPath = p; if (p === '/sftp') isMounted = true; }};
  const leftFiber = {stateNode: cs.Left}, rightFiber = {stateNode: cs.Right};
  leftFiber.sibling = rightFiber;
  const paneFiber = {stateNode: pane, child: leftFiber};
  const appFiber = {stateNode: app, get child() { return isMounted ? paneFiber : null; }};
  const root = {__reactContainer$test: {memoizedProps: {store}, child: appFiber}};
  const context = vm.createContext({window: {__kc: {}}, document: {getElementById: id => id === 'root' ? root : null},
    Node: class {}, Map, console, setTimeout, clearTimeout});
  vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  return {bridge: context.window.__kc, pane, cs, app, state, log, live, connect};
}

test('panes report connected sessions and an empty side', () => {
  const f = sftpFixture();
  const view = f.bridge.sftpPanes();
  assert.equal(view.view_open, true);
  assert.deepEqual(plain(view.panes.map(p => [p.side, p.status, p.host])), [['left', 'connected', 'Local'], ['right', 'empty', null]]);
  assert.deepEqual(plain(f.bridge.sftpSessions().map(s => s.id)), ['local-session']);
  assert.ok(!JSON.stringify(view).includes('SECRET'));
});

test('no mounted SFTP view is reported, not an error, and upload says how to open one', async () => {
  const f = sftpFixture({mounted: false});
  assert.deepEqual(plain(f.bridge.sftpPanes()), {view_open: false, panes: []});
  assert.throws(() => f.bridge.sftpSessions(), /open_sftp/);
});

test('a pane still connecting to a new host never exposes the previous session', async () => {
  const f = sftpFixture({right: 'a'});
  assert.equal(f.bridge.sftpSessions().length, 2);
  f.pane.handleConnectRight(f.live.b);          // the old session stays until b connects
  const right = f.bridge.sftpPanes().panes[1];
  assert.equal(right.status, 'connecting');
  assert.equal(right.session_id, null);
  assert.deepEqual(plain(f.bridge.sftpSessions().map(s => s.id)), ['local-session']);
  await assert.rejects(() => f.bridge.startUpload({...request, session: 'remote-Right', remote_directory: '/home'}),
    /not connected/);
});

test('open_sftp auto takes the empty pane next to Local and uses the live Host', async () => {
  const f = sftpFixture({path: '/hosts'});
  const plan = await f.bridge.openSftp({label: 'SERVER-B', side: 'auto', dry_run: false});
  assert.equal(plan.side, 'right');
  assert.equal(plan.action, 'connect');
  assert.equal(plan.local_pane, 'already');
  assert.ok(f.pane.state.hostRight === f.live.b, 'the live Host instance, not the redux copy');
  assert.deepEqual(f.log, [['openTab', '/sftp'], ['hostSelectedRight', 'server-b'], ['connectRight', 'server-b']]);
  assert.ok(!JSON.stringify(plan).includes('SECRET'));
});

test('open_sftp dry run changes nothing, not even the screen', async () => {
  const f = sftpFixture({path: '/hosts'});
  const plan = await f.bridge.openSftp({label: 'server-b', dry_run: true});
  assert.equal(plan.action, 'connect');
  assert.deepEqual(f.log, []);
  assert.equal(f.pane.state.hostRight, undefined);
});

test('open_sftp reuses a pane that already shows the host', async () => {
  const f = sftpFixture({right: 'b'});
  const plan = await f.bridge.openSftp({label: 'server-b', dry_run: false});
  assert.equal(plan.side, 'right');
  assert.equal(plan.action, 'reuse');
  assert.deepEqual(f.log, []);
});

test('open_sftp replaces the remote pane next to Local, but never picks between two remote panes', async () => {
  const f = sftpFixture({right: 'a'});
  const plan = await f.bridge.openSftp({label: 'server-b', dry_run: true});
  assert.equal(plan.side, 'right');
  assert.equal(plan.replaced, 'server-a');
  const g = sftpFixture({left: 'a', right: 'a'});
  await assert.rejects(() => g.bridge.openSftp({label: 'server-b', dry_run: false}), /pass side/);
  assert.deepEqual(g.log, []);
  const plan2 = await g.bridge.openSftp({label: 'server-b', side: 'left', dry_run: true});
  assert.equal(plan2.side, 'left');
});

test('open_sftp refuses a pane with edited files or one still connecting', async () => {
  const f = sftpFixture({right: 'a'});
  f.cs.Right.changed = [['x', {}]];
  await assert.rejects(() => f.bridge.openSftp({label: 'server-b', dry_run: false}), /edited files/);
  const g = sftpFixture({right: 'a', rightConnected: false});
  await assert.rejects(() => g.bridge.openSftp({label: 'server-b', side: 'right', dry_run: false}), /still connecting/);
  assert.deepEqual([...f.log, ...g.log], []);
});

test('open_sftp opens an unmounted view and sets an empty other pane to Local', async () => {
  const f = sftpFixture({mounted: false, left: null});
  const plan = await f.bridge.openSftp({label: 'server-a', dry_run: false});
  assert.equal(plan.view_opened, true);
  assert.equal(plan.side, 'right');
  assert.equal(plan.local_pane, 'set-left');
  assert.deepEqual(f.log.map(x => x[0]), ['openTab', 'hostSelectedRight', 'connectRight', 'connectLeft']);
  assert.equal(f.pane.state.hostLeft, 'localhost');
});

test('open_sftp refuses unknown or ambiguous labels before touching anything', async () => {
  const f = sftpFixture();
  await assert.rejects(() => f.bridge.openSftp({label: 'nope', dry_run: false}), /no saved host/);
  f.state.entities.hosts.push({...f.state.entities.hosts[0], local_id: 9});
  await assert.rejects(() => f.bridge.openSftp({label: 'server-a', dry_run: false}), /2 saved hosts/);
  await assert.rejects(() => f.bridge.openSftp({label: 'server-b', side: 'middle'}), /side/);
  assert.deepEqual(f.log, []);
});

test('directory change goes through the pane and reports a failure with its native text', async () => {
  const f = sftpFixture({right: 'a'});
  const ok = await f.bridge.sftpChangeDirectory('remote-Right', '/srv/app/');
  assert.equal(ok.reached, true);
  assert.equal(f.pane.sftpSessionRight.path.path, '/srv/app/');
  const bad = await f.bridge.sftpChangeDirectory('remote-Right', '/missing');
  assert.equal(bad.reached, false);
  assert.equal(bad.error, 'No such file');
  assert.equal(bad.error_dialog_closed, true);
  assert.equal(f.cs.Right.state.error, undefined);
  await assert.rejects(() => f.bridge.sftpChangeDirectory('remote-Right', 'relative'), /absolute/);
  await assert.rejects(() => f.bridge.sftpChangeDirectory('nope', '/srv'), /not connected/);
});

test('sftpPanes embeds connected sessions when view_open is true and matches sftpSessions', () => {
  const f = sftpFixture({right: 'a'});
  const view = f.bridge.sftpPanes();
  assert.equal(view.view_open, true);
  assert.deepEqual(plain(view.sessions), plain(f.bridge.sftpSessions()));
  const closed = sftpFixture({mounted: false}).bridge.sftpPanes();
  assert.deepEqual(plain(closed), {view_open: false, panes: []});
});

test('waitTransfer wakes immediately on completion or error and returns snapshot on wait-slice timeout', async () => {
  const f1 = fixture();
  await f1.bridge.startUpload(request);
  await flush();
  const slice = await f1.bridge.waitTransfer('job-1', 30);
  assert.equal(slice.status, 'running');
  const t0 = Date.now();
  setTimeout(() => { f1.stream().emit('error', [{error: 'transient'}]); }, 20);
  const errored = await f1.bridge.waitTransfer('job-1', 2000);
  assert.ok(Date.now() - t0 < 500);
  assert.equal(errored.status, 'failed');

  const f2 = fixture();
  await f2.bridge.startUpload(request);
  await flush();
  const t1 = Date.now();
  setTimeout(() => { f2.stream().filesTransferred = 1; f2.stream().emit('end'); }, 20);
  const done = await f2.bridge.waitTransfer('job-1', 2000);
  assert.ok(Date.now() - t1 < 500);
  assert.equal(done.status, 'completed');
  const instant = await f2.bridge.waitTransfer('job-1', 2000);
  assert.equal(instant.status, 'completed');
});

test('native.js scans React fibers once per sftpPanes/openSftp call and caches the store', async () => {
  let rootLookups = 0;
  class Host { constructor(o) { Object.assign(this, o); } }
  const liveA = new Host({local_id: 1, id: 11, label: 'server-a', address: '192.0.2.1'});
  const state = {navigation: {localPath: '/sftp'}, terminal: {all: {}}, transferStreams: [],
    entities: {hosts: [{local_id: 1, id: 11, label: 'server-a', address: '192.0.2.1'}]}};
  const store = {getState: () => state, dispatch() {}, subscribe() { return () => {}; }};
  const pane = {state: {hostLeft: 'localhost', hostRight: liveA},
    sftpSessionLeft: undefined, sftpSessionRight: undefined,
    handleTransfer() {}, handleConnectLeft() {}, handleConnectRight() {}};
  const app = {props: {existingHosts: [liveA]}, sftpTab: {id: '/sftp'}, openSftpTab() {}, openTab() {}};
  const root = {__reactContainer$test: {memoizedProps: {store}, child: {stateNode: app, child: {stateNode: pane}}}};
  const ctx = vm.createContext({
    window: {__kc: {}},
    document: {getElementById: id => { if (id === 'root') { rootLookups++; return root; } return null; }},
    Node: class {}, Map, console, setTimeout, clearTimeout,
  });
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
  const b = ctx.window.__kc;
  rootLookups = 0;
  b.sftpPanes();
  assert.equal(rootLookups, 1);
  rootLookups = 0;
  await b.openSftp({label: 'server-a', dry_run: true});
  assert.equal(rootLookups, 1);
  rootLookups = 0;
  assert.throws(() => b.closeSession('missing'), /session/);
  assert.equal(rootLookups, 0);
});

test('sftp upload pauses for confirmation when remote file exists under on_conflict=ask and allows replace retry', async () => {
  const f = fixture();
  f.setRemoteEntries([{filename: 'a.txt', isDirectory: false, isLink: false, attrs: {size: 99}}]);
  const paused = await f.bridge.startUpload({...request, on_conflict: 'ask'});
  assert.equal(paused.status, 'awaiting_confirmation');
  assert.equal(paused.needs_confirmation, true);
  assert.equal(paused.prompt, 'overwrite');
  assert.equal(paused.transfer_id, null);
  assert.equal(paused.conflict.remote_path, '/upload/a.txt');
  assert.equal(paused.conflict.existing_size, 99);
  assert.equal(paused.conflict.exact_match, true);
  assert.equal(f.uploads(), 0);

  // No pending job lock was left behind, so confirming with on_conflict=replace succeeds immediately.
  const started = await f.bridge.startUpload({...request, token: 'job-2', on_conflict: 'replace'});
  await flush();
  assert.equal(started.status, 'preparing');
  assert.equal(f.uploads(), 1);
  assert.equal(f.lastTransferArgs().skipConflictResolver, true);
  f.stream().filesTransferred = 1;
  f.stream().emit('end');
  assert.equal(f.bridge.transferStatus('job-2').status, 'completed');
});

test('sftp upload detects case-insensitive remote filename conflict under on_conflict=ask', async () => {
  const f = fixture();
  f.setRemoteEntries([{filename: 'A.TXT', isDirectory: false, attrs: {size: 12}}]);
  const paused = await f.bridge.startUpload({...request, on_conflict: 'ask'});
  assert.equal(paused.status, 'awaiting_confirmation');
  assert.equal(paused.needs_confirmation, true);
  assert.equal(paused.conflict.existing_filename, 'A.TXT');
  assert.equal(paused.conflict.exact_match, false);
  assert.equal(f.uploads(), 0);
});

test('sftp upload refuses overwriting an existing directory or symlink even with on_conflict=replace', async () => {
  const f1 = fixture();
  f1.setRemoteEntries([{filename: 'a.txt', isDirectory: true}]);
  await assert.rejects(() => f1.bridge.startUpload({...request, on_conflict: 'replace'}), /directory/);
  assert.equal(f1.uploads(), 0);

  const f2 = fixture();
  f2.setRemoteEntries([{filename: 'a.txt', isDirectory: false, isLink: true}]);
  await assert.rejects(() => f2.bridge.startUpload({...request, on_conflict: 'replace'}), /symbolic link/);
  assert.equal(f2.uploads(), 0);
});

test('waitTransfer wakes immediately when native overwrite modal is visible without clicking buttons', async () => {
  const f = fixture();
  let clicked = 0;
  f.pane.handleTransfer = () => new Promise(() => {}); // Simulate Termius awaiting modal resolution.
  await f.bridge.startUpload(request);
  const modal = {
    textContent: 'File already existsAn item named "a.txt" already exists in this location.StopSkipReplaceDuplicate',
    querySelectorAll: sel => sel === 'button' ? [
      {textContent: 'Stop', click() { clicked++; }},
      {textContent: 'Replace', click() { clicked++; }},
    ] : [],
  };
  const replaceBtn = {textContent: 'Replace', parentElement: modal, click() { clicked++; }};
  const t0 = Date.now();
  setTimeout(() => { f.setDialogButtons([replaceBtn]); }, 30);
  const res = await f.bridge.waitTransfer('job-1', 4000);
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(res.status, 'preparing');
  assert.equal(res.needs_confirmation, true);
  assert.equal(res.prompt, 'overwrite');
  assert.equal(clicked, 0);
});

test('SftpUserError from native overwrite Stop/close resolves as cancelled', async () => {
  const f = fixture();
  class SftpUserError extends Error { constructor() { super('stopped'); this.name = 'SftpUserError'; } }
  f.pane.handleTransfer = async () => { throw new SftpUserError(); };
  await f.bridge.startUpload(request);
  await flush();
  assert.equal(f.bridge.transferStatus('job-1').status, 'cancelled');
});
