// Local adapter based on inspection of Termius 9.38.1 and 10.4.1. Private APIs:
// missing/ambiguous shapes are refused. No credentials or arbitrary Redux data
// cross the bridge. Runtime compatibility must still be checked on the real app.
(() => {
  const bridge = window.__kc;
  const walkFibers = fn => {
    const root = document.getElementById('root');
    const key = root && Object.keys(root).find(k => k.startsWith('__reactContainer'));
    if (!key) throw new Error('Termius React root unavailable');
    const seen = new WeakSet(), stack = [root[key]];
    for (let visited = 0; stack.length && visited < 60000; visited++) {
      const f = stack.pop();
      if (!f || typeof f !== 'object' || seen.has(f)) continue;
      seen.add(f);
      if (fn(f) === false) break;
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
    }
  };
  const instances = pred => {
    const found = new Set();
    walkFibers(f => {
      const n = f.stateNode;
      try { if (n && typeof n === 'object' && !(n instanceof Node) && pred(n)) found.add(n); } catch (e) {}
    });
    return [...found];
  };
  const isValidStore = s => !!(s && typeof s.getState === 'function' && typeof s.dispatch === 'function');
  let cachedStore = null;
  const store = () => {
    if (isValidStore(cachedStore)) return cachedStore;
    walkFibers(f => {
      const p = f.memoizedProps;
      const s = p?.store || p?.value?.store;
      if (isValidStore(s)) { cachedStore = s; return false; }
    });
    if (isValidStore(cachedStore)) return cachedStore;
    throw new Error('compatible Termius store not found');
  };
  // The two-panel SFTP component. Identified by what this adapter uses (the shared
  // transfer entry point, both pane sessions and both pane hosts), not by the
  // per-direction handler names: 9.38.1 had handleTransferFromLocalToLeft/Right,
  // 10.4.1 replaced them with handleTransferFromSystemToLeft/Right.
  // A freshly mounted view's state is {dragSource, hostLeft: 'localhost'}: hostRight
  // only appears once that pane has been given a host, so either key will do.
  const isPane = n => typeof n.handleTransfer === 'function'
    && 'sftpSessionLeft' in n && 'sftpSessionRight' in n
    && !!n.state && typeof n.state === 'object' && ('hostLeft' in n.state || 'hostRight' in n.state);
  const isContainer = n => typeof n.ensureSession === 'function' && n.props
    && typeof n.props.sftpContainerId === 'string';
  const scanSftp = ({needApp = false, needHosts = false} = {}) => {
    const panesSet = new Set(), containersList = new Set();
    const apps = needApp ? new Set() : null;
    const hostsLists = needHosts ? new Set() : null;
    const checkStore = !isValidStore(cachedStore);
    walkFibers(f => {
      if (checkStore && !cachedStore) {
        const p = f.memoizedProps;
        const s = p?.store || p?.value?.store;
        if (isValidStore(s)) cachedStore = s;
      }
      const n = f.stateNode;
      if (!n || typeof n !== 'object' || n instanceof Node) return;
      try { if (isPane(n)) panesSet.add(n); } catch (e) {}
      try { if (isContainer(n)) containersList.add(n); } catch (e) {}
      if (apps) try { if (typeof n.openTab === 'function' && typeof n.openSftpTab === 'function') apps.add(n); } catch (e) {}
      if (hostsLists) try { if (typeof n.connectToHostsImpl === 'function') hostsLists.add(n); } catch (e) {}
    });
    return {panes: [...panesSet], containersList: [...containersList],
      apps: apps ? [...apps] : null, hostsLists: hostsLists ? [...hostsLists] : null};
  };
  const maybePane = pre => {
    const found = pre || instances(isPane);
    if (found.length > 1) throw new Error(`${found.length} SFTP views are mounted in this Termius window; nothing was done`);
    return found[0] || null;
  };
  const pane = pre => {
    const p = maybePane(pre);
    if (!p) throw new Error('no SFTP view is open in this Termius window; call open_sftp, or open SFTP in Termius');
    return p;
  };
  const SIDES = ['Left', 'Right'];
  // One container per pane (sftp-container-left/right): it runs the connection flow,
  // holds the connected session and the listing state. Tied to the pane through the
  // session callback the pane hands it, so a container of some other view never matches.
  const containers = (p, pre) => {
    const out = {};
    for (const n of (pre || instances(isContainer))) {
      for (const side of SIDES) {
        if (n.props.onSessionUpdate === p['handleSessionUpdate' + side]
            || (!p['handleSessionUpdate' + side] && n.props.sftpContainerId === 'sftp-container-' + side.toLowerCase())) {
          if (out[side] && out[side] !== n) throw new Error(`SFTP ${side.toLowerCase()} pane is ambiguous; nothing was done`);
          out[side] = n;
        }
      }
    }
    return out;
  };
  const hostLabel = h => h === 'localhost' ? 'Local'
    : h && typeof h === 'object' ? h.label || h.address || null : h ? String(h) : null;
  const hostKey = h => h == null ? null : h === 'localhost' ? 'localhost'
    : typeof h === 'object' ? String(h.id ?? h.local_id ?? `${h.address}|${h.label}`) : String(h);
  // What one pane shows. `connected` only when the container's live session is the one
  // the pane will transfer with AND it belongs to the requested host: right after a host
  // change the pane still holds the previous session until the new one connects.
  const paneStatus = (p, side, cs) => {
    const host = p.state?.['host' + side], session = p['sftpSession' + side], c = cs[side];
    const local = host === 'localhost';
    const out = {side: side.toLowerCase(), host: hostLabel(host),
      address: host && typeof host === 'object' ? host.address || null : null, local,
      status: 'empty', session_id: null, directory: null, loading: false, error: null, prompt: null};
    if (!host) return out;
    if (!c) {
      out.status = session?.sessionId ? 'connected' : 'connecting';
    } else {
      const st = c.state || {};
      const want = hostLabel(host);
      const sameHost = local ? !!st.isLocal
        : !st.isLocal && !!st.connectedHostName
          && [host.label, host.address, want].includes(st.connectedHostName);
      out.loading = !!st.isLoading;
      out.error = st.error ? String(st.error).slice(0, 500) : null;
      if (st.connectionError) {
        out.status = 'error'; out.error = String(st.connectionError).slice(0, 500);
      } else if (c.session && c.session === session && session.sessionId && sameHost) {
        out.status = 'connected';
      } else {
        out.status = 'connecting';
      }
    }
    if (out.status === 'connected') {
      out.session_id = session.sessionId;
      out.directory = session.path?.path || null;
    } else if (out.status === 'connecting') {
      // A connection flow that waits for the human: a password field or a host-key question.
      const el = document.getElementById('sftp-container-' + side.toLowerCase());
      const text = (el && typeof el.textContent === 'string' && el.textContent) || '';
      if (/can not be established|host key|fingerprint/i.test(text)) out.prompt = 'host-key';
      else if (el && typeof el.querySelector === 'function' && el.querySelector('input[type="password"]')) out.prompt = 'password';
    }
    return out;
  };
  const dispatch = (s, type, payload) => s.dispatch({type, payload, meta: {scope: 'local'}});
  const requireSession = (s, id) => {
    if (!s.getState().terminal?.all?.[id]) throw new Error('terminal session not found');
  };
  const norm = s => String(s || '').replace(/\/+$/, '') || '/';
  // Connected panes only: a pane whose new host is still connecting holds the PREVIOUS
  // session, which must never be listed or uploaded to under the new host's name.
  const sessionEntries = (p, preCs) => {
    const cs = preCs || containers(p);
    return SIDES.map(side => ({side, session: p['sftpSession' + side], host: p.state?.['host' + side],
      status: paneStatus(p, side, cs)})).filter(e => e.session?.sessionId && e.status.status === 'connected');
  };
  const transferQueue = s => {
    // 9.38.1 reducers serialize the Map as [...map] after every add/remove.
    const rows = s.getState().transferStreams;
    if (!Array.isArray(rows) || rows.some(row => !Array.isArray(row) || row.length !== 2
        || typeof row[0] !== 'string' || !row[1] || typeof row[1] !== 'object')) {
      throw new Error('unsupported native SFTP interface: transfer queue shape');
    }
    const queue = new Map(rows);
    if (queue.size !== rows.length) throw new Error('unsupported native SFTP interface: duplicate task ID');
    return queue;
  };
  const jobs = new Map();
  const uploadTag = Symbol('termius-local-upload');
  const detectOverwriteDialog = filename => {
    if (!filename || typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return false;
    const want = String(filename);
    for (const b of document.querySelectorAll('button')) {
      if ((b.textContent || '').trim() !== 'Replace') continue;
      let n = b;
      for (let i = 0; i < 12 && n.parentElement; i++) {
        n = n.parentElement;
        const text = n.textContent || '';
        if (!/file already exists/i.test(text)) continue;
        if (!text.includes(want)) continue;
        const buttons = typeof n.querySelectorAll === 'function' ? [...n.querySelectorAll('button')] : [];
        if (buttons.some(x => ['Stop', 'Skip'].includes((x.textContent || '').trim()))) return true;
      }
    }
    return false;
  };
  const findRemoteConflict = async (destination, filename) => {
    if (typeof destination.readDir !== 'function') return null;
    const entries = await destination.readDir();
    if (!Array.isArray(entries)) return null;
    const exact = entries.find(e => e && e.filename === filename);
    if (exact) return {entry: exact, exact: true};
    const lower = filename.toLowerCase();
    const ci = entries.find(e => e && typeof e.filename === 'string' && e.filename.toLowerCase() === lower);
    return ci ? {entry: ci, exact: false} : null;
  };
  const visibleJob = j => {
    const awaitingDialog = !j.finalized && !j.nativeId && j.status === 'preparing' && detectOverwriteDialog(j.filename);
    return {
      transfer_id: j.token, native_task_id: j.nativeId || null,
      status: j.status, finalized: j.finalized,
      needs_confirmation: awaitingDialog, prompt: awaitingDialog ? 'overwrite' : null,
      session: j.session, local_path: j.localPath,
      remote_directory: j.remoteDirectory, filename: j.filename, size: j.size,
      progress: {...j.progress}, error: j.error || null, prior_errors: [...j.priorErrors],
    };
  };
  const progressFields = ['percentage', 'transferred', 'remaining', 'length', 'speed', 'filesTransferred'];
  const errorText = e => String(Array.isArray(e) ? e.map(x => x?.error || 'transfer error').join('; ')
    : e?.message || e || 'transfer error').slice(0, 2000);

  bridge.activateSession = id => {
    const s = store(); requireSession(s, id);
    const data = s.getState();
    const tabs = (data.terminal.tabs || []).filter(t =>
      t.tabType === 'terminalTab' ? t.terminalId === id :
        t.tabType === 'workspaceTab' && data.workspace?.all?.[t.workspaceId]?.layout?.has(id));
    if (tabs.length !== 1) throw new Error('containing tab is missing or ambiguous; nothing switched');
    dispatch(s, 'ACTIVATE_TAB', tabs[0].id);
    dispatch(s, 'ACTIVATE_TERMINAL', id);
    return {requested: true, tab_id: tabs[0].id};
  };
  bridge.closeSession = id => {
    const s = store(); requireSession(s, id);
    dispatch(s, 'CLOSE_TERMINAL', id);
    return {requested: true};
  };
  const formatSession = e => ({
    id: e.session.sessionId, side: e.side.toLowerCase(),
    local: e.session.sessionId === 'local-session',
    label: typeof e.host === 'object' ? e.host?.label || null : e.host || null,
    address: typeof e.host === 'object' ? e.host?.address || null : null,
    directory: e.session.path?.path || null,
  });
  bridge.sftpSessions = () => {
    const scan = scanSftp();
    const p = pane(scan.panes);
    return sessionEntries(p, containers(p, scan.containersList)).map(formatSession);
  };
  // Both panes whatever their state, and whether the SFTP view exists at all.
  bridge.sftpPanes = () => {
    const scan = scanSftp();
    const p = maybePane(scan.panes);
    if (!p) return {view_open: false, panes: []};
    const cs = containers(p, scan.containersList);
    const entries = SIDES.map(side => ({side, session: p['sftpSession' + side],
      host: p.state?.['host' + side], status: paneStatus(p, side, cs)}));
    const sessions = entries
      .filter(e => e.session?.sessionId && e.status.status === 'connected')
      .map(formatSession);
    return {view_open: true, panes: entries.map(e => e.status), sessions};
  };

  // The app root owns navigation (openTab) and the live Host instances the connection
  // flow needs (redux holds plain copies without the Host getters).
  const appRoot = pre => {
    const found = pre || instances(n => typeof n.openTab === 'function' && typeof n.openSftpTab === 'function');
    if (found.length !== 1) throw new Error('Termius navigation not found; open SFTP in Termius by hand');
    return found[0];
  };
  const liveHost = (app, h, preLists) => {
    const pools = [app.props?.existingHosts];
    for (const n of (preLists || instances(n => typeof n.connectToHostsImpl === 'function'))) pools.push(n.props?.hosts);
    for (const pool of pools) {
      const hits = (Array.isArray(pool) ? pool : []).filter(x => x && x.local_id === h.local_id);
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) throw new Error(`${hits.length} live entries for ${JSON.stringify(h.label)}; nothing was opened`);
    }
    throw new Error(`no live host entry for ${JSON.stringify(h.label)}; open the Hosts screen once, then retry`);
  };
  const savedHost = label => {
    const want = String(label || '').trim().toLowerCase();
    if (!want) throw new Error('host label is empty');
    const hits = (store().getState().entities?.hosts || []).filter(h => String(h.label || '').toLowerCase() === want);
    if (hits.length === 0) throw new Error(`no saved host is labelled ${JSON.stringify(label)} (see list_hosts)`);
    if (hits.length > 1) throw new Error(`${hits.length} saved hosts are labelled ${JSON.stringify(label)}; rename one in Termius`);
    return hits[0];
  };
  const SFTP_PATH = '/sftp';
  const sftpPath = app => app.sftpTab?.id || SFTP_PATH;
  const showSftp = (app, s) => {
    if (s.getState().navigation?.localPath !== sftpPath(app)) app.openTab(sftpPath(app));
  };
  const until = async (fn, ms) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v || Date.now() >= end) return v;
      await new Promise(r => setTimeout(r, 100));
    }
  };

  // Connect a SAVED host (exact label, unique) in one pane of the SFTP view, opening the
  // view first when it is not mounted. side: 'left' | 'right' | 'auto'. auto reuses a pane
  // that already shows this host, else takes an empty pane, else replaces the remote pane
  // next to a Local one; two remote panes need an explicit side. A pane with unsaved
  // edited files, or one still connecting, is never replaced. An empty other pane is set
  // to Local, which upload needs. The app's own connection flow picks identity, keys and
  // jump hosts; nothing secret is read or passed. dryRun changes nothing at all.
  bridge.openSftp = async ({label, side = 'auto', dry_run: dryRun = false}) => {
    if (!['auto', 'left', 'right'].includes(side)) throw new Error(`side must be auto, left or right, not ${JSON.stringify(side)}`);
    let scan = scanSftp({needApp: true, needHosts: true});
    const s = store(), h = savedHost(label), app = appRoot(scan.apps), live = liveHost(app, h, scan.hostsLists);
    const plan = {label: h.label || null, address: h.address || null, dry_run: !!dryRun,
      view_opened: false, side: null, action: null, replaced: null, local_pane: null};
    let p = maybePane(scan.panes);
    if (!p) {
      plan.view_opened = true;
      // A freshly mounted view starts with Local on the left and nothing on the right.
      if (dryRun) return {...plan, side: side === 'left' ? 'left' : 'right', action: 'connect',
        local_pane: side === 'left' ? 'set-right' : 'already'};
      app.openTab(sftpPath(app));
      p = await until(() => { scan = scanSftp(); return maybePane(scan.panes); }, 5000);
      if (!p) throw new Error('the SFTP view did not open within 5s; nothing was connected');
      // Its containers mount in the same commit; give React the tick it needs.
      if (Object.keys(containers(p, scan.containersList)).length < 2) {
        await until(() => { scan = scanSftp(); return Object.keys(containers(p, scan.containersList)).length === 2; }, 2000);
      }
    }
    const cs = containers(p, scan.containersList);
    const status = Object.fromEntries(SIDES.map(x => [x, paneStatus(p, x, cs)]));
    const key = hostKey(live);
    const shows = x => hostKey(p.state['host' + x]) === key;
    let pick;
    if (side !== 'auto') pick = side === 'left' ? 'Left' : 'Right';
    else {
      const same = SIDES.filter(shows);
      const empty = SIDES.filter(x => status[x].status === 'empty');
      const localOnly = SIDES.filter(x => status[x].local);
      if (same.length) pick = same.find(x => status[x].status === 'connected') || same[0];
      else if (empty.includes('Right')) pick = 'Right';
      else if (empty.length) pick = empty[0];
      else if (localOnly.length === 1) pick = SIDES.find(x => x !== localOnly[0]);
      else if (localOnly.length === 2) pick = 'Right';
      else throw new Error(`both SFTP panes show remote hosts (${status.Left.host}, ${status.Right.host}); `
        + 'pass side=left or side=right to choose which one to replace. Nothing was changed.');
    }
    const other = pick === 'Left' ? 'Right' : 'Left', cur = status[pick], c = cs[pick];
    plan.side = pick.toLowerCase();
    if (shows(pick) && cur.status !== 'empty') {
      plan.action = cur.status === 'error' ? 'reconnect' : 'reuse';
    } else {
      if (cur.status === 'connecting') throw new Error(`the ${plan.side} pane is still connecting to `
        + `${cur.host}; wait for it or choose the other side. Nothing was changed.`);
      if (c && typeof c.getSftpContainerChangedFiles === 'function' && c.getSftpContainerChangedFiles().length)
        throw new Error(`the ${plan.side} pane has edited files not uploaded back yet; handle them in Termius first. Nothing was changed.`);
      plan.action = 'connect';
      plan.replaced = cur.status === 'empty' ? null : cur.host;
    }
    plan.local_pane = status[other].local ? 'already' : status[other].status === 'empty' ? 'set-' + other.toLowerCase() : null;
    if (dryRun) return plan;
    showSftp(app, s);
    if (plan.action === 'connect') {
      if (c && typeof c.handleHostSelected === 'function') c.handleHostSelected(live);
      else if (typeof p['handleConnect' + pick] === 'function') p['handleConnect' + pick](live);
      else throw new Error('unsupported native SFTP interface: no pane connect entry point');
    } else if (plan.action === 'reconnect') {
      if (!c || typeof c.handleReconnect !== 'function') throw new Error('unsupported native SFTP interface: no reconnect entry point');
      c.handleReconnect();
    }
    if (plan.local_pane?.startsWith('set-')) {
      // The same state the view starts with ("localhost" = the Local file system).
      if (typeof p['handleConnect' + other] === 'function') p['handleConnect' + other]('localhost');
      else plan.local_pane = null;
    }
    return plan;
  };

  // Navigate one CONNECTED pane, named by its session id, to an absolute directory
  // through the pane's own handler (history, listing and pane session stay in step).
  bridge.sftpChangeDirectory = async (session, directory) => {
    if (typeof directory !== 'string' || !directory.startsWith('/') || /[\x00-\x1f\x7f-\x9f]/.test(directory))
      throw new Error('directory must be an absolute path without control characters');
    const scan = scanSftp(), p = pane(scan.panes), cs = containers(p, scan.containersList);
    const hits = sessionEntries(p, cs).filter(e => e.session.sessionId === session);
    if (hits.length !== 1) throw new Error('SFTP session missing, ambiguous or not connected; see list_sftp_sessions');
    const side = hits[0].side, c = cs[side];
    if (!c || typeof c.handleChangeDirectory !== 'function') throw new Error('unsupported native SFTP interface: no directory change entry point');
    const before = c.state?.error || null;
    await c.handleChangeDirectory(directory);
    const now = p['sftpSession' + side];
    const where = now?.path?.path || null;
    if (now?.sessionId !== session) throw new Error('the pane changed session while navigating; check list_sftp_sessions');
    const reached = norm(where) === norm(directory);
    let err = null, dismissed = false;
    if (!reached) {
      // The pane records a failed change in state.error (applied on React's next commit)
      // and shows it as an Error dialog of this pane. That dialog only reports what is
      // returned here, so it is closed; no other dialog is ever touched. An error that
      // was already showing is not told apart (same text): it is reported the same way.
      await until(() => c.state?.error && c.state.error !== before, 1000);
      if (c.state?.error) {
        err = String(c.state.error).slice(0, 500);
        if (typeof c.handleCloseError === 'function') { c.handleCloseError(); dismissed = true; }
      }
    }
    return {session, side: side.toLowerCase(), directory: where, reached, error: err, error_dialog_closed: dismissed};
  };

  bridge.startUpload = async request => {
    const {token, session, local_path, local_directory, filename, remote_directory, size, on_conflict = 'ask'} = request;
    if (!['ask', 'replace'].includes(on_conflict)) throw new Error(`on_conflict must be ask or replace, not ${JSON.stringify(on_conflict)}`);
    if (!token || jobs.has(token)) throw new Error('unique transfer token required');
    if (!local_path?.startsWith('/') || !local_directory?.startsWith('/') || !remote_directory?.startsWith('/')
        || !filename || filename.includes('/') || /[\x00-\x1f\x7f-\x9f]/.test(filename)
        || !Number.isSafeInteger(size) || size < 0) throw new Error('invalid upload paths or file size');
    for (const j of jobs.values()) {
      if (!j.finalized && j.session === session && j.filename === filename
          && norm(j.remoteDirectory) === norm(remote_directory)) throw new Error('upload already pending; check its transfer ID');
    }
    if (jobs.size >= 100) {
      for (const [key, j] of jobs) if (j.finalized) { jobs.delete(key); break; }
      if (jobs.size >= 100) throw new Error('too many active uploads');
    }
    const sftpScan = scanSftp(), p = pane(sftpScan.panes), s = store(), entries = sessionEntries(p, containers(p, sftpScan.containersList));
    const hits = entries.filter(e => e.session.sessionId === session && session !== 'local-session');
    if (hits.length !== 1) throw new Error('remote SFTP session missing, ambiguous or not connected; see list_sftp_sessions');
    const target = hits[0].session;
    if (norm(target.path?.path) !== norm(remote_directory)) throw new Error('remote directory differs from the SFTP pane; navigate there first (open_sftp with directory)');
    const locals = entries.filter(e => e.session.sessionId === 'local-session');
    if (locals.length !== 1) throw new Error('keep the other SFTP pane connected to Local for native upload (open_sftp does this when that pane is empty)');
    if (typeof target.clone !== 'function' || typeof locals[0].session.clone !== 'function'
        || typeof s.subscribe !== 'function') {
      throw new Error('unsupported native SFTP interface');
    }
    transferQueue(s); // Validate the observed queue shape before any transfer preparation.
    // Clone session/path state so clicking another host/directory cannot retarget
    // an in-flight upload. Native clients and the UI conflict resolver are used.
    const source = locals[0].session.clone(), destination = target.clone();
    source.path = new locals[0].session.path.constructor(local_directory);
    destination.path = new target.path.constructor(remote_directory);
    // Native createTransferStream clones its source. Give only THIS request's
    // private clone a clone method that preserves a non-enumerable job tag.
    // Shared clients/paths are not identities: a human may upload the same file.
    const cloneSource = source.clone.bind(source);
    source.clone = () => {
      const copy = cloneSource();
      Object.defineProperty(copy, uploadTag, {value: token});
      return copy;
    };
    const item = await source.client.getItemSFTP(local_path, filename);
    if (item.isDirectory || item.isLink || item.isSymbolicLink || item.attrs?.size !== size) {
      throw new Error('local source is not the expected regular file or has changed');
    }
    // Repeat validation after asynchronous preparation and before starting a transfer.
    const scanAfter = scanSftp();
    const pAfter = pane(scanAfter.panes);
    if (!sessionEntries(pAfter, containers(pAfter, scanAfter.containersList))
        .some(e => e.session === target && norm(e.session.path?.path) === norm(remote_directory))) {
      throw new Error('SFTP target changed during preparation; nothing uploaded');
    }
    for (const old of jobs.values()) {
      if (!old.finalized && old.session === session && old.filename === filename
          && norm(old.remoteDirectory) === norm(remote_directory)) throw new Error('upload already pending');
    }
    const conflict = await findRemoteConflict(destination, filename);
    if (conflict) {
      const {entry, exact} = conflict;
      const isDir = !!entry.isDirectory;
      const isLink = !!(entry.isLink || entry.isSymbolicLink);
      if (exact && isDir) throw new Error(`remote path already exists as a directory (${entry.filename}); cannot overwrite a directory with a file`);
      if (exact && isLink) throw new Error(`remote path already exists as a symbolic link (${entry.filename}); handle it manually in Termius`);
      if (on_conflict === 'ask') {
        const base = norm(remote_directory);
        const remotePath = (base === '/' ? '' : base) + '/' + entry.filename;
        return {
          transfer_id: null,
          native_task_id: null,
          status: 'awaiting_confirmation',
          finalized: true,
          needs_confirmation: true,
          prompt: 'overwrite',
          session,
          local_path,
          remote_directory,
          filename,
          size,
          progress: {},
          conflict: {
            remote_path: remotePath,
            existing_filename: entry.filename,
            existing_size: Number.isFinite(entry.attrs?.size) ? entry.attrs.size : null,
            exact_match: exact,
            is_directory: isDir,
            is_link: isLink,
          },
          error: null,
          prior_errors: [],
          next_step: 'Remote file already exists; pause and ask the user whether to replace (overwrite) it. Only after explicit user confirmation, call sftp_upload again with on_conflict="replace".',
        };
      }
    }
    const j = {token, session, filename, size, localPath: local_path, remoteDirectory: remote_directory,
      status: 'preparing', finalized: false, progress: {}, nativeId: null, error: null, priorErrors: [],
      waiters: new Set()};
    jobs.set(token, j);
    const wakeJob = () => {
      if (!j.waiters.size) return;
      const fns = [...j.waiters];
      j.waiters.clear();
      for (const fn of fns) fn();
    };
    const existing = new Set(transferQueue(s).keys());
    let unsubscribe = () => {}, listeners = [], tracked = null;
    const finish = (status, error) => {
      if (j.finalized) return;
      j.status = status; j.error = error || null; j.finalized = true;
      unsubscribe();
      if (tracked) for (const [event, fn] of listeners) tracked.removeListener(event, fn);
      listeners = [];
      wakeJob();
    };
    const scan = () => {
      if (j.nativeId || j.finalized) return;
      let streams;
      try { streams = transferQueue(s); }
      catch (_) { return finish('unknown', 'native transfer queue unavailable; do not retry'); }
      for (const [id, stream] of streams) {
        if (existing.has(id) || stream.source?.[uploadTag] !== token || stream.destination?.sessionId !== session
            || stream.destination?.client !== destination.client
            || norm(stream.destinationPath || stream.destination?.path?.path) !== norm(remote_directory)
            || norm(stream.sourcePath || stream.source?.path?.path) !== norm(local_directory)) continue;
        const files = stream.data?.files;
        if (!Array.isArray(files) || files.length !== 1 || files[0].source?.origin?.filename !== filename
            || files[0].source?.origin?.attrs?.size !== size) continue;
        if (typeof stream.on !== 'function' || typeof stream.removeListener !== 'function') {
          return finish('unknown', 'native transfer events unavailable; do not retry');
        }
        j.nativeId = String(id); j.status = 'running'; tracked = stream;
        listeners = [
          ['progress', data => { for (const key of progressFields) if (Number.isFinite(data?.[key])) j.progress[key] = data[key]; }],
          // Termius retains a failed stream and can restart it from its Retry UI.
          // Keep observation and duplicate protection until end/close/skip.
          ['error', e => {
            j.status = 'failed'; j.error = errorText(e);
            j.priorErrors.push(j.error);
            if (j.priorErrors.length > 20) j.priorErrors.shift();
            wakeJob();
          }],
          ['skip', () => finish('incomplete', 'files were skipped')],
          ['close', () => finish('cancelled', 'native transfer closed without confirmed completion')],
          ['end', () => {
            if (stream.deferredFiles?.length || stream.filesTransferred !== 1 || stream.filesCount !== 1) {
              finish('incomplete', 'native end did not confirm all requested files');
            } else finish('completed');
          }],
        ];
        for (const [event, fn] of listeners) stream.on(event, fn);
        break;
      }
    };
    unsubscribe = s.subscribe(scan);
    // Native UI may wait for an overwrite/error dialog when conflict pre-check was unavailable
    // or a race occurred. Never press its buttons or silently start another transfer on timeout.
    const transferPayload = {source, destination, items: [item],
      getSessionId: () => session,
      throttleRefresh: () => { const fn = p['throttleRefresh' + hits[0].side]; if (typeof fn === 'function') fn(); },
    };
    if (on_conflict === 'replace') transferPayload.skipConflictResolver = true;
    Promise.resolve().then(() => p.handleTransfer(transferPayload)).then(() => {
      scan();
      if (!j.nativeId && !j.finalized) finish('unknown', 'native UI returned without an observable transfer (overwrite dialog may have been skipped); inspect Termius, do not retry');
    }).catch(e => {
      if (e && e.name === 'SftpUserError') finish('cancelled', 'native transfer stopped in overwrite dialog');
      else finish('failed', errorText(e));
    });
    return visibleJob(j);
  };
  bridge.transferStatus = token => {
    const j = jobs.get(token);
    if (!j) throw new Error('transfer record unavailable (renderer reloaded or ID unknown); do not retry automatically');
    return visibleJob(j);
  };
  bridge.waitTransfer = (token, waitMs = 5000) => {
    const j = jobs.get(token);
    if (!j) throw new Error('transfer record unavailable (renderer reloaded or ID unknown); do not retry automatically');
    const terminal = j.finalized || ['completed', 'failed', 'cancelled', 'incomplete', 'unknown'].includes(j.status);
    const awaitingDialog = !j.finalized && !j.nativeId && j.status === 'preparing' && detectOverwriteDialog(j.filename);
    if (terminal || awaitingDialog || !(waitMs > 0) || typeof setTimeout !== 'function') return visibleJob(j);
    return new Promise(resolve => {
      let done = false;
      let timer = null;
      let poll = null;
      const finishWait = () => {
        if (done) return;
        done = true;
        j.waiters.delete(finishWait);
        if (timer != null && typeof clearTimeout === 'function') clearTimeout(timer);
        if (poll != null && typeof clearInterval === 'function') clearInterval(poll);
        resolve(visibleJob(j));
      };
      j.waiters.add(finishWait);
      if (!j.nativeId && j.status === 'preparing' && typeof setInterval === 'function') {
        poll = setInterval(() => {
          if (j.finalized || j.nativeId || detectOverwriteDialog(j.filename)) finishWait();
        }, 200);
      }
      timer = setTimeout(finishWait, Math.min(waitMs, 5000));
    });
  };
  return true;
})()
