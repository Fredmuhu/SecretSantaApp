// Nini's Family Secret Santa, Android edition.
// Vanilla JS port of ninis-secret-santa.html. It keeps the same localStorage keys,
// data model, rules and export formats (see CLAUDE.md).
(function () {
  'use strict';

  // ======================================================================== constants

  // Don't rename these: existing data and backups depend on them.
  const STORAGE_KEYS = {
    MEMBERS: 'secret-santa-members',
    SUBGROUPS: 'secret-santa-subgroups',
    ASSIGNMENTS: 'secret-santa-assignments',
    // No longer edited in the app (there is no sign-in), but kept so that
    // admin accounts in older backups survive an import/export round trip.
    SUBGROUP_ADMINS: 'secret-santa-subgroup-admins',
    PREVIOUS_YEAR_ASSIGNMENTS: 'secret-santa-previous-year-assignments',
    // Id of an assignment whose spin started but whose result hasn't been shown yet
    // (e.g. the app was closed mid-spin). It is revealed on the next launch.
    PENDING_REVEAL: 'secret-santa-pending-reveal'
  };

  const SPIN_MS = 4000;
  const WHEEL_COLORS = ['#ff3838', '#00d4aa', '#ffdd00', '#66ff99', '#ff5577', '#9999ff',
    '#ffaa44', '#44ddcc', '#ff6688', '#aa77ff', '#ff88cc', '#88ff66'];
  const WHEEL_ICONS = ['🎁', '⭐', '🎄', '🔔', '❄️', '🦌', '🍪', '🧦', '🎅', '🕯️', '🍬', '⛄'];

  // CurrentAge / GiftingAge belong to the person in the Name column (children only; empty for adults).
  // AgeYear = the year CurrentAge applies to, so next year's import can move ages on by itself.
  const CSV_HEADER = 'Name,MainGroup,SubGroup,AssignedTo,CurrentAge,GiftingAge,AgeYear\n';
  const MEMBERS_CSV_HEADER = 'FirstName,Surname,MainGroup,SubGroupName,CurrentAge,GiftingAge,AgeYear\n';
  const MEMBER_TEMPLATE_CSV = 'FirstName,Surname,MainGroup,SubGroupName,CurrentAge\n' +
    'John,Smith,adult,Smith Family,\n' +
    'Jane,Smith,adult,Smith Family,\n' +
    'Tom,Smith,child,Smith Family,7\n';

  // ======================================================================== storage

  // Every save goes to two places: localStorage, and on Android a durable native copy
  // that is committed to disk immediately (see NativeBridge.storeSet). Reads prefer the
  // native copy. Data saved by earlier versions exists only in localStorage, so it is
  // used until the first new save of that key.
  const Store = {
    read(key, fallback) {
      try {
        let raw = Native.store ? Native.store.get(key) : null;
        if (raw == null) raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch (e) {
        console.error('Could not read ' + key, e);
        return fallback;
      }
    },
    write(key, value) {
      const json = JSON.stringify(value);
      let ok = false;
      try {
        if (Native.store) ok = Native.store.set(key, json) === true;
      } catch (e) {
        console.error('Native save failed for ' + key, e);
      }
      try {
        localStorage.setItem(key, json);
        ok = true;
      } catch (e) {
        console.error('Could not save ' + key, e);
      }
      if (!ok) toast('⚠️ Could not save data on this device');
    },
    remove(key) {
      try { if (Native.store) Native.store.remove(key); } catch (e) { /* ignore */ }
      try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
    }
  };

  // ======================================================================== state

  const state = {
    tab: 'spin',
    members: [],
    subgroups: [],
    assignments: [],
    subgroupAdmins: [],
    previousYear: [],
    spin: { query: '', selectedId: '', spinning: false, rotation: 0 },
    manual: { giverId: '', receiverId: '' },
    memberFilter: ''
  };

  function loadData() {
    state.members = Store.read(STORAGE_KEYS.MEMBERS, []);
    state.subgroups = Store.read(STORAGE_KEYS.SUBGROUPS, []);
    state.assignments = Store.read(STORAGE_KEYS.ASSIGNMENTS, []);
    state.subgroupAdmins = Store.read(STORAGE_KEYS.SUBGROUP_ADMINS, []);
    state.previousYear = Store.read(STORAGE_KEYS.PREVIOUS_YEAR_ASSIGNMENTS, []);
  }

  function setMembers(v) { state.members = v; Store.write(STORAGE_KEYS.MEMBERS, v); }
  function setSubgroups(v) { state.subgroups = v; Store.write(STORAGE_KEYS.SUBGROUPS, v); }
  function setAssignments(v) { state.assignments = v; Store.write(STORAGE_KEYS.ASSIGNMENTS, v); }
  function setSubgroupAdmins(v) { state.subgroupAdmins = v; Store.write(STORAGE_KEYS.SUBGROUP_ADMINS, v); }
  function setPreviousYear(v) { state.previousYear = v; Store.write(STORAGE_KEYS.PREVIOUS_YEAR_ASSIGNMENTS, v); }

  // ======================================================================== helpers

  let uidCounter = 0;
  function uid() { return Date.now().toString() + (++uidCounter) + Math.random().toString(36).slice(2, 7); }

  /** Trims a name and collapses repeated spaces: "  Kimani   Family " → "Kimani Family". */
  function tidyName(name) { return String(name || '').trim().replace(/\s+/g, ' '); }
  /** Key used to decide whether two family (sub-group) names are the same family. */
  function familyKey(name) { return tidyName(name).toLowerCase(); }

  function fullName(m) { return m ? `${m.firstName} ${m.surname}` : 'Unknown'; }
  function findMember(id, list) { return (list || state.members).find(m => m.id === id); }
  function findSubgroup(id) { return state.subgroups.find(sg => sg.id === id); }
  function subgroupName(id) { const sg = findSubgroup(id); return sg ? sg.name : 'Unknown'; }
  // ---- children's ages (recorded before a child spins; used for next year's gift context)

  /** Parses an age the user typed. Returns a whole number 0–30, or null if invalid. */
  function parseAge(v) {
    const s = String(v == null ? '' : v).trim();
    if (!/^\d{1,2}$/.test(s)) return null;
    const n = parseInt(s, 10);
    return n <= 30 ? n : null;
  }
  const THIS_YEAR = () => new Date().getFullYear();
  /** Year the stored age was recorded. */
  function ageYear(m) { return m.ageRecordedAt ? new Date(m.ageRecordedAt).getFullYear() : THIS_YEAR(); }
  /**
   * The child's age today: the recorded age moved on by the years since it was recorded.
   * (8 recorded in 2026 → 9 in 2027.) null if no age is known.
   */
  function suggestedAge(m) {
    if (!m || m.currentAge == null) return null;
    return m.currentAge + Math.max(0, THIS_YEAR() - ageYear(m));
  }
  /** The age the child will be when receiving next year's gift. */
  function giftingAge(m) { const a = suggestedAge(m); return a == null ? null : a + 1; }
  /** Does this child still need their age asked? (No age on record.) */
  function needsAge(m) { return !!m && m.mainGroup === 'child' && m.currentAge == null; }
  /** ageRecordedAt value for an age that was true in the given year. */
  function recordedAtFor(year) {
    return year === THIS_YEAR() ? new Date().toISOString() : new Date(Date.UTC(year, 11, 1)).toISOString();
  }
  /** Parses a 4-digit year from a CSV (1990 – next year), or null. */
  function parseYear(v) {
    const s = String(v == null ? '' : v).trim();
    if (!/^\d{4}$/.test(s)) return null;
    const y = parseInt(s, 10);
    return y >= 1990 && y <= THIS_YEAR() + 1 ? y : null;
  }
  /** "CurrentAge,GiftingAge,AgeYear" CSV cells for a member (empty for adults / unknown ages). */
  function ageColumns(m) {
    const a = m.mainGroup === 'child' ? suggestedAge(m) : null;
    return a == null ? ',,' : `${a},${a + 1},${THIS_YEAR()}`;
  }
  function setChildAge(memberId, age) {
    setMembers(state.members.map(x => x.id === memberId
      ? Object.assign({}, x, { currentAge: age, ageRecordedAt: new Date().toISOString() }) : x));
  }

  function isGiver(id, list) { return (list || state.assignments).some(a => a.giverId === id); }
  function isReceiver(id, list) { return (list || state.assignments).some(a => a.receiverId === id); }

  /** Local date as YYYY-MM-DD, used in export filenames. */
  function today() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  function slug(name) { return String(name || 'group').trim().replace(/\s+/g, '-'); }

  function gaveToLastYear(giver, receiver) {
    const g = fullName(giver), r = fullName(receiver);
    return state.previousYear.some(p => p.giverName === g && p.receiverName === r);
  }

  /** The core rule set (CLAUDE.md section 6, plus the previous-year exclusion). */
  function eligibleReceivers(giver) {
    return state.members.filter(m => {
      if (m.id === giver.id) return false;
      if (m.mainGroup !== giver.mainGroup) return false;
      if (m.subgroupId === giver.subgroupId) return false;
      if (isReceiver(m.id)) return false;
      if (gaveToLastYear(giver, m)) return false;
      return true;
    });
  }

  /**
   * Deadlock prevention (runs invisibly before each spin).
   *
   * Of the giver's eligible receivers, keep only those that still let every other waiting
   * giver in the same main group (adult/child) be matched to a valid receiver. It uses a
   * bipartite maximum matching (Kuhn's augmenting paths) per candidate. The final pick is
   * still uniformly random among the safe candidates.
   *
   * Returns { choices, stranded }. stranded is 0 when a complete draw remains possible.
   * If the rules already make a complete draw impossible (e.g. after manual overrides or
   * many previous-year exclusions), choices are the candidates that strand the fewest people.
   */
  function safeReceivers(giver, eligible) {
    const lastYear = new Set(state.previousYear.map(p => p.giverName + '\u0000' + p.receiverName));
    const canGive = (g, r) => g.id !== r.id && g.mainGroup === r.mainGroup &&
      g.subgroupId !== r.subgroupId && !lastYear.has(fullName(g) + '\u0000' + fullName(r));

    const givers = state.members.filter(m => m.id !== giver.id && m.mainGroup === giver.mainGroup && !isGiver(m.id));
    const pool = state.members.filter(m => m.mainGroup === giver.mainGroup && !isReceiver(m.id));
    const poolIndex = new Map(pool.map((m, i) => [m.id, i]));
    const adj = givers.map(g => {
      const list = [];
      pool.forEach((r, j) => { if (canGive(g, r)) list.push(j); });
      return list;
    });

    // Augmenting-path search. owner[j] = index of the giver currently matched to pool[j].
    function augment(gi, owner, seen, blocked) {
      for (const j of adj[gi]) {
        if (j === blocked || seen[j]) continue;
        seen[j] = 1;
        if (owner[j] < 0 || augment(owner[j], owner, seen, blocked)) { owner[j] = gi; return true; }
      }
      return false;
    }

    // Largest matching of the other waiting givers if receiver `blocked` is taken.
    function maxMatching(blocked) {
      const owner = new Int32Array(pool.length).fill(-1);
      let size = 0;
      for (let gi = 0; gi < givers.length; gi++) {
        if (augment(gi, owner, new Uint8Array(pool.length), blocked)) size++;
      }
      return { owner, size };
    }

    // Fast path: one full matching, then each candidate needs a single re-route.
    const base = maxMatching(-1);
    if (base.size === givers.length) {
      const choices = eligible.filter(r => {
        const j = poolIndex.get(r.id);
        const displaced = base.owner[j];
        if (displaced < 0) return true; // nobody needs this receiver
        // Taking pool[j] away: can the giver who had it find someone else?
        const owner = base.owner.slice();
        owner[j] = -1;
        const seen = new Uint8Array(pool.length);
        seen[j] = 1;
        return augment(displaced, owner, seen, j);
      });
      // If no candidate is safe, a complete draw that includes this giver is impossible;
      // fall through to the slow path, which picks what strands the fewest people.
      if (choices.length) return { choices, stranded: 0 };
    }

    // Slow path (a complete draw is already impossible): pick what strands the fewest.
    let best = -1;
    let choices = [];
    for (const r of eligible) {
      const size = maxMatching(poolIndex.get(r.id)).size;
      if (size > best) { best = size; choices = [r]; }
      else if (size === best) choices.push(r);
    }
    return { choices, stranded: givers.length - best };
  }

  /** Minimal DOM builder: h('div', {class:'x', onClick: fn}, child, [children], 'text'). */
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') el[k] = v;
        else if (k === 'text') el.textContent = v;
        else el.setAttribute(k, v === true ? '' : v);
      }
    }
    appendChildren(el, children);
    return el;
  }
  function appendChildren(el, children) {
    for (const c of children) {
      if (c == null || c === false) continue;
      if (Array.isArray(c)) appendChildren(el, c);
      else el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
  }

  // ======================================================================== overlays: dialogs, sheets, toasts

  const overlayStack = [];

  function openOverlay(content, opts = {}) {
    const kind = opts.kind || 'dialog';
    const backdrop = h('div', { class: `overlay overlay-${kind}` });
    const panel = h('div', { class: `panel panel-${kind}` + (opts.panelClass ? ' ' + opts.panelClass : ''), role: 'dialog' }, content);
    backdrop.appendChild(panel);
    const entry = {
      dismissable: opts.dismissable !== false,
      close(result) {
        const i = overlayStack.indexOf(entry);
        if (i >= 0) overlayStack.splice(i, 1);
        backdrop.classList.add('closing');
        setTimeout(() => backdrop.remove(), 180);
        if (opts.onClose) opts.onClose(result);
      }
    };
    backdrop.addEventListener('click', e => {
      if (e.target === backdrop && entry.dismissable) entry.close();
    });
    overlayStack.push(entry);
    document.getElementById('overlays').appendChild(backdrop);
    requestAnimationFrame(() => backdrop.classList.add('open'));
    return entry;
  }

  function uiAlert(message, { title = '', icon = '' } = {}) {
    return new Promise(resolve => {
      let entry;
      const content = h('div', { class: 'dialog' },
        icon && h('div', { class: 'dialog-icon' }, icon),
        title && h('h3', null, title),
        h('p', { class: 'dialog-msg' }, message),
        h('div', { class: 'dialog-actions' },
          h('button', { class: 'btn btn-primary', onClick: () => entry.close() }, 'OK')));
      entry = openOverlay(content, { onClose: () => resolve() });
    });
  }

  function uiConfirm(message, { title = 'Please confirm', okText = 'OK', cancelText = 'Cancel', danger = false, icon = '' } = {}) {
    return new Promise(resolve => {
      let entry;
      const content = h('div', { class: 'dialog' },
        icon && h('div', { class: 'dialog-icon' }, icon),
        title && h('h3', null, title),
        h('p', { class: 'dialog-msg' }, message),
        h('div', { class: 'dialog-actions' },
          h('button', { class: 'btn btn-ghost', onClick: () => entry.close(false) }, cancelText),
          h('button', { class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, onClick: () => entry.close(true) }, okText)));
      entry = openOverlay(content, { onClose: r => resolve(r === true) });
    });
  }

  /**
   * Dialog with several stacked choices. Each choice is { id, label, kind: 'primary'|'danger'|'ghost' }.
   * Resolves the chosen id, or null if dismissed.
   */
  function uiChoice(message, { title = '', icon = '', choices = [] } = {}) {
    return new Promise(resolve => {
      let entry;
      const content = h('div', { class: 'dialog' },
        icon && h('div', { class: 'dialog-icon' }, icon),
        title && h('h3', null, title),
        h('p', { class: 'dialog-msg' }, message),
        h('div', { class: 'dialog-actions stacked' },
          choices.map(c => h('button', {
            class: `btn btn-${c.kind || 'ghost'}`,
            onClick: () => entry.close(c.id)
          }, c.label))));
      entry = openOverlay(content, { onClose: r => resolve(r == null ? null : r) });
    });
  }

  /** Text prompt. Resolves the entered text, or null if cancelled. */
  function uiPrompt(message, { title = '', icon = '', value = '', suffix = '', okText = 'OK' } = {}) {
    return new Promise(resolve => {
      let entry;
      const input = h('input', { type: 'text', value, autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false' });
      const submit = () => entry.close(input.value);
      input.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
      const content = h('div', { class: 'dialog' },
        icon && h('div', { class: 'dialog-icon' }, icon),
        title && h('h3', null, title),
        message && h('p', { class: 'dialog-msg' }, message),
        h('div', { class: 'prompt-field' }, input, suffix && h('span', { class: 'prompt-suffix' }, suffix)),
        h('div', { class: 'dialog-actions' },
          h('button', { class: 'btn btn-ghost', onClick: () => entry.close(null) }, 'Cancel'),
          h('button', { class: 'btn btn-primary', onClick: submit }, okText)));
      entry = openOverlay(content, { onClose: r => resolve(typeof r === 'string' ? r : null) });
      setTimeout(() => { input.focus(); input.select(); }, 200);
    });
  }

  /** Bottom sheet with a title bar. */
  function openSheet(title, body, opts = {}) {
    let entry;
    const content = h('div', { class: 'sheet' },
      h('div', { class: 'sheet-handle' }),
      h('div', { class: 'sheet-head' },
        h('h3', null, title),
        h('button', { class: 'icon-btn', 'aria-label': 'Close', onClick: () => entry.close() }, '✕')),
      h('div', { class: 'sheet-body' }, body));
    entry = openOverlay(content, Object.assign({ kind: 'sheet' }, opts));
    return entry;
  }

  function toast(message, action) {
    const host = document.getElementById('toasts');
    const el = h('div', { class: 'toast' },
      h('span', null, message),
      action && h('button', {
        class: 'toast-action',
        onClick: () => { action.run(); el.remove(); }
      }, action.label));
    host.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 250);
    }, action ? 6000 : 3500);
  }

  // ======================================================================== file helpers

  async function pickTextFile(accept) {
    try {
      return await Native.pickFile(accept);
    } catch (e) {
      if (e.message !== 'cancelled') uiAlert(e.message, { title: 'Could not open file', icon: '⚠️' });
      return null;
    }
  }

  /** Makes a user-typed name safe to use as a file name (extension handled separately). */
  function cleanFileName(name, ext) {
    let n = String(name || '').trim();
    if (ext && n.toLowerCase().endsWith(ext.toLowerCase())) n = n.slice(0, -ext.length);
    return n.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').replace(/^[.\s-]+|[.\s]+$/g, '').slice(0, 100);
  }

  /**
   * Asks the user what to call the file (suggesting defaultName), then saves it to
   * Downloads/SecretSanta. Resolves true once saved, false if cancelled or failed.
   */
  async function saveTextFile(defaultName, mimeType, content) {
    const dot = defaultName.lastIndexOf('.');
    const ext = dot > 0 ? defaultName.slice(dot) : '';
    const base = dot > 0 ? defaultName.slice(0, dot) : defaultName;

    const typed = await uiPrompt(`Choose a name for the file. It will be saved to ${Native.saveLocationHint}.`, {
      title: 'Save file', icon: '💾', value: base, suffix: ext, okText: 'Save'
    });
    if (typed == null) return false;
    const fileName = (cleanFileName(typed, ext) || base) + ext;

    try {
      const res = await Native.saveFile(fileName, mimeType, content);
      toast(`✅ Saved to ${res.location}`, res.shareUri ? {
        label: 'Share',
        run: () => Native.shareFile(res.shareUri, mimeType, fileName)
      } : null);
      return true;
    } catch (e) {
      if (e.message === 'cancelled') { toast('File not saved'); return false; } // closed the iPad share sheet
      await uiAlert(e.message, { title: 'Could not save file', icon: '⚠️' });
      return false;
    }
  }

  async function copyWithShare(text, title) {
    const ok = await Native.copyText(text);
    if (ok) {
      toast('✅ Assignments copied to clipboard! You can now paste it anywhere.', {
        label: 'Share', run: () => Native.shareText(text, title)
      });
    } else {
      uiAlert('Failed to copy to clipboard. Please try again.', { icon: '⚠️' });
    }
  }

  // ======================================================================== exports

  function assignmentsCsv(list, members, fixedSubgroupName) {
    let csv = CSV_HEADER;
    list.forEach(a => {
      const giver = findMember(a.giverId, members);
      const receiver = findMember(a.receiverId, members);
      if (giver && receiver) {
        const sg = fixedSubgroupName || subgroupName(giver.subgroupId);
        const ages = ageColumns(giver);
        csv += `${CSV.quote(fullName(giver))},${giver.mainGroup},${CSV.quote(sg)},${CSV.quote(fullName(receiver))},${ages}\n`;
      }
    });
    return csv;
  }

  function copyListText(groupName, list, members) {
    let text = `🎅 ${groupName} - Secret Santa Assignments\n`;
    text += `===========================================\n\n`;
    list.forEach((a, i) => {
      const giver = findMember(a.giverId, members);
      const receiver = findMember(a.receiverId, members);
      if (giver && receiver) text += `${i + 1}. ${fullName(giver)} → ${fullName(receiver)}\n`;
    });
    text += `\n===========================================\n`;
    text += `Total Assignments: ${list.length}\n`;
    text += `Generated: ${new Date().toLocaleString()}`;
    return text;
  }

  function assignmentsForSubgroup(subgroupId) {
    return state.assignments.filter(a => {
      const g = findMember(a.giverId);
      return g && g.subgroupId === subgroupId;
    });
  }

  /** Saves every assignment as one CSV. Resolves true once saved. */
  async function exportAllAssignmentsCsv() {
    if (!state.assignments.length) {
      uiAlert('There are no assignments to save yet. Spin the wheel first!', { icon: '🎁' });
      return false;
    }
    return saveTextFile(`secret-santa-all-assignments-${today()}.csv`, 'text/csv', assignmentsCsv(state.assignments, state.members));
  }

  /** Clears all assignments so everyone can spin again, offering to save them first. */
  async function startAfresh() {
    if (state.spin.spinning) return;
    const n = state.assignments.length;
    if (!n) {
      uiAlert('There are no assignments to clear. Everyone can already spin.', { icon: '✨' });
      return;
    }
    const choice = await uiChoice(
      `This deletes all ${n} assignment(s) so everyone can spin again. Members and families are kept.\n\nDo you want to save the current assignments to your phone first?`,
      {
        title: 'Clear all assignments?', icon: '🔄',
        choices: [
          { id: 'save', label: '💾 Save CSV, then clear', kind: 'primary' },
          { id: 'clear', label: '🗑️ Clear without saving', kind: 'danger-soft' },
          { id: 'cancel', label: 'Cancel', kind: 'ghost' }
        ]
      });
    if (choice === 'save') {
      const saved = await exportAllAssignmentsCsv();
      if (!saved) { toast('Nothing was cleared'); return; }
    } else if (choice === 'clear') {
      const sure = await uiConfirm(`Are you sure? All ${n} assignment(s) will be permanently deleted and cannot be recovered.`,
        { title: 'Delete without saving?', okText: 'Yes, delete', danger: true, icon: '⚠️' });
      if (!sure) return;
    } else {
      return;
    }
    setAssignments([]);
    Store.remove(STORAGE_KEYS.PENDING_REVEAL);
    resetSpinSelection();
    state.manual = { giverId: '', receiverId: '' };
    state.tab = 'spin';
    render();
    toast('✅ All assignments cleared. Ready to spin afresh!');
  }

  function exportFullBackup() {
    const data = {
      members: state.members,
      subgroups: state.subgroups,
      assignments: state.assignments,
      subgroupAdmins: state.subgroupAdmins,
      previousYearAssignments: state.previousYear,
      exportDate: new Date().toISOString(),
      exportType: 'full'
    };
    saveTextFile(`secret-santa-backup-${today()}.json`, 'application/json', JSON.stringify(data, null, 2));
  }

  async function importFullBackup() {
    const file = await pickTextFile('application/json,.json');
    if (!file) return;
    let data;
    try {
      data = JSON.parse(file.text);
    } catch (e) {
      uiAlert('Error reading backup file. Please ensure it\'s a valid Secret Santa backup.', { icon: '⚠️' });
      return;
    }
    if (data.exportType === 'subgroup') {
      uiAlert(`This is a sub-group export for "${data.subgroup && data.subgroup.name}". It contains only one family's data. To restore everything, use a full backup file.`, { icon: 'ℹ️' });
      return;
    }
    if (!Array.isArray(data.members) || !Array.isArray(data.subgroups)) {
      uiAlert('Invalid backup file format!', { icon: '⚠️' });
      return;
    }
    const ok = await uiConfirm(
      `This backup has ${data.members.length} members, ${data.subgroups.length} sub-groups and ${(data.assignments || []).length} assignments.\n\nThis will replace all current data. Are you sure you want to continue?`,
      { title: 'Restore backup?', okText: 'Replace data', danger: true, icon: '📤' });
    if (!ok) return;
    setMembers(data.members || []);
    setSubgroups(data.subgroups || []);
    setAssignments(data.assignments || []);
    setSubgroupAdmins(data.subgroupAdmins || []);
    // Older backups don't carry previous-year data. Only overwrite it when present.
    if (Array.isArray(data.previousYearAssignments)) setPreviousYear(data.previousYearAssignments);
    resetSpinSelection();
    render();
    uiAlert('Data imported successfully!', { icon: '✅' });
  }

  // ======================================================================== CSV imports

  async function importMembersCsv() {
    const file = await pickTextFile('.csv,.tsv,.txt,text/csv');
    if (!file) return;

    const rows = CSV.parse(file.text);
    if (rows.length < 2) {
      uiAlert('CSV file is empty or invalid!', { icon: '⚠️' });
      return;
    }
    const header = rows[0].fields.map(f => f.toLowerCase().replace(/\s+/g, ''));
    // A Password column (from older files) is allowed but ignored.
    const cols = ['firstname', 'surname', 'maingroup', 'subgroupname'];
    const idx = cols.map(c => header.indexOf(c));
    if (idx.some(i => i < 0)) {
      uiAlert('Invalid CSV format! Please use the template.\nExpected columns: FirstName, Surname, MainGroup, SubGroupName', { icon: '⚠️' });
      return;
    }

    // Optional age columns (children): CurrentAge, GiftingAge, AgeYear (the year CurrentAge was true).
    // With AgeYear, ages move on automatically: 8 in 2026 is 9 when imported in 2027.
    const ageCol = header.indexOf('currentage');
    const giftCol = header.indexOf('giftingage');
    const yearCol = header.indexOf('ageyear');

    const imported = [];
    const errors = [];
    for (const row of rows.slice(1)) {
      const v = idx.map(i => row.fields[i] || '');
      const [firstName, surname, mainGroupRaw, subGroupName] = v;
      const mainGroup = mainGroupRaw.toLowerCase();
      if (!firstName || !surname || !subGroupName) {
        errors.push(`Row ${row.line}: Missing required fields`);
        continue;
      }
      if (mainGroup !== 'adult' && mainGroup !== 'child') {
        errors.push(`Row ${row.line}: MainGroup must be "adult" or "child"`);
        continue;
      }
      const cell = c => (c >= 0 ? (row.fields[c] || '').trim() : '');
      let currentAge = null;
      let ageYearValue = null;
      if (mainGroup === 'child' && (cell(ageCol) !== '' || cell(giftCol) !== '')) {
        if (cell(ageCol) !== '') {
          currentAge = parseAge(cell(ageCol));
          if (currentAge == null) { errors.push(`Row ${row.line}: CurrentAge must be a whole number from 0 to 30`); continue; }
        } else {
          const g = parseAge(cell(giftCol));
          if (g == null || g < 1) { errors.push(`Row ${row.line}: GiftingAge must be a whole number from 1 to 30`); continue; }
          currentAge = g - 1;
        }
        if (cell(yearCol) !== '') {
          ageYearValue = parseYear(cell(yearCol));
          if (ageYearValue == null) { errors.push(`Row ${row.line}: AgeYear must be a year like ${THIS_YEAR()}`); continue; }
        } else {
          ageYearValue = THIS_YEAR();
        }
      }
      imported.push({ firstName, surname, mainGroup, subGroupName, currentAge, ageYear: ageYearValue });
    }

    if (errors.length) {
      const shown = errors.slice(0, 12).join('\n') + (errors.length > 12 ? `\n…and ${errors.length - 12} more` : '');
      uiAlert('Errors found:\n' + shown + '\n\nPlease fix these issues and try again.', { title: 'Import failed', icon: '⚠️' });
      return;
    }
    if (!imported.length) {
      uiAlert('No valid data found in CSV!', { icon: '⚠️' });
      return;
    }

    // Family names match regardless of capitals and spacing ("Kimani Family" = "kimani  family "),
    // so relatives can never end up in two "different" families and draw each other.
    const existingKeys = new Set(state.subgroups.map(sg => familyKey(sg.name)));
    const newGroupNames = [];
    const seenNew = new Set();
    imported.forEach(m => {
      const k = familyKey(m.subGroupName);
      if (!existingKeys.has(k) && !seenNew.has(k)) { seenNew.add(k); newGroupNames.push(tidyName(m.subGroupName)); }
    });
    const spellings = {};
    imported.forEach(m => {
      const k = familyKey(m.subGroupName);
      (spellings[k] = spellings[k] || new Set()).add(tidyName(m.subGroupName));
    });
    const variants = Object.values(spellings).filter(s => s.size > 1).map(s => [...s].join(' / '));

    // People already in the app (same name in the same family) are updated, not duplicated.
    const existingByKey = new Map(state.members.map(m => [personKey(m.firstName, m.surname, famOf(m)), m]));
    const seenPeople = new Set();
    let toAdd = 0, toUpdate = 0, withAge = 0, duplicatesInFile = 0;
    imported.forEach(m => {
      const k = personKey(m.firstName, m.surname, familyKey(m.subGroupName));
      if (seenPeople.has(k)) { duplicatesInFile++; return; }
      seenPeople.add(k);
      if (existingByKey.has(k)) toUpdate++; else toAdd++;
      if (m.currentAge != null) withAge++;
    });

    const ok = await uiConfirm(
      `Ready to import "${file.name}":\n\n- ${toAdd} new member(s) to add` +
      (toUpdate ? `\n- ${toUpdate} already in the app (kept, details updated)` : '') +
      `\n- ${newGroupNames.length} new sub-group(s)` +
      (withAge ? `\n- Ages for ${withAge} child(ren). They won't be asked their age when they spin.` : '') +
      (duplicatesInFile ? `\n- ${duplicatesInFile} repeated row(s) in the file will be ignored` : '') +
      (variants.length ? `\n\nThese family names differ only in capitals or spacing, so they are treated as the same family:\n- ${variants.join('\n- ')}` : '') +
      `\n\nContinue?`,
      { title: 'Import members', okText: 'Import', icon: '📤' });
    if (!ok) return;

    const subgroups = [...state.subgroups];
    const map = {};
    subgroups.forEach(sg => { if (!map[familyKey(sg.name)]) map[familyKey(sg.name)] = sg.id; });
    imported.forEach(m => {
      const k = familyKey(m.subGroupName);
      if (!map[k]) {
        const sg = { id: uid(), name: tidyName(m.subGroupName) }; // first spelling seen is kept
        subgroups.push(sg);
        map[k] = sg.id;
      }
    });
    const ageFields = m => (m.currentAge != null && m.mainGroup === 'child'
      ? { currentAge: m.currentAge, ageRecordedAt: recordedAtFor(m.ageYear) } : {});
    const members = state.members.slice();
    const indexByKey = new Map(members.map((m, i) => [personKey(m.firstName, m.surname, famOf(m)), i]));
    let added = 0, updated = 0;
    imported.forEach(m => {
      const k = personKey(m.firstName, m.surname, familyKey(m.subGroupName));
      const i = indexByKey.get(k);
      if (i != null) {
        // Existing member: keep their id (so assignments stay linked); update group and age.
        const cur = members[i];
        const next = Object.assign({}, cur, { mainGroup: m.mainGroup });
        // Take the file's age unless the app already has one recorded in a later year.
        if (m.currentAge != null && m.mainGroup === 'child' && (cur.currentAge == null || m.ageYear >= ageYear(cur))) {
          Object.assign(next, ageFields(m));
        }
        if (m.mainGroup === 'adult') { delete next.currentAge; delete next.ageRecordedAt; }
        members[i] = next;
        updated++;
      } else {
        members.push(Object.assign({
          id: uid(),
          firstName: m.firstName,
          surname: m.surname,
          mainGroup: m.mainGroup,
          subgroupId: map[familyKey(m.subGroupName)]
        }, ageFields(m)));
        indexByKey.set(k, members.length - 1);
        added++;
      }
    });
    setSubgroups(subgroups);
    setMembers(members);
    render();
    uiAlert(`Import complete: ${added} member(s) added` + (updated ? `, ${updated} updated` : '') + '.', { icon: '✅' });
  }

  /** Identifies a person: their name in their family (ignoring capitals and spacing). */
  function personKey(first, surname, famKey) {
    return familyKey(first + ' ' + surname) + '|' + famKey;
  }

  /** Saves the members list (with children's ages) as a CSV that can be imported again next year. */
  function exportMembersCsv() {
    if (!state.members.length) { uiAlert('There are no members to save yet.'); return; }
    let csv = MEMBERS_CSV_HEADER;
    state.members.forEach(m => {
      csv += `${CSV.quote(m.firstName)},${CSV.quote(m.surname)},${m.mainGroup},${CSV.quote(subgroupName(m.subgroupId))},${ageColumns(m)}\n`;
    });
    return saveTextFile(`family-members-${today()}.csv`, 'text/csv', csv);
  }

  async function importPreviousYearCsv() {
    const file = await pickTextFile('.csv,text/csv');
    if (!file) return;
    const rows = CSV.parse(file.text);
    if (rows.length < 2) {
      uiAlert('CSV file is empty or has no data!', { icon: '⚠️' });
      return;
    }
    // Format: Name,MainGroup,SubGroup,AssignedTo (the View Assignments export).
    const header = rows[0].fields.map(f => f.toLowerCase());
    const giverCol = header.indexOf('name') >= 0 ? header.indexOf('name') : 0;
    const receiverCol = header.indexOf('assignedto') >= 0 ? header.indexOf('assignedto') : 3;
    const stamp = Date.now();
    const list = [];
    // Optional ages (v1.5+ files): CurrentAge / GiftingAge / AgeYear of the person in Name.
    const ageCol = header.indexOf('currentage');
    const giftCol = header.indexOf('giftingage');
    const yearCol = header.indexOf('ageyear');
    const agesByName = new Map();
    rows.slice(1).forEach((row, i) => {
      if (row.fields.length < 4) return;
      const giverName = row.fields[giverCol];
      const receiverName = row.fields[receiverCol];
      if (giverName && receiverName) {
        list.push({ id: `prev-${stamp}-${i + 1}`, giverName, receiverName, year: 'Previous Year' });
      }
      const cur = ageCol >= 0 ? parseAge(row.fields[ageCol]) : null;
      const gift = giftCol >= 0 ? parseAge(row.fields[giftCol]) : null;
      const age = cur != null ? cur : (gift != null && gift > 0 ? gift - 1 : null);
      if (giverName && age != null) {
        // Without AgeYear, assume the file is last year's draw.
        const year = (yearCol >= 0 && parseYear(row.fields[yearCol])) || THIS_YEAR() - 1;
        agesByName.set(familyKey(giverName), { age, year });
      }
    });
    if (!list.length) {
      uiAlert('No valid assignments found in the CSV file!\n\nExpected format:\nName,MainGroup,SubGroup,AssignedTo', { icon: '⚠️' });
      return;
    }
    const ok = await uiConfirm(`Import ${list.length} assignments from previous year?\n\nThis will help avoid repeating the same gift exchanges this year.`,
      { title: 'Previous year', okText: 'Import', icon: '📅' });
    if (!ok) return;
    setPreviousYear(list);

    // Fill in ages for children who don't have one yet (only when the name is unique).
    let agesFilled = 0;
    if (agesByName.size) {
      const nameCount = new Map();
      state.members.forEach(m => { const k = familyKey(fullName(m)); nameCount.set(k, (nameCount.get(k) || 0) + 1); });
      const members = state.members.map(m => {
        const k = familyKey(fullName(m));
        const found = agesByName.get(k);
        if (!found || m.mainGroup !== 'child' || m.currentAge != null || nameCount.get(k) !== 1) return m;
        agesFilled++;
        return Object.assign({}, m, { currentAge: found.age, ageRecordedAt: recordedAtFor(found.year) });
      });
      if (agesFilled) setMembers(members);
    }

    render();
    uiAlert(`Successfully imported ${list.length} assignments from previous year!` +
      (agesFilled ? `\n\nAlso filled in the age of ${agesFilled} child(ren) from this file, moved on to this year. They won't be asked when they spin.` : ''), { icon: '✅' });
  }

  // ======================================================================== rendering

  const app = document.getElementById('app');
  let lastRenderedTab = null;

  function render() {
    const scroller = app.querySelector('.content');
    const keepScroll = scroller && lastRenderedTab === state.tab ? scroller.scrollTop : 0;

    app.innerHTML = '';
    app.appendChild(renderShell());

    const next = app.querySelector('.content');
    const wrap = app.querySelector('.wheel-wrap');
    if (wrap && wrap.__fit) wrap.__fit();
    if (next) next.scrollTop = keepScroll;
    lastRenderedTab = state.tab;
  }

  // ------------------------------------------------------------------------ shell

  const NAV = [
    { id: 'spin', icon: '🎡', label: 'Spin' },
    { id: 'manual', icon: '✋', label: 'Manual' },
    { id: 'assignments', icon: '🎁', label: 'Results' },
    { id: 'members', icon: '👥', label: 'Members' },
    { id: 'more', icon: '☰', label: 'More' }
  ];
  const MORE_TABS = ['more', 'subgroups', 'previousyear'];

  function goTab(id) {
    if (state.spin.spinning) return;
    state.tab = id;
    render();
  }

  function appHeader() {
    const menuBtn = h('button', { class: 'icon-btn light', 'aria-label': 'Menu' }, '⋮');
    menuBtn.addEventListener('click', () => {
      if (state.spin.spinning) return;
      openHeaderMenu();
    });
    return h('header', { class: 'appbar' },
      h('div', { class: 'appbar-title' },
        h('h1', null, "🎅 Nini's Family Secret Santa")),
      menuBtn);
  }

  function openHeaderMenu() {
    let sheet;
    const item = (icon, label, sub, fn, cls) => h('button', {
      class: 'menu-item' + (cls ? ' ' + cls : ''),
      onClick: () => { sheet.close(); fn(); }
    }, h('span', { class: 'menu-icon' }, icon), h('span', { class: 'menu-text' }, h('strong', null, label), sub && h('small', null, sub)));

    const items = [
      item('📄', 'Save Assignments CSV', 'Save all assignments as a CSV file on this phone', exportAllAssignmentsCsv),
      item('💾', 'Save Members CSV', 'Members with children\'s ages, ready for next year', exportMembersCsv),
      item('🔄', 'Clear All Assignments', 'Start afresh (you can save a copy first)', startAfresh, 'danger'),
      item('📥', 'Export Data', 'Save a full JSON backup to Downloads', exportFullBackup),
      item('📤', 'Import Data', 'Restore from a full JSON backup', importFullBackup)
    ];
    sheet = openSheet('Menu', h('div', { class: 'menu' }, items));
  }

  function bottomNav() {
    const activeId = MORE_TABS.includes(state.tab) ? 'more' : state.tab;
    return h('nav', { class: 'bottom-nav' + (state.spin.spinning ? ' locked' : '') },
      NAV.map(n => h('button', {
        class: 'nav-item' + (n.id === activeId ? ' active' : ''),
        onClick: () => goTab(n.id)
      }, h('span', { class: 'nav-icon' }, n.icon), h('span', { class: 'nav-label' }, n.label))));
  }

  function renderShell() {
    const views = {
      spin: renderSpinTab,
      manual: renderManualTab,
      assignments: renderAssignmentsTab,
      members: renderMembersTab,
      more: renderMoreTab,
      subgroups: renderSubgroupsTab,
      previousyear: renderPreviousYearTab
    };
    const view = (views[state.tab] || renderSpinTab)();
    return h('div', { class: 'shell' },
      appHeader(),
      h('main', { class: 'content' + (state.tab === 'spin' ? ' content-spin' : '') }, view),
      bottomNav());
  }

  function pageHead(title, actions, back) {
    return h('div', { class: 'page-head' },
      back && h('button', { class: 'icon-btn', 'aria-label': 'Back', onClick: () => goTab(back) }, '←'),
      h('h2', null, title),
      actions && h('div', { class: 'page-actions' }, actions));
  }

  function stat(value, label, tone) {
    return h('div', { class: 'stat' + (tone ? ' ' + tone : '') },
      h('div', { class: 'stat-num' }, value), h('div', { class: 'stat-label' }, label));
  }

  function emptyState(icon, title, text, extra) {
    return h('div', { class: 'empty' },
      h('div', { class: 'empty-icon' }, icon), h('h3', null, title), text && h('p', null, text), extra);
  }

  function badge(mainGroup) {
    return h('span', { class: `badge badge-${mainGroup}` }, String(mainGroup || '').toUpperCase());
  }

  // ------------------------------------------------------------------------ tab: spin

  function resetSpinSelection() {
    state.spin.query = '';
    state.spin.selectedId = '';
  }

  // The wheel sits on top, centred, with the selector and SPIN button below it.
  // This is only a first guess; fitWheel() then measures the real free space on screen
  // (browser toolbars, safe areas and all) and grows or shrinks the wheel to fill it exactly.
  const WHEEL_MIN = 220, WHEEL_MAX = 760;
  function wheelSize() {
    const w = window.innerWidth, hgt = window.innerHeight;
    const s = Math.min(w - 48, hgt - (w >= 600 ? 360 : 440), WHEEL_MAX);
    return Math.max(WHEEL_MIN, Math.round(s));
  }

  function drawWheel(canvas, size) {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    canvas.style.width = size + 'px';
    canvas.style.height = size + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    const r = size / 2;
    const n = WHEEL_COLORS.length;
    const seg = (Math.PI * 2) / n;
    for (let i = 0; i < n; i++) {
      const a0 = -Math.PI / 2 + i * seg;
      ctx.beginPath();
      ctx.moveTo(r, r);
      ctx.arc(r, r, r - 1, a0, a0 + seg);
      ctx.closePath();
      ctx.fillStyle = WHEEL_COLORS[i];
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.save();
      ctx.translate(r, r);
      ctx.rotate(a0 + seg / 2);
      ctx.translate(r * 0.7, 0);
      ctx.rotate(Math.PI / 2);
      ctx.font = `${Math.round(r * 0.17)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(WHEEL_ICONS[i], 0, 0);
      ctx.restore();
    }
    // Soft inner shine.
    const g = ctx.createRadialGradient(r * 0.7, r * 0.6, r * 0.1, r, r, r);
    g.addColorStop(0, 'rgba(255,255,255,0.28)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(r, r, r - 1, 0, Math.PI * 2);
    ctx.fill();
  }

  function renderSpinTab() {
    const s = state.spin;
    const unassigned = state.members.filter(m => !isGiver(m.id));
    const assignedCount = state.assignments.length;

    const stats = h('div', { class: 'stats stats-compact' },
      stat(state.members.length, 'Total Members'),
      stat(assignedCount, 'Assigned', 'tone-green'),
      stat(state.members.length - assignedCount, 'Remaining', 'tone-red'));

    if (state.members.length === 0) {
      return h('div', null, stats, emptyState('👥', 'No Members Yet', 'Add family members to start the Secret Santa!',
        h('button', { class: 'btn btn-primary', onClick: () => goTab('members') }, 'Go to Members')));
    }
    if (unassigned.length === 0) {
      return h('div', null, stats, emptyState('✅', 'All Members Assigned!', 'Everyone has been assigned their Secret Santa.',
        h('div', { class: 'empty-actions' },
          h('button', { class: 'btn btn-primary', onClick: () => goTab('assignments') }, '🎁 View Assignments'),
          h('button', { class: 'btn btn-green', onClick: exportAllAssignmentsCsv }, '📄 Save Assignments CSV'),
          h('button', { class: 'btn btn-danger-soft', onClick: startAfresh }, '🔄 Clear All & Start Afresh'))));
    }

    // --- combo box (type to filter + arrow to show all)
    let open = false;
    const input = h('input', {
      type: 'text',
      class: 'combo-input',
      value: s.query,
      placeholder: 'Type name or click arrow to see all...',
      autocomplete: 'off',
      disabled: s.spinning
    });
    const arrow = h('button', { class: 'combo-arrow', type: 'button', 'aria-label': 'Show all members', disabled: s.spinning }, '▼');
    const list = h('div', { class: 'combo-list', hidden: true });
    const ready = h('div', { class: 'ready', hidden: true });
    const spinBtn = h('button', { class: 'btn btn-spin btn-block' }, '🎡 SPIN');
    const hub = h('div', { class: 'wheel-hub' });

    const setOpen = v => {
      open = v;
      arrow.textContent = open ? '▲' : '▼';
      if (open) {
        // The selector sits low on the screen, under the wheel: open the list upwards
        // (over the wheel) when there isn't room for it below.
        const r = input.getBoundingClientRect();
        const below = window.innerHeight - r.bottom - 80;
        list.classList.toggle('up', below < 240 && r.top > below);
      }
      updateList();
    };
    const filtered = () => {
      const q = s.query.trim().toLowerCase();
      return q ? unassigned.filter(m => fullName(m).toLowerCase().includes(q)) : unassigned;
    };
    function updateList() {
      list.innerHTML = '';
      const items = filtered();
      if (!open) { list.hidden = true; return; }
      if (!items.length) {
        if (!s.query) { list.hidden = true; return; }
        list.appendChild(h('div', { class: 'combo-empty' }, `No members found matching "${s.query}"`));
      } else {
        items.forEach(m => list.appendChild(h('button', {
          class: 'combo-item' + (m.id === s.selectedId ? ' selected' : ''),
          type: 'button',
          onClick: () => select(m)
        }, h('strong', null, fullName(m)), h('small', null, `${m.mainGroup} • ${subgroupName(m.subgroupId)}`))));
      }
      list.hidden = false;
    }
    function updateReady() {
      const m = findMember(s.selectedId);
      const canSpin = !!m && !s.spinning;
      ready.hidden = !canSpin;
      ready.innerHTML = '';
      if (canSpin) appendChildren(ready, ['✅ Ready to spin for ', h('strong', null, fullName(m))]);
      spinBtn.disabled = !canSpin;
      spinBtn.textContent = s.spinning ? '✨ Spinning…' : '🎡 SPIN';
      hub.textContent = s.spinning ? 'SPINNING...' : m ? 'SPIN!' : 'SELECT MEMBER';
      wheelWrap.classList.toggle('armed', canSpin);
    }
    function select(m) {
      s.selectedId = m.id;
      s.query = fullName(m);
      input.value = s.query;
      input.blur();
      setOpen(false);
      updateReady();
    }

    input.addEventListener('input', () => {
      s.query = input.value;
      s.selectedId = '';
      setOpen(true);
      updateReady();
    });
    input.addEventListener('focus', () => setOpen(true));
    arrow.addEventListener('click', () => setOpen(!open));

    const combo = h('div', { class: 'combo' },
      h('label', { class: 'combo-label' }, '🔍 Search Member to Spin'),
      h('div', { class: 'combo-box' }, input, arrow),
      list);
    combo.__close = () => { if (open) setOpen(false); };

    // --- wheel
    const size = wheelSize();
    const canvas = h('canvas', { class: 'wheel-canvas' });
    drawWheel(canvas, size);
    canvas.style.transform = `rotate(${s.rotation}deg)`;
    const wheelWrap = h('div', { class: 'wheel-wrap' }, h('div', { class: 'wheel-pointer' }), canvas, hub);
    const setWheelSize = n => {
      drawWheel(canvas, n);
      wheelWrap.style.width = wheelWrap.style.height = n + 'px';
      wheelWrap.style.setProperty('--ws', n + 'px'); // hub text and pointer scale with the wheel
    };
    setWheelSize(size);
    // Called after the page is on screen: make the wheel exactly fill the free height.
    wheelWrap.__fit = () => {
      const content = wheelWrap.closest('.content');
      const page = wheelWrap.closest('.spin-page');
      if (!content || !page) return;
      const cs = getComputedStyle(content);
      const inner = content.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      // Measure the parts (the page itself stretches to fill the screen, so its height says nothing).
      const statsEl = page.firstElementChild;
      const controls = page.querySelector('.spin-controls');
      // The counters are hidden in landscape (CSS); then they take no space.
      const statsH = statsEl.offsetHeight ? statsEl.offsetHeight + parseFloat(getComputedStyle(statsEl).marginBottom) : 0;
      const used = statsH + wheelWrap.parentElement.offsetHeight + 12 + controls.offsetHeight + 4;
      const free = inner - used;
      const cur = wheelWrap.offsetWidth;
      const maxW = page.clientWidth - 40; // leave room for the gold rim
      const next = Math.max(WHEEL_MIN, Math.min(Math.round(cur + free), maxW, WHEEL_MAX));
      if (Math.abs(next - cur) >= 4) setWheelSize(next);
    };

    let askingAge = false;
    const doSpin = async (dir) => {
      if (!s.selectedId) {
        toast('👆 Pick your name first, then spin the wheel');
        combo.querySelector('.combo-input').focus();
        return;
      }
      if (askingAge || s.spinning) return;
      const m = findMember(s.selectedId);
      // Children with no age on record (new members, or not collected yet): ask first.
      // Children whose age is known spin straight away; their age moves on by itself each year.
      if (needsAge(m)) {
        askingAge = true;
        const answer = await askChildAge(m);
        askingAge = false;
        if (answer == null) return; // cancelled: no spin
        if (typeof answer === 'number') setChildAge(m.id, answer);
      }
      spin(canvas, updateReady, dir || 1);
    };
    spinBtn.addEventListener('click', () => doSpin(1));
    attachWheelGestures(wheelWrap, canvas, doSpin);

    updateReady();

    return h('div', { class: 'spin-page' },
      stats,
      h('div', { class: 'spin-layout' },
        h('div', { class: 'spin-wheel-col' }, wheelWrap),
        h('div', { class: 'spin-controls' },
          h('div', { class: 'spin-row' }, combo, spinBtn),
          ready,
          h('p', { class: 'spin-help' }, 'Pick your name, then tap SPIN, tap the wheel, or flick it with your finger. Each member spins once.'))));
  }

  /**
   * Asks for a child's age before they spin.
   * Resolves a number (the age), 'skip' (spin without recording), or null (cancel the spin).
   */
  function askChildAge(m) {
    return new Promise(resolve => {
      let entry;
      const suggestion = suggestedAge(m);
      const input = h('input', {
        type: 'text', inputmode: 'numeric', pattern: '[0-9]*', maxlength: '2', autocomplete: 'off',
        value: suggestion != null ? String(suggestion) : '', placeholder: 'Age', class: 'age-input'
      });
      const hint = h('p', { class: 'age-hint' });
      const err = h('p', { class: 'age-error', hidden: true }, 'Please enter a whole number from 0 to 30.');
      const sync = () => {
        const n = parseAge(input.value);
        err.hidden = true;
        hint.textContent = n != null ? `🎁 Gifting age next year: ${n + 1}` : ' ';
      };
      const submit = () => {
        const n = parseAge(input.value);
        if (n == null) { err.hidden = false; input.focus(); return; }
        entry.close(n);
      };
      input.addEventListener('input', sync);
      input.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
      sync();
      const last = m.currentAge != null
        ? `Last recorded: ${m.currentAge}` + (m.ageRecordedAt ? ` (${new Date(m.ageRecordedAt).getFullYear()})` : '')
        : null;
      const content = h('div', { class: 'dialog' },
        h('div', { class: 'dialog-icon' }, '🎂'),
        h('h3', null, `How old is ${m.firstName} now?`),
        h('p', { class: 'dialog-msg center' }, 'This helps next year\'s Secret Santa choose the right gift.'),
        last && h('p', { class: 'muted center small' }, last),
        h('div', { class: 'age-row' }, input, h('span', { class: 'age-unit' }, 'years')),
        hint, err,
        h('div', { class: 'dialog-actions stacked' },
          h('button', { class: 'btn btn-primary btn-lg', onClick: submit }, '🎡 Save age & spin'),
          h('div', { class: 'dialog-actions' },
            h('button', { class: 'btn btn-ghost', onClick: () => entry.close(null) }, 'Cancel'),
            h('button', { class: 'btn btn-ghost', onClick: () => entry.close('skip') }, 'Skip age'))));
      entry = openOverlay(content, { onClose: r => resolve(r === undefined ? null : r) });
      setTimeout(() => { input.focus(); input.select(); }, 200);
    });
  }

  /**
   * Touch/mouse handling for the wheel:
   *  - a tap spins it,
   *  - dragging turns it with your finger, and a flick (released while moving) spins it
   *    in that direction. A slow drag that is let go gently just leaves the wheel there.
   */
  function attachWheelGestures(wrap, canvas, onSpin) {
    const s = state.spin;
    let drag = null;

    const angleAt = (e, c) => Math.atan2(e.clientY - c.y, e.clientX - c.x) * 180 / Math.PI;

    wrap.addEventListener('pointerdown', e => {
      if (s.spinning) return;
      const r = wrap.getBoundingClientRect();
      const c = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      drag = { id: e.pointerId, c, last: angleAt(e, c), lastT: performance.now(), moved: 0, vel: 0 };
      try { wrap.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      canvas.classList.remove('spinning'); // follow the finger with no easing
      e.preventDefault();
    });

    wrap.addEventListener('pointermove', e => {
      if (!drag || e.pointerId !== drag.id) return;
      const a = angleAt(e, drag.c);
      let d = a - drag.last;
      if (d > 180) d -= 360;
      if (d < -180) d += 360;
      const now = performance.now();
      const dt = Math.max(1, now - drag.lastT);
      drag.vel = 0.6 * (d / dt) + 0.4 * drag.vel; // smoothed degrees per ms
      drag.last = a;
      drag.lastT = now;
      drag.moved += Math.abs(d);
      s.rotation += d;
      canvas.style.transform = `rotate(${s.rotation}deg)`;
    });

    const end = e => {
      if (!drag || e.pointerId !== drag.id) return;
      const d = drag;
      drag = null;
      // Velocity decays if the finger paused before lifting.
      const idle = performance.now() - d.lastT;
      const vel = idle > 120 ? 0 : d.vel;
      if (e.type === 'pointercancel') return;
      if (d.moved < 6) onSpin(1);                                  // tap
      else if (Math.abs(vel) > 0.12 || d.moved > 90) onSpin(Math.sign(vel) || 1); // flick or big swipe
    };
    wrap.addEventListener('pointerup', end);
    wrap.addEventListener('pointercancel', end);
  }

  function spin(canvas, updateUi, dir = 1) {
    const s = state.spin;
    if (s.spinning || !s.selectedId) return;
    const giver = findMember(s.selectedId);
    if (!giver || isGiver(giver.id)) return;

    const eligible = eligibleReceivers(giver);
    if (eligible.length === 0) {
      uiChoice('No eligible recipients available for this member!\n\nThis could be due to:\n- All eligible members already assigned\n- Same sub-group restrictions\n- Previous year assignment restrictions\n\nSmart suggestions on the Manual tab can work out the best fix for you.',
        {
          title: 'Deadlock', icon: '🚫',
          choices: [
            { id: 'fix', label: '💡 Show smart fix', kind: 'primary' },
            { id: 'ok', label: 'OK', kind: 'ghost' }
          ]
        }).then(c => { if (c === 'fix') goTab('manual'); });
      return;
    }

    // The recipient is chosen before the animation. The spin is just for show.
    // Only recipients that keep a complete draw possible are considered (deadlock check).
    let { choices, stranded } = safeReceivers(giver, eligible);
    if (!choices.length) { choices = eligible; stranded = Math.max(stranded, 1); } // never block a spin
    const receiver = choices[Math.floor(Math.random() * choices.length)];

    // Save straight away, so closing the app mid-spin can't lose it. The result is
    // marked "pending reveal" and shown on the next launch if it was never seen.
    const assignment = {
      id: uid(),
      giverId: giver.id,
      receiverId: receiver.id,
      giverName: fullName(giver),
      receiverName: fullName(receiver),
      timestamp: new Date().toISOString()
    };
    setAssignments([...state.assignments, assignment]);
    Store.write(STORAGE_KEYS.PENDING_REVEAL, assignment.id);

    s.spinning = true;
    document.querySelector('.bottom-nav')?.classList.add('locked');
    updateUi();
    const spins = 5 + Math.random() * 3;
    s.rotation = s.rotation + dir * (spins * 360 + Math.random() * 360);
    canvas.classList.add('spinning');
    void canvas.offsetWidth; // apply the transition before changing the angle
    canvas.style.transform = `rotate(${s.rotation}deg)`;
    Native.vibrate(30);

    setTimeout(() => {
      s.spinning = false;
      resetSpinSelection();
      render();
      showResult(giver, receiver);
      if (stranded > 0) {
        toast(`⚠️ With the current rules, ${stranded} more ${giver.mainGroup === 'child' ? 'child(ren)' : 'adult(s)'} can't be matched.`, {
          label: 'Smart fix', run: () => goTab('manual')
        });
      }
    }, SPIN_MS);
  }

  function showResult(giver, receiver, resumed) {
    Native.vibrate(120);
    const confetti = h('canvas', { class: 'confetti' });
    let entry;
    const content = h('div', { class: 'result' },
      confetti,
      h('div', { class: 'result-emoji' }, '🎉'),
      h('h2', null, 'Assignment Complete!'),
      resumed && h('p', { class: 'result-note' }, 'The app was closed during this spin. Here is the result that was saved:'),
      h('p', null, h('strong', null, fullName(giver)), ' will be Secret Santa for:'),
      h('div', { class: 'result-name' }, fullName(receiver)),
      h('p', { class: 'result-sub' }, `${receiver.mainGroup} • ${subgroupName(receiver.subgroupId)}`),
      h('button', { class: 'btn btn-primary btn-block btn-lg', onClick: () => entry.close() }, 'Close'));
    entry = openOverlay(content, { panelClass: 'panel-result', onClose: () => Store.remove(STORAGE_KEYS.PENDING_REVEAL) });
    requestAnimationFrame(() => runConfetti(confetti));
  }

  /** Shows a result that was saved but never revealed (app closed mid-spin). */
  function revealPendingSpin() {
    const id = Store.read(STORAGE_KEYS.PENDING_REVEAL, null);
    if (!id) return;
    const a = state.assignments.find(x => x.id === id);
    const giver = a && findMember(a.giverId);
    const receiver = a && findMember(a.receiverId);
    if (giver && receiver) showResult(giver, receiver, true);
    else Store.remove(STORAGE_KEYS.PENDING_REVEAL);
  }

  function runConfetti(canvas) {
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    const colors = ['#ff3838', '#ffdd00', '#00d4aa', '#aa77ff', '#ff88cc', '#66ff99', '#ffffff'];
    const parts = Array.from({ length: 110 }, () => ({
      x: rect.width / 2, y: rect.height * 0.25,
      vx: (Math.random() - 0.5) * 9, vy: -Math.random() * 8 - 2,
      size: 4 + Math.random() * 5, rot: Math.random() * 6, vr: (Math.random() - 0.5) * 0.3,
      color: colors[Math.floor(Math.random() * colors.length)]
    }));
    const start = performance.now();
    (function frame(t) {
      if (!canvas.isConnected) return;
      const elapsed = t - start;
      ctx.clearRect(0, 0, rect.width, rect.height);
      parts.forEach(p => {
        p.vy += 0.22; p.vx *= 0.99; p.x += p.vx; p.y += p.vy; p.rot += p.vr;
        ctx.save();
        ctx.globalAlpha = Math.max(0, 1 - elapsed / 3200);
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
        ctx.restore();
      });
      if (elapsed < 3200) requestAnimationFrame(frame);
    })(start);
  }

  // ------------------------------------------------------------------------ tab: manual assignment

  function memberLabel(m) { return `${fullName(m)} (${m.mainGroup} - ${subgroupName(m.subgroupId)})`; }

  /** Searchable bottom-sheet picker with grouped sections. */
  function pickMember(title, groups, onPick) {
    let sheet;
    const search = h('input', { type: 'search', class: 'sheet-search', placeholder: 'Search by name…', autocomplete: 'off' });
    const listEl = h('div', { class: 'pick-list' });
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      listEl.innerHTML = '';
      let any = false;
      groups.forEach(g => {
        const items = g.members.filter(m => !q || fullName(m).toLowerCase().includes(q));
        if (!items.length) return;
        any = true;
        listEl.appendChild(h('div', { class: 'pick-group' }, `${g.label} (${items.length})`));
        items.forEach(m => listEl.appendChild(h('button', {
          class: 'pick-item', type: 'button',
          onClick: () => { sheet.close(); onPick(m); }
        }, h('strong', null, fullName(m)), h('small', null, `${m.mainGroup} • ${subgroupName(m.subgroupId)}`))));
      });
      if (!any) listEl.appendChild(h('div', { class: 'combo-empty' }, q ? `No members found matching "${search.value}"` : 'No members'));
    };
    search.addEventListener('input', draw);
    draw();
    sheet = openSheet(title, h('div', null, search, listEl), { kind: 'sheet' });
  }

  function manualChecks(giver, receiver) {
    const errors = [];
    const warns = [];
    if (!giver || !receiver) return { errors, warns };
    if (giver.id === receiver.id) errors.push('❌ Person cannot be their own Secret Santa!');
    if (giver.subgroupId === receiver.subgroupId) warns.push(`⚠️ Both are in the same sub-group (${subgroupName(giver.subgroupId)})!`);
    if (giver.mainGroup !== receiver.mainGroup) warns.push(`⚠️ Different age groups (${giver.mainGroup} → ${receiver.mainGroup})!`);
    if (isGiver(giver.id)) warns.push('⚠️ Giver already has an assignment!');
    if (isReceiver(receiver.id)) warns.push('⚠️ Receiver already assigned to someone else!');
    if (gaveToLastYear(giver, receiver)) warns.push('📅 This person gave to the same recipient last year!');
    return { errors, warns };
  }

  // ------------------------------------------------------------------------ smart fix (suggestions)
  //
  // When the remaining people can't all be matched by spinning, this works out the best complete
  // fix with an assignment solver (Hungarian algorithm) and offers it as a one-tap action.
  // Everything runs on the device; no names leave it.

  // How much each rule "costs" to bend. Higher = avoid harder. One same-family pair costs more
  // than any number of milder bends, and a child↔adult pair more than all last-year repeats together.
  const BEND_COST = { lastYear: 1, age: 200, family: 40000 };
  const FORBIDDEN = 1e9;
  const RULE_LABEL = {
    lastYear: '📅 same pair as last year',
    age: '👶↔🧑 child and adult',
    family: '👪 same family'
  };

  // Family key per sub-group id, rebuilt only when the sub-group list changes.
  let famCache = { src: null, map: null };
  function famOf(m) {
    if (famCache.src !== state.subgroups) {
      famCache = { src: state.subgroups, map: new Map(state.subgroups.map(s => [s.id, familyKey(s.name)])) };
    }
    return famCache.map.get(m.subgroupId) || ('#' + m.subgroupId);
  }

  /** Which rules a giver → receiver pair would bend (empty array = fully within the rules). */
  function ruleBends(g, r, lastYear) {
    const out = [];
    if (g.subgroupId === r.subgroupId || famOf(g) === famOf(r)) out.push('family');
    if (g.mainGroup !== r.mainGroup) out.push('age');
    if (lastYear.has(fullName(g) + '\u0000' + fullName(r))) out.push('lastYear');
    return out;
  }

  /** Minimum-cost perfect assignment for a square cost matrix. Returns row → column. */
  function hungarian(cost) {
    const n = cost.length;
    const u = new Float64Array(n + 1), v = new Float64Array(n + 1);
    const p = new Int32Array(n + 1), way = new Int32Array(n + 1);
    for (let i = 1; i <= n; i++) {
      p[0] = i;
      let j0 = 0;
      const minv = new Float64Array(n + 1).fill(Infinity);
      const used = new Uint8Array(n + 1);
      do {
        used[j0] = 1;
        const i0 = p[j0];
        let delta = Infinity, j1 = 0;
        for (let j = 1; j <= n; j++) {
          if (used[j]) continue;
          const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
          if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
          if (minv[j] < delta) { delta = minv[j]; j1 = j; }
        }
        for (let j = 0; j <= n; j++) {
          if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta;
        }
        j0 = j1;
      } while (p[j0] !== 0);
      do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
    }
    const rowToCol = new Int32Array(n);
    for (let j = 1; j <= n; j++) rowToCol[p[j] - 1] = j - 1;
    return rowToCol;
  }

  /** Where the draw stands: who still needs a person, and how many can't be matched by spinning. */
  function analyseDraw() {
    const members = state.members;
    const ids = new Set(members.map(m => m.id));
    const lastYear = new Set(state.previousYear.map(p => p.giverName + '\u0000' + p.receiverName));
    const givesTo = new Map();
    state.assignments.forEach(a => { if (ids.has(a.giverId) && ids.has(a.receiverId)) givesTo.set(a.giverId, a.receiverId); });
    const taken = new Set(givesTo.values());
    const freeGivers = members.filter(m => !givesTo.has(m.id));
    const freeReceivers = members.filter(m => !taken.has(m.id));

    // Largest number of the remaining people that can still be matched within all the rules.
    const adj = freeGivers.map(g => freeReceivers.map((r, j) => (g.id !== r.id && !ruleBends(g, r, lastYear).length ? j : -1)).filter(j => j >= 0));
    const owner = new Int32Array(freeReceivers.length).fill(-1);
    const augment = (gi, seen) => {
      for (const j of adj[gi]) {
        if (seen[j]) continue;
        seen[j] = 1;
        if (owner[j] < 0 || augment(owner[j], seen)) { owner[j] = gi; return true; }
      }
      return false;
    };
    let matched = 0;
    for (let gi = 0; gi < freeGivers.length; gi++) if (augment(gi, new Uint8Array(freeReceivers.length))) matched++;
    return { freeGivers, freeReceivers, givesTo, lastYear, stranded: freeGivers.length - matched };
  }

  /**
   * Builds a complete plan with one of two strategies:
   *  'keep'  – nobody already told changes; bend the mildest rules needed for the rest.
   *  'rules' – keep every rule; change as few existing pairs as possible.
   * Returns null if the strategy can't work.
   */
  function smartPlan(analysis, strategy) {
    if (strategy === 'keep') {
      // Existing pairs never change, so only the people still waiting need solving.
      const { freeGivers: G, freeReceivers: R, lastYear } = analysis;
      if (G.length !== R.length || !G.length) return null;
      const cost = G.map(g => R.map(r => (g.id === r.id ? FORBIDDEN
        : ruleBends(g, r, lastYear).reduce((s, b) => s + BEND_COST[b], 0))));
      const pick = hungarian(cost);
      let total = 0;
      G.forEach((g, i) => { total += cost[i][pick[i]]; });
      if (total >= FORBIDDEN) return null;
      const steps = [];
      G.forEach((g, i) => {
        const r = R[pick[i]];
        const bends = ruleBends(g, r, lastYear);
        if (bends.length) steps.push({ kind: 'new', giver: g, receiver: r, bends });
      });
      return { strategy, steps };
    }
    const members = state.members;
    const n = members.length;
    const { givesTo, lastYear } = analysis;
    const cost = members.map(g => members.map(r => {
      if (g.id === r.id) return FORBIDDEN;
      const current = givesTo.get(g.id);
      if (current === r.id) return 0;                       // keep an existing pair as it is
      const bends = ruleBends(g, r, lastYear);
      if (strategy === 'keep') {
        if (current) return FORBIDDEN;                       // existing pairs never change
        return bends.reduce((s, b) => s + BEND_COST[b], 0);
      }
      if (bends.length) return FORBIDDEN;                    // 'rules': no bending at all
      return current ? 1 : 0;                                // each changed existing pair costs 1
    }));
    const pick = hungarian(cost);
    let total = 0;
    for (let i = 0; i < n; i++) total += cost[i][pick[i]];
    if (total >= FORBIDDEN) return null;

    const steps = [];
    members.forEach((g, i) => {
      const r = members[pick[i]];
      const current = givesTo.get(g.id);
      if (current === r.id) return;
      const bends = ruleBends(g, r, lastYear);
      if (current) {
        steps.push({ kind: 'change', giver: g, receiver: r, from: findMember(current), bends });
      } else if (bends.length) {
        steps.push({ kind: 'new', giver: g, receiver: r, bends });
      }
      // New pairs within the rules are left out: those people keep spinning as normal,
      // and the plan guarantees spinning can now finish.
    });
    return { strategy, steps };
  }

  function planKey(plan) {
    return plan ? plan.steps.map(s => s.giver.id + '>' + s.receiver.id).sort().join('|') : '';
  }

  async function applySmartPlan(plan) {
    const lines = plan.steps.map(s => s.kind === 'change'
      ? `• ${fullName(s.giver)} now gives to ${fullName(s.receiver)} (instead of ${fullName(s.from)})`
      : `• ${fullName(s.giver)} → ${fullName(s.receiver)}`);
    const told = plan.steps.filter(s => s.kind === 'change').map(s => s.giver.firstName);
    const ok = await uiConfirm(
      `This will:\n${lines.join('\n')}` +
      (told.length ? `\n\nRemember to tell ${told.join(', ')} about their new person.` : '') +
      '\n\nEveryone else still waiting can then spin as normal.',
      { title: '💡 Apply this fix?', okText: 'Apply fix', icon: '' });
    if (!ok) return;
    const touched = new Set(plan.steps.map(s => s.giver.id));
    const now = new Date().toISOString();
    const updated = state.assignments.filter(a => !touched.has(a.giverId));
    plan.steps.forEach(s => updated.push({
      id: uid(),
      giverId: s.giver.id,
      receiverId: s.receiver.id,
      giverName: fullName(s.giver),
      receiverName: fullName(s.receiver),
      timestamp: now,
      manual: true,
      smartFix: plan.strategy
    }));
    setAssignments(updated);
    render();
    toast(`✅ Fix applied (${plan.steps.length} change${plan.steps.length === 1 ? '' : 's'}). Everyone else can keep spinning.`);
  }

  // The plans depend only on the data, so they are cached until members, sub-groups,
  // assignments or previous-year pairs change (re-renders of the Manual tab are then instant).
  let smartCache = { key: null, value: null };
  function smartAnalysis() {
    const key = [state.members, state.subgroups, state.assignments, state.previousYear];
    const same = smartCache.key && smartCache.key.every((x, i) => x === key[i]);
    if (!same) {
      const analysis = analyseDraw();
      let keep = null, rules = null;
      if (analysis.freeGivers.length && analysis.stranded > 0) {
        keep = smartPlan(analysis, 'keep');
        rules = smartPlan(analysis, 'rules');
      }
      smartCache = { key, value: { analysis, keep, rules } };
    }
    return smartCache.value;
  }

  function renderSmartSuggestions() {
    if (!state.members.length) return null;
    const cached = smartAnalysis();
    const analysis = cached.analysis;
    const left = analysis.freeGivers.length;
    if (left === 0) return null;
    if (analysis.stranded === 0) {
      return h('div', { class: 'smart-card ok' },
        h('div', { class: 'smart-head' }, h('span', { class: 'smart-icon' }, '💡'), h('strong', null, 'Smart suggestions')),
        h('p', null, `No fix needed. All ${left} people still waiting can be matched within the rules, so just send them to the Spin tab.`),
        h('button', { class: 'btn btn-green btn-sm', onClick: () => goTab('spin') }, '🎡 Go to Spin'));
    }

    const keep = cached.keep;
    let rules = cached.rules;
    if (rules && keep && planKey(rules) === planKey(keep)) rules = null;

    // Recommend keeping everyone's pairs if it only repeats last year's pairs; otherwise keep the rules.
    const keepIsMild = keep && keep.steps.every(s => s.bends.every(b => b === 'lastYear'));
    const recommended = keepIsMild || !rules ? 'keep' : 'rules';

    const option = (plan, title, why) => {
      if (!plan) return null;
      const changes = plan.steps.filter(s => s.kind === 'change').length;
      return h('div', { class: 'smart-option' + (plan.strategy === recommended ? ' recommended' : '') },
        h('div', { class: 'smart-option-head' },
          h('strong', null, title),
          plan.strategy === recommended && h('span', { class: 'rec-pill' }, 'Recommended')),
        h('p', { class: 'muted small' }, why),
        h('div', { class: 'smart-steps' }, plan.steps.map(s => h('div', { class: 'smart-step' },
          h('div', null,
            s.kind === 'change' ? '🔁 ' : '🎁 ',
            h('strong', null, fullName(s.giver)), ' → ', h('strong', null, fullName(s.receiver)),
            s.kind === 'change' && h('span', { class: 'muted' }, ` (was ${fullName(s.from)})`)),
          s.bends.length > 0 && h('div', { class: 'bend-chips' }, s.bends.map(b => h('span', { class: 'bend-chip bend-' + b }, RULE_LABEL[b]))),
          s.kind === 'change' && h('div', { class: 'tell-note' }, `📣 Let ${s.giver.firstName} know their new person`)))),
        h('button', { class: 'btn btn-primary btn-block', onClick: () => applySmartPlan(plan) },
          `Apply this fix (${plan.steps.length} step${plan.steps.length === 1 ? '' : 's'}${changes ? `, ${changes} re-draw${changes === 1 ? '' : 's'}` : ''})`));
    };

    return h('div', { class: 'smart-card' },
      h('div', { class: 'smart-head' }, h('span', { class: 'smart-icon' }, '💡'), h('strong', null, 'Smart suggestions')),
      h('p', null, `${analysis.stranded} of the ${left} people still waiting can't be matched by spinning under the current rules. Here are the best ways to fix it:`),
      option(keep, 'Keep everyone\'s current pairs',
        'Nobody who already spun is affected. The fewest and mildest rules are bent for the people who are stuck.'),
      option(rules, 'Keep all the rules',
        'Every rule is respected, but a few people who already spun get a new person. The fewest possible re-draws.'),
      !keep && !rules && h('p', { class: 'muted' }, 'No automatic fix was found. Please use the manual form below.'));
  }

  function renderManualTab() {
    const mState = state.manual;
    const giver = findMember(mState.giverId);
    const receiver = findMember(mState.receiverId);
    const unassignedGivers = state.members.filter(m => !isGiver(m.id));
    const unassignedReceivers = state.members.filter(m => !isReceiver(m.id));
    const { errors, warns } = manualChecks(giver, receiver);

    const pickerField = (label, member, placeholder, onTap) => h('div', { class: 'field' },
      h('span', null, label),
      h('button', { class: 'picker-field' + (member ? ' filled' : ''), type: 'button', onClick: onTap },
        h('span', null, member ? memberLabel(member) : placeholder), h('span', { class: 'picker-caret' }, '▾')));

    const chooseGiver = () => pickMember('Select Giver', [
      { label: 'Unassigned Givers (Recommended)', members: unassignedGivers },
      { label: 'Already Assigned (Override)', members: state.members.filter(m => isGiver(m.id)) }
    ], m => { mState.giverId = m.id; render(); });

    const chooseReceiver = () => pickMember('Select Receiver', [
      { label: 'Unassigned Receivers (Recommended)', members: unassignedReceivers },
      { label: 'Already Assigned (Override)', members: state.members.filter(m => isReceiver(m.id)) }
    ], m => { mState.receiverId = m.id; render(); });

    let validation = null;
    if (giver && receiver) {
      if (errors.length || warns.length) {
        validation = h('div', { class: 'callout ' + (errors.length ? 'callout-danger' : 'callout-warn') },
          h('strong', null, errors.length ? '❌ Not allowed:' : '⚠️ Warnings:'),
          errors.map(e => h('div', null, e)),
          warns.map(w => h('div', null, w)),
          !errors.length && h('em', null, 'You can still proceed, but these issues have been detected.'));
      } else {
        validation = h('div', { class: 'callout callout-ok' },
          h('strong', null, '✅ No issues detected!'), h('div', null, 'This assignment follows all the rules.'));
      }
    }

    const force = async () => {
      if (!giver || !receiver) { uiAlert('Please select both a giver and receiver!'); return; }
      if (giver.id === receiver.id) { uiAlert('Cannot assign a person to themselves!', { icon: '❌' }); return; }
      let msg = `${fullName(giver)} → ${fullName(receiver)}\n\n`;
      if (warns.length) msg += 'Issues detected:\n' + warns.join('\n') + '\n\n';
      msg += 'Do you want to proceed with this manual assignment?';
      const ok = await uiConfirm(msg, { title: '⚠️ Force Assignment', okText: 'Force Assignment', danger: warns.length > 0 });
      if (!ok) return;
      // Each member gives at most once and receives at most once.
      const updated = state.assignments.filter(a => a.giverId !== giver.id && a.receiverId !== receiver.id);
      updated.push({
        id: uid(),
        giverId: giver.id,
        receiverId: receiver.id,
        giverName: fullName(giver),
        receiverName: fullName(receiver),
        timestamp: new Date().toISOString(),
        manual: true
      });
      setAssignments(updated);
      state.manual = { giverId: '', receiverId: '' };
      render();
      toast('✅ Manual assignment created successfully!');
    };

    return h('div', null,
      pageHead('✋ Manual Assignment'),
      h('div', { class: 'callout callout-warn' },
        h('strong', null, '⚠️ Manual Assignment Override'),
        h('div', null, 'Use this to assign any two members, bypassing normal rules. It is useful for resolving deadlocks or making special exceptions. You will be warned about rule violations, but you can proceed anyway.')),
      h('div', { class: 'stats stats-compact' },
        stat(unassignedGivers.length, 'Unassigned Givers'),
        stat(unassignedReceivers.length, 'Unassigned Receivers'),
        stat(state.assignments.length, 'Total Assignments')),
      renderSmartSuggestions(),
      h('div', { class: 'card' },
        h('h3', null, 'Create Manual Assignment'),
        pickerField('Select Giver (Who gives the gift) *', giver, '-- Select giver --', chooseGiver),
        h('div', { class: 'swap-arrow' }, '↓'),
        pickerField('Select Receiver (Who receives the gift) *', receiver, '-- Select receiver --', chooseReceiver),
        validation,
        h('button', { class: 'btn btn-primary btn-block btn-lg', disabled: !giver || !receiver || errors.length > 0, onClick: force }, '✋ Force Assignment'),
        (giver || receiver) && h('button', {
          class: 'btn btn-ghost btn-block', onClick: () => { state.manual = { giverId: '', receiverId: '' }; render(); }
        }, 'Clear selection')),
      unassignedGivers.length === 0 && h('div', { class: 'callout callout-ok center' },
        h('strong', null, '✅ All Members Assigned!'), h('div', null, 'Every member has been assigned their Secret Santa.')));
  }

  // ------------------------------------------------------------------------ tab: members

  function memberForm(existing) {
    const data = existing ? Object.assign({}, existing) : { firstName: '', surname: '', mainGroup: 'adult', subgroupId: '' };
    let sheet;
    const first = h('input', { type: 'text', value: data.firstName, autocapitalize: 'words' });
    const last = h('input', { type: 'text', value: data.surname, autocapitalize: 'words' });
    const group = h('select', null,
      h('option', { value: 'adult', selected: data.mainGroup === 'adult' }, 'Adult'),
      h('option', { value: 'child', selected: data.mainGroup === 'child' }, 'Child'));
    const sg = h('select', null,
      h('option', { value: '' }, '-- Select sub-group --'),
      state.subgroups.map(s => h('option', { value: s.id, selected: s.id === data.subgroupId }, s.name)));

    // Children only: current age (gifting age = +1 is shown, not typed).
    const age = h('input', { type: 'text', inputmode: 'numeric', pattern: '[0-9]*', maxlength: '2', value: suggestedAge(data) != null ? String(suggestedAge(data)) : '', placeholder: 'e.g. 7' });
    const giftHint = h('small', { class: 'field-hint' });
    const ageField = h('label', { class: 'field' }, h('span', null, 'Current age (children, optional)'), age, giftHint);
    const syncAge = () => {
      ageField.hidden = group.value !== 'child';
      const n = parseAge(age.value);
      giftHint.textContent = n != null ? `🎁 Gifting age next year: ${n + 1}` : 'Asked automatically before this child spins.';
    };
    group.addEventListener('change', syncAge);
    age.addEventListener('input', syncAge);
    syncAge();

    const save = () => {
      const v = {
        firstName: first.value.trim(), surname: last.value.trim(), mainGroup: group.value,
        subgroupId: sg.value
      };
      if (!v.firstName || !v.surname || !v.subgroupId) { uiAlert('Please fill in all fields'); return; }
      if (v.mainGroup === 'child' && age.value.trim() !== '') {
        const n = parseAge(age.value);
        if (n == null) { uiAlert('Please enter the age as a whole number from 0 to 30.'); return; }
        if (!existing || n !== suggestedAge(existing)) { v.currentAge = n; v.ageRecordedAt = new Date().toISOString(); }
      } else if (v.mainGroup === 'child' && existing && existing.currentAge != null) {
        v.currentAge = null; v.ageRecordedAt = null; // age cleared
      }
      if (v.mainGroup === 'adult') { v.currentAge = null; v.ageRecordedAt = null; }
      if (existing) setMembers(state.members.map(m => m.id === existing.id ? Object.assign({}, m, v, { id: m.id }) : m));
      else setMembers([...state.members, Object.assign({ id: uid() }, v)]);
      sheet.close();
      render();
      toast(existing ? '✅ Member updated' : '✅ Member added');
    };

    const body = h('div', { class: 'form' },
      !state.subgroups.length && h('div', { class: 'callout callout-warn' }, 'Create a sub-group first (More → Manage Sub-Groups), or import a CSV, which creates sub-groups for you.'),
      h('label', { class: 'field' }, h('span', null, 'First Name *'), first),
      h('label', { class: 'field' }, h('span', null, 'Surname *'), last),
      h('label', { class: 'field' }, h('span', null, 'Main Group *'), group),
      h('label', { class: 'field' }, h('span', null, 'Sub-Group *'), sg),
      ageField,
      h('div', { class: 'form-actions' },
        h('button', { class: 'btn btn-ghost', onClick: () => sheet.close() }, 'Cancel'),
        h('button', { class: 'btn btn-primary', onClick: save }, existing ? 'Update Member' : 'Add Member')));
    sheet = openSheet(existing ? 'Edit Member' : 'Add New Member', body);
  }

  function renderMembersTab() {
    const search = h('input', { type: 'search', class: 'search', placeholder: `Search ${state.members.length} members…`, value: state.memberFilter });
    search.addEventListener('input', () => {
      state.memberFilter = search.value;
      // Re-render just the list so the keyboard stays open.
      const holder = document.getElementById('member-list');
      if (holder) holder.replaceWith(memberList());
    });

    const memberList = () => {
      const qq = state.memberFilter.trim().toLowerCase();
      const items = state.members.filter(m => !qq ||
        fullName(m).toLowerCase().includes(qq) || subgroupName(m.subgroupId).toLowerCase().includes(qq));
      return h('div', { id: 'member-list', class: 'list' },
        items.length === 0 && qq ? h('p', { class: 'muted center' }, `No members match "${state.memberFilter}"`) : null,
        items.map(m => h('div', { class: 'row-card' },
          h('div', { class: 'avatar ' + (m.mainGroup === 'child' ? 'av-child' : 'av-adult') }, (m.firstName || '?')[0].toUpperCase()),
          h('div', { class: 'row-main' },
            h('div', { class: 'row-title' }, fullName(m), badge(m.mainGroup)),
            h('div', { class: 'row-sub' }, `Sub-group: ${subgroupName(m.subgroupId)}`),
            m.mainGroup === 'child' && h('div', { class: 'row-sub age-line' }, m.currentAge != null
              ? `🎂 Age ${suggestedAge(m)} · 🎁 gifting age ${giftingAge(m)}` + (ageYear(m) < THIS_YEAR() ? ` (from ${m.currentAge} in ${ageYear(m)})` : '')
              : '🎂 Age not recorded yet (will be asked at their spin)')),
          h('div', { class: 'row-actions' },
            h('button', { class: 'icon-btn', 'aria-label': 'Edit', onClick: () => memberForm(m) }, '✏️'),
            h('button', {
              class: 'icon-btn danger', 'aria-label': 'Delete', onClick: async () => {
                if (await uiConfirm(`Are you sure you want to delete ${fullName(m)}?`, { title: 'Delete member', okText: 'Delete', danger: true })) {
                  setMembers(state.members.filter(x => x.id !== m.id));
                  render();
                }
              }
            }, '🗑️')))));
    };

    return h('div', null,
      pageHead(`👥 Family Members (${state.members.length})`, [
        h('button', { class: 'btn btn-green btn-sm', onClick: importMembersCsv }, '📤 Import CSV'),
        state.members.length > 0 && h('button', { class: 'btn btn-ghost btn-sm', onClick: exportMembersCsv }, '💾 Save Members CSV'),
        h('button', { class: 'btn btn-primary btn-sm', onClick: () => memberForm(null) }, '+ Add Member')
      ]),
      (() => {
        const kids = state.members.filter(m => m.mainGroup === 'child');
        const missing = kids.filter(m => m.currentAge == null).length;
        if (!kids.length) return null;
        return h('div', { class: 'callout ' + (missing ? 'callout-info' : 'callout-ok') },
          missing
            ? `🎂 ${kids.length - missing} of ${kids.length} children have an age on record. The other ${missing} will be asked when they spin.`
            : `🎂 All ${kids.length} children have an age on record. Nobody will be asked at their spin.`,
          h('div', { class: 'small' }, 'Tip: tap "Save Members CSV" after the draw. Next year, import that file and the ages come with it, moved on a year automatically.'));
      })(),
      state.members.length === 0 && h('div', { class: 'callout callout-info' },
        h('strong', null, '💡 Quick Start Tip: '), 'You can bulk import family members using a CSV file!',
        h('div', null, h('strong', null, 'CSV Format: '), 'FirstName, Surname, MainGroup, SubGroupName. Optional for children: CurrentAge, AgeYear'),
        h('div', null, h('strong', null, 'MainGroup values: '), '"adult" or "child"'),
        h('div', null, h('strong', null, 'Example: '), h('span', { class: 'mono' }, 'John,Smith,adult,Smith Family')),
        h('button', {
          class: 'btn btn-ghost btn-sm', style: { marginTop: '10px' },
          onClick: () => saveTextFile('family-members-template.csv', 'text/csv', MEMBER_TEMPLATE_CSV)
        }, '📄 Download template CSV')),
      state.members.length === 0
        ? emptyState('👥', 'No Members Yet', 'Tap "+ Add Member" or "Import CSV" to get started!')
        : [search, memberList()]);
  }

  // ------------------------------------------------------------------------ tab: more

  function renderMoreTab() {
    const tile = (icon, title, sub, fn) => h('button', { class: 'tile', onClick: fn },
      h('span', { class: 'tile-icon' }, icon),
      h('span', { class: 'tile-text' }, h('strong', null, title), h('small', null, sub)),
      h('span', { class: 'tile-caret' }, '›'));
    return h('div', null,
      pageHead('More'),
      h('div', { class: 'tiles' },
        tile('👪', 'Manage Sub-Groups', `${state.subgroups.length} sub-groups`, () => goTab('subgroups')),
        tile('📅', 'Previous Year', `${state.previousYear.length} pairings excluded`, () => goTab('previousyear'))),
      h('h3', { class: 'section-title' }, 'Assignments'),
      h('div', { class: 'tiles' },
        tile('📄', 'Save Assignments CSV', `${state.assignments.length} assignment(s), with children's ages`, exportAllAssignmentsCsv),
        tile('💾', 'Save Members CSV', 'Members + children\'s ages. Import it next year', exportMembersCsv),
        tile('🔄', 'Clear All Assignments', 'Start afresh. You can save a copy first.', startAfresh)),
      h('h3', { class: 'section-title' }, 'Backup'),
      h('div', { class: 'tiles' },
        tile('📥', 'Export Data', 'Save a full JSON backup to Downloads', exportFullBackup),
        tile('📤', 'Import Data', 'Restore from a full JSON backup', importFullBackup)),
      h('p', { class: 'muted center small' }, `Files are saved to ${Native.saveLocationHint}.`));
  }

  // ------------------------------------------------------------------------ tab: sub-groups

  function subgroupForm(existing) {
    let sheet;
    const name = h('input', { type: 'text', value: existing ? existing.name : '', placeholder: 'e.g., Smith Family, Johnson Siblings', autocapitalize: 'words' });
    const save = () => {
      const v = tidyName(name.value);
      if (!v) { uiAlert('Please enter a sub-group name'); return; }
      const clash = state.subgroups.find(sg => familyKey(sg.name) === familyKey(v) && (!existing || sg.id !== existing.id));
      if (clash) {
        uiAlert(`A sub-group called "${clash.name}" already exists. Family names are matched regardless of capital letters and spaces, so please use that one or choose a different name.`, { icon: '👪' });
        return;
      }
      if (existing) setSubgroups(state.subgroups.map(sg => sg.id === existing.id ? Object.assign({}, sg, { name: v }) : sg));
      else setSubgroups([...state.subgroups, { id: uid(), name: v }]);
      sheet.close();
      render();
    };
    sheet = openSheet(existing ? 'Edit Sub-Group' : 'Add New Sub-Group', h('div', { class: 'form' },
      h('label', { class: 'field' }, h('span', null, 'Sub-Group Name *'), name),
      h('div', { class: 'form-actions' },
        h('button', { class: 'btn btn-ghost', onClick: () => sheet.close() }, 'Cancel'),
        h('button', { class: 'btn btn-primary', onClick: save }, existing ? 'Update Sub-Group' : 'Add Sub-Group'))));
    setTimeout(() => name.focus(), 250);
  }

  function renderSubgroupsTab() {
    const del = async sg => {
      const count = state.members.filter(m => m.subgroupId === sg.id).length;
      if (count > 0) {
        uiAlert(`Cannot delete this sub-group because it has ${count} member(s). Please reassign or remove these members first.`, { icon: '🚫' });
        return;
      }
      if (await uiConfirm(`Are you sure you want to delete "${sg.name}"?`, { title: 'Delete sub-group', okText: 'Delete', danger: true })) {
        setSubgroups(state.subgroups.filter(x => x.id !== sg.id));
        render();
      }
    };
    return h('div', null,
      pageHead(`👪 Sub-Groups (${state.subgroups.length})`, [
        h('button', { class: 'btn btn-primary btn-sm', onClick: () => subgroupForm(null) }, '+ Add Sub-Group')
      ], 'more'),
      state.subgroups.length === 0
        ? emptyState('👪', 'No Sub-Groups Yet', 'Create sub-groups to organize closely related family members!')
        : h('div', { class: 'list' }, state.subgroups.map(sg => {
          const gm = state.members.filter(m => m.subgroupId === sg.id);
          const adults = gm.filter(m => m.mainGroup === 'adult').length;
          return h('details', { class: 'group-card' },
            h('summary', null,
              h('div', { class: 'row-main' },
                h('div', { class: 'row-title' }, sg.name),
                h('div', { class: 'row-sub' }, `${gm.length} member(s) · ${adults} adults · ${gm.length - adults} children`)),
              h('span', { class: 'chev' }, '▾')),
            h('div', { class: 'group-body' },
              gm.length ? h('div', { class: 'name-chips' }, gm.map(m => h('span', { class: 'name-chip' }, fullName(m), badge(m.mainGroup))))
                : h('p', { class: 'muted' }, 'No members yet.'),
              h('div', { class: 'btn-row' },
                h('button', { class: 'btn btn-ghost btn-sm', onClick: () => subgroupForm(sg) }, '✏️ Edit'),
                h('button', { class: 'btn btn-danger-soft btn-sm', onClick: () => del(sg) }, '🗑️ Delete'))));
        })));
  }

  // ------------------------------------------------------------------------ tab: assignments

  function renderAssignmentsTab() {
    const total = state.members.length;
    const done = state.assignments.length;
    const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;

    const notAssigned = state.members.filter(m => !isGiver(m.id));

    const groups = state.subgroups
      .map(sg => ({ sg, list: assignmentsForSubgroup(sg.id) }))
      .filter(g => g.list.length > 0);

    return h('div', null,
      pageHead(`🎁 All Assignments (${done})`),
      h('div', { class: 'action-bar' },
        h('button', { class: 'btn btn-green', disabled: !done, onClick: exportAllAssignmentsCsv }, '📄 Save Assignments CSV'),
        h('button', { class: 'btn btn-danger-soft', disabled: !done, onClick: startAfresh }, '🔄 Clear All')),
      h('div', { class: 'progress-card' },
        h('div', { class: 'progress-top' }, h('strong', null, `${done} of ${total} assigned`), h('span', null, `${pct}%`)),
        h('div', { class: 'progress' }, h('div', { class: 'progress-bar', style: { width: pct + '%' } }))),
      notAssigned.length > 0 && done > 0 && h('details', { class: 'group-card pending-card' },
        h('summary', null,
          h('div', { class: 'row-main' },
            h('div', { class: 'row-title' }, `⏳ Not yet assigned (${notAssigned.length})`),
            h('div', { class: 'row-sub' }, 'Members who haven\'t spun yet')),
          h('span', { class: 'chev' }, '▾')),
        h('div', { class: 'group-body' },
          h('div', { class: 'name-chips' }, notAssigned.map(m =>
            h('span', { class: 'name-chip' }, fullName(m), h('small', null, ` · ${subgroupName(m.subgroupId)}`), badge(m.mainGroup)))))),
      done === 0
        ? emptyState('🎁', 'No Assignments Yet', 'Go to the Spin tab to start assigning Secret Santas!',
          h('button', { class: 'btn btn-primary', onClick: () => goTab('spin') }, '🎡 Go to Spin'))
        : h('div', { class: 'list' }, groups.map(({ sg, list }) => h('div', { class: 'card group-assign' },
          h('div', { class: 'group-assign-head' },
            h('h3', null, sg.name),
            h('span', { class: 'count-pill' }, list.length)),
          h('div', { class: 'pairs' }, list.map(a => h('div', { class: 'pair' },
            h('span', { class: 'pair-giver' }, fullName(findMember(a.giverId))),
            h('span', { class: 'pair-arrow' }, '→'),
            h('span', { class: 'pair-receiver' }, fullName(findMember(a.receiverId)))))),
          h('div', { class: 'btn-row' },
            h('button', {
              class: 'btn btn-ghost btn-sm',
              onClick: () => copyWithShare(copyListText(sg.name, list, state.members), `${sg.name} - Secret Santa`)
            }, '📋 Copy List'),
            h('button', {
              class: 'btn btn-ghost btn-sm',
              onClick: () => saveTextFile(`secret-santa-${slug(sg.name)}-${today()}.csv`, 'text/csv', assignmentsCsv(list, state.members))
            }, '📥 Export CSV'))))),
      null);
  }

  // ------------------------------------------------------------------------ tab: previous year

  function renderPreviousYearTab() {
    const list = state.previousYear;
    const clear = async () => {
      if (await uiConfirm('Are you sure you want to clear all previous year assignments?\n\nThis cannot be undone.', { title: 'Clear previous year', okText: 'Clear', danger: true })) {
        setPreviousYear([]);
        render();
        toast('Previous year assignments cleared!');
      }
    };
    return h('div', null,
      pageHead('📅 Previous Year', null, 'more'),
      h('p', { class: 'muted' }, 'Upload last year\'s assignment CSV to avoid repeating the same gift exchanges this year. The app automatically excludes previous year pairings when spinning the wheel.'),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn btn-green', onClick: importPreviousYearCsv }, '📤 Upload Previous Year CSV'),
        list.length > 0 && h('button', { class: 'btn btn-danger-soft', onClick: clear }, '🗑️ Clear')),
      h('div', { class: 'stats stats-compact', style: { gridTemplateColumns: '1fr' } }, stat(list.length, 'Previous Year Assignments Loaded')),
      list.length === 0
        ? emptyState('📅', 'No Previous Year Data', 'Upload a CSV file from last year\'s assignments to get started.',
          h('div', { class: 'code-sample' },
            h('strong', null, 'Expected CSV Format:'),
            h('pre', null, 'Name,MainGroup,SubGroup,AssignedTo\n"John Smith",adult,"Smith Family","Mary Johnson"\n"Peter Brown",adult,"Brown Family","Sarah Davis"'),
            h('small', null, 'This matches the format exported from the Results tab.')))
        : h('div', { class: 'card' },
          h('h3', null, `Loaded Assignments (${list.length})`),
          h('div', { class: 'pairs' }, list.map(p => h('div', { class: 'pair' },
            h('span', { class: 'pair-giver' }, p.giverName),
            h('span', { class: 'pair-arrow' }, '→'),
            h('span', { class: 'pair-receiver' }, p.receiverName))))));
  }

  // ======================================================================== global behaviour

  // Close the spin combo box when tapping outside it.
  document.addEventListener('pointerdown', e => {
    const combo = document.querySelector('.combo');
    if (combo && combo.__close && !e.target.closest('.combo')) combo.__close();
  });

  // Size the app to the part of the screen that is actually visible. Mobile browsers
  // (Chrome/Safari on iPad and phones) report a taller height than you can see while their
  // toolbars or the keyboard are showing, which pushed the selector below the visible area.
  // visualViewport is the visible area; --app-h is used by .shell in the CSS.
  function syncViewport() {
    const vv = window.visualViewport;
    if (vv && vv.scale > 1.01) return; // user is pinch-zoomed: leave the layout alone
    const h = Math.round(vv ? vv.height : window.innerHeight);
    const top = Math.round(vv ? vv.offsetTop : 0);
    const root = document.documentElement.style;
    root.setProperty('--app-h', h + 'px');
    root.setProperty('--app-top', top + 'px'); // follows Safari when it shifts the page for the keyboard
  }
  function refitWheel() {
    const wrap = document.querySelector('.wheel-wrap');
    if (wrap && wrap.__fit && !state.spin.spinning) wrap.__fit();
  }
  syncViewport();

  // Rotation / toolbar / keyboard changes.
  let resizeTimer = null;
  const onViewportChange = () => {
    syncViewport();
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      syncViewport();
      const active = document.activeElement;
      const typing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
      if (state.tab !== 'spin' || state.spin.spinning) return;
      // While typing (keyboard open) only resize the wheel, so the text box keeps focus and
      // moves up above the keyboard. Otherwise redraw the Spin screen for the new size.
      if (typing) refitWheel(); else render();
    }, 150);
  };
  window.addEventListener('resize', onViewportChange);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', onViewportChange);
    window.visualViewport.addEventListener('scroll', syncViewport);
  }
  window.addEventListener('orientationchange', () => setTimeout(onViewportChange, 300));

  /** Called by the Android back button. Returns true when the app handled it. */
  function handleBack() {
    if (state.spin.spinning) return true;
    const top = overlayStack[overlayStack.length - 1];
    if (top) {
      if (top.dismissable) top.close();
      return true;
    }
    const combo = document.querySelector('.combo');
    const list = combo && combo.querySelector('.combo-list');
    if (list && !list.hidden) { combo.__close(); return true; }
    {
      if (['subgroups', 'previousyear'].includes(state.tab)) { goTab('more'); return true; }
      if (state.tab !== 'spin') { goTab('spin'); return true; }
    }
    return false;
  }

  window.App = { handleBack };

  loadData();
  render();
  revealPendingSpin();

  // Web / iPad version only: work offline, and ask the browser not to clear our data.
  if (!Native.isAndroid && /^https?:$/.test(location.protocol)) {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(e => console.warn('Offline support unavailable', e));
    }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }
})();
