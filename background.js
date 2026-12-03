// X 关注助手 - background service worker
// REST v1.1 接口（稳定）+ 429 退避 + 断点恢复 + 编程注入 + 批量队列
// ⚠️ 所有 X API 请求都经由 content script 同源 fetch（API_FETCH 消息路由），
//    不在 background 直接 fetch——service worker 无法带页面 cookie 会话，
//    手动设置 Cookie 头会被浏览器拒绝（forbidden header）。

const BEARER = 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs=1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
const KEEPALIVE_ALARM = 'x-helper-keepalive';

const t = (k, subs) => chrome.i18n.getMessage(k, subs) || k;

let authTokens = null;   // { csrf, userId, cookie }
let authTabId = null;    // 提供令牌/API 代理的 x.com 标签页
let running = false;
let autoreplyRunning = false;   // 自动回复运行中
let autoreplyStop = false;      // 请求停止

// ─── 存储 ────────────────────────────────────────────────────────────
function getStored(key, fb = null) {
  return new Promise(r => chrome.storage.local.get(key, o => r(o[key] !== undefined ? o[key] : fb)));
}
function setStored(key, val) {
  return new Promise(r => chrome.storage.local.set({ [key]: val }, r));
}

// ─── 工具 ────────────────────────────────────────────────────────────
function randomDelay(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function broadcast(msg) { chrome.runtime.sendMessage(msg).catch(() => {}); }
function todayStr() { return new Date().toISOString().slice(0, 10); }
function makeTxId() {
  // x-client-transaction-id：X 只校验存在+格式（实测随机 base64url 串即 200）
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function ensureAuth() {
  if (!authTokens) authTokens = await getStored('authTokens', null);
  if (!authTokens || !authTokens.csrf) throw new Error(t('notConnected'));
  return authTokens;
}

// 找到可用的 x.com 标签页（优先上次的；找不到就编程注入 content.js 再试）
async function findContentTab() {
  if (authTabId) {
    try {
      const tab = await chrome.tabs.get(authTabId);
      if (tab && tab.url && (tab.url.includes('x.com') || tab.url.includes('twitter.com'))) return authTabId;
    } catch (e) {}
    authTabId = null;
  }
  const tabs = await chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] });
  for (const tab of tabs) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'REQUEST_TOKENS' });
      authTabId = tab.id;
      return authTabId;
    } catch (e) {
      // 页面在扩展加载前已打开 → 编程注入后重试
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
        await chrome.tabs.sendMessage(tab.id, { type: 'REQUEST_TOKENS' });
        authTabId = tab.id;
        return authTabId;
      } catch (e2) { /* 该标签不可用，试下一个 */ }
    }
  }
  return null;
}

// 经由 content script 的同源请求（自动带 cookie 会话）
async function apiViaContent(url, options = {}) {
  const auth = await ensureAuth();
  const tabId = await findContentTab();
  if (!tabId) throw new Error(t('notConnected'));
  const resp = await chrome.tabs.sendMessage(tabId, {
    type: 'API_FETCH',
    url,
    method: options.method || 'GET',
    extraHeaders: options.headers || {},
    body: options.body || undefined,
  });
  if (!resp || !resp.ok) throw new Error(resp?.error || t('contentNoResp'));
  return resp; // { ok, status, data }
}

// 带 429 退避的 API 调用（返回 { status, data }）
let lastRateLimitedAt = 0;  // 最近一次 429 的时间戳（用于翻页自适应降速）
async function apiFetch(url, options = {}, cfg = {}) {
  const maxRetries = cfg.maxRetries ?? 10;
  const baseMin = cfg.baseMin ?? 30000;
  const baseMax = cfg.baseMax ?? 45000;
  let attempt = 0;
  while (true) {
    let res;
    try {
      res = await apiViaContent(url, options);
    } catch (e) {
      if (attempt++ >= maxRetries) throw new Error(t('networkError') + e.message);
      await sleep(randomDelay(2000, 5000) * attempt);
      continue;
    }
    if (res.status === 429) {
      lastRateLimitedAt = Date.now();
      if (attempt++ >= maxRetries) throw new Error(t('rateLimited'));
      const wait = randomDelay(baseMin, baseMax) * attempt;
      broadcast({ type: 'rate_limited', wait });
      await sleep(wait);
      continue;
    }
    return res;
  }
}

// ─── 接口：抓关注列表（friends/list.json 分页）─────────────────────────
async function fetchFollowingPage(userId, cursor) {
  const params = new URLSearchParams({
    user_id: userId, count: '200', skip_status: 'false', include_user_entities: 'true',
  });
  if (cursor && cursor !== '-1') params.set('cursor', cursor);
  const res = await apiFetch(`https://x.com/i/api/1.1/friends/list.json?${params}`);
  if (res.status !== 200) throw new Error(t('followingApiError') + res.status);
  return res.data;
}

async function fetchAllFollowing(userId, onProgress) {
  const all = [];
  const seen = new Set();   // 去重
  let cursor = '-1';
  while (true) {
    const json = await fetchFollowingPage(userId, cursor);
    const users = json.users || [];
    for (const u of users) {
      const uid = u.id_str || u.rest_id || u.id;
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      // X 2026 新版响应：老字段可能没了，兼容 core/relationship_counts/tweet_counts 结构
      const core = u.core || {};
      const rc = u.relationship_counts || core.relationship_counts || {};
      const tc = u.tweet_counts || core.tweet_counts || {};
      all.push({
        id: uid,
        name: u.name || core.name || '',
        screen_name: u.screen_name || core.screen_name || '',
        followers: u.followers_count ?? rc.followers ?? 0,
        statuses: u.statuses_count ?? tc.tweets ?? 0,
        created_at: u.created_at || core.created_at || '',
        description: u.description || (u.profile_bio || {}).description || '',
        // 蓝标(Verified/Premium):兼容新旧字段名
        verified: !!(u.verified ?? u.is_blue_verified ?? u.ext_verified ?? (u.core || {}).verified ?? false),
      });
    }
    onProgress?.(all.length);
    const next = json.next_cursor_str || '0';
    if (next === '0' || users.length === 0) break;
    cursor = next;
    // 自适应翻页间隔:最近 60s 内遇到 429 则放慢(10-15s),正常则 1.5-3s
    const slow = (Date.now() - lastRateLimitedAt) < 60000;
    await sleep(randomDelay(slow ? 10000 : 1500, slow ? 15000 : 3000));
  }
  return all;
}

// ─── 接口：抓粉丝列表（followers/list.json 分页，用于取关追踪）────────
async function fetchFollowersPage(userId, cursor) {
  const params = new URLSearchParams({
    user_id: userId, count: '200', skip_status: 'false', include_user_entities: 'true',
  });
  if (cursor && cursor !== '-1') params.set('cursor', cursor);
  const res = await apiFetch(`https://x.com/i/api/1.1/followers/list.json?${params}`);
  if (res.status !== 200) throw new Error(t('followersApiError') + res.status);
  return res.data;
}

async function fetchAllFollowers(userId, onProgress) {
  const all = [];
  const seen = new Set();
  let cursor = '-1';
  while (true) {
    const json = await fetchFollowersPage(userId, cursor);
    const users = json.users || [];
    for (const u of users) {
      const uid = u.id_str || u.rest_id || u.id;
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      all.push({ id: uid, screen_name: u.screen_name || '', name: u.name || '' });
    }
    onProgress?.(all.length);
    const next = json.next_cursor_str || '0';
    if (next === '0' || users.length === 0) break;
    cursor = next;
    await sleep(randomDelay(1500, 3000));
  }
  return all;
}

// ─── 接口：批量互关检测（friendships/lookup.json，100 个/批）────────────
async function checkMutuals(userIds, onProgress) {
  const results = {};
  for (let i = 0; i < userIds.length; i += 100) {
    const chunk = userIds.slice(i, i + 100);
    const res = await apiFetch(
      `https://x.com/i/api/1.1/friendships/lookup.json?user_id=${chunk.join(',')}`,
      {}, { baseMin: 30000, baseMax: 60000 });
    if (res.status !== 200) { await sleep(randomDelay(3000, 6000)); continue; }
    const json = res.data;
    for (const entry of json) {
      const eid = entry.id_str || entry.rest_id || entry.id;
      if (eid) results[eid] = (entry.connections || []).includes('followed_by');
    }
    onProgress?.(i + chunk.length, userIds.length);
    await sleep(randomDelay(1000, 2000));
  }
  return results;
}

// ─── 接口：取关（必须带 x-client-transaction-id，否则 404）─────────────
async function unfollow(userId) {
  const res = await apiFetch(`https://x.com/i/api/1.1/friendships/destroy.json`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-client-transaction-id': makeTxId(),
    },
    body: new URLSearchParams({ user_id: userId }).toString(),
  }, { baseMin: 60000, baseMax: 120000 });
  if (res.status === 401 || res.status === 403) throw new Error(t('loginExpired'));
  if (res.status !== 200) throw new Error(t('unfollowFailed') + res.status);
  return res.data;
}

// ─── 每日上限 ─────────────────────────────────────────────────────────
async function getDaily() {
  const d = await getStored('dailyUnfollow', null);
  if (!d || d.date !== todayStr()) return { date: todayStr(), count: 0 };
  return d;
}
async function bumpDaily() {
  const d = await getDaily(); d.count++;
  await setStored('dailyUnfollow', d); return d;
}

// ─── 僵尸粉：抓粉丝 → 对比关注 → 返回你未关注的粉丝 ───────────────
async function scanZombies(onProgress) {
  const auth = await ensureAuth();
  const followers = await fetchAllFollowers(auth.userId, n => onProgress?.(n, 'followers'));
  const following = await fetchAllFollowing(auth.userId, n => onProgress?.(n, 'following'));
  const followingIds = new Set(following.map(u => u.id));
  return followers.filter(u => !followingIds.has(u.id));  // 粉丝中你没关注的 = 僵尸粉
}

// 移除僵尸粉：block + unblock（block 移除粉丝,unblock 恢复关注能力）
async function removeZombie(userId) {
  const body = new URLSearchParams({ user_id: userId }).toString();
  const r1 = await apiFetch('https://x.com/i/api/1.1/blocks/create.json', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
  });
  if (r1.status !== 200) throw new Error(t('zombieRemoveFailed') + r1.status);
  await sleep(randomDelay(2000, 4000));
  const r2 = await apiFetch('https://x.com/i/api/1.1/blocks/destroy.json', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
  });
  return r2.status === 200;
}

let task = null; // 内存态；storage 为准

async function startBatch(users, settings, tabId) {
  task = {
    active: true, paused: false,
    queue: users.map(u => ({ id: u.id, screen_name: u.screen_name })),
    done: 0, total: users.length, settings, tabId,
    log: [], startedAt: Date.now(),
  };
  await setStored('unfollowState', task);
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
  processQueue();
  return task;
}

async function processQueue() {
  if (running) return;
  running = true;
  try {
    if (await finalizeIfNeeded()) return;
    let state = await getStored('unfollowState', null);
    while (state && state.active && !state.paused && state.queue.length > 0) {
      const limit = state.settings.dailyLimit || 0;
      if (limit > 0) {
        const daily = await getDaily();
        if (daily.count >= limit) {
          state.paused = true; state.cappedAt = Date.now();
          await setStored('unfollowState', state);
          broadcast({ type: 'TASK_CAPPED', limit, count: daily.count });
          return;
        }
      }
      const user = state.queue[0];
      state.current = user;
      // 白名单检查（必须在取关之前！）
      const isWhitelisted = (state.settings.whitelist || []).some(w => (typeof w === 'object' ? w.id === user.id || w.screen_name === user.screen_name : w === user.id));
      if (isWhitelisted) {
        state.queue.shift(); state.done++;
        state.log.push({ type: 'skip', text: t('skipWl') + user.screen_name, ts: Date.now() });
        await setStored('unfollowState', state);
        broadcast({ type: 'TASK_UPDATED' });
        state = await getStored('unfollowState', null);
        if (!state || !state.active || state.paused || state.queue.length === 0) break;
        continue;
      }
      try {
        await unfollow(user.id);
        state.queue.shift(); state.done++;
        await setStored('unfollowState', state);
        await bumpDaily();
        state.log.push({ type: 'ok', text: t('unfollowedOk') + user.screen_name, ts: Date.now() });
        broadcast({ type: 'TASK_UPDATED' });
      } catch (err) {
        state.queue.shift();
        await setStored('unfollowState', state);
        state.log.push({ type: 'err', text: `@${user.screen_name} ${err.message}`, ts: Date.now() });
        broadcast({ type: 'TASK_UPDATED' });
      }
      state = await getStored('unfollowState', null);
      if (!state || !state.active || state.paused || state.queue.length === 0) break;
      const min = (state.settings.intervalMs || 20000) / 1000;
      const max = min + (state.settings.jitterMs || 10000) / 1000;
      await sleep(randomDelay(min, max) * 1000);
      state = await getStored('unfollowState', null);
    }
    // 完成 / 取消（交给收尾兜底，防止 SW 挂起导致永远收不了尾）
    await finalizeIfNeeded();
  } finally { running = false; }
}

async function clearState() {
  await chrome.storage.local.remove('unfollowState');
  chrome.alarms.clear(KEEPALIVE_ALARM);
}

// ─── 任务历史（保留最近 20 次，可导出 CSV）────────────────────────────
async function saveHistory(task) {
  const hist = (await getStored('taskHistory', [])) || [];
  hist.unshift({
    finishedAt: Date.now(),
    done: task.done, total: task.total,
    log: (task.log || []).slice(-200),
  });
  await setStored('taskHistory', hist.slice(0, 20));
}

// ─── 收尾兜底：队列已空但没标记完成时，立即完成并归档 ────────────────
// MV3 Service Worker 可能在任何 await 期间被挂起（30s 空闲超时），
// 最后一项处理完后的收尾代码可能永远跑不到 → 卡在 N-1/N。
// 这个函数在 alarm 唤醒 / TASK_STATUS 轮询 / processQueue 入口都调用，
// 保证只要 SW 一活过来就能收尾。
async function finalizeIfNeeded() {
  const state = await getStored('unfollowState', null);
  if (!state) return false;
  if (state.active && !state.paused && state.queue.length === 0) {
    // 完成状态保留 ~60s 供 UI 轮询读取（否则 UI 永远看不到 完成 ✓，卡在 N-1/N）
    state.active = false;
    state.finishedAt = Date.now();
    state.log.push({ type: 'done', text: t('taskDoneBg'), ts: Date.now() });
    await setStored('unfollowState', state);
    broadcast({ type: 'TASK_UPDATED' });
    await saveHistory(state);
    chrome.alarms.clear(KEEPALIVE_ALARM);   // 已完成，停掉保活 alarm
    return true;
  }
  return false;
}

async function resumeIfNeeded() {
  if (await finalizeIfNeeded()) return;
  const state = await getStored('unfollowState', null);
  if (state && state.active && !state.paused && !running) processQueue();
}

chrome.alarms.onAlarm.addListener(a => { if (a.name === KEEPALIVE_ALARM) resumeIfNeeded(); });
chrome.runtime.onStartup.addListener(resumeIfNeeded);
resumeIfNeeded();

// ─── 编程注入：已打开的 X 标签页（解决"未连接"）─────────────────────────
async function injectIntoExistingTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] });
    for (const tab of tabs) {
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      } catch (e) { /* 注入失败忽略 */ }
    }
  } catch (e) {}
}
chrome.runtime.onInstalled.addListener(() => injectIntoExistingTabs());
chrome.runtime.onStartup.addListener(() => injectIntoExistingTabs());
injectIntoExistingTabs();

// ─── 侧边栏 ───────────────────────────────────────────────────────────
chrome.action.onClicked.addListener(async (tab) => {
  await chrome.sidePanel.open({ windowId: tab.windowId });
});
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ─── 消息路由 ─────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
        case 'AUTH_TOKENS':
          authTokens = msg.tokens;
          if (sender.tab?.id) authTabId = sender.tab.id;
          await setStored('authTokens', msg.tokens);
          sendResponse({ ok: true });
          break;
        case 'GET_AUTH_STATUS':
          if (!authTokens) authTokens = await getStored('authTokens', null);
          sendResponse({ ok: !!authTokens, userId: authTokens?.userId || null });
          break;
        case 'SCAN': {
          // 抓关注列表 + 批量互关检测 → 未互关列表
          chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });  // 防 SW 休眠中断长扫描
          try {
            const auth = await ensureAuth();
            const users = await fetchAllFollowing(auth.userId, n => broadcast({ type: 'SCAN_PROGRESS', phase: 'following', n }));
            const mutual = await checkMutuals(users.map(u => u.id), (checked, total) => broadcast({ type: 'SCAN_PROGRESS', phase: 'mutual', checked, total }));
            const notFollow = users.filter(u => !mutual[u.id]);
            sendResponse({ ok: true, data: { following: users, notFollow } });
          } finally {
            chrome.alarms.clear(KEEPALIVE_ALARM);
          }
          break;
        }
        case 'START_TASK': {
          const settings = await getStored('settings', null) || { intervalMs: 20000, jitterMs: 10000, dailyLimit: 100, whitelist: [] };
          const daily = await getDaily();
          const remaining = Math.max(0, settings.dailyLimit - daily.count);
          const targets = msg.targets.slice(0, remaining);
          const tsk = await startBatch(targets, settings, sender.tab?.id);
          sendResponse({ ok: true, data: { accepted: targets.length, skipped: msg.targets.length - targets.length, dailyUsed: daily.count, dailyLimit: settings.dailyLimit } });
          break;
        }
        case 'PAUSE_TASK': {
          const state = await getStored('unfollowState', null);
          if (state) { state.paused = !state.paused; await setStored('unfollowState', state); }
          sendResponse({ ok: true, paused: state?.paused ?? false });
          break;
        }
        case 'STOP_TASK': {
          const state = await getStored('unfollowState', null);
          if (state) {
            state.active = false;
            await setStored('unfollowState', state);
            if (state.log && state.log.length) {
              state.log.push({ type: 'done', text: t('taskStopped'), ts: Date.now() });
              await saveHistory(state);
            }
          }
          await clearState();
          sendResponse({ ok: true });
          break;
        }
        case 'TASK_STATUS': {
          await finalizeIfNeeded();   // 轮询时兜底收尾（修复卡最后一项）
          const state = await getStored('unfollowState', null);
          // 完成状态展示超过 60s 后清理
          if (state && !state.active && state.finishedAt && Date.now() - state.finishedAt > 60000) {
            await clearState();
            sendResponse({ ok: true, data: null });
            break;
          }
          sendResponse({ ok: true, data: state ? {
            done: state.done, total: state.total, paused: state.paused,
            queueLen: state.queue.length, log: state.log.slice(-50),
          } : null });
          break;
        }
        case 'EXPORT_LOG': {
          const state = await getStored('unfollowState', null);
          sendResponse({ ok: true, data: state ? {
            done: state.done, total: state.total, log: state.log,
            startedAt: state.startedAt,
          } : null });
          break;
        }
        case 'GET_HISTORY':
          sendResponse({ ok: true, data: await getStored('taskHistory', []) });
          break;
        case 'RESOLVE_USER': {
          // @用户名 → user_id（REST users/show.json；失败提示改用数字 ID）
          const auth = await ensureAuth();
          const tabId = await findContentTab();
          if (!tabId) throw new Error(t('notConnected'));
          const resp = await chrome.tabs.sendMessage(tabId, {
            type: 'API_FETCH',
            url: `https://x.com/i/api/1.1/users/show.json?screen_name=${encodeURIComponent(msg.screen_name)}`,
            method: 'GET',
            extraHeaders: { 'x-client-transaction-id': makeTxId() },
            body: undefined,
          });
          if (!resp || !resp.ok) throw new Error(resp?.error || t('contentNoResp'));
          if (resp.status !== 200) {
            sendResponse({ ok: false, error: t('resolveFailedBg', [String(resp.status)]) });
          } else {
            const u = resp.data;
            sendResponse({ ok: true, data: {
              id: u.id_str || u.rest_id || u.id,
              name: u.name || '',
              screen_name: u.screen_name || msg.screen_name,
            } });
          }
          break;
        }
        case 'TRACK_FOLLOWERS': {
          // 抓全量粉丝 → 与上次快照对比 → 取关你的人 / 新粉丝
          chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
          try {
            const auth = await ensureAuth();
            const prev = await getStored('followersSnapshot', null);
            const users = await fetchAllFollowers(auth.userId, n => broadcast({ type: 'FOLLOWERS_PROGRESS', n }));
            const byId = {};
            for (const u of users) byId[u.id] = u;
            const newIds = new Set(users.map(u => u.id));
            let lost = [], gained = [];
            if (prev && prev.ids) {
              lost = prev.ids.filter(id => !newIds.has(id)).map(id => ({
                id,
                screen_name: (prev.users || {})[id]?.screen_name || id,
                name: (prev.users || {})[id]?.name || '',
              }));
              gained = users.filter(u => !prev.ids.includes(u.id));
            }
            const result = {
              checkedAt: Date.now(),
              total: users.length,
              prevDate: prev ? prev.date : null,
              prevTotal: prev ? prev.ids.length : null,
              lost, gained,
            };
            await setStored('followersSnapshot', { date: Date.now(), ids: [...newIds], users: byId });
            await setStored('followersLast', result);
            sendResponse({ ok: true, data: result });
          } finally {
            chrome.alarms.clear(KEEPALIVE_ALARM);
          }
          break;
        }
        case 'GET_FOLLOWERS_LAST':
          sendResponse({ ok: true, data: await getStored('followersLast', null) });
          break;
        case 'SCAN_ZOMBIES': {
          chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
          try {
            const zombies = await scanZombies((n, stage) => broadcast({ type: 'ZOMBIES_PROGRESS', n, stage }));
            sendResponse({ ok: true, data: zombies });
          } catch (e) {
            sendResponse({ ok: false, error: String(e?.message || e) });
          }
          break;
        }
        case 'REMOVE_ZOMBIES': {
          chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
          try {
            const settings = await getStored('settings', null) || { intervalMs: 20000, jitterMs: 10000, dailyLimit: 100, whitelist: [] };
            const done = [];
            for (const id of msg.ids) {
              await removeZombie(id);
              done.push(id);
              broadcast({ type: 'ZOMBIES_REMOVED', id, done: done.length, total: msg.ids.length });
              await sleep(randomDelay(settings.intervalMs || 20000, (settings.intervalMs || 20000) + (settings.jitterMs || 10000)));
            }
            sendResponse({ ok: true, data: { removed: done.length } });
          } catch (e) {
            sendResponse({ ok: false, error: String(e?.message || e) });
          }
          break;
        }
        case 'GET_SETTINGS':
          sendResponse({ ok: true, data: await getStored('settings', null) || { intervalMs: 20000, jitterMs: 10000, dailyLimit: 100, whitelist: [] } });
          break;
        case 'SAVE_SETTINGS':
          await setStored('settings', msg.data);
          sendResponse({ ok: true });
          break;
        // ─── 自动回复模块 ────────────────────────────────────────────
        case 'GET_AUTOREPLY_SETTINGS':
          sendResponse({ ok: true, data: await getStored('autoreply', null) || { geminiKey: '', maxUsersPerPost: 3, maxPosts: 10, maxReplyCount: 10, dryRun: true, intervalMs: 90000, jitterMs: 30000, userTweetsOpId: '', createTweetOpId: '' } });
          break;
        case 'SAVE_AUTOREPLY_SETTINGS':
          await setStored('autoreply', msg.data);
          sendResponse({ ok: true });
          break;
        case 'START_AUTOREPLY':
          chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
          try {
            const result = await runAutoReply(msg.settings, (log) => broadcast({ type: 'AUTOREPLY_LOG', log }));
            sendResponse({ ok: true, data: result });
          } catch (e) {
            sendResponse({ ok: false, error: String(e?.message || e) });
          } finally {
            chrome.alarms.clear(KEEPALIVE_ALARM);
          }
          break;
        case 'STOP_AUTOREPLY':
          autoreplyStop = true;
          sendResponse({ ok: true });
          break;
        case 'GET_AUTOREPLY_STATUS':
          sendResponse({ ok: true, data: { running: autoreplyRunning } });
          break;
        case 'TEST_GEMINI': {
          const ok = await testGemini(msg.key);
          sendResponse({ ok, data: ok });
          break;
        }
        default:
          sendResponse({ ok: false, error: t('unknownMsg') + msg.type });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();
  return true;
});

// ─── 自动回复模块 ────────────────────────────────────────────────────────
// 用途:拉自己的最新帖子 → Gemini Flash Lite 生成回复 → 发布(或 dry-run)
// 接口:优先 REST v1.1(无需 operationId),失败提示用 GraphQL

// 自动捕获发推接口 URL(webRequest 只读监听,用户发回复时抓 CreateTweet)
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.url.includes('/api/graphql/')) {
      const m = details.url.match(/\/api\/graphql\/([^/]+)\/(Create\w+)\?/);
      if (m) {
        const capture = { opId: m[1], opName: m[2], url: details.url };
        chrome.storage.local.set({ capturedCreate: capture });
        broadcast({ type: 'CAPTURED_CREATE', data: capture });
      }
    }
  },
  { urls: ['https://x.com/i/api/graphql/*'] }
);

const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const GEMINI_MODEL = 'gemini-flash-lite-latest';
const AR_STATE_KEY = 'autoreplyState';   // { replied: {postId: time}, done: 0 }
// X 2026 真实 UserOriginalsTimeline operationId + features(从抓包 URL 提取)
const DEFAULT_USER_TWEETS_OP = 'ZFKu1DFS63hgrkLzR3Hsdw';
// CreateTweet operationId(社区维护 2026-12;轮换时需重新抓包)
const DEFAULT_CREATE_TWEET_OP = 'H-t2v_HvFR07ZBP9aOeKoA';
const REAL_TL_FEATURES = '{"rweb_video_screen_enabled":false,"rweb_cashtags_enabled":true,"profile_label_improvements_pcf_label_in_post_enabled":true,"responsive_web_profile_redirect_enabled":true,"rweb_tipjar_consumption_enabled":false,"verified_phone_label_enabled":false,"creator_subscriptions_tweet_preview_api_enabled":true,"responsive_web_graphql_timeline_navigation_enabled":true,"premium_content_api_read_enabled":false,"communities_web_enable_tweet_community_results_fetch":true,"c9s_tweet_anatomy_moderator_badge_enabled":true,"responsive_web_grok_analyze_button_fetch_trends_enabled":false,"responsive_web_grok_analyze_post_followups_enabled":true,"rweb_cashtags_composer_attachment_enabled":true,"responsive_web_jetfuel_frame":true,"rweb_sports_post_context_enabled":true,"x_elections_post_context_enabled":true,"responsive_web_grok_share_attachment_enabled":true,"responsive_web_grok_annotations_enabled":true,"articles_preview_enabled":true,"responsive_web_edit_tweet_api_enabled":true,"rweb_conversational_replies_downvote_enabled":false,"graphql_is_translatable_rweb_tweet_is_translatable_enabled":true,"view_counts_everywhere_api_enabled":true,"longform_notetweets_consumption_enabled":true,"responsive_web_twitter_article_tweet_consumption_enabled":true,"content_disclosure_indicator_enabled":true,"content_disclosure_ai_generated_indicator_enabled":true,"responsive_web_grok_show_grok_translated_post":true,"responsive_web_grok_analysis_button_from_backend":true,"post_ctas_fetch_enabled":true,"freedom_of_speech_not_reach_fetch_enabled":true,"standardized_nudges_misinfo":true,"tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled":true,"longform_notetweets_rich_text_read_enabled":true,"longform_notetweets_inline_media_enabled":false,"responsive_web_nested_quote_preview_enabled":true,"responsive_web_grok_image_annotation_enabled":true,"responsive_web_grok_imagine_annotation_enabled":true,"responsive_web_made_on_x_label_enabled":false,"responsive_web_grok_community_note_auto_translation_is_enabled":true,"responsive_web_enhance_cards_enabled":false}';

async function testGemini(apiKey) {
  if (!apiKey) return false;
  try {
    const resp = await fetch(`${GEMINI_ENDPOINT}/${GEMINI_MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-goog-api-key': apiKey },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 10 } }),
    });
    return resp.ok;
  } catch (e) { return false; }
}

async function geminiGenerate(apiKey, postText, n, maxlen) {
  if (!apiKey) throw new Error('请先填写 Gemini API Key');
  const prompt = `你是 D.Life(会回话的 AI 日记 app)的运营账号 @Dlife2026 的社区回复助手。
规则:
1. 回复要短(≤${maxlen} 字符),像真实用户随手评论,不要 AI 味、不用 emoji 开头、不喊口号
2. 紧扣帖子内容,可以补充观点、提问、或分享一个真实感受
3. 每次给 ${n} 条不同角度的回复,语气自然、略有差异,不要重复
4. 纯回复文本,不要引号、不要编号、不要 Markdown 列表;每条之间用换行符分隔
5. 不要提"AI 生成"、不要自夸、不要带链接

帖子内容:
${postText.slice(0, 500)}`;
  const resp = await fetch(`${GEMINI_ENDPOINT}/${GEMINI_MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.9, maxOutputTokens: maxlen * n + 100 },
    }),
  });
  if (!resp.ok) throw new Error('Gemini 调用失败: HTTP ' + resp.status);
  const d = await resp.json();
  const text = d?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return text.split('\n').map(s => s.trim()).filter(s => s && s.length <= maxlen).slice(0, n);
}

// 拉自己最近帖子(优先 DOM 提取(用户主页),其次 GraphQL UserTweets,最后 REST)
async function getMyRecentPosts(userId, count, userTweetsOpId) {
  // 方式0: 从当前打开的 x.com 页面 DOM 提取(最简单,无需 operationId)
  try {
    const tabId = await findContentTab();
    if (tabId) {
      const resp = await chrome.tabs.sendMessage(tabId, { type: 'EXTRACT_POSTS' });
      if (resp && resp.ok && resp.data && resp.data.length) {
        // 过滤:只留当前页面里"你自己"发的帖子
        return resp.data.slice(0, count);
      }
    }
  } catch (e) { /* DOM 提取失败,继续 API */ }
  if (userTweetsOpId) {
    const variables = {
      userId, count, includePromotedContent: true,
      withQuickPromoteEligibilityTweetFields: true, withVoice: true, withVideos: true,
    };
    const params = new URLSearchParams({ variables: JSON.stringify(variables), features: REAL_TL_FEATURES, fieldToggles: '{}' });
    const res = await apiFetch(`https://x.com/i/api/graphql/${userTweetsOpId}/UserOriginalsTimeline?${params}`, { headers: { 'x-csrf-token': (await ensureAuth()).csrf } });
    if (res.status === 200 && res.data?.data?.user?.result?.timeline) {
      const entries = res.data.data.user.result.timeline.timeline?.instructions || [];
      const tweets = [];
      for (const inst of entries) {
        if (inst.type !== 'TimelineAddEntries') continue;
        for (const e of inst.entries || []) {
          const tweet = e.content?.itemContent?.tweet_results?.result;
          if (tweet && tweet.legacy && tweet.legacy.full_text) {
            // 只处理我发的主帖(跳过"我回复别人的"回复帖)
            if (tweet.legacy.in_reply_to_status_id_str) continue;
            tweets.push({ id: tweet.rest_id, text: tweet.legacy.full_text, created_at: tweet.legacy.created_at, reply_count: (tweet.legacy.public_metrics || {}).reply_count || 0 });
          }
        }
      }
      return tweets;
    }
    throw new Error('UserOriginalsTimeline 接口失败(' + res.status + ')。检查 operationId 是否正确');
  }
  const res = await apiFetch(`https://x.com/i/api/1.1/statuses/user_timeline.json?user_id=${userId}&count=${count}&include_rts=false&tweet_mode=extended`, { headers: { 'x-csrf-token': (await ensureAuth()).csrf } });
  if (res.status !== 200) {
    // REST 可能被禁 → 提示抓取 GraphQL operationId
    throw new Error('拉帖子接口失败(' + res.status + ')。请在 Chrome DevTools 抓 UserTweets 请求,把 operationId 填入设置(高级)。');
  }
  const tweets = (res.data || []).map(t => ({ id: t.id_str, text: t.full_text || t.text || '', created_at: t.created_at, reply_count: (t.public_metrics || {}).reply_count || 0 }));
  return tweets;
}

// 拉某个帖子 conversation 的回复列表(别人回复我的)
// 用 GraphQL TweetDetail(2026 实测 operationId)
async function getConversationReplies(postId, log) {
  const opId = 'dQDdKtt882nl-Km98FJGSQ';
  const variables = {
    focalTweetId: postId, with_rux_injections: false, rankingMode: 'Relevance',
    includePromotedContent: true, withCommunity: true,
    withQuickPromoteEligibilityTweetFields: true, withBirdwatchNotes: true, withVoice: true,
  };
  const fieldToggles = '{"withPayments":false,"withDmBlocks":false,"withArticleRichContentState":true,"withArticlePlainText":false,"withArticleSummaryText":true,"withArticleVoiceOver":true,"withGrokAnalyze":false,"withDisallowedReplyControls":false}';
  const params = new URLSearchParams({ variables: JSON.stringify(variables), features: REAL_TL_FEATURES, fieldToggles });
  const res = await apiFetch(`https://x.com/i/api/graphql/${opId}/TweetDetail?${params}`, { headers: { 'x-csrf-token': (await ensureAuth()).csrf } });
  if (res.status !== 200 || !res.data?.data?.threaded_conversation_with_injections_v2) {
    if (log) log('  [诊断] TweetDetail status=' + res.status + ' 响应:' + JSON.stringify(res.data || {}).slice(0, 150));
    return null;
  }
  const timeline = res.data.data.threaded_conversation_with_injections_v2;
  const entries = (timeline.instructions || []).flatMap(i => i.entries || []);
  if (log) log('  [诊断] TweetDetail 返回 entries=' + entries.length);
  // 收集所有 tweet(顶层 + items 嵌套)
  const allTweets = [];
  for (const e of entries) {
    const item = e.content?.itemContent?.tweet_results?.result;
    if (item?.legacy) allTweets.push(item);
    const items = e.content?.items || [];
    for (const it of items) {
      const ti = it.item?.itemContent?.tweet_results?.result;
      if (ti?.legacy) allTweets.push(ti);
    }
  }
  if (log) log('  [诊断] 收集到 tweet 数=' + allTweets.length);
  const replies = [];
  for (const item of allTweets) {
    // 只要"直接回复该帖子"的推文(排除帖子本体)
    if (String(item.legacy.in_reply_to_status_id_str) !== String(postId)) continue;
    // user 结构多路径兼容
    const user = item.core?.user_results?.result || item.user_results?.result || {};
    const userLegacy = user.legacy || {};
    replies.push({
      id: item.rest_id,
      userId: String(user?.rest_id || user?.id_str || user?.id || ''),
      screen_name: userLegacy?.screen_name || user?.screen_name || '',
      text: item.legacy.full_text || '',
      created_at: item.legacy.created_at || '',
    });
  }
  if (log) log('  [诊断] 直接回复数=' + replies.length + (replies.length ? ':' + replies.slice(0, 3).map(r => '@' + r.screen_name).join(',') : ''));
  // 按时间倒序(最新优先)
  replies.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  return replies;
}

// 发回复(优先重放捕获的 CreateTweet 完整请求;REST 兜底)
async function postReply(postId, text, createTweetOpId) {
  // 方式0: 重放捕获的真实 CreateTweet URL(100% 匹配 X 请求体)
  try {
    const captured = await getStored('capturedCreate', null);
    if (captured && captured.url) {
      const url = new URL(captured.url);
      const vars = JSON.parse(decodeURIComponent(url.searchParams.get('variables') || '{}'));
      vars.tweet_text = text;
      vars.reply = vars.reply || {};
      vars.reply.in_reply_to_tweet_id = postId;
      vars.media = vars.media || { media_entities: [], possibly_sensitive: false };
      url.searchParams.set('variables', JSON.stringify(vars));  // set 会自动 URL 编码
      const res = await apiFetch(url.toString(), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      if (res.status === 200 && res.data?.data?.create_tweet?.tweet_results) return { ok: true, method: 'replay' };
      // 344 权限/限流:等 45s 重试一次
      if (res.status === 200 && JSON.stringify(res.data || {}).includes('344')) {
        await sleep(45000);
        const res2 = await apiFetch(url.toString(), {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        });
        if (res2.status === 200 && res2.data?.data?.create_tweet?.tweet_results) return { ok: true, method: 'replay-retry' };
      }
      throw new Error('CreateTweet 重放失败(' + res.status + ') 响应:' + JSON.stringify(res.data || {}).slice(0, 200));
    }
  } catch (e) { /* 无捕获或失败,继续下一种 */ }

  // 方式1: REST v1.1 update(部分账号仍可用)
  try {
    const res = await apiFetch(`https://x.com/i/api/1.1/statuses/update.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `status=${encodeURIComponent(text)}&in_reply_to_status_id=${postId}`,
    });
    if (res.status === 200 && res.data && !res.data.errors) return { ok: true, method: 'rest' };
  } catch (e) { /* fallthrough */ }

  // 方式2: GraphQL CreateTweet(默认内置 opId,可被设置覆盖)
  const opId = createTweetOpId || DEFAULT_CREATE_TWEET_OP;
  if (opId) {
    const variables = {
      tweet_text: text, dark: false, media: { media_entities: [], possibly_sensitive: false },
      semantic_annotation_ids: [], reply: { exclude_reply_user_ids: [], in_reply_to_tweet_id: postId },
      withDownvotePerspective: false, withReactionsMetadata: false, withReactionsPerspective: false,
      withSuperFollowsTweetFields: false, withSuperfollows: false, withCommunity: false,
      withQuickPromoteEligibilityTweetFields: true, withArticleRichContent: false,
      withDisallowedReplyControls: false, withTweetUnmentionControl: false,
      withEditControl: false, withEditPerspective: false, withUserResults: false,
    };
    const params = new URLSearchParams({ variables: JSON.stringify(variables), features: REAL_TL_FEATURES, fieldToggles: '{}' });
    const res = await apiFetch(`https://x.com/i/api/graphql/${opId}/CreateTweet?${params}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    if (res.status === 200 && res.data?.data?.create_tweet?.tweet_results) return { ok: true, method: 'graphql' };
    throw new Error('CreateTweet 失败(' + res.status + ') 响应:' + JSON.stringify(res.data || {}).slice(0, 200) + '。请发一条真实回复让扩展捕获');
  }
  throw new Error('回复失败: REST 不可用且未配置 CreateTweet operationId');
}

// 主流程:拉自己帖子 → 找别人回复 → 回复最新的 3 个新回复者(每人 1 条)
async function runAutoReply(settings, log) {
  const auth = await ensureAuth();
  const userId = settings.userId || auth.userId;
  if (!userId) throw new Error('未获取到用户 ID');
  const st = await getStored(AR_STATE_KEY, null) || { replied: {} };  // { postId: { userId: {text,time} } }
  autoreplyRunning = true;
  autoreplyStop = false;
  const maxUsersPerPost = settings.maxUsersPerPost || 3;
  try {
    log('拉取最近帖子...');
    const posts = await getMyRecentPosts(userId, settings.maxPosts || 10, settings.userTweetsOpId || DEFAULT_USER_TWEETS_OP);
    log(`拉到 ${posts.length} 条帖子`);
    const now = Date.now();
    // 过滤:帖子未处理过(只有正式回复过的才算;干跑记录忽略)
    const candidates = posts.filter(p => {
      const rp = st.replied[p.id];
      if (!rp) return true;
      if (rp.__skipped) return false;  // 我已回复过,跳过
      const real = Object.values(rp).filter(r => typeof r === 'object' && !r.dryRun);
      return real.length === 0;
    }).filter(p => {
      // 只处理"刚开始有回复"的帖子(回复数少的);热闹的帖子跳过
      if (settings.maxReplyCount && (p.reply_count || 0) > settings.maxReplyCount) {
        log(`⏭ 跳过(回复太多 ${p.reply_count} 条): ${p.text.slice(0, 40)}...`);
        return false;
      }
      return true;
    });
    log(`候选帖子 ${candidates.length} 条(已处理 ${Object.keys(st.replied).length})`);
    if (candidates.length === 0) { log('没有需要处理的帖子'); return { processed: 0, replied: 0 }; }

    let replied = 0;
    for (const post of candidates.slice(0, settings.maxPosts || 10)) {
      if (autoreplyStop) { log('已停止'); break; }
      log(`\n📄 帖子: ${post.text.slice(0, 50)}...`);
      // 拉回复列表
      let replies = await getConversationReplies(post.id, log);
      if (replies === null) {
        log('❌ 拉回复失败(search 接口不可用),需要抓 TweetDetail operationId', 'err');
        continue;
      }
      if (!replies.length) { log('  ⏭ 暂无回复'); continue; }
      // 我是否已经回复过该帖(参与过讨论就不再自动回)
      const myReplies = replies.filter(r => String(r.userId) === String(userId));
      if (myReplies.length > 0) {
        log(`  ⏭ 我已回复过该帖(${myReplies.length} 条),跳过`);
        st.replied[post.id] = st.replied[post.id] || { __skipped: true };
        await setStored(AR_STATE_KEY, st);
        continue;
      }
      // 排除:自己的回复 + 已正式回复过的用户(干跑记录忽略)
      const newReplies = replies.filter(r => {
        if (String(r.userId) === String(userId)) return false;
        const prev = (st.replied[post.id] || {})[r.userId];
        return !prev || prev.dryRun;
      });
      if (!newReplies.length) { log(`  ⏭ 没有新回复者(共 ${replies.length} 条回复)`); continue; }
      // 最新 3 个回复者(按时间倒序,去重)
      const seen = new Set();
      const topUsers = [];
      for (const r of newReplies) {
        if (seen.has(r.userId)) continue;
        seen.add(r.userId);
        topUsers.push(r);
        if (topUsers.length >= maxUsersPerPost) break;
      }
      log(`  🎯 新回复者 ${topUsers.length} 个: ${topUsers.map(r => '@' + r.screen_name).join(', ')}`);

      if (!st.replied[post.id]) st.replied[post.id] = {};
      for (const r of topUsers) {
        if (autoreplyStop) break;
        log(`  ✍ 回复 @${r.screen_name}(${r.text.slice(0, 40)}...)`);
        const gen = await geminiGenerate(settings.geminiKey, `我的帖子:\n${post.text.slice(0, 300)}\n\n对方回复:\n${r.text.slice(0, 300)}`, 1, 250);
        const text = gen[0];
        if (!text) { log('    ⚠ 生成失败,跳过'); continue; }
        if (settings.dryRun) {
          log(`    [草稿] ${text.slice(0, 60)}`);
          // 干跑不记录状态(正式跑还能再处理)
        } else {
          const rr = await postReply(r.id, text, settings.createTweetOpId);  // 回复对方那条回复
          if (rr.ok) {
            log(`    [已发] ${text.slice(0, 60)}`);
            st.replied[post.id][r.userId] = { text, time: new Date().toISOString() };
            replied++;
          } else {
            log(`    [失败] ${rr.error || ''}`, 'err');
          }
        }
        if (!settings.dryRun) await setStored(AR_STATE_KEY, st);
        // 防封节奏
        await sleep(randomDelay(settings.intervalMs || 45000, (settings.intervalMs || 45000) + (settings.jitterMs || 30000)));
      }
    }
    log(`\n完成: 回复 ${replied} 条(干跑 ${settings.dryRun ? '是' : '否'})`);
    return { processed: candidates.length, replied };
  } finally {
    autoreplyRunning = false;
  }
}

