import { addEntry, defaults, groupUrl, hostPermission, inactiveDue, inGroup, matchesPattern, matchesRule, pageUrl, timeUnits, trackInactivity, validateRule, type CloseType, type InactiveRule, type RecordEntry, type Rule, type Settings } from './core';

type Observation = { url: string; ruleIds: string[]; armedRuleIds: string[]; documentId: string };
type Pending = { url: string; ruleId: string; sourceId: number; base: string };
type Session = {
  inactiveSince?: Record<number, number>;
  edited?: Record<number, boolean>;
  observations: Record<string, Observation>; pending: Record<string, Pending>; picking: Record<string, boolean>; picked?: { tabId: number; url: string; selector: string; text: string } };
const emptySession = (edited?: Session['edited']): Session => ({ observations: {}, pending: {}, picking: {}, edited });
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(console.error);
  return next;
}
// Call only from serial() work, so entries never overwrite each other.
async function record(entry: RecordEntry) {
  try {
    const old = ((await chrome.storage.local.get('closeRecord')).closeRecord ?? []) as RecordEntry[];
    const next = addEntry(old, entry);
    if (next !== old) await chrome.storage.local.set({ closeRecord: next });
  } catch (error) { console.error('Could not update the close record', error); }
}
async function closeTab({ id, incognito }: chrome.tabs.Tab, type: CloseType, ruleId?: string): Promise<boolean> {
  const entry = { time: Date.now(), type, ...ruleId && { ruleId } };
  try { await chrome.tabs.remove(id!); }
  catch (error) {
    // The tab may already have closed by itself; that is not a failure.
    if (!incognito && await getTab(id!)) {
      console.warn('Could not close tab', type, ruleId, error);
      await record({ ...entry, failed: true });
    }
    return false;
  }
  // Private browsing must leave no trace in stored data.
  if (!incognito) await record(entry);
  return true;
}
async function settings(): Promise<Settings> {
  const value = (await chrome.storage.local.get('settings')).settings as Settings | undefined;
  if (!value) return defaults;
  try { return { enabled: value.enabled === true, closeDuplicates: value.closeDuplicates !== false, rules: value.rules.map(validateRule) }; }
  catch (error) {
    console.warn('Invalid settings; all rules are off', error);
    await record({ time: Date.now(), type: 'invalidSettings' });
    return { enabled: false, closeDuplicates: false, rules: [] };
  }
}
async function session(): Promise<Session> {
  return (await chrome.storage.session.get('state')).state as Session || emptySession();
}
async function save(state: Session) { await chrome.storage.session.set({ state }); }
async function getTab(id: number) { try { return await chrome.tabs.get(id); } catch { return undefined; } }
async function allowed(rule: Rule) { return chrome.permissions.contains({ origins: [hostPermission(rule.pattern)] }); }
// Sweeps, tab events and rule tests share a serial queue. Don't let a stalled
// renderer block other tabs; sweeps can retry the skipped page next time.
async function waitForPage<T>(response: Promise<T>, onTimeout: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>(resolve => { timer = setTimeout(() => resolve(onTimeout), 1500); });
  try { return await Promise.race([response, timeout]); }
  finally { clearTimeout(timer); }
}
async function inject(tabId: number) {
  const injection = chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  if (!await waitForPage(injection, undefined)) throw new Error('The page did not respond. Try again.');
}
async function inspect(tabId: number, rule: Rule, url: string, documentId?: string, preview = false) {
  try {
    const response = chrome.tabs.sendMessage(tabId, { type: 'inspect', rule, expectedUrl: url, preview },
      documentId ? { documentId } : { frameId: 0 }) as Promise<{ url: string; dirty: boolean; matches: boolean; count: number; error?: string }>;
    return await waitForPage(response, undefined);
  } catch { return undefined; }
}

async function syncScripts() {
  const config = await settings();
  const origins: string[] = [];
  for (const rule of config.rules) if (config.enabled && rule.enabled && rule.type === 'close' && await allowed(rule)) origins.push(hostPermission(rule.pattern));
  await chrome.scripting.unregisterContentScripts();
  if (origins.length) {
    await chrome.scripting.registerContentScripts([{ id: 'tabdone-watch', matches: [...new Set(origins)], js: ['content.js'], runAt: 'document_idle', allFrames: false, persistAcrossSessions: true }]);
    for (const tab of await chrome.tabs.query({})) {
      if (tab.id && tab.url && config.rules.some(r => r.type === 'close' && origins.includes(hostPermission(r.pattern)) && new URL(r.pattern.replace(/\*/g, '')).origin === new URL(tab.url!).origin)) {
        try { await inject(tab.id); } catch { /* Restricted or discarded page: leave open. */ }
      }
    }
  }
}

async function arm(state: Session, config: Settings) {
  const tabs = await chrome.tabs.query({});
  for (const [key, observation] of Object.entries(state.observations)) {
    const sourceId = Number(key);
    const source = tabs.find(t => t.id === sourceId);
    if (!source || source.url !== observation.url || source.pendingUrl || source.status === 'loading') {
      delete state.observations[key];
      continue;
    }
    // Selected tabs in every window stay open, even while the browser is unfocused.
    if (source.active || state.picking[key]) continue;
    for (const ruleId of observation.ruleIds) {
      if (observation.armedRuleIds.includes(ruleId)) continue;
      const rule = config.rules.find(r => r.id === ruleId && r.enabled && r.type === 'close');
      if (!rule || !matchesPattern(rule.pattern, source.url!) || !await allowed(rule)) continue;
      const proof = await inspect(sourceId, rule, observation.url, observation.documentId);
      if (!proof || proof.error || proof.url !== observation.url || !proof.matches || proof.dirty) continue;
      const base = groupUrl(source.url!, rule.baseDepth);
      if (!base) continue;
      for (const tab of tabs) {
        if (!tab.id || !tab.url || tab.pinned || tab.pendingUrl || tab.status === 'loading' || state.picking[tab.id]) continue;
        if (rule.closeRelated ? inGroup(tab.url, base) : tab.id === sourceId) {
          state.pending[tab.id] = { url: tab.url, ruleId, sourceId, base };
        }
      }
      observation.armedRuleIds.push(ruleId);
    }
  }
}
// windows.getAll sees only this profile's windows (and incognito ones only with access).
async function unfocused() {
  const windows = await chrome.windows.getAll({ windowTypes: ['normal', 'popup', 'panel', 'app', 'devtools'] });
  return !windows.some(w => w.focused);
}
async function closePending(state: Session, config: Settings) {
  for (const [key, pending] of Object.entries(state.pending)) {
    const id = Number(key);
    const rule = config.rules.find(r => r.id === pending.ruleId && r.enabled && r.type === 'close');
    let tab = await getTab(id);
    if (!rule || !tab || tab.url !== pending.url || tab.pendingUrl || tab.status === 'loading' || !inGroup(tab.url, pending.base) || !await allowed(rule)) {
      delete state.pending[key];
      continue;
    }
    if (tab.active || tab.pinned || state.picking[key]) continue;
    // An unresponsive/discarded page or unknown edit state must never be closed.
    const result = await inspect(id, rule, pending.url);
    if (!result || result.error || result.url !== pending.url || result.dirty) continue;
    tab = await getTab(id);
    const latest = await settings();
    if (!latest.enabled || !latest.rules.some(r => JSON.stringify(r) === JSON.stringify(rule)) || !await allowed(rule)) continue;
    if (!tab || tab.active || tab.pinned || tab.pendingUrl || tab.status === 'loading' || tab.url !== pending.url) continue;
    // Stop if you return to the browser mid-sweep; the next sweep resumes.
    if (!await unfocused()) return;
    if (await closeTab(tab, 'finished', rule.id)) { delete state.pending[key]; delete state.observations[key]; }
  }
}
// Edits are detectable only where TabDone's page script already runs.
async function edited(tabId: number, url: string) {
  try {
    const response = chrome.tabs.sendMessage(tabId, { type: 'inspect', expectedUrl: url }, { frameId: 0 });
    return (await waitForPage(response, { dirty: true }))?.dirty === true;
  } catch { return false; }
}
// Among tabs showing exactly the same URL, keep a selected/pinned/picking copy,
// otherwise the most recently used one; close the rest unless edited.
async function closeDuplicates(state: Session, config: Settings) {
  if (!config.closeDuplicates) return;
  const keep = config.rules.filter(r => r.enabled && r.type === 'keepDuplicates');
  const groups = new Map<string, chrome.tabs.Tab[]>();
  for (const tab of await chrome.tabs.query({})) {
    if (!tab.id || !tab.url || tab.pendingUrl) continue;
    try { pageUrl(tab.url); } catch { continue; }
    if (keep.some(r => matchesPattern(r.pattern, tab.url!))) continue;
    const key = `${tab.incognito}|${tab.url}`;
    groups.set(key, [...groups.get(key) ?? [], tab]);
  }
  const held = (t: chrome.tabs.Tab) => t.active || t.pinned || Boolean(state.picking[t.id!]);
  for (const tabs of groups.values()) {
    if (tabs.length < 2) continue;
    tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0) || b.id! - a.id!);
    const keeper = tabs.find(held) ?? tabs[0];
    for (const tab of tabs) {
      if (tab === keeper || held(tab) || await edited(tab.id!, tab.url!)) continue;
      const latest = await getTab(tab.id!), kept = await getTab(keeper.id!), now = await settings();
      if (!now.enabled || !now.closeDuplicates || !latest || latest.url !== tab.url || latest.pendingUrl || held(latest) ||
        !kept || kept.url !== tab.url || kept.pendingUrl) continue;
      if (!await unfocused()) return;
      await closeTab(latest, 'duplicate');
    }
  }
}
function inactiveRules(config: Settings) {
  return config.rules.filter((r): r is InactiveRule => r.type === 'inactive' && r.enabled);
}

async function closeInactive(state: Session, config: Settings) {
  const rules = inactiveRules(config);
  if (!rules.length) return;
  const tabs = await chrome.tabs.query({});
  const since = state.inactiveSince ??= {};
  trackInactivity(since, tabs, Date.now());
  function eligible(tab: chrome.tabs.Tab, id: number, url: string) {
    const stable = tab.status === 'complete' || (tab.discarded && tab.status === 'unloaded');
    return stable && !tab.active && !tab.pinned && !state.picking[id] && !state.edited?.[id] &&
      tab.url === url && !tab.pendingUrl && (tab.lastAccessed ?? 0) <= since[id];
  }
  for (const tab of tabs) {
    const { id, url } = tab;
    if (!id || !url || !eligible(tab, id, url)) continue;
    const due = (rule: InactiveRule) => inactiveDue(rule, url, since[id], Date.now());
    if (!rules.some(due) || await edited(id, url)) continue;
    const latest = await settings();
    // If several rules are due, the shortest one closes the tab.
    const [rule] = inactiveRules(latest).filter(due).sort((a, b) => a.amount * timeUnits[a.unit] - b.amount * timeUnits[b.unit]);
    if (!latest.enabled || !rule) continue;
    const current = await getTab(id);
    if (!current || !eligible(current, id, url)) continue;
    if (!await unfocused()) return;
    await closeTab(current, 'inactive', rule.id);
  }
}

async function badges(state: Session, config: Settings, tabs: chrome.tabs.Tab[]) {
  for (const tab of tabs) {
    if (!tab.id) continue;
    let text = '', color = '#64748b', title = 'TabDone — no matching rule';
    if (!config.enabled) { text = 'Ⅱ'; title = 'TabDone — paused'; }
    else if (tab.url) {
      const rule = config.rules.find(r => r.enabled && r.type === 'close' && matchesPattern(r.pattern, tab.url!));
      if (!rule && config.rules.some(r => r.enabled && r.type === 'inactive' && matchesRule(r, tab.url!))) title = 'TabDone — closes after inactivity';
      else if (!rule && config.rules.some(r => r.enabled && r.type === 'keepDuplicates' && matchesPattern(r.pattern, tab.url!))) title = 'TabDone — duplicates of this page stay open';
      if (rule && await allowed(rule)) {
        const base = groupUrl(tab.url, rule.baseDepth);
        if (base) {
          const count = rule.closeRelated ? tabs.filter(t => t.url && inGroup(t.url, base)).length : 1;
          const ready = Boolean(state.pending[tab.id]) || Object.entries(state.observations).some(([id, o]) => o.ruleIds.includes(rule.id) && (rule.closeRelated ? groupUrl(o.url, rule.baseDepth) === base : Number(id) === tab.id));
          text = String(count); color = ready ? '#8957e5' : '#64748b';
          title = `TabDone — ${count} matching tab${count === 1 ? '' : 's'} · ${ready ? 'done' : 'watching'} · pinned tabs stay open`;
        }
      }
    }
    try {
      await chrome.action.setBadgeText({ tabId: tab.id, text });
      await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color });
      await chrome.action.setTitle({ tabId: tab.id, title });
    } catch { /* Tab closed during update. */ }
  }
}
// Updates badges and drops state while paused; never closes tabs.
async function refresh() {
  const config = await settings();
  const state = await session();
  if (!config.enabled) { state.observations = {}; state.pending = {}; await save(state); }
  const tabs = await chrome.tabs.query({});
  if (config.enabled && inactiveRules(config).length) {
    const start = !state.inactiveSince;
    if (trackInactivity(state.inactiveSince ??= {}, tabs, Date.now()) || start) await save(state);
  }
  await badges(state, config, tabs);
}
// All closing happens here, only while no browser window has focus.
async function sweep() {
  const config = await settings();
  const state = await session();
  if (config.enabled) { await arm(state, config); await closePending(state, config); await closeDuplicates(state, config); await closeInactive(state, config); }
  else { state.observations = {}; state.pending = {}; }
  await save(state);
  await badges(state, config, await chrome.tabs.query({}));
}
// Some Linux window managers briefly report no focus between two browser windows,
// so focus loss must last 500 ms without any reported focus gain, whichever trigger noticed it.
let focusGains = 0;
async function sweepIfUnfocused() {
  const gains = focusGains;
  if (!await unfocused()) return;
  await new Promise(resolve => setTimeout(resolve, 500));
  if (gains === focusGains && await unfocused()) await sweep();
}
function trustedUI(sender: chrome.runtime.MessageSender) {
  return sender.id === chrome.runtime.id && sender.url?.startsWith(chrome.runtime.getURL(''));
}
async function message(msg: any, sender: chrome.runtime.MessageSender) {
  const state = await session();
  if (!trustedUI(sender) && sender.tab?.id && sender.frameId === 0 && sender.id === chrome.runtime.id) {
    const id = sender.tab.id;
    const tab = await getTab(id);
    if (!tab || tab.url !== msg.url) return { ok: false };
    // The current document remains live during a pending navigation (e.g. a
    // 204 response never replaces it). Only retain its edits, not completions.
    // The loading event at navigation commit clears the previous document's flag.
    const dirtyReport = msg.type === 'observe' && msg.dirty === true;
    if (dirtyReport) (state.edited ??= {})[id] = true;
    if (tab.pendingUrl || tab.status === 'loading') {
      if (dirtyReport) await save(state);
      return { ok: false };
    }
    if (msg.type === 'observe') {
      const config = await settings();
      const ids: string[] = [];
      if (config.enabled && !msg.dirty && !state.picking[id] && Array.isArray(msg.readyRuleIds)) {
        for (const rule of config.rules) if (rule.enabled && rule.type === 'close' && msg.readyRuleIds.includes(rule.id) && matchesPattern(rule.pattern, msg.url) && await allowed(rule)) ids.push(rule.id);
      }
      const previous = state.observations[id];
      if (ids.length && sender.documentId) {
        const armedRuleIds = previous?.url === msg.url && previous.documentId === sender.documentId
          ? previous.armedRuleIds.filter(ruleId => ids.includes(ruleId)) : [];
        state.observations[id] = { url: msg.url, ruleIds: ids, armedRuleIds, documentId: sender.documentId };
      } else delete state.observations[id];
      for (const [key, p] of Object.entries(state.pending)) if (p.sourceId === id && !ids.includes(p.ruleId)) delete state.pending[key];
      await save(state); await refresh();
      return { ok: true };
    }
    if (msg.type === 'picked' && state.picking[id] && typeof msg.selector === 'string' && typeof msg.text === 'string' && msg.selector.length <= 2000 && msg.text.length <= 2000) {
      state.picked = { tabId: id, url: msg.url, selector: msg.selector, text: msg.text };
      // Keep this tab protected until the editor saves/cancels the pick.
      await save(state);
      const editorUrl = chrome.runtime.getURL(`options.html?tab=${id}`);
      const editors = await chrome.tabs.query({ url: chrome.runtime.getURL('options.html') + '*' });
      const editor = editors.find(t => t.url === editorUrl);
      if (editor?.id) await chrome.tabs.update(editor.id, { active: true });
      else await chrome.tabs.create({ url: editorUrl });
      return { ok: true };
    }
    if (msg.type === 'pickCancelled') { delete state.picking[id]; await save(state); return { ok: true }; }
    return { ok: false };
  }
  if (!trustedUI(sender)) throw new Error('Extension page required.');
  if (msg.type === 'status') {
    const tab = msg.tabId ? await getTab(msg.tabId) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    return { config: await settings(), state, tab, tabs: await chrome.tabs.query({}) };
  }
  if (msg.type === 'saveSettings') {
    // Only setCloseDuplicates changes that preference; UI snapshots here can be stale.
    const config: Settings = { enabled: msg.config.enabled === true, closeDuplicates: (await settings()).closeDuplicates, rules: msg.config.rules.map(validateRule) };
    if (config.rules.length > 100 || new Set(config.rules.map(r => r.id)).size !== config.rules.length) throw new Error('Use at most 100 rules with unique IDs.');
    for (const rule of config.rules) if (config.enabled && rule.enabled && rule.type === 'close' && !await allowed(rule)) throw new Error('Grant site access before enabling this rule.');
    await chrome.storage.local.set({ settings: config });
    for (const id of Object.keys(state.picking)) {
      try { await chrome.tabs.sendMessage(Number(id), { type: 'endPick' }, { frameId: 0 }); } catch { /* Closed tab. */ }
    }
    await save(emptySession(state.edited)); await syncScripts(); await refresh();
    return { ok: true };
  }
  if (msg.type === 'clearRecord') { await chrome.storage.local.remove('closeRecord'); return { ok: true }; }
  if (msg.type === 'setCloseDuplicates') {
    // Change only this preference; rule state and site-access checks stay untouched.
    const stored = (await chrome.storage.local.get('settings')).settings ?? defaults;
    await chrome.storage.local.set({ settings: { ...stored, closeDuplicates: msg.value === true } });
    return { ok: true };
  }
  if (msg.type === 'pick' || msg.type === 'test') {
    const tab = await getTab(msg.tabId);
    if (!tab?.id || !tab.url) throw new Error('Open a normal website tab first.');
    if (msg.type === 'test') {
      const rule = validateRule(msg.rule);
      if (!matchesPattern(rule.pattern, tab.url)) throw new Error('This page does not match the URL pattern.');
      await inject(tab.id);
      const result = await inspect(tab.id, rule, tab.url, undefined, true);
      if (!result) throw new Error('Reload the page and try again.');
      return result;
    }
    state.picking[tab.id] = true; delete state.observations[tab.id]; delete state.pending[tab.id]; delete state.picked;
    await save(state);
    try {
      await inject(tab.id);
      await chrome.tabs.sendMessage(tab.id, { type: 'pick' }, { frameId: 0 });
      await chrome.windows.update(tab.windowId, { focused: true });
      await chrome.tabs.update(tab.id, { active: true });
    } catch (error) { delete state.picking[tab.id]; await save(state); throw error; }
    return { ok: true };
  }
  if (msg.type === 'endPick') {
    delete state.picking[msg.tabId]; delete state.picked;
    try { await chrome.tabs.sendMessage(msg.tabId, { type: 'endPick' }, { frameId: 0 }); } catch { /* Closed tab. */ }
    await save(state); return { ok: true };
  }
  throw new Error('Unknown request.');
}
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  serial(() => message(msg, sender)).then(respond, error => respond({ error: String(error.message || error) }));
  return true;
});
chrome.runtime.onInstalled.addListener(() => { void serial(async () => { await syncScripts(); await refresh(); }); });
chrome.runtime.onStartup.addListener(() => { void serial(async () => { await save(emptySession()); await syncScripts(); await refresh(); }); });
// Chromium on Linux/X11 never reports focus moving to another app, so also poll.
const sweepAlarm = 'sweep';
void chrome.alarms.get(sweepAlarm).then(alarm => { if (!alarm) void chrome.alarms.create(sweepAlarm, { periodInMinutes: 0.5 }); });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === sweepAlarm) void serial(sweepIfUnfocused); });
chrome.windows.onFocusChanged.addListener(id => {
  if (id === chrome.windows.WINDOW_ID_NONE) void serial(sweepIfUnfocused);
  else focusGains++;
});
chrome.tabs.onCreated.addListener(() => { void serial(refresh); });
chrome.tabs.onActivated.addListener(({ windowId }) => {
  void serial(async () => {
    const state = await session();
    if (!state.inactiveSince) return;
    const tabs = await chrome.tabs.query({ windowId });
    if (trackInactivity(state.inactiveSince, tabs, Date.now())) await save(state);
  });
});
chrome.tabs.onUpdated.addListener((id, change) => {
  void serial(async () => {
    if (change.url || change.status === 'loading') {
      const state = await session(); delete state.observations[id]; delete state.pending[id]; delete state.picking[id];
      if (change.status === 'loading') delete state.edited?.[id];
      for (const [key, p] of Object.entries(state.pending)) if (p.sourceId === id) delete state.pending[key];
      await save(state);
    }
    if (change.status === 'complete') {
      // document_idle can run before slow subresources finish. Reannounce after
      // the loading guard lifts, even if the DOM's completion state is unchanged.
      const config = await settings();
      const tab = await getTab(id);
      if (config.enabled && tab?.url) {
        for (const rule of config.rules) {
          if (rule.enabled && rule.type === 'close' && matchesPattern(rule.pattern, tab.url) && await allowed(rule)) {
            try { await inject(id); } catch { /* Restricted/discarded page: leave open. */ }
            break;
          }
        }
      }
    }
    if (change.status === 'complete' || change.url || change.pinned !== undefined) await refresh();
  });
});
// Memory Saver may replace the tab ID without selecting or reloading the page.
chrome.tabs.onReplaced.addListener((added, removed) => {
  void serial(async () => {
    const state = await session();
    const tab = await getTab(added);
    if (tab?.discarded) {
      if (state.inactiveSince?.[removed] !== undefined) state.inactiveSince[added] = state.inactiveSince[removed];
      if (state.edited?.[removed]) state.edited[added] = true;
      if (state.picking[removed]) state.picking[added] = true;
    }
    forgetTab(state, removed);
    await save(state); await refresh();
  });
});
function forgetTab(state: Session, id: number) {
  delete state.inactiveSince?.[id]; delete state.edited?.[id];
  delete state.observations[id]; delete state.pending[id]; delete state.picking[id];
}
chrome.tabs.onRemoved.addListener(id => {
  void serial(async () => { const state = await session(); forgetTab(state, id); await save(state); await refresh(); });
});
chrome.permissions.onRemoved.addListener(() => {
  void serial(async () => { await save(emptySession((await session()).edited)); await syncScripts(); await refresh(); });
});
