// ─── Constants ───────────────────────────────────────────────────────────────
const TWITCH_GQL = 'https://gql.twitch.tv/gql';
const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const KICK_API = 'https://kick.com/api/v2';

// Twitch tag ID for "Drops Enabled" streams
const DROPS_TAG_ID = 'c2542d6d-cd10-4532-919b-3d19f30a768b';

const platformTabs = { twitch: null, kick: null };

// ─── Default state ────────────────────────────────────────────────────────────
const DEFAULT_STATE = {
  isEnabled: false,
  status: 'idle',          // idle | searching | watching | error
  statusMsg: '',
  campaigns: [],
  upcomingCampaigns: [],
  inventory: [],           // claimed drops history
  activeStreams: { twitch: null, kick: null },
  lastCheckedAt: null,
  auth: {
    twitch: { isAuthenticated: false, userId: null, displayName: null, token: null },
    kick:   { isAuthenticated: false, userId: null, displayName: null, token: null },
  },
  settings: {
    enabledPlatforms: { twitch: true, kick: true },
    preferredStreamers: { twitch: [], kick: [] },
    autoClaimDrops: true,
    notifyOnClaim: true,
    notifyOnError: true,
  },
};

// ─── Storage ──────────────────────────────────────────────────────────────────
async function getState() {
  const r = await chrome.storage.local.get('state');
  return r.state ?? structuredClone(DEFAULT_STATE);
}

async function patchState(partial) {
  const s = await getState();
  await chrome.storage.local.set({ state: { ...s, ...partial } });
}

async function patchAuth(platform, authData) {
  const s = await getState();
  await chrome.storage.local.set({
    state: { ...s, auth: { ...s.auth, [platform]: { ...s.auth[platform], ...authData } } }
  });
}

// ─── Tab management ───────────────────────────────────────────────────────────
async function openTab(platform, url) {
  const existingId = platformTabs[platform];
  if (existingId != null) {
    try {
      await chrome.tabs.update(existingId, { url });
      await chrome.tabs.update(existingId, { muted: true });
      return existingId;
    } catch { /* tab was closed */ }
  }
  const tab = await chrome.tabs.create({ url, active: false });
  platformTabs[platform] = tab.id;
  await chrome.tabs.update(tab.id, { muted: true });
  return tab.id;
}

async function closeTab(platform) {
  const id = platformTabs[platform];
  if (id != null) {
    try { await chrome.tabs.remove(id); } catch {}
    platformTabs[platform] = null;
  }
}

// ─── Twitch GQL ───────────────────────────────────────────────────────────────
async function twitchGql(token, operationName, variables) {
  try {
    const res = await fetch(TWITCH_GQL, {
      method: 'POST',
      headers: {
        'Client-ID': TWITCH_CLIENT_ID,
        'Authorization': `OAuth ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([{ operationName, variables }]),
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json[0]?.data ?? null;
  } catch { return null; }
}

// Get all active/upcoming Twitch drop campaigns with full progress
async function getTwitchCampaigns(token) {
  const data = await twitchGql(token, 'ViewerDropsDashboard', { fetchRewardCampaigns: false });
  const raw = data?.currentUser?.dropCampaigns ?? [];

  return raw.map(c => {
    const statusRaw = (c.status ?? '').toLowerCase();
    const status = statusRaw === 'active' ? 'active'
      : (statusRaw === 'upcoming' || statusRaw === 'future') ? 'upcoming'
      : 'expired';

    const drops = (c.timeBasedDrops ?? []).map(d => {
      const current = d.self?.currentMinutesWatched ?? 0;
      const required = d.requiredMinutesWatched;
      const isClaimed = d.self?.isClaimed ?? false;
      const isClaimable = !isClaimed && current >= required;
      const minutesLeft = isClaimed ? 0 : Math.max(0, required - current);
      return {
        id: d.id,
        instanceId: d.self?.dropInstanceID ?? null,
        campaignId: c.id,
        name: d.name,
        imageUrl: d.benefitEdges?.[0]?.benefit?.imageAssetURL ?? '',
        requiredMinutes: required,
        currentMinutes: current,
        minutesLeft,
        isClaimed,
        isClaimable,
        benefits: (d.benefitEdges ?? []).map(b => b.benefit.name),
      };
    });

    // Next unclaimed drop in this campaign
    const nextDrop = drops.find(d => !d.isClaimed) ?? null;

    return { id: c.id, platform: 'twitch', name: c.name, startAt: c.startAt, endAt: c.endAt,
      imageUrl: c.imageURL ?? '', status, drops, nextDrop };
  });
}

// Find streams for a specific campaign — uses "Drops Enabled" tag + game filter
async function getTwitchDropStreams(token, campaignId) {
  // Strategy 1: campaign-specific allowed channels
  const details = await twitchGql(token, 'DropCampaignDetails', {
    dropID: campaignId,
    channelLogin: 'twitch', // any valid login works for this query
  });
  const allowed = details?.currentUser?.dropCampaign?.allow?.channels ?? [];

  if (allowed.length > 0) {
    // Check which allowed channels are currently live
    const liveChecks = await Promise.all(
      allowed.slice(0, 15).map(ch =>
        twitchGql(token, 'StreamWithTitle', { channelLogin: ch.name })
          .then(d => ({ ch, stream: d?.user?.stream ?? null }))
      )
    );
    const live = liveChecks
      .filter(x => x.stream)
      .map(x => ({
        channelName: x.ch.name,
        url: `https://www.twitch.tv/${x.ch.name}`,
        viewerCount: x.stream.viewersCount ?? 0,
        hasDrops: true,
        priority: 1,
      }))
      .sort((a, b) => b.viewerCount - a.viewerCount);

    if (live.length > 0) return live;
  }

  // Strategy 2: Game directory filtered by "Drops Enabled" tag
  const data = await twitchGql(token, 'DirectoryPage_Game', {
    name: 'rust',
    options: { sort: 'VIEWER_COUNT', tags: [DROPS_TAG_ID] },
    sortTypeIsRecency: false,
    limit: 30,
  });
  const tagged = (data?.game?.streams?.edges ?? []).map(e => ({
    channelName: e.node.broadcaster.login,
    url: `https://www.twitch.tv/${e.node.broadcaster.login}`,
    viewerCount: e.node.viewersCount ?? 0,
    hasDrops: true,
    priority: 2,
  }));

  if (tagged.length > 0) return tagged;

  // Strategy 3: Any Rust stream (last resort)
  const fallback = await twitchGql(token, 'DirectoryPage_Game', {
    name: 'rust',
    options: { sort: 'VIEWER_COUNT', tags: [] },
    sortTypeIsRecency: false,
    limit: 20,
  });
  return (fallback?.game?.streams?.edges ?? []).map(e => ({
    channelName: e.node.broadcaster.login,
    url: `https://www.twitch.tv/${e.node.broadcaster.login}`,
    viewerCount: e.node.viewersCount ?? 0,
    hasDrops: false,
    priority: 3,
  }));
}

// Claim a drop by its instance ID
async function claimTwitchDrop(token, instanceId) {
  if (!instanceId) return false;
  const data = await twitchGql(token, 'DropsPage_ClaimDropRewards', {
    input: { dropInstanceID: instanceId },
  });
  return !!data?.claimDropRewards;
}

// ─── Kick API ─────────────────────────────────────────────────────────────────
async function kickFetch(path, token) {
  try {
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(`${KICK_API}${path}`, { headers, credentials: 'include' });
    if (!res.ok) return null;
    return res.json();
  } catch { return null; }
}

async function getKickCampaigns(token) {
  const data = await kickFetch('/drops/campaigns', token);
  const raw = data?.data ?? [];
  const now = Date.now();

  return raw.map(c => {
    const start = new Date(c.start_date).getTime();
    const end = new Date(c.end_date).getTime();
    const status = now < start ? 'upcoming' : now < end ? 'active' : 'expired';

    const drops = (c.rewards ?? []).map(r => {
      const current = r.current_watch_time ?? 0;
      const required = r.required_watch_time;
      const isClaimed = r.claimed;
      const isClaimable = !isClaimed && current >= required;
      return {
        id: String(r.id), campaignId: String(c.id),
        name: r.name, imageUrl: r.thumbnail ?? '',
        requiredMinutes: required, currentMinutes: current,
        minutesLeft: isClaimed ? 0 : Math.max(0, required - current),
        isClaimed, isClaimable, benefits: [r.name],
      };
    });

    return { id: String(c.id), platform: 'kick', name: c.name, startAt: c.start_date,
      endAt: c.end_date, imageUrl: c.thumbnail ?? '', status, drops,
      nextDrop: drops.find(d => !d.isClaimed) ?? null };
  });
}

async function getKickDropStreams() {
  const data = await kickFetch('/channels?category_id=3&sort=viewer_count&limit=30');
  return (data?.data ?? []).map(ch => ({
    channelName: ch.slug,
    url: `https://kick.com/${ch.slug}`,
    viewerCount: ch.viewer_count ?? 0,
    hasDrops: true,
  }));
}

// ─── Drop refresh + auto-claim ────────────────────────────────────────────────
async function refreshDrops() {
  const state = await getState();
  const all = [];

  if (state.settings.enabledPlatforms.twitch && state.auth.twitch.token) {
    all.push(...await getTwitchCampaigns(state.auth.twitch.token));
  }
  if (state.settings.enabledPlatforms.kick) {
    all.push(...await getKickCampaigns(state.auth.kick.token));
  }

  const active = all.filter(c => c.status === 'active');
  const upcoming = all.filter(c => c.status === 'upcoming');
  const inventory = [...(state.inventory ?? [])];

  // Fetch live channels for each active campaign so the popup can display them
  let kickStreams = null;
  for (const campaign of active) {
    try {
      if (campaign.platform === 'twitch' && state.auth.twitch.token) {
        const s = await getTwitchDropStreams(state.auth.twitch.token, campaign.id);
        campaign.streams = s.slice(0, 8).map(({ channelName, url, viewerCount, hasDrops }) => ({ channelName, url, viewerCount, hasDrops }));
      } else if (campaign.platform === 'kick') {
        if (!kickStreams) kickStreams = await getKickDropStreams();
        campaign.streams = kickStreams.slice(0, 6).map(({ channelName, url, viewerCount }) => ({ channelName, url, viewerCount, hasDrops: true }));
      } else {
        campaign.streams = [];
      }
    } catch { campaign.streams = []; }
  }

  if (state.settings.autoClaimDrops) {
    for (const campaign of active) {
      for (const drop of campaign.drops) {
        if (!drop.isClaimable) continue;
        let claimed = false;

        if (campaign.platform === 'twitch' && state.auth.twitch.token) {
          claimed = await claimTwitchDrop(state.auth.twitch.token, drop.instanceId ?? drop.id);
        } else if (campaign.platform === 'kick') {
          try {
            const r = await fetch(`${KICK_API}/drops/rewards/${drop.id}/claim`, {
              method: 'POST', credentials: 'include',
              headers: { Accept: 'application/json', 'Content-Type': 'application/json',
                ...(state.auth.kick.token ? { Authorization: `Bearer ${state.auth.kick.token}` } : {}) },
            });
            claimed = r.ok;
          } catch {}
        }

        if (claimed) {
          // Add to inventory
          const alreadyIn = inventory.some(i => i.dropId === drop.id);
          if (!alreadyIn) {
            inventory.unshift({
              dropId: drop.id,
              name: drop.name,
              imageUrl: drop.imageUrl,
              campaignName: campaign.name,
              platform: campaign.platform,
              claimedAt: new Date().toISOString(),
            });
            if (inventory.length > 50) inventory.pop(); // cap at 50 items
          }

          if (state.settings.notifyOnClaim) {
            chrome.notifications.create(`drop_${drop.id}`, {
              type: 'basic',
              iconUrl: drop.imageUrl || 'icons/icon48.png',
              title: '🎮 Rust Drop Claimed!',
              message: `${drop.name} — ${campaign.name}`,
            });
          }
        }
      }
    }
  }

  await patchState({
    campaigns: active,
    upcomingCampaigns: upcoming,
    inventory,
    lastCheckedAt: new Date().toISOString(),
  });
}

// ─── Scheduler — picks the best stream for the active campaign ────────────────
async function runScheduler() {
  const state = await getState();
  if (!state.isEnabled) return;

  const activeStreams = { ...state.activeStreams };
  await patchState({ status: 'searching', statusMsg: 'Finding streams…' });

  // ── Twitch ──────────────────────────────────────────────────────────────────
  if (state.settings.enabledPlatforms.twitch && state.auth.twitch.token) {
    // Find the highest-priority uncompleted campaign
    const campaign = state.campaigns
      .filter(c => c.platform === 'twitch' && c.drops.some(d => !d.isClaimed))
      .sort((a, b) => {
        // Sort by nearest to completion first
        const aLeft = a.nextDrop?.minutesLeft ?? 9999;
        const bLeft = b.nextDrop?.minutesLeft ?? 9999;
        return aLeft - bLeft;
      })[0];

    const streams = campaign
      ? await getTwitchDropStreams(state.auth.twitch.token, campaign.id)
      : [];

    const pref = state.settings.preferredStreamers.twitch;
    const target = streams.find(s => pref.includes(s.channelName))
      ?? streams.find(s => s.hasDrops)
      ?? streams[0];

    if (target) {
      const tabId = await openTab('twitch', target.url);
      activeStreams.twitch = {
        platform: 'twitch',
        channelName: target.channelName,
        channelUrl: target.url,
        isLive: true,
        hasDrops: target.hasDrops,
        viewerCount: target.viewerCount,
        campaignName: campaign?.name ?? null,
        startedWatchingAt: state.activeStreams.twitch?.channelName === target.channelName
          ? state.activeStreams.twitch.startedWatchingAt
          : new Date().toISOString(),
        tabId,
      };
    }
  }

  // ── Kick ────────────────────────────────────────────────────────────────────
  if (state.settings.enabledPlatforms.kick) {
    const streams = await getKickDropStreams();
    const pref = state.settings.preferredStreamers.kick;
    const target = streams.find(s => pref.includes(s.channelName)) ?? streams[0];

    if (target) {
      const tabId = await openTab('kick', target.url);
      activeStreams.kick = {
        platform: 'kick',
        channelName: target.channelName,
        channelUrl: target.url,
        isLive: true,
        hasDrops: true,
        viewerCount: target.viewerCount,
        campaignName: null,
        startedWatchingAt: state.activeStreams.kick?.channelName === target.channelName
          ? state.activeStreams.kick.startedWatchingAt
          : new Date().toISOString(),
        tabId,
      };
    }
  }

  const watching = activeStreams.twitch || activeStreams.kick;
  await patchState({
    activeStreams,
    status: watching ? 'watching' : 'idle',
    statusMsg: watching
      ? `Watching ${[activeStreams.twitch?.channelName, activeStreams.kick?.channelName].filter(Boolean).join(' + ')}`
      : 'No streams found',
  });
}

async function stopFarming() {
  await closeTab('twitch');
  await closeTab('kick');
  await patchState({
    isEnabled: false,
    status: 'idle',
    statusMsg: '',
    activeStreams: { twitch: null, kick: null },
  });
}

// ─── Alarms ───────────────────────────────────────────────────────────────────
function setupAlarms() {
  chrome.alarms.create('check-streams',  { periodInMinutes: 1 });
  chrome.alarms.create('check-progress', { periodInMinutes: 2 });
}

chrome.runtime.onInstalled.addListener(setupAlarms);
chrome.runtime.onStartup.addListener(setupAlarms);

chrome.alarms.onAlarm.addListener(async alarm => {
  const state = await getState();
  if (!state.isEnabled) return;
  if (alarm.name === 'check-streams')  await runScheduler();
  if (alarm.name === 'check-progress') await refreshDrops();
});

// ─── Message handler ──────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg.type) {
      case 'TOGGLE_FARMING':
        if (msg.enabled) {
          await patchState({ isEnabled: true });
          await runScheduler();
          await refreshDrops();
        } else {
          await stopFarming();
        }
        sendResponse({ ok: true });
        break;

      case 'FORCE_REFRESH':
        await refreshDrops();
        await runScheduler();
        sendResponse({ ok: true });
        break;

      case 'GET_STATE':
        sendResponse(await getState());
        break;

      case 'AUTH_TOKEN':
        await patchAuth(msg.platform, {
          isAuthenticated: true,
          token: msg.token || null,
          userId: msg.userId ?? '',
          displayName: msg.displayName || msg.platform,
        });
        // If we now have a token and farming is on, refresh immediately
        if (msg.token) {
          const s = await getState();
          if (s.isEnabled) { await refreshDrops(); await runScheduler(); }
        }
        sendResponse({ ok: true });
        break;

      case 'STREAM_OFFLINE': {
        const platform = sender.tab?.url?.includes('twitch.tv') ? 'twitch' : 'kick';
        const s = await getState();
        if (s.isEnabled) {
          platformTabs[platform] = null;
          await patchState({ activeStreams: { ...s.activeStreams, [platform]: null } });
          await runScheduler();
        }
        sendResponse({ ok: true });
        break;
      }

      case 'DROP_CLAIMED':
        sendResponse({ ok: true });
        break;
    }
  })();
  return true;
});

chrome.tabs.onRemoved.addListener(async tabId => {
  const s = await getState();
  const updates = {};
  for (const p of ['twitch', 'kick']) {
    if (s.activeStreams[p]?.tabId === tabId) {
      platformTabs[p] = null;
      updates[p] = null;
    }
  }
  if (Object.keys(updates).length > 0) {
    await patchState({ activeStreams: { ...s.activeStreams, ...updates } });
  }
});
